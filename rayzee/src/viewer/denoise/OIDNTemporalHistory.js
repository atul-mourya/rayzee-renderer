import { Matrix4 } from 'three';
import { GBUFFER_MISS_THRESHOLD, LEAF_REFLECTIVE } from './DenoiserSettings.js';

/**
 * History of the frames the path tracer restarted while the view moved, reprojected into the
 * current view and handed to OIDN instead of a single fresh sample.
 *
 * OIDN reads spatially correlated noise as detail, so each pixel takes ONE history pixel (never a
 * bilinear blend), and a history pixel several pixels picked has its length split between them.
 * History length rides in albedo.w; colour.w stays the path tracer's alpha. The history keeps its
 * own geometry, so it carries across a change of frame size (the smaller frames of a moving camera).
 */

const HISTORY_DEFAULTS = Object.freeze( {
	// Still and slowly moving pixels; fast motion (in frame pixels a frame) tapers to movingLength.
	maxLength: 8,
	movingLength: 5,
	slowMotion: 0.15,
	fastMotion: 0.75,
	// Reflections do not move with the surface.
	smoothLength: 2,
	roughStart: 0.45,
	roughEnd: 0.7,
	depthTolerance: 0.05,
	normalTolerance: 0.8,
	// A moved object's lighting changes as it moves, so its history lags like a reflection.
	movedLength: 2,
} );

const WG = 8;
const PARAMS_BYTES = 320;
const MIN_MOVED_CAPACITY = 16;
const FLAG_CLEAN_AUX = 1;
const FLAG_SPLIT_COPIES = 2;
const FLAG_ORTHOGRAPHIC = 4;
const FLAG_ROUGH_ALL = 8;
const PICK_MOVED = 0x40000000;

const COMMON_WGSL = /* wgsl */`
struct Params {
	size: vec2<u32>,
	histSize: vec2<u32>,
	reset: u32,
	flags: u32,
	maxLength: f32,
	smoothLength: f32,
	depthTolerance: f32,
	normalTolerance: f32,
	roughStart: f32,
	roughEnd: f32,
	samples: f32,
	historyScale: f32,
	movingLength: f32,
	movedLength: f32,
	slowMotion: f32,
	fastMotion: f32,
	pad: vec2<f32>,
	camWorld: mat4x4<f32>,
	projInv: mat4x4<f32>,
	prevViewProj: mat4x4<f32>,
	prevCamPos: vec4<f32>,
	prevCamDir: vec4<f32>,
	moved: vec4<u32>,
};

@group(0) @binding(0) var<uniform> P: Params;

fn finite3( v: vec3<f32> ) -> bool {
	let e = bitcast<vec3<u32>>( v ) & vec3<u32>( 0x7f800000u );
	return all( e != vec3<u32>( 0x7f800000u ) );
}

// [0,1]-encoded in and out, renormalised like FinalWrite's clean aux.
fn mixNormal( h: vec3<f32>, c: vec3<f32>, t: f32 ) -> vec3<f32> {
	let m = mix( h * 2.0 - 1.0, c * 2.0 - 1.0, t );
	let l = length( m );
	return select( c, m / l * 0.5 + 0.5, l > 1e-4 );
}
`;

const SELECT_WGSL = COMMON_WGSL + /* wgsl */`
@group(0) @binding(1) var geoCur: texture_2d<f32>;
@group(0) @binding(2) var geoHist: texture_2d<f32>;
@group(0) @binding(3) var<storage, read_write> picked: array<i32>;
@group(0) @binding(4) var<storage, read_write> copies: array<atomic<u32>>;
@group(0) @binding(5) var instanceLeaf: texture_2d<u32>;
@group(0) @binding(6) var<storage, read> movedLeaves: array<u32>;
@group(0) @binding(7) var<storage, read> movedToPrev: array<mat4x4<f32>>;
@group(0) @binding(8) var<storage, read_write> motion: array<f32>;

fn movedIndex( leaf: u32 ) -> i32 {

	var lo = 0u;
	var hi = P.moved.x;
	loop {

		if ( lo >= hi ) { break; }
		let mid = ( lo + hi ) / 2u;
		let v = movedLeaves[ mid ];
		if ( v == leaf ) { return i32( mid ); }
		if ( v < leaf ) { lo = mid + 1u; } else { hi = mid; }

	}
	return -1;

}

@compute @workgroup_size(${ WG }, ${ WG })
fn main( @builtin(global_invocation_id) gid: vec3<u32> ) {

	if ( gid.x >= P.size.x || gid.y >= P.size.y ) { return; }

	let g = textureLoad( geoCur, vec2<i32>( gid.xy ), 0 );
	var best = -1.0;
	var pick = -1;
	var movedFlag = 0;
	// How far the surface moved, in current pixels.
	var mv = 1e9;

	if ( P.reset == 0u && g.w < ${ GBUFFER_MISS_THRESHOLD.toFixed( 1 ) } ) {

		let size = vec2<f32>( P.size );
		let uv = ( vec2<f32>( gid.xy ) + 0.5 ) / size;
		// Depth is along the ray: from the camera, or from its image plane when orthographic.
		let ortho = ( P.flags & ${ FLAG_ORTHOGRAPHIC }u ) != 0u;
		let ndc = vec2<f32>( uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0 );
		var origin = P.camWorld[ 3 ].xyz;
		var dir: vec3<f32>;
		if ( ortho ) {
			origin = ( P.camWorld * vec4<f32>( ( P.projInv * vec4<f32>( ndc, 0.0, 1.0 ) ).xy, 0.0, 1.0 ) ).xyz;
			dir = - normalize( P.camWorld[ 2 ].xyz );
		} else {
			let rc = P.projInv * vec4<f32>( ndc, 1.0, 1.0 );
			dir = normalize( ( P.camWorld * vec4<f32>( rc.xyz / rc.w, 0.0 ) ).xyz );
		}
		var wp = origin + dir * g.w;
		var n = g.xyz * 2.0 - 1.0;

		// A moved object's surface is looked for where the object was.
		let leaf = textureLoad( instanceLeaf, vec2<i32>( gid.xy ), 0 ).x & ~${ LEAF_REFLECTIVE }u;
		if ( leaf > 0u && P.moved.x > 0u ) {

			let m = movedIndex( leaf - 1u );
			if ( m >= 0 ) {

				let toPrev = movedToPrev[ u32( m ) ];
				wp = ( toPrev * vec4<f32>( wp, 1.0 ) ).xyz;
				n = normalize( ( toPrev * vec4<f32>( n, 0.0 ) ).xyz );
				movedFlag = ${ PICK_MOVED };

			}

		}

		let clip = P.prevViewProj * vec4<f32>( wp, 1.0 );

		if ( clip.w > 0.0 ) {

			let hist = vec2<f32>( P.histSize );
			let pos = vec2<f32>( clip.x / clip.w * 0.5 + 0.5, 0.5 - clip.y / clip.w * 0.5 ) * hist - 0.5;
			let base = vec2<i32>( floor( pos ) );
			let f = fract( pos );
			let expected = select( length( wp - P.prevCamPos.xyz ), dot( wp - P.prevCamPos.xyz, P.prevCamDir.xyz ), ortho );
			for ( var j = 0; j < 2; j++ ) {
				for ( var i = 0; i < 2; i++ ) {

					let q = base + vec2<i32>( i, j );
					if ( any( q < vec2<i32>( 0 ) ) || any( q >= vec2<i32>( P.histSize ) ) ) { continue; }
					let h = textureLoad( geoHist, q, 0 );
					let e = abs( h.w - expected );
					if ( e >= P.depthTolerance * expected ) { continue; }
					if ( dot( n, h.xyz * 2.0 - 1.0 ) <= P.normalTolerance ) { continue; }
					let w = select( 1.0 - f.x, f.x, i == 1 ) * select( 1.0 - f.y, f.y, j == 1 );
					if ( w > best ) { best = w; pick = q.y * i32( P.histSize.x ) + q.x; }

				}
			}

			if ( pick >= 0 ) { mv = length( ( pos + 0.5 ) * size / hist - ( vec2<f32>( gid.xy ) + 0.5 ) ); }

		}

	}

	let i = gid.y * P.size.x + gid.x;
	picked[ i ] = select( pick, pick | movedFlag, pick >= 0 );
	motion[ i ] = mv;
	if ( pick >= 0 ) { atomicAdd( &copies[ u32( pick ) ], 1u ); }

}
`;

