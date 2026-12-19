/**
 * Bench harness entry — a React-free boot of the engine that exposes `window.__bench`
 * for the Node runner to drive over CDP.
 *
 * Why this exists instead of driving the real app: `app/index.html` boots the whole React
 * UI and immediately downloads a ~3.6 MB default model from a remote host. Neither is
 * wanted in a regression run.
 *
 * Setup and readback go through `openHeadless()` / `renderToBuffer()` — the same entry point
 * a render farm uses, so a bug in either is visible to both. Everything else here is
 * bench-only measurement.
 */

import {
	clearBindingAuditFindings, ENGINE_DEFAULTS, getBindingAuditFindings,
	openHeadless, setBindingAudit,
} from 'rayzee';
import { getScene, RENDER_SIZE, SCENES } from './scenes.js';
import { BASE_SETTINGS, createSceneSession } from './sceneSession.js';

// three.js creates shader modules with no error scope, so WGSL failures reach the console only as
// `[object GPUValidationError]`. Wrap at the device to keep the source for line-accurate reporting.
const shaderModules = [];

if ( typeof GPUDevice !== 'undefined' ) {

	const create = GPUDevice.prototype.createShaderModule;

	GPUDevice.prototype.createShaderModule = function ( descriptor ) {

		// `device` is kept so the audit can ignore modules that are not the engine's. The patch is on
		// the prototype, so it also catches every module built on any OTHER device the page creates —
		// the neural super-resolution runtime brings its own. Asking a foreign (and possibly destroyed)
		// device's module for compilation info leaves a promise that never settles, which surfaced as
		// `Runtime.callFunctionOn timed out` at the end of a run where every gate had already passed.
		const record = {
			label: descriptor.label ?? '(unlabelled)', code: descriptor.code ?? '',
			module: null, device: this,
		};
		record.module = create.call( this, descriptor );
		shaderModules.push( record );
		return record.module;

	};

}

const COMPILATION_INFO_TIMEOUT_MS = 15_000;

/** Queried lazily: Dawn returns no messages if called in the same tick as `createShaderModule`. */
async function shaderDiagnostics() {

	const entries = [];
	const unanswered = [];
	const engineDevice = app?.renderer?.backend?.device ?? null;
	const records = shaderModules.filter( ( r ) => ! engineDevice || ! r.device || r.device === engineDevice );

	const infos = records.map( () => undefined );
	const all = Promise.all( records.map( ( r, i ) => r.module.getCompilationInfo()
		.catch( () => null )
		.then( ( info ) => {

			infos[ i ] = info;

		} ) ) );

	// Chrome delivers compilation info only while the device has work queued, and nothing renders here.
	const devices = new Set( records.map( ( r ) => r.device ).filter( Boolean ) );
	const deadline = performance.now() + COMPILATION_INFO_TIMEOUT_MS;

	while ( infos.includes( undefined ) && performance.now() < deadline ) {

		for ( const device of devices ) device.queue.submit( [ device.createCommandEncoder().finish() ] );
		await Promise.race( [ all, new Promise( ( resolve ) => setTimeout( resolve, 50 ) ) ] );

	}

	records.forEach( ( { label, code }, i ) => {

		const info = infos[ i ];

		if ( info === undefined ) {

			unanswered.push( label );
			return;

		}

		if ( ! info ) return;

		const lines = code.split( '\n' );

		for ( const m of info.messages ) {

			if ( m.type !== 'error' ) continue;

			entries.push( {
				label, message: m.message, lineNum: m.lineNum, linePos: m.linePos,
				source: m.lineNum > 0 && m.lineNum <= lines.length ? lines[ m.lineNum - 1 ].trim().slice( 0, 300 ) : '',
			} );

		}

	} );

	return { modules: records.map( ( r ) => r.label ), entries, unanswered };

}

const canvas = document.getElementById( 'bench-canvas' );

let app = null;
let currentScene = null;
let session = null;

// Sticky across scene loads. loadScene() re-asserts deterministic mode, and without
// remembering the requested mode it would default back to pinDispatch:true and silently
// undo setPerfMode( true ) on the very first scene of a perf run.
let perfModeEnabled = false;

// Sticky for the same reason: loadScene's deterministic mode turns auto exposure off. 'off' | 'auto' | 'auto+local'.
let exposureMode = 'off';

async function boot() {

	// strict: false is load-bearing: strict would abort the run before the runner reports.
	// loadScene() asserts app.issueErrors instead.
	app = await openHeadless( {
		canvas,
		width: RENDER_SIZE.width,
		height: RENDER_SIZE.height,
		strict: false,
		deterministic: true,
	} );

	app.enableGPUTiming( true );

	// Structural guard, not a metric: reports stages whose TextureNodes are bound too late to
	// be safe from binding aliasing. Costs one boolean test per stage per frame. See
	// rayzee/src/pipeline/BindingAudit.js.
	setBindingAudit( true );

	session = createSceneSession( app );

	globalThis.app = app; // parity with the real app's dev-console handle
	return app;

}

/**
 * Adapter identity + the limits that steer machine-dependent code paths. Baselines are
 * only comparable within one fingerprint: _computePathBudget() reads device limits and
 * navigator.deviceMemory to pick the chunk count, and single- vs multi-chunk take
 * materially different paths through the wavefront.
 */
async function fingerprint() {

	const adapter = await navigator.gpu.requestAdapter( { powerPreference: 'high-performance' } );
	const limits = adapter?.limits ?? {};

	// Identity from the adapter that actually rendered; limits from here (adapterInfo lacks
	// them). Do NOT add keys: fingerprintMismatch() diffs every key, so one mismatches all
	// stored baselines until re-blessed.
	return {
		vendor: app?.adapterInfo?.vendor || adapter?.info?.vendor || 'unknown',
		architecture: app?.adapterInfo?.architecture || adapter?.info?.architecture || 'unknown',
		maxStorageBuffersPerShaderStage: limits.maxStorageBuffersPerShaderStage ?? 0,
		maxStorageTexturesPerShaderStage: limits.maxStorageTexturesPerShaderStage ?? 0,
		maxBufferSize: limits.maxBufferSize ?? 0,
		deviceMemory: navigator.deviceMemory ?? null,
		renderSize: `${RENDER_SIZE.width}x${RENDER_SIZE.height}`,
	};

}

async function loadScene( id ) {

	const { spec, loadMs } = await session.loadScene( id, { pinDispatch: ! perfModeEnabled } );
	currentScene = spec;
	applyExposureMode();
	return { id: spec.id, spp: spec.spp, truthSpp: spec.truthSpp, loadMs };

}

