import { sceneResources, materialLayers, usesBumpMaps, usesWrapModes } from './SceneResources.js';
import { Fn, wgslFn, float, vec2, vec3, vec4, int, mat3, If, max, normalize, cross, dot, length, sign, abs, atan, mix, clamp, select, texture, textureSize, uintBitsToFloat } from 'three/tsl';
import { DataArrayTexture, LinearFilter } from 'three';

import {
	UVCache,
	MaterialSamples,
	ExtMapResult,
} from './Struct.js';
import { instanceRows, instanceDirToWorld, triangleRow, triangleGeoRows } from './Common.js';
import { TEXTURE_CONSTANTS } from '../materials/TextureBuckets.js';

// ================================================================================
// CONSOLIDATED SHAPE-BUCKETED MATERIAL TEXTURES
// ================================================================================
// Material maps are packed into two colorSpace pools (sRGB: albedo+emissive; linear:
// normal/bump/roughness/metalness/displacement), each split into MATERIAL_BUCKET_COUNT
// (width, height) buckets so a small or oddly-shaped map no longer pays a large neighbour's
// footprint. Bucket shapes are planned per scene (planTextureBuckets) — not powers of two.
// A map's stored index encodes (bucket, layer) as bucket * BUCKET_LAYER_STRIDE + layer.
//
// The bucket texture nodes are the kernel's own (SceneResources.js): each pipeline builds fresh nodes,
// avoiding cross-pipeline TextureNode caching, and hands them to its kernels' build context.

const _STRIDE = TEXTURE_CONSTANTS.BUCKET_LAYER_STRIDE;

// Run `fn(node, layer)` inside a runtime branch that selects the bucket node a packed
// index points to. Emits one If/ElseIf arm per bucket; only the matching arm executes.
// Caller must guard packedIndex >= 0.
const withBucket = ( buckets, packedIndex, fn ) => {

	const bucket = packedIndex.div( int( _STRIDE ) ).toVar();
	const layer = packedIndex.sub( bucket.mul( int( _STRIDE ) ) ).toVar();
	// Block bodies, not concise arrows: an If() callback that yields a value makes TSL emit a
	// `return` inside an inline Fn(), which it comments out and warns about on every arm.
	let chain = If( bucket.equal( int( 0 ) ), () => {

		fn( buckets[ 0 ], layer );

	} );
	for ( let i = 1; i < buckets.length; i ++ ) {

		chain = chain.ElseIf( bucket.equal( int( i ) ), () => {

			fn( buckets[ i ], layer );

		} );

	}

	return chain;

};

// `uv` under a map's wrap codes (0 repeat, 1 clamp to edge, 2 mirrored repeat; per axis; s + 4 nearest) in a layer of
// `size` texels. The arrays' sampler repeats, so clamping keeps half a texel inside: bilinear never reaches the
// opposite edge. A nearest map lands on its texel's centre, which bilinear reads unblended.
const wrapUV = /*@__PURE__*/ wgslFn( `
	fn wrapUV( uv: vec2f, codes: vec2f, size: vec2f ) -> vec2f {
		let nearest = codes.x > 3.5;
		let modes = codes - vec2f( select( 0.0, 4.0, nearest ), 0.0 );
		let h = vec2f( 0.5 ) / size;
		let folded = vec2f( 1.0 ) - abs( uv - 2.0 * floor( uv * 0.5 ) - vec2f( 1.0 ) );
		let inside = select( uv, folded, modes > vec2f( 1.5 ) );
		let wrapped = select( uv, clamp( inside, h, vec2f( 1.0 ) - h ), modes > vec2f( 0.5 ) );
		return select( wrapped, ( floor( wrapped * size ) + 0.5 ) / size, vec2<bool>( nearest ) );
	}
` );

// Sample the bucket a packed index points to, under `wrap` (mapWrap) when given. Caller must guard packedIndex >= 0.
export const sampleBucket = ( buckets, packedIndex, uv, wrap = null ) => {

	const result = vec4( 0.0 ).toVar();
	withBucket( buckets, packedIndex, ( node, layer ) => result.assign( texture( node, wrap ? wrapUV( { uv, codes: wrap, size: vec2( textureSize( node ) ) } ) : uv ).depth( layer ) ) );
	return result;

};

/**
 * A map's wrap codes (s, t), which MaterialPacking keeps in its transform's third row, or null while every map repeats
 * (the kernel compiles none of it).
 */
export const mapWrap = ( builder, transform ) => ( usesWrapModes( builder ) ? vec2( transform[ 0 ].z, transform[ 1 ].z ) : null );

// Per-axis texel size (1/dims) of the bucket a packed displacement/bump index points to,
// for finite-difference derivative steps. Caller must guard packedIndex >= 0.
export const bucketTexelSize = ( buckets, packedIndex ) => {

	const ts = vec2( 1.0 ).toVar();
	withBucket( buckets, packedIndex, node => ts.assign( vec2( 1.0 ).div( vec2( textureSize( node ) ) ) ) );
	return ts;

};

