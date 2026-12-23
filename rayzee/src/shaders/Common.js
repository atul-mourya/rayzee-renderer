import { Fn, wgslFn, float, vec2, vec3, vec4, uvec2, uvec4, int, uint, mat3, If, max, dot, clamp, select, sqrt, abs, floatBitsToUint, bool as tslBool } from 'three/tsl';

import {
	AnisoFrame,
	DotProducts,
	MaterialClassification,
	RayTracingMaterial,
	ShadowMaterial,
} from './Struct.js';
import { usesClearcoatNormals, usesBumpMaps, usesRelativeIOR, usesMetalEdgeTint } from './SceneResources.js';

// Spawn point for a ray leaving a surface, Cycles' classic ray_offset: within 1 unit of the origin,
// 1e-5 along n; beyond, 32 float ULPs per axis toward n. A fixed 1 mm let rays slip out of
// sub-millimetre grooves — a 14 cm camera read up to 14 % bright in its crevices against Cycles.
export const offsetRayOrigin = /*@__PURE__*/ wgslFn( `
	fn offsetRayOrigin( p: vec3f, n: vec3f ) -> vec3f {
		let step = select( vec3<i32>( 32 ), vec3<i32>( -32 ), ( p < vec3f( 0.0 ) ) != ( n < vec3f( 0.0 ) ) );
		let far = bitcast<vec3f>( bitcast<vec3<i32>>( p ) + step );
		return select( far, p + n * 1e-5, abs( p ) < vec3f( 1.0 ) );
	}
` );

// Per kernel, so a rebuild names its functions alike: the WGSL stays the same text and its pipeline cached.
const kernelFunctionCount = new WeakMap();

/**
 * A TSL function a kernel declares once and calls, where a plain `Fn` is inlined at every call site, each copy's
 * variables counted against its caller (WebKit holds a WGSL function's own to 8 KB). Built per kernel, as three's layout
 * functions are cached across shaders: the body may read the kernel's buffers, uniforms and build context, but values
 * of this invocation only through its parameters.
 *
 * @param {string} name - prefix of the WGSL function's name
 * @param {Object<string, string>} layout - parameter types in call order, and `return`
 * @param {function( Array, Object ): Node} body - `( [ ...parameters, ...extras ], builder )`; `extras` are the call's
 *   arguments past the parameters (functions, buffers), and each set of them is a function of its own
 * @returns {function( ...* ): Node}
 */
export function kernelFunction( name, layout, body ) {

	const inputs = Object.keys( layout ).filter( ( key ) => key !== 'return' ).map( ( key ) => ( { name: key, type: layout[ key ] } ) );
	const built = new WeakMap();

	return Fn( ( args, builder ) => {

		// Spread, not `args.slice()`: TSL's argument proxy hands a method call to the first argument.
		const all = [ ...args ];
		const extras = all.slice( inputs.length );
		let fns = built.get( builder );
		if ( ! fns ) built.set( builder, fns = [] );
		let entry = fns.find( ( f ) => f.extras.length === extras.length && f.extras.every( ( e, i ) => e === extras[ i ] ) );
		if ( ! entry ) {

			const fn = Fn( ( params, b ) => body( [ ...params, ...extras ], b ), layout.return );
			const id = kernelFunctionCount.get( builder ) ?? 0;
			kernelFunctionCount.set( builder, id + 1 );
			fn.setLayout( { name: `${name}${id}`, type: layout.return, inputs } );
			fns.push( entry = { extras, fn } );

		}

		return entry.fn( ...all.slice( 0, inputs.length ) );

	} );

}

// Whether `p` stands off the plane through `a` (unit normal `n`) by more than offsetRayOrigin's step: a point on an
// emitter's plane gets none of its light, but rounding puts it a hair to either side, and from its front the emitter's
// edge-on neighbours pass both side tests (the back of a one-sided light lit along its seams).
export const offPlane = ( p, a, n ) => abs( dot( p.sub( a ), n ) ).greaterThan( max( max( abs( p.x ), abs( p.y ) ), max( abs( p.z ), float( 1.0 ) ) ).mul( 1e-5 ) );

// Visibility rays stop this fraction short of the sampled light point: unit-free, and ≫ float
// error, so an emitter coplanar with its fixture is never occluded by it.
export const SHADOW_END = 1.0 - 1e-4;

export const PI = 3.14159;
export const PI_INV = 1.0 / PI;
export const TWO_PI = 2.0 * PI;
export const EPSILON = 1e-6;
export const MIN_ROUGHNESS = 0.05;
export const MIN_CLEARCOAT_ROUGHNESS = 0.089;
export const MAX_ROUGHNESS = 1.0;
export const MIN_PDF = 0.001;

// pbrt-v4's BSDF regularization (TrowbridgeReitzDistribution::Regularize) on the engine's roughness, GGX α = r²: an α
// under 0.3 doubles, kept within [0.1, 0.3].
export const regularizeRoughness = ( r ) => {

	const alpha = r.mul( r );
	return select( alpha.lessThan( 0.3 ), sqrt( clamp( alpha.mul( 2.0 ), 0.1, 0.3 ) ), r );

};

export const REC709_LUMINANCE_COEFFICIENTS = vec3( 0.2126, 0.7152, 0.0722 );

export const FP16_MAX = 65504.0;

// NaN/±Inf guard: mix() propagates NaN, so one firefly would poison a temporal history forever.
export const sanitize1 = ( x, ceiling = 1e7 ) => select( x.equal( x ), x, float( 0.0 ) ).clamp( 0.0, ceiling );
export const sanitizeRGB = ( c, ceiling = 1e7 ) =>
	vec3( sanitize1( c.x, ceiling ), sanitize1( c.y, ceiling ), sanitize1( c.z, ceiling ) );
import { TRI_BLOCKER_SHIFT, TRI_BLOCKER_ALPHA_SHIFT, MATERIAL_DATA_LAYOUT, COMPACT_RECORD_LANES } from '../scene/BufferLayout.js';

