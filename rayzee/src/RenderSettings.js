import { EventDispatcher, Color, Vector2, MathUtils } from 'three';
import { ENGINE_DEFAULTS, CAMERA_PROJECTION_IDS } from './EngineDefaults.js';
import { EngineEvents } from './EngineEvents.js';
import { ISSUE_CODES } from './EngineIssues.js';
import { toPortable, fromPortable } from './Portable.js';

/**
 * The renderer core's settings: maps each key to its target.
 *
 * - `uniform`  → forwarded to PathTracer.setUniform(uniform, value)
 * - `handler`  → calls a named handler method for multi-stage settings
 * - neither   → stored only; whoever needs it reads it
 * - `reset`    → whether to reset accumulation after the change (default true)
 *
 * Other layers add their own keys with {@link RenderSettings#define}.
 */
const SETTING_ROUTES = {

	// ── Simple PathTracer uniforms ──────────────────────────

	// A path keeps its counts in bits of its ray record (PackedRayBuffer.js): bounces and subsurface steps in 8 each, past
	// the last one a segment more; transparent skips in 6; glass events left in 8 of the medium stack, beside the
	// dispersion wavelength. Past them a count wraps to 0.
	maxBounces: { uniform: 'maxBounces', reset: true, min: 0, max: 254 },
	transmissiveBounces: { uniform: 'transmissiveBounces', reset: true, min: 0, max: 255 },
	maxSubsurfaceSteps: { uniform: 'maxSubsurfaceSteps', reset: true, min: 0, max: 254 },
	maxTransparentBounces: { uniform: 'maxTransparentBounces', reset: true, min: 0, max: 62 },
	environmentIntensity: { uniform: 'environmentIntensity', reset: true },
	backgroundIntensity: { uniform: 'backgroundIntensity', reset: true },
	backgroundBlurriness: { uniform: 'backgroundBlurriness', reset: true },
	backgroundBlurSamples: { uniform: 'backgroundBlurSamples', reset: true },
	showBackground: { uniform: 'showBackground', reset: true },
	enableEnvironment: { uniform: 'enableEnvironment', reset: true },
	groundProjectionEnabled: { uniform: 'groundProjectionEnabled', reset: true },
	groundProjectionRadius: { uniform: 'groundProjectionRadius', reset: true },
	groundProjectionHeight: { uniform: 'groundProjectionHeight', reset: true },
	groundProjectionLevel: { uniform: 'groundProjectionLevel', reset: true },
	enableGroundCatcher: { uniform: 'enableGroundCatcher', reset: true },
	groundCatcherHeight: { uniform: 'groundCatcherHeight', reset: true },
	fogDensity: { handler: 'handleFogDensity', reset: true },
	fogColor: { handler: 'handleFogColor', reset: true },
	fogAnisotropy: { handler: 'handleFogAnisotropy', reset: true },
	fogBounds: { handler: 'handleFogBounds', reset: true },
	fogHeightFalloff: { handler: 'handleFogHeightFalloff', reset: true },
	fogFloor: { handler: 'handleFogBounds', reset: true },
	globalIlluminationIntensity: { uniform: 'globalIlluminationIntensity', reset: true },
	panoramaLevelHorizon: { uniform: 'panoLevelHorizon', reset: true },
	enableDOF: { uniform: 'enableDOF', reset: true },
	focusDistance: { uniform: 'focusDistance', reset: false },
	focalLength: { uniform: 'focalLength', reset: true },
	aperture: { uniform: 'aperture', reset: true },
	apertureScale: { uniform: 'apertureScale', reset: true },
	anamorphicRatio: { uniform: 'anamorphicRatio', reset: true },
	unitsPerMetre: { uniform: 'unitsPerMetre', reset: true },
	dofMode: { handler: 'handleDofMode', reset: true },
	dofBlur: { uniform: 'dofBlur', reset: true },
	samplingTechnique: { uniform: 'samplingTechnique', reset: true },
	fireflyThreshold: { uniform: 'fireflyThreshold', reset: true },
	sampleClamp: { handler: 'handleSampleClamp', reset: true },
	pixelFilter: { handler: 'handlePixelFilter', reset: true },
	pixelFilterRadius: { handler: 'handlePixelFilterRadius', reset: true },
	samplerSeed: { handler: 'handleSamplerSeed', reset: true },
	shadowTerminatorOffset: { uniform: 'shadowTerminatorOffset', reset: true },
	enableAlphaShadows: { uniform: 'enableAlphaShadows', reset: true },
	// Adaptive sampling — whole-frame early-stop (useAdaptiveSampling) + per-pixel freeze (usePixelFreeze)
	useAdaptiveSampling: { uniform: 'useAdaptiveSampling', reset: true },
	noiseThreshold: { uniform: 'noiseThreshold', reset: true },
	adaptiveMinSamples: { uniform: 'adaptiveMinSamples', reset: true },
	adaptiveStopFraction: { uniform: 'adaptiveStopFraction', reset: true },
	usePixelFreeze: { uniform: 'usePixelFreeze', reset: true },
	pixelFreezeThreshold: { uniform: 'pixelFreezeThreshold', reset: true },
	pixelFreezeStability: { uniform: 'pixelFreezeStability', reset: true },
	convergenceOverlay: { handler: 'handleConvergenceOverlay', reset: false },
	enableEmissiveTriangleSampling: { uniform: 'enableEmissiveTriangleSampling', reset: true },
	emissiveBoost: { uniform: 'emissiveBoost', reset: true },
	visMode: { uniform: 'visMode', reset: true },
	debugVisScale: { uniform: 'debugVisScale', reset: true },

	// ── Multi-stage / special handling ────────────────────────────

	cameraProjection: { handler: 'handleCameraProjection', reset: true },
	panoramaLonRange: { handler: 'handlePanoramaLonRange', reset: true },
	panoramaLatRange: { handler: 'handlePanoramaLatRange', reset: true },
	interactionModeEnabled: { handler: 'handleInteractionModeEnabled', reset: false },
	maxSamples: { handler: 'handleMaxSamples', reset: false },
	transparentBackground: { handler: 'handleTransparentBackground' },
	backgroundColor: { handler: 'handleBackgroundColor', reset: true },
	exposure: { handler: 'handleExposure' },
	saturation: { handler: 'handleSaturation' },
	whiteBalance: { handler: 'handleWhiteBalance' },
	renderLimitMode: { handler: 'handleRenderLimitMode' },
	renderTimeLimit: { handler: 'handleRenderTimeLimit', reset: false },
	renderMode: { handler: 'handleRenderMode' },
	integrator: { handler: 'handleIntegrator', reset: true },
	shadowRays: { handler: 'handleShadowRays', reset: true },
	pathRegularization: { handler: 'handlePathRegularization', reset: true },
	environmentRotation: { handler: 'handleEnvironmentRotation' },
	// Read when the kernels next build.
	wavefrontSortMaterials: { handler: 'handleWavefrontSortMaterials', reset: false },
	// No target: read when a model loads (setMaxTextureSize() also reprocesses the scene now).
	maxTextureSize: { reset: false },
	areaLightIntensityScale: { reset: false },
	// Does nothing: kept so hosts that set it still run (the hardware search was withdrawn in 12.12.1).
	hardwareRayTracing: { reset: false },

};

