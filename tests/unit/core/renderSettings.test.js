import { describe, it, expect, vi, beforeEach } from 'vitest';
import { RenderSettings } from '@/core/RenderSettings.js';
import { EngineEvents } from '@/core/EngineEvents.js';
import { ENGINE_DEFAULTS } from '@/core/EngineDefaults.js';
import { ISSUE_CODES } from '@/core/EngineIssues.js';

describe( 'RenderSettings', () => {

	let settings;

	beforeEach( () => {

		settings = new RenderSettings();

	} );

	// ── get ────────────────────────────────────────────────────

	describe( 'get', () => {

		it( 'returns default value for known keys', () => {

			expect( settings.get( 'maxBounces' ) ).toBeDefined();

		} );

		it( 'returns undefined for unknown keys', () => {

			expect( settings.get( 'nonexistent_xyz' ) ).toBeUndefined();

		} );

		it( 'returns exposure default', () => {

			expect( settings.get( 'exposure' ) ).toBe( 1 );

		} );

	} );

	// ── set ────────────────────────────────────────────────────

	describe( 'set', () => {

		it( 'updates a value', () => {

			settings.set( 'exposure', 2.5 );
			expect( settings.get( 'exposure' ) ).toBe( 2.5 );

		} );

		it( 'no-ops when value is the same', () => {

			const original = settings.get( 'exposure' );
			const spy = vi.fn();
			settings.addEventListener( EngineEvents.SETTING_CHANGED, spy );
			settings.set( 'exposure', original );
			expect( spy ).not.toHaveBeenCalled();

		} );

		it( 'routes uniform setting to pathTracer', () => {

			const mockStage = { setUniform: vi.fn() };
			settings.bind( { stages: { pathTracer: mockStage }, resetCallback: vi.fn() } );

			settings.set( 'maxBounces', 8 );
			expect( mockStage.setUniform ).toHaveBeenCalledWith( 'maxBounces', 8 );

		} );

		it( 'calls resetCallback when route has reset: true', () => {

			const resetCb = vi.fn();
			const mockStage = { setUniform: vi.fn() };
			settings.bind( { stages: { pathTracer: mockStage }, resetCallback: resetCb } );

			settings.set( 'maxBounces', 12 ); // maxBounces has reset: true
			expect( resetCb ).toHaveBeenCalledTimes( 1 );

		} );

		it( 'does NOT call resetCallback when route has reset: false', () => {

			const resetCb = vi.fn();
			const mockStage = { setUniform: vi.fn() };
			settings.bind( { stages: { pathTracer: mockStage }, resetCallback: resetCb } );

			settings.set( 'focusDistance', 5.0 ); // focusDistance has reset: false
			expect( resetCb ).not.toHaveBeenCalled();

		} );

		it( 'routes handler setting to named handler', () => {

			const applyExposure = vi.fn();
			settings.bind( {
				stages: { pathTracer: null },
				applyExposure,
				resetCallback: vi.fn(),
			} );

			settings.set( 'exposure', 2.0 );
			expect( applyExposure ).toHaveBeenCalledWith( 2.0 );

		} );

		it( 'silent option suppresses event', () => {

			const spy = vi.fn();
			settings.addEventListener( EngineEvents.SETTING_CHANGED, spy );
			settings.set( 'exposure', 5, { silent: true } );
			expect( spy ).not.toHaveBeenCalled();

		} );

		it( 'reset option overrides route default', () => {

			const resetCb = vi.fn();
			const mockStage = { setUniform: vi.fn() };
			settings.bind( { stages: { pathTracer: mockStage }, resetCallback: resetCb } );

			// focusDistance has reset: false, but we override to true
			settings.set( 'focusDistance', 10, { reset: true } );
			expect( resetCb ).toHaveBeenCalledTimes( 1 );

		} );

	} );

	// ── setMany ────────────────────────────────────────────────

	describe( 'setMany', () => {

		it( 'batch-updates multiple values', () => {

			settings.setMany( { exposure: 3, maxBounces: 10 } );
			expect( settings.get( 'exposure' ) ).toBe( 3 );
			expect( settings.get( 'maxBounces' ) ).toBe( 10 );

		} );

		it( 'calls resetCallback once for batch', () => {

			const resetCb = vi.fn();
			const mockStage = { setUniform: vi.fn() };
			settings.bind( { stages: { pathTracer: mockStage }, resetCallback: resetCb } );

			settings.setMany( { maxBounces: 8, transmissiveBounces: 2 } );
			expect( resetCb ).toHaveBeenCalledTimes( 1 );

		} );

		it( 'skips unchanged values', () => {

			const mockStage = { setUniform: vi.fn() };
			settings.bind( { stages: { pathTracer: mockStage }, resetCallback: vi.fn() } );

			const original = settings.get( 'maxBounces' );
			settings.setMany( { maxBounces: original } );
			expect( mockStage.setUniform ).not.toHaveBeenCalled();

		} );

	} );

	// ── getAll ─────────────────────────────────────────────────

	describe( 'getAll', () => {

		it( 'returns object with all values', () => {

			const all = settings.getAll();
			expect( typeof all ).toBe( 'object' );
			expect( all ).toHaveProperty( 'exposure' );
			expect( all ).toHaveProperty( 'maxBounces' );

		} );

	} );

	// ── bind ───────────────────────────────────────────────────

	describe( 'bind', () => {

		it( 'wires pathTracer', () => {

			const mockStage = { setUniform: vi.fn() };
			settings.bind( { stages: { pathTracer: mockStage }, resetCallback: vi.fn() } );
			settings.set( 'maxBounces', 5 );
			expect( mockStage.setUniform ).toHaveBeenCalled();

		} );

		it( 'works without bind (no crash)', () => {

			// Setting a routed value without bind should not throw
			expect( () => settings.set( 'maxBounces', 5 ) ).not.toThrow();

		} );

	} );

	// ── depth of field ─────────────────────────────────────────

	describe( 'camera projection', () => {

		it( 'hands each projection its uniform id and tells the camera', () => {

			const stage = { setUniform: vi.fn() };
			const onCameraProjection = vi.fn();
			settings.bind( { stages: { pathTracer: stage }, resetCallback: vi.fn(), onCameraProjection } );

			settings.set( 'cameraProjection', 'orthographic' );
			expect( stage.setUniform ).toHaveBeenLastCalledWith( 'cameraProjection', 2 );
			expect( onCameraProjection ).toHaveBeenLastCalledWith( 'orthographic' );

			settings.set( 'cameraProjection', 'equirectangular' );
			expect( stage.setUniform ).toHaveBeenLastCalledWith( 'cameraProjection', 1 );

			settings.set( 'cameraProjection', 'perspective' );
			expect( stage.setUniform ).toHaveBeenLastCalledWith( 'cameraProjection', 0 );
			expect( onCameraProjection ).toHaveBeenCalledTimes( 3 );

		} );

	} );

	describe( 'depth of field lens', () => {

		let stage;

		beforeEach( () => {

			stage = { setUniform: vi.fn() };
			settings.bind( { stages: { pathTracer: stage }, resetCallback: vi.fn() } );

		} );

		it( 'trusts the file: one scene unit is a metre', () => {

			expect( settings.get( 'unitsPerMetre' ) ).toBe( 1 );

		} );

		it( 'scales the real-camera aperture by units per metre', () => {

			settings.set( 'unitsPerMetre', 79.5 );
			expect( stage.setUniform ).toHaveBeenCalledWith( 'unitsPerMetre', 79.5 );

		} );

		it( 'switches the lens between look and real camera', () => {

			settings.set( 'dofMode', 'physical' );
			expect( stage.setUniform ).toHaveBeenLastCalledWith( 'dofMode', 0 );
			settings.set( 'dofMode', 'look' );
			expect( stage.setUniform ).toHaveBeenLastCalledWith( 'dofMode', 1 );
			settings.set( 'dofBlur', 0.12 );
			expect( stage.setUniform ).toHaveBeenLastCalledWith( 'dofBlur', 0.12 );

		} );

	} );

	describe( 'integrator', () => {

		it( 'defaults to the path tracer', () => {

			expect( settings.get( 'integrator' ) ).toBe( 'path' );

		} );

		it( 'hands the choice to the path tracer and restarts accumulation', () => {

			const stage = { setUniform: vi.fn(), setIntegrator: vi.fn() };
			const resetCallback = vi.fn();
			settings.bind( { stages: { pathTracer: stage }, resetCallback } );

			settings.set( 'integrator', 'bidirectional' );
			expect( stage.setIntegrator ).toHaveBeenCalledWith( 'bidirectional' );
			expect( resetCallback ).toHaveBeenCalledTimes( 1 );

		} );

	} );

	// 'timeOnly' lifts the ceiling only while a deadline is armed, so the stage needs both values.
	describe( 'render limit', () => {

		it( 'hands the stage the mode with the time limit, and reconciles completion', () => {

			const stage = { setUniform: vi.fn(), setRenderLimitMode: vi.fn() };
			const reconcileCompletion = vi.fn();
			settings.bind( { stages: { pathTracer: stage }, resetCallback: vi.fn(), reconcileCompletion } );

			settings.set( 'renderLimitMode', 'timeOnly' );
			expect( stage.setRenderLimitMode ).toHaveBeenLastCalledWith( 'timeOnly', settings.get( 'renderTimeLimit' ) );

			settings.set( 'renderTimeLimit', 0 );
			expect( stage.setRenderLimitMode ).toHaveBeenLastCalledWith( 'timeOnly', 0 );
			expect( reconcileCompletion ).toHaveBeenCalledTimes( 2 );

		} );

	} );

	// ── applyAll ───────────────────────────────────────────────

	describe( 'applyAll', () => {

		it( 'pushes all values to stages', () => {

			const mockStage = { setUniform: vi.fn(), setInteractionModeEnabled: vi.fn(), updateCompletionThreshold: vi.fn(), environment: { setEnvironmentRotation: vi.fn() } };
			const mockCompositor = { setSaturation: vi.fn(), setWhiteBalance: vi.fn(), setTransparentBackground: vi.fn(), setConvergenceOverlay: vi.fn() };
			settings.bind( { stages: { pathTracer: mockStage, compositor: mockCompositor }, applyExposure: vi.fn(), resetCallback: vi.fn(), reconcileCompletion: vi.fn() } );
			settings.applyAll();

			// Should have called setUniform for each uniform-routed key
			expect( mockStage.setUniform ).toHaveBeenCalled();

		} );

		it( 'hands the white balance to the compositor, off by default', () => {

			const pathTracer = { setUniform: vi.fn(), setInteractionModeEnabled: vi.fn(), updateCompletionThreshold: vi.fn(), environment: { setEnvironmentRotation: vi.fn() } };
			const compositor = { setSaturation: vi.fn(), setWhiteBalance: vi.fn(), setTransparentBackground: vi.fn(), setConvergenceOverlay: vi.fn() };
			settings.bind( { stages: { pathTracer, compositor }, applyExposure: vi.fn(), resetCallback: vi.fn(), reconcileCompletion: vi.fn() } );
			settings.applyAll();
			expect( compositor.setWhiteBalance ).toHaveBeenLastCalledWith( 0 );

			settings.set( 'whiteBalance', 5500 );
			expect( compositor.setWhiteBalance ).toHaveBeenLastCalledWith( 5500 );

		} );

	} );

	// ── define ─────────────────────────────────────────────────

	describe( 'define', () => {

		it( 'leaves keys of other layers out of the core', () => {

			expect( settings.get( 'interactionRenderScale' ) ).toBeUndefined();
			expect( settings.getEffective().interactionRenderScale ).toBeUndefined();

		} );

		it( 'gives a defined key its default, provenance, events, saving and reset', () => {

			const apply = vi.fn();
			const resetCallback = vi.fn();
			const pathTracer = { setUniform: vi.fn(), setInteractionModeEnabled: vi.fn(), updateCompletionThreshold: vi.fn(), setIntegrator: vi.fn(), environment: { setEnvironmentRotation: vi.fn() } };
			const compositor = { setSaturation: vi.fn(), setWhiteBalance: vi.fn(), setTransparentBackground: vi.fn(), setConvergenceOverlay: vi.fn() };
			settings.bind( { stages: { pathTracer, compositor }, resetCallback } );
			settings.define( 'interactionRenderScale', { default: 0.5, apply, reset: false } );

			expect( settings.getEffective().interactionRenderScale ).toEqual( { value: 0.5, source: 'default', routed: true } );

			const changed = vi.fn();
			settings.addEventListener( EngineEvents.SETTING_CHANGED, changed );
			settings.set( 'interactionRenderScale', 0.25 );
			expect( apply ).toHaveBeenCalledWith( 0.25, 0.5 );
			expect( changed ).toHaveBeenCalledTimes( 1 );
			expect( resetCallback ).not.toHaveBeenCalled();
			expect( settings.serialize().interactionRenderScale ).toBe( 0.25 );

			settings.applyAll();
			expect( apply ).toHaveBeenLastCalledWith( 0.25, undefined );

		} );

		it( 'resets accumulation by default, and refuses a key already defined', () => {

			const resetCallback = vi.fn();
			settings.bind( { stages: { pathTracer: { setUniform: vi.fn() } }, resetCallback } );
			settings.define( 'myAddonStrength', { apply: vi.fn() } );
			settings.set( 'myAddonStrength', 3 );
			expect( resetCallback ).toHaveBeenCalledTimes( 1 );

			expect( () => settings.define( 'maxBounces', { apply: vi.fn() } ) ).toThrow( /already defined/ );

		} );

	} );

} );

