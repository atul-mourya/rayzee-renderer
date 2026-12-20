import { EventDispatcher, Matrix4 } from 'three';
import { OIDNDenoiser } from './OIDNDenoiser.js';
import { OIDNTemporalHistory, OIDNFrameWindow } from './OIDNTemporalHistory.js';
import { AIUpscaler } from '../picture/AIUpscaler.js';
import { EngineEvents } from '../../EngineEvents.js';
import { ISSUE_CODES } from '../../EngineIssues.js';
import { createLogger } from '../../Logger.js';

// The neural passes live in `../picture/` but report through the manager that drives them, so they
// share one namespace: `rayzee.log.only( 'neural' )` shows the whole chain.
const neuralLog = createLogger( 'neural' );
import { CAMERA_PROJECTION_IDS, isPanoramaProjection } from '../../EngineDefaults.js';
import {
	DENOISER_DEFAULTS, DENOISER_STRATEGIES, FIREFLY_GUARD, NRD_DEFAULTS, NRD_QUALITY_PRESETS, NRD_PRESET_KEYS,
} from './DenoiserSettings.js';

// A refresh slower than this is a slideshow, not a live view, so the cadence swaps to a cheaper
// model and puts the chosen one back for the finished image. Resolution-aware by construction:
// at 512² every tier is under budget, at 1024² only `high` trips it.
//
// This replaced a second, time-based trigger ("downgrade once the render passes 2 s"), which
// measured identically at 1024² for balance and high because the cost rule had already tripped —
// but which also downgraded tiers that were affordable, on machines fast enough to run them.
const CADENCE_COST_BUDGET_MS = 120;

// Start-to-start gap as a multiple of what the last denoise actually cost. This is the whole
// throttle: it spends half the wall clock on denoising at most, at any resolution, on any GPU.
// A fixed millisecond floor cannot do that — the same tier measures 14 ms at 512², 48 ms at
// 1024² and 800 ms at 2048².
//
// It replaced a sample-growth rule (refresh only once the sample count had grown 1.4x), which
// was written when a denoise cost 100-330 ms. Measured after the denoise got cheap, that rule
// only ever cost refreshes: 512² 2/s -> 32/s and 1024² 2/s -> 8.6/s, both at unchanged sample
// rate, while 1536²/2048² did not move at all because this floor already bound there.
//
// 3x measured 97 % of the sample rate at 1536² against 89 % for 2x, but at a quarter of the
// refreshes — 2x is the better trade while a person is watching the image resolve.
const CADENCE_DENOISE_PERIODS = 2;

// The first refresh of a fresh accumulation is the one replacing a held frame that is now stale, so
// it waits one denoise rather than two. Measured over a 2 s reset storm (a slider being dragged):
// 8.4 -> 12.5-15.3 refreshes/sec for 75.5 -> 70-73 fps.
const CADENCE_FIRST_REFRESH_PERIODS = 1;

// While the camera moves, the denoised frames ARE the picture — the raw render is never shown — so
// the refresh rate is the frame rate a person sees, and back to back is the right cadence. Path
// tracing costs little there (1 bounce, no accumulation), and `isDenoising` serialises the runs.
const CADENCE_INTERACTION_PERIODS = 0;

// A denoise slower than this cannot follow a camera: holding the last one would turn navigation
// into a slideshow, so it goes back to the raw render instead. Measured on a 1.9M-triangle scene
// at `fast`: 512² 59 ms (35 refreshes/sec while moving, 121 fps), 1024² 135 ms (7/sec, 47 fps),
// 1536² 1.46 s. Set to keep 1024² on the clean side of the line and reject 1536².
const INTERACTION_HOLD_BUDGET_MS = 300;

// How many refresh timings the navigation decision is taken over. A single denoise is easily twice
// its own typical cost — a GC pause, a texture upload, another tab — and deciding on one of those
// left the next camera move entirely raw. The median of a few is stable and still cheap.
//
// Only refreshes taken WHILE MOVING count: that is a different regime, because the render loop
// stops tracing frames nobody will see (skipsTrace) and hands the GPU to the denoise. Measured
// inside a room at 1024², the same denoise is 596 ms with the loop tracing over it and ~95 ms
// without, so a still-camera timing would rule out navigation that in fact works.
//
// Taken as the MINIMUM, not the median, and reset for each move. The first refresh of a move is
// always slow — the GPU is still finishing the frame before it — and the estimate has to survive
// that, because a demoted move stops refreshing and so stops measuring: one unlucky reading used
// to pin navigation to the raw render for the rest of the session.
const DENOISE_COST_SAMPLES = 5;

// A refresh this far past the budget is not a warm-up reading, it is the wrong resolution for
// denoised navigation. Remembered until the size changes, so only the first move pays for finding
// out; anything short of it gets a second reading before navigation is given back to the raw render.
const INTERACTION_HOPELESS_FACTOR = 3;

// Consecutive refreshes that deliver nothing before the held frame is given up and the raw render
// comes back. Counted in runs, not milliseconds: the loop stops while a finished render sits on
// screen, so any clock would read a perfectly good frame as abandoned the moment it woke.
const HELD_FRAME_MAX_FAILURES = 3;

// Still samples after which the motion history no longer helps; it fades out linearly until then.
const HISTORY_HANDOFF_SAMPLES = 16;

const historyFade = ( samples ) => Math.max( 0, 1 - samples / HISTORY_HANDOFF_SAMPLES );

/**
 * Orchestrates all denoising, post-processing, and AI upscaling:
 *   - Real-time denoiser strategy switching (OIDN / NRD / None)
 *   - OIDN (offline denoise on render completion)
 *   - AI Upscaler
 *   - Auto-exposure coordination
 *   - Adaptive sampling coordination
 *   - Render-completion chain (denoise → upscale)
 *
 * Extracted from PathTracerApp to keep the facade slim.
 */
export class DenoisingManager extends EventDispatcher {

	/**
	 * @param {Object} params
	 * @param {import('three/webgpu').WebGPURenderer} params.renderer
	 * @param {HTMLCanvasElement}                      params.mainCanvas  - The primary rendering canvas
	 * @param {Object}                                 params.stages     - Named references to pipeline stages
	 * @param {import('../../pipeline/RenderPipeline.js').RenderPipeline} params.pipeline
	 * @param {Function}                               params.getExposure       - () => current exposure value
	 * @param {Function}                               params.getSaturation     - () => current saturation value
	 * @param {Function}                               [params.getWhiteBalance] - () => the white balance's matrix, or null
	 * @param {Function}                               [params.getDisplayGain]  - () => the shown picture's per-pixel gain (PackedToneMapper `gain`)
	 * @param {Function}                               [params.getPictureCanvas] - () => a canvas holding the view as saved, not its HDR version
	 * @param {Function}                               [params.getColorSpace]    - () => the colour space tone-mapped pixels are in
	 * @param {import('../../EngineIssues.js').IssueLog}  [params.issues]
	 */
	constructor( { renderer, mainCanvas, stages, pipeline, getExposure, getSaturation, getWhiteBalance = null, getDisplayGain = null, getPictureCanvas = null, getColorSpace = null, issues = null } ) {

		super();

		this.renderer = renderer;
		this._issues = issues;
		this._getPictureCanvas = getPictureCanvas;
		this._getColorSpace = getColorSpace;
		this.mainCanvas = mainCanvas;
		this.upscalerCanvas = this._createUpscalerCanvas( mainCanvas );
		this.pipeline = pipeline;

		// Stage references — only used internally for orchestration
		this._stages = stages; // { pathTracer, normalDepth, motionVector, nrd, autoExposure, compositor }

		this._getExposure = getExposure;
		this._getSaturation = getSaturation;
		this._getWhiteBalance = getWhiteBalance;
		this._getDisplayGain = getDisplayGain;

		this.denoiser = null;
		this.upscaler = null;
		// Which model the AI upscaler runs. 'esrgan' is the ONNX chain; 'neural' is the neural
		// super-resolution pass, which is fixed at 2x and needs a denoised source.
		this.upscalerBackend = 'esrgan';
		this._neuralUpscaler = null;
		// The neural-rendering (detail) pass is independent of the upscaler: it changes appearance,
		// not resolution, and runs last because its result cannot be read back.
		this.neuralRendering = false;
		this.neuralRenderingSettings = {};
		this._retouch = null;
		this._superResModule = null;
		this._neuralPostBusy = false;
		// The finished render's post passes: its guard, the run in flight, a queued rerun, and a cancel.
		this._postIsStillComplete = null;
		this._postRun = null;
		this._postRedo = null;
		this._postCancelled = false;

		// The tier the finished image uses. The loaded tier is not always this one: while the
		// image is still accumulating we run a cheaper model (see previewQuality).
		this._finalQuality = DENOISER_DEFAULTS.oidnQuality;
		// Two independent decisions. `finalDenoise` is the OIDN pass on the finished image;
		// `continuousDenoise` is OIDN as the live-view denoiser. `denoiser.enabled` means only
		// "OIDN is in use at all", which is what the aux G-buffer wiring needs.
		this.finalDenoise = DENOISER_DEFAULTS.enableOIDN;
		this.continuousDenoise = DENOISER_DEFAULTS.continuousDenoise;
		this.continuousDenoiseInterval = DENOISER_DEFAULTS.continuousDenoiseInterval;
		// -Infinity, not 0: 0 reads as "denoised at time zero", which blocks the first cadence
		// denoise while performance.now() is still below the interval.
		this._lastCadenceAt = - Infinity;
		this._lastCadenceSamples = 0;
		// Consecutive refreshes that delivered nothing, for the held-frame health check.
		this._failedRefreshes = 0;
		// A final render suspends the live-view refresh without forgetting that the host chose it.
		this._cadenceSuspended = false;
		// Refresh timings from the current camera move, and whether this resolution has already
		// proved far too slow to navigate denoised.
		this._movingDenoiseMs = [];
		this._movingHopeless = false;
		// Whether this camera move is being shown denoised. Decided once per move; null between.
		this._holdWhileMoving = null;
		this._onReset = null;
		this._onPostProcessRefresh = null;
		this._onDisplayRefresh = null;

		this.temporalHistory = DENOISER_DEFAULTS.oidnTemporalHistory;
		this._history = null;
		// Stale after a scene-changing reset, or one the app did not announce (material/env edits).
		this._historyDirty = true;
		this._knownResetCount = 0;
		// A frame-size switch restarts the accumulation on its own, before the next traced frame; that restart keeps the history.
		this._frameResized = false;
		// A video export's past frames, and what its next final denoise reads (stepFrameWindow).
		this._frameWindow = null;
		this._frameWindowInputs = null;
		this._seenTracedFrames = 0;
		this._viewProj = new Matrix4();
		this._historyCamera = { world: null, projInv: null, viewProj: null, orthographic: false };
		// TLAS leaf → { world, offset, prev }: placements moved since the last traced frame.
		this._movedPlacements = new Map();
		this._movedUpload = { count: 0, leaves: new Uint32Array( 0 ), toPrev: new Float32Array( 0 ) };
		this._matA = new Matrix4();
		this._matB = new Matrix4();

		// Resolution tracking — used for canvas restoration on reset
		this._lastRenderWidth = 0;
		this._lastRenderHeight = 0;

		// Track the current completion-chain listeners so they can be removed on re-trigger
		this._pendingStartUpscaler = null;
		this._pendingCloseDenoise = null;

		// Bound event forwarding handlers (stored for removal on re-setup / dispose)
		this._denoiserStartHandler = null;
		this._denoiserEndHandler = null;
		this._denoiserTileHandler = null;
		this._denoiserErrorHandler = null;
		this._denoiserNonFiniteHandler = null;
		this._denoiserLoadHandler = null;
		this._upscalerResChangedHandler = null;
		this._upscalerStartHandler = null;
		this._upscalerProgressHandler = null;
		this._upscalerEndHandler = null;

	}

