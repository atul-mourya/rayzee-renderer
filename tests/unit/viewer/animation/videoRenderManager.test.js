import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock engine dependencies
vi.mock( 'three', () => ( {} ) );
vi.mock( '@/core/RayzeeRenderer.js', () => ( { takeFrameStep: vi.fn() } ) );

vi.mock( '@/core/EngineEvents.js', () => ( {
	EngineEvents: {
		DENOISING_END: 'engine:denoisingEnd',
		VIDEO_RENDER_PROGRESS: 'engine:videoRenderProgress',
		VIDEO_RENDER_COMPLETE: 'engine:videoRenderComplete',
	},
} ) );

vi.mock( '@/core/EngineDefaults.js', async ( importOriginal ) => ( {
	...( await importOriginal() ),
	PRODUCTION_RENDER_CONFIG: { maxSamples: 30 },
} ) );

vi.mock( '@/core/EngineEvents.js', async importOriginal => ( { ...await importOriginal(), updateStats: vi.fn() } ) );
vi.mock( '@/core/pipeline/CompletionTracker.js', async importOriginal => ( { ...await importOriginal(), getDisplaySamples: vi.fn( () => 1 ) } ) );

const { VideoRenderManager } = await import( '@/core/viewer/animation/VideoRenderManager.js' );
const { modePresetSettings } = await import( '@/core/EngineDefaults.js' );

// Every setting a mode preset owns, each with a distinct value and alternating provenance, and
// the limit mode the export pins.
const SAVED_SETTINGS = {
	...Object.fromEntries( Object.keys( modePresetSettings( {} ) ).map(
		( key, i ) => [ key, { value: `saved-${key}`, source: i % 2 ? 'host' : 'mode-preset' } ]
	) ),
	renderLimitMode: { value: 'timeOnly', source: 'host' },
};

function createMockApp( { clipDuration = 2.0, framesTillComplete = 3 } = {} ) {

	let frameCount = 0;

	return {
		cameraManager: {
			camera: { updateMatrixWorld: vi.fn() },
			controls: { enabled: true },
		},
		animationManager: {
			hasAnimations: true,
			clips: [ { index: 0, name: 'Walk', duration: clipDuration } ],
			seekTo: vi.fn( () => new Float32Array( 9 ) ),
			applyPlaced: vi.fn(),
			stop: vi.fn(),
		},
		stages: {
			pathTracer: {
				isReady: true,
				get isComplete() {

					return frameCount >= framesTillComplete;

				},
				set isComplete( v ) {},
				readbackWait: () => null,
				get frameCount() {

					return frameCount;

				},
				renderMode: { value: 0 },
				updateCompletionThreshold: vi.fn(),
				setUniform: vi.fn(),
			},
			display: { render: vi.fn() },
		},
		pipeline: {
			context: {},
			compileWait: () => null,
			render: vi.fn( () => {

				frameCount ++;

			} ),
			reset: vi.fn(),
		},
		settings: {
			getEffective: vi.fn( () => ( { ...SAVED_SETTINGS, exposure: { value: 2, source: 'host' } } ) ),
			set: vi.fn(),
			setMany: vi.fn(),
		},
		denoisingManager: {
			denoiser: { enabled: false, quality: 'fast', updateQuality: vi.fn() },
			// The two decisions the manager owns; `denoiser.enabled` is only their union.
			finalDenoise: false,
			oidnQuality: 'fast',
			applyOIDNEnabled: vi.fn(),
			applyOIDNQuality: vi.fn(),
			setCadenceSuspended: vi.fn(),
			abort: vi.fn(),
			upscaler: { abort: vi.fn() },
		},
		renderer: { domElement: { style: {} } },
		pauseRendering: false,
		needsReset: false,
		configureForMode: vi.fn(),
		stopAnimation: vi.fn(),
		wake: vi.fn(),
		reset: vi.fn( () => {

			frameCount = 0;

		} ),
		refitBVH: vi.fn( async () => {

			frameCount = 0;

		} ),
		setRenderMode: vi.fn(),
		getCanvas: vi.fn( () => {

			// Return a minimal object that createImageBitmap can't actually use,
			// but we mock createImageBitmap globally
			return { width: 100, height: 100 };

		} ),
		addEventListener: vi.fn(),
		removeEventListener: vi.fn(),
		dispatchEvent: vi.fn(),
	};

}