describe( 'RenderSettings, as the render sees it', () => {

	// Any stage method a handler calls, at any depth, recorded (never a promise).
	const stage = () => new Proxy( vi.fn(), { get: ( target, key ) => ( key in target || typeof key === 'symbol' || key === 'then' ? target[ key ] : ( target[ key ] = stage() ) ) } );
	const other = {
		integrator: 'bidirectional', shadowRays: 'all', renderLimitMode: 'time', backgroundColor: '#123456', fogColor: '#654321',
		cameraProjection: 'orthographic', dofMode: 'physical', fogBounds: { min: [ - 1, 0, - 1 ], max: [ 1, 2, 1 ] }, fogFloor: 0.5,
		panoramaLonRange: [ - 90, 90 ], panoramaLatRange: [ - 45, 45 ], pixelFilter: 'triangle',
	};
	const away = ( key, d ) => ( key in other ? other[ key ] : typeof d === 'boolean' ? ! d : d + 1 );
	// What changes no pixel already traced: where focus lands is set per frame, the limits say when to stop, the rest
	// apply at the next build or load.
	const KEEPS_RENDER = [ 'focusDistance', 'convergenceOverlay', 'interactionModeEnabled', 'maxSamples', 'renderTimeLimit',
		'wavefrontSortMaterials', 'maxTextureSize', 'areaLightIntensityScale', 'hardwareRayTracing' ];

	function bound( options ) {

		const settings = new RenderSettings( ENGINE_DEFAULTS, options );
		const pathTracer = stage(), compositor = stage(), resetCallback = vi.fn();
		settings.bind( { stages: { pathTracer, compositor }, resetCallback, reconcileCompletion: vi.fn(), applyExposure: vi.fn(), onCameraProjection: vi.fn(), onFogBounds: vi.fn() } );
		return { settings, pathTracer, compositor, resetCallback };

	}

	it( 'restarts the render for every setting that changes the picture, and for no other', () => {

		const { settings, resetCallback } = bound();
		// The overlay restarts by itself when adaptive sampling was off (below): here it is on.
		settings.set( 'useAdaptiveSampling', true, { reset: false } );
		const restarted = [];
		for ( const [ key, d ] of Object.entries( ENGINE_DEFAULTS ) ) {

			if ( key === 'useAdaptiveSampling' ) continue;
			resetCallback.mockClear();
			settings.set( key, away( key, d ) );
			if ( resetCallback.mock.calls.length ) restarted.push( key );

		}

		const expected = Object.keys( ENGINE_DEFAULTS ).filter( ( key ) => key !== 'useAdaptiveSampling' && ! KEEPS_RENDER.includes( key ) );
		expect( restarted.sort() ).toEqual( expected.sort() );
		// And the switch used above, by itself.
		resetCallback.mockClear();
		settings.set( 'useAdaptiveSampling', false );
		expect( resetCallback ).toHaveBeenCalledOnce();

	} );

	it( 'restarts for the convergence overlay only where adaptive sampling kept no history', () => {

		const { settings, resetCallback } = bound();
		settings.set( 'useAdaptiveSampling', false, { reset: false } );
		settings.set( 'convergenceOverlay', true );
		expect( resetCallback ).toHaveBeenCalledOnce();
		settings.set( 'convergenceOverlay', false );
		settings.set( 'useAdaptiveSampling', true, { reset: false } );
		resetCallback.mockClear();
		settings.set( 'convergenceOverlay', true );
		expect( resetCallback ).not.toHaveBeenCalled();

	} );

	it( 'hands a panorama its ranges in radians, and every guarded number a safe one', () => {

		const { settings, pathTracer } = bound();
		settings.set( 'panoramaLonRange', [ - 90, 180 ] );
		const [ , lon ] = pathTracer.setUniform.mock.calls.find( ( [ name ] ) => name === 'panoLonRange' );
		expect( lon.toArray().map( ( v ) => + v.toFixed( 9 ) ) ).toEqual( [ - Math.PI / 2, Math.PI ].map( ( v ) => + v.toFixed( 9 ) ) );

		const sent = ( name ) => pathTracer.setUniform.mock.calls.filter( ( [ n ] ) => n === name ).at( - 1 )[ 1 ];
		for ( const [ key, uniform ] of [[ 'sampleClamp', 'sampleClamp' ], [ 'pixelFilterRadius', 'pixelFilterRadius' ], [ 'fogDensity', 'fogDensity' ], [ 'fogHeightFalloff', 'fogHeightFalloff' ], [ 'fogAnisotropy', 'fogAnisotropy' ]] ) {

			settings.set( key, 'not a number' );
			expect( sent( uniform ), key ).toBe( 0 );
			settings.set( key, - 3 );
			expect( sent( uniform ), key ).toBe( key === 'fogAnisotropy' ? - 0.95 : 0 );

		}

		// Too faint to tell from isotropic: drawn as isotropic, so evaluated as it.
		settings.set( 'fogAnisotropy', 0.0005 );
		expect( sent( 'fogAnisotropy' ) ).toBe( 0 );
		settings.set( 'fogAnisotropy', 0.001 );
		expect( sent( 'fogAnisotropy' ) ).toBe( 0.001 );

	} );

	it( 'tells of each change in a batch unless silent, and restarts once only where one of them restarts', () => {

		const { settings, resetCallback } = bound();
		const changed = vi.fn();
		settings.addEventListener( EngineEvents.SETTING_CHANGED, changed );

		settings.setMany( { exposure: 2, saturation: 0.5 } );
		expect( changed.mock.calls.map( ( [ e ] ) => [ e.key, e.value ] ) ).toEqual( [[ 'exposure', 2 ], [ 'saturation', 0.5 ]] );
		expect( resetCallback ).toHaveBeenCalledOnce();

		changed.mockClear();
		resetCallback.mockClear();
		settings.setMany( { maxSamples: 99, renderTimeLimit: 5 } );
		expect( resetCallback ).not.toHaveBeenCalled();
		settings.setMany( { exposure: 3 }, { silent: true } );
		expect( changed ).toHaveBeenCalledTimes( 2 );

	} );

	it( 'keeps the path counts within the bits a ray holds them in, and says so once a setting', () => {

		const issues = { warn: vi.fn() };
		const { settings, pathTracer } = bound( { issues } );
		const changes = [];
		settings.addEventListener( EngineEvents.SETTING_CHANGED, ( e ) => changes.push( [ e.key, e.value ] ) );
		// pbrt's maxdepth 256 as a glass budget would have read 0 and spilt into the wavelength beside it.
		settings.set( 'transmissiveBounces', 256 );
		expect( settings.get( 'transmissiveBounces' ) ).toBe( 255 );
		expect( settings.getEffective().transmissiveBounces.value ).toBe( 255 );
		expect( pathTracer.setUniform ).toHaveBeenLastCalledWith( 'transmissiveBounces', 255 );
		settings.set( 'transmissiveBounces', 64 );
		expect( pathTracer.setUniform ).toHaveBeenLastCalledWith( 'transmissiveBounces', 64 );
		settings.setMany( { transmissiveBounces: 1000, maxBounces: 300, maxSubsurfaceSteps: 999, maxTransparentBounces: 64 } );
		expect( [ 'transmissiveBounces', 'maxBounces', 'maxSubsurfaceSteps', 'maxTransparentBounces' ].map( ( k ) => settings.get( k ) ) ).toEqual( [ 255, 254, 254, 62 ] );
		settings.set( 'transmissiveBounces', - 1 );
		expect( settings.get( 'transmissiveBounces' ) ).toBe( 0 );
		// The event carries what is stored; one issue a setting however often it is clamped.
		expect( changes ).toEqual( [[ 'transmissiveBounces', 255 ], [ 'transmissiveBounces', 64 ], [ 'transmissiveBounces', 255 ], [ 'maxBounces', 254 ],
			[ 'maxSubsurfaceSteps', 254 ], [ 'maxTransparentBounces', 62 ], [ 'transmissiveBounces', 0 ]] );
		expect( issues.warn.mock.calls.map( ( [ code, , detail ] ) => [ code, detail.setting ] ) ).toEqual( [[ ISSUE_CODES.SETTING_IGNORED, 'transmissiveBounces' ],
			[ ISSUE_CODES.SETTING_IGNORED, 'maxBounces' ], [ ISSUE_CODES.SETTING_IGNORED, 'maxSubsurfaceSteps' ], [ ISSUE_CODES.SETTING_IGNORED, 'maxTransparentBounces' ]] );

	} );

	it( 'reports a key it does not know, once stored', () => {

		const issues = { record: vi.fn() };
		const { settings } = bound( { issues } );
		settings.set( 'maxBounce', 4 );
		expect( issues.record ).toHaveBeenCalledWith( ISSUE_CODES.SETTING_UNKNOWN_KEY, expect.stringContaining( 'maxBounce' ), expect.anything() );
		expect( settings.get( 'maxBounce' ) ).toBe( 4 );

	} );

	it( 'gives a key another layer defines no value until it has one', () => {

		const settings = new RenderSettings( ENGINE_DEFAULTS );
		settings.define( 'layerOnly', { apply: vi.fn() } );
		expect( settings.get( 'layerOnly' ) ).toBeUndefined();
		expect( settings.getEffective() ).not.toHaveProperty( 'layerOnly' );

	} );

} );