// 1×1 white placeholder array so empty-bucket branches always reference a valid node.
function makeBucketPlaceholder() {

	const t = new DataArrayTexture( new Uint8Array( [ 255, 255, 255, 255 ] ), 1, 1, 1 );
	t.minFilter = LinearFilter;
	t.magFilter = LinearFilter;
	t.generateMipmaps = false;
	t.needsUpdate = true;
	return t;

}

// Build MATERIAL_BUCKET_COUNT texture nodes from a bucket array (DataArrayTexture | null per
// bucket). Null buckets get a fresh placeholder. Each caller builds its OWN nodes so each
// pipeline bakes in independent TextureNodes (no cross-pipeline caching).
export function buildBucketTextureNodes( bucketArrays ) {

	const K = TEXTURE_CONSTANTS.MATERIAL_BUCKET_COUNT;
	const nodes = [];
	for ( let i = 0; i < K; i ++ ) {

		const placeholder = makeBucketPlaceholder();
		const node = texture( bucketArrays?.[ i ] || placeholder );
		node.bucketPlaceholder = placeholder;
		nodes.push( node );

	}

	return nodes;

}

// Update in-place the .value of bucket nodes from a fresh bucket array (model change).
export function refreshBucketTextureNodes( nodes, bucketArrays ) {

	if ( ! nodes || ! bucketArrays ) return;
	for ( let i = 0; i < nodes.length; i ++ ) {

		// An emptied bucket must not keep a freed array: three.js would allocate it again, empty and full size.
		if ( nodes[ i ] ) nodes[ i ].value = bucketArrays[ i ] || ( nodes[ i ].bucketPlaceholder ??= makeBucketPlaceholder() );

	}

}

// ================================================================================
// FAST UTILITY FUNCTIONS
// ================================================================================

const isIdentityTransform = /*@__PURE__*/ wgslFn( `
	fn isIdentityTransform( transform: mat3x3f ) -> bool {
		return transform[0][0] == 1.0f
			&& transform[1][1] == 1.0f
			&& transform[0][1] == 0.0f
			&& transform[1][0] == 0.0f
			&& transform[2][0] == 0.0f
			&& transform[2][1] == 0.0f;
	}
` );

export const getTransformedUV = /*@__PURE__*/ wgslFn( `
	fn getTransformedUV( uv: vec2f, transform: mat3x3f ) -> vec2f {
		if ( !isIdentityTransform( transform ) ) {
			return fract( vec2f(
				transform[0][0] * uv.x + transform[1][0] * uv.y + transform[2][0],
				transform[0][1] * uv.x + transform[1][1] * uv.y + transform[2][1]
			) );
		}
		return uv;
	}
`, [ isIdentityTransform ] );

// getTransformedUV without the wrap into [0, 1): sampleBucket wraps clamped and mirrored maps itself.
const getTransformedUVUnwrapped = /*@__PURE__*/ wgslFn( `
	fn getTransformedUVUnwrapped( uv: vec2f, transform: mat3x3f ) -> vec2f {
		if ( !isIdentityTransform( transform ) ) {
			return vec2f(
				transform[0][0] * uv.x + transform[1][0] * uv.y + transform[2][0],
				transform[0][1] * uv.x + transform[1][1] * uv.y + transform[2][1]
			);
		}
		return uv;
	}
`, [ isIdentityTransform ] );

/** `uv` through a map's transform; left unwrapped while some map clamps, mirrors or is nearest (sampleBucket wraps it then). */
export const mapUV = Fn( ( [ uv, transform ], builder ) => ( usesWrapModes( builder )
	? getTransformedUVUnwrapped( { uv, transform } )
	: getTransformedUV( { uv, transform } ) ) );

const materialHasTextures = Fn( ( [ material ] ) => {

	return material.albedoMapIndex.greaterThanEqual( int( 0 ) )
		.or( material.normalMapIndex.greaterThanEqual( int( 0 ) ) )
		.or( material.roughnessMapIndex.greaterThanEqual( int( 0 ) ) )
		.or( material.metalnessMapIndex.greaterThanEqual( int( 0 ) ) )
		.or( material.emissiveMapIndex.greaterThanEqual( int( 0 ) ) )
		.or( material.bumpMapIndex.greaterThanEqual( int( 0 ) ) )
		.or( material.displacementMapIndex.greaterThanEqual( int( 0 ) ) );

} );

// Fast transform hash for equality checking
const hashTransform = /*@__PURE__*/ wgslFn( `
	fn hashTransform( t: mat3x3f ) -> f32 {
		return t[0][0] + t[1][1] * 7.0f + t[2][0] * 13.0f + t[2][1] * 17.0f;
	}
` );

// ================================================================================
// OPTIMIZED UV CACHE WITH REDUNDANCY DETECTION
// ================================================================================

