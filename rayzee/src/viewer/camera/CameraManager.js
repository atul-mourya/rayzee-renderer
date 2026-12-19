import { EventDispatcher, Frustum, MathUtils, Matrix4, OrthographicCamera, PerspectiveCamera, Quaternion, Sphere, Spherical, Vector3 } from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EngineEvents, } from '../../EngineEvents.js';
import { CAMERA_PROJECTION_IDS, isPanoramaProjection } from '../../EngineDefaults.js';
import { viewDepth } from './InteractionManager.js';
import { ViewCamera, mirrorSign, viewMatrixOf } from '../../scene/ViewCamera.js';
import { WalkControls } from './WalkControls.js';
import { toPortable, fromPortable } from '../../Portable.js';
import { createLogger } from '../../Logger.js';

const log = createLogger( 'camera' );
const _forward = /*@__PURE__*/ new Vector3(), _offset = /*@__PURE__*/ new Vector3(), _across = /*@__PURE__*/ new Vector3(), _aim = /*@__PURE__*/ new Vector3();
const _centre = /*@__PURE__*/ new Vector3(), _size = /*@__PURE__*/ new Vector3();
const _sphere = /*@__PURE__*/ new Sphere(), _frustum = /*@__PURE__*/ new Frustum(), _view = /*@__PURE__*/ new Matrix4(), _viewProjection = /*@__PURE__*/ new Matrix4();
const _yAxis = /*@__PURE__*/ new Vector3( 0, 1, 0 );
const _restPosition = /*@__PURE__*/ new Vector3();
const _restQuaternion = /*@__PURE__*/ new Quaternion();
const _spherical = /*@__PURE__*/ new Spherical();

// The horizontal turn follows a mirrored camera's picture (pan reads the camera's matrix already).
// `_rotateLeft`, `_quat`, `_quatInverse`, `_lastTargetPosition`, `_sphericalDelta`, `_scale` and `_panOffset` are three's own:
// re-check on each upgrade.
class ViewOrbitControls extends OrbitControls {

	_rotateLeft( angle ) {

		super._rotateLeft( angle * mirrorSign( this.object ) );

	}

	/** Orbits about `up` and aims with it: an imported camera's own up keeps its roll through the controls' update. */
	setUp( up ) {

		this.object.up.copy( up ).normalize();
		this._quat.setFromUnitVectors( this.object.up, _yAxis );
		this._quatInverse.copy( this._quat ).invert();

	}

	saveState() {

		super.saveState();
		this._clip0 = [ this.object.near, this.object.far ];

	}

	/** The clip planes as they are now are the scene's (a model added widened them): Reset returns to them. */
	keepClip() {

		this._clip0 = [ this.object.near, this.object.far ];

	}

	/** Back to the saved state, the clip planes a fit moved included. */
	reset() {

		if ( this._clip0 ) [ this.object.near, this.object.far ] = this._clip0;
		super.reset();

	}

	/** The target as already seen: moved along the line of sight, the view is the same and nothing restarts. */
	keepView() {

		this._lastTargetPosition.copy( this.target );

	}

	// Three rebuilds the position from angles on every update. With nothing to apply that only rounds: a camera set
	// exactly on an axis moved 2.6 · cos 90° off it, and the core and full engine traced one ray each side of a seam.
	update( deltaTime = null ) {

		const idle = this._sphericalDelta.theta === 0 && this._sphericalDelta.phi === 0 && this._scale === 1 && this._panOffset.lengthSq() === 0;
		if ( ! idle ) return super.update( deltaTime );
		const { position, quaternion } = this.object;
		_restPosition.copy( position );
		_restQuaternion.copy( quaternion );
		const changed = super.update( deltaTime );
		const rounding = 1e-12 * ( 1 + position.distanceTo( this.target ) );
		const turned = Math.max( ...[ 'x', 'y', 'z', 'w' ].map( ( k ) => Math.abs( quaternion[ k ] - _restQuaternion[ k ] ) ) );
		if ( position.distanceTo( _restPosition ) <= rounding && turned <= 1e-12 ) {

			position.copy( _restPosition );
			quaternion.copy( _restQuaternion );

		}

		return changed;

	}

	/** The camera's angles about the target in degrees, round `up` as the controls orbit: see `CameraManager.getOrbitAngles`. */
	getAngles() {

		_spherical.setFromVector3( _offset.subVectors( this.object.position, this.target ).applyQuaternion( this._quat ) );
		return { azimuth: MathUtils.radToDeg( _spherical.theta ), elevation: 90 - MathUtils.radToDeg( _spherical.phi ), distance: _spherical.radius };

	}

	/** Places the camera at these angles about the target (degrees), looking at it. */
	setAngles( azimuth, elevation, distance ) {

		_spherical.set( distance, MathUtils.degToRad( 90 - elevation ), MathUtils.degToRad( azimuth ) ).makeSafe();
		this.object.position.copy( this.target ).add( _offset.setFromSpherical( _spherical ).applyQuaternion( this._quatInverse ) );
		this.update();

	}

}

export const AUTO_FOCUS_DEFAULTS = {
	autoFocusMode: 'auto', // 'manual' | 'auto'
	afScreenPoint: { x: 0.5, y: 0.5 },
	afSmoothingFactor: 0.15,
};

const AF_RESET_THRESHOLD = 0.05;
const AF_FALLBACK_DISTANCE = 10.0;
const AF_SNAP_THRESHOLD = 0.5;

const DEFAULT_CAMERA_SCALE = Object.freeze( new Vector3( 1, 1, 1 ) );

/** The height of an orthographic camera's view in world units, or null for any other camera. */
const orthoHeightOf = camera => camera?.isOrthographicCamera ? ( camera.top - camera.bottom ) / camera.zoom : null;

/**
 * Manages camera creation, switching, auto-focus, and AF point placement.
 *
 * Owns the {@link ViewCamera} and OrbitControls instances.
 * Dispatches events that PathTracerApp relays to external consumers.
 */
export class CameraManager extends EventDispatcher {

