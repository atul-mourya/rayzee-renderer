/**
 * Packed buffer manager for wavefront path tracing — one storage buffer per data category.
 * RAY/HIT are SoA-within-a-buffer (field `slot` of element `id` lives at `id + slot*_cap`).
 *
 * Both are GPU-only: every lane is written by a kernel before anything reads it and none
 * is ever read back, so they carry no CPU array (see gpuOnlyStorageAttribute).
 */

import {
	storage, uintBitsToFloat, floatBitsToUint, vec2, vec3, vec4, uvec4, uint, int, float, clamp,
	packSnorm2x16, packUnorm2x16, unpackSnorm2x16, unpackUnorm2x16, select, floor, log2, exp2, max, abs,
} from 'three/tsl';
import { gpuOnlyStorageAttribute } from '../shaders/ThreePatches.js';
import { packNormalOct, unpackTriangleNormal } from '../shaders/Common.js';
import { createLogger, fmt } from '../Logger.js';

const log = createLogger( 'gpu' );

export const RAY_STRIDE = 7;
export const HIT_STRIDE = 3;
// Per-pixel G-buffer (first-hit MRT staging): 1 uvec4/pixel — half-packed normal/depth/albedo
// (pack2x16, no f32 bitcast); read by FinalWrite:
//   .x=packSnorm2x16(normal.xy)  .y=packSnorm2x16(normal.z, depth)  .z=packUnorm2x16(albedo.rg)
//   .w=packUnorm2x16(albedo.b, normHitDist)
// normHitDist is written by Shade; writeGBuffer preserves it so the DDFA albedo commits can't zero it.
// Separate buffer from RAY (per-pixel, not per-ray×S) — written by Generate/Shade bounce-0.
export const GBUFFER_STRIDE = 1;

export const RAY = {
	ORIGIN_META: 0, // vec4(origin.xyz, uintBitsToFloat(perRayBounces | sssSteps<<8 | lobeCounts<<16)); pixelIndex == rayID
	DIR_FLAGS: 1, // vec4(direction.xyz, uintBitsToFloat(bounceFlags))
	THROUGHPUT_PDF: 2, // vec4(throughput.xyz, pdf)
	RADIANCE_ALPHA: 3, // vec4(radiance.xyz, alpha)
	MEDIUM_STACK: 4, // vec4(uintBitsToFloat(stackDepth|transTraversals<<8|wavelength<<16), ior1, ior2, ior3)
	MEDIUM_SIGMA_A: 5, // vec4(sigmaA.xyz, featTP.w) — Beer-Lambert absorption (KHR_materials_volume + SSS) + DDFA feature-throughput tint
	SSS_SIGMA_S: 6, // vec4(sigmaS.xyz, g) — SSS scattering coeff + Henyey-Greenstein anisotropy (sigmaS==0 ⇒ glass)
};

// uvec4 so packed lanes keep their exact bits — an f32 lane may canonicalise a NaN pattern.
export const HIT = {
	DIST_TRI_BARY: 0, // uvec4(bits(distance), triIndex, bits(bary.u), bits(bary.v))
	// The geometric normal rides as one oct16 word (it was interpolated from oct16 triangle
	// normals to begin with), which leaves the instance leaf a full 32-bit lane of its own.
	NORMAL_MAT: 1, // uvec4(octNormal, matIndex, instanceLeaf + 1, 0)
	// The path's RNG state, here rather than in a buffer of its own: Shade was at the device's
	// 10 storage buffers, and the second triangle buffer needed the slot. Extend never writes it.
	// Bidirectional mode keeps the path's MIS partial sums in .y/.z.
	RNG: 2, // uvec4(rngState, bits(dVCM), bits(dVC), 0)
	// Bidirectional only: a camera vertex awaiting its connection, or a light path's emission.
	VERTEX: 3, // 4 slots, a vertex record (see writeVertexRecord)
};

// Set in the hit's instance lane where the camera's own rays pass the object (userData.visibleToCamera false).
export const HIT_HIDDEN_FROM_CAMERA = 0x80000000;

