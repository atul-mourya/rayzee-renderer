import { EventDispatcher, HalfFloatType, RGBAFormat, NearestFilter, NoColorSpace, ClampToEdgeWrapping } from 'three';
import { ExternalTexture } from 'three/webgpu';
import { createLogger, fmt } from '../../Logger.js';
import { DENOISE_BLEND, DENOISE_BLEND_WGSL, denoiseBlendWeight } from './DenoiserSettings.js';

const log = createLogger( 'oidn' );

// The alignment oidn-webgpu pads an image to (its tileScheduler.js).
const OIDN_TILE_ALIGNMENT = 16;

// Mirrored around the frame: at the network's own boundary (zero padding, or oidn-webgpu's repeated
// edge pixel) the outer pixels come out worse than not denoising at all. A multiple of 16 keeps
// the frame on the network's pooling grid, so pixels away from the edges denoise as before.
const OIDN_BORDER = 16;

// GPU ms oidn-webgpu aims a submission at. It times each to the queue's completion, render frames queued between
// included, so at its default (16) a refresh beside the render loop shrinks to tiny submissions and takes seconds.
const OIDN_SUBMIT_MS = 1000;

const INPUT_NAMES = [ 'color', 'albedo', 'normal' ];

/** The buffer oidn-webgpu reads: the frame inside a mirrored border, both sides a multiple of 16. */
function oidnInputSize( width, height ) {

	const align = n => Math.ceil( ( n + 2 * OIDN_BORDER ) / OIDN_TILE_ALIGNMENT ) * OIDN_TILE_ALIGNMENT;
	return { width: align( width ), height: align( height ) };

}

let _loadDenoiser = null;
async function getLoadDenoiser() {

	if ( ! _loadDenoiser ) {

		// The bundle, the path hosts map in their import maps and webpack externals (getting-started.md).
		const { loadDenoiser } = await import( 'oidn-webgpu/dist/oidn.js' );
		if ( typeof loadDenoiser !== 'function' ) throw new Error( 'OIDN needs oidn-webgpu 0.7.1 or later' );
		_loadDenoiser = loadDenoiser;

	}

	return _loadDenoiser;

}

import { getAssetConfig } from '../../AssetConfig.js';
import { sharedDownloads, DOWNLOAD_POLICY } from '../../storage/DownloadCache.js';

const MODEL_CONFIG = {
	// No cleanAux flag in oidn-webgpu, so the blob is it — and it must match what setCleanAuxNormal
	// feeds the aux MRT: an `alb_nrm` model wants the point-sampled normal, a `calb_cnrm` model
	// wants the accumulated one. `cleanAux` is carried here rather than inferred from the tier
	// name, which stopped being possible once a tier other than `fast` used a noisy-aux model.
	//
	// `fast-clean` is the same topology and channel width as `fast` (both 641 KB, widest conv 64)
	// so it costs the same to run, and only differs in being trained for a clean guide.
	QUALITY_MODELS: {
		fast: { model: 'rt_hdr_alb_nrm_small', cleanAux: false },
		'fast-clean': { model: 'rt_hdr_calb_cnrm_small', cleanAux: true },
		balance: { model: 'rt_hdr_calb_cnrm', cleanAux: true },
		high: { model: 'rt_hdr_calb_cnrm_large', cleanAux: true }
	},
	DEFAULT_OPTIONS: {
		enableOIDN: true,
		oidnQuality: 'fast',
		// A frame no larger in area than this square is denoised whole, in one submission; a larger
		// one as row strips oidn-webgpu sizes. Whole is faster and holds the frame's activations at once.
		tileSize: 1024
	}
};

// Stands in for OIDN's inputScale, which oidn-webgpu only applies on its CPU path — the GPUBuffer
// path leaves the uniform at 1.0. Equivalent because oidn-webgpu does PUForward(col*inputScale) in
// and PUInverse(..)/inputScale out, so pre-multiplying here and dividing it back out of the
// output exposure round-trips.
//
// The scale is produced and consumed entirely on the GPU. Averaging it on the CPU meant copying
// the whole colour buffer back (16 MB at 1024²) and running a per-pixel log loop on the main
// thread, and the `await` on the map drained the queue before the UNet could start.
const OIDN_AUTOEXPOSURE_KEY = 0.18;
const LUM_WG_SIZE = 256;
const LUM_GROUPS = 256;

const INPUT_SCALE_WGSL = /* wgsl */`
const WG: u32 = ${LUM_WG_SIZE}u;
const GROUPS: u32 = ${LUM_GROUPS}u;

@group(0) @binding(0) var<storage, read> col: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read_write> partials: array<f32>;
@group(0) @binding(2) var<uniform> params: vec4<u32>;
@group(0) @binding(3) var<storage, read_write> scaleOut: array<f32>;

var<workgroup> sdata: array<f32, WG>;

fn treeSum( lid: u32 ) {
	var s: u32 = WG >> 1u;
	loop {
		if ( s == 0u ) { break; }
		if ( lid < s ) { sdata[ lid ] = sdata[ lid ] + sdata[ lid + s ]; }
		workgroupBarrier();
		s = s >> 1u;
	}
}

@compute @workgroup_size(${LUM_WG_SIZE})
fn reduce( @builtin(global_invocation_id) gid: vec3<u32>,
		   @builtin(local_invocation_id) lid: vec3<u32>,
		   @builtin(workgroup_id) wid: vec3<u32> ) {

	// x: frame pixels, y: frame width, z: buffer width, w: border. The border is not metered.
	let total = params.x;
	var sum = 0.0;
	var i = gid.x;
	loop {
		if ( i >= total ) { break; }
		let c = col[ ( i / params.y + params.w ) * params.z + i % params.y + params.w ].xyz;
		let lum = 0.212671 * c.r + 0.71516 * c.g + 0.072169 * c.b;
		sum = sum + log2( max( lum, 0.0 ) + 0.0001 );
		i = i + WG * GROUPS;
	}

	sdata[ lid.x ] = sum;
	workgroupBarrier();
	treeSum( lid.x );

	if ( lid.x == 0u ) { partials[ wid.x ] = sdata[ 0 ]; }
}

@compute @workgroup_size(${LUM_WG_SIZE})
fn finalize( @builtin(local_invocation_id) lid: vec3<u32> ) {

	var v = 0.0;
	if ( lid.x < GROUPS ) { v = partials[ lid.x ]; }
	sdata[ lid.x ] = v;
	workgroupBarrier();
	treeSum( lid.x );

	if ( lid.x == 0u ) {
		let scale = ${OIDN_AUTOEXPOSURE_KEY} / exp2( sdata[ 0 ] / f32( params.x ) );
		// Mirrors the CPU guard: a non-finite or non-positive scale means no scaling at all.
		scaleOut[ 0 ] = select( 1.0, scale, scale > 0.0 && scale < 3.4e38 );
	}
}
`;

const COLOR_SCALE_WGSL = /* wgsl */`
@group(0) @binding(0) var<storage, read_write> col: array<vec4<f32>>;
@group(0) @binding(1) var<storage, read> scaleBuf: array<f32>;

@compute @workgroup_size(64)
fn main( @builtin(global_invocation_id) gid: vec3<u32>,
		 @builtin(num_workgroups) nwg: vec3<u32> ) {
	let i = gid.y * nwg.x * 64u + gid.x;
	if ( i >= arrayLength( &col ) ) { return; }
	let c = col[ i ];
	col[ i ] = vec4<f32>( c.xyz * scaleBuf[ 0 ], c.w );
}
`;