	/**
	 * @param {HTMLCanvasElement} canvas - Canvas element for orbit controls
	 */
	constructor( canvas ) {

		super();

		const width = canvas.clientWidth;
		const height = canvas.clientHeight;

		this.camera = new ViewCamera( 60, width / height, 0.01, 1000 );
		this.camera.position.set( 0, 0, 5 );

		this.controls = new ViewOrbitControls( this.camera, canvas );
		this.controls.screenSpacePanning = true;
		this.controls.zoomToCursor = true;
		this.controls.saveState();

		// The wheel zooms an orthographic view: report its height.
		this._reportedOrthoHeight = null;
		this._reportOrthoHeight = this._reportOrthoHeight.bind( this );
		this.controls.addEventListener( 'change', this._reportOrthoHeight );

		this.walkControls = new WalkControls( this.camera, canvas, this.controls );

		this.interactionManager = null;

		/** @type {import('three').Camera[]} */
		this.cameras = [ this.camera ];
		this.currentCameraIndex = 0;

		// Monotonic counter for naming user-added cameras (reset when the list is replaced).
		this._userCameraCounter = 0;

		// Auto-focus state
		this.autoFocusMode = AUTO_FOCUS_DEFAULTS.autoFocusMode;
		this.afScreenPoint = { ...AUTO_FOCUS_DEFAULTS.afScreenPoint };
		this.afSmoothingFactor = AUTO_FOCUS_DEFAULTS.afSmoothingFactor;
		this._lastValidFocusDistance = null;
		this._smoothedFocusDistance = null;
		this._afPointDirty = false;
		this._afForced = false;
		this._afSuspended = false;
		this._afPick = null;

		// Saved state for default camera when switching to model cameras
		this._defaultCameraState = null;

		// Callbacks injected by PathTracerApp
		this._onResize = null;
		this._onReset = null;
		this._getSettings = null;
		this._getSceneBounds = null;
		this._applySettings = null;

	}

	/**
	 * Sets the list of available cameras (default + extracted from model).
	 * @param {import('three').Camera[]} cameras - perspective or orthographic
	 */
	setCameras( cameras ) {

		this.cameras = cameras;
		this._userCameraCounter = 0;
		this.camera.userData.clipStart = 0;
		this.resetAutoFocus();

	}

	/**
	 * Adds a new user camera that snapshots the current render camera's pose,
	 * FOV or orthographic size, clip planes, and orbit target. The snapshot is a standalone
	 * template appended to the list; switching to it restores this exact framing.
	 *
	 * @param {string} [name] - Optional display name (auto-generated otherwise).
	 * @returns {number} The index of the newly added camera.
	 */
	addCameraFromView( name ) {

		const src = this.camera;
		const cam = src.orthographic
			? new OrthographicCamera( src.left, src.right, src.top, src.bottom, src.near, src.far )
			: new PerspectiveCamera( src.fov, src.aspect, src.near, src.far );
		cam.zoom = src.zoom;
		cam.position.copy( src.position );
		cam.quaternion.copy( src.quaternion );
		cam.scale.copy( src.scale );
		cam.up.copy( src.up );
		cam.updateMatrixWorld( true );

		cam.userData.__rayzeeUserCamera = true;
		cam.userData.__rayzeeEffects = this._captureEffects();
		if ( this.controls ) {

			this._alignTarget();
			cam.userData.__rayzeeOrbitTarget = this.controls.target.clone();

		}

		if ( src.userData.clipStart > 0 ) cam.userData.clipStart = src.userData.clipStart;

		this._userCameraCounter += 1;
		cam.name = name || `View Camera ${this._userCameraCounter}`;

		this.cameras.push( cam );
		return this.cameras.length - 1;

	}

	/**
	 * Removes a user-added camera by index. Built-in (index 0) and
	 * model-embedded cameras are protected and cannot be removed.
	 * If the active camera is removed, falls back to the default camera.
	 *
	 * @param {number} index
	 * @returns {boolean} true if a camera was removed.
	 */
	removeCamera( index ) {

		if ( ! Number.isInteger( index ) || index <= 0 || index >= this.cameras.length ) return false;
		if ( ! this.cameras[ index ]?.userData?.__rayzeeUserCamera ) return false;

		const wasActive = this.currentCameraIndex === index;
		this.cameras.splice( index, 1 );

		if ( wasActive ) {

			// The active camera is gone. Invalidate currentCameraIndex before falling
			// back so switchCamera(0) skips both the (deleted) outgoing-effects save and
			// the default-state save, and runs the restore path instead.
			this.currentCameraIndex = - 1;
			this.switchCamera( 0 );

		} else if ( this.currentCameraIndex > index ) {

			// Indices after the removed slot shift down by one.
			this.currentCameraIndex -= 1;

		}

		return true;

	}

	/**
	 * Returns display names for all available cameras.
	 * @returns {string[]}
	 */
	getCameraNames() {

		if ( ! this.cameras || this.cameras.length === 0 ) return [ 'Default Camera' ];

		return this.cameras.map( ( cam, index ) => {

			if ( index === 0 ) return 'Default Camera';
			return cam.name || `Camera ${index}`;

		} );

	}

	/**
	 * Stores callbacks for camera operations (resize, reset, settings access).
	 * Call once after all managers are ready.
	 *
	 * @param {Object} callbacks
	 * @param {Function} callbacks.onResize     - Trigger viewport resize
	 * @param {Function} callbacks.onReset      - Trigger accumulation reset
	 * @param {Function} callbacks.getSettings  - (key) => value
	 * @param {Function} callbacks.applySettings - (updates) => void, batch-writes render settings
	 * @param {Function} [callbacks.getSceneBounds] - () => Box3, the models' bounds
	 */
	initCallbacks( { onResize, onReset, getSettings, applySettings, getSceneBounds = null } ) {

		this._onResize = onResize;
		this._onReset = onReset;
		this._getSettings = getSettings;
		this._applySettings = applySettings;
		this._getSceneBounds = getSceneBounds;

	}

	// ── Per-camera effects (DOF / focus) ──────────────────────────
	// Each camera keeps its own depth-of-field + focus configuration so effects
	// defined on one camera don't leak to another. State is stored on the camera
	// object's userData and swapped in/out on switchCamera().

	/**
	 * Snapshot the current global DOF/focus settings into a plain object.
	 * focusDistance is stored scaled (as held in RenderSettings).
	 * @returns {Object|null}
	 */
	_captureEffects() {

		const get = this._getSettings;
		if ( ! get ) return null;

		return {
			enableDOF: get( 'enableDOF' ),
			focusDistance: get( 'focusDistance' ),
			aperture: get( 'aperture' ),
			focalLength: get( 'focalLength' ),
			apertureScale: get( 'apertureScale' ),
			anamorphicRatio: get( 'anamorphicRatio' ),
			dofBlur: get( 'dofBlur' ),
			autoFocusMode: this.autoFocusMode,
			afScreenPoint: { ...this.afScreenPoint },
			orthoHeight: this.orthoHeight,
		};

	}

