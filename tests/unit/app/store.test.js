import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PerspectiveCamera, Vector3, Box3 } from 'three';

// Stub browser APIs that Zustand/store.js may reference. localStorage is required: without
// it the store import throws and the `catch { store = null }` below silently skips every test.
globalThis.window = globalThis.window || {};
const _ls = new Map();
globalThis.localStorage = globalThis.localStorage || {
	getItem: k => _ls.get( k ) ?? null,
	setItem: ( k, v ) => _ls.set( k, String( v ) ),
	removeItem: k => _ls.delete( k ),
	clear: () => _ls.clear(),
};
globalThis.window.localStorage = globalThis.localStorage;
globalThis.matchMedia = globalThis.matchMedia
	|| ( () => ( { matches: false, addEventListener() {}, removeEventListener() {} } ) );

// Mock appProxy before store imports it (top-level only)
vi.mock( '@/lib/appProxy.js', () => {

	let _app = null;
	return {
		getApp: () => _app,
		setApp: ( app ) => {

			_app = app;

		},
		subscribeApp: vi.fn( () => () => {} ),
		__setMockApp: ( app ) => {

			_app = app;

		},
	};

} );

// We'll dynamically import the store to avoid static import issues
let store;

beforeEach( async () => {

	try {

		store = await import( '@/store' );

	} catch ( error ) {

		// Loud on purpose: a silent null here turns every test in this file into a no-op.
		throw new Error( `store.js failed to import — tests would silently pass: ${error.message}` );

	}

} );

describe( 'Store', () => {

	it( 'module loads without error', () => {

		// If store imported, it should be an object with exports
		// If it failed, we skip
		if ( ! store ) {

			expect( true ).toBe( true ); // skip
			return;

		}

		expect( store ).toBeDefined();

	} );

} );

describe( 'bounce-loop settings unwrap the Slider array', () => {

	// PathTracer sums these three into loopBound. A raw [n] from Slider.onValueChange makes
	// that sum string-concatenate ( [20] + 5 + 8 === '2058' ), and the bounce loop then runs
	// to 2058 on any frame the survivor curve can't early-exit — which hangs the tab.
	const CASES = [
		[ 'handleBouncesChange', 'maxBounces', 20 ],
		[ 'handleTransmissiveBouncesChange', 'transmissiveBounces', 7 ],
		[ 'handleMaxSubsurfaceStepsChange', 'maxSubsurfaceSteps', 32 ],
	];

	for ( const [ handler, key, value ] of CASES ) {

		it( `${handler} forwards a number, not an array`, async () => {

			if ( ! store ) return;

			const set = vi.fn();
			const proxy = await import( '@/lib/appProxy.js' );
			proxy.__setMockApp( { settings: { set }, reset: vi.fn() } );

			store.usePathTracerStore.getState()[ handler ]( [ value ] );

			expect( set ).toHaveBeenCalledWith( key, value );
			const forwarded = set.mock.calls.at( - 1 )[ 1 ];
			expect( typeof forwarded ).toBe( 'number' );
			// The actual failure mode: a non-number turns the loopBound sum into a string.
			expect( typeof ( forwarded + 5 + 8 ) ).toBe( 'number' );

		} );

	}

} );