export const MATERIAL_SLOTS = MATERIAL_DATA_LAYOUT.SLOTS_PER_MATERIAL;
export const MATERIAL_SLOT = MATERIAL_DATA_LAYOUT.SLOT;
const S = MATERIAL_SLOT;

// XYZ to sRGB color space conversion matrix
export const XYZ_TO_REC709 = mat3(
	3.2404542, - 0.9692660, 0.0556434,
	- 1.5371385, 1.8760108, - 0.2040259,
	- 0.4985314, 0.0415560, 1.0572252
);

export const sRGBToLinear = wgslFn( `
	fn sRGBToLinear( srgbColor: vec3f ) -> vec3f {

		return pow( srgbColor, vec3f( 2.2 ) );

	}
` );

export const square = wgslFn( `
	fn square( x: f32 ) -> f32 {

		return x * x;

	}
` );

export const luminance = wgslFn( `
	fn luminance( color: vec3f ) -> f32 {

		return dot( color, vec3f( 0.2126, 0.7152, 0.0722 ) );

	}
` );

// Power heuristic for multiple importance sampling (balance heuristic, power=2)
export const powerHeuristic = wgslFn( `
	fn powerHeuristic( pdf1: f32, pdf2: f32 ) -> f32 {

		let p1 = pdf1 * pdf1;
		let p2 = pdf2 * pdf2;
		return p1 / max( p1 + p2, ${MIN_PDF} );

	}
` );

// Balance heuristic — optimal for MIS-compensated env map sampling (Karlík et al. 2019)
export const balanceHeuristic = wgslFn( `
	fn balanceHeuristic( pdf1: f32, pdf2: f32 ) -> f32 {

		return pdf1 / max( pdf1 + pdf2, ${MIN_PDF} );

	}
` );

// Construct tangent-bitangent-normal matrix — exact port of GLSL
export const constructTBN = wgslFn( `
	fn constructTBN( N: vec3f ) -> mat3x3f {

		var majorAxis: vec3f;
		if ( abs( N.x ) < 0.999 ) {
			majorAxis = vec3f( 1.0, 0.0, 0.0 );
		} else {
			majorAxis = vec3f( 0.0, 1.0, 0.0 );
		}
		let T = normalize( cross( N, majorAxis ) );
		let B = normalize( cross( N, T ) );
		return mat3x3f( T, B, N );

	}
` );

// The clear coat's normal on N's side (N comes flipped for a back face, or a light behind a thin surface): its own where
// Shade set one and the kernel compiles it, else N.
export const coatNormal = ( N, material, builder ) => {

	if ( ! usesClearcoatNormals( builder ) ) return N;
	const c = material.clearcoatNormal;
	return select( dot( c, c ).equal( 0.0 ), N, select( dot( N, c ).lessThan( 0.0 ), c.negate(), c ) );

};

// Anisotropy tangent frame: arbitrary ONB from N (matching constructTBN + normal mapping),
// rotated by anisotropyRotation. Single source of truth for sampler AND eval/PDF so their
// frames are bit-identical (required for MIS consistency).
export const anisoTangentFrame = Fn( ( [ N, rotation ] ) => {

	const majorAxis = N.x.abs().lessThan( 0.999 ).select( vec3( 1.0, 0.0, 0.0 ), vec3( 0.0, 1.0, 0.0 ) );
	const T0 = N.cross( majorAxis ).normalize();
	const B0 = N.cross( T0 ).normalize();
	const c = rotation.cos();
	const s = rotation.sin();
	return AnisoFrame( { Ta: T0.mul( c ).add( B0.mul( s ) ), Ba: B0.mul( c ).sub( T0.mul( s ) ) } );

} );

// N·L, N·V, N·H, V·H, L·H and the coat's own three, plus the anisotropy frame's projections of H/V/L
// (0 for isotropic materials, so aniso branches gated on anisotropy>0 are a no-op).
export const computeDotProductsAniso = Fn( ( [ N, V, L, material ], builder ) => {

	const H = V.add( L ).toVar();
	const lenSq = dot( H, H ).toVar();
	H.assign( lenSq.greaterThan( EPSILON ).select( H.div( lenSq.sqrt() ), vec3( 0.0, 0.0, 1.0 ) ) );

	const ToH = float( 0.0 ).toVar();
	const BoH = float( 0.0 ).toVar();
	const ToV = float( 0.0 ).toVar();
	const BoV = float( 0.0 ).toVar();
	const ToL = float( 0.0 ).toVar();
	const BoL = float( 0.0 ).toVar();

	If( material.anisotropy.greaterThan( 0.0 ), () => {

		const f = AnisoFrame.wrap( anisoTangentFrame( N, material.anisotropyRotation ) );
		ToH.assign( dot( f.Ta, H ) ); BoH.assign( dot( f.Ba, H ) );
		ToV.assign( dot( f.Ta, V ) ); BoV.assign( dot( f.Ba, V ) );
		ToL.assign( dot( f.Ta, L ) ); BoL.assign( dot( f.Ba, L ) );

	} );

	const NoL = max( dot( N, L ), 0.001 );
	const NoV = max( dot( N, V ), 0.001 );
	const NoH = max( dot( N, H ), 0.001 );
	let coat = { coatNoL: NoL, coatNoV: NoV, coatNoH: NoH };
	if ( usesClearcoatNormals( builder ) ) {

		const Nc = coatNormal( N, material, builder ).toVar();
		coat = { coatNoL: max( dot( Nc, L ), 0.001 ), coatNoV: max( dot( Nc, V ), 0.001 ), coatNoH: max( dot( Nc, H ), 0.001 ) };

	}

	return DotProducts( {
		NoL, NoV, NoH,
		VoH: max( dot( V, H ), 0.001 ),
		LoH: max( dot( L, H ), 0.001 ),
		ToH, BoH, ToV, BoV, ToL, BoL,
		...coat,
	} );

} );