	/**
	 * Apply a previously-captured effects object to the global settings + focus state.
	 * @param {Object} [eff]
	 */
	_applyEffects( eff ) {

		if ( ! eff ) return;

		this._applySettings?.( {
			enableDOF: eff.enableDOF,
			focusDistance: eff.focusDistance,
			aperture: eff.aperture,
			focalLength: eff.focalLength,
			apertureScale: eff.apertureScale,
			anamorphicRatio: eff.anamorphicRatio,
			dofBlur: eff.dofBlur,
		} );

		if ( eff.autoFocusMode !== undefined ) this.setAutoFocusMode( eff.autoFocusMode );
		if ( eff.afScreenPoint ) this.setAFScreenPoint( eff.afScreenPoint.x, eff.afScreenPoint.y );

	}

	/**
	 * Switches the active camera by index.
	 * Uses stored callbacks from initCallbacks() for resize/reset.
	 * @param {number} index
	 * @param {number} [focusDistance] - Override focus distance (falls back to settings)
	 * @param {Function} [onResize]   - Override resize callback
	 * @param {Function} [onReset]    - Override reset callback
	 */
	switchCamera( index, focusDistance, onResize, onReset ) {

		// Use stored callbacks if not provided (backward-compatible signature)
		focusDistance = focusDistance ?? this._getSettings?.( 'focusDistance' );
		onResize = onResize ?? this._onResize;
		onReset = onReset ?? this._onReset;

		if ( ! this.cameras || this.cameras.length === 0 ) return;

		if ( index < 0 || index >= this.cameras.length ) {

			log.warn( `CameraManager: Invalid camera index ${index}. Using default camera.` );
			index = 0;

		}

		// Save the outgoing camera's DOF/focus effects so they can be restored later.
		const outgoing = this.cameras[ this.currentCameraIndex ];
		if ( outgoing ) outgoing.userData.__rayzeeEffects = this._captureEffects();

		// Save default camera state before switching away from it
		if ( this.currentCameraIndex === 0 && index !== 0 ) {

			this._alignTarget();
			this._defaultCameraState = {
				position: this.camera.position.clone(),
				quaternion: this.camera.quaternion.clone(),
				scale: this.camera.scale.clone(),
				fov: this.camera.fov,
				near: this.camera.near,
				far: this.camera.far,
				target: this.controls ? this.controls.target.clone() : null,
			};

		}

		this.currentCameraIndex = index;

		if ( index === 0 && this._defaultCameraState ) {

			// Restore the default camera to its state before the switch
			const s = this._defaultCameraState;
			this.camera.position.copy( s.position );
			this.camera.quaternion.copy( s.quaternion );
			// Clears a mirror picked up from an imported camera; older saved states
			// predate the field and are unmirrored by definition.
			this.camera.scale.copy( s.scale ?? DEFAULT_CAMERA_SCALE );
			this.camera.fov = s.fov;
			this.camera.near = s.near;
			this.camera.far = s.far;
			this.camera.userData.clipStart = 0;
			this._setUp( _yAxis );
			this.camera.updateProjectionMatrix();
			this.camera.updateMatrixWorld( true );

			if ( this.controls && s.target ) {

				this.controls.target.copy( s.target );
				this.controls.update();

			}

		} else {

			this._placeAt( this.cameras[ index ], focusDistance );

		}

		this.resetAutoFocus();

		// A camera left orthographic comes back orthographic; one never visited is what it was made as.
		const incoming = this.cameras[ index ];
		const saved = incoming?.userData?.__rayzeeEffects;
		this._showOrthographic( saved ? saved.orthoHeight : orthoHeightOf( incoming ) );

		// Restore the incoming camera's own DOF/focus effects (if it has any saved;
		// otherwise it inherits the current global config).
		this._applyEffects( saved );

		onResize?.();
		onReset?.();

		this.dispatchEvent( {
			type: EngineEvents.CAMERA_SWITCHED, cameraIndex: index, effects: this._captureEffects(), fov: this.camera.fov,
			cameraProjection: this._getSettings?.( 'cameraProjection' ),
		} );

	}

	/**
	 * Puts the active camera back at the view it starts from: the default camera at the framing the
	 * model loaded with, any other at its own pose and lens. Its effects and projection stay.
	 */
	resetView() {

		const source = this.currentCameraIndex > 0 ? this.cameras[ this.currentCameraIndex ] : null;
		if ( ! source ) {

			this.controls.reset();
			return;

		}

		this._placeAt( source, this._getSettings?.( 'focusDistance' ) );
		const height = orthoHeightOf( source );
		if ( this.camera.orthographic ) this._setView( true, height ? height / 2 : this.camera.orthoHalfHeight );
		this._onReset?.();

	}

	// The view takes a camera's pose and lens, orbiting its saved target or a point ahead at the focus distance.
	_placeAt( source, focusDistance ) {

		this.camera.position.copy( source.position );
		this.camera.quaternion.copy( source.quaternion );
		// An imported camera can carry a mirror (a negative axis scale) that no
		// quaternion can express — a pbrt scene's `Scale -1 1 1`, for one. Copying
		// pose alone would silently un-mirror the view.
		this.camera.scale.copy( source.scale );
		if ( source.isPerspectiveCamera ) this.camera.fov = source.fov;
		this.camera.near = source.near;
		this.camera.far = source.far;
		// Only an imported camera's clip start clips the render: see PathTracerStage._updateCameraUniforms.
		this.camera.userData.clipStart = source.userData?.clipStart ?? 0;
		// Its up too (a pbrt camera's), or the controls' update levels a rolled camera to +y.
		this._setUp( source.up );
		this.camera.updateProjectionMatrix();
		this.camera.updateMatrixWorld( true );

		if ( ! this.controls ) return;

		const savedTarget = source.userData?.__rayzeeOrbitTarget;
		if ( savedTarget ) {

			this.controls.target.copy( savedTarget );

		} else {

			// An imported camera orbits what it looks at once the pick lands; until then, and where it lands on nothing,
			// the model's depth along the view (a fixed 0.8 or 5 turned the view in place before a model 30 km across).
			const forward = new Vector3( 0, 0, - 1 ).applyQuaternion( source.quaternion );
			const depth = this._sceneDepth( forward, this._getSceneBounds?.() ) ?? ( focusDistance || 5.0 );
			this._allowOrbit( depth );
			this.controls.target.copy( this.camera.position ).addScaledVector( forward, depth );
			this._orbitViewedSurface( ( hit ) => {

				const depth = viewDepth( hit.point, this.camera );
				if ( ! ( depth > 0 ) ) return false;
				this.controls.target.copy( this.camera.position ).addScaledVector( forward, depth );

			} );

		}

		this.controls.update();

	}