describe( 'NRD denoiser handlers', () => {

	// The preset handler reads back what the engine resolved rather than restating the table.
	// The strategy setters remember what they were given, as the engine reports it back.
	const mockApp = ( nrdSettings = {} ) => ( {
		denoisingManager: {
			denoiserStrategy: 'none',
			setNRDParams: vi.fn(),
			setNRDDebugMode: vi.fn(),
			applyNRDPreset: vi.fn(),
			setStrategy: vi.fn( function ( s ) {

				this.denoiserStrategy = s;

			} ),
			setDenoiserStrategy: vi.fn( function ( s ) {

				this.denoiserStrategy = s;

			} ),
			setAutoExposureParams: vi.fn(),
			setAutoExposure: vi.fn(),
		},
		stages: { nrd: { settings: nrdSettings } },
		reset: vi.fn(),
		settings: { set: vi.fn() },
	} );

	// Slider hands its callbacks a [value]; the engine setters compare and store raw numbers, so an
	// array reaches the shader as NaN or a string.
	const SLIDERS = [
		[ 'handleNrdMaxAccumulatedFrameNumChange', 'maxAccumulatedFrameNum', 'nrdMaxAccumulatedFrameNum', 24 ],
		[ 'handleNrdMaxBlurRadiusChange', 'maxBlurRadius', 'nrdMaxBlurRadius', 12 ],
		[ 'handleNrdPrepassBlurRadiusChange', 'prepassBlurRadius', 'nrdPrepassBlurRadius', 40 ],
	];

	for ( const [ handler, engineKey, stateKey, value ] of SLIDERS ) {

		it( `${handler} forwards a number, not an array`, async () => {

			if ( ! store ) return;

			const app = mockApp();
			( await import( '@/lib/appProxy.js' ) ).__setMockApp( app );

			store.usePathTracerStore.getState()[ handler ]( [ value ] );

			expect( app.denoisingManager.setNRDParams ).toHaveBeenCalledWith( { [ engineKey ]: value } );
			expect( store.usePathTracerStore.getState()[ stateKey ] ).toBe( value );

		} );

	}

	it( 'the quality preset rewrites the slider state so the UI matches the engine', async () => {

		if ( ! store ) return;

		const { NRD_QUALITY_PRESETS, NRD_DEFAULTS } = await import( '@/Constants' );
		const resolved = { ...NRD_DEFAULTS, ...NRD_QUALITY_PRESETS.high };
		const app = mockApp( resolved );
		( await import( '@/lib/appProxy.js' ) ).__setMockApp( app );

		store.usePathTracerStore.getState().handleNrdQualityPresetChange( 'high' );

		expect( app.denoisingManager.applyNRDPreset ).toHaveBeenCalledWith( 'high' );
		const state = store.usePathTracerStore.getState();
		expect( state.nrdQualityPreset ).toBe( 'high' );
		expect( state.nrdMaxBlurRadius ).toBe( resolved.maxBlurRadius );
		expect( state.nrdMaxAccumulatedFrameNum ).toBe( resolved.maxAccumulatedFrameNum );
		// 'medium' states no deltas, so this only reads right if the engine resolved the defaults.
		expect( state.nrdAntiFirefly ).toBe( resolved.enableAntiFirefly );

	} );

	it( 'the strategy switch passes the NRD preset', async () => {

		if ( ! store ) return;

		const app = mockApp();
		( await import( '@/lib/appProxy.js' ) ).__setMockApp( app );

		store.usePathTracerStore.setState( { nrdQualityPreset: 'low' } );
		store.usePathTracerStore.getState().handleDenoiserStrategyChange( 'nrd' );

		expect( app.denoisingManager.setStrategy ).toHaveBeenCalledWith( 'nrd', 'low' );

		// In a panorama the engine runs OIDN instead, and the panel shows what runs.
		app.denoisingManager.setStrategy.mockImplementationOnce( function () {

			this.denoiserStrategy = 'oidn';

		} );
		store.usePathTracerStore.getState().handleDenoiserStrategyChange( 'nrd' );
		expect( store.usePathTracerStore.getState().denoiserStrategy ).toBe( 'oidn' );

	} );

	it( 'puts the panel\'s denoiser on the engine, and a removed one becomes the default', async () => {

		if ( ! store ) return;

		const { DEFAULT_STATE } = await import( '@/Constants' );
		expect( DEFAULT_STATE.denoiserStrategy ).toBe( 'oidn' );

		const app = mockApp();
		( await import( '@/lib/appProxy.js' ) ).__setMockApp( app );

		store.usePathTracerStore.setState( {
			denoiserStrategy: 'nrd', nrdQualityPreset: 'high', nrdMaxBlurRadius: 12, nrdMaxAccumulatedFrameNum: 20,
			nrdPrepassBlurRadius: 5, nrdAntiFirefly: false, nrdDebugMode: 2,
		} );
		store.usePathTracerStore.getState().applyPanelToEngine();
		expect( app.denoisingManager.setDenoiserStrategy ).toHaveBeenLastCalledWith( 'nrd', 'high' );
		// The sliders as restored, not the preset's values.
		expect( app.denoisingManager.setNRDParams ).toHaveBeenLastCalledWith( {
			maxAccumulatedFrameNum: 20, maxBlurRadius: 12, prepassBlurRadius: 5, enableAntiFirefly: false,
		} );
		expect( app.denoisingManager.setNRDDebugMode ).toHaveBeenLastCalledWith( 2 );

		store.usePathTracerStore.setState( { denoiserStrategy: 'asvgf' } );
		store.usePathTracerStore.getState().applyPanelToEngine();
		expect( store.usePathTracerStore.getState().denoiserStrategy ).toBe( 'oidn' );
		expect( app.denoisingManager.setDenoiserStrategy ).toHaveBeenLastCalledWith( 'oidn', 'high' );

	} );

	it( 'the debug mode reaches the engine as an int', async () => {

		if ( ! store ) return;

		const app = mockApp();
		( await import( '@/lib/appProxy.js' ) ).__setMockApp( app );

		store.usePathTracerStore.getState().handleNrdDebugModeChange( '3' );

		expect( app.denoisingManager.setNRDDebugMode ).toHaveBeenCalledWith( 3 );
		expect( store.usePathTracerStore.getState().nrdDebugMode ).toBe( 3 );

	} );

} );