/** What the loaded scene asks of the renderer, so a trend can tell a changed scene from a changed engine. */
function workload() {

	const stage = app.stages.pathTracer;
	const value = ( name ) => stage.uniforms.get( name ).value;
	const round = ( values ) => values.map( ( v ) => Math.round( v * 1000 ) / 1000 );
	const lights = Object.fromEntries( [
		[ 'directional', value( 'numDirectionalLights' ) ], [ 'point', value( 'numPointLights' ) ],
		[ 'spot', value( 'numSpotLights' ) ], [ 'area', value( 'numAreaLights' ) ],
	].filter( ( [ , count ] ) => count > 0 ) );

	return {
		triangles: stage.triangleCount,
		materials: stage.materialData.materialCount,
		layers: Object.entries( stage.materialData.materialLayers() ).filter( ( [ , on ] ) => on ).map( ( [ layer ] ) => layer ),
		lights,
		sun: !! value( 'hasSun' ),
		emissiveTriangles: value( 'emissiveTriangleCount' ),
		environment: app.settings.get( 'enableEnvironment' ) === false ? 'off' : stage.environment.envParams.mode,
		integrator: stage.integrator,
		camera: round( [ ...app.camera.position.toArray(), ...app.camera.quaternion.toArray() ] ),
		settings: currentScene.settings ?? {},
	};

}

async function render( spp, options = {} ) {

	if ( ! currentScene ) throw new Error( '__bench.render: no scene loaded' );

	const samples = spp ?? currentScene.spp;
	const startedAt = performance.now();
	const accumulated = await app.renderFrames( samples, options );

	return { samples: accumulated, wallMs: performance.now() - startedAt };

}

/**
 * Wall-clock milliseconds per sample over `batches` renders of `samples` samples, each from an idle GPU
 * to an idle GPU. For setups that draw differently: render-pass timestamps overlap the work before them and
 * each other (Apple M-series: the same 256² compositor pass read 0.9 ms or 0.013 ms), so they do not add up.
 *
 * @param {number} batches
 * @param {number} samples
 * @returns {Promise<number[]>} ms per sample, one a batch
 */
async function measureWallPerSample( batches, samples ) {

	const queue = app.renderer.backend.device.queue;
	const out = [];

	for ( let i = 0; i < batches; i ++ ) {

		await queue.onSubmittedWorkDone();
		const start = performance.now();
		await app.renderFrames( samples, { reset: false, yieldEvery: 0 } );
		await queue.onSubmittedWorkDone();
		out.push( ( performance.now() - start ) / samples );

	}

	return out;

}

/**
 * Per-kernel GPU ms, one reading per rendered sample.
 *
 * One sample, then resolve: timestamps report the last resolved frame, so anything larger makes the
 * reading ambiguous.
 *
 * @param {number} count - number of single-sample measurements
 * @returns {Promise<Array<{kernels: Object<string, number>, total: number, unattributed: number}>>}
 */
async function measureKernelGPU( count ) {

	const readings = [];

	for ( let i = 0; i < count; i ++ ) {

		await app.renderFrames( 1, { reset: false, yieldEvery: 0 } );
		const timings = await app.getKernelGPUTimings();
		if ( timings ) readings.push( timings );

	}

	return readings;

}

/**
 * Override the path tracer's render size for timing runs.
 *
 * The corpus renders at RENDER_SIZE (256²) so goldens stay cheap, but at that size the wavefront's
 * fixed per-bounce cost dominates and traversal work is nearly invisible — a kernel profile has to
 * run where the frame is actually compute-bound. Timing-only: nothing in this mode captures pixels,
 * and probes()/capturePNG() still assume RENDER_SIZE, so do not mix this with the image suites.
 *
 * @param {number} width
 * @param {number} height
 * @returns {{width: number, height: number}} the size actually applied after engine clamping
 */
function setRenderSize( width, height ) {

	app.setCanvasSize( width, height );
	app.reset();
	app.stopAnimation();

	const stage = app.stages.pathTracer;
	return {
		width: stage._wfRenderWidth?.value ?? width,
		height: stage._wfRenderHeight?.value ?? height,
	};

}

/**
 * Re-enable the two readback-driven heuristics that deterministic mode turns off, and re-arm
 * accumulation. Also usable as a between-rounds reset.
 *
 * loadScene calls setDeterministicMode( true ), which forces useAdaptiveSampling and usePixelFreeze
 * OFF unconditionally — `pinDispatch: false` does not bring them back. Both are ON in every shipping
 * render config, and they select a DIFFERENT set of kernels: the freeze path dispatches
 * resetFrameCounters + buildActivePixels + seedEnter + generateList, while initActiveIndices never
 * runs at all. Profiling without them measures kernels production never dispatches and hides ones it
 * does — so a profile taken this way is the only one that speaks to shipping cost.
 *
 * Non-stationary by construction: frozen pixels accumulate, so per-sample cost falls through a run.
 * Read the numbers as "cost with a full active set", and reset between rounds.
 *
 * @param {boolean} enabled
 */
function setShippingHeuristics( enabled ) {

	app.settings.setMany(
		{ useAdaptiveSampling: enabled, usePixelFreeze: enabled },
		{ silent: true }
	);
	// reset() re-wakes rAF, which would race the manual render loop.
	app.reset();
	app.stopAnimation();

}

/**
 * Renders one arm of the Tier-2 freeze comparison: identical in every respect except whether
 * `usePixelFreeze` is on. The freeze path is otherwise unreachable from here — loadScene pins
 * deterministic mode, and that clears usePixelFreeze.
 *
 * Both arms leave deterministic mode, because the readback-driven dispatch heuristics come back
 * with it and they change the image on their own. Comparing a frozen render against a
 * DETERMINISTIC one therefore measures those heuristics, not freeze: a seeded fault that disabled
 * freeze entirely still "differed" from the deterministic render and passed. Freeze has to be the
 * only variable between the two arms, so both arms run non-deterministic.
 *
 * The frame-level early stop is pinned unreachable rather than left live: it retires the frame at
 * a sample count that varies run to run, which would confound "freeze broke" with "this run
 * stopped sooner".
 *
 * `threshold`/`stability` default to the SHIPPING values, at which freeze is measurably inert on
 * every corpus scene (0.00 % of pixels move). The suite deliberately loosens them — see
 * FREEZE_GATES.testThreshold. This is a code-path test, not a production-fidelity one, in the
 * same spirit as BASE_SETTINGS pinning fireflyThreshold to 1e9.
 *
 * Leaves freeze settings applied — reload a scene to restore the deterministic baseline.
 */