export const calculateFireflyThreshold = wgslFn( `
	fn calculateFireflyThreshold( baseThreshold: f32, bounceIndex: i32, frame: i32 ) -> f32 {

		let depthFactor = 1.0 / ( 1.0 + f32( bounceIndex ) * 0.1 );
		let relaxation = sqrt( f32( frame + 1 ) );
		return baseThreshold * depthFactor * relaxation;

	}
` );

// Apply soft suppression to prevent harsh clipping — exact port of GLSL
const applySoftSuppression = wgslFn( `
	fn applySoftSuppression( value: f32, threshold: f32, dampingFactor: f32 ) -> f32 {

		if ( value <= threshold ) {
			return value;
		}
		let excess = value - threshold;
		let suppressionFactor = threshold / ( threshold + excess * dampingFactor );
		return value * suppressionFactor;

	}
` );

// Apply soft suppression to RGB color while preserving hue — exact port of GLSL
export const applySoftSuppressionRGB = wgslFn( `
	fn applySoftSuppressionRGB( color: vec3f, threshold: f32, dampingFactor: f32 ) -> vec3f {

		let lum = dot( color, vec3f( 0.2126, 0.7152, 0.0722 ) );
		if ( lum <= threshold ) {
			return color;
		}
		let suppressedLum = applySoftSuppression( lum, threshold, dampingFactor );
		if ( lum > ${EPSILON} ) {
			return color * ( suppressedLum / lum );
		}
		return color;

	}
`, [ applySoftSuppression ] );

// Pre-computed material classification for faster branching
export const classifyMaterial = Fn( ( [ metalness, roughness, transmission, clearcoat, emissive, subsurface ] ) => {

	const isMetallic = metalness.greaterThan( 0.7 ).toVar();
	const isRough = roughness.greaterThan( 0.8 );
	const isSmooth = roughness.lessThan( 0.3 ).toVar();
	const isTransmissive = transmission.greaterThan( 0.5 ).toVar();
	const hasClearcoat = clearcoat.greaterThan( 0.5 ).toVar();
	const isSubsurface = subsurface.greaterThan( 0.0 ); // only feeds complexityScore below

	// Fast emissive check using sum
	const emissiveMag = emissive.x.add( emissive.y ).add( emissive.z );
	const isEmissive = emissiveMag.greaterThan( 0.0 ).toVar();

	// Enhanced complexity score with better material importance weighting
	const baseComplexity = float( 0.15 ).mul( float( isMetallic ) )
		.add( float( 0.25 ).mul( float( isSmooth ) ) )
		.add( float( 0.45 ).mul( float( isTransmissive ) ) )
		.add( float( 0.35 ).mul( float( hasClearcoat ) ) )
		.add( float( 0.3 ).mul( float( isEmissive ) ) )
		.add( float( 0.4 ).mul( float( isSubsurface ) ) ); // SSS walks are deep + high-value → keep alive in RR

	// Add material interaction complexity
	const interactionComplexity = float( 0.0 ).toVar();
	If( isMetallic.and( isSmooth ), () => {

		interactionComplexity.addAssign( 0.15 );

	} );
	If( isTransmissive.and( hasClearcoat ), () => {

		interactionComplexity.addAssign( 0.2 );

	} );
	If( isEmissive.and( isTransmissive.or( isMetallic ) ), () => {

		interactionComplexity.addAssign( 0.1 );

	} );

	const complexityScore = clamp( baseComplexity.add( interactionComplexity ), 0.0, 1.0 );

	return MaterialClassification( { isMetallic, isRough, isSmooth, isTransmissive, hasClearcoat, isEmissive, complexityScore } );

} );

// Storage buffer access — flat 1D indexing (WebGPU native)
// No 2D coordinate math needed: directly indexes into the buffer
/**
 * One storage array split over several buffers, for a tree or triangle store past maxStorageBufferBindingSize: element
 * e lives in part ⌊e / perPart⌋. A single node needs no split and is returned as it is, so a scene that fits one
 * buffer compiles exactly the code it always did.
 * @param {Array} parts - storage nodes, all but the last `perPart` vec4 elements long
 * @param {number} perPart
 * @param {'vec4'|'uvec4'} type
 */
export function splitStorage( parts, perPart, type ) {

	return parts.length === 1 ? parts[ 0 ] : { isSplitStorage: true, parts, perPart, type, value: parts[ 0 ].value };

}

/**
 * Elements `base + r` of a {@link splitStorage}, for each offset r in `rows`, all of one record: a part holds whole
 * records, so the part is picked once and every row is read in its branch.
 */
export function storageRows( buffer, base, rows ) {

	const { parts, perPart } = buffer;
	const e = int( base ).toVar();
	const out = rows.map( () => ( { uvec4, uvec2 }[ buffer.type ] ?? vec4 )( 0 ).toVar() );
	const read = ( k ) => () => {

		const at = k === 0 ? e : e.sub( int( perPart * k ) );
		rows.forEach( ( r, j ) => out[ j ].assign( parts[ k ].element( r === 0 ? at : at.add( int( r ) ) ) ) );

	};

	let branch = If( e.lessThan( int( perPart ) ), read( 0 ) );
	for ( let k = 1; k < parts.length - 1; k ++ ) branch = branch.ElseIf( e.lessThan( int( perPart * ( k + 1 ) ) ), read( k ) );
	branch.Else( read( parts.length - 1 ) );
	return out;

}

/** Element `index` of a storage node or of a {@link splitStorage}. */
function storageElement( buffer, index ) {

	return buffer.isSplitStorage ? storageRows( buffer, index, [ 0 ] )[ 0 ] : buffer.element( index );

}

const asNode = ( v ) => ( v?.isNode ? v : int( v ) );

// Element `index · stride + offset`.
export const getDatafromStorageBuffer = ( buffer, index, offset, stride ) =>
	storageElement( buffer, asNode( stride ).mul( asNode( index ) ).add( asNode( offset ) ) );