describe( 'depth-of-field presets and subject size', () => {

	const MODEL_SIZE = 3.18;

	const mockApp = ( { focus = 2 } = {} ) => {

		const camera = new PerspectiveCamera( 55, 1, 0.1, 100 );
		camera.position.set( 0, 0, 4 );
		const values = { focusDistance: focus, unitsPerMetre: 1 };
		return {
			cameraManager: { active: camera, controls: { target: new Vector3(), update: vi.fn() }, walkControls: { speed: 0.4 } },
			assetLoader: { getSceneSize: () => new Vector3( 1.5, MODEL_SIZE, 2.3 ) },
			settings: {
				get: k => values[ k ],
				set: vi.fn( ( k, v ) => ( values[ k ] = v ) ),
				setMany: vi.fn( u => Object.assign( values, u ) ),
			},
			reset: vi.fn(),
			values,
		};

	};

	const withApp = async ( options, state = {} ) => {

		const app = mockApp( options );
		( await import( '@/lib/appProxy.js' ) ).__setMockApp( app );
		store.useCameraStore.setState( { autoFocusMode: 'manual', fov: 55, modelDimensions: [ 1.5, MODEL_SIZE, 2.3 ], unitsPerMetre: 1, ...state } );
		return app;

	};

	const cameraStore = () => store.useCameraStore.getState();

	it( 'starts on Custom, so the first pick of any preset applies it', () => {

		expect( store.useCameraStore.getInitialState().activePreset ).toBe( 'custom' );

	} );

	it( 'changes only the lens: the camera, its field of view and a manual focus stay put', async () => {

		const app = await withApp( { focus: 2 } );
		cameraStore().handlePresetChange( 'cinematic' );

		const camera = app.cameraManager.active;
		expect( camera.fov ).toBe( 55 );
		expect( camera.position.toArray() ).toEqual( [ 0, 0, 4 ] );
		expect( app.values.focusDistance ).toBe( 2 );
		expect( cameraStore().fov ).toBe( 55 );
		expect( app.settings.setMany.mock.calls.at( - 1 )[ 0 ] ).toEqual( { dofBlur: 0.13, aperture: 1.4, focalLength: 200, apertureScale: 1.0, anamorphicRatio: 1.5 } );

	} );

	it( 'takes the blur slider as a percentage and marks the look custom', async () => {

		const app = await withApp( {}, { activePreset: 'portrait' } );
		cameraStore().handleDofBlurChange( 6 );

		expect( app.values.dofBlur ).toBeCloseTo( 0.06, 9 );
		expect( cameraStore().activePreset ).toBe( 'custom' );

	} );

	it( 'switches between Simple and Pro, and remembers the choice', async () => {

		const app = await withApp();
		cameraStore().handleDofModeChange( 'physical' );

		expect( app.values.dofMode ).toBe( 'physical' );
		expect( cameraStore().dofMode ).toBe( 'physical' );
		expect( localStorage.getItem( 'rayzee-dof-mode' ) ).toBe( 'physical' );

		cameraStore().handleDofModeChange( 'look' );
		expect( localStorage.getItem( 'rayzee-dof-mode' ) ).toBe( 'look' );

	} );

	it( 'keeps Simple or Pro when switching cameras', async () => {

		await withApp( {}, { dofMode: 'physical' } );
		cameraStore().applyCameraEffects( { dofMode: 'look', dofBlur: 0.02 } );

		expect( cameraStore().dofMode ).toBe( 'physical' );
		expect( cameraStore().dofBlur ).toBe( 0.02 );

	} );

	it( 'takes a typed real size as the scale between scene units and metres', async () => {

		const app = await withApp();
		cameraStore().handleSubjectSizeChange( 0.04 );

		expect( app.values.unitsPerMetre ).toBeCloseTo( MODEL_SIZE / 0.04, 9 );
		expect( cameraStore().unitsPerMetre ).toBeCloseTo( MODEL_SIZE / 0.04, 9 );

	} );

	it( 'ignores a size that is not positive', async () => {

		const app = await withApp();
		cameraStore().handleSubjectSizeChange( 0 );
		cameraStore().handleSubjectSizeChange( NaN );

		expect( app.values.unitsPerMetre ).toBe( 1 );

	} );

	it( 'reads the new model\'s size and walk speed, and goes back to its file units on load', async () => {

		const app = await withApp( {}, { modelDimensions: [ 1, 1, 1 ], unitsPerMetre: 40 } );
		cameraStore().syncModelSize( { resetUnits: true } );

		expect( cameraStore().modelDimensions ).toEqual( [ 1.5, MODEL_SIZE, 2.3 ] );
		expect( cameraStore().unitsPerMetre ).toBe( 1 );
		expect( app.values.unitsPerMetre ).toBe( 1 );
		expect( [ cameraStore().walkSpeed, cameraStore().walkSpeedFitted ] ).toEqual( [ 0.4, 0.4 ] );

	} );

	it( 'keeps a typed size through a rebuild that is not a new model', async () => {

		const app = await withApp( {}, { unitsPerMetre: 40 } );
		cameraStore().syncModelSize();

		expect( cameraStore().unitsPerMetre ).toBe( 40 );
		expect( app.settings.set ).not.toHaveBeenCalled();

	} );

	it( 'stores an auto-focus distance only when the readout would change', async () => {

		await withApp( {}, { focusDistance: 4.5831 } );
		const before = store.useCameraStore.getState();
		cameraStore().setAutoFocusDistance( 4.5834 );
		expect( store.useCameraStore.getState() ).toBe( before );

		cameraStore().setAutoFocusDistance( 4.62 );
		expect( cameraStore().focusDistance ).toBe( 4.62 );

	} );

} );

describe( 'walk speed', () => {

	const withApp = async ( state = {} ) => {

		const walkControls = { speed: 1.4 };
		const app = { cameraManager: { walkControls } };
		( await import( '@/lib/appProxy.js' ) ).__setMockApp( app );
		store.useCameraStore.setState( { unitsPerMetre: 1, ...state } );
		return walkControls;

	};

	const cameraStore = () => store.useCameraStore.getState();

	it( 'takes the slider in metres per second', async () => {

		const walk = await withApp( { unitsPerMetre: 100 } );
		cameraStore().handleWalkSpeedChange( 2 );

		expect( walk.speed ).toBe( 200 );
		expect( cameraStore().walkSpeed ).toBe( 200 );

	} );

} );