async function renderFreezeArm( spp, { freeze, threshold, stability } = {} ) {

	if ( ! currentScene ) throw new Error( '__bench.renderFreezeArm: no scene loaded' );

	// Deterministic mode STAYS ON. It pins the readback-driven dispatch heuristics, and leaving
	// those live moves the image by up to 12 % of pixels between two identical runs — which
	// drowns freeze's own signal completely (measured: a seeded fault that disabled freeze
	// entirely still "moved" 4-13 % of pixels and passed). It clears usePixelFreeze as a side
	// effect; re-arm it below. The dispatch pins are stage fields, not settings, so they survive.
	app.setDeterministicMode( true );
	app.settings.setMany( {
		useAdaptiveSampling: !! freeze, // the freeze streak is stamped inside the convergence block
		usePixelFreeze: !! freeze,
		pixelFreezeThreshold: threshold ?? ENGINE_DEFAULTS.pixelFreezeThreshold,
		pixelFreezeStability: stability ?? ENGINE_DEFAULTS.pixelFreezeStability,
		adaptiveStopFraction: 1.1, // > 1: no converged fraction can reach it
	}, { silent: true } );

	const samples = await app.renderFrames( spp ?? currentScene.spp );
	return { samples };

}

/**
 * The production path: adaptive sampling, pixel freeze and the readback-driven dispatch left live,
 * driven by renderUntilComplete(), whose lockstep readbacks are all that keeps it reproducible.
 * `spinMs` burns CPU after each frame to change the submission pacing. `bands` traces the frame in that many row
 * bands (the path budget cut to fit), and `earlyExit: false` keeps every bounce. Returns a hash of the linear
 * accumulation rather than the pixels, which are too big to move over CDP.
 */
async function renderLockstep( { drainEvery, spinMs = 0, bands = 0, earlyExit = true } = {} ) {

	if ( ! currentScene ) throw new Error( '__bench.renderLockstep: no scene loaded' );

	const stage = app.stages.pathTracer;
	const setBands = ( count ) => {

		stage._pathBudgetOverride = count > 0 ? Math.ceil( stage._wfRenderHeight.value / count ) * stage._wfRenderWidth.value : 0;
		stage._pathBudget = 0;
		return rebuildKernels();

	};

	app.setDeterministicMode( false );
	// The stop fraction too: the freeze arm sets one no frame can reach, and a scene load keeps it.
	app.settings.setMany( {
		useAdaptiveSampling: true, usePixelFreeze: true, maxSamples: currentScene.spp,
		adaptiveStopFraction: ENGINE_DEFAULTS.adaptiveStopFraction,
	}, { silent: true } );
	const exitThreshold = stage._bounceEarlyExitThreshold;
	if ( ! earlyExit ) stage._bounceEarlyExitThreshold = - 1;
	if ( bands > 0 ) await setBands( bands );

	const spin = () => {

		const end = performance.now() + spinMs;
		while ( performance.now() < end );

	};

	let out;
	try {

		out = await app.renderUntilComplete( { denoise: false, drainEvery, onProgress: spinMs > 0 ? spin : undefined } );

	} finally {

		// Deterministic mode restores what it finds here, so leave the stage as it was.
		stage._bounceEarlyExitThreshold = exitThreshold;

	}

	const { data } = await app.renderToBuffer( { colorSpace: 'linear' } );
	if ( bands > 0 ) await setBands( 0 );

	const words = new Uint32Array( data.buffer, data.byteOffset, data.length );
	let hash = 2166136261;
	for ( let i = 0; i < words.length; i ++ ) hash = Math.imul( hash ^ words[ i ], 16777619 ) >>> 0;

	return { samples: out.samples, retiredBy: out.retiredBy, hash: hash.toString( 16 ) };

}

/** Apply arbitrary settings for an ablation, then re-arm accumulation. */
function setSettings( values ) {

	app.settings.setMany( values, { silent: true } );
	app.reset();
	app.stopAnimation();

}

/** Read at kernel-build time, so this only takes effect on the NEXT model load. */
function setSortMaterials( enabled ) {

	app.settings.set( 'wavefrontSortMaterials', enabled, { silent: true, reset: false } );

}

/**
 * Recompile the wavefront kernels without reloading the model. TSL module-scope state is read at
 * kernel-build time, and reaching it via loadModelScene would rebuild the BVH too — orders of
 * magnitude slower per ablation config.
 */
async function rebuildKernels() {

	const stage = app.stages.pathTracer;
	stage._kernelManager?.dispose();
	stage._wavefrontReady = false;
	stage._buildWavefrontKernels();
	await stage.readbackWait();
	app.reset();
	app.stopAnimation();
	return stage._wavefrontReady === true;

}

/** BVH builder config; takes effect on the next load, when the BLASes are rebuilt. */
function setSceneConfig( config ) {

	app.stages.pathTracer.sdfs?.updateConfig( config );

}

// A load leaves the camera where the last scene put it: frame the model as loads used to, so A/B runs share one view.
function frameModel( { center, maxDim } ) {

	const camera = app.camera;
	const distance = Math.abs( maxDim / Math.sin( camera.fov * ( Math.PI / 180 ) / 2 ) / 2 );
	const angle = Math.PI / 6;
	camera.position.set( center.x + Math.cos( angle ) * distance, center.y + distance / Math.SQRT2, center.z + Math.sin( angle ) * distance );
	camera.lookAt( center );
	camera.updateMatrixWorld( true );
	const controls = app.cameraManager.controls;
	controls.target.copy( center );
	controls.update();

}

/**
 * Load an arbitrary GLB for timing only — no golden exists, so no image suite can reach it. Corpus
 * scenes are procedural primitives with few materials; their kernel shares do not transfer to real
 * content, so conclusions drawn only from the corpus need checking against a model.
 *
 * Camera 0, the engine default, is framed from outside the model (frameModel), which for an interior
 * is usually outside the geometry — prefer an authored one.
 *
 * A GLB carries no environment, and the black placeholder is not a neutral default: env NEE is
 * deterministic (a shadow ray every bounce), but a black env gives envTotalSum 0 ⇒ envPdf 0, so the
 * ray never fires and a profile silently omits the whole site.
 *
 * @param {string} url - served path, e.g. /models/foo.glb
 * @param {number} [cameraIndex=1] - index into cameraManager.cameras; falls back to 0 if absent
 * @param {'procedural'|'color'|'hdri'|'none'} [env='procedural'] - 'none' keeps the placeholder
 */