/** Provenance tags for getEffective(). Add-only — hosts branch on them. */
export const SETTING_SOURCE = Object.freeze( {
	DEFAULT: 'default',
	HOST: 'host',
	SCENE_METADATA: 'scene-metadata',
	MODE_PRESET: 'mode-preset',
} );

/**
 * Single source of truth for all render parameters.
 *
 * Replaces the 48 property initializations and 22+ boilerplate setter
 * methods that were duplicated across PathTracerApp and UniformManager.
 *
 * Usage:
 *   settings.set('maxBounces', 8);
 *   settings.get('maxBounces');               // 8
 *   settings.setMany({ maxBounces: 8, exposure: 1.5 });
 */
export class RenderSettings extends EventDispatcher {

	/**
	 * @param {Object} [defaults]
	 * @param {Object} [options]
	 * @param {import('./EngineIssues.js').IssueLog} [options.issues] - records unroutable keys
	 */
	constructor( defaults = ENGINE_DEFAULTS, { issues = null } = {} ) {

		super();

		this._issues = issues;

		/** Default values, kept for keys another layer defines later */
		this._defaults = defaults;

		/** @type {Map<string, Object>} - the core's routes and those other layers define */
		this._routes = new Map( Object.entries( SETTING_ROUTES ) );

		/** @type {Map<string, *>} */
		this._values = new Map();

		/** @type {Map<string, string>} - see getEffective() */
		this._sources = new Map();
		this._clampWarned = new Set();

		/** @type {import('./pathtracer/PathTracer.js').PathTracer|null} */
		this._pathTracer = null;

		/** @type {Function|null} - Callback to reset accumulation */
		this._resetCallback = null;

		/** @type {Object<string, Function>} - Named handlers for multi-stage settings */
		this._handlers = {};

		// Initialize values from ENGINE_DEFAULTS
		this._initDefaults( defaults );

	}