describe( 'Reset Camera and Zoom to Fit', () => {

	it( 'reset the view only while the camera is free to move, as Zoom to Fit', async () => {

		const cameraManager = { controls: { enabled: false }, camera: { fov: 50 }, resetView: vi.fn() };
		const fitToView = vi.fn();
		( await import( '@/lib/appProxy.js' ) ).__setMockApp( { cameraManager, fitToView } );
		const cameraStore = () => store.useCameraStore.getState();

		cameraStore().handleResetCamera();
		expect( cameraManager.resetView ).not.toHaveBeenCalled();

		cameraManager.controls.enabled = true;
		cameraStore().handleResetCamera();
		expect( cameraManager.resetView ).toHaveBeenCalledOnce();

		cameraStore().handleFitToView();
		expect( fitToView ).toHaveBeenCalledOnce();

	} );

} );

describe( 'hiding an object from the camera', () => {

	it( 'toggles it on the engine and tells the Outliner, or nobody when the object is gone', async () => {

		const setCameraVisibilityByUuid = vi.fn( ( uuid, next ) => uuid === 'gone' ? null : next( true ) );
		( await import( '@/lib/appProxy.js' ) ).__setMockApp( { setCameraVisibilityByUuid } );
		const dispatchEvent = vi.fn(), before = window.dispatchEvent;
		window.dispatchEvent = dispatchEvent;
		try {

			const { toggleCameraVisibility } = store.useStore.getState();
			toggleCameraVisibility( 'ceiling' );
			toggleCameraVisibility( 'gone' );

		} finally {

			window.dispatchEvent = before;

		}

		expect( dispatchEvent.mock.calls.map( ( [ e ] ) => [ e.type, e.detail ] ) ).toEqual( [[ 'meshVisibilityChanged', { uuid: 'ceiling', toCamera: false } ]] );

	} );

} );

describe( 'orthographic view height', () => {

	const withApp = async ( state = {}, projection = 'orthographic' ) => {

		const cameraManager = { setOrthoHeight: vi.fn() };
		const app = {
			cameraManager,
			settings: { get: key => ( key === 'cameraProjection' ? projection : undefined ) },
			setReservedRenderResolution: vi.fn(),
			setCanvasSize: vi.fn(),
			reset: vi.fn(),
		};
		( await import( '@/lib/appProxy.js' ) ).__setMockApp( app );
		store.useCameraStore.setState( { unitsPerMetre: 1, orthoHeight: 1, ...state } );
		return app;

	};

	const cameraStore = () => store.useCameraStore.getState();

	it( 'takes the slider in metres', async () => {

		const app = await withApp( { unitsPerMetre: 100 } );
		cameraStore().handleOrthoHeightChange( 2.5 );

		expect( app.cameraManager.setOrthoHeight ).toHaveBeenCalledWith( 250 );
		expect( cameraStore().orthoHeight ).toBe( 250 );

	} );

	it( 'shows the projection a camera switch left, resizing only for a panorama', async () => {

		const app = await withApp();
		const pathTracer = () => store.usePathTracerStore.getState();
		store.usePathTracerStore.setState( { cameraProjection: 'perspective' } );

		pathTracer().syncCameraProjection( 'orthographic' );
		expect( pathTracer().cameraProjection ).toBe( 'orthographic' );
		expect( app.setCanvasSize ).not.toHaveBeenCalled();

		store.usePathTracerStore.setState( { cameraProjection: 'equirectangular' } );
		pathTracer().syncCameraProjection( 'orthographic' );
		expect( pathTracer().cameraProjection ).toBe( 'orthographic' );
		expect( app.setCanvasSize ).toHaveBeenCalledTimes( 1 );

	} );

} );