export const computeUVCache = Fn( ( [ baseUV, material ] ) => {

	// Pre-compute transform hashes for batch comparison
	const albedoHash = hashTransform( { t: material.albedoTransform } ).toVar();
	const normalHash = hashTransform( { t: material.normalTransform } ).toVar();
	const metalnessHash = hashTransform( { t: material.metalnessTransform } ).toVar();
	const roughnessHash = hashTransform( { t: material.roughnessTransform } ).toVar();
	const emissiveHash = hashTransform( { t: material.emissiveTransform } ).toVar();
	const bumpHash = hashTransform( { t: material.bumpTransform } ).toVar();

	const HASH_TOLERANCE = 0.001;
	const albedoNormalSame = abs( albedoHash.sub( normalHash ) ).lessThan( HASH_TOLERANCE ).toVar();
	const normalBumpSame = abs( normalHash.sub( bumpHash ) ).lessThan( HASH_TOLERANCE ).toVar();
	const metalRoughSame = abs( metalnessHash.sub( roughnessHash ) ).lessThan( HASH_TOLERANCE ).toVar();
	const albedoEmissiveSame = abs( albedoHash.sub( emissiveHash ) ).lessThan( HASH_TOLERANCE ).toVar();

	const allSameUV = albedoNormalSame
		.and( abs( albedoHash.sub( metalnessHash ) ).lessThan( HASH_TOLERANCE ) )
		.and( abs( albedoHash.sub( emissiveHash ) ).lessThan( HASH_TOLERANCE ) )
		.and( abs( albedoHash.sub( bumpHash ) ).lessThan( HASH_TOLERANCE ) )
		.toVar();

	const albedoUV = vec2( 0.0 ).toVar();
	const normalUV = vec2( 0.0 ).toVar();
	const metalnessUV = vec2( 0.0 ).toVar();
	const roughnessUV = vec2( 0.0 ).toVar();
	const emissiveUV = vec2( 0.0 ).toVar();
	const bumpUV = vec2( 0.0 ).toVar();
	const normalBumpSameUV = normalBumpSame.or( allSameUV );
	const metalRoughSameUV = metalRoughSame.or( allSameUV );
	const albedoEmissiveSameUV = albedoEmissiveSame.or( allSameUV );

	If( allSameUV, () => {

		const sharedUV = mapUV( baseUV, material.albedoTransform );
		albedoUV.assign( sharedUV );
		normalUV.assign( sharedUV );
		metalnessUV.assign( sharedUV );
		roughnessUV.assign( sharedUV );
		emissiveUV.assign( sharedUV );
		bumpUV.assign( sharedUV );

	} ).Else( () => {

		// Always compute albedo as reference
		albedoUV.assign( mapUV( baseUV, material.albedoTransform ) );

		// Reuse albedo UV for matching hashes
		normalUV.assign( albedoNormalSame.select( albedoUV, mapUV( baseUV, material.normalTransform ) ) );
		emissiveUV.assign( albedoEmissiveSame.select( albedoUV, mapUV( baseUV, material.emissiveTransform ) ) );

		// Handle bump UV with dependency chain optimization
		If( normalBumpSame, () => {

			bumpUV.assign( normalUV );

		} ).ElseIf( abs( bumpHash.sub( albedoHash ) ).lessThan( HASH_TOLERANCE ), () => {

			bumpUV.assign( albedoUV );

		} ).Else( () => {

			bumpUV.assign( mapUV( baseUV, material.bumpTransform ) );

		} );

		// Handle metalness/roughness pair
		If( metalRoughSame, () => {

			metalnessUV.assign( mapUV( baseUV, material.metalnessTransform ) );
			roughnessUV.assign( metalnessUV );

		} ).Else( () => {

			If( abs( metalnessHash.sub( albedoHash ) ).lessThan( HASH_TOLERANCE ), () => {

				metalnessUV.assign( albedoUV );

			} ).ElseIf( abs( metalnessHash.sub( normalHash ) ).lessThan( HASH_TOLERANCE ), () => {

				metalnessUV.assign( normalUV );

			} ).Else( () => {

				metalnessUV.assign( mapUV( baseUV, material.metalnessTransform ) );

			} );

			If( abs( roughnessHash.sub( albedoHash ) ).lessThan( HASH_TOLERANCE ), () => {

				roughnessUV.assign( albedoUV );

			} ).ElseIf( abs( roughnessHash.sub( normalHash ) ).lessThan( HASH_TOLERANCE ), () => {

				roughnessUV.assign( normalUV );

			} ).ElseIf( abs( roughnessHash.sub( metalnessHash ) ).lessThan( HASH_TOLERANCE ), () => {

				roughnessUV.assign( metalnessUV );

			} ).Else( () => {

				roughnessUV.assign( mapUV( baseUV, material.roughnessTransform ) );

			} );

		} );

	} );

	return UVCache( {
		albedoUV,
		normalUV,
		metalnessUV,
		roughnessUV,
		emissiveUV,
		bumpUV,
		allSameUV,
		normalBumpSameUV,
		metalRoughSameUV,
		albedoEmissiveSameUV,
	} );

} );

// ================================================================================
// PROCESSING FUNCTIONS
// ================================================================================