// Bidirectional: the light vertex cache follows the path regions — Shade has no binding left.
export const HIT_STRIDE_BIDIRECTIONAL = HIT_STRIDE + 4;
export const LIGHT_VERTEX_STRIDE = 4;

// SoA region stride, baked into the shader graph at build time; single instance, rebuilt on resize.
let _cap = 0;
let _lightVertexBase = 0;
// The G-buffer is the hit buffer's last region, one uvec4 a path: in a buffer of its own it took Shade's tenth binding.
let _gBufferBase = 0;

const soa = ( id, slot ) => ( slot === 0 ? id : id.add( slot * _cap ) );

export class PackedRayBuffer {

	// `capacity` is the exact paths-in-flight budget B (Blender-style path pool). It is DECOUPLED from
	// image resolution and fixed for the device — the image is streamed through the pool in row bands
	// (see docs/internal/specs/wavefront-chunked-pool.md), so the SoA stride _cap never changes with
	// resolution and the wavefront kernels are built once (no resize-triggered WGSL regen).
	constructor( capacity = 0, lightVertices = 0 ) {

		this.capacity = 0;
		this.lightVertices = 0;
		this._attrs = {};

		// Each: { rw: StorageBufferNode, ro: StorageBufferNode } over one shared GPU buffer.
		this.rayBuffer = null;
		this.hitBuffer = null;

		if ( capacity > 0 ) this.allocate( capacity, lightVertices );

	}

	/**
	 * @param {number} capacity - paths in flight
	 * @param {number} [lightVertices] - light vertex cache slots; non-zero selects the bidirectional layout
	 */
	allocate( capacity, lightVertices = 0 ) {

		this.dispose();

		this.capacity = capacity;
		this.lightVertices = lightVertices;
		_cap = capacity;
		const hitSlots = lightVertices > 0 ? HIT_STRIDE_BIDIRECTIONAL : HIT_STRIDE;
		_lightVertexBase = capacity * hitSlots;
		_gBufferBase = _lightVertexBase + lightVertices * LIGHT_VERTEX_STRIDE;

		// count=0 so StorageBufferNode.getHash() shares the buffer → RW and RO nodes bind the same GPU data.
		const rayCount = capacity * RAY_STRIDE;
		const rayAttr = gpuOnlyStorageAttribute( rayCount, 4 );
		this._attrs.ray = rayAttr;
		this.rayBuffer = {
			rw: storage( rayAttr, 'vec4' ),
			ro: storage( rayAttr, 'vec4' ).toReadOnly(),
		};

		const hitCount = _gBufferBase + capacity * GBUFFER_STRIDE;
		const hitAttr = gpuOnlyStorageAttribute( hitCount, 4, Uint32Array );
		this._attrs.hit = hitAttr;
		this.hitBuffer = {
			rw: storage( hitAttr, 'uvec4' ),
			ro: storage( hitAttr, 'uvec4' ).toReadOnly(),
		};

		// Kept for the [gpu] startup summary in PathTracer._buildWavefrontKernels.
		this.rayBytes = rayCount * 16;
		this.hitBytes = hitCount * 16;
		this.totalBytes = this.rayBytes + this.hitBytes;

		log.debug( `ray pool capacity ${fmt.n( capacity )} · ${fmt.mb( this.totalBytes )} (rays ${fmt.mb( this.rayBytes )} · hits ${fmt.mb( this.hitBytes )})` );

	}

	// Reallocates if a larger budget or a different light vertex cache is requested; returns true if it did.
	resize( capacity, lightVertices = 0 ) {

		if ( capacity <= this.capacity && this.capacity > 0 && lightVertices === this.lightVertices ) return false;
		this.allocate( capacity, lightVertices );
		return true;

	}

	dispose() {

		this._attrs.ray?.dispose();
		this._attrs.hit?.dispose();
		this._attrs = {};
		this.rayBuffer = null;
		this.hitBuffer = null;
		this.capacity = 0;
		this.lightVertices = 0;

	}

}

// TSL accessor helpers — call inside Fn() scopes. `buf` is the .rw/.ro StorageBufferNode, `id` a uint node.

export const readRayOrigin = ( buf, id ) =>
	buf.element( soa( id, RAY.ORIGIN_META ) ).xyz;