	/**
	 * The one canvas the engine keeps besides the renderer's own, for the AI upscaler: it works in
	 * ordinary pixels and shows a picture larger than the render, neither of which the renderer's
	 * canvas can do. Hidden until the upscaler has something to show.
	 */
	_createUpscalerCanvas( mainCanvas ) {

		const parent = mainCanvas.parentNode;
		if ( ! parent ) return null;

		const dc = document.createElement( 'canvas' );
		dc.width = mainCanvas.width;
		dc.height = mainCanvas.height;
		dc.style.position = 'absolute';
		dc.style.inset = '0';
		dc.style.width = '100%';
		dc.style.height = '100%';
		dc.style.display = 'none';

		parent.insertBefore( dc, mainCanvas );
		return dc;

	}

	/** GPU bytes of OIDN's inputs, output, motion history and an export's frame window. */
	gpuBytes() {

		return ( this.denoiser?.gpuBytes?.() ?? 0 ) + ( this._history?.gpuBytes?.() ?? 0 ) + ( this._frameWindow?.gpuBytes() ?? 0 );

	}

	_recordNoOverlayCanvas( pass ) {

		this._issues?.record(
			ISSUE_CODES.DENOISER_UNAVAILABLE,
			`the ${pass} pass needs the render canvas to be in a document, and it is not — skipped`,
			{ pass }
		);

	}

	/**
	 * Updates the render resolution and propagates to denoiser/upscaler.
	 * @param {number} width
	 * @param {number} height
	 */
	setRenderSize( width, height ) {

		this._lastRenderWidth = width;
		this._lastRenderHeight = height;
		// Sticky across resets: the device does not get faster between camera moves, and
		// re-deciding per accumulation cost one slow denoise every time the camera stopped.
		// Cleared only when the tier or the resolution changes — a denoise costs 14 ms at 512²
		// and 800 ms at 2048², so the affordability verdict does not survive a resize.
		this._cadenceDowngraded = false;
		this._holdWhileMoving = null;
		this._movingDenoiseMs.length = 0;
		this._movingHopeless = false;
		this._historyDirty = true;
		// A run in flight was sized for the old resolution and setSize rebuilds the network under
		// it. Resets no longer cancel a run while its frame is on screen, so this has to.
		this.denoiser?.abort();
		// The picture on screen is the old size, and the Compositor would stretch it over the new
		// frame until a denoise lands. Back to the raw render until then.
		this._unpublishOutput();
		this.denoiser?.setSize( width, height );

		// The 2D canvas exists for the upscaler alone, and sizing it here keeps that ownership in
		// one place. Assigning width or height clears it, so only do it when it actually changed.
		if ( this.upscalerCanvas && ( this.upscalerCanvas.width !== width || this.upscalerCanvas.height !== height ) ) {

			this.upscalerCanvas.width = width;
			this.upscalerCanvas.height = height;

		}

		this.upscaler?.setBaseSize( width, height );
		this._syncGBufferStages();

	}

	/**
	 * The size frames are traced at: smaller than the render while the camera moves, the render size once it stops.
	 * Unlike a resize, the picture on screen stays up (stretched) and nothing sized for the render is rebuilt.
	 * @param {number} width
	 * @param {number} height
	 */
	setFrameSize( width, height ) {

		// The history carries into a smaller frame. Into a larger one each history pixel would cover several, and OIDN
		// keeps the repeated blocks as grain.
		const history = this._history;
		if ( history && ( width > history.width || height > history.height ) ) this._historyDirty = true;
		this._frameResized = true;
		this.denoiser?.setFrameSize( width, height );

	}


	/**
	 * Puts the upscaler's canvas back to the render size — it leaves it two or four times larger.
	 * @returns {boolean} true if the canvas was resized
	 */
	restoreBaseResolution() {

		if ( ! this.upscalerCanvas || ! this._lastRenderWidth || ! this._lastRenderHeight ) return false;

		const wasResized = this.upscalerCanvas.width !== this._lastRenderWidth
			|| this.upscalerCanvas.height !== this._lastRenderHeight;

		if ( ! wasResized ) return false;

		this.upscalerCanvas.width = this._lastRenderWidth;
		this.upscalerCanvas.height = this._lastRenderHeight;

		return true;

	}

	/**
	 * Initialises the OIDN denoiser for the WebGPU backend.
	 */
	setupDenoiser() {

		const pt = this._stages.pathTracer;

		// No canvas: the denoiser hands its result to the pipeline as a picture, and the
		// Compositor decides what the single canvas shows. The exposure, grade and tone curve
		// come from the renderer's own output pass, so it is not told about them either.
		this.denoiser = new OIDNDenoiser( this.renderer, {
			enableOIDN: DENOISER_DEFAULTS.enableOIDN,
			oidnQuality: DENOISER_DEFAULTS.oidnQuality,

			backendParams: () => ( {
				device: this.renderer.backend.device,
				adapterInfo: null
			} ),

			getGPUTextures: ( { continuous = false } = {} ) => {

				if ( ! pt?.storageTextures?.readTarget ) return null;
				const history = continuous ? this._historyTextures() : this._frameWindowInputs;
				if ( history ) return history;
				const readTextures = pt.storageTextures.getReadTextures();
				const { backend } = this.renderer;
				// Under an integrator of its own, light paths bring much of the light in a few bright samples: a pixel's own
				// samples read its noise far too low, and leaning back to the input brought its grain back as specks.
				const variance = pt.activeIntegrator ? null : pt.getPixelVariance?.();
				return {
					color: backend.get( readTextures.color ).texture,
					normal: backend.get( readTextures.normalDepth ).texture,
					albedo: backend.get( readTextures.albedo ).texture,
					variance: variance && { ...variance, buffer: backend.get( variance.m2 ).buffer },
				};

			},
		} );

		this._syncOIDNInUse();

		// Forward lifecycle events (store refs for removal on re-setup / dispose)
		this._denoiserStartHandler = e =>
			this.dispatchEvent( { type: EngineEvents.DENOISING_START, continuous: !! e.continuous } );
		this._denoiserEndHandler = e => {

			// A refresh that lands after the live view stopped wanting one would cover what replaced it.
			const current = ! e.continuous || ( this.continuousDenoise && ! this._cadenceSuspended );
			const shown = !! ( this.denoiser?.hasOutput && current );
			if ( shown ) this._publishOutput();
			this.dispatchEvent( {
				type: EngineEvents.DENOISING_END,
				continuous: !! e.continuous,
				delivered: shown && !! e.delivered,
				ms: e.ms ?? 0,
			} );

		};

		// The loop has stopped by the time a final denoise runs, so each tile has to redraw the
		// canvas itself. Not through the display-refresh callback: that restarts the loop, which a
		// video export drives by hand.
		this._denoiserTileHandler = e => {

			if ( e.continuous ) return;
			this._publishOutput();
			const ctx = this.pipeline?.context;
			if ( this._stages.compositor && ctx ) this._stages.compositor.render( ctx );

		};

		// Only the weight load names a URL; the init wrapper re-reports that same failure.
		this._denoiserErrorHandler = e => e.url && this._issues?.record(
			ISSUE_CODES.ASSET_UNREACHABLE,
			`denoiser weights "${e.url}" could not be loaded — the render is not denoised`,
			{ url: e.url, asset: 'oidn-weights', cause: String( e.error?.message ?? e.error ) }
		);

		this._denoiserNonFiniteHandler = ( { color, albedo, normal } ) => this._issues?.warn(
			ISSUE_CODES.DENOISER_NON_FINITE_INPUT,
			`NaN or infinite pixels reached the denoiser (colour ${color}, albedo ${albedo}, normal ${normal}) and were treated as zero`,
			{ color, albedo, normal }
		);

		this.denoiser.addEventListener( 'start', this._denoiserStartHandler );
		this.denoiser.addEventListener( 'end', this._denoiserEndHandler );
		this.denoiser.addEventListener( 'tileProgress', this._denoiserTileHandler );
		this.denoiser.addEventListener( 'error', this._denoiserErrorHandler );
		this.denoiser.addEventListener( 'nonFinite', this._denoiserNonFiniteHandler );

		// 'error' too: a failed load never sends 'loaded'. The first load starts inside the constructor, before these listen.
		this._denoiserLoadHandler = e =>
			this.dispatchEvent( { type: EngineEvents.DENOISER_LOADING, loading: e.type === 'loading' } );
		for ( const type of [ 'loading', 'loaded', 'error' ] ) this.denoiser.addEventListener( type, this._denoiserLoadHandler );
		if ( this.denoiser.state?.isLoading ) this.dispatchEvent( { type: EngineEvents.DENOISER_LOADING, loading: true } );

	}