	/**
	 * How far along `forward` the models lie: the depth of their bounds' centre, at least a twentieth of their size (a
	 * camera inside a room, or one with the models beside it); null without a model. @private
	 */
	_sceneDepth( forward, bounds ) {

		if ( ! bounds || bounds.isEmpty() ) return null;
		const depth = Math.max( _offset.subVectors( bounds.getCenter( _centre ), this.camera.position ).dot( forward ), bounds.getSize( _size ).length() / 20 );
		return Number.isFinite( depth ) ? depth : null;

	}

	/**
	 * After a load. The camera stays where it was unless its view cannot show the models: they lie wholly outside it, or it
	 * stands inside them orbiting a point closer than a hundredth of their size (a fresh camera in a chair modelled in
	 * millimetres; a camera in a room at room scale stays). Then they are framed from its direction. Staying, its orbit
	 * target moves only from that close (`_fitTarget`). A panorama is never framed. @private
	 * @param {number} [aspect] - the picture shape the scene asks for (width ÷ height), applied after the load
	 */
	_fitViewToScene( aspect ) {

		const bounds = this._getSceneBounds?.();
		if ( ! this.controls || ! bounds || bounds.isEmpty() ) return;
		const camera = this.camera;
		const close = camera.position.distanceTo( this.controls.target ) < bounds.getSize( _size ).length() / 100;
		const unseen = ( close && bounds.containsPoint( camera.position ) ) || ! this._inView( bounds );
		if ( unseen && ! isPanoramaProjection( CAMERA_PROJECTION_IDS[ this._getSettings?.( 'cameraProjection' ) ] ) ) this.frameBounds( bounds, { aspect } );
		else this._fitTarget( bounds, close );

	}

	// Whether some of `bounds` is in front of the camera and inside the picture's edges; the clip planes do not count (the
	// render ignores them).
	_inView( bounds ) {

		const camera = this.camera;
		camera.updateMatrixWorld();
		_frustum.setFromProjectionMatrix( _viewProjection.multiplyMatrices( camera.projectionMatrix, viewMatrixOf( camera, _view ) ) );
		const front = _frustum.planes[ 4 ].setFromNormalAndCoplanarPoint( _forward.set( 0, 0, - 1 ).applyQuaternion( camera.quaternion ), camera.position );
		_frustum.planes[ 5 ].copy( front );
		return _frustum.intersectsBox( bounds );

	}

	/**
	 * Frames `bounds` (a Box3) from the camera's own direction: it moves along its view until their bounding sphere fits
	 * the picture, and orbits their centre. An orthographic view is sized to the sphere instead.
	 * @param {import('three').Box3} bounds
	 * @param {{aspect?: number}} [options] - aspect: another picture shape (width ÷ height) they must fit, where narrower
	 * @returns {boolean} whether the view moved (not for empty or unbounded bounds)
	 */
	frameBounds( bounds, { aspect } = {} ) {

		const sphere = bounds.isEmpty() ? null : bounds.getBoundingSphere( _sphere );
		if ( ! ( sphere?.radius > 0 && Number.isFinite( sphere.radius ) ) ) return false;
		const { camera, controls } = this;
		const forward = new Vector3( 0, 0, - 1 ).applyQuaternion( camera.quaternion );
		const half = MathUtils.degToRad( camera.fov ) / 2;
		const shape = aspect > 0 ? Math.min( camera.aspect, aspect ) : camera.aspect;
		// Never nearer than an imported camera's clip start, where its rays begin.
		const distance = Math.max( sphere.radius / Math.sin( Math.min( half, Math.atan( Math.tan( half ) * shape ) ) ), sphere.radius + 1.01 * ( camera.userData.clipStart ?? 0 ) );
		const place = _offset.copy( sphere.center ).addScaledVector( forward, - distance );
		const halfHeight = camera.orthographic ? sphere.radius / Math.min( 1, shape ) : camera.orthoHalfHeight;
		// Already there (a second Zoom to Fit, nothing restarts): that far from the centre and facing it, the target on it. Straight down or up, the fit leaned the
		// target a milliradian off the axis and the view turned to it: that much is the same fit.
		const lean = Math.abs( forward.dot( camera.up ) ) > 1 - 1e-6 ? 2e-3 : 0;
		const toCentre = _aim.subVectors( sphere.center, camera.position );
		const there = Math.abs( toCentre.length() - distance ) <= 1e-9 * Math.max( 1, distance ) && toCentre.angleTo( forward ) <= lean + 1e-9;
		if ( there && ( ! controls || controls.target.distanceTo( sphere.center ) <= ( lean + 1e-9 ) * Math.max( 1, distance ) ) && halfHeight === camera.orthoHalfHeight ) return false;
		camera.position.copy( place );
		// The render ignores the clip planes and picking reads the clip start; the overlays do not: the sphere stays between them.
		camera.near = Math.min( camera.near, Math.max( distance - sphere.radius, distance * 1e-3 ) / 2 );
		camera.far = Math.max( camera.far, 2 * ( distance + sphere.radius ) );
		camera.updateProjectionMatrix();
		camera.updateMatrixWorld();
		if ( controls ) {

			controls.target.copy( sphere.center );
			this._leanIfVertical( forward, distance );
			this._allowOrbit( distance );
			controls.update();

		}

		if ( camera.orthographic ) this._setView( true, halfHeight );
		this._onReset?.();
		return true;

	}

	// The orbit target onto the models when it sits closer than a hundredth of their size (a fresh camera before a large
	// model turned in place and zoomed by centimetres): their depth along the view, then the surface at its centre once
	// the new scene is on the GPU.
	_fitTarget( bounds, close ) {

		const { camera, controls } = this;
		const forward = new Vector3( 0, 0, - 1 ).applyQuaternion( camera.quaternion );
		const depth = close ? this._sceneDepth( forward, bounds ) : null;
		if ( depth === null ) return;

		this._allowOrbit( depth );
		controls.target.copy( camera.position ).addScaledVector( forward, depth );
		controls.update();
		this._orbitViewedSurface( ( hit ) => {

			const depth = viewDepth( hit.point, camera );
			if ( ! ( depth > 0 ) ) return false;
			controls.target.copy( camera.position ).addScaledVector( forward, depth );

		}, { saveState: true } );

	}