// Accumulates the frame just traced (samples = 0), or merges a still accumulation of `samples` in by sample count.
const BLEND_WGSL = COMMON_WGSL + /* wgsl */`
@group(0) @binding(1) var curColor: texture_2d<f32>;
@group(0) @binding(2) var curAlbedo: texture_2d<f32>;
@group(0) @binding(3) var curNormal: texture_2d<f32>;
@group(0) @binding(4) var shading: texture_2d<f32>;
@group(0) @binding(5) var histColor: texture_2d<f32>;
@group(0) @binding(6) var histAlbedo: texture_2d<f32>;
@group(0) @binding(7) var histNormal: texture_2d<f32>;
@group(0) @binding(8) var<storage, read> picked: array<i32>;
@group(0) @binding(9) var<storage, read> copies: array<u32>;
@group(0) @binding(10) var<storage, read> motion: array<f32>;
@group(0) @binding(11) var geoCur: texture_2d<f32>;
@group(0) @binding(12) var instanceLeaf: texture_2d<u32>;
@group(0) @binding(13) var outColor: texture_storage_2d<rgba32float, write>;
@group(0) @binding(14) var outAlbedo: texture_storage_2d<rgba32float, write>;
@group(0) @binding(15) var outNormal: texture_storage_2d<rgba32float, write>;
@group(0) @binding(16) var outGeo: texture_storage_2d<rgba16float, write>;

@compute @workgroup_size(${ WG }, ${ WG })
fn main( @builtin(global_invocation_id) gid: vec3<u32> ) {

	if ( gid.x >= P.size.x || gid.y >= P.size.y ) { return; }

	let p = vec2<i32>( gid.xy );
	let i = gid.y * P.size.x + gid.x;
	var cur = textureLoad( curColor, p, 0 );
	if ( ! finite3( cur.xyz ) ) { cur = vec4<f32>( 0.0, 0.0, 0.0, cur.w ); }
	let ca = textureLoad( curAlbedo, p, 0 );
	let cn = textureLoad( curNormal, p, 0 );

	var len = 0.0;
	var hc = cur.xyz;
	var ha = ca.xyz;
	var hn = cn.xyz;
	let raw = picked[ i ];
	let movedPx = raw >= 0 && ( raw & ${ PICK_MOVED } ) != 0;
	let pick = select( raw, raw & ~${ PICK_MOVED }, raw >= 0 );

	if ( pick >= 0 ) {

		let q = vec2<i32>( pick % i32( P.histSize.x ), pick / i32( P.histSize.x ) );
		let c = textureLoad( histColor, q, 0 ).xyz;

		if ( finite3( c ) ) {

			let a = textureLoad( histAlbedo, q, 0 );
			hc = c;
			ha = a.xyz;
			hn = textureLoad( histNormal, q, 0 ).xyz;
			len = a.w;
			if ( ( P.flags & ${ FLAG_SPLIT_COPIES }u ) != 0u ) { len = len / f32( max( copies[ u32( pick ) ], 1u ) ); }

		}

	}

	var t: f32;
	var outLen: f32;
	if ( P.samples > 0.0 ) {

		let k = len * P.historyScale;
		t = P.samples / max( k + P.samples, 1e-6 );
		outLen = min( k + P.samples, P.maxLength );

	} else {

		let long = mix( P.maxLength, P.movingLength, smoothstep( P.slowMotion, P.fastMotion, motion[ i ] ) );
		let reflective = ( textureLoad( instanceLeaf, p, 0 ).x & ${ LEAF_REFLECTIVE }u ) != 0u || ( P.flags & ${ FLAG_ROUGH_ALL }u ) != 0u;
		let rough = abs( textureLoad( shading, p, 0 ).w );
		var cap = select( long, mix( P.smoothLength, long, smoothstep( P.roughStart, P.roughEnd, rough ) ), reflective );
		if ( movedPx ) { cap = min( cap, P.movedLength ); }
		outLen = min( len + 1.0, cap );
		t = 1.0 / outLen;

	}

	textureStore( outColor, p, vec4<f32>( mix( hc, cur.xyz, t ), cur.w ) );
	textureStore( outAlbedo, p, vec4<f32>( mix( ha, ca.xyz, t ), outLen ) );
	let n = select( cn.xyz, mixNormal( hn, cn.xyz, t ), ( P.flags & ${ FLAG_CLEAN_AUX }u ) != 0u );
	textureStore( outNormal, p, vec4<f32>( n, cn.w ) );
	textureStore( outGeo, p, textureLoad( geoCur, p, 0 ) );

}
`;