/**
 * The five uvec4 rows of a triangle record (TRIANGLE_DATA_LAYOUT) live in two GPU buffers: rows
 * 0–2, positions with their packed normals, in `tris.geo`; rows 3–4, UVs, flags and mesh index,
 * in `tris.shade`. One buffer of 80 B a triangle hit the 4 GB storage-buffer limit at 53.6M.
 */
export const TRI_GEO_ROWS = 3;
export const TRI_SHADE_ROWS = 2;

// Without texture coordinates (no material samples a texture) the shade buffer holds only flags and mesh index, one
// uvec2 a triangle: rows 3–4 read as zero UVs around them, 24 B a triangle saved.
export const triangleRow = ( tris, triIndex, row ) => {

	if ( row < TRI_GEO_ROWS && tris.clustered ) return triangleGeoRows( tris, triIndex )[ row ];
	if ( row < TRI_GEO_ROWS ) return getDatafromStorageBuffer( tris.geo, triIndex, int( row ), int( TRI_GEO_ROWS ) );
	if ( ! tris.withoutUV ) return getDatafromStorageBuffer( tris.shade, triIndex, int( row - TRI_GEO_ROWS ), int( TRI_SHADE_ROWS ) );
	if ( row === TRI_GEO_ROWS ) return uvec4( 0 );
	const flagsMesh = storageElement( tris.shade, asNode( triIndex ) );
	return uvec4( 0, 0, flagsMesh.x, flagsMesh.y );

};

const laneOf = ( v, i ) => select( i.equal( uint( 0 ) ), v.x, select( i.equal( uint( 1 ) ), v.y, select( i.equal( uint( 2 ) ), v.z, v.w ) ) );

/**
 * A triangle's three corner rows (positions with packed normals). Clustered (scene/TriangleClusters.js), its corner base
 * and word come from its pair, or, with `leaf` — {@link clusterLeaf} plus the triangle's slot in the leaf being
 * tested — from the leaf node traversal already holds.
 */
export const triangleGeoRows = ( tris, triIndex, leaf = null ) => {

	if ( ! tris.clustered ) return [ 0, 1, 2 ].map( ( r ) => triangleRow( tris, triIndex, r ) );

	const buffer = tris.clustered;
	// Each triangle's [ corner base, word ], two a row.
	const fromPair = () => {

		const t = uint( asNode( triIndex ) ).toVar();
		const pair = storageElement( buffer, int( t.shiftRight( uint( 1 ) ) ) ).toVar();
		const odd = t.bitAnd( uint( 1 ) ).equal( uint( 1 ) );
		return [ int( select( odd, pair.z, pair.x ) ), select( odd, pair.w, pair.y ) ];

	};

	let word, corners;
	if ( leaf ) {

		const slot = uint( leaf.slot ).toVar();
		const rows = leaf.words;
		const row = rows.length === 1 ? rows[ 0 ]
			: rows.length === 2 ? select( slot.lessThan( uint( 4 ) ), rows[ 0 ], rows[ 1 ] )
				: select( slot.lessThan( uint( 4 ) ), rows[ 0 ], select( slot.lessThan( uint( 8 ) ), rows[ 1 ], rows[ 2 ] ) );
		word = laneOf( row, slot.bitAnd( uint( 3 ) ) ).toVar();
		corners = int( leaf.cornerBase ).toVar();
		// A leaf past its node's lanes (NODE_NO_LANES in slot [2]) reads through the pairs.
		if ( tris.clusterNoLanes ) If( corners.equal( int( - 1 ) ), () => {

			const [ c, w ] = fromPair();
			corners.assign( c );
			word.assign( w );

		} );

	} else {

		const [ c, w ] = fromPair();
		corners = c.toVar();
		word = w.toVar();

	}

	return [ 0, 1, 2 ].map( ( k ) => storageElement( buffer, corners.add( int( word.shiftRight( uint( 8 * k ) ).bitAnd( uint( 255 ) ) ) ) ) );

};

/** The leaf context {@link triangleGeoRows} takes, from a triangle leaf node: slot [2] and its lanes 4–15 (`node( k )`). */
export const clusterLeaf = ( tris, cornerBase, node ) => ( {
	cornerBase: int( cornerBase ).toVar(),
	words: Array.from( { length: tris.nodeWordRows }, ( _, k ) => floatBitsToUint( node( k + 1 ) ).toVar() ),
} );

// Unit normal to an octahedral snorm16 pair; GPU twin of packNormalOct in EngineDefaults.
export const packNormalOct = /*@__PURE__*/ wgslFn( `
	fn packNormalOct( n: vec3f ) -> u32 {

		let s = abs( n.x ) + abs( n.y ) + abs( n.z );
		var p = n.xy / max( s, 1e-20 );

		if ( n.z < 0.0 ) {

			let px = ( 1.0 - abs( p.y ) ) * select( -1.0, 1.0, p.x >= 0.0 );
			let py = ( 1.0 - abs( p.x ) ) * select( -1.0, 1.0, p.y >= 0.0 );
			p = vec2f( px, py );

		}

		return pack2x16snorm( p );

	}
` );

// Octahedral snorm16 pair back to a unit normal; mirrors packNormalOct on the CPU.
export const unpackTriangleNormal = /*@__PURE__*/ wgslFn( `
	fn unpackTriangleNormal( packed: u32 ) -> vec3f {

		let e = unpack2x16snorm( packed );
		var nx = e.x;
		var ny = e.y;
		let nz = 1.0 - abs( e.x ) - abs( e.y );

		if ( nz < 0.0 ) {

			let tx = ( 1.0 - abs( ny ) ) * select( -1.0, 1.0, nx >= 0.0 );
			let ty = ( 1.0 - abs( nx ) ) * select( -1.0, 1.0, ny >= 0.0 );
			nx = tx;
			ny = ty;

		}

		return normalize( vec3f( nx, ny, nz ) );

	}
` );