async function loadModelScene( url, cameraIndex = 1, env = 'procedural' ) {

	app.clearIssues();
	app.settings.setMany( { ...session.settingsFloor(), ...BASE_SETTINGS }, { silent: true } );
	session.restoreEnvParams();

	let sceneData = null;
	const keepSceneData = ( event ) => void ( sceneData = event.sceneData );
	app.assetLoader.addEventListener( 'modelProcessed', keepSceneData );
	const startedAt = performance.now();
	await app.loadModel( url ).finally( () => app.assetLoader.removeEventListener( 'modelProcessed', keepSceneData ) );
	const loadMs = performance.now() - startedAt;

	// After the model: setMode builds the sky and its importance-sampling CDF.
	if ( env && env !== 'none' ) await app.stages.pathTracer.environment.setMode( env );

	app.denoisingManager.setStrategy( 'none' );

	const cameras = app.cameraManager?.cameras ?? [];
	const picked = cameraIndex > 0 && cameraIndex < cameras.length ? cameraIndex : 0;
	if ( picked !== app.cameraManager.currentCameraIndex ) app.cameraManager.switchCamera( picked );
	if ( picked === 0 ) frameModel( sceneData );

	app.setDeterministicMode( true, { pinDispatch: ! perfModeEnabled } );

	session.assertLoadedCleanly( `model "${url}"` );

	// render() gates on currentScene; a minimal stand-in is enough for a timing-only run.
	currentScene = { id: `model:${url}`, spp: 1, truthSpp: 1, settings: {} };

	const stage = app.stages.pathTracer;
	return {
		id: currentScene.id,
		loadMs,
		cameraCount: cameras.length,
		camera: picked,
		env: env ?? 'none',
		envTotalSum: stage.uniforms.get( 'envTotalSum' )?.value ?? null,
		meshes: app.sceneMeshes?.length ?? null,
		materials: stage?.materialData?.materialCount ?? null,
		triangles: stage?.triangleCount ?? null,
	};

}

/**
 * One model load, timed the way the app loads: rendering paused first (MainViewport does this
 * before it calls loadModel), so the harness measures the same thing the app's `[scene]` line
 * reports. Used by `bench calibrate` to check this browser against the real app — see
 * docs/design/BENCH.md, "What the harness can and cannot measure".
 *
 * `blasWorkerTime / blasBuildTime` is how many workers were busy on average. It is the number the
 * CPU distortion shows up in: a browser the bench launches inflates per-task cost, not per-triangle
 * cost, so this ratio and the phase times move together with it.
 *
 * @param {string} url - model URL, served by the dev server (e.g. `/models/foo.glb`)
 * @returns {Promise<Object>} phase times in ms, scene counts, and the worker-busy ratio
 */
async function profileModelLoad( url ) {

	app.pauseRendering = true;
	app.stopAnimation();

	const startedAt = performance.now();
	await app.loadModel( url );
	const totalMs = performance.now() - startedAt;

	const sdf = app._sdf;
	const m = sdf.performanceMetrics;
	const stage = app.stages.pathTracer;

	app.pauseRendering = false;

	return {
		url,
		totalMs,
		phases: {
			extraction: m.geometryExtractionTime,
			blas: m.blasBuildTime,
			tlas: m.tlasBuildTime,
			assemble: m.bvhAssembleTime,
			textures: m.textureCreationTime,
			scene: m.totalProcessingTime,
		},
		workersBusy: m.blasBuildTime > 0 ? m.blasWorkerTime / m.blasBuildTime : 0,
		blasWorkerTime: m.blasWorkerTime,
		counts: {
			triangles: stage?.triangleCount ?? null,
			meshes: app.sceneMeshes?.length ?? null,
			materials: stage?.materialData?.materialCount ?? null,
			bvhNodes: sdf.bvh?.recordCount ?? null,
		},
	};

}

/** Composited, tone-mapped output as a PNG data URL — what a human would see. */
/**
 * Renders through the neural super-resolution path: traces at half the requested size, denoises, and
 * reconstructs to full size. Returns a PNG so the runner can reuse the image metrics.
 *
 * Fetches a ~3.5 MB model over the network, so this is opt-in and never part of the default suite.
 *
 * @param {{outputWidth: number, outputHeight: number, samples: number}} opts
 * @returns {Promise<{dataURL: string, width: number, height: number, timings: object}>}
 */
async function upscaleRender( { outputWidth, outputHeight, samples } ) {

	const { renderUpscaled } = await import( 'rayzee' );

	// The cached upscaler is built for one input size. Reuse it only at that size; otherwise drop
	// it, or the next rung in the ladder fails instead of rebuilding.
	const inW = outputWidth / 2, inH = outputHeight / 2;
	if ( _benchUpscaler && ( _benchUpscaler.inputWidth !== inW || _benchUpscaler.inputHeight !== inH ) ) {

		_benchUpscaler.dispose();
		_benchUpscaler = null;

	}

	const result = await renderUpscaled( app, {
		outputWidth, outputHeight, samples,
		upscaler: _benchUpscaler,
		present: false,
	} );
	_benchUpscaler = result.upscaler;

	const canvas = document.createElement( 'canvas' );
	canvas.width = result.width;
	canvas.height = result.height;
	canvas.getContext( '2d' ).putImageData(
		new ImageData( new Uint8ClampedArray( result.rgba8.buffer ?? result.rgba8 ), result.width, result.height ),
		0, 0,
	);

	return {
		dataURL: canvas.toDataURL( 'image/png' ),
		width: result.width,
		height: result.height,
		timings: result.timings,
	};

}

/**
 * Compares the WGSL tone curve against the CPU one on real hardware.
 *
 * `ToneMapGPU.js` exists because converting half floats in JavaScript costs more than the neural
 * upscale itself. It is a second implementation of `toneMapToRGBA8`, so it needs a check that fails
 * when the two drift. `tests/gpu/toneMapParity.test.js` runs the same check on Dawn in Node; this
 * one runs it on the browser's.
 *
 * Runs on the renderer's own device over a fixed HDR spread (deep shadow, mid grey, clipped
 * highlight, single-channel, negative) across every curve and a few exposure/saturation/white balance
 * combinations.
 */