export const processAlbedo = Fn( ( [ material, uvCache ], builder ) => {

	const { srgbBuckets } = sceneResources( builder );

	const result = material.color.toVar();

	If( material.albedoMapIndex.greaterThanEqual( int( 0 ) ), () => {

		const albedoSample = sampleBucket( srgbBuckets, material.albedoMapIndex, uvCache.albedoUV, mapWrap( builder, material.albedoTransform ) ).toVar();
		// sRGB→linear handled by GPU hardware (sRGB bucket arrays carry SRGBColorSpace → rgba8unorm-srgb)
		result.assign( vec4( material.color.rgb.mul( albedoSample.rgb ), material.color.a.mul( albedoSample.a ) ) );

	} );

	return result;

} );

export const processMetalnessRoughness = Fn( ( [ material, uvCache ], builder ) => {

	const { linearBuckets } = sceneResources( builder );

	const metalness = material.metalness.toVar();
	const roughness = material.roughness.toVar();

	If( material.metalnessMapIndex.greaterThanEqual( int( 0 ) ).and( material.metalnessMapIndex.equal( material.roughnessMapIndex ) ), () => {

		// Same packed index → same bucket layer (e.g. ORM) → sample once.
		const sample = sampleBucket( linearBuckets, material.metalnessMapIndex, uvCache.metalnessUV, mapWrap( builder, material.metalnessTransform ) );
		metalness.assign( material.metalness.mul( sample.b ) );
		roughness.assign( material.roughness.mul( sample.g ) );

	} ).Else( () => {

		If( material.metalnessMapIndex.greaterThanEqual( int( 0 ) ), () => {

			const metSample = sampleBucket( linearBuckets, material.metalnessMapIndex, uvCache.metalnessUV, mapWrap( builder, material.metalnessTransform ) );
			metalness.assign( material.metalness.mul( metSample.b ) );

		} );

		If( material.roughnessMapIndex.greaterThanEqual( int( 0 ) ), () => {

			const rghSample = sampleBucket( linearBuckets, material.roughnessMapIndex, uvCache.roughnessUV, mapWrap( builder, material.roughnessTransform ) );
			roughness.assign( material.roughness.mul( rghSample.g ) );

		} );

	} );

	return vec2( metalness, roughness );

} );

// The inverse of the transform's 2x2 linear part times |det|: .xy takes (dP/du, dP/dv) to dP/du', .zw to dP/dv'.
// Times det instead, a mirrored transform turned both round.
const uvTransformInverse = /*@__PURE__*/ wgslFn( `
	fn uvTransformInverse( t: mat3x3f ) -> vec4f {
		return vec4f( t[1][1], - t[0][1], - t[1][0], t[0][0] ) * sign( t[0][0] * t[1][1] - t[1][0] * t[0][1] );
	}
` );

// A triangle's edges and UV deltas; det = 0 for a degenerate parameterisation. Inline JS, not a Fn: the normal-map frame
// split into Fns passing a mat3 cost Shade 1–2 % in scenes with no map at all.
function triangleUVDeltas( triangleBuffer, triIndex ) {

	const [ rowA, rowB, rowC ] = triangleGeoRows( triangleBuffer, triIndex );
	const pA = uintBitsToFloat( rowA.xyz );
	const e1 = uintBitsToFloat( rowB.xyz ).sub( pA );
	const e2 = uintBitsToFloat( rowC.xyz ).sub( pA );

	const uvAB = uintBitsToFloat( triangleRow( triangleBuffer, triIndex, 3 ) );
	const uvC = uintBitsToFloat( triangleRow( triangleBuffer, triIndex, 4 ).xy );
	const d1 = uvAB.zw.sub( uvAB.xy );
	const d2 = uvC.sub( uvAB.xy );

	return { e1, e2, d1, d2, det: d1.x.mul( d2.y ).sub( d1.y.mul( d2.x ) ) };

}

/**
 * Build the UV tangent for one triangle, as vec4( T.xyz, handedness ), in world space.
 *
 * Returned in the *transformed* UV space of `transform`, since that is the space the normal
 * map is sampled in — the inverse of the transform's 2x2 linear part maps dP/du back onto
 * dP/du'. A pure repeat/scale leaves the direction alone; a rotated transform does not.
 * w == 0 signals a degenerate parameterisation, which processNormal treats as "no frame".
 *
 * Positions are stored per instance in object space, so T and B come out in that space
 * and are carried across before they meet the world-space geometric normal — otherwise
 * the handedness test mixes two frames and normal maps light from the wrong side.
 *
 * @param {Node} triangleBuffer packed triangle storage
 * @param {Node} triIndex       absolute triangle index
 * @param {Node} geometryNormal shading-space normal, for the handedness test
 * @param {Node} transform      the normal map's mat3 UV transform
 */