describe( 'timeline', () => {

	const withApp = async ( state = {} ) => {

		const timeline = {
			play: vi.fn( async () => {} ),
			stop: vi.fn(),
			camera: { addKey: vi.fn(), updateKey: vi.fn(), get: id => ( { id, time: 4 } ), remove: vi.fn(), setTime: vi.fn() },
		};
		const app = { timeline, cameraManager: { applyPose: vi.fn() }, reset: vi.fn() };
		( await import( '@/lib/appProxy.js' ) ).__setMockApp( app );
		store.useAnimationStore.setState( { clips: [], selectedClip: 0, loopCount: 1, speed: 1, timelineDuration: 5, timelineAnimates: true, moveCameraInVideo: false, ...state } );
		return app;

	};

	const animation = () => store.useAnimationStore.getState();

	it( 'mirrors the engine timeline', async () => {

		await withApp();
		animation().syncTimeline( {
			camera: { keys: [ { id: 3, time: 1, position: {} }, { id: 5, time: 2.5 } ] },
			duration: 2.5, animates: true, isPlaying: true, sequences: [ { name: 'fire', frameCount: 24, fps: 12, current: 5 } ],
		} );

		expect( animation().cameraKeys ).toEqual( [ { id: 3, time: 1 }, { id: 5, time: 2.5 } ] );
		expect( animation().sequences ).toEqual( [ { name: 'fire', frames: 24, fps: 12 } ] );
		expect( animation().sequenceFrame ).toBe( 5 );
		expect( [ animation().timelineDuration, animation().timelineAnimates, animation().isTimelinePlaying ] ).toEqual( [ 2.5, true, true ] );

	} );

	it( 'lasts as long as the timeline in a still scene, and as the clip video otherwise', async () => {

		await withApp();
		expect( store.videoDuration( animation() ) ).toBe( 5 );

		store.useAnimationStore.setState( { clips: [ { index: 0, name: 'Walk', duration: 2 } ], loopCount: 3, speed: 2 } );
		expect( store.videoDuration( animation() ) ).toBe( 3 );

	} );

	it( 'plays the timeline in a clip video only when asked, and only if it moves', async () => {

		await withApp();
		expect( store.videoUsesTimeline( animation() ) ).toBe( true );

		store.useAnimationStore.setState( { clips: [ { index: 0, name: 'Walk', duration: 2 } ] } );
		expect( store.videoUsesTimeline( animation() ) ).toBe( false );
		store.useAnimationStore.setState( { moveCameraInVideo: true } );
		expect( store.videoUsesTimeline( animation() ) ).toBe( true );

		store.useAnimationStore.setState( { timelineAnimates: false } );
		expect( store.videoUsesTimeline( animation() ) ).toBe( false );

	} );

	it( 'drives the timeline: keys, jumps and playback', async () => {

		const app = await withApp();

		animation().handleAddCameraKey();
		animation().handleUpdateCameraKey( 1 );
		animation().handleCameraKeyTimeChange( 2, 3.5 );
		animation().handleRemoveCameraKey( 3 );
		animation().handleGoToCameraKey( 2 );
		animation().handlePlayTimeline();
		animation().handleStopTimeline();

		expect( app.timeline.camera.addKey ).toHaveBeenCalled();
		expect( app.timeline.camera.updateKey ).toHaveBeenCalledWith( 1 );
		expect( app.timeline.camera.setTime ).toHaveBeenCalledWith( 2, 3.5 );
		expect( app.timeline.camera.remove ).toHaveBeenCalledWith( 3 );
		expect( app.cameraManager.applyPose ).toHaveBeenCalledWith( { id: 2, time: 4 } );
		expect( app.timeline.play ).toHaveBeenCalled();
		expect( app.timeline.stop ).toHaveBeenCalled();

	} );

} );

describe( 'the loading panel waits for the shaders a load built', () => {

	const main = () => store.useStore.getState();

	beforeEach( () => {

		main().setIsCompilingShaders( false );
		main().setLoading( { isLoading: false } );
		main().resetLoading();

	} );

	it( 'stays up through the compile, through the app\'s own reset too, and closes when it ends', () => {

		main().setLoading( { isLoading: true, status: 'Compiling shaders...', progress: 90 } );
		main().setIsCompilingShaders( true );
		main().resetLoading();
		main().resetLoading();
		expect( main().loading ).toMatchObject( { isLoading: true, status: 'Compiling shaders...', canCancel: false } );

		main().setIsCompilingShaders( false );
		expect( main().loading.isLoading ).toBe( false );

	} );

	it( 'closes at once when nothing is compiling', () => {

		main().setLoading( { isLoading: true, status: 'Finalizing environment map...' } );
		main().resetLoading();
		expect( main().loading.isLoading ).toBe( false );

	} );

	it( 'opens no panel for a compile outside a load', () => {

		main().setIsCompilingShaders( true );
		main().resetLoading();
		main().setIsCompilingShaders( false );
		expect( main().loading.isLoading ).toBe( false );

	} );

	it( 'leaves a newer load\'s panel alone when the held compile ends', () => {

		main().setLoading( { isLoading: true } );
		main().setIsCompilingShaders( true );
		main().resetLoading();
		main().setLoading( { isLoading: true, status: 'Downloading Model...' } );
		main().setIsCompilingShaders( false );
		expect( main().loading ).toMatchObject( { isLoading: true, status: 'Downloading Model...' } );

	} );

	it( 'does not hold a failed load', () => {

		main().setLoading( { isLoading: true, failed: true, status: 'Error: out of memory' } );
		main().setIsCompilingShaders( true );
		main().resetLoading();
		expect( main().loading.isLoading ).toBe( false );

	} );

} );