	/**
	 * Initialises the AI upscaler for post-render super-resolution.
	 */
	setupUpscaler() {

		if ( ! this.upscalerCanvas ) return;

		const pt = this._stages.pathTracer;

		this.upscaler = new AIUpscaler( this.upscalerCanvas, this.renderer, {
			scaleFactor: DENOISER_DEFAULTS.upscalerScale || 2,
			quality: DENOISER_DEFAULTS.upscalerQuality || 'fast',

			// One source: the render canvas shows whatever the Compositor picked — the denoised
			// picture when OIDN is on, the raw render otherwise — so the upscaler always enlarges
			// what the viewer is actually looking at. It used to read its own canvas when the
			// denoiser was on, which only worked while the denoiser painted there.
			getSourceCanvas: () => this._getPictureCanvas?.() ?? this.renderer.domElement,

			refreshInput: () => {

				const ctx = this.pipeline?.context;
				if ( this._stages.compositor && ctx ) this._stages.compositor.render( ctx );

			},

			getGPUTextures: () => {

				if ( ! pt?.storageTextures?.readTarget ) return null;
				const readTextures = pt.storageTextures.getReadTextures();
				return { color: this.renderer.backend.get( readTextures.color ).texture };

			},

			getExposure: () => this._getEffectiveExposure(),
			getToneMapping: () => this._getToneMapping(),
			getColorSpace: () => this._colorSpace(),
			getSaturation: () => this._getSaturation(),
			getWhiteBalance: () => this._getWhiteBalance?.() ?? null,
			getDisplayGain: () => this._getDisplayGain?.() ?? null,
			getTransparentBackground: () => !! this._settings?.get( 'transparentBackground' ),
		} );

		this.upscaler.enabled = DENOISER_DEFAULTS.enableUpscaler || false;

		// Forward lifecycle events (store refs for removal on re-setup / dispose)
		this._upscalerResChangedHandler = ( e ) =>
			this.dispatchEvent( { type: EngineEvents.RESOLUTION_CHANGED, width: e.width, height: e.height } );
		this._upscalerStartHandler = () =>
			this.dispatchEvent( { type: EngineEvents.UPSCALING_START } );
		this._upscalerProgressHandler = ( e ) =>
			this.dispatchEvent( { type: EngineEvents.UPSCALING_PROGRESS, progress: e.progress, secondsLeft: e.secondsLeft } );
		this._upscalerEndHandler = () =>
			this.dispatchEvent( { type: EngineEvents.UPSCALING_END } );
		this.upscaler.addEventListener( 'resolution_changed', this._upscalerResChangedHandler );
		this.upscaler.addEventListener( 'start', this._upscalerStartHandler );
		this.upscaler.addEventListener( 'progress', this._upscalerProgressHandler );
		this.upscaler.addEventListener( 'end', this._upscalerEndHandler );

	}

	// ── Denoiser Strategy ─────────────────────────────────────────

	/**
	 * Active real-time denoiser, derived from stage state so it can't drift from setDenoiserStrategy.
	 * @returns {'none'|'nrd'|'oidn'}
	 */
	get denoiserStrategy() {

		// OIDN refreshing the accumulating image is a live-view denoiser like the others, so it
		// belongs in the same one-of-N choice. Two of these running at once would mean paying for
		// a per-frame denoise whose result the OIDN overlay then covers.
		if ( this.continuousDenoise ) return 'oidn';
		if ( this._stages.nrd?.enabled ) return 'nrd';
		return 'none';

	}

	/**
	 * Switches the real-time denoiser strategy.
	 * @param {string} strategy - one of DENOISER_STRATEGIES; any other name is recorded and runs 'none'
	 * @param {string} [preset] - NRD quality preset (NRD_QUALITY_PRESETS)
	 */
	setDenoiserStrategy( strategy, preset ) {

		const s = this._stages;

		if ( ! DENOISER_STRATEGIES.includes( strategy ) ) {

			this._issues?.record(
				ISSUE_CODES.DENOISER_UNAVAILABLE,
				`'${strategy}' is not a live denoiser (${DENOISER_STRATEGIES.join( ', ' )}) — none is used`,
				{ strategy }
			);
			strategy = 'none';

		}

		// NRD reprojects through motion vectors, which mean nothing once every pixel is its own direction.
		if ( strategy === 'nrd' && this._isPanorama() ) {

			this._issues?.record( ISSUE_CODES.DENOISER_UNAVAILABLE, 'NRD cannot run in a panorama — oidn is used', { strategy } );
			strategy = 'oidn';

		}

		this._clearDenoiserTextures();

		if ( s.nrd ) s.nrd.enabled = strategy === 'nrd';

		if ( s.nrd?.enabled ) {

			// Stale history from the last time it ran describes another view.
			s.nrd.resetHistory?.();
			this._applyNRDPreset( preset || 'medium' );

		}

		// Which denoiser owns the live view. Deliberately says nothing about the finished image:
		// wanting OIDN on the viewport is not the same as opting into a final pass. Also re-syncs
		// the G-buffer stages, so NRD must already be set.
		this.setContinuousDenoise( strategy === 'oidn' );

	}

	/**
	 * @param {boolean} enabled
	 * @param {number}  manualExposure - the compensation while on, the exposure again once off
	 */
	setAutoExposureEnabled( enabled, manualExposure ) {

		this._stages.autoExposure?.setEnabled( enabled, manualExposure );

	}

	/** True while a strategy that reprojects through motion vectors is active. */
	get requiresMotionVectors() {

		return !! this._stages.nrd?.enabled;

	}