export const triangleUVTangent = Fn( ( [ triangleBuffer, triIndex, geometryNormal, transform, bvhBuffer, instanceLeaf ] ) => {

	const { e1, e2, d1, d2, det } = triangleUVDeltas( triangleBuffer, triIndex );
	const result = vec4( 0.0 ).toVar();

	If( abs( det ).greaterThan( 1e-12 ), () => {

		const r = float( 1.0 ).div( det );
		const T = e1.mul( d2.y ).sub( e2.mul( d1.y ) ).mul( r ).toVar();
		const B = e2.mul( d1.x ).sub( e1.mul( d2.x ) ).mul( r ).toVar();

		// Re-express both in the map's transformed UV space: the handedness test below needs B there too, or a
		// mirrored map, or one turned past 90°, gets its bitangent reversed.
		const inv = uvTransformInverse( { t: transform } ).toVar();
		const Tt = T.mul( inv.x ).add( B.mul( inv.y ) ).toVar();
		const Bt = T.mul( inv.z ).add( B.mul( inv.w ) ).toVar();

		If( length( Tt ).greaterThan( 1e-12 ), () => {

			T.assign( Tt );
			B.assign( Bt );

		} );

		If( instanceLeaf.greaterThanEqual( int( 0 ) ), () => {

			const rows = instanceRows( bvhBuffer, instanceLeaf );
			T.assign( instanceDirToWorld( { r0: rows[ 0 ].xyz, r1: rows[ 1 ].xyz, r2: rows[ 2 ].xyz, v: T } ) );
			B.assign( instanceDirToWorld( { r0: rows[ 0 ].xyz, r1: rows[ 1 ].xyz, r2: rows[ 2 ].xyz, v: B } ) );

		} );

		If( length( T ).greaterThan( 1e-12 ), () => {

			result.assign( vec4( normalize( T ), sign( dot( cross( geometryNormal, T ), B ) ) ) );

		} );

	} );

	return result;

} );

/** Axes for a surface with no usable UV parameterisation. */
export const NO_UV_AXES = /*@__PURE__*/ mat3( 0, 0, 0, 0, 0, 0, 0, 0, 0 );

/**
 * A triangle's UV axes in the map's transformed UV space (`transform`) and in world space, as mat3( dP/du, dP/dv, 0 ):
 * unnormalised, so each length is the scene units one whole UV unit spans — a repeat shortens them. NO_UV_AXES for a
 * degenerate parameterisation. triangleUVTangent's frame, lengths kept.
 */
export const triangleUVAxes = Fn( ( [ triangleBuffer, triIndex, transform, bvhBuffer, instanceLeaf ] ) => {

	const { e1, e2, d1, d2, det } = triangleUVDeltas( triangleBuffer, triIndex );
	const T = vec3( 0.0 ).toVar();
	const B = vec3( 0.0 ).toVar();

	If( abs( det ).greaterThan( 1e-12 ), () => {

		const r = float( 1.0 ).div( det );
		T.assign( e1.mul( d2.y ).sub( e2.mul( d1.y ) ).mul( r ) );
		B.assign( e2.mul( d1.x ).sub( e1.mul( d2.x ) ).mul( r ) );

		// The true inverse, lengths and all: uvTransformInverse over |det|.
		const linear = abs( transform[ 0 ].x.mul( transform[ 1 ].y ).sub( transform[ 1 ].x.mul( transform[ 0 ].y ) ) );
		const inv = uvTransformInverse( { t: transform } ).div( max( linear, 1e-12 ) ).toVar();
		const Tt = T.mul( inv.x ).add( B.mul( inv.y ) ).toVar();

		If( length( Tt ).greaterThan( 1e-12 ), () => {

			B.assign( T.mul( inv.z ).add( B.mul( inv.w ) ) );
			T.assign( Tt );

		} );

		If( instanceLeaf.greaterThanEqual( int( 0 ) ), () => {

			const rows = instanceRows( bvhBuffer, instanceLeaf );
			T.assign( instanceDirToWorld( { r0: rows[ 0 ].xyz, r1: rows[ 1 ].xyz, r2: rows[ 2 ].xyz, v: T } ) );
			B.assign( instanceDirToWorld( { r0: rows[ 0 ].xyz, r1: rows[ 1 ].xyz, r2: rows[ 2 ].xyz, v: B } ) );

		} );

	} );

	return mat3( T, B, vec3( 0.0 ) );

} );

/** vec4( normalize( dP/du ), handedness ) from UV axes; w == 0 means no usable frame. */
const uvTangentOf = Fn( ( [ axes, geometryNormal ] ) => {

	const T = axes[ 0 ].toVar();
	const result = vec4( 0.0 ).toVar();

	If( length( T ).greaterThan( 1e-12 ), () => {

		result.assign( vec4( normalize( T ), sign( dot( cross( geometryNormal, T ), axes[ 1 ] ) ) ) );

	} );

	return result;

} );

/**
 * The frame a map tilts `geometryNormal` in: the map's U axis made perpendicular to N (any other frame turns the whole
 * tilt), or the arbitrary cross( up, N ) frame where `uvTangent` (vec4( T.xyz, handedness )) has none. Inline, as
 * perturbNormal was.
 */