	// Zoom limits that let the orbit sit `distance` from its target: limits sized for an earlier scene clamped a new one,
	// and the controls' update moved the camera off its pose.
	_allowOrbit( distance ) {

		const controls = this.controls;
		controls.minDistance = Math.min( controls.minDistance, distance );
		controls.maxDistance = Math.max( controls.maxDistance, distance * 1.1 );

	}

	/**
	 * Hands `place( hit )` the surface at the centre of the view once its pick lands (after a load in progress), then
	 * updates the controls — unless nothing is there, the camera has moved meanwhile, or `place` returns false. `place`
	 * moves the target along the line of sight only, so nothing restarts. `saveState`: Reset Camera orbits it too. @private
	 */
	_orbitViewedSurface( place, { saveState = false } = {} ) {

		const picking = this.interactionManager?.pickSurfaceAsync( 0, 0, { afterLoad: true } );
		if ( ! picking ) return;
		const position = this.camera.position.clone(), quaternion = this.camera.quaternion.clone();
		picking.then( ( hit ) => {

			const camera = this.camera;
			if ( ! hit || ! this.controls || camera.position.distanceTo( position ) > 1e-6 * Math.max( 1, position.length() )
				|| camera.quaternion.angleTo( quaternion ) > 1e-6 ) return;
			if ( place( hit ) === false ) return;
			this._allowOrbit( camera.position.distanceTo( this.controls.target ) );
			this.controls.keepView();
			this.controls.update();
			if ( saveState ) this.controls.saveState();

		}, () => {} );

	}

	/**
	 * Makes the camera orthographic at `height`, or perspective for null, then hands the `cameraProjection`
	 * setting the outcome — after, so its handler finds the camera already there. A 360° panorama stays on
	 * across perspective cameras.
	 * @param {?number} height - in world units
	 */
	_showOrthographic( height ) {

		if ( height > 0 ) this._setView( true, height / 2 );
		else this._setView( false );

		const current = this._getSettings?.( 'cameraProjection' );
		const next = height > 0 ? 'orthographic' : current === 'orthographic' ? 'perspective' : current;
		if ( next !== current ) this._applySettings?.( { cameraProjection: next } );

	}

	/**
	 * The camera's side of the `cameraProjection` setting: set that, not this. Turning orthographic
	 * keeps what the view shows at the orbit target, and turning back moves the camera to keep it.
	 * @param {'perspective' | 'orthographic' | 'equirectangular' | 'equalArea'} projection
	 */
	applyProjection( projection ) {

		const camera = this.camera;
		const orthographic = projection === 'orthographic';
		if ( camera.orthographic === orthographic ) return;

		if ( orthographic ) {

			this._setView( true, this._fittedHalfHeight() );

		} else {

			const target = this.controls.target;
			const distance = this.orthoHeight / 2 / Math.tan( MathUtils.degToRad( camera.fov ) / 2 );
			camera.position.sub( target ).setLength( distance ).add( target );
			this._setView( false );

		}

		this.controls.update();

	}

	/** The height of the view in world units while orthographic, the wheel's zoom included; null otherwise. */
	get orthoHeight() {

		return orthoHeightOf( this.camera );

	}

	/** @param {number} height - the orthographic view's height, in world units */
	setOrthoHeight( height ) {

		if ( ! ( height > 0 ) ) return;
		this._setView( this.camera.orthographic, height / 2 );
		this._onReset?.();

	}

	/** Sizes an orthographic view to show what a perspective one would at the orbit target. */
	fitOrthographic() {

		if ( this.camera.orthographic ) this.setOrthoHeight( 2 * this._fittedHalfHeight() );

	}

	// The one writer of the camera's projection. The wheel's zoom starts over.
	_setView( orthographic, halfHeight = this.camera.orthoHalfHeight ) {

		const camera = this.camera;
		camera.orthographic = orthographic;
		camera.orthoHalfHeight = halfHeight;
		camera.zoom = 1;
		camera.updateProjectionMatrix();
		this._reportOrthoHeight();

	}

	// Half of what a perspective view shows at the orbit target.
	_fittedHalfHeight() {

		return this.camera.position.distanceTo( this.controls.target ) * Math.tan( MathUtils.degToRad( this.camera.fov ) / 2 );

	}

	_reportOrthoHeight() {

		if ( ! this.camera.orthographic ) return;
		const height = this.orthoHeight;
		if ( height === this._reportedOrthoHeight ) return;
		this._reportedOrthoHeight = height;
		this.dispatchEvent( { type: EngineEvents.ORTHO_HEIGHT_UPDATED, height } );

	}

	/**
	 * The orbit camera's place about its target: `azimuth` round its up axis in degrees (for a level camera, up +y: 0 in
	 * front, on +z; 90 on +x), `elevation` above the horizon in degrees (90 looks straight down), and `distance`.
	 * @returns {{ azimuth: number, elevation: number, distance: number }}
	 */
	getOrbitAngles() {

		this._alignTarget();
		return this.controls.getAngles();

	}

	/**
	 * Puts the orbit camera at these angles about its target, looking at it; one left out keeps its value. Elevation stays
	 * within ±89.99°, where the view still knows which way is up, and distance within the controls' min and max (in
	 * orthographic it moves the camera, not the picture's size). The controls' 'change' restarts the render, as an orbit.
	 * @param {{ azimuth?: number, elevation?: number, distance?: number }} angles - degrees, and scene units
	 */
	setOrbitAngles( { azimuth, elevation, distance } = {} ) {

		const now = this.getOrbitAngles();
		this.controls.setAngles( azimuth ?? now.azimuth, MathUtils.clamp( elevation ?? now.elevation, - 89.99, 89.99 ), distance ?? now.distance );

	}

	/**
	 * Focuses the orbit camera on a world-space point.
	 * @param {import('three').Vector3} center
	 */
	focusOn( center ) {

		if ( ! center || ! this.controls ) return;
		this.controls.target.copy( center );
		this.controls.update();
		this._onReset?.();

	}