async function toneMapParity() {

	const [ { PackedToneMapper }, { toneMapToRGBA8 }, { listViewTransforms }, { whiteBalanceMatrix } ] = await Promise.all( [
		import( '@/core/output/ToneMapGPU.js' ),
		import( '@/core/output/ToneMapCPU.js' ),
		import( '@/core/color/ViewTransforms.js' ),
		import( '@/core/color/WhiteBalance.js' ),
	] );

	// Bake one colour-managed view first, so the check covers the path that needs it most: a
	// table-backed transform samples a 3D texture in WGSL and interpolates it by hand, and there is
	// no other place that compares those two implementations on real hardware. Skipped, not failed,
	// when the optional OpenColorIO runtime is absent.
	let benchColor = null;
	try {

		const [ { configureAssets }, { ColorManagement } ] = await Promise.all( [
			import( '@/core/AssetConfig.js' ),
			import( '@/core/addons/color/ColorManagement.js' ),
		] );

		configureAssets( { ocioRuntimeFactory: () => import( '@bb-studio/ocio' ) } );

		const cm = benchColor = new ColorManagement();
		const config = await cm.loadConfig( {
			builtin: 'ocio://cg-config-v4.0.0_aces-v2.0_ocio-v2.5',
			registerViews: false,
		} );
		cm.setView( {
			display: config.defaultDisplay,
			view: config.defaultViews[ config.defaultDisplay ],
		} );

	} catch ( error ) {

		console.warn( `[bench] colour-managed view not checked: ${error.message}` );

	}

	const VALUES = [
		0, 1e-5, 0.0012, 0.0031308, 0.004, 0.01, 0.05, 0.08, 0.18, 0.3, 0.5, 0.76, 0.9,
		1, 1.5, 2, 4, 8, 16, 64, 1000,
	];

	// Colours, not just greys: AgX and Neutral mix channels, so a per-channel test would miss a
	// transposed matrix. The negative entry exercises the max(0) that Three.js applies before the
	// curve — saturation drives real frames there.
	const pixels = [];
	for ( const v of VALUES ) {

		pixels.push( [ v, v, v ] );
		pixels.push( [ v, v * 0.25, 0 ] );
		pixels.push( [ 0, v * 0.5, v ] );
		pixels.push( [ v, - v * 0.1, v * 0.7 ] );

	}

	const width = pixels.length;
	const height = 1;

	const device = app.renderer.backend.device;

	// Round-trip through fp16 first: the GPU reads half floats, so comparing against the CPU fed
	// full floats would report the format's own rounding as drift.
	const halves = new Uint16Array( width * 4 );
	for ( let i = 0; i < width; i ++ ) {

		for ( let c = 0; c < 3; c ++ ) halves[ i * 4 + c ] = floatToHalfBits( pixels[ i ][ c ] );
		halves[ i * 4 + 3 ] = 0x3c00;

	}

	const linear = new Float32Array( width * 4 );
	for ( let i = 0; i < width; i ++ ) {

		for ( let c = 0; c < 3; c ++ ) linear[ i * 4 + c ] = halfBitsToFloat( halves[ i * 4 + c ] );
		linear[ i * 4 + 3 ] = 1;

	}

	const src = device.createBuffer( {
		label: 'bench:tonemap-parity-src',
		size: halves.byteLength,
		usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
	} );
	device.queue.writeBuffer( src, 0, halves );

	const mapper = new PackedToneMapper( device, 'bench:tonemap-parity' );
	mapper.ensureSize( width, height );

	// Read from the registry rather than listed here, so a view baked from a colour config is
	// checked too. That matters more than the built-ins: a table-backed transform samples a 3D
	// texture in WGSL and interpolates it by hand.
	const CURVES = listViewTransforms().map( t => [ t.name, t.id ] );
	// Exposure, saturation and the white balance's kelvin (0 off).
	const GRADES = [[ 1, 1, 0 ], [ 2, 1, 0 ], [ 0.5, 1.2, 0 ], [ 1.5, 0.6, 0 ], [ 1, 1, 3200 ], [ 1.5, 0.6, 9000 ]];

	const findings = [];

	try {

		for ( const [ name, toneMapping ] of CURVES ) {

			for ( const [ exposure, saturation, kelvin ] of GRADES ) {

				const tone = { exposure, toneMapping, saturation, whiteBalance: whiteBalanceMatrix( kelvin, null ) };
				const gpu = await mapper.toRGBA8( src, tone );
				const cpu = toneMapToRGBA8( linear, tone );

				let worst = 0;
				let worstAt = - 1;
				for ( let i = 0; i < width * 4; i ++ ) {

					const d = Math.abs( gpu[ i ] - cpu[ i ] );
					if ( d > worst ) {

						worst = d;
						worstAt = i;

					}

				}

				findings.push( {
					curve: name, exposure, saturation, whiteBalance: kelvin, maxDelta: worst,
					pixel: worstAt >= 0 ? pixels[ Math.floor( worstAt / 4 ) ] : null,
				} );

			}

		}

	} finally {

		mapper.dispose();
		src.destroy();
		// Every later scene would otherwise run with this config loaded and its view registered.
		benchColor?.unloadConfig();
		benchColor?.dispose();

	}

	return findings;

}

const _parityF32 = new Float32Array( 1 );
const _parityU32 = new Uint32Array( _parityF32.buffer );

function floatToHalfBits( v ) {

	_parityF32[ 0 ] = v;
	const x = _parityU32[ 0 ];
	const s = ( x >>> 16 ) & 0x8000;
	const e = ( x >>> 23 ) & 0xff;
	const m = x & 0x7fffff;

	if ( e === 255 ) return s | ( m ? 0x7e00 : 0x7c00 );

	const ne = e - 112;
	if ( ne >= 31 ) return s | 0x7c00;
	if ( ne <= 0 ) {

		if ( ne < - 10 ) return s;
		return s | ( ( m | 0x800000 ) >>> ( 14 - ne ) );

	}

	return s | ( ne << 10 ) | ( m >>> 13 );

}

function halfBitsToFloat( u ) {

	const s = ( u & 0x8000 ) ? - 1 : 1;
	const e = ( u >> 10 ) & 0x1f;
	const m = u & 0x3ff;
	if ( e === 0 ) return s * m * 2 ** - 24;
	if ( e === 31 ) return m ? NaN : s * Infinity;
	return s * ( m + 1024 ) * 2 ** ( e - 25 );

}

let _benchUpscaler = null;

/**
 * Releases the super-resolution model and, with it, the second GPUDevice it owns.
 *
 * Not optional: leaving it alive made the CDP teardown at the end of the run time out
 * (`Runtime.callFunctionOn timed out`) long after the rung itself had passed.
 */
function disposeUpscaler() {

	_benchUpscaler?.dispose();
	_benchUpscaler = null;

}

function capturePNG() {

	const out = app.getCanvas();
	if ( ! out ) throw new Error( '__bench.capturePNG: no canvas' );
	return out.toDataURL( 'image/png' );

}

/** Reference stays in-page — a full RGBA-float frame is far too big to move over CDP. */
let _referenceBuffer = null;

async function readLinear() {

	// Live stage size, so this is safe under setRenderSize() — unlike capturePNG().
	const { data } = await app.renderToBuffer( { colorSpace: 'linear' } );
	return data;

}

/** Store the current buffer as ground truth for rmseVsReference(). */
async function snapshotReference() {

	_referenceBuffer = await readLinear();
	return _referenceBuffer.length / 4;

}

/**
 * RMSE of the current buffer against the snapshot, over linear RGB. Also returns relative RMSE
 * (normalised by the reference mean) so scenes at different exposures stay comparable.
 */