function tangentFrame( geometryNormal, uvTangent ) {

	const tangent = vec3( 0.0 ).toVar();
	const handedness = float( 1.0 ).toVar();

	// Gram-Schmidt against the interpolated normal, which is not exactly triangle-planar.
	const perp = uvTangent.xyz.sub( geometryNormal.mul( dot( geometryNormal, uvTangent.xyz ) ) ).toVar();

	If( abs( uvTangent.w ).greaterThan( 0.5 ).and( length( perp ).greaterThan( 1e-6 ) ), () => {

		tangent.assign( normalize( perp ) );
		handedness.assign( uvTangent.w );

	} ).Else( () => {

		const up = abs( geometryNormal.z ).lessThan( 0.999 ).select( vec3( 0.0, 0.0, 1.0 ), vec3( 1.0, 0.0, 0.0 ) );
		tangent.assign( normalize( cross( up, geometryNormal ) ) );

	} );

	return { tangent, bitangent: cross( geometryNormal, tangent ).mul( handedness ) };

}

/**
 * The normal a normal map (packed linear-bucket index `mapIndex`, caller-guarded >= 0) gives `geometryNormal` at `uv`,
 * wrapped as `transform` says.
 */
export const perturbNormal = Fn( ( [ geometryNormal, mapIndex, scale, uv, uvTangent, transform ], builder ) => {

	const { linearBuckets } = sceneResources( builder );

	const normalSample = sampleBucket( linearBuckets, mapIndex, uv, mapWrap( builder, transform ) );
	const normalMap = normalSample.xyz.mul( 2.0 ).sub( 1.0 ).toVar();
	// A negative scale is a map whose green runs along +dP/dv (MaterialPacking's greenSign).
	normalMap.x.mulAssign( abs( scale ) );
	normalMap.y.assign( normalMap.y.negate().mul( scale ) );

	const { tangent, bitangent } = tangentFrame( geometryNormal, uvTangent );

	return normalize(
		tangent.mul( normalMap.x ).add( bitangent.mul( normalMap.y ) ).add( geometryNormal.mul( normalMap.z ) )
	);

} );

export const processNormal = Fn( ( [ geometryNormal, material, uvCache, uvTangent ] ) => {

	const result = geometryNormal.toVar();

	If( material.normalMapIndex.greaterThanEqual( int( 0 ) ), () => {

		result.assign( perturbNormal( geometryNormal, material.normalMapIndex, material.normalScale.x, uvCache.normalUV, uvTangent, material.normalTransform ) );

	} );

	return result;

} );

/**
 * The normal a bump map gives `currentNormal`; `axes` are the surface's UV axes in the bump map's UV space
 * (triangleUVAxes). The slope is taken over one texel of the map as authored, however packing stretched it. With a
 * `bumpDistance` the map is a height spanning that many scene units and the normal the bumped surface's own (Mikkelsen's
 * surface gradient); without, three.js's bumpScale, faded in by its size up to 1. Negative presses it in.
 */
export const processBump = Fn( ( [ currentNormal, material, uvCache, axes ], builder ) => {

	if ( ! usesBumpMaps( builder ) ) return currentNormal;
	const { linearBuckets } = sceneResources( builder );

	const result = currentNormal.toVar();
	const physical = material.bumpDistance.notEqual( 0.0 );

	If( material.bumpMapIndex.greaterThanEqual( int( 0 ) ).and( physical.or( material.bumpScale.notEqual( 0.0 ) ) ), () => {

		// Height change over one texel along U and V.
		const slope = vec2( 0.0 ).toVar();
		const texelSize = vec2( 1.0 ).toVar();
		const wrap = mapWrap( builder, material.bumpTransform );
		withBucket( linearBuckets, material.bumpMapIndex, ( node, layer ) => {

			const native = material.bumpMapSize;
			texelSize.assign( vec2( 1.0 ).div( select( native.x.greaterThan( 0.0 ), native, vec2( textureSize( node ) ) ) ) );
			const at = ( uv ) => ( wrap ? wrapUV( { uv, codes: wrap, size: vec2( textureSize( node ) ) } ) : uv );
			const h_c = texture( node, at( uvCache.bumpUV ) ).depth( layer ).r;
			const h_u = texture( node, at( vec2( uvCache.bumpUV.x.add( texelSize.x ), uvCache.bumpUV.y ) ) ).depth( layer ).r;
			const h_v = texture( node, at( vec2( uvCache.bumpUV.x, uvCache.bumpUV.y.add( texelSize.y ) ) ) ).depth( layer ).r;
			slope.assign( vec2( h_u.sub( h_c ), h_v.sub( h_c ) ) );

		} );

		If( physical, () => {

			const dHdUV = slope.div( texelSize ).mul( material.bumpDistance );
			const R1 = cross( axes[ 1 ], currentNormal );
			const R2 = cross( currentNormal, axes[ 0 ] );
			const det = dot( axes[ 0 ], R1 ).toVar();

			If( det.notEqual( 0.0 ), () => {

				result.assign( normalize( currentNormal.mul( abs( det ) ).sub( R1.mul( dHdUV.x ).add( R2.mul( dHdUV.y ) ).mul( sign( det ) ) ) ) );

			} );

		} ).Else( () => {

			const gradient = slope.mul( material.bumpScale );
			const { tangent, bitangent } = tangentFrame( currentNormal, uvTangentOf( axes, currentNormal ) );
			const tilted = normalize( tangent.mul( gradient.x.negate() ).add( bitangent.mul( gradient.y.negate() ) ).add( currentNormal ) );
			result.assign( normalize( mix( currentNormal, tilted, clamp( abs( material.bumpScale ), 0.0, 1.0 ) ) ) );

		} );

	} );

	return result;

} );