const texEntry = ( binding, sampleType = 'unfilterable-float' ) => ( { binding, visibility: GPUShaderStage.COMPUTE, texture: { sampleType } } );
const outEntry = ( binding, format = 'rgba32float' ) => ( { binding, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format } } );
const bufEntry = ( binding, type ) => ( { binding, visibility: GPUShaderStage.COMPUTE, buffer: { type } } );

export class OIDNTemporalHistory {

	/** @param {GPUDevice} device */
	constructor( device ) {

		this.device = device;
		this.settings = { ...HISTORY_DEFAULTS, cleanAux: false, splitCopies: true, reflectiveOnly: true };
		this.valid = false;
		// The frame the history holds; the textures are allocated at `_capacity`, which is at least that.
		this.width = 0;
		this.height = 0;
		this._reserved = { width: 0, height: 0 };
		this._capacity = { width: 0, height: 0 };

		this._sets = null;
		this._current = 0;
		this._picked = null;
		this._copies = null;
		this._motion = null;
		this._paramsBuffer = null;
		this._pipelines = null;
		this._movedLeaves = null;
		this._movedToPrev = null;
		this._movedCapacity = 0;
		this._movedCount = 0;

		this._paramData = new ArrayBuffer( PARAMS_BYTES );
		this._paramU32 = new Uint32Array( this._paramData );
		this._paramF32 = new Float32Array( this._paramData );
		this._prevViewProj = new Float32Array( 16 );
		this._prevCamPos = new Float32Array( 4 );
		this._prevCamDir = new Float32Array( 4 );

	}

	/** The history OIDN reads while the view moves, or null before the first frame. */
	get textures() {

		return this.valid ? this._sets[ this._current ] : null;

	}

	invalidate() {

		this.valid = false;

	}

	/** Sizes the textures for the render, so the smaller frames of a moving camera reuse them. */
	reserve( width, height ) {

		this._reserved.width = width;
		this._reserved.height = height;

	}

	/**
	 * Blends the frame just traced (a restart: one sample) into the reprojected history.
	 * @param {Object} src - GPUTextures { color, albedo, normal, geo, shading, leaf } and { width, height }
	 * @param {{ world: Float32Array, projInv: Float32Array, viewProj: Float32Array, orthographic: boolean }} camera - of that frame
	 * @param {?{ count: number, leaves: Uint32Array, toPrev: Float32Array }} [moved] - TLAS leaves
	 *   (ascending) that moved since the last frame, with each one's current→previous world matrix
	 */
	accumulate( src, camera, moved = null ) {

		if ( ! this._ensure( src.width, src.height ) ) return;

		this._uploadMoved( moved );
		this._writeParams( src, camera, ! this.valid, 0, 1 );
		this._run( 'oidn-history', src );
		this._commit( src, camera );

	}

	/**
	 * Sample-weighted mean of the history and a still accumulation of `samples` frames.
	 * @param {Object} src - as for accumulate
	 * @param {number} samples
	 * @param {Object} camera - of the accumulation
	 * @param {Object} [options]
	 * @param {boolean} [options.commit] - make the result the history (a move is starting)
	 * @param {boolean} [options.keepHistory] - false merges nothing in: the result is the accumulation
	 * @param {number} [options.historyScale] - weight on the history's sample count
	 * @returns {?{ color: GPUTexture, albedo: GPUTexture, normal: GPUTexture }}
	 */
	merge( src, samples, camera, { commit = false, keepHistory = true, historyScale = 1 } = {} ) {

		if ( ! this._ensure( src.width, src.height ) ) return null;

		this._uploadMoved( null );
		this._writeParams( src, camera, ! this.valid || ! keepHistory, samples, historyScale );
		const to = this._run( 'oidn-history-merge', src );
		if ( commit ) this._commit( src, camera );
		return to;

	}

	dispose() {

		this._releaseTextures();
		this._paramsBuffer?.destroy();
		this._movedLeaves?.destroy();
		this._movedToPrev?.destroy();
		this._paramsBuffer = null;
		this._movedLeaves = null;
		this._movedToPrev = null;
		this._movedCapacity = 0;
		this._pipelines = null;

	}

	gpuBytes() {

		if ( ! this._sets ) return 0;
		const { width, height } = this._capacity;
		return this._sets.length * ( 3 * 16 + 8 ) * width * height + this._picked.size + this._copies.size + this._motion.size;

	}

	_run( label, src ) {

		const from = this._sets[ this._current ];
		const to = this._sets[ 1 - this._current ];
		const { select, blend } = this._pipelines;
		const encoder = this.device.createCommandEncoder( { label } );
		encoder.clearBuffer( this._copies );
		this._dispatch( encoder, select, src, [
			{ buffer: this._paramsBuffer }, src.geo, from.geo, { buffer: this._picked }, { buffer: this._copies },
			src.leaf, { buffer: this._movedLeaves }, { buffer: this._movedToPrev }, { buffer: this._motion },
		] );
		this._dispatch( encoder, blend, src, [
			{ buffer: this._paramsBuffer }, src.color, src.albedo, src.normal, src.shading,
			from.color, from.albedo, from.normal, { buffer: this._picked }, { buffer: this._copies }, { buffer: this._motion },
			src.geo, src.leaf, to.color, to.albedo, to.normal, to.geo,
		] );
		this.device.queue.submit( [ encoder.finish() ] );
		return to;

	}