export const readRayDirection = ( buf, id ) =>
	buf.element( soa( id, RAY.DIR_FLAGS ) ).xyz;

export const readRayBounceFlags = ( buf, id ) =>
	floatBitsToUint( buf.element( soa( id, RAY.DIR_FLAGS ) ).w );

export const readRayThroughput = ( buf, id ) =>
	buf.element( soa( id, RAY.THROUGHPUT_PDF ) ).xyz;

export const readRayPdf = ( buf, id ) =>
	buf.element( soa( id, RAY.THROUGHPUT_PDF ) ).w;

export const readRayRadiance = ( buf, id ) =>
	buf.element( soa( id, RAY.RADIANCE_ALPHA ) );

// ── Per-pixel G-buffer (first-hit MRT). 1 uvec4/pixel (AoS), pack2x16 lanes. ──
// normal: raw unit vec3; depth: linear [0,1]; albedo: vec3 [0,1]. Packed values live in u32 lanes
// verbatim (no f32 bitcast) so NaN-range bit patterns (snorm ±1 → 0x7FFF) survive store/load intact.
// One uvec4 per pixel (stride 1); AoS base = pixelIndex * GBUFFER_STRIDE.
const gbLane = ( pixelIndex ) => uint( pixelIndex ).mul( GBUFFER_STRIDE ).add( _gBufferBase );

// hitDist = null keeps the lane's current normHitDist. `unlikely` (a bool node) marks a guide whose path took glass's
// less likely branch: FinalWrite leaves it out of the average. It rides as the sign of the depth, which is never
// negative; the floor keeps the sign of a depth that would round to 0.
export const writeGBuffer = ( buf, pixelIndex, normal, depth, albedo, hitDist = null, unlikely = null ) => {

	const lane = gbLane( pixelIndex );
	const h = hitDist === null ? unpackUnorm2x16( buf.element( lane ).w ).y : float( hitDist );
	const d = unlikely === null ? depth : select( unlikely, max( depth, 1 / 16384 ).negate(), depth );
	return buf.element( lane ).assign( uvec4(
		packSnorm2x16( vec2( normal.x, normal.y ) ),
		packSnorm2x16( vec2( normal.z, d ) ),
		packUnorm2x16( vec2( albedo.x, albedo.y ) ),
		packUnorm2x16( vec2( albedo.z, h ) ),
	) );

};

export const writeGBufferHitDist = ( buf, pixelIndex, normHitDist ) => {

	const lane = gbLane( pixelIndex );
	const cur = buf.element( lane ).toVar();
	return buf.element( lane ).assign( uvec4(
		cur.x, cur.y, cur.z,
		packUnorm2x16( vec2( unpackUnorm2x16( cur.w ).x, normHitDist ) ),
	) );

};

export const readGBuffer = ( buf, pixelIndex ) => buf.element( gbLane( pixelIndex ) );

export const gbDecodeHitDist = ( packed ) => unpackUnorm2x16( packed.w ).y;

// Decode for FinalWrite. normalDepth.xyz matches the prior path (normal*0.5+0.5), .w = raw depth.
export const gbDecodeNormalDepth = ( packed ) => {

	const nxy = unpackSnorm2x16( packed.x );
	const nzd = unpackSnorm2x16( packed.y );
	return vec4( vec3( nxy.x, nxy.y, nzd.x ).mul( 0.5 ).add( 0.5 ), abs( nzd.y ) );

};

// Whether writeGBuffer was told the guide is `unlikely`.
export const gbDecodeUnlikely = ( packed ) => unpackSnorm2x16( packed.y ).y.lessThan( 0.0 );

export const gbDecodeAlbedo = ( packed ) =>
	vec3( unpackUnorm2x16( packed.z ), unpackUnorm2x16( packed.w ).x );