// Fold the glTF anisotropyTexture (RG = tangent-space direction, B = strength) into scalar
// (strength, rotationRadians) per three.js: anisotropy · R(rotation) · (normalize(rg·2−1)·b).
// Caller guarantees anisotropyMapIndex >= 0. `uv` is pre-transformed by the caller (albedo transform).
export const processAnisotropyMap = Fn( ( [ material, uv ], builder ) => {

	const { linearBuckets } = sceneResources( builder );

	const result = vec2( material.anisotropy, material.anisotropyRotation ).toVar();

	const s = sampleBucket( linearBuckets, material.anisotropyMapIndex, uv, mapWrap( builder, material.albedoTransform ) ).toVar();
	const texDir = s.rg.mul( 2.0 ).sub( 1.0 ).toVar();
	const dlen = texDir.length().toVar();

	If( dlen.greaterThan( 1e-4 ), () => {

		const u = texDir.div( dlen ).mul( s.b ).toVar(); // unit direction × texture strength
		const c = material.anisotropyRotation.cos();
		const sn = material.anisotropyRotation.sin();
		const vx = material.anisotropy.mul( c.mul( u.x ).sub( sn.mul( u.y ) ) );
		const vy = material.anisotropy.mul( sn.mul( u.x ).add( c.mul( u.y ) ) );
		result.assign( vec2( clamp( vx.mul( vx ).add( vy.mul( vy ) ).sqrt(), 0.0, 1.0 ), atan( vy, vx ) ) );

	} ).Else( () => {

		result.assign( vec2( 0.0, material.anisotropyRotation ) );

	} );

	return result;

} );

// Fold the glTF extension textures into their scalar factors, per KHR_materials_* / three.js
// channel conventions. Returns the modulated scalars (unchanged where a map is absent). `uv` is
// pre-transformed by the caller with the material's albedo KHR_texture_transform (extension maps
// share the base UV set/transform in practice). Color maps (sheenColor, specularColor) read the
// sRGB pool; data maps read the linear pool.
export const applyExtensionMaps = Fn( ( [ material, uv ], builder ) => {

	const { srgbBuckets, linearBuckets } = sceneResources( builder );
	const layers = materialLayers( builder );
	const wrap = mapWrap( builder, material.albedoTransform );

	const r = ExtMapResult( {
		transmission: material.transmission,
		clearcoat: material.clearcoat,
		clearcoatRoughness: material.clearcoatRoughness,
		sheenColor: material.sheenColor,
		sheenRoughness: material.sheenRoughness,
		iridescence: material.iridescence,
		iridescenceThickness: material.iridescenceThicknessRange.y, // default = max (no-texture behavior)
		specularIntensity: material.specularIntensity,
		specularColor: material.specularColor,
		diffuseTransmission: material.diffuseTransmission,
		diffuseTransmissionColor: material.diffuseTransmissionColor,
		diffuseRoughness: material.diffuseRoughness,
	} ).toVar();

	If( material.transmissionMapIndex.greaterThanEqual( int( 0 ) ), () => {

		r.transmission.assign( r.transmission.mul( sampleBucket( linearBuckets, material.transmissionMapIndex, uv, wrap ).r ) );

	} );
	if ( layers.clearcoat ) If( material.clearcoatMapIndex.greaterThanEqual( int( 0 ) ), () => {

		r.clearcoat.assign( r.clearcoat.mul( sampleBucket( linearBuckets, material.clearcoatMapIndex, uv, wrap ).r ) );

	} );
	if ( layers.clearcoat ) If( material.clearcoatRoughnessMapIndex.greaterThanEqual( int( 0 ) ), () => {

		r.clearcoatRoughness.assign( r.clearcoatRoughness.mul( sampleBucket( linearBuckets, material.clearcoatRoughnessMapIndex, uv, wrap ).g ) );

	} );
	if ( layers.sheen ) If( material.sheenColorMapIndex.greaterThanEqual( int( 0 ) ), () => {

		r.sheenColor.assign( r.sheenColor.mul( sampleBucket( srgbBuckets, material.sheenColorMapIndex, uv, wrap ).rgb ) );

	} );
	if ( layers.sheen ) If( material.sheenRoughnessMapIndex.greaterThanEqual( int( 0 ) ), () => {

		// clamp to [0.05,1] to keep parity with the sample/PDF floor applied in ShadeKernel
		r.sheenRoughness.assign( clamp( r.sheenRoughness.mul( sampleBucket( linearBuckets, material.sheenRoughnessMapIndex, uv, wrap ).a ), 0.05, 1.0 ) );

	} );
	if ( layers.iridescence ) If( material.iridescenceMapIndex.greaterThanEqual( int( 0 ) ), () => {

		r.iridescence.assign( r.iridescence.mul( sampleBucket( linearBuckets, material.iridescenceMapIndex, uv, wrap ).r ) );

	} );
	if ( layers.iridescence ) If( material.iridescenceThicknessMapIndex.greaterThanEqual( int( 0 ) ), () => {

		const g = sampleBucket( linearBuckets, material.iridescenceThicknessMapIndex, uv, wrap ).g;
		r.iridescenceThickness.assign( mix( material.iridescenceThicknessRange.x, material.iridescenceThicknessRange.y, g ) );

	} );
	If( material.specularIntensityMapIndex.greaterThanEqual( int( 0 ) ), () => {

		r.specularIntensity.assign( r.specularIntensity.mul( sampleBucket( linearBuckets, material.specularIntensityMapIndex, uv, wrap ).a ) );

	} );
	If( material.specularColorMapIndex.greaterThanEqual( int( 0 ) ), () => {

		r.specularColor.assign( r.specularColor.mul( sampleBucket( srgbBuckets, material.specularColorMapIndex, uv, wrap ).rgb ) );

	} );
	// KHR_materials_diffuse_transmission: the factor from the map's alpha, the colour from its RGB.
	if ( layers.diffuseTransmission ) If( material.diffuseTransmissionMapIndex.greaterThanEqual( int( 0 ) ), () => {

		r.diffuseTransmission.assign( r.diffuseTransmission.mul( sampleBucket( linearBuckets, material.diffuseTransmissionMapIndex, uv, wrap ).a ) );

	} );
	if ( layers.diffuseTransmission ) If( material.diffuseTransmissionColorMapIndex.greaterThanEqual( int( 0 ) ), () => {

		r.diffuseTransmissionColor.assign( r.diffuseTransmissionColor.mul( sampleBucket( srgbBuckets, material.diffuseTransmissionColorMapIndex, uv, wrap ).rgb ) );

	} );
	// KHR_materials_diffuse_roughness: the factor × the map's red channel.
	if ( layers.diffuseRoughness ) If( material.diffuseRoughnessMapIndex.greaterThanEqual( int( 0 ) ), () => {

		r.diffuseRoughness.assign( r.diffuseRoughness.mul( sampleBucket( linearBuckets, material.diffuseRoughnessMapIndex, uv, wrap ).r ) );

	} );

	return r;

} );