	_commit( src, camera ) {

		this._current = 1 - this._current;
		this.valid = true;
		this.width = src.width;
		this.height = src.height;
		this._rememberCamera( camera );

	}

	_ensure( width, height ) {

		if ( ! width || ! height ) return false;
		this._ensurePipelines();

		// Every pass works in the frame's own pixels, so a smaller frame uses the corner of the textures.
		const capWidth = Math.max( width, this._reserved.width );
		const capHeight = Math.max( height, this._reserved.height );
		if ( this._sets && this._capacity.width === capWidth && this._capacity.height === capHeight ) return true;

		this._releaseTextures();

		const device = this.device;
		const usage = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC;
		const make = ( label, format = 'rgba32float' ) => device.createTexture( { label, size: { width: capWidth, height: capHeight }, format, usage } );
		this._sets = [ 0, 1 ].map( i => ( {
			color: make( `oidn-history-color-${ i }` ),
			albedo: make( `oidn-history-albedo-${ i }` ),
			normal: make( `oidn-history-normal-${ i }` ),
			geo: make( `oidn-history-geo-${ i }`, 'rgba16float' ),
		} ) );
		const pixels = capWidth * capHeight;
		this._picked = device.createBuffer( { label: 'oidn-history-picked', size: pixels * 4, usage: GPUBufferUsage.STORAGE } );
		this._copies = device.createBuffer( { label: 'oidn-history-copies', size: pixels * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST } );
		this._motion = device.createBuffer( { label: 'oidn-history-motion', size: pixels * 4, usage: GPUBufferUsage.STORAGE } );
		this._capacity = { width: capWidth, height: capHeight };
		return true;

	}

	_ensurePipelines() {

		if ( this._pipelines ) return;

		const device = this.device;
		const build = ( label, code, entries ) => {

			const layout = device.createBindGroupLayout( { label, entries } );
			const pipeline = device.createComputePipeline( {
				label,
				layout: device.createPipelineLayout( { bindGroupLayouts: [ layout ] } ),
				compute: { module: device.createShaderModule( { label, code } ), entryPoint: 'main' },
			} );
			return { pipeline, layout };

		};

		const uniform = bufEntry( 0, 'uniform' );
		this._pipelines = {
			select: build( 'oidn-history-select', SELECT_WGSL, [
				uniform, texEntry( 1 ), texEntry( 2 ), bufEntry( 3, 'storage' ), bufEntry( 4, 'storage' ), texEntry( 5, 'uint' ),
				bufEntry( 6, 'read-only-storage' ), bufEntry( 7, 'read-only-storage' ), bufEntry( 8, 'storage' ),
			] ),
			blend: build( 'oidn-history-blend', BLEND_WGSL, [
				uniform, ...[ 1, 2, 3, 4, 5, 6, 7 ].map( b => texEntry( b ) ),
				bufEntry( 8, 'read-only-storage' ), bufEntry( 9, 'read-only-storage' ), bufEntry( 10, 'read-only-storage' ),
				texEntry( 11 ), texEntry( 12, 'uint' ), outEntry( 13 ), outEntry( 14 ), outEntry( 15 ), outEntry( 16, 'rgba16float' ),
			] ),
		};

		this._paramsBuffer = device.createBuffer( {
			label: 'oidn-history-params',
			size: PARAMS_BYTES,
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
		} );
		this._growMoved( MIN_MOVED_CAPACITY );

	}

	_growMoved( capacity ) {

		this._movedLeaves?.destroy();
		this._movedToPrev?.destroy();
		const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
		this._movedLeaves = this.device.createBuffer( { label: 'oidn-history-moved-leaves', size: capacity * 4, usage } );
		this._movedToPrev = this.device.createBuffer( { label: 'oidn-history-moved-matrices', size: capacity * 64, usage } );
		this._movedCapacity = capacity;

	}

	_uploadMoved( moved ) {

		this._movedCount = moved?.count ?? 0;
		if ( ! this._movedCount ) return;
		if ( this._movedCount > this._movedCapacity ) this._growMoved( Math.max( this._movedCount, this._movedCapacity * 2 ) );
		this.device.queue.writeBuffer( this._movedLeaves, 0, moved.leaves, 0, this._movedCount );
		this.device.queue.writeBuffer( this._movedToPrev, 0, moved.toPrev, 0, this._movedCount * 16 );

	}

	// Resources in binding order; GPUTextures get a view.
	_dispatch( encoder, { pipeline, layout }, src, resources ) {

		const entries = resources.map( ( r, binding ) => ( {
			binding,
			resource: r.buffer ? r : r.createView(),
		} ) );
		const pass = encoder.beginComputePass();
		pass.setPipeline( pipeline );
		pass.setBindGroup( 0, this.device.createBindGroup( { layout, entries } ) );
		pass.dispatchWorkgroups( Math.ceil( src.width / WG ), Math.ceil( src.height / WG ) );
		pass.end();

	}