	/**
	 * Gate the G-buffer stages (NormalDepth, MotionVector) on demand: they only
	 * need to run when a real-time denoiser consumes their output. Idling them
	 * otherwise skips MotionVector's per-frame compute + copies during preview
	 * navigation and frees their textures. Call after any consumer toggle.
	 *
	 * MotionVector requires NormalDepth (reads pathtracer:normalDepth) and its
	 * consumer (NRD) also reads NormalDepth, so NormalDepth is always enabled
	 * whenever MotionVector is. Adaptive sampling and OIDN's own pass do NOT read
	 * these signals; only OIDN's motion history keeps NormalDepth alive.
	 */
	_syncGBufferStages() {

		const s = this._stages;
		const nd = s.normalDepth;
		const mv = s.motionVector;

		const motionNeeded = this.requiresMotionVectors;
		// pathtracer:normalDepth consumed by NRD and the OIDN history
		const normalNeeded = motionNeeded || this.historyWanted || !! this._frameWindow;
		if ( ! this.historyWanted ) this._releaseHistory();

		if ( nd ) {

			// On disabled→enabled, re-arm dirty/history so the first frame recomputes
			// (not the stale static fast-path) and seeds prev = current.
			if ( normalNeeded && ! nd.enabled ) nd.reset();
			nd.enabled = normalNeeded;
			nd.setInstanceLeafOutput?.( this.historyWanted || !! this._frameWindow );

		}

		if ( mv ) {

			// On re-enable, force a camera-history reseed (matricesInitialized survives
			// normal resets) so the first frame reports zero motion, not a spike.
			if ( motionNeeded && ! mv.enabled ) mv.matricesInitialized = false;

			mv.enabled = motionNeeded;

		}

		s.pathTracer?.setEmissionOutput?.( !! s.nrd?.enabled );

		// PathTracer's aux MRT (normalDepth + albedo) is consumed by NRD (albedo, hit distance) and by
		// OIDN (reads the MRT read-targets directly). When neither is active the wavefront skips those writes.
		s.pathTracer?.setAuxGBufferEnabled?.( normalNeeded || !! this.denoiser?.enabled );

		// Clean-aux normal: temporally accumulate the aux normal only for OIDN clean-aux models
		// (balanced/high). 'fast' and the real-time denoisers keep the point-sampled bump normal.
		// Keyed on the chosen tier, not the loaded one — the loaded tier dips to a cheaper model
		// during refreshes, and following that would restart the aux accumulation mid-render.
		s.pathTracer?.setCleanAuxNormal?.(
			!! this.denoiser?.enabled && !! this.denoiser?.expectsCleanAux( this._finalQuality )
		);

		// Reclaim VRAM: free the render-size StorageTextures of any denoiser/G-buffer stage that ended up
		// disabled (lazily re-created on the next dispatch after re-enable). Every strategy/denoiser
		// toggle funnels through here after the enabled flags above are settled, so this is the one
		// choke point. dispose() is idempotent, so re-running it for an already-released stage is a no-op.
		for ( const stage of [ s.nrd, nd, mv ] ) {

			if ( stage && ! stage.enabled ) stage.releaseGPUMemory?.();

		}

	}

	// ── Render Completion Chain ───────────────────────────────────

	/**
	 * Called when the path tracer render is complete.
	 * Triggers the denoise → upscale chain.
	 *
	 * @param {Object} params
	 * @param {HTMLCanvasElement} params.canvas           - Main renderer canvas
	 * @param {Function}         params.isStillComplete   - () => boolean, guard for async race
	 * @param {import('../../pipeline/PipelineContext.js').PipelineContext} params.context
	 */
	_cleanupCompletionListener() {

		if ( this.denoiser ) {

			if ( this._pendingStartUpscaler ) this.denoiser.removeEventListener( 'end', this._pendingStartUpscaler );
			if ( this._pendingCloseDenoise ) this.denoiser.removeEventListener( 'end', this._pendingCloseDenoise );

		}

		this._pendingStartUpscaler = null;
		this._pendingCloseDenoise = null;

	}

	/**
	 * Whether the view is moving and the denoiser is quick enough to be that view — in which case the
	 * raw render is never shown and every reset keeps the last denoised frame up.
	 *
	 * Decided once per move rather than per frame, which would flip the viewport between clean and
	 * noisy mid-drag. Nothing is known at the first move of a size, so it tries once and then knows.
	 * Demotion is the exception: a move that turns out to be a slideshow gives the view back rather
	 * than finishing at 1.5 refreshes a second.
	 */
	get holdsWhileMoving() {

		if ( ! this._stages.pathTracer?.viewIsChanging ) return false;
		if ( ! this.continuousDenoise || this._cadenceSuspended || ! this.denoiser?.enabled ) return false;
		if ( this._movingHopeless ) return false;

		const best = this.movingCostMs;
		const seen = this._movingDenoiseMs.length;

		if ( best > INTERACTION_HOLD_BUDGET_MS * INTERACTION_HOPELESS_FACTOR ) {

			this._movingHopeless = true;
			this._syncGBufferStages();

		}

		// One reading is a warm-up; two that are both over budget are the answer.
		const affordable = ! this._movingHopeless && ( seen < 2 || best <= INTERACTION_HOLD_BUDGET_MS );
		this._holdWhileMoving = this._holdWhileMoving === null ? affordable : this._holdWhileMoving && affordable;

		return this._holdWhileMoving;

	}

	/**
	 * Whether the render loop should leave this frame untraced. True only while the denoised frame
	 * is the live view and a denoise is running — the one case where a traced frame reaches nobody:
	 * accumulation is off while the camera moves, the canvas is hidden, and the next denoise reads
	 * whatever the newest frame is. Measured inside a room at 512²: 19 -> 32 refreshes/sec.
	 */
	skipsTrace() {

		return this.holdsWhileMoving && !! this.denoiser?.state.isDenoising;

	}

	// The best a refresh has managed during this camera move. Zero until one has been timed, which
	// reads as free and buys a first attempt rather than a verdict from the wrong regime.
	get movingCostMs() {

		return this._movingDenoiseMs.length ? Math.min( ...this._movingDenoiseMs ) : 0;

	}

	/**
	 * Hands the denoised picture to the pipeline. The Compositor prefers it over the raw render
	 * from the next frame on, and keeps drawing it until it is taken away again — which is what
	 * makes "hold the last clean frame" free rather than a rule.
	 */
	_publishOutput() {

		const ctx = this.pipeline?.context;
		const tex = this.denoiser?.outputTexture;
		if ( ctx && tex ) ctx.setTexture( 'oidn:output', tex );

	}

	// Gives the viewport back to the raw render.
	_unpublishOutput() {

		this.pipeline?.context?.removeTexture( 'oidn:output' );
		this.denoiser?.invalidateOutput();

	}

	// A picture the denoiser has stopped replacing describes a view that is long gone, so the raw
	// render takes the viewport back until a refresh delivers again.
	_checkHeldFrameHealthy() {

		if ( ! this.denoiser?.hasOutput || this._failedRefreshes < HELD_FRAME_MAX_FAILURES ) return;

		this._unpublishOutput();

	}

	/**
	 * Denoises the accumulating mean on a cadence, so a preview shows a clean image while it
	 * refines instead of only once it finishes. Driven from the render loop; call every frame.
	 *
	 * @param {number} sampleCount - accumulated samples (PathTracer.frameCount)
	 * @returns {boolean} whether a denoise was started this call
	 */
	tickContinuousDenoise( sampleCount ) {

		const dn = this.denoiser;
		if ( ! this.continuousDenoise || this._cadenceSuspended || ! dn ) return false;
		// Nothing is traced while the kernels compile, and a denoise then only competes with their compile for the GPU.
		if ( this._stages.pathTracer?.kernelsReady === false ) return false;

		this._checkHeldFrameHealthy();

		// Moving with a denoise too slow to follow: the raw render owns the view, and a refresh
		// would only paint a stale clean frame over a moving one.
		const interacting = !! this._stages.pathTracer?.viewIsChanging;
		if ( ! interacting ) {

			this._holdWhileMoving = null;
			this._movingDenoiseMs.length = 0;

		} else if ( ! this.holdsWhileMoving ) return false;

		if ( dn.state.isDenoising || dn.state.isLoading ) return false;

		// frameCount is frozen while the camera moves — those frames are 1-SPP feedback and do not
		// count toward completion — so this gate would refuse every tick. The clock governs there.
		if ( ! interacting && sampleCount <= this._lastCadenceSamples ) return false;

		const now = performance.now();
		// `continuousDenoiseInterval` is only the floor's lower bound: on a cheap denoise it is
		// what binds, and past ~1024² the denoise's own cost is.
		const periods = interacting ? CADENCE_INTERACTION_PERIODS
			: this._lastCadenceSamples === 0 ? CADENCE_FIRST_REFRESH_PERIODS : CADENCE_DENOISE_PERIODS;
		const minGap = Math.max( this.continuousDenoiseInterval, dn.lastDenoiseMs * periods );
		if ( now - this._lastCadenceAt < minGap ) return false;

		this._lastCadenceAt = now;
		this._lastCadenceSamples = sampleCount;

		// A tier too slow to be a live view refreshes with a cheaper model and is put back for the
		// finished image. One-way: letting it flip back would reload weights on every tick.
		if ( dn.lastDenoiseMs > CADENCE_COST_BUDGET_MS ) this._cadenceDowngraded = true;

		// updateQuality flags the load synchronously, and start() below defers itself until the
		// weights land.
		const want = this._cadenceDowngraded ? this.previewQuality() : this._finalQuality;
		if ( dn.quality !== want ) dn.updateQuality( want );

		dn.start( { continuous: true } ).then( ok => {

			this._failedRefreshes = ok ? 0 : this._failedRefreshes + 1;
			if ( ! ok || ! interacting ) return;

			this._movingDenoiseMs.push( dn.lastDenoiseMs );
			if ( this._movingDenoiseMs.length > DENOISE_COST_SAMPLES ) this._movingDenoiseMs.shift();

		} );

		return true;

	}

	/**
	 * The tier used for refreshes while the image is still accumulating: the cheapest model that
	 * reads the same kind of aux buffer as the final one.
	 *
	 * Matching the aux kind is not optional. `setCleanAuxNormal()` throws away the accumulated
	 * albedo/normal, so if the refreshes and the final denoise disagreed about it, the final
	 * denoise would run against an aux buffer one sample deep.
	 */
	previewQuality() {

		return this.denoiser?.expectsCleanAux( this._finalQuality ) ? 'fast-clean' : 'fast';

	}