// .w packs per-ray bounce state: perRayBounces (bits 0-7) | sssSteps (bits 8-15) | transparentCount
// (bits 16-21), each masked so an overrun can't bleed into its neighbour. pixelIndex is NOT stored —
// it equals rayID (one ray per pixel).
// Bits 22-31 of ORIGIN_META.w: alpha-passthrough distance since the last real scatter (Cycles'
// mis_ray_t), as a 10-bit float (4e6m, bias 8, ~0.004-500 range, ≤1.6% rel err). The emissive-hit
// MIS partner pdf must be evaluated at the scatter point that produced prevBouncePdf, not at the
// last skip surface — feeding it the skip origin collapses dist² and lets full-Le BSDF hits
// through nearly unweighted (fireflies on emitters inside alpha-blend shades).
const encodeMisRayT = ( t ) => {

	const e = clamp( floor( log2( max( t, 1e-6 ) ) ), - 8.0, 7.0 );
	const m = clamp( float( t ).mul( exp2( e.negate() ) ).sub( 1.0 ).mul( 64.0 ), 0.0, 63.0 );
	return select( float( t ).lessThan( 0.004 ), uint( 0 ), uint( e.add( 8.0 ) ).shiftLeft( 6 ).bitOr( uint( m ) ) );

};

export const readMisRayT = ( buf, id ) => {

	const bits = floatBitsToUint( buf.element( soa( id, RAY.ORIGIN_META ) ).w ).shiftRight( 22 );
	const e = float( bits.shiftRight( 6 ).bitAnd( uint( 15 ) ) ).sub( 8.0 );
	const m = float( bits.bitAnd( uint( 63 ) ) ).div( 64.0 ).add( 1.0 );
	return select( bits.equal( uint( 0 ) ), float( 0.0 ), m.mul( exp2( e ) ) );

};

export const writeRayOriginMeta = ( buf, id, origin, bounces, sssSteps, transparentCount = uint( 0 ), misRayT = null ) => {

	let packed = uint( bounces ).bitAnd( uint( 0xFF ) )
		.bitOr( uint( sssSteps ).bitAnd( uint( 0xFF ) ).shiftLeft( 8 ) )
		.bitOr( uint( transparentCount ).bitAnd( uint( 0x3F ) ).shiftLeft( 16 ) );
	if ( misRayT !== null ) packed = packed.bitOr( encodeMisRayT( misRayT ).shiftLeft( 22 ) );
	return buf.element( soa( id, RAY.ORIGIN_META ) )
		.assign( vec4( origin, uintBitsToFloat( packed ) ) );

};

export const writeRayDirFlags = ( buf, id, direction, bounceFlags ) =>
	buf.element( soa( id, RAY.DIR_FLAGS ) )
		.assign( vec4( direction, uintBitsToFloat( bounceFlags ) ) );

export const writeRayThroughputPdf = ( buf, id, throughput, pdf ) =>
	buf.element( soa( id, RAY.THROUGHPUT_PDF ) )
		.assign( vec4( throughput, pdf ) );

export const writeRayRadiance = ( buf, id, radiance ) =>
	buf.element( soa( id, RAY.RADIANCE_ALPHA ) )
		.assign( radiance );

export const readHitDistance = ( buf, id ) =>
	uintBitsToFloat( buf.element( soa( id, HIT.DIST_TRI_BARY ) ).x );

export const readHitTriangleIndex = ( buf, id ) =>
	buf.element( soa( id, HIT.DIST_TRI_BARY ) ).y;

export const readHitBarycentrics = ( buf, id ) =>
	uintBitsToFloat( buf.element( soa( id, HIT.DIST_TRI_BARY ) ).zw );

export const readHitNormal = ( buf, id ) =>
	unpackTriangleNormal( buf.element( soa( id, HIT.NORMAL_MAT ) ).x );

export const readHitMaterialIndex = ( buf, id ) =>
	uint( buf.element( soa( id, HIT.NORMAL_MAT ) ).y );

/**
 * TLAS leaf that owns the hit, biased by one so 0 reads as "no instance" — leaf 0 is a real
 * node when the scene has a single mesh.
 */
export const readHitInstanceLeaf = ( buf, id ) =>
	int( buf.element( soa( id, HIT.NORMAL_MAT ) ).z.bitAnd( uint( ~ HIT_HIDDEN_FROM_CAMERA >>> 0 ) ) ).sub( int( 1 ) );