	_writeParams( src, camera, reset, samples, historyScale ) {

		const s = this.settings;
		const u = this._paramU32;
		const f = this._paramF32;
		u[ 0 ] = src.width;
		u[ 1 ] = src.height;
		u[ 2 ] = this.width || 1;
		u[ 3 ] = this.height || 1;
		u[ 4 ] = reset ? 1 : 0;
		u[ 5 ] = ( s.cleanAux ? FLAG_CLEAN_AUX : 0 ) | ( s.splitCopies ? FLAG_SPLIT_COPIES : 0 ) | ( camera.orthographic ? FLAG_ORTHOGRAPHIC : 0 )
			| ( s.reflectiveOnly ? 0 : FLAG_ROUGH_ALL );
		f[ 6 ] = s.maxLength;
		f[ 7 ] = s.smoothLength;
		f[ 8 ] = s.depthTolerance;
		f[ 9 ] = s.normalTolerance;
		f[ 10 ] = s.roughStart;
		f[ 11 ] = s.roughEnd;
		f[ 12 ] = samples;
		f[ 13 ] = historyScale;
		f[ 14 ] = s.movingLength;
		f[ 15 ] = s.movedLength;
		f[ 16 ] = s.slowMotion;
		f[ 17 ] = s.fastMotion;
		f.set( camera.world, 20 );
		f.set( camera.projInv, 36 );
		f.set( this._prevViewProj, 52 );
		f.set( this._prevCamPos, 68 );
		f.set( this._prevCamDir, 72 );
		u[ 76 ] = this._movedCount;
		this.device.queue.writeBuffer( this._paramsBuffer, 0, this._paramData );

	}

	_rememberCamera( camera ) {

		this._prevViewProj.set( camera.viewProj );
		this._prevCamPos[ 0 ] = camera.world[ 12 ];
		this._prevCamPos[ 1 ] = camera.world[ 13 ];
		this._prevCamPos[ 2 ] = camera.world[ 14 ];
		const back = Math.hypot( camera.world[ 8 ], camera.world[ 9 ], camera.world[ 10 ] );
		this._prevCamDir[ 0 ] = - camera.world[ 8 ] / back;
		this._prevCamDir[ 1 ] = - camera.world[ 9 ] / back;
		this._prevCamDir[ 2 ] = - camera.world[ 10 ] / back;

	}

	_releaseTextures() {

		this._sets?.forEach( set => Object.values( set ).forEach( t => t.destroy() ) );
		this._picked?.destroy();
		this._copies?.destroy();
		this._motion?.destroy();
		this._sets = null;
		this._picked = null;
		this._copies = null;
		this._motion = null;
		this.width = 0;
		this.height = 0;
		this._capacity = { width: 0, height: 0 };
		this.valid = false;

	}

}

const WINDOW_DEFAULTS = Object.freeze( {
	// Past frames a plain surface averages over; reflections and moved objects take fewer.
	radius: 4,
	smoothRadius: 1,
	movedRadius: 2,
	// Degrees the view of a surface point may turn before a past frame stops counting: shading that depends on the
	// view (Fresnel, gloss) moves with it, and past frames alone would drag it behind.
	viewTurn: [ 0.5, 2 ],
	// The ring's GPU memory at most; a larger frame keeps fewer past frames.
	maxBytes: 512 * 1024 * 1024,
} );

// Ring bytes a pixel per past frame: rgba16float light and geometry, r32uint leaf.
const WINDOW_SLOT_BYTES = 20;
// Albedo below this is taken as this when light is taken out of colour.
const DEMODULATE_FLOOR = 0.01;
const WINDOW_PARAMS_BYTES = 192;
const WINDOW_SLOT_STRIDE = 112;