	/**
	 * Wires the core's settings to their targets. Called by the renderer during init().
	 *
	 * @param {Object} params
	 * @param {Object} params.stages           - Pipeline stages { pathTracer, compositor }
	 * @param {Function} params.resetCallback   - Called to reset accumulation
	 * @param {Function} [params.reconcileCompletion] - Called when completion limits change
	 * @param {Function} [params.applyExposure] - Shows a new `exposure`
	 * @param {Function} [params.onCameraProjection] - The camera's side of a `cameraProjection` change
	 */
	bind( params ) {

		this._pathTracer = params.stages.pathTracer;
		this._resetCallback = params.resetCallback;
		this._handlers = this._buildHandlers( params );

	}

	/**
	 * Adds a setting of another layer — the viewer's, or an add-on's — with the same provenance, events, session
	 * saving and reset as the core's. The layer brings its own default.
	 * @param {string} key
	 * @param {Object} route
	 * @param {*} [route.default] - the value until someone sets one; else the one this store was built with
	 * @param {function(*, *): void} route.apply - called with ( value, prev ) on every change, and by applyAll()
	 * @param {boolean} [route.reset=true] - reset accumulation after a change
	 */
	define( key, { default: initial, apply, reset = true } ) {

		if ( this._routes.has( key ) ) throw new Error( `setting "${key}" is already defined` );
		this._routes.set( key, { apply, reset } );
		const value = initial !== undefined ? initial : this._defaults[ key ];
		if ( ! this._values.has( key ) && value !== undefined ) {

			this._values.set( key, value );
			this._sources.set( key, SETTING_SOURCE.DEFAULT );

		}

	}