/** Whether the camera's rays pass the hit's object (Extend's `lightTracing`). */
export const readHitHiddenFromCamera = ( buf, id ) =>
	buf.element( soa( id, HIT.NORMAL_MAT ) ).z.greaterThanEqual( uint( HIT_HIDDEN_FROM_CAMERA ) );

/** Facet normal and terminator lift, packed by HitFacet.packHitFacet. */
export const readHitFacet = ( buf, id ) =>
	buf.element( soa( id, HIT.NORMAL_MAT ) ).w;

export const readRngState = ( buf, id ) => buf.element( soa( id, HIT.RNG ) ).x;

export const writeRngState = ( buf, id, state ) => buf.element( soa( id, HIT.RNG ) ).assign( uvec4( state, 0, 0, 0 ) );

// The path integrator leaves the RNG slot's .yzw free: with requestOutput( 'emission' ) they carry the emission the camera
// saw directly, which Generate's writeRngState clears and Shade then keeps (writeRngStateOnly).
export const writeRngStateOnly = ( buf, id, state ) => buf.element( soa( id, HIT.RNG ) ).x.assign( state );

export const readPathEmission = ( buf, id ) => uintBitsToFloat( buf.element( soa( id, HIT.RNG ) ).yzw );

export const addPathEmission = ( buf, id, emission ) => {

	const slot = buf.element( soa( id, HIT.RNG ) );
	return slot.assign( uvec4( slot.x, floatBitsToUint( uintBitsToFloat( slot.yzw ).add( emission ) ) ) );

};

/** The subpath's MIS partial sums (Georgiev 2012, "Implementing Vertex Connection and Merging"). */
export const readMisState = ( buf, id ) => {

	const v = buf.element( soa( id, HIT.RNG ) );
	return { dVCM: uintBitsToFloat( v.y ), dVC: uintBitsToFloat( v.z ) };

};

export const writeRngMis = ( buf, id, state, dVCM, dVC ) =>
	buf.element( soa( id, HIT.RNG ) ).assign( uvec4( state, floatBitsToUint( dVCM ), floatBitsToUint( dVC ), uint( 0 ) ) );

// A vertex record is four uvec4s:
//   0  bits(position.xyz), tag
//   1  bits(throughput.xyz), oct(V) — V points back along the subpath it was reached by
//   2  oct(N), oct(facet normal), material index | extra << 24, bits(uv.x) — both normals on V's side
//   3  bits(uv.y), bits(dVCM), bits(dVC), next — the merge grid's list (MergeKernel), in the cache only
// `at( k )` addresses quad k, in a path's VERTEX slots or in the cache.
export const pendingVertex = ( id ) => ( k ) => soa( id, HIT.VERTEX + k );
export const cachedVertex = ( slot ) => ( k ) => uint( slot ).mul( LIGHT_VERTEX_STRIDE ).add( _lightVertexBase + k );

export const writeVertexRecord = ( buf, at, v ) => {

	buf.element( at( 0 ) ).assign( uvec4( floatBitsToUint( v.position ), v.tag ) );
	buf.element( at( 1 ) ).assign( uvec4( floatBitsToUint( v.throughput ), packNormalOct( v.V ) ) );
	buf.element( at( 2 ) ).assign( uvec4( packNormalOct( v.N ), packNormalOct( v.facetN ),
		uint( v.materialIndex ).bitOr( uint( v.extra ).bitAnd( uint( 0xFF ) ).shiftLeft( uint( 24 ) ) ), floatBitsToUint( v.uv.x ) ) );
	buf.element( at( 3 ) ).assign( uvec4( floatBitsToUint( v.uv.y ), floatBitsToUint( v.dVCM ), floatBitsToUint( v.dVC ), uint( 0 ) ) );

};

export const readVertexTag = ( buf, at ) => buf.element( at( 0 ) ).w;
export const readVertexPosition = ( buf, at ) => uintBitsToFloat( buf.element( at( 0 ) ).xyz );
export const readVertexNext = ( buf, at ) => buf.element( at( 3 ) ).w;
export const writeVertexNext = ( buf, at, next ) => buf.element( at( 3 ) ).w.assign( next );