const SCALE_WG_SIZE = 64;
// 1D would exceed maxComputeWorkgroupsPerDimension (65535) past ~2048², so the dispatch is 2D.
const SCALE_MAX_WG_X = 32768;

// Denoised linear float -> a picture the pipeline can sample, on the card. The result keeps the
// renderer's own units: no exposure, no grade, no tone curve. Compositor and the renderer's output
// pass apply those to this picture exactly as they do to the raw one.
const UNPACK_WG_SIZE = 16;
const UNPACK_PARAMS_BYTES = 32;
// The weights FinalWrite's second moment uses (shaders/Common.js luminance).
const LUMINANCE_WGSL = 'vec3<f32>( 0.2126, 0.7152, 0.0722 )';
const VARIANCE_WG_SIZE = 8;

// The variance of each pixel's mean luminance, from the path tracer's second moment, into the albedo input's spare
// fourth channel (the network reads three): the output pass weighs the denoised change against it.
const VARIANCE_WGSL = /* wgsl */`
struct VarianceParams {
	bufWidth: u32,
	frameW: u32,
	frameH: u32,
	renderW: u32,
	samples: f32,
};

@group(0) @binding(0) var<storage, read> m2: array<f32>;
@group(0) @binding(1) var<storage, read> col: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> alb: array<vec4<f32>>;
@group(0) @binding(3) var<uniform> P: VarianceParams;

@compute @workgroup_size(${VARIANCE_WG_SIZE}, ${VARIANCE_WG_SIZE})
fn main( @builtin(global_invocation_id) gid: vec3<u32> ) {

	if ( gid.x >= P.frameW || gid.y >= P.frameH ) { return; }
	let i = ( gid.y + ${OIDN_BORDER}u ) * P.bufWidth + gid.x + ${OIDN_BORDER}u;
	let mean = dot( col[ i ].xyz, ${LUMINANCE_WGSL} );
	alb[ i ].w = max( m2[ gid.y * P.renderW + gid.x ] - mean * mean, 0.0 ) / ( P.samples - 1.0 );
}
`;

const UNPACK_WGSL = /* wgsl */`
struct UnpackParams {
	srcWidth: u32,
	tileX: u32,
	tileY: u32,
	tileW: u32,
	tileH: u32,
	border: u32,
	radius: u32,
	// How far the blend below may lean towards the input; 0 leaves the denoised picture as it is.
	weight: f32,
};

@group(0) @binding(0) var<storage, read> src: array<vec4<f32>>;
@group(0) @binding(1) var<uniform> P: UnpackParams;
@group(0) @binding(2) var<storage, read> scaleBuf: array<f32>;
@group(0) @binding(3) var<storage, read> inColor: array<vec4<f32>>;
@group(0) @binding(4) var dst: texture_storage_2d<rgba16float, write>;
@group(0) @binding(5) var<storage, read> inAlbedo: array<vec4<f32>>;

${DENOISE_BLEND_WGSL}

@compute @workgroup_size(${UNPACK_WG_SIZE}, ${UNPACK_WG_SIZE})
fn main( @builtin(global_invocation_id) gid: vec3<u32> ) {

	if ( gid.x >= P.tileW || gid.y >= P.tileH ) { return; }

	let px = P.tileX + gid.x;
	let py = P.tileY + gid.y;
	let si = ( py + P.border ) * P.srcWidth + px + P.border;

	// scaleBuf is the autoexposure factor the input was multiplied by; dividing it out returns
	// the renderer's units. Alpha rides through from the path tracer so a transparent background
	// survives the denoise.
	let scale = scaleBuf[ 0 ];
	var color = src[ si ].xyz / scale;

	if ( P.weight > 0.0 ) {

		// The window stays in this tile: the rest of the output may not be written yet.
		var change = 0.0;
		var variance = 0.0;
		let r = i32( P.radius );
		for ( var dy = - r; dy <= r; dy ++ ) {
			for ( var dx = - r; dx <= r; dx ++ ) {
				let qx = u32( clamp( i32( px ) + dx, i32( P.tileX ), i32( P.tileX + P.tileW ) - 1 ) );
				let qy = u32( clamp( i32( py ) + dy, i32( P.tileY ), i32( P.tileY + P.tileH ) - 1 ) );
				let qi = ( qy + P.border ) * P.srcWidth + qx + P.border;
				let d = dot( src[ qi ].xyz - inColor[ qi ].xyz, ${LUMINANCE_WGSL} ) / scale;
				change += d * d;
				variance += inAlbedo[ qi ].w;
			}
		}
		let taps = f32( ( 2 * r + 1 ) * ( 2 * r + 1 ) );
		color = denoiseBlend( color, inColor[ si ].xyz / scale, change / taps, variance / taps * ${DENOISE_BLEND.slack.toFixed( 4 )}, P.weight );

	}

	textureStore( dst, vec2<u32>( px, py ), vec4<f32>( color, inColor[ si ].w ) );
}
`;

const PACK_WG_SIZE = 8;
// One input's params, at a uniform offset each binding may start at.
const PACK_PARAMS_STRIDE = 256;
const PACK_WGSL = /* wgsl */`
struct Pack { size: vec4<u32>, guard: vec2<f32> } // buffer w, h; frame w, h; firefly level, ratio (0 = off)

@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> dst: array<vec4<f32>>;
@group(0) @binding(2) var<uniform> P: Pack;
@group(0) @binding(3) var<storage, read_write> broken: atomic<u32>;

fn mirror( i: i32, n: i32 ) -> i32 {
	let m = abs( i );
	return clamp( select( m, 2 * n - 2 - m, m >= n ), 0, n - 1 );
}

// NaN and infinity from the bits: a compiler may assume floats are finite.
fn nonFinite( v: vec4<f32> ) -> vec4<bool> {
	return ( bitcast<vec4<u32>>( v ) & vec4<u32>( 0x7fffffffu ) ) >= vec4<u32>( 0x7f800000u );
}

fn peak( v: vec4<f32> ) -> f32 {
	return select( max( v.x, max( v.y, v.z ) ), 0.0, any( nonFinite( v ).xyz ) );
}

@compute @workgroup_size(${PACK_WG_SIZE}, ${PACK_WG_SIZE})
fn main( @builtin(global_invocation_id) gid: vec3<u32> ) {

	let size = P.size;
	if ( gid.x >= size.x || gid.y >= size.y ) { return; }
	let p = vec2<i32>( gid.xy ) - ${OIDN_BORDER};
	let s = vec2<i32>( mirror( p.x, i32( size.z ) ), mirror( p.y, i32( size.w ) ) );
	var v = textureLoad( src, s, 0 );
	let bad = nonFinite( v );

	let high = peak( v );
	if ( P.guard.x > 0.0 && high > P.guard.x ) {

		var near = 0.0;
		for ( var dy = -1; dy <= 1; dy++ ) {
			for ( var dx = -1; dx <= 1; dx++ ) {
				if ( dx == 0 && dy == 0 ) { continue; }
				let t = vec2<i32>( mirror( s.x + dx, i32( size.z ) ), mirror( s.y + dy, i32( size.w ) ) );
				near = max( near, peak( textureLoad( src, t, 0 ) ) );
			}
		}
		let limit = max( P.guard.x, P.guard.y * near );
		if ( high > limit ) { v = vec4<f32>( v.xyz * ( limit / high ), v.w ); }

	}

	dst[ gid.y * size.x + gid.x ] = select( v, vec4<f32>( 0.0 ), bad );
	if ( any( bad ) && all( p >= vec2<i32>( 0 ) ) && all( p < vec2<i32>( size.zw ) ) ) { atomicAdd( &broken, 1u ); }
}
`;