	/**
	 * Builds handler functions for multi-stage settings that can't
	 * be routed with a simple uniform forward.
	 */
	_buildHandlers( { stages, resetCallback, reconcileCompletion, applyExposure, onCameraProjection, onFogBounds } ) {

		// UniformManager copies into the existing node, so one scratch vector serves every write.
		const panoScratch = new Vector2();
		const setPanoRange = ( uniform, value ) => {

			panoScratch.set( value?.[ 0 ] ?? 0, value?.[ 1 ] ?? 0 ).multiplyScalar( MathUtils.DEG2RAD );
			stages.pathTracer?.setUniform( uniform, panoScratch );

		};

		return {

			handleCameraProjection: ( value ) => {

				stages.pathTracer?.setUniform( 'cameraProjection', CAMERA_PROJECTION_IDS[ value ] ?? CAMERA_PROJECTION_IDS.perspective );
				onCameraProjection?.( value );

			},

			handleDofMode: ( value ) => stages.pathTracer?.setUniform( 'dofMode', value === 'look' ? 1 : 0 ),

			handlePanoramaLonRange: ( value ) => setPanoRange( 'panoLonRange', value ),

			handlePanoramaLatRange: ( value ) => setPanoRange( 'panoLatRange', value ),

			handleTransparentBackground: ( value ) => {

				stages.pathTracer?.setUniform( 'transparentBackground', value );
				stages.compositor?.setTransparentBackground( value );

			},

			handleBackgroundColor: ( value ) => {

				// Accept a hex string ('#rrggbb') or a Color; THREE.Color converts sRGB → linear working
				// space, which is what the shader adds to radiance.
				const c = value?.isColor ? value : new Color( value );
				stages.pathTracer?.setUniform( 'backgroundColor', c );

			},

			// The box is measured only while there is fog: off, nothing reads it.
			handleSampleClamp: ( value ) => stages.pathTracer?.setUniform( 'sampleClamp', Math.max( Number( value ) || 0, 0 ) ),
			handlePixelFilter: ( value ) => stages.pathTracer?.setPixelFilter?.( value ),
			handlePixelFilterRadius: ( value ) => stages.pathTracer?.setUniform( 'pixelFilterRadius', Math.max( Number( value ) || 0, 0 ) ),
			handleSamplerSeed: ( value ) => stages.pathTracer?.setSamplerSeed?.( value ),

			handleFogDensity: ( value ) => {

				stages.pathTracer?.setUniform( 'fogDensity', Math.max( Number( value ) || 0, 0 ) );
				onFogBounds?.();

			},

			handleFogColor: ( value ) => {

				stages.pathTracer?.setUniform( 'fogColor', value?.isColor ? value : new Color( value ) );

			},

			// HG at |g| < 0.001 is drawn as isotropic (sampleHenyeyGreenstein), so it is evaluated as isotropic too.
			handleFogAnisotropy: ( value ) => {

				const g = MathUtils.clamp( Number( value ) || 0, - 0.95, 0.95 );
				stages.pathTracer?.setUniform( 'fogAnisotropy', Math.abs( g ) < 0.001 ? 0 : g );

			},

			handleFogBounds: () => onFogBounds?.(),

			handleFogHeightFalloff: ( value ) => {

				stages.pathTracer?.setUniform( 'fogHeightFalloff', Math.max( Number( value ) || 0, 0 ) );

			},

			handleExposure: ( value ) => {

				applyExposure?.( value );

			},

			handleSaturation: ( value ) => {

				stages.compositor?.setSaturation( value );

			},

			handleWhiteBalance: ( value ) => {

				stages.compositor?.setWhiteBalance( value );

			},

			handleConvergenceOverlay: ( value ) => {

				stages.pathTracer?.setConvergenceOverlay?.( value );
				stages.compositor?.setConvergenceOverlay( value );

				// With adaptive sampling off nothing kept m2 current, so the estimate has no history to
				// read — restart accumulation so it self-inits at frame 0 instead of painting stale error.
				if ( value && ! this.get( 'useAdaptiveSampling' ) ) resetCallback?.();

			},

			handleRenderLimitMode: ( value ) => {

				stages.pathTracer?.setRenderLimitMode?.( value, this.get( 'renderTimeLimit' ) );
				reconcileCompletion?.();

			},

			handleMaxSamples: ( value ) => {

				stages.pathTracer?.setUniform( 'maxSamples', value );
				stages.pathTracer?.updateCompletionThreshold();
				reconcileCompletion?.();

			},

			// Arming or disarming the deadline lifts or restores the ceiling in 'timeOnly'.
			handleRenderTimeLimit: ( value ) => {

				stages.pathTracer?.setRenderLimitMode?.( this.get( 'renderLimitMode' ), value );
				reconcileCompletion?.();

			},

			handleRenderMode: ( value ) => {

				stages.pathTracer?.setUniform( 'renderMode', parseInt( value ) );

			},

			handleIntegrator: ( value ) => {

				stages.pathTracer?.setIntegrator?.( value );

			},

			handleShadowRays: ( value ) => {

				stages.pathTracer?.setShadowRays?.( value );

			},

			handlePathRegularization: ( value ) => {

				stages.pathTracer?.setPathRegularization?.( value );

			},

			handleEnvironmentRotation: ( value ) => {

				stages.pathTracer?.environment.setEnvironmentRotation( value );

			},

			handleWavefrontSortMaterials: ( value ) => {

				if ( stages.pathTracer ) stages.pathTracer.sortMaterials = value;

			},

			handleInteractionModeEnabled: ( value ) => {

				stages.pathTracer?.setInteractionModeEnabled( value );

			},

		};

	}

	/**
	 * Sets a single render parameter.
	 * @param {string} key
	 * @param {*}      value
	 * @param {Object}  [options]
	 * @param {boolean} [options.reset]  - Override the route's default reset behavior
	 * @param {boolean} [options.silent] - Suppress the settingChanged event
	 */
	set( key, value, { reset, silent, source = SETTING_SOURCE.HOST } = {} ) {

		const applied = this._applyOne( key, value, source );
		if ( ! applied?.route ) return;

		const shouldReset = reset !== undefined ? reset : ( applied.route.reset ?? true );
		if ( shouldReset ) this._resetCallback?.();

		if ( ! silent ) {

			this.dispatchEvent( { type: EngineEvents.SETTING_CHANGED, key, value: applied.value, prev: applied.prev } );

		}

	}

	/**
	 * Batch-update multiple settings. Only calls reset() once at the end.
	 * @param {Object} updates - Key/value pairs
	 * @param {Object} [options]
	 * @param {boolean} [options.silent] - Suppress settingChanged events
	 * @param {boolean} [options.reset]  - Override the routes' default reset behavior
	 * @param {string}  [options.source] - Provenance tag; see SETTING_SOURCE
	 */
	setMany( updates, { silent, reset, source = SETTING_SOURCE.HOST } = {} ) {

		let needsReset = false;

		for ( const [ key, value ] of Object.entries( updates ) ) {

			const applied = this._applyOne( key, value, source );
			if ( ! applied?.route ) continue;

			if ( applied.route.reset ?? true ) needsReset = true;

			if ( ! silent ) {

				this.dispatchEvent( { type: EngineEvents.SETTING_CHANGED, key, value: applied.value, prev: applied.prev } );

			}

		}

		const shouldReset = reset !== undefined ? reset : needsReset;
		if ( shouldReset ) this._resetCallback?.();

	}