	/**
	 * Stops the live-view refresh for the duration of a final render, without changing what the
	 * host picked in the denoiser list. A final render shows the accumulation and denoises once at
	 * the end, so refreshing through it spends samples on frames nobody keeps — and a refresh
	 * landing while the renderer resizes itself on the way in raced its output pass, which the
	 * device reported as a write to a destroyed buffer.
	 *
	 * @param {boolean} suspended
	 */
	setCadenceSuspended( suspended ) {

		this._cadenceSuspended = !! suspended;
		this._historyDirty = true;

		if ( this._cadenceSuspended ) {

			// The accumulation is what a final render shows; a held preview frame would otherwise sit
			// over it until the render finished.
			this.denoiser?.abort();
			this._unpublishOutput();

		}

		this._syncGBufferStages();

	}

	setContinuousDenoise( enabled ) {

		// Once nothing else uses OIDN it turns off, and a disabled denoiser can no longer be aborted.
		if ( ! enabled && ! this.finalDenoise ) this.denoiser?.abort();
		this.continuousDenoise = !! enabled;
		this._syncOIDNInUse();
		this._lastCadenceAt = - Infinity;
		this._resetCadence();
		this._syncGBufferStages();

	}

	// Puts the finished image back on the tier the user asked for, after the refreshes ran a
	// cheaper one. A no-op when they match, which is the common case in preview.
	_useFinalQuality() {

		const dn = this.denoiser;
		if ( dn && dn.quality !== this._finalQuality ) dn.updateQuality( this._finalQuality );

	}

	// Only the sample gate resets, so a fresh accumulation denoises promptly. The clock is
	// deliberately kept: reset() runs every frame of a camera drag, and rearming it there
	// would spend a denoise per frame on views that are already stale.
	_resetCadence() {

		this._lastCadenceSamples = 0;

	}

	// ── Motion history (OIDN live view) ──────────────────────────

	/** Feeds OIDN the reprojected history of restarted frames while the view moves. */
	setTemporalHistory( enabled ) {

		this.temporalHistory = !! enabled;
		this._syncGBufferStages();

	}

	// Not at a size proven too slow to denoise while moving (the raw render owns the view there), nor
	// through a final render or a panorama, which never reproject it.
	get historyWanted() {

		return this.temporalHistory && this.continuousDenoise && !! this.denoiser?.enabled && ! this._movingHopeless
			&& ! this._cadenceSuspended && ! this._isPanorama();

	}

	get historyActive() {

		return this.historyWanted && !! this._stages.normalDepth?.enabled && ! ( this._stages.pathTracer?.visMode?.value > 0 );

	}

	_isPanorama() {

		return isPanoramaProjection( this._stages.pathTracer?.uniforms?.get( 'cameraProjection' )?.value );

	}

	/**
	 * Called by the app before each of its resets, while the accumulation still exists.
	 * @param {Object} [options]
	 * @param {boolean} [options.keepHistory] - only the view or object placements changed
	 */
	beforeReset( { keepHistory = false } = {} ) {

		const pt = this._stages.pathTracer;
		if ( ! pt || ! this.historyActive ) return;

		const unannounced = pt.resetCount !== this._knownResetCount && ! this._frameResized;
		if ( ! keepHistory || ( unannounced && pt.frameCount < 2 ) ) {

			this._historyDirty = true;
			return;

		}

		// A move that starts from a still image starts from that image, not from one sample.
		if ( pt.frameCount < 2 ) return;
		const src = this._historyInputs();
		if ( ! src ) return;
		this._ensureHistory().merge( src, pt.frameCount, this._historyCameraNow(), {
			commit: true,
			keepHistory: ! this._historyDirty && ! unannounced,
			historyScale: historyFade( pt.frameCount ),
		} );
		this._historyDirty = false;

	}

	/** Called by the app right after its own resets, so they are not taken for unannounced ones. */
	afterReset() {

		this._knownResetCount = this._stages.pathTracer?.resetCount ?? 0;

	}

	/** Called after every render-loop tick that ran the pipeline. */
	afterTrace() {

		const pt = this._stages.pathTracer;
		if ( ! pt || pt.tracedFrames === this._seenTracedFrames ) return;
		this._seenTracedFrames = pt.tracedFrames;

		if ( pt.resetCount !== this._knownResetCount ) {

			if ( ! this._frameResized ) this._historyDirty = true;
			this._knownResetCount = pt.resetCount;

		}

		this._frameResized = false;

		// Accumulating: the history holds still and is merged in when a refresh starts.
		if ( ! this.historyActive || pt.frame.value !== 0 ) {

			this._movedPlacements.clear();
			return;

		}

		const src = this._historyInputs();
		if ( ! src ) {

			this._movedPlacements.clear();
			this._historyDirty = true;
			return;

		}

		const history = this._ensureHistory();
		if ( this._historyDirty ) history.invalidate();
		history.accumulate( src, this._historyCameraNow(), this._takeMovedPlacements() );
		this._historyDirty = false;

	}

	/**
	 * Records a placement's transform before it changes, so the history can follow the object.
	 * @param {number} leaf - its TLAS leaf node
	 * @param {Float32Array} world - the placement matrix pool
	 * @param {number} offset - where this placement's matrix starts in it
	 */
	notePlacementMoving( leaf, matrixOf ) {

		this._frameWindow?.track( leaf, matrixOf );
		if ( leaf < 0 || ! this.historyActive || this._movedPlacements.has( leaf ) ) return;
		this._movedPlacements.set( leaf, { matrixOf, prev: matrixOf().slice() } );

	}

	// Leaves in ascending order, each with its current→previous world matrix.
	_takeMovedPlacements() {

		const moved = this._movedPlacements;
		const upload = this._movedUpload;
		upload.count = moved.size;
		if ( ! moved.size ) return upload;

		if ( upload.leaves.length < moved.size ) {

			upload.leaves = new Uint32Array( moved.size * 2 );
			upload.toPrev = new Float32Array( moved.size * 32 );

		}

		const leaves = [ ...moved.keys() ].sort( ( a, b ) => a - b );
		for ( let i = 0; i < leaves.length; i ++ ) {

			const { matrixOf, prev } = moved.get( leaves[ i ] );
			this._matB.fromArray( matrixOf() ).invert();
			this._matA.fromArray( prev ).multiply( this._matB ).toArray( upload.toPrev, i * 16 );
			upload.leaves[ i ] = leaves[ i ];

		}

		moved.clear();
		return upload;

	}

	// What a live refresh denoises, or null for the plain accumulation.
	_historyTextures() {

		const pt = this._stages.pathTracer;
		const history = this._history;
		if ( ! history?.valid || this._historyDirty || ! this.historyActive || pt.isComplete ) return null;
		if ( pt.resetCount !== this._knownResetCount ) return null;
		if ( pt.frameCount >= HISTORY_HANDOFF_SAMPLES ) return null;
		const guard = this._fireflyGuard();
		if ( pt.frameCount <= 1 && history.width === pt.width && history.height === pt.height ) return { ...history.textures, guard };

		const src = this._historyInputs();
		const merged = src && history.merge( src, Math.max( pt.frameCount, 1 ), this._historyCameraNow(), { historyScale: historyFade( pt.frameCount ) } );
		return merged ? { ...merged, guard } : null;

	}

	_historyInputs() {

		const pt = this._stages.pathTracer;
		const ctx = this.pipeline?.context;
		const backend = this.renderer?.backend;
		if ( ! pt?.storageTextures?.readTarget || ! ctx || ! backend ) return null;

		const read = pt.storageTextures.getReadTextures();
		const gpu = ( texture ) => ( texture ? backend.get( texture )?.texture : null );
		const src = {
			color: gpu( read.color ),
			albedo: gpu( read.albedo ),
			normal: gpu( read.normalDepth ),
			geo: gpu( ctx.getTexture( 'pathtracer:normalDepth' ) ),
			shading: gpu( ctx.getTexture( 'pathtracer:shadingNormal' ) ),
			leaf: gpu( ctx.getTexture( 'pathtracer:instanceLeaf' ) ),
			width: pt.width,
			height: pt.height,
		};
		return src.color && src.albedo && src.normal && src.geo && src.shading && src.leaf ? src : null;

	}

	// ── Frame window (video export) ──────────────────────────

	/** Whether placement moves are being followed for a video export's past frames. */
	get frameWindowActive() {

		return !! this._frameWindow;

	}

	/**
	 * Starts averaging each exported frame with the frames before it, so OIDN does not invent different structure in each.
	 * @returns {boolean} whether the export's denoises will read the average
	 */
	beginFrameWindow() {

		if ( ! this.denoiser?.enabled ) return false;
		this._frameWindow = new OIDNFrameWindow( this.renderer.backend.device );
		this._frameWindowInputs = null;
		this._syncGBufferStages();
		return true;

	}

	/** Averages the frame just accumulated with the past ones; the next final denoise reads the average. */
	stepFrameWindow() {

		const window = this._frameWindow;
		const pt = this._stages.pathTracer;
		const src = window && this._historyInputs();
		const color = src && window.step( src, this._historyCameraNow() );
		const variance = color && ! pt.activeIntegrator ? pt.getPixelVariance?.() : null;
		this._frameWindowInputs = color ? {
			color, albedo: src.albedo, normal: src.normal, guard: this._fireflyGuard(),
			variance: variance && { ...variance, buffer: this.renderer.backend.get( variance.m2 ).buffer },
		} : null;

	}