	/**
	 * Orbit around a target, or walk through the scene first-person (see {@link WalkControls}).
	 * Leaving walk mode orbits around the surface at the centre of the view.
	 * @param {'orbit' | 'walk'} mode
	 */
	setNavigationMode( mode ) {

		const walk = mode === 'walk';
		if ( this.walkControls.enabled === walk ) return;

		const controls = this.controls;
		controls.enableRotate = controls.enablePan = controls.enableZoom = ! walk;
		this.walkControls.enabled = walk;
		if ( walk ) return;

		this.walkControls.release();
		this._orbitViewedSurface( ( hit ) => {

			const distance = MathUtils.clamp( hit.distance, controls.minDistance, controls.maxDistance );
			controls.target.copy( this.camera.position ).addScaledVector( this.camera.getWorldDirection( new Vector3() ), distance );

		} );

	}

	/** @returns {'orbit' | 'walk'} */
	get navigationMode() {

		return this.walkControls.enabled ? 'walk' : 'orbit';

	}

	/** The view's up, through the controls where there are some. @private */
	_setUp( up ) {

		if ( this.controls ) this.controls.setUp( up );
		else this.camera.up.copy( up ).normalize();

	}

	/**
	 * The orbit target onto the camera's line of sight at the distance it was (1 where the camera stands on it), when it
	 * is off that line: the controls' update aims at it, and a host may have aimed the camera with `lookAt` alone. Called
	 * wherever the engine updates the controls or records a view; not per frame, where a host's new target is aimed at.
	 * @private
	 */
	_alignTarget() {

		const { camera, controls } = this;
		if ( ! controls ) return;
		const forward = _forward.set( 0, 0, - 1 ).applyQuaternion( camera.quaternion );
		const offset = _offset.subVectors( controls.target, camera.position );
		const distance = offset.length();
		if ( distance > 0 && offset.dot( forward ) > 0 && _across.crossVectors( offset, forward ).lengthSq() <= 1e-12 * distance * distance ) return;
		controls.target.copy( camera.position ).addScaledVector( forward, distance || 1 );
		this._leanIfVertical( forward, distance || 1 );

	}

	// Straight down or up the controls cannot tell the turn: the target leans a milliradian to the picture's top, as a view
	// orbited there does, or the next update turns the view to face −z.
	_leanIfVertical( forward, distance ) {

		if ( Math.abs( forward.dot( this.camera.up ) ) > 1 - 1e-6 ) this.controls.target.addScaledVector( _across.set( 0, 1, 0 ).applyQuaternion( this.camera.quaternion ), 1e-3 * distance );

	}

	/** Per frame, before rendering. */
	updateControls() {

		this.walkControls.update();
		this.controls.update();

	}

	/**
	 * The current view as a pose: where the camera is, what it looks at, and how much it shows — the
	 * height an orthographic view covers, or what a perspective one covers at its orbit target.
	 * @returns {import('../animation/CameraTrack.js').CameraPose}
	 */
	captureView() {

		const camera = this.camera;
		this._alignTarget();
		const orthoHeight = this.orthoHeight ?? 2 * this._fittedHalfHeight();
		return { position: camera.position.clone(), target: this.controls.target.clone(), fov: camera.fov, orthoHeight };

	}

	/**
	 * Puts the camera at a pose, looking at its target, sized for the projection in use.
	 * @param {import('../animation/CameraTrack.js').CameraPose} pose
	 */
	applyPose( pose ) {

		const camera = this.camera;
		// Keys carry no up: they play level.
		this._setUp( _yAxis );
		camera.position.copy( pose.position );
		camera.lookAt( pose.target );
		this.controls.target.copy( pose.target );

		if ( camera.orthographic ) {

			this._setView( true, pose.orthoHeight / 2 );

		} else {

			camera.fov = pose.fov;
			camera.updateProjectionMatrix();

		}

		camera.updateMatrixWorld();

	}

	// ── Saved sessions ────────────────────────────────────────────

	/**
	 * The live view, every camera's own effects, the cameras the user added and which one is
	 * active, as plain data. The active camera's effects are the render settings themselves.
	 * @returns {Object}
	 */
	serialize() {

		const camera = this.camera;
		const saved = this._defaultCameraState;

		return {
			current: this.currentCameraIndex,
			view: {
				position: camera.position.toArray(),
				quaternion: camera.quaternion.toArray(),
				scale: camera.scale.toArray(),
				up: camera.up.toArray(),
				fov: camera.fov,
				near: camera.near,
				far: camera.far,
				clipStart: camera.userData.clipStart ?? 0,
				zoom: camera.zoom,
				orthographic: !! camera.orthographic,
				orthoHalfHeight: camera.orthoHalfHeight,
				target: this.controls.target.toArray(),
			},
			defaultView: saved ? {
				position: saved.position.toArray(),
				quaternion: saved.quaternion.toArray(),
				scale: saved.scale.toArray(),
				fov: saved.fov,
				near: saved.near,
				far: saved.far,
				target: saved.target?.toArray() ?? null,
			} : null,
			navigationMode: this.navigationMode,
			autoFocus: { mode: this.autoFocusMode, point: { ...this.afScreenPoint } },
			cameras: this.cameras.map( ( cam, index ) => {

				const entry = { index, name: cam.name ?? '', effects: toPortable( cam.userData?.__rayzeeEffects ) ?? null };
				if ( index === 0 || ! cam.userData?.__rayzeeUserCamera ) return entry;

				return {
					...entry,
					user: true,
					orthographic: !! cam.isOrthographicCamera,
					frustum: cam.isOrthographicCamera ? [ cam.left, cam.right, cam.top, cam.bottom ] : null,
					fov: cam.fov ?? null,
					aspect: cam.aspect ?? null,
					near: cam.near,
					far: cam.far,
					clipStart: cam.userData.clipStart ?? 0,
					zoom: cam.zoom,
					position: cam.position.toArray(),
					quaternion: cam.quaternion.toArray(),
					scale: cam.scale.toArray(),
					up: cam.up.toArray(),
					orbitTarget: cam.userData.__rayzeeOrbitTarget?.toArray() ?? null,
				};

			} ),
		};

	}