async function rmseVsReference() {

	if ( ! _referenceBuffer ) throw new Error( 'bench: snapshotReference() was never called' );

	const pixels = await readLinear();
	let se = 0, refSum = 0, n = 0;

	for ( let i = 0; i < _referenceBuffer.length; i += 4 ) {

		for ( let c = 0; c < 3; c ++ ) {

			const a = pixels[ i + c ], b = _referenceBuffer[ i + c ];
			if ( ! Number.isFinite( a ) || ! Number.isFinite( b ) ) continue;
			se += ( a - b ) * ( a - b );
			refSum += b;
			n ++;

		}

	}

	const rmse = Math.sqrt( se / n );
	return { rmse, relRmse: rmse / ( refSum / n ), samples: app.getFrameCount() };

}

/**
 * Scalar probes read from the LINEAR HDR accumulation buffer, not the canvas.
 *
 * This is the bias signal. The PNG is tone-mapped and 8-bit, so a few-percent energy
 * error — a missing 4π, a clamp eating light, a broken MIS weight — is compressed away
 * by ACES before it reaches the pixels. The MRT read target is FloatType RGBA and holds
 * the untouched radiance.
 */
async function probes() {

	const pixels = await readLinear();

	let sumR = 0, sumG = 0, sumB = 0, sumLum = 0, maxLum = 0, nonFinite = 0;
	const count = pixels.length / 4;

	for ( let i = 0; i < count; i ++ ) {

		const r = pixels[ i * 4 ];
		const g = pixels[ i * 4 + 1 ];
		const b = pixels[ i * 4 + 2 ];

		if ( ! Number.isFinite( r ) || ! Number.isFinite( g ) || ! Number.isFinite( b ) ) {

			nonFinite ++;
			continue;

		}

		sumR += r;
		sumG += g;
		sumB += b;

		// Rec. 709 luminance.
		const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
		sumLum += lum;
		if ( lum > maxLum ) maxLum = lum;

	}

	return {
		meanR: sumR / count,
		meanG: sumG / count,
		meanB: sumB / count,
		meanLuminance: sumLum / count,
		maxLuminance: maxLum,
		nonFinite, // NaN/Inf leaking into the buffer is always a bug
		samples: app.getFrameCount(),
	};

}

/**
 * Switches the real-time denoiser. 'none' | 'nrd' | 'oidn'.
 *
 * Returns the resulting stage enable-state so a suite can assert the strategy actually took
 * effect rather than trusting the call — a typo'd name hits the switch's default branch and
 * silently leaves every denoiser off, which would make the whole suite compare raw against
 * raw and pass forever.
 */
async function setDenoiser( strategy, preset, options = {} ) {

	const dm = app.denoisingManager;

	// The 'oidn' rung is the final pass, which setDenoiserStrategy does not clear, so an earlier
	// 'oidn' rung would stay on underneath nrd — both denoisers at once, which never ships.
	dm.setOIDNEnabled( false );

	if ( strategy === 'oidn' ) {

		// No in-pipeline denoiser: OIDN is a post-process on the finished accumulation buffer.
		dm.setStrategy( 'none' );
		dm.setOIDNQuality( preset || 'high' );
		dm.setOIDNEnabled( true );

		// setOIDNQuality does not await updateQuality, and _setupUNetDenoiser early-returns
		// while a load is in flight — so a tile-cap change applied straight away is dropped and
		// the rung silently measures the previous configuration.
		await settleDenoiser();

		// Applied unconditionally: nothing else resets it, so a capped run would leak its cap into
		// every run after it, other scenes included. The engine's own default keeps the ladder
		// measuring what ships.
		await dm.denoiser.updateConfiguration( { tileSize: options.tileCap ?? defaultOIDNTileCap() } );
		await settleDenoiser();

	} else {

		dm.setStrategy( strategy, preset );

	}

	const s = app.stages;
	return {
		strategy,
		nrd: !! s.nrd?.enabled,
		normalDepth: !! s.normalDepth?.enabled,
		motionVector: !! s.motionVector?.enabled,
		oidn: !! dm.denoiser?.enabled,
	};

}

// The engine's own default cap, snapshotted before any rung overrides it. Not imported: it
// lives in OIDNDenoiser's private MODEL_CONFIG, and hardcoding it here would silently drift.
let _defaultOIDNTileCap = null;

function defaultOIDNTileCap() {

	if ( _defaultOIDNTileCap === null ) {

		_defaultOIDNTileCap = app.denoisingManager?.denoiser?.maxTileSize ?? 1024;

	}

	return _defaultOIDNTileCap;

}

/** Resolves once no UNet load is in flight, so a following config change is not dropped. */
async function settleDenoiser( timeoutMs = 180000 ) {

	const dn = app.denoisingManager?.denoiser;
	if ( ! dn ) return;

	const deadline = performance.now() + timeoutMs;
	while ( ( dn.state.isLoading || ! dn.unet ) && performance.now() < deadline ) {

		await new Promise( ( r ) => setTimeout( r, 30 ) );

	}

}

/**
 * OIDN's network GPU time a denoise at `width`×`height`: every part's layers, by the library's own timestamps
 * (packing and the output pass excluded). Puts the render size and the denoiser back after.
 *
 * @returns {Promise<{ ms: number[], tileSize: number, route: string, model: string, precision: string }>}
 */
async function measureDenoiseGPU( { quality = 'fast', width = 1920, height = 1080, runs = 9 } = {} ) {

	const dm = app.denoisingManager;
	setRenderSize( width, height );

	try {

		await setDenoiser( 'oidn', quality );
		await app.renderFrames( 1, { reset: true } );
		const ms = [];
		// The first run builds the network's pipelines for this size, unprofiled: oidn-webgpu does not
		// set up row strips for a size under a profiled run, so profiling it would time its tiles instead.
		for ( let i = 0; i <= runs; i ++ ) {

			if ( i > 0 && ! dm.denoiser.profileNextDenoise() ) throw new Error( '__bench.measureDenoiseGPU: no timestamp-query' );
			if ( ! await app.runFinalDenoise() ) throw new Error( '__bench.measureDenoiseGPU: the denoise produced no picture' );
			if ( i > 0 ) ms.push( ( await dm.denoiser.getLastDenoiseProfile() ).totalMs );

		}

		const { model, precision } = dm.denoiser.getRuntimeInfo();
		return { ms, tileSize: dm.denoiser.maxTileSize, route: dm.denoiser.lastRoute?.route ?? null, model, precision };

	} finally {

		await setDenoiser( 'none' );
		setRenderSize( RENDER_SIZE.width, RENDER_SIZE.height );

	}

}

/**
 * One render at `width` × `height`, denoised whole (the default cap: 'throughput') and then at `tileCap`
 * ('responsive'): each picture as a PNG data URL with the route it ran, `{ route, parts }`. oidn-webgpu splits
 * only a frame past its first tile (432 px, OIDN's border included), so the corpus size never splits.
 */