	/**
	 * Stores one value, tags its provenance and pushes it to its stage.
	 * @returns {?{route: ?Object, prev: *, value: *}} null when the value did not change; `value` as stored
	 * @private
	 */
	_applyOne( key, value, source ) {

		const route = this._routes.get( key );
		const held = route && ( value > route.max ? route.max : value < route.min ? route.min : value );
		if ( route && held !== value ) {

			if ( ! this._clampWarned.has( key ) ) this._issues?.warn( ISSUE_CODES.SETTING_IGNORED, `"${key}" ${value} is past what a path can count, ${route.min}–${route.max}: ${held} is used`, { setting: key, value, used: held } );
			this._clampWarned.add( key );
			value = held;

		}

		const prev = this._values.get( key );
		if ( prev === value ) return null;

		this._values.set( key, value );
		this._sources.set( key, source );

		if ( ! route ) {

			this._reportUnknownKey( key );
			return { route: null, prev, value };

		}

		this._applyRoute( route, value, prev );
		return { route, prev, value };

	}

	/** Stored but never applied: a typo becoming a wrong image. @private */
	_reportUnknownKey( key ) {

		this._issues?.record(
			ISSUE_CODES.SETTING_UNKNOWN_KEY,
			`unknown setting "${key}" — stored but never applied to any stage`,
			{ key }
		);

	}

	get( key ) {

		return this._values.get( key );

	}

	/**
	 * Every live setting with the value in force and who put it there. `routed: false` means
	 * stored but reaching no stage — see _reportUnknownKey.
	 *
	 * @returns {Object<string, {value: *, source: string, routed: boolean}>}
	 */
	getEffective() {

		const out = {};

		for ( const [ key, value ] of this._values ) {

			out[ key ] = {
				value,
				source: this._sources.get( key ) ?? SETTING_SOURCE.DEFAULT,
				routed: this._routes.has( key ),
			};

		}

		return out;

	}

	getAll() {

		return Object.fromEntries( this._values );

	}

	/** The settings a host set, as portable values (see Portable.js): what a session restores. */
	serialize() {

		const out = {};
		for ( const [ key, value ] of this._values ) {

			if ( this._sources.get( key ) !== SETTING_SOURCE.HOST || ! this._routes.has( key ) ) continue;
			const portable = toPortable( value );
			if ( portable !== undefined ) out[ key ] = portable;

		}

		return out;

	}

	/**
	 * Applies {@link serialize}'s values as host settings, once reset at the end. Keys this engine
	 * no longer routes are left out rather than recorded as unknown.
	 * @returns {string[]} the keys left out
	 */
	restore( values ) {

		const known = {};
		const unknown = [];
		for ( const [ key, value ] of Object.entries( values ?? {} ) ) {

			if ( this._routes.has( key ) ) known[ key ] = fromPortable( value );
			else unknown.push( key );

		}

		this.setMany( known );
		return unknown;

	}

	/**
	 * Pushes all stored values to their target stages.
	 * Called after loadSceneData() to ensure GPU uniforms match stored values.
	 */
	applyAll() {

		for ( const [ key, value ] of this._values ) {

			const route = this._routes.get( key );
			if ( ! route ) continue;

			// prev is undefined on initial apply — handlers should not rely on it
			this._applyRoute( route, value, undefined );

		}

	}

	// ── Private ───────────────────────────────────────────────────

	_applyRoute( route, value, prev ) {

		if ( route.uniform ) {

			this._pathTracer?.setUniform( route.uniform, value );

		} else if ( route.handler ) {

			this._handlers[ route.handler ]?.( value, prev );

		} else {

			route.apply?.( value, prev );

		}

	}

	/**
	 * Populates the values map from ENGINE_DEFAULTS.
	 */
	_initDefaults( defaults ) {

		for ( const key of Object.keys( SETTING_ROUTES ) ) {

			if ( key in defaults ) {

				this._values.set( key, defaults[ key ] );
				this._sources.set( key, SETTING_SOURCE.DEFAULT );

			}

		}

	}

}