describe( 'Fog', () => {

	const fogApp = ( size ) => {

		const values = new Map();
		return {
			values,
			settings: { set: vi.fn( ( key, value ) => values.set( key, value ) ) },
			getModelBounds: () => ( size ? new Box3( new Vector3( 0, 0, 0 ), new Vector3( size, size / 2, size / 3 ) ) : new Box3() ),
			camera: { position: new Vector3( size / 2, size / 4, size / 6 ) }, // inside: a room
		};

	};

	it( 'turns the panel\'s thickness into a density for the models\' size, and off into none', async () => {

		const app = fogApp( 6 );
		( await import( '@/lib/appProxy.js' ) ).__setMockApp( app );
		const state = () => store.usePathTracerStore.getState();

		state().handleFogThicknessChange( [ 0.5 ] );
		expect( app.values.get( 'fogDensity' ) ).toBe( 0 ); // still off
		state().handleFogChange( true );
		// Half the share: light crossing the longest side (6) keeps 1 − 0.95 × 0.5 of itself.
		expect( app.values.get( 'fogDensity' ) ).toBeCloseTo( - Math.log( 1 - 0.475 ) / 6, 6 );

		// The same thickness in a model ten times larger is a tenth the density.
		const large = fogApp( 60 );
		( await import( '@/lib/appProxy.js' ) ).__setMockApp( large );
		state()._applyFog();
		expect( large.values.get( 'fogDensity' ) ).toBeCloseTo( app.values.get( 'fogDensity' ) / 10, 6 );

		state().handleFogAnisotropyChange( [ 0.6 ] );
		expect( large.values.get( 'fogAnisotropy' ) ).toBe( 0.6 );
		state().handleFogChange( false );
		expect( large.values.get( 'fogDensity' ) ).toBe( 0 );

		// An object seen from outside: a cube round it holding the camera, so no edge of the fog shows.
		const object = fogApp( 2 );
		object.camera.position.set( 1, 0.5, 8 );
		( await import( '@/lib/appProxy.js' ) ).__setMockApp( object );
		state().handleFogChange( true );
		const { min, max } = object.values.get( 'fogBounds' );
		expect( new Box3().setFromArray( [ ...min, ...max ] ).containsPoint( object.camera.position ) ).toBe( true );
		expect( object.values.get( 'fogDensity' ) ).toBeCloseTo( - Math.log( 1 - 0.475 ) / 2, 6 ); // still the object's size
		state().handleFogChange( false );
		expect( object.values.get( 'fogBounds' ) ).toBe( null );

		// Nothing loaded: no box, no fog.
		const empty = fogApp( 0 );
		( await import( '@/lib/appProxy.js' ) ).__setMockApp( empty );
		state().handleFogChange( true );
		expect( empty.values.get( 'fogDensity' ) ).toBe( 0 );
		state().handleFogChange( false );

	} );

	it( 'gathers the same haze toward the floor when it lies low', async () => {

		const app = fogApp( 6 ); // 3 high
		( await import( '@/lib/appProxy.js' ) ).__setMockApp( app );
		const state = () => store.usePathTracerStore.getState();
		state().handleFogThicknessChange( [ 0.5 ] );
		state().handleFogChange( true );
		const even = app.values.get( 'fogDensity' );
		expect( app.values.get( 'fogHeightFalloff' ) ).toBe( 0 );

		for ( const [ height, share ] of [[ 'low', 0.25 ], [ 'ground', 0.06 ]] ) {

			state().handleFogHeightChange( height );
			const falloff = app.values.get( 'fogHeightFalloff' ), density = app.values.get( 'fogDensity' );
			// Half the density at that share of the models' height, and as much haze over the floor as when even.
			expect( Math.exp( - falloff * share * 3 ) ).toBeCloseTo( 0.5, 6 );
			expect( density * ( 1 - Math.exp( - falloff * 3 ) ) / falloff ).toBeCloseTo( even * 3, 6 );

		}

		state().handleFogHeightChange( 'everywhere' );
		expect( app.values.get( 'fogHeightFalloff' ) ).toBe( 0 );
		expect( app.values.get( 'fogDensity' ) ).toBe( even );
		state().handleFogChange( false );
		expect( app.values.get( 'fogHeightFalloff' ) ).toBe( 0 );

	} );

} );