async function denoiseWholeAndSplit( { width, height, spp, tileCap } ) {

	const applied = setRenderSize( width, height );
	if ( applied.width !== width || applied.height !== height ) throw new Error( `__bench.denoiseWholeAndSplit: the engine clamped ${width}x${height} to ${applied.width}x${applied.height}` );

	try {

		const runs = [];
		for ( const cap of [ undefined, tileCap ] ) {

			await setDenoiser( 'oidn', 'high', { tileCap: cap } );
			await app.renderFrames( spp, { reset: true } );
			if ( ! ( await awaitDenoise() ).ran ) throw new Error( '__bench.denoiseWholeAndSplit: OIDN did not run' );
			runs.push( { ...app.denoisingManager.denoiser.lastRoute, png: captureDenoisedPNG( { width, height } ) } );

		}

		return { whole: runs[ 0 ], split: runs[ 1 ] };

	} finally {

		await setDenoiser( 'none' );
		setRenderSize( RENDER_SIZE.width, RENDER_SIZE.height );

	}

}

/**
 * Drives the OIDN denoise to completion through the path a render farm uses — runFinalDenoise(),
 * then a 'display' readback — so both stay under test. No-ops when OIDN is off, so the runner can
 * call it unconditionally.
 *
 * @param {number} [timeoutMs]
 */
async function awaitDenoise( timeoutMs = 120000 ) {

	const dn = app.denoisingManager?.denoiser;
	if ( ! dn?.enabled ) return { ran: false };

	let timer;
	const timeout = new Promise( ( _, reject ) => {

		timer = setTimeout( () => reject( new Error( '__bench.awaitDenoise: denoise did not finish' ) ), timeoutMs );

	} );

	try {

		if ( ! await Promise.race( [ app.runFinalDenoise(), timeout ] ) ) {

			throw new Error( `__bench.awaitDenoise: no denoised picture — ${app.issues.at( - 1 )?.message ?? 'no issue recorded'}` );

		}

		const { source } = await Promise.race( [ app.renderToBuffer( { colorSpace: 'linear', source: 'display' } ), timeout ] );
		if ( source !== 'oidn' ) throw new Error( `__bench.awaitDenoise: renderToBuffer read '${source}', not the denoised picture` );

	} finally {

		clearTimeout( timer );

	}

	return { ran: true };

}

/**
 * The denoised image as a PNG data URL. The denoiser hands its result to the pipeline and the
 * Compositor prefers it over the raw render, so the canvas holds the denoised picture — but only
 * once `oidn:output` is actually published, which is asserted rather than assumed: without it this
 * would compare raw against raw for a flat ratio of 1.000 and call it a pass.
 */
function captureDenoisedPNG( expected = RENDER_SIZE ) {

	if ( ! app.pipeline?.context?.getTexture( 'oidn:output' ) ) {

		throw new Error( '__bench.captureDenoisedPNG: no denoised picture published' );

	}

	// getCanvas() re-renders the compositor, which is also what makes a presented WebGPU canvas
	// readable: the copy below has to happen with nothing awaited in between.
	const out = app.getCanvas();
	if ( ! out ) throw new Error( '__bench.captureDenoisedPNG: no canvas' );

	// Still asserted, just not always against RENDER_SIZE: the upscale rung renders its native
	// reference at other sizes. A caller that states the wrong size still catches a stale canvas.
	if ( out.width !== expected.width || out.height !== expected.height ) {

		throw new Error(
			`__bench.captureDenoisedPNG: canvas is ${out.width}x${out.height}, ` +
			`expected ${expected.width}x${expected.height}`
		);

	}

	const scratch = document.createElement( 'canvas' );
	scratch.width = out.width;
	scratch.height = out.height;
	const ctx = scratch.getContext( '2d', { willReadFrequently: true } );
	ctx.drawImage( out, 0, 0 );

	// A canvas that read back empty is transparent and scores a plausible RMSE against a dark
	// reference instead of failing.
	const px = ctx.getImageData( 0, 0, scratch.width, scratch.height ).data;
	let opaque = 0;
	for ( let i = 3; i < px.length; i += 4 ) if ( px[ i ] > 0 ) opaque ++;
	if ( opaque === 0 ) throw new Error( '__bench.captureDenoisedPNG: canvas is blank' );

	return scratch.toDataURL( 'image/png' );

}

/**
 * Non-finite pixel count in whatever the compositor is about to display.
 *
 * `probes()` only sees the path tracer's accumulation buffer, so a denoiser emitting NaN is
 * invisible to it — a `pow(0.0, 0.0)` in a filter weight once produced NaN on ~12 % of pixels
 * with nothing in the suite reacting. HalfFloat targets read back as raw Uint16 bit patterns,
 * so the exponent is tested directly rather than decoding to Number first.
 */
async function denoisedNonFinite() {

	// What the canvas shows, as a 'display' readback reads it: OIDN's or NRD's picture, else the
	// accumulation — under NRD only once it has handed the frame back. Reading NRD's outputTarget
	// threw where NRD had passed every frame through since the raw rung freed it.
	const nrd = app.stages.nrd;
	const samples = app.pipeline.context.getState( 'pathtracer:samples' ) ?? app.stages.pathTracer.frameCount;
	const handedBack = nrd?.enabled && samples + 1 >= nrd.u.handoverFrames.value;
	const want = app.denoisingManager?.denoiser?.enabled ? [ 'oidn' ] : nrd?.enabled ? ( handedBack ? [ 'nrd', 'accumulation' ] : [ 'nrd' ] ) : [ 'accumulation' ];
	const shown = await app.renderToBuffer( { colorSpace: 'linear', source: 'display' } );
	if ( ! want.includes( shown.source ) ) throw new Error( `__bench.denoisedNonFinite: read '${shown.source}', not ${want.join( ' or ' )}` );
	const pixels = shown.data;

	let nonFinite = 0;

	if ( pixels instanceof Uint16Array ) {

		// Half-float: exponent all-ones is Inf (mantissa 0) or NaN (mantissa nonzero).
		for ( let i = 0; i < pixels.length; i ++ ) {

			if ( ( pixels[ i ] & 0x7C00 ) === 0x7C00 ) nonFinite ++;

		}

	} else {

		for ( let i = 0; i < pixels.length; i ++ ) {

			if ( ! Number.isFinite( pixels[ i ] ) ) nonFinite ++;

		}

	}

	return nonFinite;

}

function memory() {

	const info = app.getMemoryInfo();
	return { current: info.current, peak: info.peak, byCategory: { ...info.byCategory } };

}

function resetPeakMemory() {

	const tracker = app.vram;
	if ( ! tracker ) return false;

	tracker.measure(); // resetPeak() drops peak to the LAST measured value, so measure first
	tracker.resetPeak();
	return true;

}