export const readVertexRecord = ( buf, at ) => {

	const q0 = buf.element( at( 0 ) ).toVar();
	const q1 = buf.element( at( 1 ) ).toVar();
	const q2 = buf.element( at( 2 ) ).toVar();
	const q3 = buf.element( at( 3 ) ).toVar();
	return {
		position: uintBitsToFloat( q0.xyz ),
		tag: q0.w,
		throughput: uintBitsToFloat( q1.xyz ),
		V: unpackTriangleNormal( q1.w ),
		N: unpackTriangleNormal( q2.x ),
		facetN: unpackTriangleNormal( q2.y ),
		materialIndex: q2.z.bitAnd( uint( 0xFFFFFF ) ),
		uv: vec2( uintBitsToFloat( q2.w ), uintBitsToFloat( q3.x ) ),
		dVCM: uintBitsToFloat( q3.y ),
		dVC: uintBitsToFloat( q3.z ),
		extra: q2.z.shiftRight( uint( 24 ) ),
	};

};

// A light path's vertex count, in its first slot's tag lane, stamped with the frame's tag.
export const readLightPathLength = ( buf, at, frameTag ) => {

	const word = buf.element( at( 0 ) ).w;
	return select( word.shiftRight( uint( 8 ) ).equal( frameTag ), word.bitAnd( uint( 0xFF ) ), uint( 0 ) );

};

export const writeLightPathLength = ( buf, at, frameTag, length ) => {

	const keep = buf.element( at( 0 ) ).xyz.toVar();
	buf.element( at( 0 ) ).assign( uvec4( keep, frameTag.shiftLeft( uint( 8 ) ).bitOr( uint( length ) ) ) );

};

/** A light path's point of emission, held in its VERTEX slot until the first hit settles its MIS. */
export const writeLightOrigin = ( buf, id, triangle, instanceLeaf, cosLight, scale ) =>
	buf.element( soa( id, HIT.VERTEX ) ).assign( uvec4(
		uint( triangle ), uint( int( instanceLeaf ).add( int( 1 ) ) ), floatBitsToUint( cosLight ), floatBitsToUint( scale ),
	) );

export const readLightOrigin = ( buf, id ) => {

	const v = buf.element( soa( id, HIT.VERTEX ) ).toVar();
	return {
		triangle: int( v.x ),
		instanceLeaf: int( v.y ).sub( int( 1 ) ),
		cosLight: uintBitsToFloat( v.z ),
		scale: uintBitsToFloat( v.w ),
	};

};

export const writeHitPacked = ( buf, id, distance, triIndex, baryU, baryV, normal, matIndex, instanceLeaf, facet = uint( 0 ) ) => {

	buf.element( soa( id, HIT.DIST_TRI_BARY ) )
		.assign( uvec4( floatBitsToUint( distance ), triIndex, floatBitsToUint( baryU ), floatBitsToUint( baryV ) ) );
	buf.element( soa( id, HIT.NORMAL_MAT ) )
		.assign( uvec4( packNormalOct( normal ), matIndex, instanceLeaf, facet ) );

};

// Region 6 word packs stackDepth | transTraversals<<8 | wavelength<<16 (nm, 0=achromatic).
export const readMediumStack = ( buf, id ) => {

	const packed = buf.element( soa( id, RAY.MEDIUM_STACK ) );
	const packedInt = floatBitsToUint( packed.x );
	return {
		stackDepth: packedInt.bitAnd( 0xFF ),
		transTraversals: packedInt.shiftRight( 8 ).bitAnd( 0xFF ),
		wavelength: packedInt.shiftRight( 16 ).bitAnd( 0xFFFF ),
		ior1: packed.y,
		ior2: packed.z,
		ior3: packed.w,
	};

};

export const writeMediumStack = ( buf, id, stackDepth, transTraversals, ior1, ior2, ior3, wavelength = uint( 0 ) ) =>
	buf.element( soa( id, RAY.MEDIUM_STACK ) )
		.assign( vec4( uintBitsToFloat(
			stackDepth.bitOr( transTraversals.shiftLeft( 8 ) ).bitOr( wavelength.shiftLeft( 16 ) )
		), ior1, ior2, ior3 ) );