	endFrameWindow() {

		this._frameWindow?.dispose();
		this._frameWindow = null;
		this._frameWindowInputs = null;
		this._syncGBufferStages();

	}

	/** The light changed: past frames lit otherwise are no longer this frame's. */
	noteLightingChanged() {

		this._frameWindow?.cut();

	}

	// OIDN's [ level, ratio ] for a pixel standing far above its neighbours, in the frame's own units.
	_fireflyGuard() {

		return [ FIREFLY_GUARD.level / Math.max( this._getEffectiveExposure() || 1, 1e-6 ), FIREFLY_GUARD.ratio ];

	}

	// The camera of the frame last traced: the path tracer's uniforms, not the live camera.
	_historyCameraNow() {

		const pt = this._stages.pathTracer;
		this._viewProj.multiplyMatrices( pt.cameraProjectionMatrix.value, pt.cameraViewMatrix.value );
		const camera = this._historyCamera;
		camera.world = pt.cameraWorldMatrix.value.elements;
		camera.projInv = pt.cameraProjectionMatrixInverse.value.elements;
		camera.viewProj = this._viewProj.elements;
		camera.orthographic = pt.uniforms?.get( 'cameraProjection' )?.value === CAMERA_PROJECTION_IDS.orthographic;
		return camera;

	}

	_ensureHistory() {

		this._history ??= new OIDNTemporalHistory( this.renderer.backend.device );
		this._history.reserve( this._lastRenderWidth, this._lastRenderHeight );
		this._history.settings.cleanAux = !! this.denoiser?.expectsCleanAux( this._finalQuality );
		return this._history;

	}

	_releaseHistory() {

		this._history?.dispose();
		this._history = null;
		this._historyDirty = true;
		this._movedPlacements.clear();

	}

	/**
	 * Selects the AI upscaler's model. 'neural' is fixed at 2x and reads the denoised picture, so it
	 * is a no-op without a denoiser — feeding it raw Monte-Carlo noise measurably loses to bilinear.
	 *
	 * @param {'esrgan'|'neural'} backend
	 */
	setUpscalerBackend( backend ) {

		const next = backend === 'neural' ? 'neural' : 'esrgan';
		if ( next === this.upscalerBackend ) return;

		this.upscalerBackend = next;
		// Whatever is on screen came from the model being switched away from.
		this._restoreRenderDisplay();
		if ( next !== 'neural' ) this._releaseNeuralUpscaler();

	}

	/**
	 * Puts the render canvas back in front and tells the host the output is the render size again.
	 *
	 * Guarded on the overlay actually being visible: `abort()` runs on every reset, which is every
	 * frame of a camera drag, and an unguarded event there would be a per-frame storm.
	 *
	 * @returns {boolean} whether anything was actually restored
	 */
	_restoreRenderDisplay() {

		const wasShowing = this.upscalerCanvas && this.upscalerCanvas.style.display !== 'none';

		if ( this.upscalerCanvas ) this.upscalerCanvas.style.display = 'none';
		if ( this.mainCanvas ) this.mainCanvas.style.opacity = '1';

		// The nominal size, not the path tracer's: that one is smaller while the camera moves.
		if ( wasShowing && this._lastRenderWidth && this._lastRenderHeight ) {

			this.dispatchEvent( { type: EngineEvents.RESOLUTION_CHANGED, width: this._lastRenderWidth, height: this._lastRenderHeight } );

		}

		return !! wasShowing;

	}

	_releaseNeuralUpscaler() {

		this._neuralUpscaler?.dispose();
		this._neuralUpscaler = null;

		// The frame packer lives on the module, not on the upscaler, and holds two buffers the size
		// of the render. Nothing else reaches it, so this is its only release point. Guarded on the
		// module having been loaded, so a teardown never pulls in 1 MB of runtime to call a no-op.
		this._superResModule?.releaseDenoisedReader();

	}

	/** Turns the neural-rendering (detail) pass on or off, and sets its appearance controls. */
	setNeuralRendering( enabled, settings = null ) {

		const changed = this.neuralRendering !== !! enabled;
		this.neuralRendering = !! enabled;
		if ( settings ) this.neuralRenderingSettings = { ...this.neuralRenderingSettings, ...settings };
		if ( ! this.neuralRendering ) {

			this._releaseNeuralRetouch();
			this._restoreRenderDisplay();

		}

		if ( changed ) this._redoPostPasses();

	}

	_releaseNeuralRetouch() {

		this._retouch?.dispose();
		this._retouch = null;

	}

	/**
	 * The post-chain over the picture the closing denoise just produced: the detail pass at render size,
	 * then the chosen upscaler (neural super resolution or the ONNX one), either or both.
	 *
	 * Deliberately fire-and-forget: the render is already finished and a failure must not break it.
	 */
	async _runNeuralPost( isStillComplete ) {

		const wantSR = this.upscaler?.enabled && this.upscalerBackend === 'neural';
		const wantNR = this.neuralRendering;
		const wantESRGAN = this.upscaler?.enabled && ! wantSR;
		if ( ! wantSR && ! wantNR ) return;

		// A second completion can land while the first pass is still in flight — the models are
		// created lazily and reused through fields, so two runs would race over the same handles.
		if ( this._neuralPostBusy ) return;

		if ( ! this.upscalerCanvas ) {

			this._recordNoOverlayCanvas( 'neural' );
			return;

		}

		if ( ! this.pipeline?.context?.getTexture( 'oidn:output' ) ) {

			neuralLog.warn( 'neural pass skipped: no denoised picture — it needs OIDN' );
			return;

		}

		this._neuralPostBusy = true;
		this.dispatchEvent( { type: EngineEvents.UPSCALING_START } );

		try {

			const sr = await import( '../picture/NeuralSuperRes.js' );
			this._superResModule = sr;

			// The detail pass has a size ceiling — above it a run takes minutes and then loses every GPU
			// device in the page. Running it FIRST is what keeps it under: at render size it sees a
			// quarter of the pixels it would after a 2x upscale, and the render reserve already caps
			// that at 2048. The check stays as a floor under a raised reserve.
			const nrModule = wantNR ? await import( '../picture/NeuralRetouch.js' ) : null;
			const srcSize = this.denoiser?._outTexSize;
			const nrPixels = ( srcSize?.width ?? 0 ) * ( srcSize?.height ?? 0 );
			const runNR = wantNR && nrPixels <= nrModule.RETOUCH_MAX_PIXELS;

			if ( wantNR && ! runNR ) {

				neuralLog.warn(
					`Neural rendering skipped: the render is ${( nrPixels / 1e6 ).toFixed( 1 )} MP, above the ` +
					`${( nrModule.RETOUCH_MAX_PIXELS / 1e6 ).toFixed( 1 )} MP the pass survives.` +
					( wantSR ? ' The upscale still ran.' : '' )
				);
				this._releaseNeuralRetouch();

			}

			if ( ! wantSR && ! runNR ) {

				if ( wantESRGAN && ! this._postCancelled ) await this.upscaler.start();
				return;

			}

			// Must be the effective value, not the settings one: AutoExposure overwrites
			// `renderer.toneMappingExposure` every frame and never touches settings, so reading
			// settings — as this did — silently ignores auto-exposure. Same helper OIDN uses.
			const tone = {
				exposure: this._getEffectiveExposure(),
				toneMapping: this._getToneMapping(),
				saturation: this._getSaturation?.() ?? 1,
				whiteBalance: this._getWhiteBalance?.() ?? null,
				gain: this._getDisplayGain?.() ?? null,
			};

			// Scene-referred throughout. Exposure reaches the detail pass through its own `paper_white`
			// and comes back out again, so the engine's tone curve is still the only one applied.
			const source = await sr.readDenoisedHalf( this.denoiser );

			if ( wantSR ) {

				if ( this._neuralUpscaler
					&& ( this._neuralUpscaler.inputWidth !== source.width || this._neuralUpscaler.inputHeight !== source.height ) ) {

					this._releaseNeuralUpscaler();

				}

				if ( ! this._neuralUpscaler ) {

					this._neuralUpscaler = await sr.NeuralSuperRes.create( { width: source.width, height: source.height } );

				}

			}

			let image = source;

			// Detail first, upscale second. The detail pass hands back scene-referred light (see
			// the runtime's `rayzee-patch` edits), so the upscaler still gets the linear HDR it expects —
			// which is what makes this order possible at all.
			if ( runNR ) {

				const result = await nrModule.enhanceFrame( {
					source: image,
					settings: this.neuralRenderingSettings,
					instance: this._retouch,
					exposure: tone.exposure,
					tone: wantSR ? null : tone,
				} );
				this._retouch = result.instance;
				image = result;

			}

			if ( wantSR ) image = await this._neuralUpscaler.upscaleToRGBA8( image, tone );

			if ( ! isStillComplete() ) {

				this.dropDisplay();
				return;

			}

			if ( this._postRedo || this._postCancelled ) return;

			if ( wantESRGAN ) {

				await this.upscaler.start( new ImageData( image.rgba8, image.width, image.height, { colorSpace: this._colorSpace() } ) );
				return;

			}

			sr.presentRGBA8( this.upscalerCanvas, image.rgba8, image.width, image.height, this._colorSpace() );

			if ( ! isStillComplete() ) {

				this.dropDisplay();
				return;

			}

			// The 2D canvas sits BEHIND the render canvas in the DOM (`insertBefore`), so making it
			// `display:block` is not enough — the render canvas has to get out of the way. This is
			// what `AIUpscaler._revealOutput` does for the other backend, and `abort()` already
			// restores both sides.
			if ( this.mainCanvas ) this.mainCanvas.style.opacity = '0';

			// The host shows the output dimensions; without this they keep reading the render size.
			this.dispatchEvent( { type: EngineEvents.RESOLUTION_CHANGED, width: image.width, height: image.height } );

		} catch ( error ) {

			neuralLog.warn( 'neural pass failed', error );

		} finally {

			this._neuralPostBusy = false;
			this.dispatchEvent( { type: EngineEvents.UPSCALING_END } );

		}

	}