export class OIDNDenoiser extends EventDispatcher {

	/**
	 * @param {import('three/webgpu').WebGPURenderer} renderer
	 * @param {Object} [options]
	 */
	constructor( renderer, options = {} ) {

		super();

		if ( ! renderer ) throw new Error( 'OIDNDenoiser requires a renderer' );

		this.renderer = renderer;
		// The size everything is measured in. The denoiser paints no canvas: its result is a
		// picture handed to the pipeline, so this is the only size it knows.
		this._renderWidth = renderer.domElement.width;
		this._renderHeight = renderer.domElement.height;
		// The frame being denoised: the render size, or smaller while the camera moves (setFrameSize).
		this._frameWidth = this._renderWidth;
		this._frameHeight = this._renderHeight;
		// A run aborted by a frame-size change still submits for a microtask or two.
		this._drainAborted = false;

		// WebGPU GPU-native path (no CPU readback for inputs)
		// backendParams: () => { device: GPUDevice, adapterInfo: GPUAdapterInfo|null }
		// getGPUTextures: ( { continuous } ) => { color: GPUTexture, albedo: GPUTexture, normal: GPUTexture }
		this.backendParamsGetter = options.backendParams || null;
		this.getGPUTextures = options.getGPUTextures || null;
		this.gpuDevice = null;

		// Cached GPU storage buffers for texture→buffer copies (reused across denoise calls)
		this._gpuInputBuffers = { color: null, albedo: null, normal: null };
		// The frame the buffers hold; they are allocated at oidnInputSize() of it.
		this._gpuInputBufferSize = { width: 0, height: 0 };
		// Packs the frame and its mirrored border; see _beginPack.
		this._packPipeline = null;
		this._packLayout = null;
		this._packParams = null;
		// NaN or infinite input pixels, counted by the pack and read back without waiting.
		this._broken = null;
		this._brokenRead = null;
		this._brokenReading = false;
		this._brokenReported = false;
		// The autoexposure scale never leaves the GPU — _applyColorScale and the output pack
		// both read _inputScaleBuffer directly.
		this._lumReducePipeline = null;
		this._lumFinalizePipeline = null;
		this._lumLayout = null;
		this._lumBindGroup = null;
		this._lumPartials = null;
		this._lumParams = null;
		this._inputScaleBuffer = null;

		this._colorScalePipeline = null;
		this._colorScaleBindGroup = null;

		// The denoised picture, written on the card and handed to the pipeline like any other
		// stage's output. `_outTexture` wraps `_outGPUTexture` so three.js can sample it.
		this._unpackPipeline = null;
		this._outGPUTexture = null;
		this._outTexture = null;
		this._outTexSize = { width: 0, height: 0 };
		// The picture of the other frame size, kept while it may still be on screen (_ensureOutputTexture).
		this._retiredOut = null;

		// Merge options with defaults
		this.config = { ...MODEL_CONFIG.DEFAULT_OPTIONS, ...options };

		// Destructure for easier access
		this._enabled = this.config.enableOIDN;
		this.quality = this.config.oidnQuality;
		this.maxTileSize = this.config.tileSize;
		// How the last completed denoise ran: { route: 'whole' | 'strips' | 'tiles', parts }.
		this.lastRoute = null;
		// Set by profileNextDenoise(), consumed by the next run; its per-layer timings land in _lastProfile.
		this._profileNext = false;
		this._lastProfile = null;

		// State management
		this.state = {
			isDenoising: false,
			isLoading: false,
			abortController: null
		};

		// Parts written into the output picture by the run in flight; zero means the library gave
		// no progress and the whole image has to be written at the end.
		this._tilesWritten = 0;

		// Identifies the live run. A run superseded by abort() must not clear the state its
		// successor already owns.
		this._runId = 0;
		// The output picture holds a denoised frame the pipeline can show.
		this._hasOutput = false;
		// Wall time of the last completed denoise, for cadence policy. 0 until one finishes.
		this.lastDenoiseMs = 0;

		this.currentTZAUrl = null;
		this.unet = null;
		// url → Promise<ArrayBuffer>, so a tier swap never downloads the model again.
		this._weights = new Map();
		// A start() requested while the UNet is still loading is deferred here and fired
		// once loading finishes, instead of being silently dropped.
		this._pendingStart = false;
		this._pendingStartContinuous = false;
		// A weight load requested while another is in flight, to run when that one finishes.
		this._reloadPending = false;

		// The weights download once it is on, not before.
		if ( this._enabled ) this._setupUNetDenoiser();

	}

	get enabled() {

		return this._enabled;

	}

	set enabled( value ) {

		const switchedOn = !! value && ! this._enabled;
		this._enabled = !! value;
		// Loads the tier and size chosen while it was off; a no-op when those are already loaded.
		if ( switchedOn ) this._setupUNetDenoiser();

	}

	/**
	 * Whether the tier's model expects a clean (accumulated) auxiliary guide rather than a
	 * point-sampled one. The aux MRT has to be fed to match, or the guide fights the weights.
	 * @param {string} [quality] defaults to the active tier
	 * @returns {boolean}
	 */
	expectsCleanAux( quality = this.quality ) {

		const { QUALITY_MODELS } = MODEL_CONFIG;
		return ( QUALITY_MODELS[ quality ] || QUALITY_MODELS.balance ).cleanAux;

	}

	/**
	 * Engine, precision, model, kernel, tile state and resource counts from the live UNet.
	 * @returns {Object|null} null before the weights load
	 */
	getRuntimeInfo() {

		return this.unet?.getRuntimeInfo?.() ?? null;

	}

	/**
	 * Arms per-layer GPU timestamping for the next denoise. Needs `timestamp-query` on the
	 * device; one denoise only, so call it again for each capture.
	 * @returns {boolean} whether the capture was armed
	 */
	profileNextDenoise() {

		this._lastProfile = null;
		this._profileNext = !! this.unet && !! this.gpuDevice?.features?.has( 'timestamp-query' );
		return this._profileNext;

	}

	/**
	 * Per-layer GPU timings from the last denoise armed by {@link profileNextDenoise}.
	 * @returns {Promise<Object|null>}
	 */
	async getLastDenoiseProfile() {

		return this._lastProfile;

	}