const WINDOW_WGSL = /* wgsl */`
struct Window {
	size: vec2<u32>,
	count: u32,
	flags: u32,
	radius: f32,
	smoothRadius: f32,
	movedRadius: f32,
	depthTolerance: f32,
	normalTolerance: f32,
	roughStart: f32,
	roughEnd: f32,
	tracked: u32,
	camWorld: mat4x4<f32>,
	projInv: mat4x4<f32>,
	view: vec4<f32>,
};

// One past frame, youngest first.
struct Slot {
	viewProj: mat4x4<f32>,
	camPos: vec4<f32>,
	camDir: vec4<f32>,
	layer: u32,
	pad0: u32,
	pad1: u32,
	pad2: u32,
};

@group(0) @binding(0) var<uniform> W: Window;
@group(0) @binding(1) var curColor: texture_2d<f32>;
@group(0) @binding(2) var geoCur: texture_2d<f32>;
@group(0) @binding(3) var shading: texture_2d<f32>;
@group(0) @binding(4) var leafCur: texture_2d<u32>;
@group(0) @binding(5) var slotColor: texture_2d_array<f32>;
@group(0) @binding(6) var slotGeo: texture_2d_array<f32>;
@group(0) @binding(7) var slotLeaf: texture_2d_array<u32>;
@group(0) @binding(8) var<storage, read> slots: array<Slot>;
@group(0) @binding(9) var<storage, read> trackedLeaves: array<u32>;
@group(0) @binding(10) var<storage, read> toSlot: array<mat4x4<f32>>;
@group(0) @binding(11) var outColor: texture_storage_2d<rgba32float, write>;
@group(0) @binding(12) var curAlbedo: texture_2d<f32>;

fn finite3( v: vec3<f32> ) -> bool {
	let e = bitcast<vec3<u32>>( v ) & vec3<u32>( 0x7f800000u );
	return all( e != vec3<u32>( 0x7f800000u ) );
}

fn trackedIndex( leaf: u32 ) -> i32 {

	var lo = 0u;
	var hi = W.tracked;
	loop {

		if ( lo >= hi ) { break; }
		let mid = ( lo + hi ) / 2u;
		let v = trackedLeaves[ mid ];
		if ( v == leaf ) { return i32( mid ); }
		if ( v < leaf ) { lo = mid + 1u; } else { hi = mid; }

	}
	return -1;

}

@compute @workgroup_size(${ WG }, ${ WG })
fn main( @builtin(global_invocation_id) gid: vec3<u32> ) {

	if ( gid.x >= W.size.x || gid.y >= W.size.y ) { return; }

	let p = vec2<i32>( gid.xy );
	var cur = textureLoad( curColor, p, 0 );
	if ( ! finite3( cur.xyz ) ) { cur = vec4<f32>( 0.0, 0.0, 0.0, cur.w ); }
	// Light, not colour: a past frame a fraction of a pixel off then blurs the lighting, never the texture.
	let base = max( textureLoad( curAlbedo, p, 0 ).xyz, vec3<f32>( ${ DEMODULATE_FLOOR.toFixed( 2 ) } ) );
	var sum = cur.xyz / base;
	var total = 1.0;
	let g = textureLoad( geoCur, p, 0 );

	if ( W.count > 0u && g.w < ${ GBUFFER_MISS_THRESHOLD.toFixed( 1 ) } ) {

		let size = vec2<f32>( W.size );
		let uv = ( vec2<f32>( gid.xy ) + 0.5 ) / size;
		let ortho = ( W.flags & ${ FLAG_ORTHOGRAPHIC }u ) != 0u;
		let ndc = vec2<f32>( uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0 );
		var origin = W.camWorld[ 3 ].xyz;
		var dir: vec3<f32>;
		if ( ortho ) {
			origin = ( W.camWorld * vec4<f32>( ( W.projInv * vec4<f32>( ndc, 0.0, 1.0 ) ).xy, 0.0, 1.0 ) ).xyz;
			dir = - normalize( W.camWorld[ 2 ].xyz );
		} else {
			let rc = W.projInv * vec4<f32>( ndc, 1.0, 1.0 );
			dir = normalize( ( W.camWorld * vec4<f32>( rc.xyz / rc.w, 0.0 ) ).xyz );
		}
		let wp = origin + dir * g.w;
		let n = g.xyz * 2.0 - 1.0;
		let toEye = select( normalize( W.camWorld[ 3 ].xyz - wp ), - dir, ortho );

		let raw = textureLoad( leafCur, p, 0 ).x;
		let leaf = raw & ~${ LEAF_REFLECTIVE }u;
		var radius = mix( W.smoothRadius, W.radius, smoothstep( W.roughStart, W.roughEnd, abs( textureLoad( shading, p, 0 ).w ) ) );
		let tracked = select( -1, trackedIndex( leaf - 1u ), leaf > 0u && W.tracked > 0u );
		if ( tracked >= 0 ) { radius = min( radius, W.movedRadius ); }

		for ( var k = 1u; k <= W.count; k++ ) {

			if ( f32( k ) > radius ) { break; }
			let s = slots[ k - 1u ];
			var at = wp;
			var an = n;
			var eye = toEye;
			if ( tracked >= 0 ) {
				let m = toSlot[ ( k - 1u ) * W.tracked + u32( tracked ) ];
				at = ( m * vec4<f32>( wp, 1.0 ) ).xyz;
				an = normalize( ( m * vec4<f32>( n, 0.0 ) ).xyz );
				eye = normalize( ( m * vec4<f32>( toEye, 0.0 ) ).xyz );
			}

			let clip = s.viewProj * vec4<f32>( at, 1.0 );
			if ( clip.w <= 0.0 ) { continue; }
			let pos = vec2<f32>( clip.x / clip.w * 0.5 + 0.5, 0.5 - clip.y / clip.w * 0.5 ) * size - 0.5;
			let base = vec2<i32>( floor( pos ) );
			let f = fract( pos );
			let expected = select( length( at - s.camPos.xyz ), dot( at - s.camPos.xyz, s.camDir.xyz ), ortho );
			var best = -1.0;
			var q = vec2<i32>( 0 );

			for ( var j = 0; j < 2; j++ ) {
				for ( var i = 0; i < 2; i++ ) {

					let c = base + vec2<i32>( i, j );
					if ( any( c < vec2<i32>( 0 ) ) || any( c >= vec2<i32>( W.size ) ) ) { continue; }
					if ( ( textureLoad( slotLeaf, c, s.layer, 0 ).x & ~${ LEAF_REFLECTIVE }u ) != leaf ) { continue; }
					let h = textureLoad( slotGeo, c, s.layer, 0 );
					if ( abs( h.w - expected ) >= W.depthTolerance * expected ) { continue; }
					if ( dot( an, h.xyz * 2.0 - 1.0 ) <= W.normalTolerance ) { continue; }
					let w = select( 1.0 - f.x, f.x, i == 1 ) * select( 1.0 - f.y, f.y, j == 1 );
					if ( w > best ) { best = w; q = c; }

				}
			}

			if ( best < 0.0 ) { continue; }
			let c = textureLoad( slotColor, q, s.layer, 0 ).xyz;
			if ( ! finite3( c ) ) { continue; }
			let then = select( normalize( s.camPos.xyz - at ), - s.camDir.xyz, ortho );
			let w = ( radius + 1.0 - f32( k ) ) / ( radius + 1.0 ) * smoothstep( W.view.y, W.view.x, dot( eye, then ) );
			sum += c * w;
			total += w;

		}

	}

	textureStore( outColor, p, vec4<f32>( sum / total * base, cur.w ) );

}
`;

// The frame into its ring layer: its light (colour over albedo) to half float; geometry and leaf are copied as they are.
const WINDOW_STORE_WGSL = /* wgsl */`
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var dst: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var albedo: texture_2d<f32>;

@compute @workgroup_size(${ WG }, ${ WG })
fn main( @builtin(global_invocation_id) gid: vec3<u32> ) {

	let size = textureDimensions( src );
	if ( gid.x >= size.x || gid.y >= size.y ) { return; }
	let v = textureLoad( src, vec2<i32>( gid.xy ), 0 );
	let base = max( textureLoad( albedo, vec2<i32>( gid.xy ), 0 ).xyz, vec3<f32>( ${ DEMODULATE_FLOOR.toFixed( 2 ) } ) );
	textureStore( dst, vec2<i32>( gid.xy ), vec4<f32>( min( v.xyz / base, vec3<f32>( 65504.0 ) ), v.w ) );

}
`;

/**
 * A video export's past frames: each pixel's surface found in them and averaged before one OIDN pass, so OIDN stops
 * inventing different structure every frame. A lighting change starts it again.
 */
export class OIDNFrameWindow {