// Reconstruct mat3 from two vec4s — exact port of GLSL
export const arrayToMat3 = wgslFn( `
	fn arrayToMat3( data1: vec4f, data2: vec4f ) -> mat3x3f {

		return mat3x3f(
			data1.xyz,
			vec3f( data1.w, data2.xy ),
			vec3f( data2.zw, 1.0 )
		);

	}
` );

export const getMaterial = Fn( ( [ materialIndex, materialBuffer ], builder ) => {

	const data0 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.COLOR_METALNESS ), int( MATERIAL_SLOTS ) ).toVar();
	const data1 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.EMISSIVE_ROUGHNESS ), int( MATERIAL_SLOTS ) ).toVar();
	const data2 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.IOR_TRANSMISSION ), int( MATERIAL_SLOTS ) ).toVar();
	const data3 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.ATTENUATION ), int( MATERIAL_SLOTS ) ).toVar();
	const data4 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.DISPERSION_SHEEN ), int( MATERIAL_SLOTS ) ).toVar();
	const data5 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.SHEEN_COLOR ), int( MATERIAL_SLOTS ) ).toVar();
	const data6 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.SPECULAR ), int( MATERIAL_SLOTS ) ).toVar();
	const data7 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.IRIDESCENCE ), int( MATERIAL_SLOTS ) ).toVar();
	const data8 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.MAP_INDICES_A ), int( MATERIAL_SLOTS ) ).toVar();
	const data9 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.MAP_INDICES_B ), int( MATERIAL_SLOTS ) ).toVar();
	const data10 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.OPACITY_ALPHA ), int( MATERIAL_SLOTS ) ).toVar();
	const data11 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.ALPHA_MODE ), int( MATERIAL_SLOTS ) ).toVar();
	const data12 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.BUMP_DISPLACEMENT ), int( MATERIAL_SLOTS ) ).toVar();
	const data13 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.ALBEDO_TRANSFORM_A ), int( MATERIAL_SLOTS ) ).toVar();
	const data14 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.ALBEDO_TRANSFORM_B ), int( MATERIAL_SLOTS ) ).toVar();
	const data15 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.NORMAL_TRANSFORM_A ), int( MATERIAL_SLOTS ) ).toVar();
	const data16 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.NORMAL_TRANSFORM_B ), int( MATERIAL_SLOTS ) ).toVar();
	const data17 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.ROUGHNESS_TRANSFORM_A ), int( MATERIAL_SLOTS ) ).toVar();
	const data18 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.ROUGHNESS_TRANSFORM_B ), int( MATERIAL_SLOTS ) ).toVar();
	const data19 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.METALNESS_TRANSFORM_A ), int( MATERIAL_SLOTS ) ).toVar();
	const data20 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.METALNESS_TRANSFORM_B ), int( MATERIAL_SLOTS ) ).toVar();
	const data21 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.EMISSIVE_TRANSFORM_A ), int( MATERIAL_SLOTS ) ).toVar();
	const data22 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.EMISSIVE_TRANSFORM_B ), int( MATERIAL_SLOTS ) ).toVar();
	const data23 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.BUMP_TRANSFORM_A ), int( MATERIAL_SLOTS ) ).toVar();
	const data24 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.BUMP_TRANSFORM_B ), int( MATERIAL_SLOTS ) ).toVar();
	const data25 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.DISPLACEMENT_TRANSFORM_A ), int( MATERIAL_SLOTS ) ).toVar();
	const data26 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.DISPLACEMENT_TRANSFORM_B ), int( MATERIAL_SLOTS ) ).toVar();
	const data27 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.SUBSURFACE_A ), int( MATERIAL_SLOTS ) ).toVar();
	const data28 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.SUBSURFACE_B ), int( MATERIAL_SLOTS ) ).toVar();
	const data29 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.SUBSURFACE_C ), int( MATERIAL_SLOTS ) ).toVar();
	const data30 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.EXT_MAP_INDICES_A ), int( MATERIAL_SLOTS ) ).toVar();
	const data31 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.EXT_MAP_INDICES_B ), int( MATERIAL_SLOTS ) ).toVar();
	const data32 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.EXT_MAP_INDICES_C ), int( MATERIAL_SLOTS ) ).toVar();
	// Only a material with diffuse transmission, or a coat that can have a normal of its own, reads this slot.
	const data33 = vec4( - 1.0, - 1.0, - 1.0, 1.0 ).toVar();
	const transmits = data5.a.greaterThan( 0.0 );
	If( usesClearcoatNormals( builder ) ? transmits.or( data9.b.greaterThan( 0.0 ) ) : transmits, () => {

		data33.assign( getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.EXT_MAP_INDICES_D ), int( MATERIAL_SLOTS ) ) );

	} );

	const data34 = vec4( 0.0 ).toVar();
	const bumped = data9.g.greaterThanEqual( 0.0 );
	const crosses = data2.g.greaterThan( 0.0 ).or( data27.a.greaterThan( 0.0 ) );
	const metal = data0.a.greaterThan( 0.0 );
	const reads = [ usesBumpMaps( builder ) && bumped, usesRelativeIOR( builder ) && crosses, usesMetalEdgeTint( builder ) && metal ].filter( Boolean );
	if ( reads.length ) If( reads.reduce( ( a, b ) => a.or( b ) ), () => {

		data34.assign( getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.BUMP ), int( MATERIAL_SLOTS ) ) );

	} );

	return RayTracingMaterial( {
		color: vec4( data0.rgb, 1.0 ),
		metalness: data0.a,
		emissive: data1.rgb,
		roughness: data1.a,
		ior: data2.r,
		transmission: data2.g,
		thickness: data2.b,
		emissiveIntensity: data2.a,
		attenuationColor: data3.rgb,
		attenuationDistance: data3.a,
		dispersion: data4.r,
		sheen: data4.b,
		sheenRoughness: data4.a,
		sheenColor: data5.rgb,
		specularIntensity: data6.r,
		specularColor: data6.gba,
		iridescence: data7.r,
		iridescenceIOR: data7.g,
		iridescenceThicknessRange: data7.ba,
		subsurfaceColor: data27.rgb,
		subsurface: data27.a,
		subsurfaceRadius: data28.rgb,
		subsurfaceRadiusScale: data28.a,
		subsurfaceAnisotropy: data29.r,
		anisotropy: data29.g,
		anisotropyRotation: data29.b,
		anisotropyMapIndex: int( data29.a ),
		transmissionMapIndex: int( data30.r ),
		clearcoatMapIndex: int( data30.g ),
		clearcoatRoughnessMapIndex: int( data30.b ),
		sheenColorMapIndex: int( data30.a ),
		sheenRoughnessMapIndex: int( data31.r ),
		iridescenceMapIndex: int( data31.g ),
		iridescenceThicknessMapIndex: int( data31.b ),
		specularIntensityMapIndex: int( data31.a ),
		specularColorMapIndex: int( data32.r ),
		diffuseTransmission: data5.a,
		diffuseTransmissionColor: data32.gba,
		diffuseTransmissionMapIndex: int( data33.r ),
		diffuseTransmissionColorMapIndex: int( data33.g ),
		diffuseRoughness: data4.g,
		diffuseRoughnessMapIndex: int( data11.a ),
		albedoMapIndex: int( data8.r ),
		normalMapIndex: int( data8.g ),
		roughnessMapIndex: int( data8.b ),
		metalnessMapIndex: int( data8.a ),
		emissiveMapIndex: int( data9.r ),
		bumpMapIndex: int( data9.g ),
		clearcoat: data9.b,
		clearcoatRoughness: data9.a,
		clearcoatNormalMapIndex: int( data33.b ),
		clearcoatNormalScale: data33.a,
		clearcoatNormal: vec3( 0.0 ),
		opacity: data10.r,
		side: int( data10.g ),
		transparent: data10.b,
		alphaTest: data10.a,
		alphaMode: int( data11.r ),
		depthWrite: int( data11.g ),
		normalScale: vec2( data11.b, data11.b ),
		bumpScale: data12.r,
		bumpDistance: data34.r,
		bumpMapSize: data34.gb,
		relativeIOR: data34.a,
		displacementScale: data12.g,
		displacementMapIndex: int( data12.b ),
		displacementBias: data12.a,
		albedoTransform: arrayToMat3( { data1: data13, data2: data14 } ),
		normalTransform: arrayToMat3( { data1: data15, data2: data16 } ),
		roughnessTransform: arrayToMat3( { data1: data17, data2: data18 } ),
		metalnessTransform: arrayToMat3( { data1: data19, data2: data20 } ),
		emissiveTransform: arrayToMat3( { data1: data21, data2: data22 } ),
		bumpTransform: arrayToMat3( { data1: data23, data2: data24 } ),
		displacementTransform: arrayToMat3( { data1: data25, data2: data26 } ),
	} );

} );