	/**
	 * Puts back what {@link serialize} recorded, against the cameras this load produced. A model
	 * camera is matched by index and name; one that no longer matches keeps its own effects.
	 * Restore render settings first: this sets the exact view after any projection change they made.
	 * @param {Object} state
	 * @returns {{mismatched: string[]}} model cameras whose saved effects were not applied
	 */
	restore( state ) {

		const mismatched = [];
		if ( ! state ) return { mismatched };

		this.cameras = this.cameras.filter( cam => ! cam.userData?.__rayzeeUserCamera );
		const indexMap = new Map();

		for ( const entry of state.cameras ?? [] ) {

			if ( entry.user ) {

				const cam = entry.orthographic
					? new OrthographicCamera( ...entry.frustum, entry.near, entry.far )
					: new PerspectiveCamera( entry.fov, entry.aspect, entry.near, entry.far );
				cam.name = entry.name;
				cam.zoom = entry.zoom ?? 1;
				cam.position.fromArray( entry.position );
				cam.quaternion.fromArray( entry.quaternion );
				cam.scale.fromArray( entry.scale );
				if ( entry.up ) cam.up.fromArray( entry.up );
				cam.updateProjectionMatrix();
				cam.updateMatrixWorld( true );
				cam.userData.__rayzeeUserCamera = true;
				cam.userData.__rayzeeEffects = fromPortable( entry.effects );
				if ( entry.clipStart > 0 ) cam.userData.clipStart = entry.clipStart;
				if ( entry.orbitTarget ) cam.userData.__rayzeeOrbitTarget = new Vector3().fromArray( entry.orbitTarget );
				indexMap.set( entry.index, this.cameras.length );
				this.cameras.push( cam );
				continue;

			}

			const cam = this.cameras[ entry.index ];
			if ( ! cam || ( entry.index > 0 && ( cam.name ?? '' ) !== entry.name ) ) {

				mismatched.push( entry.name );
				continue;

			}

			indexMap.set( entry.index, entry.index );
			if ( entry.effects ) cam.userData.__rayzeeEffects = fromPortable( entry.effects );

		}

		this._userCameraCounter = this.cameras.filter( cam => cam.userData?.__rayzeeUserCamera ).length;
		this.currentCameraIndex = indexMap.get( state.current ) ?? 0;

		const d = state.defaultView;
		this._defaultCameraState = d ? {
			position: new Vector3().fromArray( d.position ),
			quaternion: new Quaternion().fromArray( d.quaternion ),
			scale: new Vector3().fromArray( d.scale ),
			fov: d.fov,
			near: d.near,
			far: d.far,
			target: d.target ? new Vector3().fromArray( d.target ) : null,
		} : null;

		if ( state.navigationMode ) this.setNavigationMode( state.navigationMode );

		const v = state.view;
		if ( v ) {

			const camera = this.camera;
			camera.position.fromArray( v.position );
			camera.quaternion.fromArray( v.quaternion );
			camera.scale.fromArray( v.scale );
			camera.fov = v.fov;
			camera.near = v.near;
			camera.far = v.far;
			camera.userData.clipStart = v.clipStart ?? 0;
			this._setView( v.orthographic, v.orthoHalfHeight );
			camera.zoom = v.zoom ?? 1;
			camera.updateProjectionMatrix();
			camera.updateMatrixWorld( true );
			this.controls.target.fromArray( v.target );
			// A session without `up` is level.
			this._setUp( v.up ? _offset.fromArray( v.up ) : _yAxis );
			this._alignTarget();
			this.controls.update();
			// Exactly as saved, past the rounding of the update's aim.
			camera.position.fromArray( v.position );
			camera.quaternion.fromArray( v.quaternion );
			camera.updateMatrixWorld( true );

		}

		if ( state.autoFocus ) {

			this.setAutoFocusMode( state.autoFocus.mode );
			this.setAFScreenPoint( state.autoFocus.point.x, state.autoFocus.point.y );

		}

		this.resetAutoFocus();
		this._reportOrthoHeight();
		this.dispatchEvent( {
			type: EngineEvents.CAMERA_SWITCHED, cameraIndex: this.currentCameraIndex, effects: this._captureEffects(), fov: this.camera.fov,
			cameraProjection: this._getSettings?.( 'cameraProjection' ),
		} );

		return { mismatched };

	}

	// ── Aliases (match Sub-API surface) ───────────────────────────

	/** The active camera, a {@link ViewCamera}. */
	get active() {

		return this.camera;

	}

	/** @see getCameraNames */
	getNames() {

		return this.getCameraNames();

	}

	// ── Auto-Focus ────────────────────────────────────────────────

	setAutoFocusMode( mode ) {

		this.autoFocusMode = mode;

		if ( mode !== 'manual' ) {

			this._smoothedFocusDistance = null;
			this._afPointDirty = true;

		}

	}

	/** Forget what auto-focus last measured: it belonged to another model or viewpoint. */
	resetAutoFocus() {

		this._lastValidFocusDistance = null;
		this._smoothedFocusDistance = null;
		this._afPointDirty = true;

	}

	setAFScreenPoint( x, y ) {

		this.afScreenPoint = { x, y };
		this._afPointDirty = true;

	}

	enterAFPointPlacementMode() {

		this.interactionManager?.enterAFPointPlacementMode();

	}

	exitAFPointPlacementMode() {

		this.interactionManager?.exitAFPointPlacementMode();

	}