	/**
	 * `'throughput'` (the whole frame in one submission) for a frame no larger in area than the cap's
	 * square, border included, so a wide frame that fits stays whole; `'responsive'` (row strips) past it.
	 * oidn-webgpu falls back to strips by itself where a whole frame passes the device's limits.
	 * @returns {'throughput'|'responsive'}
	 */
	_priority( width, height ) {

		const input = oidnInputSize( width, height );
		const largest = oidnInputSize( this.maxTileSize, this.maxTileSize );
		return input.width * input.height <= largest.width * largest.height ? 'throughput' : 'responsive';

	}

	_setupUNetDenoiser() {

		if ( ! this._enabled ) return Promise.resolve();

		if ( this.state.isLoading ) {

			// Dropping this would leave `quality` describing weights that were never fetched, and
			// nothing would ever fetch them. Reachable on every render now that the refreshes and
			// the finished image use different tiers. Flag it; the running load picks it up.
			this._reloadPending = true;
			return Promise.resolve();

		}

		this._loading = this._loadUNet();
		return this._loading;

	}

	/** Resolves once no weights are loading, including a reload queued behind the current one. */
	whenLoaded() {

		return this.state.isLoading ? this._loading : Promise.resolve();

	}

	async _loadUNet() {

		do {

			this._reloadPending = false;
			this.state.isLoading = true;

			try {

				await this._loadUNetWeights();

			} catch ( error ) {

				log.error( 'UNet weights failed to load:', error );
				this.dispatchEvent( { type: 'error', error: new Error( `Denoiser loading failed: ${error.message}` ), url: this._generateTzaUrl() } );

			} finally {

				this.state.isLoading = false;

			}

		} while ( this._reloadPending );

		// Fire a start() that arrived mid-load, unless it was disabled meanwhile. After a failed
		// load too: it denoises nothing but still sends 'end', which its caller waits for. Outside
		// the loop, so a no-op reload still releases it — it used to be stranded by the early return below.
		if ( this._pendingStart && this.enabled ) {

			const continuous = this._pendingStartContinuous;
			this._pendingStart = false;
			this._pendingStartContinuous = false;
			this.start( { continuous } );

		}

	}

	async _loadUNetWeights() {

		const tzaUrl = this._generateTzaUrl();
		if ( this.currentTZAUrl === tzaUrl && this.unet ) return;

		this.dispatchEvent( { type: 'loading', message: 'Loading UNet denoiser...' } );

		if ( this.unet ) {

			// A tile already started still writes into the old network once its microtasks run;
			// disposing under it submitted destroyed buffers.
			if ( this.state.isDenoising ) this.state.abortController?.abort();
			await new Promise( resolve => setTimeout( resolve, 0 ) );
			this.unet.dispose();
			this.unet = null;

		}

		// GPU-native path: share the existing GPUDevice so oidn-webgpu uses the
		// same device as the renderer — no second device, no CPU roundtrip for inputs.
		if ( this.backendParamsGetter ) this.gpuDevice = this.backendParamsGetter()?.device ?? null;

		const loadDenoiser = await getLoadDenoiser();
		this.unet = await loadDenoiser( await this._fetchWeights( tzaUrl ), { device: this.gpuDevice ?? undefined, hdr: true, targetSubmitMs: OIDN_SUBMIT_MS } );

		this.currentTZAUrl = tzaUrl;
		this.dispatchEvent( { type: 'loaded' } );
		log.debug( 'UNet weights loaded:', tzaUrl );

	}

	_fetchWeights( url ) {

		let bytes = this._weights.get( url );
		if ( ! bytes ) {

			bytes = sharedDownloads().fetch( url, { policy: DOWNLOAD_POLICY.IMMUTABLE } )
				.then( ( { file, release } ) => file.arrayBuffer().finally( release ) );
			bytes.catch( () => this._weights.delete( url ) );
			this._weights.set( url, bytes );

		}

		return bytes;

	}

	_generateTzaUrl() {

		const { oidnWeightsBaseUrl } = getAssetConfig();
		const { QUALITY_MODELS } = MODEL_CONFIG;
		const tier = QUALITY_MODELS[ this.quality ] || QUALITY_MODELS.balance;
		return `${oidnWeightsBaseUrl}${tier.model}.tza`;

	}

	// Public configuration methods with validation
	async updateConfiguration( newConfig ) {

		const hasChanged = Object.keys( newConfig ).some( key => this.config[ key ] !== newConfig[ key ] );

		if ( ! hasChanged ) return;

		// Update configuration
		Object.assign( this.config, newConfig );
		this.quality = this.config.oidnQuality;
		this.maxTileSize = this.config.tileSize;

		// Reload denoiser if necessary
		await this._setupUNetDenoiser();

	}

	async updateQuality( value ) {

		if ( ! Object.prototype.hasOwnProperty.call( MODEL_CONFIG.QUALITY_MODELS, value ) ) {

			throw new Error( `Invalid quality setting: ${value}. Must be one of: ${Object.keys( MODEL_CONFIG.QUALITY_MODELS ).join( ', ' )}` );

		}

		await this.updateConfiguration( { oidnQuality: value } );

	}

	/**
	 * @param {Object}  [options]
	 * @param {boolean} [options.continuous=false] - A cadence run rather than the final denoise.
	 *   Tagged onto the start/end events so consumers can tell a background refresh from the
	 *   one-shot denoise that ends a render.
	 */
	async start( { continuous = false } = {} ) {

		if ( ! this.enabled || this.state.isDenoising ) {

			return false;

		}

		// UNet weights still loading — defer the start (fired from _setupUNetDenoiser's
		// finally) rather than silently dropping this frame's denoise request.
		if ( this.state.isLoading ) {

			// A deferred cadence run must stay a cadence run, or it surfaces as the final
			// denoise: tile border, status badge, upscaler chain. A non-cadence start joining
			// the same deferral wins.
			this._pendingStartContinuous = this._pendingStart
				? this._pendingStartContinuous && continuous
				: continuous;
			this._pendingStart = true;
			return false;

		}

		this.dispatchEvent( { type: 'start', continuous } );

		const startTime = performance.now();
		const success = await this.execute( continuous );

		if ( success ) {

			this.renderer?.resetState?.();

			this.lastDenoiseMs = performance.now() - startTime;
			log.debug( `denoise complete in ${fmt.ms( this.lastDenoiseMs )} · quality ${this.quality}` );

		}

		return success;

	}

	async execute( continuous = false ) {

		// Create abort controller for this execution
		const runId = ++ this._runId;
		this.state.abortController = new AbortController();
		this.state.isDenoising = true;
		const startTime = performance.now();
		let delivered = false;

		try {

			// Inside the try, so the finally ends what start() announced: with no weights (a failed
			// load) the Denoising badge, the closing upscaler and a video export waited forever.
			if ( ! this.enabled || ! this.unet ) return false;

			// Let it land before this run resizes oidn-webgpu's buffers for the new frame.
			if ( this._drainAborted ) {

				this._drainAborted = false;
				await new Promise( resolve => setTimeout( resolve, 0 ) );
				if ( this.state.abortController?.signal.aborted ) return false;

			}

			// The GPU path bails out early — no textures yet, no device — by returning false, and
			// a caller that read that as success published a picture nothing had written to.
			delivered = await this._executeUNetGPU( continuous ) !== false;
			return delivered;

		} catch ( error ) {

			if ( error.name === 'AbortError' ) {

				log.debug( 'denoise aborted' );

			} else {

				log.error( 'denoise error:', error );

			}

			return false;

		} finally {

			// An aborted run resolves after its replacement has already started; clearing the
			// shared state then would strand the live run without an abort controller.
			if ( this._runId === runId ) {

				this.state.isDenoising = false;
				this.state.abortController = null;

			}

			this.dispatchEvent( { type: 'end', continuous, delivered, ms: performance.now() - startTime } );

		}

	}