// Synthetic diffuse-white material for the analytic ground-plane shadow catcher.
// No geometry/material buffer is involved — the plane is shaded as a matte Lambertian
// so the direct-lighting estimator yields an irradiance-weighted shadow ratio (the
// diffuse BRDF is constant and cancels in shadowed/unoccluded). All fields are set to
// inert defaults; only color/roughness/metalness/transmission affect the lighting path.
export const diffuseGroundMaterial = Fn( () => {

	const idn = mat3( 1, 0, 0, 0, 1, 0, 0, 0, 1 );
	return RayTracingMaterial( {
		color: vec4( 1.0, 1.0, 1.0, 1.0 ),
		emissive: vec3( 0.0 ),
		emissiveIntensity: float( 0.0 ),
		roughness: float( 1.0 ),
		metalness: float( 0.0 ),
		ior: float( 1.5 ),
		transmission: float( 0.0 ),
		thickness: float( 0.0 ),
		clearcoat: float( 0.0 ),
		clearcoatRoughness: float( 0.0 ),
		clearcoatNormalMapIndex: int( - 1 ),
		clearcoatNormalScale: float( 1.0 ),
		clearcoatNormal: vec3( 0.0 ),
		opacity: float( 1.0 ),
		transparent: float( 0.0 ),
		attenuationColor: vec3( 1.0 ),
		attenuationDistance: float( 0.0 ),
		dispersion: float( 0.0 ),
		sheen: float( 0.0 ),
		sheenRoughness: float( 1.0 ),
		sheenColor: vec3( 0.0 ),
		specularIntensity: float( 1.0 ),
		specularColor: vec3( 1.0 ),
		alphaTest: float( 0.0 ),
		alphaMode: int( 0 ),
		side: int( 0 ),
		depthWrite: int( 1 ),
		albedoMapIndex: int( - 1 ),
		emissiveMapIndex: int( - 1 ),
		normalMapIndex: int( - 1 ),
		bumpMapIndex: int( - 1 ),
		bumpScale: float( 1.0 ),
		bumpDistance: float( 0.0 ),
		bumpMapSize: vec2( 0.0 ),
		relativeIOR: float( 0.0 ),
		displacementScale: float( 0.0 ),
		displacementBias: float( 0.0 ),
		metalnessMapIndex: int( - 1 ),
		roughnessMapIndex: int( - 1 ),
		displacementMapIndex: int( - 1 ),
		normalScale: vec2( 1.0, 1.0 ),
		albedoTransform: idn,
		emissiveTransform: idn,
		normalTransform: idn,
		bumpTransform: idn,
		metalnessTransform: idn,
		roughnessTransform: idn,
		displacementTransform: idn,
		iridescence: float( 0.0 ),
		iridescenceIOR: float( 1.3 ),
		iridescenceThicknessRange: vec2( 100.0, 400.0 ),
		subsurface: float( 0.0 ),
		subsurfaceColor: vec3( 1.0 ),
		subsurfaceRadius: vec3( 1.0, 0.2, 0.1 ),
		subsurfaceRadiusScale: float( 1.0 ),
		subsurfaceAnisotropy: float( 0.0 ),
		anisotropy: float( 0.0 ),
		anisotropyRotation: float( 0.0 ),
		anisotropyMapIndex: int( - 1 ),
		transmissionMapIndex: int( - 1 ),
		clearcoatMapIndex: int( - 1 ),
		clearcoatRoughnessMapIndex: int( - 1 ),
		sheenColorMapIndex: int( - 1 ),
		sheenRoughnessMapIndex: int( - 1 ),
		iridescenceMapIndex: int( - 1 ),
		iridescenceThicknessMapIndex: int( - 1 ),
		specularIntensityMapIndex: int( - 1 ),
		specularColorMapIndex: int( - 1 ),
		diffuseTransmission: float( 0.0 ),
		diffuseTransmissionColor: vec3( 1.0 ),
		diffuseTransmissionMapIndex: int( - 1 ),
		diffuseTransmissionColorMapIndex: int( - 1 ),
		diffuseRoughness: float( 0.0 ),
		diffuseRoughnessMapIndex: int( - 1 ),
	} );

} );