// Region 7: Beer-Lambert sigmaA (.xyz) of the active medium + DDFA feature-throughput (.w).
// .xyz absorption is gated on stackDepth>0; .w carries the OIDN/NRD see-through aux tint (see below).
// Both writers RMW-preserve the other half so sigmaA (live in glass) and featTP never clobber each other.
export const readMediumSigmaA = ( buf, id ) => buf.element( soa( id, RAY.MEDIUM_SIGMA_A ) ).xyz;

export const writeMediumSigmaA = ( buf, id, sigmaA ) => {

	const keepW = buf.element( soa( id, RAY.MEDIUM_SIGMA_A ) ).w.toVar();
	buf.element( soa( id, RAY.MEDIUM_SIGMA_A ) ).assign( vec4( sigmaA, keepW ) );

};

// DDFA (Deferred Denoising-Feature Aux) feature-throughput: a clean per-ray tint carried through smooth
// glass/mirror, committed into the OIDN/NRD albedo guide at the first diffuse-enough surface. Rides the
// otherwise-dead MEDIUM_SIGMA_A.w, packed 10/10/10 into 30 bits (top 2 bits zero ⇒ the float bit-pattern is
// always finite — never NaN/Inf). LDR [0,1] per channel; final albedo re-quantizes to unorm16 anyway.
const pack30 = ( tp ) => {

	const c = clamp( tp, vec3( 0.0 ), vec3( 1.0 ) ).mul( 1023.0 ).add( 0.5 );
	return uint( c.x ).bitOr( uint( c.y ).shiftLeft( 10 ) ).bitOr( uint( c.z ).shiftLeft( 20 ) );

};

const unpack30 = ( u ) => vec3(
	float( u.bitAnd( uint( 1023 ) ) ),
	float( u.shiftRight( 10 ).bitAnd( uint( 1023 ) ) ),
	float( u.shiftRight( 20 ).bitAnd( uint( 1023 ) ) ),
).div( 1023.0 );

export const readFeatureThroughput = ( buf, id ) =>
	unpack30( floatBitsToUint( buf.element( soa( id, RAY.MEDIUM_SIGMA_A ) ).w ) );

export const writeFeatureThroughput = ( buf, id, tp ) => {

	const keepXYZ = buf.element( soa( id, RAY.MEDIUM_SIGMA_A ) ).xyz.toVar();
	buf.element( soa( id, RAY.MEDIUM_SIGMA_A ) ).assign( vec4( keepXYZ, uintBitsToFloat( pack30( tp ) ) ) );

};

// Per-ray bounce state packed into ORIGIN_META.w (written by writeRayOriginMeta alongside the origin):
//   perRayBounces = bits 0-7 (camera-bounce depth; the loop index can't track it once free bounces decouple it)
//   sssSteps      = bits 8-15 (SSS random-walk step counter)
//   transparentCount = bits 16-21 (alpha-passthrough counter, max 63; see maxTransparentBounces)
export const readPathBounces = ( buf, id ) =>
	int( floatBitsToUint( buf.element( soa( id, RAY.ORIGIN_META ) ).w ).bitAnd( 0xFF ) );
export const readSssSteps = ( buf, id ) =>
	int( floatBitsToUint( buf.element( soa( id, RAY.ORIGIN_META ) ).w ).shiftRight( 8 ).bitAnd( 0xFF ) );

export const readTransparentCount = ( buf, id ) =>
	int( floatBitsToUint( buf.element( soa( id, RAY.ORIGIN_META ) ).w ).shiftRight( 16 ).bitAnd( uint( 0x3F ) ) );

// Region 9: SSS sigmaS + Henyey-Greenstein g. sigmaS==0 marks glass (Beer-Lambert path, not random walk).
export const readSSSMedium = ( buf, id ) => {

	const v = buf.element( soa( id, RAY.SSS_SIGMA_S ) );
	return { sigmaS: v.xyz, g: v.w };

};

export const writeSSSMedium = ( buf, id, sigmaS, g ) =>
	buf.element( soa( id, RAY.SSS_SIGMA_S ) ).assign( vec4( sigmaS, g ) );