/**
 * Switches between reproducible mode (image comparison) and production-dispatch mode
 * (performance measurement).
 *
 * Perf must NOT run with the dispatch heuristics pinned: `_useDynamicDispatch` and the
 * per-bounce early exit are real shipping behaviour, and measuring with them disabled
 * hides any regression confined to them. Image comparison must run with them pinned,
 * because they consume async readbacks and destroy reproducibility.
 *
 * @param {boolean} enabled - true for perf measurement, false for image comparison
 * @returns {boolean} whether output is currently bit-reproducible
 */
function setPerfMode( enabled ) {

	perfModeEnabled = !! enabled;
	app.setDeterministicMode( true, { pinDispatch: ! perfModeEnabled } );
	return app.isDeterministic;

}

function applyExposureMode() {

	app.stages.autoExposure?.setEnabled( exposureMode !== 'off' );
	app.setLocalExposure?.( exposureMode === 'auto+local' );

}

/** Auto exposure, and local exposure with it, for `bench exposure`. Display only: the linear images are unchanged. */
function setExposureMode( mode ) {

	exposureMode = mode;
	applyExposureMode();
	return exposureMode;

}

async function unload() {

	disposeUpscaler();
	app.unloadScene();
	app.stopAnimation();
	currentScene = null;

}

// ── App lifecycle (create/dispose retention) ──────────────────────

/**
 * One throwaway PathTracerApp per cycle, on its own canvas, kept only as a WeakRef.
 *
 * Deliberately NOT the booted app's canvas: the constructor disposes whatever app already owns
 * the canvas it is handed, so reusing it would tear down the harness on the first cycle.
 */
const lifecycleRefs = [];
let lifecycleCanvas = null;

/**
 * Creates an app, builds a scene in it, renders, disposes it. The instance is retained only
 * through a WeakRef, so anything still holding it after a forced GC is a leak.
 *
 * @param {string} sceneId
 * @param {number} [spp] - samples per cycle; enough to force lazily-allocated stage resources
 * @returns {Promise<{totalMs: number}>}
 */
async function appLifecycleCycle( sceneId, spp = 1 ) {

	const spec = getScene( sceneId );

	if ( ! lifecycleCanvas ) {

		lifecycleCanvas = document.createElement( 'canvas' );
		lifecycleCanvas.style.position = 'absolute';
		lifecycleCanvas.style.left = '-9999px';
		document.body.appendChild( lifecycleCanvas );

	}

	const startedAt = performance.now();

	// Same construction path as boot(), so the leak gate covers what a farm actually runs.
	const throwaway = await openHeadless( {
		canvas: lifecycleCanvas,
		width: RENDER_SIZE.width,
		height: RENDER_SIZE.height,
		strict: false,
		deterministic: true,
		settings: { ...session.settingsFloor(), ...BASE_SETTINGS, ...spec.settings },
	} );

	await spec.build( throwaway );
	throwaway.setDeterministicMode( true );
	await throwaway.renderFrames( spp );

	lifecycleRefs.push( new WeakRef( throwaway ) );
	throwaway.dispose();

	return { totalMs: performance.now() - startedAt };

}

/**
 * How many disposed apps are still strongly reachable. Read AFTER the runner forces a
 * collection over CDP — the page cannot trigger one itself.
 */
function appLifecycleLive() {

	return {
		total: lifecycleRefs.length,
		alive: lifecycleRefs.filter( ( ref ) => ref.deref() !== undefined ).length,
	};

}

/**
 * Post-GC reachable bytes for this realm, INCLUDING ArrayBuffer backing stores.
 *
 * The metric the create/dispose gate needs: `Runtime.getHeapUsage` excludes backing stores, and
 * the bytes a retained app holds are almost entirely typed arrays (material texture arrays,
 * triangle and BVH buffers) — so heap counters read flat while hundreds of MiB accumulate.
 * Requires cross-origin isolation, which the dev server's COOP/COEP headers provide.
 *
 * @returns {Promise<?{bytes: number}>} null if unavailable
 */
async function measureRealmMemory() {

	if ( ! globalThis.crossOriginIsolated || ! performance.measureUserAgentSpecificMemory ) return null;

	const { bytes } = await performance.measureUserAgentSpecificMemory();
	return { bytes };

}

const ready = boot();

globalThis.__bench = {
	ready,
	// Explicit field list — `build` is a function and cannot cross the CDP boundary, so the
	// whole spec cannot be returned. Any new field a runner gates on must be added here or it
	// arrives undefined and the gate silently does not run.
	scenes: () => SCENES.map( ( s ) => ( {
		id: s.id, covers: s.covers, spp: s.spp, truthSpp: s.truthSpp,
		furnaceRadiance: s.furnaceRadiance, truthSettings: s.truthSettings,
		integrator: s.settings?.integrator ?? 'path',
	} ) ),
	fingerprint,
	loadScene,
	workload,
	render,
	measureWallPerSample,
	measureKernelGPU,
	setRenderSize,
	setShippingHeuristics,
	renderFreezeArm,
	renderLockstep,
	loadModelScene,
	profileModelLoad,
	setSettings,
	setSortMaterials,
	setSceneConfig,
	rebuildKernels,
	setPerfMode,
	setExposureMode,
	setDenoiser,
	measureDenoiseGPU,
	denoiseWholeAndSplit,
	awaitDenoise,
	upscaleRender,
	disposeUpscaler,
	toneMapParity,
	captureDenoisedPNG,
	denoisedNonFinite,
	shaderDiagnostics,
	bindingFindings: () => getBindingAuditFindings(),
	clearBindingFindings: () => clearBindingAuditFindings(),
	isDeterministic: () => app.isDeterministic,
	capturePNG,
	probes,
	snapshotReference,
	rmseVsReference,
	memory,
	resetPeakMemory,
	issues: () => app.issues,
	adapter: () => app.adapterInfo,
	unload,
	appLifecycleCycle,
	appLifecycleLive,
	measureRealmMemory,
	gpuTimings: () => app.getGPUTimings(),
	frameCount: () => app.getFrameCount(),
	statistics: () => app.getStatistics(),
	// Adaptive-sampling telemetry: how many pixels the sparse tiers actually traced. Sourced from an
	// async counter readback, so it lags a frame or two and reads 0 until one lands — for anything
	// per-frame, read the counters buffer through __app instead.
	convergenceStats: () => app.getConvergenceStats(),
	// Escape hatch for ad-hoc diagnostics that need engine internals the typed API does not expose.
	// Suites should use the methods above; this is deliberately not part of the runner wrapper.
	__app: () => app,
};

ready.catch( ( error ) => {

	globalThis.__benchBootError = String( error?.stack || error );

} );