// Mock createImageBitmap globally
globalThis.createImageBitmap = vi.fn( async () => ( { close: vi.fn() } ) );

describe( 'VideoRenderManager', () => {

	let manager;
	let app;

	beforeEach( () => {

		vi.clearAllMocks();
		app = createMockApp( { clipDuration: 1.0, framesTillComplete: 2 } );
		manager = new VideoRenderManager( app );

	} );

	describe( 'constructor', () => {

		it( 'initializes with idle state', () => {

			expect( manager.isRendering ).toBe( false );

		} );

	} );

	describe( 'renderAnimation', () => {

		it( 'calls onComplete with false when no animations', async () => {

			app.animationManager.hasAnimations = false;
			const onComplete = vi.fn();
			await manager.renderAnimation( { onComplete } );
			expect( onComplete ).toHaveBeenCalledWith( false );

		} );

		it( 'calls onComplete with false for invalid clip index', async () => {

			const onComplete = vi.fn();
			await manager.renderAnimation( { clipIndex: 99, onComplete } );
			expect( onComplete ).toHaveBeenCalledWith( false );

		} );

		it( 'configures engine for production render mode', async () => {

			await manager.renderAnimation( { fps: 30, totalFrames: 1 } );
			expect( app.configureForMode ).toHaveBeenCalledWith( 'production' );

		} );

		// This loop never checks the deadline, and 'timeOnly' lifts the sample ceiling: left as it
		// was, no frame would ever finish.
		it( 'renders each frame to its sample count, whatever the limit mode', async () => {

			await manager.renderAnimation( { fps: 30, totalFrames: 1, samplesPerFrame: 12 } );
			expect( app.settings.setMany ).toHaveBeenCalledWith(
				{ maxSamples: 12, renderLimitMode: 'frames' }, { silent: true, reset: false }
			);

		} );

		it( 'stops rAF loop before rendering', async () => {

			await manager.renderAnimation( { fps: 30, totalFrames: 1 } );
			expect( app.stopAnimation ).toHaveBeenCalled();

		} );

		it( 'disables controls during render', async () => {

			await manager.renderAnimation( { fps: 30, totalFrames: 1 } );
			// Controls are disabled during render, then restored
			expect( app.cameraManager.controls.enabled ).toBe( true ); // restored after

		} );

		it( 'seeks animation to correct time per frame', async () => {

			await manager.renderAnimation( { fps: 10, speed: 1, totalFrames: 3 } );
			expect( app.animationManager.seekTo ).toHaveBeenCalledTimes( 3 );
			expect( app.animationManager.seekTo ).toHaveBeenNthCalledWith( 1, 0, 0 );
			expect( app.animationManager.seekTo ).toHaveBeenNthCalledWith( 2, 0.1, 0 );
			expect( app.animationManager.seekTo ).toHaveBeenNthCalledWith( 3, 0.2, 0 );

			// Meshes the pose only moved follow each frame's refit, so they land with the deformed ones.
			const refits = app.refitBVH.mock.invocationCallOrder, placed = app.animationManager.applyPlaced.mock.invocationCallOrder;
			expect( placed ).toHaveLength( 3 );
			expect( placed.every( ( at, i ) => at > refits[ i ] && ( i === 2 || at < refits[ i + 1 ] ) ) ).toBe( true );
			expect( app.animationManager.applyPlaced.mock.calls.map( c => c[ 0 ] ) ).toEqual( app.animationManager.seekTo.mock.results.map( r => r.value ) );

		} );

		it( 'applies speed multiplier to animation time', async () => {

			await manager.renderAnimation( { fps: 10, speed: 2, totalFrames: 2 } );
			expect( app.animationManager.seekTo ).toHaveBeenNthCalledWith( 1, 0, 0 );
			expect( app.animationManager.seekTo ).toHaveBeenNthCalledWith( 2, 0.2, 0 );

		} );

		it( 'calls onFrame with bitmap for each frame', async () => {

			const onFrame = vi.fn();
			await manager.renderAnimation( { fps: 30, totalFrames: 2, onFrame } );
			expect( onFrame ).toHaveBeenCalledTimes( 2 );

		} );

		it( 'denoises each frame with the ones before it, and lets the window go after', async () => {

			const dm = app.denoisingManager;
			dm.finalDenoise = true;
			dm.beginFrameWindow = vi.fn( () => true );
			dm.stepFrameWindow = vi.fn();
			dm.endFrameWindow = vi.fn();
			let onEnd = null;
			app.addEventListener = vi.fn( ( type, fn ) => {

				if ( type === 'engine:denoisingEnd' ) onEnd = fn;

			} );
			dm.onRenderComplete = vi.fn( () => onEnd?.() );

			await manager.renderAnimation( { fps: 30, totalFrames: 2 } );
			expect( dm.beginFrameWindow ).toHaveBeenCalledTimes( 1 );
			expect( dm.stepFrameWindow ).toHaveBeenCalledTimes( 2 );
			expect( dm.endFrameWindow ).toHaveBeenCalledTimes( 1 );

			await manager.renderAnimation( { fps: 30, totalFrames: 1, temporalDenoise: false } );
			expect( dm.beginFrameWindow ).toHaveBeenCalledTimes( 1 );
			expect( dm.stepFrameWindow ).toHaveBeenCalledTimes( 2 );

		} );

		it( 'reports progress via onProgress', async () => {

			const onProgress = vi.fn();
			await manager.renderAnimation( { fps: 30, totalFrames: 2, onProgress } );
			expect( onProgress ).toHaveBeenCalledTimes( 2 );
			expect( onProgress ).toHaveBeenLastCalledWith( {
				frame: 2,
				totalFrames: 2,
				percent: 100,
			} );

		} );

		it( 'calls onComplete with true on success', async () => {

			const onComplete = vi.fn();
			await manager.renderAnimation( { fps: 30, totalFrames: 1, onComplete } );
			expect( onComplete ).toHaveBeenCalledWith( true );

		} );

		it( 'restores engine state after render', async () => {

			await manager.renderAnimation( { fps: 30, totalFrames: 1 } );
			const calls = app.settings.set.mock.calls;
			const restored = Object.fromEntries( calls.map( ( [ key, value, { source } ] ) => [ key, { value, source } ] ) );
			expect( restored ).toEqual( SAVED_SETTINGS );
			expect( restored ).toHaveProperty( 'useAdaptiveSampling' );
			expect( restored ).toHaveProperty( 'usePixelFreeze' );
			expect( restored.renderLimitMode ).toEqual( { value: 'timeOnly', source: 'host' } );
			expect( calls.every( ( [ , , opts ] ) => opts.silent === true && opts.reset === false ) ).toBe( true );
			expect( app.wake ).toHaveBeenCalled();

		} );

	} );

	describe( 'auto exposure', () => {

		it( 'notes each frame\'s view before it accumulates, and puts the final render\'s hold back', async () => {

			const order = [];
			app.stages.autoExposure = { enabled: true, instant: false, holdSamples: 0, meter: vi.fn( async () => order.push( 'meter' ) ), advance: vi.fn() };
			app._noteExposureView = vi.fn( () => order.push( 'view' ) );
			app._presentDisplay = vi.fn();
			app.configureForMode = vi.fn( () => {

				app.stages.autoExposure.holdSamples = 8;

			} );
			const render = app.pipeline.render;
			app.pipeline.render = () => {

				if ( order.at( - 1 ) !== 'trace' ) order.push( 'trace' );
				render();

			};

			await manager.renderAnimation( { fps: 30, totalFrames: 2 } );

			// A reading taken while the frame accumulates belongs to its own view, not the last one.
			expect( order ).toEqual( [ 'view', 'trace', 'meter', 'view', 'trace', 'meter' ] );
			expect( app.stages.autoExposure.holdSamples ).toBe( 0 );

		} );

	} );

	describe( 'cancel', () => {

		it( 'stops rendering on cancel', async () => {

			const onComplete = vi.fn();

			// Make accumulation slow enough to cancel
			app = createMockApp( { clipDuration: 10, framesTillComplete: 1000 } );
			manager = new VideoRenderManager( app );

			const renderPromise = manager.renderAnimation( { fps: 30, totalFrames: 5, onComplete } );

			// Cancel after a tick
			await new Promise( r => setTimeout( r, 10 ) );
			manager.cancel();

			await renderPromise;
			expect( onComplete ).toHaveBeenCalledWith( false );

		} );

	} );

	describe( 'totalFrames calculation', () => {

		it( 'computes frames from clip duration and fps', async () => {

			const onProgress = vi.fn();
			// clip duration = 1.0s, speed = 1, fps = 10 → 10 frames
			await manager.renderAnimation( { fps: 10, speed: 1, onProgress } );
			expect( onProgress ).toHaveBeenCalledTimes( 10 );

		} );

		it( 'accounts for speed in frame count', async () => {

			const onProgress = vi.fn();
			// clip duration = 1.0s, speed = 2, fps = 10 → 5 frames
			await manager.renderAnimation( { fps: 10, speed: 2, onProgress } );
			expect( onProgress ).toHaveBeenCalledTimes( 5 );

		} );

		it( 'uses totalFrames override when provided', async () => {

			const onProgress = vi.fn();
			await manager.renderAnimation( { fps: 10, totalFrames: 3, onProgress } );
			expect( onProgress ).toHaveBeenCalledTimes( 3 );

		} );

	} );

	describe( 'timeline', () => {

		// three is mocked out here, so the view is a stand-in that only copies a value around.
		const vec = ( v ) => ( { v, clone() {

			return vec( this.v );

		}, copy( o ) {

			this.v = o.v; return this;

		} } );

		const withTimeline = ( duration = 0.3 ) => {

			const view = { position: 'start' };
			Object.assign( app.cameraManager, {
				camera: { position: vec( 'start' ), updateMatrixWorld: vi.fn() },
				captureView: vi.fn( () => view ),
				applyPose: vi.fn( pose => app.cameraManager.camera.position.copy( { v: pose.position } ) ),
				resetAutoFocus: vi.fn(),
				updateAutoFocus: vi.fn(),
			} );
			const effective = app.settings.getEffective();
			app.settings.getEffective = vi.fn( () => ( { ...effective, focusDistance: { value: 3, source: 'host' } } ) );
			return {
				animates: true,
				duration,
				seek: vi.fn( time => {

					app.cameraManager.camera.position.copy( { v: time } );
					return true;

				} ),
				settled: vi.fn( async () => false ),
			};

		};

		it( 'plays the keyframes through a still scene, frame by frame in video time', async () => {

			app.animationManager.hasAnimations = false;
			const timeline = withTimeline( 0.3 );
			const onComplete = vi.fn();

			await manager.renderAnimation( { fps: 10, timeline, onComplete } );

			expect( timeline.seek.mock.calls.map( ( [ t ] ) => + t.toFixed( 6 ) ) ).toEqual( [ 0, 0.1, 0.2 ] );
			expect( app.cameraManager.updateAutoFocus ).toHaveBeenCalledTimes( 3 );
			expect( app.animationManager.seekTo ).not.toHaveBeenCalled();
			expect( onComplete ).toHaveBeenCalledWith( true );

		} );

		it( 'needs keyframes that move, without a clip', async () => {

			app.animationManager.hasAnimations = false;
			const timeline = { ...withTimeline(), animates: false };
			const onComplete = vi.fn();

			await manager.renderAnimation( { fps: 10, timeline, onComplete } );

			expect( onComplete ).toHaveBeenCalledWith( false );

		} );

		it( 'seeks the timeline after the clip, so its camera wins over a followed one', async () => {

			const timeline = withTimeline();
			const order = [];
			app.animationManager.seekTo.mockImplementation( () => void order.push( 'clip' ) );
			timeline.seek.mockImplementation( () => order.push( 'timeline' ) > 0 );

			await manager.renderAnimation( { fps: 10, timeline, totalFrames: 2 } );

			expect( order ).toEqual( [ 'clip', 'timeline', 'clip', 'timeline' ] );
			// The scene's sequences went with the clip.
			expect( timeline.seek.mock.calls.map( ( [ , sequences ] ) => sequences ) ).toEqual( [ false, false ] );

		} );

		it( 'waits for the frames a clip took the sequences to, with no timeline asked for', async () => {

			app.timeline = withTimeline();
			await manager.renderAnimation( { fps: 10, totalFrames: 2 } );
			expect( app.timeline.settled ).toHaveBeenCalledTimes( 2 );
			expect( app.timeline.seek ).not.toHaveBeenCalled();

		} );

		it( 'puts the view back afterwards', async () => {

			app.animationManager.hasAnimations = false;
			const timeline = withTimeline( 0.2 );

			await manager.renderAnimation( { fps: 10, timeline } );

			expect( app.cameraManager.camera.position.v ).toBe( 'start' );
			expect( app.settings.set ).toHaveBeenCalledWith( 'focusDistance', 3, expect.objectContaining( { reset: false, source: 'host' } ) );

		} );

	} );

} );