	/**
	 * One denoise of the accumulation at the final tier, resolved once its picture is published.
	 * Unlike onRenderComplete(), leaves the render loop and the upscaler alone.
	 * @returns {Promise<boolean>} whether a denoised picture was published
	 */
	async denoiseOnce() {

		const dn = this.denoiser;
		if ( ! dn?.enabled ) return false;

		this._cleanupCompletionListener();
		this._resetCadence();
		this._useFinalQuality();

		// start() refuses during a run and only defers during a weight load.
		while ( dn.state.isLoading || dn.state.isDenoising ) {

			await ( dn.state.isLoading ? dn.whenLoaded() : new Promise( ( resolve ) => {

				const onEnd = () => {

					dn.removeEventListener( 'end', onEnd );
					resolve();

				};

				dn.addEventListener( 'end', onEnd );

			} ) );

		}

		const ok = await dn.start();
		if ( ok ) this._onDisplayRefresh?.();
		return ok && dn.hasOutput;

	}

	/** The neural chain or the ONNX upscaler over the finished render, as the switches ask. */
	_runPostPasses( isStillComplete ) {

		this._postIsStillComplete = isStillComplete;
		this._postCancelled = false;

		// The neural chain owns the overlay canvas when it runs, and hands its result to the ONNX upscaler.
		if ( this.neuralRendering || ( this.upscaler?.enabled && this.upscalerBackend === 'neural' ) ) {

			this._postRun = this._runNeuralPost( isStillComplete );

		} else {

			this._postRun = this.upscaler?.enabled ? this.upscaler.start() : null;

		}

	}

	/** Runs the post passes again on a finished render whose switches changed, once the run in flight ends. */
	_redoPostPasses() {

		const isStillComplete = this._postIsStillComplete;
		// No chain yet: the closing denoise is still running and the chain reads the switches when it starts.
		if ( ! isStillComplete?.() || this._postRedo ) return;

		this.upscaler?.abort();
		this._postCancelled = false;
		this._postRedo = Promise.resolve( this._postRun ).catch( () => {} ).then( () => {

			this._postRedo = null;
			if ( this._postCancelled || this._postIsStillComplete !== isStillComplete || ! isStillComplete() ) return;
			this._restoreRenderDisplay();
			this._runPostPasses( isStillComplete );

		} );

	}

	/** Stops the post passes on the finished render, which stays on screen as rendered. The switches stay as they are. */
	cancelPostPasses() {

		this._postCancelled = true;
		this.upscaler?.abort();
		this._restoreRenderDisplay();
		// A retouch in flight cannot be stopped, only discarded, and ends later.
		this.dispatchEvent( { type: EngineEvents.UPSCALING_END } );

	}

	onRenderComplete( { isStillComplete } ) {

		// Remove any stale completion-chain listener from a previous render cycle
		this._cleanupCompletionListener();
		this._postIsStillComplete = null;

		// What closes the render, if anything. A full pass at the chosen tier when that switch is
		// on; otherwise, if OIDN owns the live view, one last cheap refresh — the cadence's last
		// tick lands a few samples short, and the picture should match the render that finished.
		// A final render has no live view to match, so with the switch off it stays undenoised.
		const live = this.continuousDenoise && ! this._cadenceSuspended;
		const closing = this.finalDenoise ? 'final' : live ? 'refresh' : null;

		// Registered only once the closing denoise has been launched, so the next 'end' is
		// unambiguously that one — a cadence run's end can look identical otherwise.
		const startUpscaler = () => {

			this.denoiser?.removeEventListener( 'end', startUpscaler );
			this._pendingStartUpscaler = null;

			if ( ! isStillComplete() ) return;

			// The loop stops one tick after a render completes, so nothing is left to draw the closing
			// denoise. Ordered after `_denoiserEndHandler`, which publishes the picture.
			if ( closing ) this._onDisplayRefresh?.();

			this._runPostPasses( isStillComplete );

		};

		if ( ! closing ) {

			startUpscaler();
			return;

		}

		const launchClosing = () => {

			if ( ! isStillComplete() ) return;

			this._pendingStartUpscaler = startUpscaler;
			this.denoiser.addEventListener( 'end', startUpscaler );

			if ( closing === 'final' ) {

				this._useFinalQuality();
				this.denoiser.start();

			} else {

				// Whatever model the refreshes have been using — no reload for a picture the user
				// never asked to be denoised at full quality.
				this.denoiser.start( { continuous: true } );

			}

		};

		this._resetCadence();

		if ( this.denoiser.state.isDenoising ) {

			// A cadence run is mid-flight against a lower sample count. Let it finish first —
			// start() would be refused right now.
			// three.js EventDispatcher.addEventListener takes (type, listener) and silently
			// ignores an options object, so a listener that restarts the denoiser MUST remove
			// itself: `{ once: true }` here re-fired on its own end, forever.
			const onCadenceEnd = () => {

				this.denoiser?.removeEventListener( 'end', onCadenceEnd );
				if ( this._pendingCloseDenoise === onCadenceEnd ) this._pendingCloseDenoise = null;
				launchClosing();

			};

			this._pendingCloseDenoise = onCadenceEnd;
			this.denoiser.addEventListener( 'end', onCadenceEnd );

		} else {

			launchClosing();

		}

	}

	/**
	 * Aborts any in-progress denoising/upscaling (called on reset).
	 *
	 * @param {HTMLCanvasElement} mainCanvas
	 * @param {Object}  [options]
	 * @param {boolean} [options.keepDisplay] - The viewpoint did not move, so the frame already on
	 *   screen still describes this view. It stays up until the next denoise replaces it, instead
	 *   of dropping back to the raw render for one denoise. Ignored unless OIDN owns the live view:
	 *   nothing else would ever replace the held frame.
	 */
	abort( mainCanvas, { keepDisplay = false } = {} ) {

		// Remove stale completion-chain listener before aborting
		this._cleanupCompletionListener();
		this._postIsStillComplete = null;

		// The 2D canvas is the upscaler's alone: a reset means its enlarged result no longer
		// describes anything, so the render canvas comes back.
		this._restoreRenderDisplay();
		if ( mainCanvas && mainCanvas !== this.mainCanvas ) mainCanvas.style.opacity = '1';
		if ( this.upscaler ) this.upscaler.abort();

		const moving = !! this._stages.pathTracer?.viewIsChanging;
		const hold = keepDisplay && this.continuousDenoise && ! this._cadenceSuspended && !! this.denoiser?.hasOutput
			&& ( ! moving || this.holdsWhileMoving );

		if ( this.denoiser && ! hold ) {

			// A held picture means the run in flight is the frame that replaces what is on screen.
			// Cancelling it every time reset() runs — which is every frame of a camera drag — means
			// none of them ever lands.
			if ( this.denoiser.enabled ) this.denoiser.abort();
			this._unpublishOutput();

		}

		this._resetCadence();

	}

	/**
	 * Takes the denoised frame off screen and throws it away. For a change that makes the frame
	 * wrong rather than stale — the scene it describes is gone — where holding it would leave the
	 * previous model on screen over an empty or half-built one.
	 */
	dropDisplay() {

		this._unpublishOutput();
		this._restoreRenderDisplay();
		this._historyDirty = true;

	}