	/**
	 * GPU-native execution path. Copies render target textures into GPU storage buffers
	 * (GPU-only, no CPU roundtrip), then passes those buffers to oidn-webgpu's GPUBuffer path.
	 *
	 * Note: oidn-webgpu's GPUTexture input path produces NaN outputs — using GPUBuffer instead.
	 */
	async _executeUNetGPU( continuous = false ) {

		const width = this._frameWidth;
		const height = this._frameHeight;

		if ( ! this.getGPUTextures ) {

			log.warn( 'GPU mode enabled but getGPUTextures not provided' );
			return false;

		}

		const textures = this.getGPUTextures( { continuous } );
		if ( ! textures?.color ) {

			log.warn( 'GPU textures not ready yet' );
			return false;

		}

		const device = this.gpuDevice;
		if ( ! device ) {

			log.warn( 'gpuDevice not available' );
			return false;

		}

		// Ensure storage buffers are sized correctly (recreate on resolution change)
		this._ensureGPUInputBuffers( width, height );

		this._copyInputs( device, textures, width, height );
		const blend = textures.variance ? this._writeVariance( device, textures.variance, width, height ) : null;

		// Autoexposure and the pre-multiply it drives, both on the GPU and both queued behind the
		// copies above. Nothing is awaited here — an await would drain the queue before the UNet.
		const input = oidnInputSize( width, height );
		this._computeInputScale( device, width, height );
		this._applyColorScale( device, input.width * input.height );

		// A final denoise is shown tile by tile, so the tiles still to come must show this render
		// rather than the blank or previous-view picture the output holds between runs.
		if ( ! continuous && ! this._hasOutput ) {

			this._unpackToTexture( this._gpuInputBuffers.color, { x: 0, y: 0, width, height }, false );

		}

		const image = data => ( { data, width: input.width, height: input.height } );
		const config = {
			color: image( this._gpuInputBuffers.color ),
			albedo: image( this._gpuInputBuffers.albedo ),
			normal: image( this._gpuInputBuffers.normal )
		};

		return this._executeWithAbortGPU( config, continuous, blend );

	}

	/**
	 * Each pixel's variance of the mean into the albedo input's fourth channel, while the colour is still in the renderer's
	 * units. @returns {{ weight: number, radius: number }|null} the output pass's blend, null when it would do nothing
	 * @private
	 */
	_writeVariance( device, { buffer, samples, width: renderWidth }, width, height ) {

		const weight = denoiseBlendWeight( samples );
		if ( weight <= 0 ) return null;

		if ( ! this._variancePipeline ) {

			this._variancePipeline = device.createComputePipeline( {
				label: 'oidn-variance',
				layout: 'auto',
				compute: { module: device.createShaderModule( { label: 'oidn-variance', code: VARIANCE_WGSL } ), entryPoint: 'main' },
			} );
			this._varianceParams = device.createBuffer( { label: 'oidn-variance-params', size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST } );

		}

		const input = oidnInputSize( width, height );
		const params = new ArrayBuffer( 32 );
		new Uint32Array( params, 0, 4 ).set( [ input.width, width, height, renderWidth ] );
		new Float32Array( params, 16, 1 )[ 0 ] = samples;
		device.queue.writeBuffer( this._varianceParams, 0, params );

		const encoder = device.createCommandEncoder( { label: 'oidn-variance' } );
		const pass = encoder.beginComputePass( { label: 'oidn-variance' } );
		pass.setPipeline( this._variancePipeline );
		pass.setBindGroup( 0, device.createBindGroup( {
			layout: this._variancePipeline.getBindGroupLayout( 0 ),
			entries: [
				{ binding: 0, resource: { buffer } },
				{ binding: 1, resource: { buffer: this._gpuInputBuffers.color } },
				{ binding: 2, resource: { buffer: this._gpuInputBuffers.albedo } },
				{ binding: 3, resource: { buffer: this._varianceParams } },
			],
		} ) );
		pass.dispatchWorkgroups( Math.ceil( width / VARIANCE_WG_SIZE ), Math.ceil( height / VARIANCE_WG_SIZE ) );
		pass.end();
		device.queue.submit( [ encoder.finish() ] );

		return { weight, radius: DENOISE_BLEND.radius };

	}

	/** Copies the render's colour, albedo and normal into the buffers oidn-webgpu reads, border included. @private */
	_copyInputs( device, textures, width, height ) {

		const input = oidnInputSize( width, height );
		const encoder = device.createCommandEncoder( { label: 'oidn-tex-to-buf' } );
		const stride = this._ensureBrokenCounts( device );
		encoder.clearBuffer( this._broken );
		const pass = this._beginPack( device, encoder, input, width, height, textures.guard );

		// The normal stays [0,1]-encoded. This contradicts OIDN's API ("must be in the [-1,1]
		// range") but is right for this port: OIDN's own getNormal (cpu_input_process.isph) does
		// `value*0.5+0.5` before the network, and oidn-webgpu omits that remap. Decoding to [-1,1]
		// measured 0.878 -> 2.439 denoise ratio at 64 spp. Do not "fix" it.
		for ( const [ k, name ] of INPUT_NAMES.entries() ) {

			pass.setBindGroup( 0, device.createBindGroup( {
				layout: this._packLayout,
				entries: [
					{ binding: 0, resource: textures[ name ].createView() },
					{ binding: 1, resource: { buffer: this._gpuInputBuffers[ name ] } },
					{ binding: 2, resource: { buffer: this._packParams, offset: k * PACK_PARAMS_STRIDE, size: 32 } },
					{ binding: 3, resource: { buffer: this._broken, offset: k * stride, size: 4 } },
				],
			} ) );
			pass.dispatchWorkgroups( Math.ceil( input.width / PACK_WG_SIZE ), Math.ceil( input.height / PACK_WG_SIZE ) );

		}

		pass.end();

		// Skipped while the last count is still being read: a mapped buffer cannot be written.
		const read = this._brokenReading ? null : this._brokenRead;
		if ( read ) for ( let k = 0; k < INPUT_NAMES.length; k ++ ) encoder.copyBufferToBuffer( this._broken, k * stride, read, k * 4, 4 );
		device.queue.submit( [ encoder.finish() ] );
		if ( read ) this._readBrokenCounts( read );

	}

	/** One counter per input, each at its own storage-binding offset. @returns {number} the stride @private */
	_ensureBrokenCounts( device ) {

		const stride = device.limits.minStorageBufferOffsetAlignment;
		if ( ! this._broken ) {

			this._broken = device.createBuffer( { label: 'oidn-broken-pixels', size: stride * INPUT_NAMES.length, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST } );
			this._brokenRead = device.createBuffer( { label: 'oidn-broken-pixels-read', size: 4 * INPUT_NAMES.length, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST } );

		}

		return stride;

	}