	/** @param {GPUDevice} device */
	constructor( device ) {

		this.device = device;
		this.settings = { ...WINDOW_DEFAULTS, depthTolerance: HISTORY_DEFAULTS.depthTolerance, normalTolerance: HISTORY_DEFAULTS.normalTolerance,
			roughStart: HISTORY_DEFAULTS.roughStart, roughEnd: HISTORY_DEFAULTS.roughEnd };
		this.width = 0;
		this.height = 0;
		this.radius = 0;
		// Youngest first: { layer, viewProj, camPos, camDir, matrices: Map<leaf, Float32Array> }.
		this._slots = [];
		this._tracked = new Map();
		this._ring = null;
		this._out = null;
		this._pipelines = null;
		this._params = new ArrayBuffer( WINDOW_PARAMS_BYTES );
		this._paramsBuffer = null;
		this._slotBuffer = null;
		this._leafBuffer = null;
		this._matrixBuffer = null;
		this._matA = new Matrix4();
		this._matB = new Matrix4();

	}

	/**
	 * Follows a placement's moves: its surface is looked for where the object stood in each past frame.
	 * @param {number} leaf - its TLAS leaf
	 * @param {function(): ArrayLike<number>} matrixOf - its object-to-world matrix now
	 */
	track( leaf, matrixOf ) {

		if ( leaf < 0 || this._tracked.has( leaf ) ) return;
		this._tracked.set( leaf, { matrixOf, before: Float32Array.from( matrixOf() ) } );

	}

	/** Forgets the past frames: what was lit there is not this frame's light. */
	cut() {

		this._slots.length = 0;

	}

	/**
	 * Averages the frame just accumulated with the past frames that see its surfaces, then keeps it for the next ones.
	 * @param {Object} src - GPUTextures { color, albedo, geo, shading, leaf } and { width, height }
	 * @param {Object} camera - of that frame, as for OIDNTemporalHistory
	 * @returns {?GPUTexture} the averaged colour, null when the frame is too large to keep any past frame
	 */
	step( src, camera ) {

		if ( ! this._ensure( src.width, src.height ) ) return null;

		const encoder = this.device.createCommandEncoder( { label: 'oidn-frame-window' } );
		this._writeParams( src, camera );
		const pass = encoder.beginComputePass( { label: 'oidn-frame-window' } );
		pass.setPipeline( this._pipelines.gather.pipeline );
		pass.setBindGroup( 0, this.device.createBindGroup( {
			layout: this._pipelines.gather.layout,
			entries: [
				{ buffer: this._paramsBuffer }, src.color.createView(), src.geo.createView(), src.shading.createView(), src.leaf.createView(),
				this._ring.color.createView( { dimension: '2d-array' } ), this._ring.geo.createView( { dimension: '2d-array' } ),
				this._ring.leaf.createView( { dimension: '2d-array' } ), { buffer: this._slotBuffer }, { buffer: this._leafBuffer },
				{ buffer: this._matrixBuffer }, this._out.createView(), src.albedo.createView(),
			].map( ( resource, binding ) => ( { binding, resource } ) ),
		} ) );
		pass.dispatchWorkgroups( Math.ceil( src.width / WG ), Math.ceil( src.height / WG ) );
		pass.end();

		// The oldest layer takes this frame.
		const layer = this._slots.length < this.radius ? this._freeLayer() : this._slots.pop().layer;
		const store = encoder.beginComputePass( { label: 'oidn-frame-window-store' } );
		store.setPipeline( this._pipelines.store.pipeline );
		store.setBindGroup( 0, this.device.createBindGroup( {
			layout: this._pipelines.store.layout,
			entries: [
				{ binding: 0, resource: src.color.createView() },
				{ binding: 1, resource: this._ring.color.createView( { dimension: '2d', baseArrayLayer: layer, arrayLayerCount: 1 } ) },
				{ binding: 2, resource: src.albedo.createView() },
			],
		} ) );
		store.dispatchWorkgroups( Math.ceil( src.width / WG ), Math.ceil( src.height / WG ) );
		store.end();
		const extent = { width: src.width, height: src.height };
		encoder.copyTextureToTexture( { texture: src.geo }, { texture: this._ring.geo, origin: { x: 0, y: 0, z: layer } }, extent );
		encoder.copyTextureToTexture( { texture: src.leaf }, { texture: this._ring.leaf, origin: { x: 0, y: 0, z: layer } }, extent );
		this.device.queue.submit( [ encoder.finish() ] );

		const matrices = new Map();
		for ( const [ leaf, { matrixOf } ] of this._tracked ) matrices.set( leaf, Float32Array.from( matrixOf() ) );
		this._slots.unshift( { layer, ...frameCamera( camera ), matrices } );
		return this._out;

	}

	gpuBytes() {

		return this._ring ? this.width * this.height * ( this.radius * WINDOW_SLOT_BYTES + 16 ) : 0;

	}

	dispose() {

		this._release();
		this._paramsBuffer?.destroy();
		this._paramsBuffer = null;
		this._pipelines = null;
		this._tracked.clear();

	}

	_freeLayer() {

		const used = new Set( this._slots.map( s => s.layer ) );
		for ( let l = 0; l < this.radius; l ++ ) if ( ! used.has( l ) ) return l;
		return 0;

	}

	_ensure( width, height ) {

		if ( this._ring && this.width === width && this.height === height ) return this.radius > 0;

		this._release();
		const s = this.settings;
		this.radius = Math.min( s.radius, Math.floor( s.maxBytes / ( width * height * WINDOW_SLOT_BYTES ) ) );
		if ( this.radius < 1 ) return false;
		this._ensurePipelines();

		const device = this.device;
		const size = { width, height, depthOrArrayLayers: this.radius };
		const ring = ( label, format, usage ) => device.createTexture( { label, size, format, usage: GPUTextureUsage.TEXTURE_BINDING | usage } );
		this._ring = {
			color: ring( 'oidn-frame-window-color', 'rgba16float', GPUTextureUsage.STORAGE_BINDING ),
			geo: ring( 'oidn-frame-window-geo', 'rgba16float', GPUTextureUsage.COPY_DST ),
			leaf: ring( 'oidn-frame-window-leaf', 'r32uint', GPUTextureUsage.COPY_DST ),
		};
		this._out = device.createTexture( { label: 'oidn-frame-window-out', size: { width, height }, format: 'rgba32float',
			usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC } );
		this._slotBuffer = device.createBuffer( { label: 'oidn-frame-window-slots', size: WINDOW_SLOT_STRIDE * this.radius, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST } );
		this.width = width;
		this.height = height;
		return true;

	}