	dispose() {

		// Remove pending completion-chain listener
		this._cleanupCompletionListener();
		this._postIsStillComplete = null;
		// Owns a second GPUDevice plus 3 MB of weights, so it must not outlive the manager.
		this._releaseNeuralUpscaler();
		this._releaseNeuralRetouch();

		// Before the denoiser destroys the picture the Compositor would otherwise still sample.
		this._unpublishOutput();
		this._releaseHistory();
		this._frameWindow?.dispose();
		this._frameWindow = null;
		this._frameWindowInputs = null;

		if ( this.denoiser ) {

			if ( this._denoiserStartHandler ) this.denoiser.removeEventListener( 'start', this._denoiserStartHandler );
			if ( this._denoiserEndHandler ) this.denoiser.removeEventListener( 'end', this._denoiserEndHandler );
			if ( this._denoiserTileHandler ) this.denoiser.removeEventListener( 'tileProgress', this._denoiserTileHandler );
			if ( this._denoiserErrorHandler ) this.denoiser.removeEventListener( 'error', this._denoiserErrorHandler );
			if ( this._denoiserNonFiniteHandler ) this.denoiser.removeEventListener( 'nonFinite', this._denoiserNonFiniteHandler );
			if ( this._denoiserLoadHandler ) {

				for ( const type of [ 'loading', 'loaded', 'error' ] ) this.denoiser.removeEventListener( type, this._denoiserLoadHandler );
				if ( this.denoiser.state?.isLoading ) this.dispatchEvent( { type: EngineEvents.DENOISER_LOADING, loading: false } );

			}

			this.denoiser.dispose();
			this.denoiser = null;

		}

		if ( this.upscaler ) {

			if ( this._upscalerResChangedHandler ) this.upscaler.removeEventListener( 'resolution_changed', this._upscalerResChangedHandler );
			if ( this._upscalerStartHandler ) this.upscaler.removeEventListener( 'start', this._upscalerStartHandler );
			if ( this._upscalerProgressHandler ) this.upscaler.removeEventListener( 'progress', this._upscalerProgressHandler );
			if ( this._upscalerEndHandler ) this.upscaler.removeEventListener( 'end', this._upscalerEndHandler );
			this.upscaler.dispose();
			this.upscaler = null;
			// Which model the AI upscaler runs. 'esrgan' is the ONNX chain; 'neural' is the neural
			// super-resolution pass, which is fixed at 2x and needs a denoised source.
			this.upscalerBackend = 'esrgan';
			this._neuralUpscaler = null;

		}

		this._denoiserStartHandler = null;
		this._denoiserEndHandler = null;
		this._denoiserTileHandler = null;
		this._denoiserErrorHandler = null;
		this._denoiserNonFiniteHandler = null;
		this._denoiserLoadHandler = null;
		this._upscalerResChangedHandler = null;
		this._upscalerStartHandler = null;
		this._upscalerProgressHandler = null;
		this._upscalerEndHandler = null;

		this._onReset = null;
		this._onPostProcessRefresh = null;
		this._onDisplayRefresh = null;
		this._getExposure = null;
		this._getSaturation = null;
		this._getWhiteBalance = null;
		this._getDisplayGain = null;
		this._getPictureCanvas = null;
		this._getColorSpace = null;
		this._issues = null;

		if ( this.upscalerCanvas?.parentNode ) {

			this.upscalerCanvas.parentNode.removeChild( this.upscalerCanvas );
			this.upscalerCanvas = null;

		}

	}

	// ── Injected Dependencies (set after construction) ───────────

	/** @param {import('../overlays/OverlayManager.js').OverlayManager} overlayManager */
	setOverlayManager( overlayManager ) {

		this._overlayManager = overlayManager;

	}

	/** @param {Function} fn - () => void, triggers accumulation reset */
	setResetCallback( fn ) {

		this._onReset = fn;

	}

	/** @param {Function} fn - () => void, re-runs the completion chain on the accumulated image */
	setPostProcessRefreshCallback( fn ) {

		this._onPostProcessRefresh = fn;

	}

	/** @param {Function} fn - () => void, redraws the finished frame without re-running the completion chain */
	setDisplayRefreshCallback( fn ) {

		this._onDisplayRefresh = fn;

	}

	/** @param {import('../../RenderSettings.js').RenderSettings} settings */
	setSettings( settings ) {

		this._settings = settings;

	}

	// ── Stage Parameter Forwarding ───────────────────────────────
	// These methods match the DenoisingAPI surface so call sites need
	// zero or minimal changes after facade removal.

	/** Updates auto-exposure stage parameters. */
	setAutoExposureParams( params ) {

		this._stages.autoExposure?.updateParameters( params );

	}

	// ── OIDN ─────────────────────────────────────────────────────

	/** Enables or disables Intel OIDN denoiser. */
	/**
	 * Records the final-pass decision and syncs `enabled`. No host refresh — for callers like
	 * configureForMode that drive the whole change themselves.
	 */
	applyOIDNEnabled( enabled ) {

		this.finalDenoise = !! enabled;
		this._syncOIDNInUse();

	}

	/** The tier the finished image uses — not `denoiser.quality`, which dips during refreshes. */
	get oidnQuality() {

		return this._finalQuality;

	}

	/** Denoise the finished image with OIDN. Independent of which denoiser owns the live view. */
	setOIDNEnabled( enabled ) {

		this.applyOIDNEnabled( enabled );
		// OIDN reads the PathTracer aux MRT; re-sync so the wavefront produces it while OIDN is on.
		this._syncGBufferStages();
		this._onPostProcessRefresh?.();

	}

	// `enabled` on the denoiser is the union of its two jobs — everything downstream (the aux MRT,
	// VRAM retention) only needs to know whether OIDN runs at all.
	_syncOIDNInUse() {

		if ( this.denoiser ) this.denoiser.enabled = this.finalDenoise || this.continuousDenoise;

	}

	/**
	 * Records the tier the finished image should use, and loads it. No host refresh — for callers
	 * like configureForMode that drive the whole tier change themselves.
	 */
	applyOIDNQuality( quality ) {

		this._finalQuality = quality;
		this._cadenceDowngraded = false;
		this.denoiser?.updateQuality( quality );

	}

	setOIDNQuality( quality ) {

		this.applyOIDNQuality( quality );
		// _syncGBufferStages owns the clean-aux decision (it follows the model, not the tier name —
		// see OIDNDenoiser.QUALITY_MODELS). Inlining a second copy here let the two disagree.
		this._syncGBufferStages();
		this._onPostProcessRefresh?.();

	}

	/** Enables or disables the denoise/upscale progress overlay. */
	setTileHelperEnabled( enabled ) {

		this._setTileHelper( enabled );

	}

	// ── AI Upscaler ──────────────────────────────────────────────

	/** Enables or disables the AI upscaler. */
	setUpscalerEnabled( enabled ) {

		const changed = !! this.upscaler && this.upscaler.enabled !== !! enabled;
		if ( this.upscaler ) this.upscaler.enabled = enabled;
		else if ( enabled ) this._recordNoOverlayCanvas( 'upscaler' );
		// The enlarged picture describes a setting that is no longer on.
		if ( ! enabled ) this._restoreRenderDisplay();
		if ( changed ) this._redoPostPasses();

	}

	/** Sets the upscaler scale factor. */
	setUpscalerScaleFactor( factor ) {

		this.upscaler?.setScaleFactor( factor );

	}

	/** Sets the upscaler quality level. */
	setUpscalerQuality( quality ) {

		this.upscaler?.setQuality( quality );

	}

	// ── Convenience (match DenoisingAPI names with reset) ────────

	/**
	 * Enables or disables auto-exposure. A finished render is metered as it stands, not restarted.
	 * @param {boolean} enabled
	 */
	setAutoExposure( enabled ) {

		this.setAutoExposureEnabled( enabled, this._getExposure() );

	}

	/**
	 * Switches strategy with automatic reset (convenience wrapper).
	 * @param {'none'|'nrd'|'oidn'} strategy
	 * @param {string} [preset]
	 */
	setStrategy( strategy, preset ) {

		this.setDenoiserStrategy( strategy, preset );
		this._onReset?.();

	}

	// ── NRD (ReBLUR) ─────────────────────────────────────────────

	/** Updates NRD stage parameters (nrd::ReblurSettings names, see NRD_DEFAULTS). */
	setNRDParams( params ) {

		this._stages.nrd?.updateParameters( params );

	}

	/**
	 * Applies an NRD quality preset.
	 * @param {string} presetName - 'low' | 'medium' | 'high'
	 */
	applyNRDPreset( presetName ) {

		this._applyNRDPreset( presetName );

	}

	/** Selects the NRD debug view (0 = beauty; see NRD.js for the others). */
	setNRDDebugMode( mode ) {

		this._stages.nrd?.updateParameters( { debugMode: mode } );

	}

	// ── Private ───────────────────────────────────────────────────

	_setTileHelper( enabled ) {

		const tileHelper = this._overlayManager?.getHelper( 'tiles' );
		if ( tileHelper ) {

			tileHelper.enabled = enabled;
			if ( ! enabled ) tileHelper.hide();

		}

	}

	_getEffectiveExposure() {

		return this._stages.autoExposure?.enabled
			? this.renderer.toneMappingExposure
			: this._getExposure();

	}

	_getToneMapping() {

		return this.renderer.toneMapping;

	}

	/** The colour space tone-mapped pixels come in: the canvas's, set by the view. */
	_colorSpace() {

		return this._getColorSpace?.() ?? 'srgb';

	}

	_clearDenoiserTextures() {

		const ctx = this.pipeline?.context;
		if ( ! ctx ) return;

		ctx.removeTexture( 'nrd:output' );
		ctx.removeTexture( 'oidn:output' );

	}

	_applyNRDPreset( presetName ) {

		const preset = NRD_QUALITY_PRESETS[ presetName ];
		if ( ! preset ) return;

		const params = {};
		for ( const key of NRD_PRESET_KEYS ) params[ key ] = NRD_DEFAULTS[ key ];
		this._stages.nrd?.updateParameters( { ...params, ...preset } );

	}

}