	/** Reports NaN or infinite input pixels once, until a frame arrives without any. @private */
	_readBrokenCounts( read ) {

		this._brokenReading = true;
		read.mapAsync( GPUMapMode.READ ).then( () => {

			const [ color, albedo, normal ] = new Uint32Array( read.getMappedRange() );
			read.unmap();
			const pixels = color + albedo + normal;
			if ( pixels > 0 && ! this._brokenReported ) this.dispatchEvent( { type: 'nonFinite', color, albedo, normal } );
			this._brokenReported = pixels > 0;

		}, () => {} ).finally( () => {

			this._brokenReading = false;

		} );

	}

	/**
	 * Creates or recreates the GPU storage buffers used as oidn-webgpu inputs. Sized for the render,
	 * so a moving camera's smaller frames reuse them.
	 */
	_ensureGPUInputBuffers( width, height ) {

		const input = oidnInputSize( Math.max( width, this._renderWidth ), Math.max( height, this._renderHeight ) );
		const byteSize = input.width * input.height * 16; // rgba32float

		if ( this._gpuInputBuffers.color?.size !== byteSize ) {

			this._destroyGPUInputBuffers();

			const device = this.gpuDevice;
			const usage = GPUBufferUsage.COPY_DST | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC;
			this._gpuInputBuffers.color = device.createBuffer( { label: 'oidn-in-color', size: byteSize, usage } );
			this._gpuInputBuffers.albedo = device.createBuffer( { label: 'oidn-in-albedo', size: byteSize, usage } );
			this._gpuInputBuffers.normal = device.createBuffer( { label: 'oidn-in-normal', size: byteSize, usage } );

		}

		this._gpuInputBufferSize = { width, height };

	}