	/**
	 * Per-frame auto-focus update. Called in animate() before pipeline.render().
	 *
	 * @param {Object} params
	 * @param {Object} params.assetLoader
	 * @param {number} params.currentFocusDistance
	 * @param {import('../../pathtracer/PathTracer.js').PathTracer} params.pathTracer
	 * @param {Function} params.setFocusDistance - Callback to update uniform + settings
	 * @param {Function} params.softReset       - Callback for soft accumulation reset
	 * @param {Function} params.hardReset       - Callback for hard accumulation reset
	 * @param {Function} [params.wake]          - Restarts a stopped render loop
	 */
	updateAutoFocus( ctx ) {

		const context = ctx || this._afContext;
		if ( ! context || ! this.interactionManager ) return;
		const { assetLoader, currentFocusDistance, pathTracer, setFocusDistance, softReset, hardReset, wake } = context;

		if ( this.autoFocusMode === 'manual' ) return;

		// Depth-of-field is the only consumer of the auto-focus distance. With DOF
		// off (the default) the per-frame scene raycast is pure waste, so skip it.
		// A panorama pauses it too: Raycaster.setFromCamera only knows a frustum.
		// Re-snap on the frame it resumes so focus is correct immediately
		// rather than racking from a stale smoothed value.
		if ( ! pathTracer?.enableDOF?.value || isPanoramaProjection( pathTracer.cameraProjection?.value ) ) {

			this._afSuspended = true;
			return;

		}

		if ( this._afSuspended ) {

			this._afSuspended = false;
			this._smoothedFocusDistance = null;

		}

		// Lock focus during active tiled final rendering
		const stage = pathTracer;
		if ( stage?.isReady
			&& stage.renderMode?.value === 1
			&& stage.frameCount > 0
			&& ! stage.isComplete ) return;

		const hitPoint = this._pickFocusPoint( stage.resetCount, wake );
		if ( hitPoint === undefined ) return;

		let rawDistance;
		if ( hitPoint ) {

			rawDistance = viewDepth( hitPoint, this.camera );
			this._lastValidFocusDistance = rawDistance;

		} else {

			if ( this._lastValidFocusDistance !== null ) {

				rawDistance = this._lastValidFocusDistance;

			} else {

				// Nothing under the AF point on a fresh view: focus where the camera orbits.
				const depth = this.controls ? viewDepth( this.controls.target, this.camera ) : 0;
				rawDistance = depth > 0 ? depth : AF_FALLBACK_DISTANCE * ( assetLoader?.getSceneScale() || 1.0 );
				this._lastValidFocusDistance = rawDistance;

			}

		}

		const forceReset = this._afForced;
		this._afForced = false;

		// Temporal smoothing
		if ( forceReset || this._smoothedFocusDistance === null || this._smoothedFocusDistance === 0 ) {

			this._smoothedFocusDistance = rawDistance;

		} else {

			const changeFraction = Math.abs( rawDistance - this._smoothedFocusDistance )
				/ this._smoothedFocusDistance;

			if ( changeFraction > AF_SNAP_THRESHOLD ) {

				this._smoothedFocusDistance = rawDistance;

			} else {

				this._smoothedFocusDistance += this.afSmoothingFactor
					* ( rawDistance - this._smoothedFocusDistance );

			}

		}

		const prevFocus = currentFocusDistance;
		const newFocus = this._smoothedFocusDistance;

		if ( forceReset || prevFocus === 0 || Math.abs( newFocus - prevFocus ) / Math.max( prevFocus, 0.001 ) > 0.001 ) {

			setFocusDistance( newFocus );

			const scale = assetLoader?.getSceneScale() || 1.0;
			this.dispatchEvent( { type: EngineEvents.AUTO_FOCUS_UPDATED, distance: newFocus / scale, worldDistance: newFocus } );

			const changeRatio = Math.abs( newFocus - prevFocus ) / Math.max( prevFocus, 0.001 );
			if ( forceReset ) {

				hardReset?.();

			} else if ( changeRatio > AF_RESET_THRESHOLD ) {

				softReset?.();

			}

		}

	}

	/**
	 * Picks again only on a new view or AF point, or a render reset, which every scene change makes. A pick lands a frame
	 * or so later and the last point serves meanwhile; undefined until the first lands, and until a fresh start's does
	 * (a new model, mode or AF point), which then resets the render. @private
	 */
	_pickFocusPoint( resetCount, wake ) {

		const camera = this.camera;
		const { x, y } = this.afScreenPoint;
		const last = this._afPick ??= {
			point: new Vector3(), hit: false, resetCount: NaN, x: NaN, y: NaN, view: new Matrix4(), projection: new Matrix4(),
			awaiting: true, pending: false, again: false, againForced: false, wake: null,
		};
		last.wake = wake;

		if ( this._afPointDirty || resetCount !== last.resetCount || x !== last.x || y !== last.y
			|| ! last.view.equals( camera.matrixWorld ) || ! last.projection.equals( camera.projectionMatrix ) ) {

			const forced = this._afPointDirty;
			this._afPointDirty = false;
			if ( forced ) last.awaiting = true;
			last.resetCount = resetCount;
			last.x = x;
			last.y = y;
			last.view.copy( camera.matrixWorld );
			last.projection.copy( camera.projectionMatrix );
			this._requestFocusPick( forced );

		}

		if ( last.awaiting ) return undefined;
		return last.hit ? last.point : null;

	}

	/** One focus pick in flight at most: the next waits for it and takes the newest AF point and view. @private */
	_requestFocusPick( forced ) {

		const last = this._afPick;
		if ( last.pending ) {

			last.again = true;
			last.againForced ||= forced;
			return;

		}

		last.pending = true;
		last.again = false;
		last.againForced = false;
		const awaited = last.awaiting;
		const land = ( hit ) => {

			last.hit = !! hit;
			if ( hit ) last.point.copy( hit.point );
			if ( awaited ) {

				last.awaiting = false;
				if ( forced ) this._afForced = true;

			}

			// The frame that asked may have been a finished render's last.
			last.wake?.();

		};

		const { x, y } = this.afScreenPoint;
		// AF screen point (0 to 1, y down) to NDC.
		Promise.resolve( this.interactionManager?.pickSurfaceAsync( x * 2 - 1, 1 - y * 2 ) ).then( land, () => land( null ) ).finally( () => {

			last.pending = false;
			if ( last.again && this.interactionManager ) this._requestFocusPick( last.againForced );

		} );

	}

	/**
	 * Deferred dependency injection — InteractionManager needs the camera
	 * in its constructor, so it can't be passed during CameraManager creation.
	 * @param {import('./InteractionManager.js').InteractionManager} interactionManager
	 */
	setInteractionManager( interactionManager ) {

		this.interactionManager = interactionManager;

	}

	/**
	 * Initialises the stable auto-focus context. Call once after all
	 * managers and stages are ready. CameraManager stores the context
	 * and `updateAutoFocus()` reads from it each frame — no per-frame allocation.
	 *
	 * @param {Object} deps
	 * @param {import('../../loaders/AssetLoader.js').AssetLoader} deps.assetLoader
	 * @param {import('../../pathtracer/PathTracer.js').PathTracer} deps.pathTracer
	 * @param {import('../../RenderSettings.js').RenderSettings} deps.settings
	 * @param {Function}                        deps.softReset
	 * @param {Function}                        deps.hardReset
	 * @param {Function}                        deps.wake
	 */
	initAutoFocus( { assetLoader, pathTracer, settings, softReset, hardReset, wake } ) {

		this._afContext = {
			assetLoader,
			pathTracer,
			setFocusDistance: ( d ) => settings.set( 'focusDistance', d, { silent: true } ),
			softReset,
			hardReset,
			wake,
		};

		// Live getter — reads current value without allocation
		Object.defineProperty( this._afContext, 'currentFocusDistance', {
			get: () => settings.get( 'focusDistance' ),
		} );

	}

	dispose() {

		this.walkControls?.dispose();
		this.controls?.removeEventListener( 'change', this._reportOrthoHeight );
		this.controls?.dispose();
		// It holds the app.
		this._getSceneBounds = null;

	}

}