// ── Shadow material thin reader (7 slot reads instead of 27) ─────────────
// Only fetches fields needed by traceShadowRay: alpha, transmission, attenuation, albedo transform.

export const getShadowMaterial = Fn( ( [ materialIndex, materialBuffer ] ) => {

	const data2 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.IOR_TRANSMISSION ), int( MATERIAL_SLOTS ) ).toVar();
	const data3 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.ATTENUATION ), int( MATERIAL_SLOTS ) ).toVar();
	const data8 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.MAP_INDICES_A ), int( MATERIAL_SLOTS ) ).toVar();
	const data10 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.OPACITY_ALPHA ), int( MATERIAL_SLOTS ) ).toVar();
	const data11 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.ALPHA_MODE ), int( MATERIAL_SLOTS ) ).toVar();
	const data13 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.ALBEDO_TRANSFORM_A ), int( MATERIAL_SLOTS ) ).toVar();
	const data14 = getDatafromStorageBuffer( materialBuffer, materialIndex, int( S.ALBEDO_TRANSFORM_B ), int( MATERIAL_SLOTS ) ).toVar();

	return ShadowMaterial( {
		color: vec4( 1.0 ), // Shadow path never samples full textures; color.a is always 1.0
		ior: data2.r,
		transmission: data2.g,
		attenuationColor: data3.rgb,
		attenuationDistance: data3.a,
		albedoMapIndex: int( data8.r ),
		opacity: data10.r,
		transparent: data10.b,
		alphaTest: data10.a,
		alphaMode: int( data11.r ),
		albedoTransform: arrayToMat3( { data1: data13, data2: data14 } ),
	} );

} );

/** What one glass crossing tints the light by: √ base colour, so a way in and out takes the colour once (Cycles). */
export const transmissionTint = ( color ) => sqrt( clamp( color, vec3( 0.0 ), vec3( 1.0 ) ) );

/** Whether a shadow ray's transmittance, a colour, lets any light through. */
export const passesLight = ( transmittance ) => transmittance.x.add( transmittance.y ).add( transmittance.z ).greaterThan( 0.0 );

// ================================================================================
// INSTANCE TRANSFORMS
// ================================================================================

/**
 * The three rows of an instance's world-to-object matrix, read off its TLAS leaf.
 * A BVH node is 16 floats and the BLAS pointer needs four, so the affine inverse
 * rides along in the rest — no second binding, which matters on a backend that
 * allows ten storage buffers per stage.
 */
// Does a hit on a triangle with these flags settle the shadow ray without a material fetch? `alphaShadows` is the
// kernel's switch (SceneResources); null means alpha is never tested.
export const shadowFlagsSettle = ( flags, alphaShadows ) => {

	const bit = ( shift ) => flags.shiftRight( uint( shift ) ).bitAnd( uint( 1 ) ).equal( uint( 1 ) );
	const alphaOff = alphaShadows ? alphaShadows.equal( int( 0 ) ) : tslBool( true );
	return bit( TRI_BLOCKER_SHIFT ).or( bit( TRI_BLOCKER_ALPHA_SHIFT ).and( alphaOff ) );

};

// Whether these flags' material is alpha-tested and otherwise solid: where alpha is tested, a hit on it may yet block.
export const shadowFlagsAlphaTested = ( flags ) => flags.shiftRight( uint( TRI_BLOCKER_ALPHA_SHIFT ) ).bitAnd( uint( 1 ) ).equal( uint( 1 ) );

// A packed copy record's rotation (BufferLayout packCopyRecord): three components of 20 bits, the dropped one rebuilt.
const copyRotation = /*@__PURE__*/ wgslFn( `
	fn copyRotation( lo: u32, hi: u32 ) -> vec4f {

		let q = vec3f( f32( lo & 0xFFFFFu ), f32( ( lo >> 20u ) | ( ( hi & 0xFFu ) << 12u ) ), f32( ( hi >> 8u ) & 0xFFFFFu ) );
		let v = ( q * ( 2.0f / 1048575.0f ) - 1.0f ) * 0.70710678f;
		let big = sqrt( max( 0.0f, 1.0f - dot( v, v ) ) );
		let k = hi >> 28u;
		if ( k == 0u ) { return vec4f( big, v ); }
		if ( k == 1u ) { return vec4f( v.x, big, v.yz ); }
		if ( k == 2u ) { return vec4f( v.xy, big, v.z ); }
		return vec4f( v, big );

	}
` );