const processEmissive = Fn( ( [ material, uvCache ], builder ) => {

	const { srgbBuckets } = sceneResources( builder );

	const emissionBase = material.emissive.mul( material.emissiveIntensity ).toVar();

	If( material.emissiveMapIndex.greaterThanEqual( int( 0 ) ), () => {

		const emissiveSample = sampleBucket( srgbBuckets, material.emissiveMapIndex, uvCache.emissiveUV, mapWrap( builder, material.emissiveTransform ) ).toVar();
		// sRGB→linear handled by GPU hardware (sRGB bucket arrays carry SRGBColorSpace → rgba8unorm-srgb)
		emissionBase.assign( emissionBase.mul( emissiveSample.rgb ) );

	} );

	return emissionBase;

} );

// ================================================================================
// MAIN BATCHED SAMPLING FUNCTION
// ================================================================================

// `uvTangent` frames the normal map (triangleUVTangent), `bumpAxes` the bump map (triangleUVAxes).
export const sampleAllMaterialTextures = Fn( ( [ material, uv, geometryNormal, uvTangent, bumpAxes ] ) => {

	const albedo = vec4( 0.0 ).toVar();
	const emissive = vec3( 0.0 ).toVar();
	const metalness = float( 0.0 ).toVar();
	const roughness = float( 0.0 ).toVar();
	const normal = vec3( 0.0 ).toVar();
	const hasTextures = materialHasTextures( material ).toVar();

	// Always use base material values first
	albedo.assign( material.color );
	emissive.assign( material.emissive.mul( material.emissiveIntensity ) );
	metalness.assign( material.metalness );
	roughness.assign( material.roughness );
	normal.assign( geometryNormal );

	If( hasTextures, () => {

		// Compute optimized UV cache with redundancy detection
		const uvCache = UVCache.wrap( computeUVCache( uv, material ) ).toVar();

		// Process samples (bucket nodes read from module-level state)
		albedo.assign( processAlbedo( material, uvCache ) );

		const metalRough = processMetalnessRoughness( material, uvCache );
		metalness.assign( metalRough.x );
		roughness.assign( metalRough.y );

		const currentNormal = processNormal( geometryNormal, material, uvCache, uvTangent ).toVar();
		normal.assign( processBump( currentNormal, material, uvCache, bumpAxes ) );

		emissive.assign( processEmissive( material, uvCache ) );

	} );

	return MaterialSamples( { albedo, emissive, metalness, roughness, normal, hasTextures } );

} );

// Sample displacement map (linear pool) at given UV coordinates.
export const sampleDisplacementMap = Fn( ( [ displacementMapIndex, uv, transform ], builder ) => {

	const { linearBuckets } = sceneResources( builder );

	const result = float( 0.0 ).toVar();

	If( displacementMapIndex.greaterThanEqual( int( 0 ) ), () => {

		result.assign( sampleBucket( linearBuckets, displacementMapIndex, mapUV( uv, transform ), mapWrap( builder, transform ) ).r );

	} );

	return result;

} );