describe( 'what a scene\'s file asks for', () => {

	const withApp = async () => {

		const app = {
			settings: { set: vi.fn() }, setReservedRenderResolution: vi.fn(), setCanvasSize: vi.fn(), reset: vi.fn(),
			denoisingManager: { denoiserStrategy: 'oidn' }, cameraManager: { autoFocusMode: 'manual' },
		};
		( await import( '@/lib/appProxy.js' ) ).__setMockApp( app );
		store.usePathTracerStore.setState( {
			integrator: 'path', aspectRatioPreset: '1:1', orientation: 'landscape', sceneAspect: null, resolution: 1000,
			cameraProjection: 'perspective', panoramaLonRange: [ - 180, 180 ], panoramaLatRange: [ - 90, 90 ], panoramaLevelHorizon: true,
			_sceneRequest: null,
		} );
		return app;

	};

	const pt = () => store.usePathTracerStore.getState();
	const shape = () => [ pt().aspectRatioPreset, pt().orientation, pt().sceneAspect ];

	it( 'opens with the light transport it asks for and gives the next model back what it replaced', async () => {

		const app = await withApp();
		pt().applySceneRequest( { integrator: 'bidirectional' } );
		expect( [ pt().integrator, app.settings.set.mock.lastCall ] ).toEqual( [ 'bidirectional', [ 'integrator', 'bidirectional' ]] );
		pt().applySceneRequest( null );
		expect( pt().integrator ).toBe( 'path' );

		// One scene after another: the last gives back what the first replaced.
		pt().applySceneRequest( { integrator: 'vcm' } );
		pt().applySceneRequest( { integrator: 'bidirectional' } );
		expect( pt().integrator ).toBe( 'bidirectional' );
		pt().applySceneRequest( {} );
		expect( pt().integrator ).toBe( 'path' );

	} );

	it( 'opens at the picture shape it asks for, a preset where one is it, and gives it back after', async () => {

		const app = await withApp();
		pt().applySceneRequest( { aspect: 1280 / 720 } );
		expect( shape() ).toEqual( [ '16:9', 'landscape', null ] );
		expect( app.setCanvasSize.mock.lastCall ).toEqual( [ 1000, 563 ] );

		// pbrt's coffee, 800 × 1000; a Livspace room exported from a browser window.
		pt().applySceneRequest( { aspect: 0.8 } );
		expect( shape() ).toEqual( [ 'scene', 'portrait', 1.25 ] );
		expect( app.setCanvasSize.mock.lastCall ).toEqual( [ 800, 1000 ] );
		const { aspectRatioLabel } = await import( '@/Constants' );
		expect( aspectRatioLabel( 'scene', 'portrait', 1.25 ) ).toBe( '4:5' );
		pt().applySceneRequest( { aspect: 1.7108307045215563 } );
		expect( aspectRatioLabel( ...shape() ) ).toBe( '1.71:1' );

		pt().applySceneRequest( null );
		expect( shape() ).toEqual( [ '1:1', 'landscape', null ] );
		expect( app.setCanvasSize.mock.lastCall ).toEqual( [ 1000, 1000 ] );

	} );

	it( 'keeps what the user chose after the scene opened', async () => {

		await withApp();
		pt().applySceneRequest( { integrator: 'bidirectional', aspect: 2.387 } );
		expect( shape() ).toEqual( [ '2.39:1', 'landscape', null ] );
		pt().handleIntegratorChange( 'vcm' );
		pt().handleAspectPresetChange( '4:3' );
		pt().applySceneRequest( null );
		expect( [ pt().integrator, ...shape() ] ).toEqual( [ 'vcm', '4:3', 'landscape', null ] );

	} );

	it( 'opens at the exposure it asks for and gives the next model back what it replaced', async () => {

		const app = await withApp();
		const before = pt().exposure;
		pt().applySceneRequest( { exposure: 1.1 } );
		expect( [ pt().exposure, app.settings.set.mock.lastCall ] ).toEqual( [ 1.1, [ 'exposure', 1.1 ]] );
		pt().applySceneRequest( null );
		expect( pt().exposure ).toBe( before );

		pt().applySceneRequest( { exposure: 2 } );
		pt().handleExposureChange( 3 );
		pt().applySceneRequest( null );
		expect( pt().exposure ).toBe( 3 );

	} );

	it( 'opens at the white balance it asks for and gives the next model back what it replaced', async () => {

		const app = await withApp();
		expect( pt().whiteBalance ).toBe( 0 );
		pt().applySceneRequest( { whiteBalance: 9000 } );
		expect( [ pt().whiteBalance, app.settings.set.mock.lastCall ] ).toEqual( [ 9000, [ 'whiteBalance', 9000 ]] );
		pt().applySceneRequest( { exposure: 2 } );
		expect( [ pt().whiteBalance, app.settings.set.mock.lastCall ] ).toEqual( [ 0, [ 'whiteBalance', 0 ]] );

		pt().applySceneRequest( { whiteBalance: 5500 } );
		pt().handleWhiteBalanceChange( [ 4000 ] );
		pt().applySceneRequest( null );
		expect( pt().whiteBalance ).toBe( 4000 );

	} );

	it( 'turns white balance off and back on at the temperature it had', async () => {

		const app = await withApp();
		pt().handleWhiteBalanceChange( [ 6500 ] );
		pt().handleWhiteBalanceEnabledChange( false );
		pt().handleWhiteBalanceEnabledChange( true );
		expect( [ pt().whiteBalance, app.settings.set.mock.lastCall ] ).toEqual( [ 6500, [ 'whiteBalance', 6500 ]] );
		pt().handleWhiteBalanceChange( [ 3200 ] );
		pt().handleWhiteBalanceEnabledChange( false );
		expect( [ pt().whiteBalance, pt().whiteBalanceTemperature, app.settings.set.mock.lastCall ] ).toEqual( [ 0, 3200, [ 'whiteBalance', 0 ]] );
		pt().handleWhiteBalanceEnabledChange( true );
		expect( [ pt().whiteBalance, app.settings.set.mock.lastCall ] ).toEqual( [ 3200, [ 'whiteBalance', 3200 ]] );

	} );

	it( 'opens in the panorama a pbrt spherical camera asks for, framed as it says, and gives the view back after', async () => {

		const app = await withApp();
		const view = () => [ pt().cameraProjection, pt().panoramaLonRange, pt().panoramaLatRange, pt().panoramaLevelHorizon ];
		const PANORAMA = { cameraProjection: 'equirectangular', panoramaLonRange: [ 90, - 270 ], panoramaLatRange: [ - 90, 90 ], panoramaLevelHorizon: false };
		pt().applySceneRequest( { ...PANORAMA, aspect: 2 } );
		expect( view() ).toEqual( [ 'equirectangular', [ 90, - 270 ], [ - 90, 90 ], false ] );
		const { CAMERA_RANGES } = await import( '@/Constants' );
		// The framing pbrt's importer asks for (builder.test.js) lies inside the Camera tab's slider limits: shown as it is,
		// not clamped to the old ±180, so moving one end leaves the other.
		expect( pt().panoramaLonRange.every( v => Math.abs( v ) <= CAMERA_RANGES.panoramaLon.limit ) ).toBe( true );
		expect( pt().panoramaLatRange.every( v => Math.abs( v ) <= CAMERA_RANGES.panoramaLat.limit ) ).toBe( true );
		const sent = Object.fromEntries( app.settings.set.mock.calls.filter( ( [ key ] ) => key in PANORAMA ) );
		// What it already had (the full latitude range) is not sent again.
		expect( sent ).toEqual( { cameraProjection: 'equirectangular', panoramaLonRange: [ 90, - 270 ], panoramaLevelHorizon: false } );
		expect( app.setCanvasSize.mock.lastCall ).toEqual( [ 1000, 500 ] );

		pt().applySceneRequest( null );
		expect( view() ).toEqual( [ 'perspective', [ - 180, 180 ], [ - 90, 90 ], true ] );
		expect( app.settings.set.mock.lastCall ).toEqual( [ 'cameraProjection', 'perspective' ] );

		// Changed after the scene opened: that one is the user's, the rest given back.
		pt().applySceneRequest( PANORAMA );
		pt().handlePanoramaLevelHorizonChange( true );
		pt().applySceneRequest( null );
		expect( view() ).toEqual( [ 'perspective', [ - 180, 180 ], [ - 90, 90 ], true ] );
		pt().applySceneRequest( PANORAMA );
		pt().handleCameraProjectionChange( 'perspective' );
		pt().applySceneRequest( null );
		expect( view() ).toEqual( [ 'perspective', [ - 180, 180 ], [ - 90, 90 ], true ] );
		pt().handleCameraProjectionChange( 'equirectangular' );
		expect( pt().panoramaLevelHorizon ).toBe( true );

	} );

	it( 'regularizes paths while the file asks for it, and leaves sppm\'s merge radius', async () => {

		const app = await withApp();
		const calls = () => app.settings.set.mock.calls.filter( ( [ key ] ) => key === 'pathRegularization' ).map( ( [ , on, { source } ] ) => [ on, source ] );
		pt().applySceneRequest( { integrator: 'path', pathRegularization: true } );
		pt().applySceneRequest( { pathRegularization: true } );
		pt().applySceneRequest( { integrator: 'vcm', mergeRadius: 0.01 } );
		pt().applySceneRequest( null );
		expect( calls() ).toEqual( [[ true, 'scene-metadata' ], [ false, 'scene-metadata' ]] );
		expect( app.settings.set.mock.calls.flat() ).not.toContain( 'mergeRadius' );

	} );

	it( 'clamps samples while the file asks for it, and not for the next model', async () => {

		const app = await withApp();
		const calls = () => app.settings.set.mock.calls.filter( ( [ key ] ) => key === 'sampleClamp' ).map( ( [ , v, { source } ] ) => [ v, source ] );
		pt().applySceneRequest( { sampleClamp: 2.5 } );
		pt().applySceneRequest( { sampleClamp: 2.5 } );
		pt().applySceneRequest( { integrator: 'path' } );
		expect( calls() ).toEqual( [[ 2.5, 'scene-metadata' ], [ 0, 'scene-metadata' ]] );

	} );

	it( 'draws the camera rays through the pixel filter the file asks for, and the plain pixel for the next model', async () => {

		const app = await withApp();
		const calls = () => app.settings.set.mock.calls.filter( ( [ key ] ) => key.startsWith( 'pixelFilter' ) ).map( ( [ key, v, { source } ] ) => [ key, v, source ] );
		pt().applySceneRequest( { pixelFilter: 'triangle', pixelFilterRadius: 1 } );
		pt().applySceneRequest( { pixelFilter: 'triangle', pixelFilterRadius: 1 } );
		expect( pt()._sceneRequest.pixelFilter ).toEqual( { type: 'triangle', radius: 1 } );
		pt().applySceneRequest( { pixelFilter: 'triangle', pixelFilterRadius: 2 } );
		pt().applySceneRequest( { integrator: 'path' } );
		expect( calls() ).toEqual( [
			[ 'pixelFilter', 'triangle', 'scene-metadata' ], [ 'pixelFilterRadius', 1, 'scene-metadata' ],
			[ 'pixelFilter', 'triangle', 'scene-metadata' ], [ 'pixelFilterRadius', 2, 'scene-metadata' ],
			[ 'pixelFilter', 'box', 'scene-metadata' ], [ 'pixelFilterRadius', 0.5, 'scene-metadata' ],
		] );

	} );

	it( 'keeps the bounces and samples it asks for to show, applying neither', async () => {

		await withApp();
		pt().applySceneRequest( { maxBounces: 17, samples: 64 } );
		expect( pt()._sceneRequest.asks ).toEqual( { maxBounces: 17, samples: 64 } );
		pt().applySceneRequest( { aspect: 1 } );
		expect( pt()._sceneRequest.asks ).toBeUndefined();

	} );

} );