	/**
	 * Opens the compute pass that packs a frame into its bordered buffer; one dispatch per texture follows.
	 * @param {?number[]} [guard] - the colour's firefly [ level, ratio ], or none
	 * @private
	 */
	_beginPack( device, encoder, input, width, height, guard = null ) {

		if ( ! this._packPipeline ) {

			// Explicit: rgba32float is unfilterable, which an auto layout would not declare.
			this._packLayout = device.createBindGroupLayout( {
				label: 'oidn-pack',
				entries: [
					{ binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
					{ binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
					{ binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
					{ binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
				],
			} );
			this._packPipeline = device.createComputePipeline( {
				label: 'oidn-pack',
				layout: device.createPipelineLayout( { bindGroupLayouts: [ this._packLayout ] } ),
				compute: { module: device.createShaderModule( { label: 'oidn-pack', code: PACK_WGSL } ), entryPoint: 'main' },
			} );

		}

		this._packParams ??= device.createBuffer( { label: 'oidn-pack-params', size: PACK_PARAMS_STRIDE * INPUT_NAMES.length, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST } );
		const params = new ArrayBuffer( PACK_PARAMS_STRIDE * INPUT_NAMES.length );
		for ( let k = 0; k < INPUT_NAMES.length; k ++ ) {

			new Uint32Array( params, k * PACK_PARAMS_STRIDE, 4 ).set( [ input.width, input.height, width, height ] );
			if ( k === 0 && guard ) new Float32Array( params, k * PACK_PARAMS_STRIDE + 16, 2 ).set( guard );

		}

		device.queue.writeBuffer( this._packParams, 0, params );

		const pass = encoder.beginComputePass( { label: 'oidn-pack' } );
		pass.setPipeline( this._packPipeline );
		return pass;

	}

	_destroyGPUInputBuffers() {

		this._gpuInputBuffers.color?.destroy();
		this._gpuInputBuffers.albedo?.destroy();
		this._gpuInputBuffers.normal?.destroy();
		this._packParams?.destroy();

		// Bind groups hold the destroyed buffers; pipelines are device-scoped and survive.
		this._colorScaleBindGroup = null;
		this._lumBindGroup = null;
		this._lumPartials?.destroy();
		this._lumPartials = null;
		this._lumParams?.destroy();
		this._lumParams = null;
		this._inputScaleBuffer?.destroy();
		this._inputScaleBuffer = null;
		this._gpuInputBuffers = { color: null, albedo: null, normal: null };
		this._packParams = null;
		this._gpuInputBufferSize = { width: 0, height: 0 };

	}

	/**
	 * Builds the autoexposure reduction, the colour pre-multiply and the output pack. All three
	 * share the scale buffer, so they are created together.
	 * @returns {boolean} whether the GPU path is usable
	 */
	_ensureScalePipelines( device ) {

		const buffer = this._gpuInputBuffers.color;
		if ( ! device || ! buffer ) return false;

		if ( ! this._lumLayout ) {

			// Explicit rather than 'auto': `finalize` does not reference `col`, and an auto
			// layout would drop that binding and reject the shared bind group.
			this._lumLayout = device.createBindGroupLayout( {
				label: 'oidn-autoexposure',
				entries: [
					{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
					{ binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
					{ binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
					{ binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }
				]
			} );

			const module = device.createShaderModule( { label: 'oidn-autoexposure', code: INPUT_SCALE_WGSL } );
			const layout = device.createPipelineLayout( { bindGroupLayouts: [ this._lumLayout ] } );
			this._lumReducePipeline = device.createComputePipeline( {
				label: 'oidn-autoexposure-reduce', layout, compute: { module, entryPoint: 'reduce' }
			} );
			this._lumFinalizePipeline = device.createComputePipeline( {
				label: 'oidn-autoexposure-finalize', layout, compute: { module, entryPoint: 'finalize' }
			} );

		}

		if ( ! this._colorScalePipeline ) {

			this._colorScalePipeline = device.createComputePipeline( {
				label: 'oidn-color-scale',
				layout: 'auto',
				compute: {
					module: device.createShaderModule( { label: 'oidn-color-scale', code: COLOR_SCALE_WGSL } ),
					entryPoint: 'main'
				}
			} );

		}

		if ( ! this._unpackPipeline ) {

			this._unpackPipeline = device.createComputePipeline( {
				label: 'oidn-output-unpack',
				layout: 'auto',
				compute: {
					module: device.createShaderModule( { label: 'oidn-output-unpack', code: UNPACK_WGSL } ),
					entryPoint: 'main'
				}
			} );

		}

		if ( ! this._inputScaleBuffer ) {

			this._inputScaleBuffer = device.createBuffer( {
				label: 'oidn-input-scale',
				// COPY_SRC is for debugging only: it lets the chosen exposure be read back.
				usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
				size: 4
			} );
			this._lumPartials = device.createBuffer( {
				label: 'oidn-autoexposure-partials',
				size: LUM_GROUPS * 4,
				usage: GPUBufferUsage.STORAGE
			} );
			this._lumParams = device.createBuffer( {
				label: 'oidn-autoexposure-params',
				size: 16,
				usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
			} );

		}

		if ( ! this._lumBindGroup ) {

			this._lumBindGroup = device.createBindGroup( {
				label: 'oidn-autoexposure',
				layout: this._lumLayout,
				entries: [
					{ binding: 0, resource: { buffer } },
					{ binding: 1, resource: { buffer: this._lumPartials } },
					{ binding: 2, resource: { buffer: this._lumParams } },
					{ binding: 3, resource: { buffer: this._inputScaleBuffer } }
				]
			} );

		}

		if ( ! this._colorScaleBindGroup ) {

			this._colorScaleBindGroup = device.createBindGroup( {
				label: 'oidn-color-scale',
				layout: this._colorScalePipeline.getBindGroupLayout( 0 ),
				entries: [
					{ binding: 0, resource: { buffer } },
					{ binding: 1, resource: { buffer: this._inputScaleBuffer } }
				]
			} );

		}

		return true;

	}

	/** Writes OIDN's autoexposure scale into `_inputScaleBuffer`. Never read back. */
	_computeInputScale( device, width, height ) {

		if ( ! this._ensureScalePipelines( device ) ) return;

		if ( globalThis.__OIDN_NO_INPUT_SCALE ) {

			device.queue.writeBuffer( this._inputScaleBuffer, 0, new Float32Array( [ 1.0 ] ) );
			return;

		}

		const input = oidnInputSize( width, height );
		device.queue.writeBuffer( this._lumParams, 0, new Uint32Array( [ width * height, width, input.width, OIDN_BORDER ] ) );

		const encoder = device.createCommandEncoder( { label: 'oidn-autoexposure' } );

		// Two passes, not two dispatches in one: `finalize` consumes what `reduce` wrote, and
		// pass boundaries are where WebGPU guarantees that ordering.
		const reduce = encoder.beginComputePass( { label: 'oidn-autoexposure-reduce' } );
		reduce.setPipeline( this._lumReducePipeline );
		reduce.setBindGroup( 0, this._lumBindGroup );
		reduce.dispatchWorkgroups( LUM_GROUPS, 1, 1 );
		reduce.end();

		const finalize = encoder.beginComputePass( { label: 'oidn-autoexposure-finalize' } );
		finalize.setPipeline( this._lumFinalizePipeline );
		finalize.setBindGroup( 0, this._lumBindGroup );
		finalize.dispatchWorkgroups( 1, 1, 1 );
		finalize.end();

		device.queue.submit( [ encoder.finish() ] );

	}

	/** Pre-multiplies the colour buffer by the autoexposure scale. */
	_applyColorScale( device, pixelCount ) {

		if ( ! this._ensureScalePipelines( device ) ) return;

		const wgTotal = Math.ceil( pixelCount / SCALE_WG_SIZE );
		const wgX = Math.min( wgTotal, SCALE_MAX_WG_X );
		const wgY = Math.ceil( wgTotal / wgX );

		const encoder = device.createCommandEncoder( { label: 'oidn-color-scale' } );
		const pass = encoder.beginComputePass( { label: 'oidn-color-scale' } );
		pass.setPipeline( this._colorScalePipeline );
		pass.setBindGroup( 0, this._colorScaleBindGroup );
		pass.dispatchWorkgroups( wgX, wgY, 1 );
		pass.end();
		device.queue.submit( [ encoder.finish() ] );

	}

	/**
	 * The picture the pipeline samples, or null until a denoise has produced one. Owned here and
	 * replaced on a resize, so callers re-read it rather than holding on to it.
	 * @returns {?import('three').Texture}
	 */
	get outputTexture() {

		return this._outTexture;

	}

	/** Bytes of the GPU memory this pass allocates itself; oidn-webgpu's network is not among them. */
	gpuBytes() {

		const { color, albedo, normal } = this._gpuInputBuffers;
		const out = this._outGPUTexture ? this._outTexSize.width * this._outTexSize.height * 8 : 0; // rgba16float
		const retired = this._retiredOut ? this._retiredOut.size.width * this._retiredOut.size.height * 8 : 0;
		return ( color?.size ?? 0 ) + ( albedo?.size ?? 0 ) + ( normal?.size ?? 0 ) + out + retired;

	}

	/**
	 * Makes sure the output picture exists at the frame size. A resize makes a new one rather than
	 * resizing in place: three.js caches the card-side handle against the wrapper, so the wrapper
	 * has to be new too.
	 *
	 * The one it replaces is still on screen until this run publishes, so it is kept as the retired
	 * picture — and taken back when the frame returns to its size, as each camera move does.
	 */
	_ensureOutputTexture( device, width, height ) {

		if ( this._outGPUTexture && this._outTexSize.width === width && this._outTexSize.height === height ) return;

		const retired = this._retiredOut;
		this._retiredOut = this._outGPUTexture ? { texture: this._outTexture, gpu: this._outGPUTexture, size: this._outTexSize } : null;

		if ( retired?.size.width === width && retired.size.height === height ) {

			this._outTexture = retired.texture;
			this._outGPUTexture = retired.gpu;
			this._outTexSize = retired.size;
			return;

		}

		retired?.texture.dispose();
		retired?.gpu.destroy();

		// Half float, like NRD's output: this picture is read once, by the display. Full float
		// would double both the memory it holds and the bandwidth of writing and sampling it, to
		// carry precision the tone curve and an 8-bit canvas immediately throw away. Measured
		// identical to within 0.02/255 of the mean.
		this._outGPUTexture = device.createTexture( {
			label: 'oidn-output',
			size: { width, height, depthOrArrayLayers: 1 },
			format: 'rgba16float',
			usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC
		} );

		const tex = new ExternalTexture( this._outGPUTexture );
		tex.name = 'oidn:output';
		tex.image = { width, height, depth: 1 };
		tex.type = HalfFloatType;
		tex.format = RGBAFormat;
		tex.colorSpace = NoColorSpace;
		tex.minFilter = NearestFilter;
		tex.magFilter = NearestFilter;
		tex.wrapS = ClampToEdgeWrapping;
		tex.wrapT = ClampToEdgeWrapping;
		tex.generateMipmaps = false;
		tex.flipY = false;

		this._outTexture = tex;
		this._outTexSize = { width, height };

	}

	_releaseOutputTexture() {

		this._outTexture?.dispose();
		this._outGPUTexture?.destroy();
		this._retiredOut?.texture.dispose();
		this._retiredOut?.gpu.destroy();
		this._outTexture = null;
		this._outGPUTexture = null;
		this._retiredOut = null;
		this._outTexSize = { width: 0, height: 0 };

	}

	/**
	 * Writes a rectangle of the denoised buffer into the output picture, on the card.
	 *
	 * @param {GPUBuffer} src - rgba32float, the bordered input size, scaled by the input autoexposure
	 * @param {{x: number, y: number, width: number, height: number}} rect - in frame pixels
	 * @param {boolean} [denoised=true] - false for the raw render laid under a tiled run
	 * @param {{ weight: number, radius: number }|null} [blend] - lean towards the input where the change exceeds its noise
	 */
	_unpackToTexture( src, rect, denoised = true, blend = null ) {

		const device = this.gpuDevice;
		if ( ! device || ! this._ensureScalePipelines( device ) ) return;

		const { x, y, width, height } = rect;

		this._ensureOutputTexture( device, this._frameWidth, this._frameHeight );
		if ( ! this._outGPUTexture ) return;

		const params = device.createBuffer( {
			label: 'oidn-unpack-params',
			size: UNPACK_PARAMS_BYTES,
			usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
		} );

		try {

			const srcWidth = oidnInputSize( this._gpuInputBufferSize.width, this._gpuInputBufferSize.height ).width;
			const values = new ArrayBuffer( UNPACK_PARAMS_BYTES );
			new Uint32Array( values, 0, 7 ).set( [ srcWidth, x, y, width, height, OIDN_BORDER, blend?.radius ?? 0 ] );
			new Float32Array( values, 28, 1 )[ 0 ] = denoised && blend ? blend.weight : 0;
			device.queue.writeBuffer( params, 0, values );

			const bindGroup = device.createBindGroup( {
				label: 'oidn-output-unpack',
				layout: this._unpackPipeline.getBindGroupLayout( 0 ),
				entries: [
					{ binding: 0, resource: { buffer: src } },
					{ binding: 1, resource: { buffer: params } },
					{ binding: 2, resource: { buffer: this._inputScaleBuffer } },
					{ binding: 3, resource: { buffer: this._gpuInputBuffers.color } },
					{ binding: 4, resource: this._outGPUTexture.createView() },
					{ binding: 5, resource: { buffer: this._gpuInputBuffers.albedo } },
				]
			} );

			const encoder = device.createCommandEncoder( { label: 'oidn-output-unpack' } );
			const pass = encoder.beginComputePass( { label: 'oidn-output-unpack' } );
			pass.setPipeline( this._unpackPipeline );
			pass.setBindGroup( 0, bindGroup );
			pass.dispatchWorkgroups(
				Math.ceil( width / UNPACK_WG_SIZE ),
				Math.ceil( height / UNPACK_WG_SIZE ),
				1
			);
			pass.end();
			device.queue.submit( [ encoder.finish() ] );

			// Set here rather than when the run resolves: 'end' is dispatched from execute()'s
			// finally, which runs first, so a listener that waits for the run would see the very
			// first denoise as having produced nothing.
			if ( denoised ) this._hasOutput = true;

		} finally {

			params.destroy();

		}

	}


	/**
	 * The GPU path's denoise. Each part is written straight into the output picture on the card;
	 * 'tileProgress' is what puts it on screen.
	 */
	async _executeWithAbortGPU( config, continuous = false, blend = null ) {

		const profile = this._profileNext;
		this._profileNext = false;
		this._tilesWritten = 0;

		const result = await this.unet.denoise( config, {
			signal: this.state.abortController.signal,
			profile,
			priority: this._priority( this._frameWidth, this._frameHeight ),
			// Refreshes share the GPU with the render; the closing denoise has it to itself.
			scheduling: continuous ? 'animation-frame' : 'event-loop',
			progress: ( { output, region } ) => {

				// `output` is the whole image, so the unpack pass reads the part's rectangle straight out
				// of it. The part in frame pixels, without the border:
				const { width: frameWidth, height: frameHeight } = this._gpuInputBufferSize;
				const x = Math.max( region.x - OIDN_BORDER, 0 );
				const y = Math.max( region.y - OIDN_BORDER, 0 );
				const width = Math.min( region.x + region.width - OIDN_BORDER, frameWidth ) - x;
				const height = Math.min( region.y + region.height - OIDN_BORDER, frameHeight ) - y;
				if ( width <= 0 || height <= 0 ) return;

				const rect = { x, y, width, height };

				this._unpackToTexture( output.data, rect, true, blend );
				this._tilesWritten ++;

				this.dispatchEvent( {
					type: 'tileProgress',
					tile: rect,
					imageWidth: frameWidth,
					imageHeight: frameHeight,
					continuous
				} );

			}
		} );

		this.lastRoute = { route: result.stats.route, parts: result.stats.parts };
		if ( profile ) this._lastProfile = result.profile ?? null;

		// Normally every part is already in the output picture: the parts cover the image exactly.
		// DENOISING_END (which gates screenshot/video capture) fires only after this resolves, so what
		// a capture reads is always a complete picture.
		if ( this._tilesWritten === 0 ) this._displayGPUOutput( result.output, blend );

	}

	/**
	 * Degenerate fallback when no per-tile progress was emitted: one authoritative full paint.
	 * @param {{ data: GPUBuffer }} output
	 */
	_displayGPUOutput( { data: gpuBuffer }, blend = null ) {

		if ( ! this.gpuDevice ) {

			log.error( 'gpuDevice not available for the output picture' );
			return;

		}

		const { width, height } = this._gpuInputBufferSize;
		this._unpackToTexture( gpuBuffer, { x: 0, y: 0, width, height }, true, blend );

	}

	abort() {

		// Cancel any start deferred during loading so a reset supersedes it.
		this._pendingStart = false;
		this._pendingStartContinuous = false;

		if ( ! this.enabled || ! this.state.isDenoising ) return;

		// Signal abort to current operation
		this.state.abortController?.abort();

		// No 'end' here: the aborted execute()'s finally always runs and dispatches one, tagged
		// with that run's `continuous`. Dispatching here too emitted a second, untagged end —
		// a cancelled cadence run announcing itself as the denoise that finishes a render.
		this.state.isDenoising = false;

		log.debug( 'denoise aborted' );

	}

	// Whether the output picture holds a denoised frame the pipeline can show.
	get hasOutput() {

		return this._hasOutput;

	}

	// Call when the picture stops describing anything the viewer should see — a scene change, or a
	// resize. The picture itself is kept and overwritten by the next denoise.
	invalidateOutput() {

		this._hasOutput = false;

	}

	setSize( width, height ) {

		if ( width <= 0 || height <= 0 ) {

			throw new Error( `Invalid dimensions: ${width}x${height}` );

		}

		this._renderWidth = width;
		this._renderHeight = height;
		this._frameWidth = width;
		this._frameHeight = height;
		this._hasOutput = false;
		// The old measurement describes the old size, and callers size their policy on it.
		this.lastDenoiseMs = 0;

	}

	/**
	 * Denoises frames of this size from the next run on, the buffers staying sized for the render. The picture
	 * already made stays up; a larger frame is a resize.
	 * @param {number} width
	 * @param {number} height
	 */
	setFrameSize( width, height ) {

		if ( width > this._renderWidth || height > this._renderHeight ) return this.setSize( width, height );
		if ( width === this._frameWidth && height === this._frameHeight ) return;

		// A run sized for the other frame cannot finish into this one.
		this._drainAborted ||= this.state.isDenoising;
		this.abort();
		this._frameWidth = width;
		this._frameHeight = height;
		this.lastDenoiseMs = 0;

	}

	dispose() {

		// Abort any ongoing operations
		this.abort();

		// Dispose resources
		this.unet?.dispose();
		this._destroyGPUInputBuffers();
		this._releaseOutputTexture();
		this._broken?.destroy();
		this._brokenRead?.destroy();
		this._broken = this._brokenRead = null;
		this._varianceParams?.destroy();
		this._varianceParams = this._variancePipeline = null;
		this._colorScalePipeline = null;
		this._lumReducePipeline = null;
		this._lumFinalizePipeline = null;
		this._lumLayout = null;
		this._unpackPipeline = null;

		// Clear references
		this.unet = null;
		this._weights.clear();
		this.state.abortController = null;

		// Remove all event listeners
		this.removeAllListeners?.();

		log.debug( 'disposed' );

	}

}