export const instanceRows = ( bvhBuffer, leafIndex ) => {

	// Over copy clusters an instance is a 3-vec4 copy record, which can straddle two parts: read per element.
	const records = bvhBuffer.value?.copyRecordBase;
	if ( records !== undefined && bvhBuffer.value?.compactCopies ) {

		// Packed (the compact layout): origin, rotation and inverse scales, rebuilt into the same rows.
		const stride = COMPACT_RECORD_LANES / 4;
		const a = getDatafromStorageBuffer( bvhBuffer, leafIndex, int( records ), int( stride ) ).toVar();
		const b = getDatafromStorageBuffer( bvhBuffer, leafIndex, int( records + 1 ), int( stride ) ).toVar();
		const decode = () => {

			const q = copyRotation( { lo: floatBitsToUint( a.w ), hi: floatBitsToUint( b.x ) } ).toVar();
			const { x, y, z, w } = q;
			const cols = [
				vec3( float( 1 ).sub( y.mul( y ).add( z.mul( z ) ).mul( 2 ) ), x.mul( y ).add( w.mul( z ) ).mul( 2 ), x.mul( z ).sub( w.mul( y ) ).mul( 2 ) ),
				vec3( x.mul( y ).sub( w.mul( z ) ).mul( 2 ), float( 1 ).sub( x.mul( x ).add( z.mul( z ) ).mul( 2 ) ), y.mul( z ).add( w.mul( x ) ).mul( 2 ) ),
				vec3( x.mul( z ).add( w.mul( y ) ).mul( 2 ), y.mul( z ).sub( w.mul( x ) ).mul( 2 ), float( 1 ).sub( x.mul( x ).add( y.mul( y ) ).mul( 2 ) ) ),
			];
			return cols.map( ( c, i ) => {

				const r = c.mul( [ b.y, b.z, b.w ][ i ] ).toVar();
				return vec4( r, r.dot( a.xyz ).negate() );

			} );

		};

		const overflow = bvhBuffer.value.copyOverflowBase;
		if ( overflow === undefined ) return decode().map( ( r ) => r.toVar() );
		// A sheared copy's slot names its 12-lane record in the overflow table.
		const rows = [ vec4( 0 ).toVar(), vec4( 0 ).toVar(), vec4( 0 ).toVar() ];
		If( floatBitsToUint( b.x ).shiftRight( uint( 31 ) ).equal( uint( 1 ) ), () => {

			const at = floatBitsToUint( a.w );
			rows.forEach( ( r, k ) => r.assign( getDatafromStorageBuffer( bvhBuffer, at, int( overflow + k ), int( 3 ) ) ) );

		} ).Else( () => {

			decode().forEach( ( r, k ) => rows[ k ].assign( r ) );

		} );
		return rows;

	}

	if ( records !== undefined ) return [ 0, 1, 2 ].map( ( row ) => getDatafromStorageBuffer( bvhBuffer, leafIndex, int( records + row ), int( 3 ) ) );
	if ( bvhBuffer.isSplitStorage ) return storageRows( bvhBuffer, int( leafIndex ).mul( 4 ), [ 1, 2, 3 ] );
	return [
		getDatafromStorageBuffer( bvhBuffer, leafIndex, int( 1 ), int( 4 ) ),
		getDatafromStorageBuffer( bvhBuffer, leafIndex, int( 2 ), int( 4 ) ),
		getDatafromStorageBuffer( bvhBuffer, leafIndex, int( 3 ), int( 4 ) )
	];

};

/** Object-space normal to world: transpose of the world-to-object basis. */
export const instanceNormalToWorld = ( rows, n ) => vec3(
	vec3( rows[ 0 ].x, rows[ 1 ].x, rows[ 2 ].x ).dot( n ),
	vec3( rows[ 0 ].y, rows[ 1 ].y, rows[ 2 ].y ).dot( n ),
	vec3( rows[ 0 ].z, rows[ 1 ].z, rows[ 2 ].z ).dot( n )
);

/**
 * A face normal, built from an object-space cross product, put into world space. It takes the
 * same inverse-transpose as a shading normal, but a mirroring placement reverses which way the
 * triangle winds, so the sign of the placement's determinant has to come with it or the face
 * points into the surface instead of out of it.
 *
 * Inline nodes rather than a wgslFn: a WGSL function here is a real call in the shade kernel and
 * measured 0.6 ms per sample on a scene that never even reaches this branch.
 */
export const instanceFaceNormalToWorld = ( rows, n ) => {

	const det = rows[ 0 ].xyz.dot( rows[ 1 ].xyz.cross( rows[ 2 ].xyz ) );
	return instanceNormalToWorld( rows, n ).mul( det.sign() );

};

/**
 * Object-space direction to world. Tangents transform by the forward matrix, not the
 * inverse-transpose that normals use, so the 3x3 is inverted here — once per shaded
 * hit, which is far cheaper than carrying a second matrix through every BVH node.
 */
export const instanceDirToWorld = /*@__PURE__*/ wgslFn( `
	fn instanceDirToWorld( r0: vec3f, r1: vec3f, r2: vec3f, v: vec3f ) -> vec3f {

		// Rows of world-to-object; its inverse has columns cross(r1,r2), cross(r2,r0), cross(r0,r1).
		let c0 = cross( r1, r2 );
		let det = dot( r0, c0 );
		// Relative: for a uniform scale s this determinant is s⁻³, so a fixed floor would call a
		// heavily scaled-up instance singular and leave the direction untransformed.
		let magnitude = length( r0 ) * length( r1 ) * length( r2 );
		if ( abs( det ) <= 1e-12f * magnitude ) { return v; }

		let inv = 1.0f / det;
		return ( c0 * v.x + cross( r2, r0 ) * v.y + cross( r0, r1 ) * v.z ) * inv;

	}
` );

/** Object-space point to world: undo the inverse translation, then the inverse basis. */
export const instancePointToWorld = ( rows, p ) => instanceDirToWorld( {
	r0: rows[ 0 ].xyz, r1: rows[ 1 ].xyz, r2: rows[ 2 ].xyz,
	v: p.sub( vec3( rows[ 0 ].w, rows[ 1 ].w, rows[ 2 ].w ) )
} );