	_ensurePipelines() {

		if ( this._pipelines ) return;
		const device = this.device;
		const build = ( label, code, entries ) => {

			const layout = device.createBindGroupLayout( { label, entries } );
			const pipeline = device.createComputePipeline( {
				label,
				layout: device.createPipelineLayout( { bindGroupLayouts: [ layout ] } ),
				compute: { module: device.createShaderModule( { label, code } ), entryPoint: 'main' },
			} );
			return { pipeline, layout };

		};

		const arrayEntry = ( binding, sampleType ) => ( { binding, visibility: GPUShaderStage.COMPUTE, texture: { sampleType, viewDimension: '2d-array' } } );
		this._pipelines = {
			gather: build( 'oidn-frame-window', WINDOW_WGSL, [
				bufEntry( 0, 'uniform' ), texEntry( 1 ), texEntry( 2 ), texEntry( 3 ), texEntry( 4, 'uint' ),
				arrayEntry( 5, 'unfilterable-float' ), arrayEntry( 6, 'unfilterable-float' ), arrayEntry( 7, 'uint' ),
				bufEntry( 8, 'read-only-storage' ), bufEntry( 9, 'read-only-storage' ), bufEntry( 10, 'read-only-storage' ), outEntry( 11 ), texEntry( 12 ),
			] ),
			store: build( 'oidn-frame-window-store', WINDOW_STORE_WGSL, [ texEntry( 0 ), outEntry( 1, 'rgba16float' ), texEntry( 2 ) ] ),
		};
		this._paramsBuffer = device.createBuffer( { label: 'oidn-frame-window-params', size: WINDOW_PARAMS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST } );

	}

	_writeParams( src, camera ) {

		const s = this.settings;
		const u = new Uint32Array( this._params );
		const f = new Float32Array( this._params );
		u[ 0 ] = src.width;
		u[ 1 ] = src.height;
		u[ 2 ] = this._slots.length;
		u[ 3 ] = camera.orthographic ? FLAG_ORTHOGRAPHIC : 0;
		f[ 4 ] = s.radius;
		f[ 5 ] = s.smoothRadius;
		f[ 6 ] = s.movedRadius;
		f[ 7 ] = s.depthTolerance;
		f[ 8 ] = s.normalTolerance;
		f[ 9 ] = s.roughStart;
		f[ 10 ] = s.roughEnd;
		const leaves = [ ...this._tracked.keys() ].sort( ( a, b ) => a - b );
		u[ 11 ] = leaves.length;
		f.set( camera.world, 12 );
		f.set( camera.projInv, 28 );
		f[ 44 ] = Math.cos( s.viewTurn[ 0 ] * Math.PI / 180 );
		f[ 45 ] = Math.cos( s.viewTurn[ 1 ] * Math.PI / 180 );
		this.device.queue.writeBuffer( this._paramsBuffer, 0, this._params );

		const slots = new ArrayBuffer( WINDOW_SLOT_STRIDE * this.radius );
		this._slots.forEach( ( slot, k ) => {

			const at = k * WINDOW_SLOT_STRIDE;
			new Float32Array( slots, at, 24 ).set( [ ...slot.viewProj, ...slot.camPos, ...slot.camDir ] );
			new Uint32Array( slots, at + 96, 1 )[ 0 ] = slot.layer;

		} );
		this.device.queue.writeBuffer( this._slotBuffer, 0, slots );

		// Each tracked placement's current-to-past world matrix, slot by slot.
		const count = Math.max( leaves.length, 1 );
		const matrices = new Float32Array( count * Math.max( this._slots.length, 1 ) * 16 );
		leaves.forEach( ( leaf, i ) => {

			const { matrixOf, before } = this._tracked.get( leaf );
			this._matB.fromArray( matrixOf() ).invert();
			this._slots.forEach( ( slot, k ) => this._matA.fromArray( slot.matrices.get( leaf ) ?? before ).multiply( this._matB )
				.toArray( matrices, ( k * leaves.length + i ) * 16 ) );

		} );
		this._leafBuffer = upload( this.device, this._leafBuffer, 'oidn-frame-window-leaves', Uint32Array.from( leaves.length ? leaves : [ 0 ] ) );
		this._matrixBuffer = upload( this.device, this._matrixBuffer, 'oidn-frame-window-matrices', matrices );

	}

	_release() {

		if ( this._ring ) Object.values( this._ring ).forEach( t => t.destroy() );
		this._out?.destroy();
		this._slotBuffer?.destroy();
		this._leafBuffer?.destroy();
		this._matrixBuffer?.destroy();
		this._ring = null;
		this._out = null;
		this._slotBuffer = null;
		this._leafBuffer = null;
		this._matrixBuffer = null;
		this._slots.length = 0;
		this.width = 0;
		this.height = 0;
		this.radius = 0;

	}

}

function frameCamera( camera ) {

	const w = camera.world;
	const back = Math.hypot( w[ 8 ], w[ 9 ], w[ 10 ] );
	return {
		viewProj: Float32Array.from( camera.viewProj ),
		camPos: [ w[ 12 ], w[ 13 ], w[ 14 ], 0 ],
		camDir: [ - w[ 8 ] / back, - w[ 9 ] / back, - w[ 10 ] / back, 0 ],
	};

}

// A storage buffer holding `data`, grown when it no longer fits.
function upload( device, buffer, label, data ) {

	if ( ! buffer || buffer.size < data.byteLength ) {

		buffer?.destroy();
		buffer = device.createBuffer( { label, size: Math.max( data.byteLength, 64 ), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST } );

	}

	device.queue.writeBuffer( buffer, 0, data );
	return buffer;

}
