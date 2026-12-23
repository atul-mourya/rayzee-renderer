import { describe, it, expect, vi } from 'vitest';
import { Bone, Box3, BoxGeometry, Float32BufferAttribute, Group, Mesh, OrthographicCamera, PerspectiveCamera, Quaternion, Scene, Skeleton, SkinnedMesh, Uint16BufferAttribute, Vector3 } from 'three';
import { CameraManager } from '@/core/viewer/camera/CameraManager.js';
import { PathTracerApp } from '@/core/viewer/PathTracerApp.js';
import { InteractionManager } from '@/core/viewer/camera/InteractionManager.js';
import { EngineEvents } from '@/core/EngineEvents.js';

function canvas() {

	const doc = new EventTarget();
	doc.defaultView = new EventTarget();
	const element = new EventTarget();
	Object.assign( element, { ownerDocument: doc, clientWidth: 800, clientHeight: 400, style: {}, getRootNode: () => doc } );
	return element;

}

// The engine's side of the settings: the projection lives there, and its handler calls back.
function manager() {

	const cm = new CameraManager( canvas() );
	const settings = { cameraProjection: 'perspective', focusDistance: 5 };
	cm.initCallbacks( {
		onResize: vi.fn(),
		onReset: vi.fn(),
		getSettings: key => settings[ key ],
		applySettings: updates => {

			Object.assign( settings, updates );
			if ( updates.cameraProjection ) cm.applyProjection( updates.cameraProjection );

		},
	} );

	const setProjection = projection => cm._applySettings( { cameraProjection: projection } );

	cm.camera.position.set( 0, 3, 8 );
	cm.controls.target.set( 0, 0, 0 );
	cm.controls.update();
	return { cm, settings, setProjection };

}

// Half the height the view covers at the orbit target.
const halfHeightAtTarget = cm => cm.camera.isOrthographicCamera
	? cm.camera.orthoHalfHeight / cm.camera.zoom
	: cm.camera.position.distanceTo( cm.controls.target ) * Math.tan( cm.camera.fov * Math.PI / 360 ) / cm.camera.zoom;

describe( 'CameraManager projection', () => {

	it( 'turns orthographic showing what the perspective view showed at the orbit target', () => {

		const { cm, setProjection } = manager();
		const before = halfHeightAtTarget( cm );
		const position = cm.camera.position.clone();

		setProjection( 'orthographic' );

		expect( cm.camera.isOrthographicCamera ).toBe( true );
		expect( halfHeightAtTarget( cm ) ).toBeCloseTo( before, 6 );
		expect( cm.orthoHeight ).toBeCloseTo( 2 * before, 6 );
		expect( cm.camera.position.distanceTo( position ) ).toBeLessThan( 1e-9 );

	} );

	it( 'zooms an orthographic view by its size, and turns back into the perspective view of that size', () => {

		const { cm, setProjection } = manager();
		setProjection( 'orthographic' );

		cm.camera.zoom = 2;
		cm.camera.updateProjectionMatrix();
		const zoomed = halfHeightAtTarget( cm );
		const direction = cm.camera.getWorldDirection( new Vector3() );

		setProjection( 'perspective' );

		expect( cm.camera.isPerspectiveCamera ).toBe( true );
		expect( cm.camera.zoom ).toBe( 1 );
		expect( halfHeightAtTarget( cm ) ).toBeCloseTo( zoomed, 6 );
		expect( cm.camera.getWorldDirection( new Vector3() ).dot( direction ) ).toBeCloseTo( 1, 9 );

	} );

	it( 'reports the view height when the wheel zooms, and once per change', () => {

		const { cm, setProjection } = manager();
		const heights = [];
		cm.addEventListener( EngineEvents.ORTHO_HEIGHT_UPDATED, e => heights.push( e.height ) );

		setProjection( 'orthographic' );
		cm.camera.zoom = 4;
		cm.camera.updateProjectionMatrix();
		cm.controls.dispatchEvent( { type: 'change' } );
		cm.controls.dispatchEvent( { type: 'change' } );
		cm.setOrthoHeight( 3 );

		expect( heights.length ).toBe( 3 );
		expect( heights[ 1 ] ).toBeCloseTo( heights[ 0 ] / 4, 9 );
		expect( heights[ 2 ] ).toBe( 3 );
		expect( cm.camera.zoom ).toBe( 1 );

	} );

	it( 'switches to an imported orthographic camera at its own size, and back to perspective after', () => {

		const { cm, settings } = manager();
		const imported = new OrthographicCamera( - 4, 4, 2.5, - 2.5, 0.1, 100 );
		imported.zoom = 2;
		imported.position.set( 5, 0, 0 );
		imported.lookAt( 0, 0, 0 );
		const lens = new PerspectiveCamera( 40, 1, 0.1, 100 );
		lens.position.set( 0, 0, 9 );
		cm.setCameras( [ cm.camera, imported, lens ] );

		cm.switchCamera( 1 );
		expect( settings.cameraProjection ).toBe( 'orthographic' );
		expect( cm.orthoHeight ).toBeCloseTo( 2.5, 9 );
		expect( cm.camera.fov ).toBe( 60 );

		cm.switchCamera( 2 );
		expect( settings.cameraProjection ).toBe( 'perspective' );
		expect( cm.camera.isPerspectiveCamera ).toBe( true );
		expect( cm.camera.fov ).toBe( 40 );

	} );

	it( 'gives each camera back the projection it was left in', () => {

		const { cm, settings, setProjection } = manager();
		const lens = new PerspectiveCamera( 40, 1, 0.1, 100 );
		cm.setCameras( [ cm.camera, lens ] );

		setProjection( 'orthographic' );
		cm.setOrthoHeight( 7 );
		cm.switchCamera( 1 );
		expect( settings.cameraProjection ).toBe( 'perspective' );

		cm.switchCamera( 0 );
		expect( settings.cameraProjection ).toBe( 'orthographic' );
		expect( cm.orthoHeight ).toBeCloseTo( 7, 9 );

	} );

	it( 'keeps a 360° panorama across cameras that are not orthographic', () => {

		const { cm, settings, setProjection } = manager();
		cm.setCameras( [ cm.camera, new PerspectiveCamera( 40, 1, 0.1, 100 ) ] );

		setProjection( 'equirectangular' );
		cm.switchCamera( 1 );

		expect( settings.cameraProjection ).toBe( 'equirectangular' );
		expect( cm.camera.isPerspectiveCamera ).toBe( true );

	} );

	it( 'saves a view taken while orthographic as an orthographic camera of that size', () => {

		const { cm, settings, setProjection } = manager();
		setProjection( 'orthographic' );
		cm.setOrthoHeight( 6 );

		const index = cm.addCameraFromView();
		expect( cm.cameras[ index ] ).toBeInstanceOf( OrthographicCamera );

		setProjection( 'perspective' );
		cm.switchCamera( index );
		expect( settings.cameraProjection ).toBe( 'orthographic' );
		expect( cm.orthoHeight ).toBeCloseTo( 6, 9 );

	} );

	it( 'sizes an orthographic view to what a perspective one shows at the orbit target', () => {

		const { cm, setProjection } = manager();
		setProjection( 'orthographic' );
		cm.setOrthoHeight( 0.01 );

		cm.fitOrthographic();

		expect( cm.orthoHeight ).toBeCloseTo( 2 * cm.camera.position.distanceTo( cm.controls.target ) * Math.tan( Math.PI / 6 ), 6 );

	} );

} );

describe( 'CameraManager poses', () => {

	it( 'leaves a camera placed exactly where it is through an update with nothing to apply, and still orbits', () => {

		const { cm } = manager();
		for ( const at of [[ 0, 0, 2.6 ], [ 1, 2, 3 ], [ - 4, 0.5, 0 ]] ) {

			cm.controls.target.set( 0, 0, 0 );
			cm.camera.position.set( ...at );
			cm.camera.lookAt( 0, 0, 0 );
			const aimed = cm.camera.quaternion.toArray();
			cm.controls.update();
			// Three's own update put the first 2.6 · cos 90° = 1.6e-16 off its axis.
			expect( cm.camera.position.toArray() ).toEqual( at );
			expect( cm.camera.quaternion.toArray() ).toEqual( aimed );

		}

		cm.controls._rotateLeft( 0.5 );
		cm.controls.update();
		expect( cm.camera.position.distanceTo( new Vector3( - 4, 0.5, 0 ) ) ).toBeGreaterThan( 1 );

	} );

	it( 'captures the view: where it is, what it looks at, and what it shows there', () => {

		const { cm, setProjection } = manager();
		const pose = cm.captureView();

		expect( pose.position.equals( cm.camera.position ) ).toBe( true );
		expect( pose.target.equals( cm.controls.target ) ).toBe( true );
		expect( pose.fov ).toBe( cm.camera.fov );
		expect( pose.orthoHeight ).toBeCloseTo( 2 * cm.camera.position.length() * Math.tan( Math.PI / 6 ), 9 );

		setProjection( 'orthographic' );
		cm.setOrthoHeight( 3 );
		expect( cm.captureView().orthoHeight ).toBeCloseTo( 3, 9 );

	} );

	it( 'places the camera at a pose, looking at its target, sized for the projection in use', () => {

		const { cm, setProjection } = manager();
		const pose = { position: new Vector3( 4, 1, 4 ), target: new Vector3( 1, 0, 0 ), fov: 35, orthoHeight: 5 };

		cm.applyPose( pose );
		const toTarget = pose.target.clone().sub( pose.position ).normalize();
		expect( cm.camera.getWorldDirection( new Vector3() ).dot( toTarget ) ).toBeCloseTo( 1, 9 );
		expect( cm.camera.fov ).toBe( 35 );
		expect( cm.controls.target.equals( pose.target ) ).toBe( true );

		setProjection( 'orthographic' );
		cm.applyPose( pose );
		expect( cm.orthoHeight ).toBeCloseTo( 5, 9 );

	} );

} );

describe( 'CameraManager orbit angles', () => {

	it( 'reads the view as azimuth round up (0 in front on +z, 90 on +x), elevation and distance', () => {

		const { cm } = manager();
		cm.camera.position.set( 0, 0, 5 );
		cm.controls.update();
		expect( cm.getOrbitAngles() ).toEqual( { azimuth: 0, elevation: 0, distance: 5 } );
		cm.camera.position.set( 4, 4, 0 );
		cm.controls.update();
		const { azimuth, elevation, distance } = cm.getOrbitAngles();
		expect( azimuth ).toBeCloseTo( 90, 9 );
		expect( elevation ).toBeCloseTo( 45, 9 );
		expect( distance ).toBeCloseTo( Math.SQRT2 * 4, 9 );

	} );

	it( 'puts the camera at the angles it is given, looking at the target, and reads them back', () => {

		const { cm } = manager();
		const moved = vi.fn();
		cm.controls.addEventListener( 'change', moved );
		cm._onReset.mockClear();
		cm.controls.target.set( 1, 2, 3 );
		for ( const [ azimuth, elevation, distance ] of [[ 45, 30, 10 ], [ - 120, - 20, 2.5 ], [ 179, 89, 7 ]] ) {

			cm.setOrbitAngles( { azimuth, elevation, distance } );
			const back = cm.getOrbitAngles();
			expect( back.azimuth ).toBeCloseTo( azimuth, 6 );
			expect( back.elevation ).toBeCloseTo( elevation, 6 );
			expect( back.distance ).toBeCloseTo( distance, 6 );
			const toTarget = cm.controls.target.clone().sub( cm.camera.position ).normalize();
			expect( cm.camera.getWorldDirection( new Vector3() ).angleTo( toTarget ) ).toBeLessThan( 1e-6 );

		}

		// The move restarts the render as an orbit does (softly, keeping the denoiser's history), never a hard reset.
		expect( moved ).toHaveBeenCalledTimes( 3 );
		expect( cm._onReset ).not.toHaveBeenCalled();

	} );

	it( 'reads and turns about the line of sight of a camera a host aimed without moving the target', () => {

		const { cm } = manager();
		cm.camera.position.set( 0, 0, 5 );
		cm.controls.update();
		cm.camera.lookAt( 5, 0, 5 );
		expect( cm.getOrbitAngles().azimuth ).toBeCloseTo( - 90, 6 );
		cm.setOrbitAngles( { elevation: 30 } );
		expect( cm.controls.target.toArray().map( ( v ) => + v.toFixed( 9 ) ) ).toEqual( [ 5, 0, 5 ] );

	} );

	it( 'takes 0 as an angle, not as one left out', () => {

		const { cm } = manager();
		cm.setOrbitAngles( { azimuth: 30, elevation: 20 } );
		cm.setOrbitAngles( { azimuth: 0, elevation: 0 } );
		const { azimuth, elevation } = cm.getOrbitAngles();
		expect( azimuth ).toBeCloseTo( 0, 9 );
		expect( elevation ).toBeCloseTo( 0, 9 );

	} );

	it( 'keeps what is left out, and the elevation short of straight up or down', () => {

		const { cm } = manager();
		cm.setOrbitAngles( { azimuth: 30, elevation: 10, distance: 6 } );
		cm.setOrbitAngles( { elevation: 120 } );
		const { azimuth, elevation, distance } = cm.getOrbitAngles();
		expect( azimuth ).toBeCloseTo( 30, 6 );
		expect( elevation ).toBeCloseTo( 89.99, 6 );
		expect( distance ).toBeCloseTo( 6, 6 );

	} );

	it( 'measures round a rolled camera\'s own up, as the controls orbit', () => {

		const { cm } = manager();
		cm._setUp( new Vector3( 1, 0, 0 ) );
		cm.setOrbitAngles( { azimuth: 0, elevation: 90 - 1e-3, distance: 4 } );
		// Elevation is measured from the plane across up: nearly straight along +x.
		expect( cm.camera.position.clone().sub( cm.controls.target ).normalize().x ).toBeGreaterThan( 0.9999 );
		expect( cm.getOrbitAngles().elevation ).toBeCloseTo( 89.99, 2 );

	} );

} );

describe( 'CameraManager reset view', () => {

	it( 'puts the default camera back at the framing saved for it', () => {

		const { cm } = manager();
		cm.controls.saveState();
		const home = cm.camera.position.clone();

		cm.camera.position.set( 6, 1, - 2 );
		cm.controls.target.set( 1, 1, 1 );
		cm.controls.update();
		cm.resetView();

		expect( cm.camera.position.distanceTo( home ) ).toBeLessThan( 1e-9 );
		expect( cm.controls.target.length() ).toBeLessThan( 1e-9 );

	} );

	it( 'puts a model camera back at its own pose and field of view, not the default framing', () => {

		const { cm } = manager();
		cm.controls.saveState();
		const lens = new PerspectiveCamera( 40, 1, 0.1, 100 );
		lens.position.set( 0, 2, 9 );
		lens.lookAt( 0, 2, 0 );
		lens.updateMatrixWorld();
		cm.setCameras( [ cm.camera, lens ] );
		cm.switchCamera( 1 );

		cm.camera.position.set( 7, 0, 3 );
		cm.camera.fov = 70;
		cm.camera.updateProjectionMatrix();
		cm.controls.update();
		cm._onReset.mockClear();
		cm.resetView();

		expect( cm.camera.position.distanceTo( lens.position ) ).toBeLessThan( 1e-9 );
		expect( cm.camera.getWorldDirection( new Vector3() ).dot( lens.getWorldDirection( new Vector3() ) ) ).toBeCloseTo( 1, 9 );
		expect( cm.camera.fov ).toBe( 40 );
		expect( cm.controls.target.distanceTo( new Vector3( 0, 2, 4 ) ) ).toBeLessThan( 1e-9 );
		expect( cm._onReset ).toHaveBeenCalledTimes( 1 );

	} );

	it( 'orbits an imported camera around the surface at the centre of its view, once the pick lands', async () => {

		const { cm } = manager();
		const pickSurfaceAsync = vi.fn( async () => ( { point: new Vector3( 0.5, 2, - 3 ) } ) );
		cm.setInteractionManager( { pickSurfaceAsync } );
		const lens = new PerspectiveCamera( 40, 1, 0.1, 100 );
		lens.position.set( 0, 2, 9 );
		lens.lookAt( 0, 2, 0 );
		lens.updateMatrixWorld();
		cm.setCameras( [ cm.camera, lens ] );
		cm.switchCamera( 1 );

		expect( pickSurfaceAsync ).toHaveBeenCalledWith( 0, 0, { afterLoad: true } );
		// Until then, the focus distance; then 12 deep along the view, whatever the hit's offset across it.
		expect( cm.controls.target.distanceTo( new Vector3( 0, 2, 4 ) ) ).toBeLessThan( 1e-9 );
		await vi.waitFor( () => expect( cm.controls.target.distanceTo( new Vector3( 0, 2, - 3 ) ) ).toBeLessThan( 1e-9 ) );
		expect( cm.camera.position.distanceTo( lens.position ) ).toBeLessThan( 1e-9 );

		// Nothing there (open sky): the focus distance, as before.
		pickSurfaceAsync.mockResolvedValue( null );
		cm.resetView();
		await Promise.resolve();
		expect( cm.controls.target.distanceTo( new Vector3( 0, 2, 4 ) ) ).toBeLessThan( 1e-9 );

		// A pick that lands after the camera moved is left out.
		let land;
		pickSurfaceAsync.mockReturnValue( new Promise( resolve => ( land = resolve ) ) );
		cm.resetView();
		cm.camera.position.x += 1;
		land( { point: new Vector3( 0, 2, - 3 ) } );
		await Promise.resolve();
		await Promise.resolve();
		expect( cm.controls.target.z ).toBeCloseTo( 4, 9 );

	} );

	it( 'turns a mirrored camera\'s orbit with the picture, as an unmirrored one turns', () => {

		const along = ( mirror ) => {

			const { cm } = manager();
			cm.camera.scale.x = mirror;
			cm.camera.updateMatrixWorld();
			const right = new Vector3().setFromMatrixColumn( cm.camera.matrixWorld, 0 ).normalize();
			const start = cm.camera.position.clone();
			cm.controls.rotateLeft( 0.2 );
			return Math.sign( cm.camera.position.clone().sub( start ).dot( right ) );

		};

		expect( along( 1 ) ).not.toBe( 0 );
		expect( along( - 1 ) ).toBe( along( 1 ) );

	} );

	it( 'orbits a saved camera around the target it was saved with', () => {

		const { cm } = manager();
		cm.controls.target.set( 0, 1, 0 );
		cm.controls.update();
		const index = cm.addCameraFromView();
		cm.switchCamera( index );
		const saved = cm.camera.position.clone();

		cm.camera.position.set( - 5, 4, 1 );
		cm.controls.target.set( 2, 0, 0 );
		cm.controls.update();
		cm.resetView();

		expect( cm.currentCameraIndex ).toBe( index );
		expect( cm.camera.position.distanceTo( saved ) ).toBeLessThan( 1e-9 );
		expect( cm.controls.target.distanceTo( new Vector3( 0, 1, 0 ) ) ).toBeLessThan( 1e-9 );

	} );

	it( 'gives an imported orthographic camera back its own size', () => {

		const { cm } = manager();
		const imported = new OrthographicCamera( - 4, 4, 2.5, - 2.5, 0.1, 100 );
		imported.zoom = 2;
		imported.position.set( 5, 0, 0 );
		imported.lookAt( 0, 0, 0 );
		cm.setCameras( [ cm.camera, imported ] );
		cm.switchCamera( 1 );

		cm.camera.zoom = 3;
		cm.camera.updateProjectionMatrix();
		cm.resetView();

		expect( cm.camera.isOrthographicCamera ).toBe( true );
		expect( cm.orthoHeight ).toBeCloseTo( 2.5, 9 );

	} );

} );

describe( 'CameraManager clip start', () => {

	// A camera whose file gave it a near clipping plane (USD clippingRange, glTF znear).
	const imported = clipStart => {

		const camera = new PerspectiveCamera( 40, 2, clipStart, 100 );
		camera.position.set( 1, 2, 3 );
		camera.userData.clipStart = clipStart;
		return camera;

	};

	it( 'takes an imported camera\'s clip start, and none back on the default camera', () => {

		const { cm } = manager();
		cm.setCameras( [ cm.camera, imported( 1.1 ) ] );
		cm.switchCamera( 1 );
		expect( cm.camera.userData.clipStart ).toBe( 1.1 );

		cm.switchCamera( 0 );
		expect( cm.camera.userData.clipStart ).toBe( 0 );

	} );

	it( 'keeps it in a view saved from that camera, and in a saved session', () => {

		const { cm } = manager();
		cm.setCameras( [ cm.camera, imported( 1.1 ) ] );
		cm.switchCamera( 1 );
		const saved = cm.addCameraFromView();
		expect( cm.cameras[ saved ].userData.clipStart ).toBe( 1.1 );

		const state = cm.serialize();
		cm.camera.userData.clipStart = 0;
		cm.restore( state );
		expect( cm.camera.userData.clipStart ).toBe( 1.1 );
		expect( cm.cameras.find( camera => camera.userData.__rayzeeUserCamera ).userData.clipStart ).toBe( 1.1 );

	} );

	it( 'opens a new model on the default camera without one', () => {

		const { cm } = manager();
		cm.setCameras( [ cm.camera, imported( 1.1 ) ] );
		cm.switchCamera( 1 );
		cm.setCameras( [ cm.camera ] );
		expect( cm.camera.userData.clipStart ).toBe( 0 );

	} );

} );

describe( 'CameraManager cameras', () => {

	function withViews() {

		const made = manager();
		const { cm } = made;
		const model = new PerspectiveCamera( 40, 2, 0.1, 100 );
		model.position.set( 0, 0, 9 );
		cm.setCameras( [ cm.camera, model ] );
		cm.camera.position.set( 5, 1, 0 );
		cm.controls.update();
		cm.addCameraFromView();
		cm.camera.position.set( - 5, 1, 0 );
		cm.controls.update();
		cm.addCameraFromView( 'Overview' );
		cm.camera.position.set( 1, 2, 3 );
		cm.controls.update();
		return made;

	}

	it( 'names the cameras it holds, a user view by its count', () => {

		const { cm } = withViews();
		expect( cm.getNames() ).toEqual( [ 'Default Camera', 'Camera 1', 'View Camera 1', 'Overview' ] );
		expect( cm.active ).toBe( cm.camera );

	} );

	it( 'removes only the views a user added', () => {

		const { cm } = withViews();
		for ( const index of [ 0, 1, 4, - 1, 1.5, '2' ] ) expect( cm.removeCamera( index ) ).toBe( false );
		expect( cm.cameras ).toHaveLength( 4 );

	} );

	it( 'keeps the active camera when a view before it goes, and goes home when the active one does', () => {

		const { cm } = withViews();
		const switched = vi.fn();
		cm.addEventListener( EngineEvents.CAMERA_SWITCHED, switched );
		cm.switchCamera( 3 );
		expect( cm.camera.position.distanceTo( new Vector3( - 5, 1, 0 ) ) ).toBeLessThan( 1e-9 );

		expect( cm.removeCamera( 2 ) ).toBe( true );
		expect( cm.currentCameraIndex ).toBe( 2 );
		expect( cm.cameras[ 2 ].name ).toBe( 'Overview' );

		expect( cm.removeCamera( 2 ) ).toBe( true );
		expect( cm.currentCameraIndex ).toBe( 0 );
		expect( cm.cameras ).toHaveLength( 2 );
		expect( cm.camera.position.distanceTo( new Vector3( 1, 2, 3 ) ) ).toBeLessThan( 1e-9 );
		expect( switched.mock.lastCall[ 0 ].cameraIndex ).toBe( 0 );

	} );

	it( 'leaves the view that slides into a removed active view\'s place as it was', () => {

		const { cm, settings } = withViews();
		cm.switchCamera( 2 );
		settings.focusDistance = 42;
		const next = cm.cameras[ 3 ];
		const effects = { ...next.userData.__rayzeeEffects };

		cm.removeCamera( 2 );

		expect( cm.currentCameraIndex ).toBe( 0 );
		expect( next.userData.__rayzeeEffects ).toEqual( effects );
		expect( effects.focusDistance ).toBe( 5 );

	} );

	it( 'keeps the active index when a view after it goes', () => {

		const { cm } = withViews();
		cm.switchCamera( 2 );
		expect( cm.removeCamera( 3 ) ).toBe( true );
		expect( cm.currentCameraIndex ).toBe( 2 );

	} );

	it( 'falls back to the default camera for an index it does not hold', () => {

		const { cm } = withViews();
		cm.switchCamera( 1 );
		const warn = vi.spyOn( console, 'warn' ).mockImplementation( () => {} );

		cm.switchCamera( 9 );

		expect( warn ).toHaveBeenCalledOnce();
		expect( cm.currentCameraIndex ).toBe( 0 );
		expect( cm.camera.position.distanceTo( new Vector3( 1, 2, 3 ) ) ).toBeLessThan( 1e-9 );
		warn.mockRestore();

	} );

	it( 'saves no effects for a view taken before the settings are wired', () => {

		const cm = new CameraManager( canvas() );
		const index = cm.addCameraFromView();
		expect( cm.cameras[ index ].userData.__rayzeeEffects ).toBeNull();

	} );

	it( 'takes a square view from a canvas with no size yet', () => {

		const element = canvas();
		element.clientWidth = 0;
		expect( new CameraManager( element ).camera.aspect ).toBe( 1 );

		element.clientWidth = 800;
		element.clientHeight = 0;
		const { camera } = new CameraManager( element );
		expect( camera.aspect ).toBe( 1 );
		expect( camera.projectionMatrix.elements.every( Number.isFinite ) ).toBe( true );

	} );

} );

describe( 'CameraManager navigation', () => {

	it( 'orbits around a point it is told to focus on', () => {

		const { cm } = manager();
		cm._onReset.mockClear();

		cm.focusOn( new Vector3( 1, 2, 3 ) );
		cm.focusOn( null );

		expect( cm.controls.target.toArray() ).toEqual( [ 1, 2, 3 ] );
		expect( cm._onReset ).toHaveBeenCalledOnce();

	} );

	it( 'ignores an orthographic size that is not a positive number', () => {

		const { cm, setProjection } = manager();
		setProjection( 'orthographic' );
		cm.setOrthoHeight( 4 );
		cm._onReset.mockClear();

		for ( const height of [ 0, - 2, NaN, undefined ] ) cm.setOrthoHeight( height );

		expect( cm.orthoHeight ).toBeCloseTo( 4, 9 );
		expect( cm._onReset ).not.toHaveBeenCalled();

	} );

	it( 'walks with the orbit gestures off, and orbits again round the surface ahead, if there is one', async () => {

		const { cm } = manager();
		expect( cm.navigationMode ).toBe( 'orbit' );

		cm.setNavigationMode( 'walk' );
		expect( cm.navigationMode ).toBe( 'walk' );
		expect( [ cm.controls.enableRotate, cm.controls.enablePan, cm.controls.enableZoom ] ).toEqual( [ false, false, false ] );
		cm.setNavigationMode( 'walk' );
		expect( cm.navigationMode ).toBe( 'walk' );

		cm.setNavigationMode( 'orbit' );
		expect( cm.controls.enableRotate ).toBe( true );
		expect( cm.controls.target.length() ).toBeLessThan( 1e-9 );

		cm.setInteractionManager( { pickSurfaceAsync: vi.fn( async () => ( { distance: 4 } ) ) } );
		cm.setNavigationMode( 'walk' );
		cm.setNavigationMode( 'orbit' );
		const ahead = cm.camera.position.clone().addScaledVector( cm.camera.getWorldDirection( new Vector3() ), 4 );
		await vi.waitFor( () => expect( cm.controls.target.distanceTo( ahead ) ).toBeLessThan( 1e-9 ) );
		expect( cm.interactionManager.pickSurfaceAsync ).toHaveBeenCalledWith( 0, 0, { afterLoad: true } );

	} );

	it( 'moves the walk before the orbit each frame', () => {

		const { cm } = manager();
		const walk = vi.spyOn( cm.walkControls, 'update' );
		const orbit = vi.spyOn( cm.controls, 'update' );

		cm.updateControls();

		expect( walk ).toHaveBeenCalledOnce();
		expect( orbit ).toHaveBeenCalledOnce();
		expect( walk.mock.invocationCallOrder[ 0 ] ).toBeLessThan( orbit.mock.invocationCallOrder[ 0 ] );

	} );

	it( 'holds the orbit still while the AF point is being placed, and lets go however placing ends', () => {

		const { cm } = manager();
		cm.enterAFPointPlacementMode();
		expect( cm.controls.enabled ).toBe( true );

		const canvas = { style: {}, addEventListener: vi.fn(), removeEventListener: vi.fn(), getBoundingClientRect: () => ( { left: 0, top: 0, width: 100, height: 100 } ) };
		const interaction = Object.assign( Object.create( InteractionManager.prototype ), { canvas, _orbitControls: cm.controls } );
		cm.setInteractionManager( interaction );

		cm.enterAFPointPlacementMode();
		expect( cm.controls.enabled ).toBe( false );
		cm.exitAFPointPlacementMode();
		expect( cm.controls.enabled ).toBe( true );

		// A click on the viewport places the point and ends placing without the camera manager: it left the orbit off.
		cm.enterAFPointPlacementMode();
		interaction.handleAFPointClick( { clientX: 25, clientY: 75 } );
		expect( interaction.afPointPlacementMode ).toBe( false );
		expect( cm.controls.enabled ).toBe( true );

	} );

	it( 'lets go of the canvas on dispose', () => {

		const { cm, setProjection } = manager();
		setProjection( 'orthographic' );
		const heights = vi.fn();
		cm.addEventListener( EngineEvents.ORTHO_HEIGHT_UPDATED, heights );
		const walk = vi.spyOn( cm.walkControls, 'dispose' );
		const orbit = vi.spyOn( cm.controls, 'dispose' );

		cm.dispose();
		cm.camera.zoom = 2;
		cm.controls.dispatchEvent( { type: 'change' } );

		expect( walk ).toHaveBeenCalledOnce();
		expect( orbit ).toHaveBeenCalledOnce();
		expect( heights ).not.toHaveBeenCalled();

	} );

} );

describe( 'CameraManager auto-focus each frame', () => {

	// A surface straight ahead, `depth` along the view axis.
	function wired( { stage = {} } = {} ) {

		const { cm } = manager();
		const values = { focusDistance: 5 };
		const settings = { get: key => values[ key ], set: vi.fn( ( key, value ) => ( values[ key ] = value ) ) };
		const pathTracer = { enableDOF: { value: true }, cameraProjection: { value: 0 }, resetCount: 0, ...stage };
		let depth = 10;
		const point = () => cm.camera.position.clone().addScaledVector( cm.camera.getWorldDirection( new Vector3() ), depth );
		cm.setInteractionManager( { pickSurfaceAsync: vi.fn( async () => ( { point: point() } ) ) } );
		const softReset = vi.fn();
		const hardReset = vi.fn();
		cm.initAutoFocus( { assetLoader: { getSceneScale: () => 2 }, pathTracer, settings, softReset, hardReset } );
		// The frame asks for a pick, which lands before the next frame takes it.
		const frame = async d => {

			depth = d;
			pathTracer.resetCount ++;
			cm.updateAutoFocus();
			await new Promise( resolve => setTimeout( resolve, 0 ) );
			cm.updateAutoFocus();

		};

		return { cm, values, settings, softReset, hardReset, frame };

	}

	it( 'writes the focus silently into the settings, eases small changes and snaps large ones', async () => {

		const { cm, values, settings, softReset, frame } = wired();
		const reported = vi.fn();
		cm.addEventListener( EngineEvents.AUTO_FOCUS_UPDATED, reported );

		await frame( 10 );
		expect( settings.set ).toHaveBeenLastCalledWith( 'focusDistance', expect.closeTo( 10, 9 ), { silent: true } );
		expect( reported.mock.lastCall[ 0 ] ).toMatchObject( { distance: expect.closeTo( 5, 9 ), worldDistance: expect.closeTo( 10, 9 ) } );
		expect( softReset ).toHaveBeenCalledOnce();

		await frame( 12 );
		expect( values.focusDistance ).toBeCloseTo( 10.3, 9 );
		expect( softReset ).toHaveBeenCalledOnce();

		await frame( 30 );
		expect( values.focusDistance ).toBeCloseTo( 30, 9 );
		expect( softReset ).toHaveBeenCalledTimes( 2 );

	} );

	it( 'starts over on a moved AF point, with a hard reset', async () => {

		const { cm, values, hardReset, frame } = wired();
		await frame( 10 );
		cm.setAFScreenPoint( 0.5, 0.5 );

		await frame( 12 );

		expect( values.focusDistance ).toBeCloseTo( 12, 9 );
		expect( hardReset ).toHaveBeenCalledOnce();

	} );

	it( 'leaves the focus alone in manual mode, while a final render is being traced, or with nothing to pick with', async () => {

		const manual = wired();
		manual.cm.setAutoFocusMode( 'manual' );
		await manual.frame( 10 );
		expect( manual.settings.set ).not.toHaveBeenCalled();

		const tracing = wired( { stage: { isReady: true, renderMode: { value: 1 }, frameCount: 3, isComplete: false } } );
		await tracing.frame( 10 );
		expect( tracing.settings.set ).not.toHaveBeenCalled();
		expect( tracing.cm.interactionManager.pickSurfaceAsync ).not.toHaveBeenCalled();

		const done = wired( { stage: { isReady: true, renderMode: { value: 1 }, frameCount: 3, isComplete: true } } );
		await done.frame( 10 );
		expect( done.settings.set ).toHaveBeenCalled();

		const blind = wired();
		blind.cm.setInteractionManager( null );
		await blind.frame( 10 );
		expect( blind.settings.set ).not.toHaveBeenCalled();

		expect( () => new CameraManager( canvas() ).updateAutoFocus() ).not.toThrow();

	} );

	it( 'focuses ten scene sizes away when nothing is under the point and the orbit target is behind the camera', async () => {

		const { cm, values, frame } = wired();
		cm.interactionManager.pickSurfaceAsync = async () => null;
		cm.controls.target.copy( cm.camera.position ).addScaledVector( cm.camera.getWorldDirection( new Vector3() ), - 3 );

		await frame( 0 );

		expect( values.focusDistance ).toBe( 20 );

	} );

} );

describe( 'CameraManager sessions', () => {

	it( 'restores nothing from no state', () => {

		const { cm } = manager();
		expect( cm.restore( null ) ).toEqual( { mismatched: [] } );
		expect( cm.restore( undefined ) ).toEqual( { mismatched: [] } );

	} );

	it( 'keeps an imported camera\'s roll through the controls, orbiting about its up, and gives the default view +y back', () => {

		const { cm } = manager();
		const level = cm.camera.quaternion.clone();
		// A camera whose scene's up lies near +x: its picture is turned against +y.
		const rolled = new PerspectiveCamera( 4.5, 2.3, 0.1, 100 );
		rolled.up.set( 0.934, 0, 0.358 );
		rolled.position.set( 2, 5, 9 );
		rolled.lookAt( 0, 0, 0 );
		rolled.updateMatrixWorld( true );
		cm.setCameras( [ cm.camera, rolled ] );

		cm.switchCamera( 1 );
		cm.controls.update();
		expect( cm.camera.quaternion.angleTo( rolled.quaternion ) ).toBeLessThan( 1e-6 );
		// An orbit turns about the camera's up: the camera keeps its height along it, and its picture stays upright.
		const axis = rolled.up.clone().normalize();
		const height = () => cm.camera.position.clone().sub( cm.controls.target ).dot( axis );
		const before = height(), from = cm.camera.position.clone();
		cm.controls._rotateLeft( 0.3 );
		cm.controls.update();
		expect( cm.camera.position.distanceTo( from ) ).toBeGreaterThan( 0.1 );
		expect( height() ).toBeCloseTo( before, 9 );
		expect( Math.abs( new Vector3( 1, 0, 0 ).applyQuaternion( cm.camera.quaternion ).dot( axis ) ) ).toBeLessThan( 1e-9 );

		cm.switchCamera( 0 );
		expect( cm.camera.up.toArray() ).toEqual( [ 0, 1, 0 ] );
		cm.controls.update();
		expect( cm.camera.quaternion.angleTo( level ) ).toBeLessThan( 1e-6 );

	} );

	it( 'keeps a rolled view\'s up in a saved session and a camera saved from it; timeline keys and older sessions play level', () => {

		const rolledCamera = () => {

			const camera = new PerspectiveCamera( 30, 2, 0.1, 100 );
			camera.up.set( 1, 0, 0 );
			camera.position.set( 2, 5, 9 );
			camera.lookAt( 0, 0, 0 );
			camera.updateMatrixWorld( true );
			return camera;

		};

		const { cm } = manager();
		const rolled = rolledCamera();
		cm.setCameras( [ cm.camera, rolled ] );
		cm.switchCamera( 1 );
		const saved = cm.addCameraFromView( 'Saved' );
		const state = JSON.parse( JSON.stringify( cm.serialize() ) );

		const into = manager().cm;
		into.setCameras( [ into.camera, rolledCamera() ] );
		into.switchCamera( 1 );
		into.restore( state );
		into.controls.update();
		expect( into.camera.quaternion.angleTo( rolled.quaternion ) ).toBeLessThan( 1e-6 );
		into.switchCamera( 0 );
		expect( into.camera.up.toArray() ).toEqual( [ 0, 1, 0 ] );
		into.switchCamera( saved );
		into.controls.update();
		expect( into.camera.quaternion.angleTo( rolled.quaternion ) ).toBeLessThan( 1e-6 );

		// A key carries no up: it plays level, whichever camera is on.
		into.applyPose( { position: new Vector3( 0, 3, 8 ), target: new Vector3(), fov: 50, orthoHeight: 4 } );
		expect( into.camera.up.toArray() ).toEqual( [ 0, 1, 0 ] );
		expect( Math.abs( new Vector3( 1, 0, 0 ).applyQuaternion( into.camera.quaternion ).y ) ).toBeLessThan( 1e-9 );

		// A session without `up` is level.
		delete state.view.up;
		const old = manager().cm;
		old.setCameras( [ old.camera, rolledCamera() ] );
		old.switchCamera( 1 ); // as the load does before a session is restored
		old.restore( state );
		expect( old.camera.up.toArray() ).toEqual( [ 0, 1, 0 ] );

	} );

	it( 'fits the orbit limits to the scene after an add or remove, never past the camera, nor turning a hand-aimed view', () => {

		const { cm } = manager();
		let bounds = new Box3( new Vector3( - 1, 0, - 1 ), new Vector3( 1, 2, 1 ) );
		const app = Object.assign( Object.create( PathTracerApp.prototype ), { meshScene: {}, cameraManager: cm, getModelBounds: () => bounds } );
		// A host aims the camera and leaves the target at the origin.
		cm.camera.position.set( 0, 1.4, 4.2 );
		cm.camera.lookAt( 0, 0.5, 0 );
		cm.camera.updateMatrixWorld( true );
		const aim = cm.camera.quaternion.clone();

		app._recalibrateControlLimits();
		expect( cm.camera.quaternion.angleTo( aim ) ).toBeLessThan( 1e-6 );
		expect( [ cm.camera.near, cm.camera.far ] ).toEqual( [ 0.02, 200 ] );
		const fit = 2 / Math.sin( cm.camera.fov * Math.PI / 360 ) / 2;
		expect( cm.controls.maxDistance ).toBeCloseTo( fit * 10, 9 );
		expect( cm.controls.minDistance ).toBeCloseTo( 0.002, 9 );

		// Shrunk to a speck with the camera far out: the limits keep it where it is.
		bounds = new Box3( new Vector3(), new Vector3( 0.01, 0.01, 0.01 ) );
		cm.camera.position.multiplyScalar( 50 );
		cm.camera.updateMatrixWorld( true );
		const at = cm.camera.position.clone();
		app._recalibrateControlLimits();
		const distance = cm.camera.position.distanceTo( cm.controls.target );
		expect( cm.controls.maxDistance ).toBeGreaterThanOrEqual( distance );
		expect( cm.camera.position.distanceTo( at ) ).toBeLessThan( 1e-9 );

		// On a scene camera its own clip planes stay; an empty scene changes nothing.
		cm.currentCameraIndex = 1;
		cm.camera.near = 0.5;
		bounds = new Box3( new Vector3( - 10, - 10, - 10 ), new Vector3( 10, 10, 10 ) );
		app._recalibrateControlLimits();
		expect( cm.camera.near ).toBe( 0.5 );
		const limits = [ cm.controls.minDistance, cm.controls.maxDistance ];
		bounds = new Box3();
		app._recalibrateControlLimits();
		expect( [ cm.controls.minDistance, cm.controls.maxDistance ] ).toEqual( limits );

	} );

	it( 'brings back the exact view, its orbit target off its axis included', () => {

		const { cm } = manager();
		// A host aims the camera and leaves the orbit target behind (the target stays at the origin).
		cm.camera.position.set( 0, 1.4, 4.2 );
		cm.camera.lookAt( 0, 0.5, 0 );
		cm.camera.updateMatrixWorld( true );
		const state = JSON.parse( JSON.stringify( cm.serialize() ) );

		for ( const into of [ cm, manager().cm ] ) {

			into.restore( state );
			expect( into.camera.position.toArray() ).toEqual( state.view.position );
			expect( into.camera.quaternion.toArray() ).toEqual( state.view.quaternion );
			// The pivot moved onto the view's axis at the saved target's distance, so the controls' next update keeps the view.
			const forward = new Vector3( 0, 0, - 1 ).applyQuaternion( into.camera.quaternion );
			const toTarget = into.controls.target.clone().sub( into.camera.position );
			expect( toTarget.clone().cross( forward ).length() ).toBeLessThan( 1e-9 );
			expect( toTarget.dot( forward ) ).toBeCloseTo( Math.hypot( 1.4, 4.2 ), 9 );
			into.controls.update();
			expect( into.camera.quaternion.angleTo( new Quaternion().fromArray( state.view.quaternion ) ) ).toBeLessThan( 1e-6 );

		}

	} );

	it( 'keeps a restored view looking away from its orbit target, the target before it at the same distance', () => {

		const { cm } = manager();
		cm.camera.position.set( 0, 0, 5 );
		cm.camera.lookAt( 0, 0, 10 );
		const state = JSON.parse( JSON.stringify( cm.serialize() ) );
		cm.restore( state );
		expect( cm.camera.quaternion.toArray() ).toEqual( state.view.quaternion );
		expect( cm.controls.target.toArray().map( ( v ) => Math.round( v * 1e9 ) / 1e9 ) ).toEqual( [ 0, 0, 10 ] );

	} );

	// A host aims the camera and leaves the orbit target at the origin.
	const aimed = () => {

		const { cm } = manager();
		cm.camera.position.set( 0, 1.4, 4.2 );
		cm.camera.lookAt( 0, 0.5, 0 );
		cm.camera.updateMatrixWorld( true );
		return { cm, quaternion: cm.camera.quaternion.clone(), position: cm.camera.position.clone() };

	};

	const sameView = ( cm, { quaternion, position } ) => {

		expect( cm.camera.quaternion.angleTo( quaternion ) ).toBeLessThan( 1e-6 );
		expect( cm.camera.position.distanceTo( position ) ).toBeLessThan( 1e-9 );

	};

	it( 'brings back a view the host aimed when it was saved as a camera, or when the default camera is left and taken again', () => {

		const saved = aimed();
		const index = saved.cm.addCameraFromView( 'Shot' );
		saved.cm.switchCamera( index );
		saved.cm.controls.update();
		sameView( saved.cm, saved );

		const left = aimed();
		left.cm.setCameras( [ left.cm.camera, new PerspectiveCamera( 40, 1, 0.1, 100 ) ] );
		left.cm.switchCamera( 1 );
		left.cm.switchCamera( 0 );
		left.cm.controls.update();
		sameView( left.cm, left );

	} );

	it( 'keys the view the host aimed, and plays it back as it was', () => {

		const view = aimed();
		const pose = view.cm.captureView();
		view.cm.camera.position.set( 9, 9, 9 );
		view.cm.applyPose( pose );
		sameView( view.cm, view );

	} );

	it( 'keeps the turn of a view looking straight down, the target off to one side', () => {

		const { cm } = manager();
		cm.camera.position.set( 1, 6, - 2 );
		cm.camera.rotation.set( - Math.PI / 2, 0, 0.7 );
		cm.camera.updateMatrixWorld( true );
		const quaternion = cm.camera.quaternion.clone();
		cm._alignTarget();
		cm.controls.update();
		expect( cm.camera.quaternion.angleTo( quaternion ) ).toBeLessThan( 2e-3 );

	} );

	it( 'gives a camera standing on its orbit target a target ahead of it', () => {

		const { cm } = manager();
		cm.camera.position.set( 0, 0, 0 );
		cm.camera.lookAt( 1, 0, 0 );
		cm.controls.target.set( 0, 0, 0 );
		const quaternion = cm.camera.quaternion.clone();
		cm._alignTarget();
		expect( cm.controls.target.distanceTo( new Vector3( 1, 0, 0 ) ) ).toBeLessThan( 1e-9 );
		cm.controls.update();
		expect( cm.camera.quaternion.angleTo( quaternion ) ).toBeLessThan( 1e-6 );

	} );

	it( 'brings back an orthographic view the user saved, at its size', () => {

		const { cm, setProjection } = manager();
		setProjection( 'orthographic' );
		cm.setOrthoHeight( 6 );
		cm.addCameraFromView( 'Plan' );
		const state = JSON.parse( JSON.stringify( cm.serialize() ) );
		expect( state.cameras[ 1 ] ).toMatchObject( { user: true, orthographic: true, fov: null, aspect: null } );
		expect( state.cameras[ 1 ].frustum ).toHaveLength( 4 );
		delete state.cameras[ 1 ].zoom;

		const other = manager().cm;
		other.restore( state );

		const plan = other.cameras[ 1 ];
		expect( plan ).toBeInstanceOf( OrthographicCamera );
		expect( plan.name ).toBe( 'Plan' );
		expect( plan.zoom ).toBe( 1 );
		expect( ( plan.top - plan.bottom ) / plan.zoom ).toBeCloseTo( 6, 9 );
		expect( plan.userData.__rayzeeOrbitTarget.toArray() ).toEqual( [ 0, 0, 0 ] );

	} );

	it( 'reports a model camera it cannot match, and opens on the default camera when that was the active one', () => {

		const { cm } = manager();
		const shot = new PerspectiveCamera( 35, 1.5, 0.1, 100 );
		shot.name = 'Shot A';
		cm.setCameras( [ cm.camera, shot ] );
		cm.switchCamera( 1 );
		cm.switchCamera( 0 );
		cm.switchCamera( 1 );
		const state = JSON.parse( JSON.stringify( cm.serialize() ) );
		expect( state.current ).toBe( 1 );
		expect( state.cameras[ 1 ].effects ).not.toBeNull();

		const other = manager().cm;
		const renamed = new PerspectiveCamera( 35, 1.5, 0.1, 100 );
		renamed.name = 'Shot B';
		other.setCameras( [ other.camera, renamed ] );

		expect( other.restore( state ) ).toEqual( { mismatched: [ 'Shot A' ] } );
		expect( other.currentCameraIndex ).toBe( 0 );
		expect( renamed.userData.__rayzeeEffects ).toBeUndefined();

	} );

} );

describe( 'CameraManager after a load', () => {

	// A manager over these models' bounds, whose centre pick lands on `pick` (null: nothing there).
	function fitted( { bounds = new Box3(), pick = null } = {} ) {

		const { cm } = manager();
		cm._getSceneBounds = () => bounds.clone();
		cm.interactionManager = { pickSurfaceAsync: vi.fn( async () => pick ) };
		cm._onReset.mockClear();
		return cm;

	}

	const box = ( [ x, y, z ], r ) => new Box3( new Vector3( x - r, y - r, z - r ), new Vector3( x + r, y + r, z + r ) );
	const settle = () => new Promise( ( r ) => setTimeout( r, 0 ) );

	it( 'lets go of the models\' bounds and the load to wait for when disposed: both hold the app', () => {

		const cm = fitted();
		cm.dispose();
		expect( cm._getSceneBounds ).toBeNull();

		const interaction = Object.assign( Object.create( InteractionManager.prototype ), {
			canvas: { removeEventListener: vi.fn(), style: {} }, sceneLoad: () => null,
		} );
		interaction.dispose();
		expect( interaction.sceneLoad ).toBeNull();

	} );

	it( 'orbits a model camera round a point at the focus distance with no models, past an earlier zoom limit', () => {

		const cm = fitted();
		cm.controls.maxDistance = 3;
		const source = new PerspectiveCamera();
		source.position.set( 0, 0, 10 );
		cm._placeAt( source, 7 );
		expect( cm.controls.target.toArray() ).toEqual( [ 0, 0, 3 ] );
		expect( cm.camera.position.toArray() ).toEqual( [ 0, 0, 10 ] );

	} );

	it( 'frames models in front of the camera but outside the picture\'s edges, and leaves them in view alone', () => {

		const cm = fitted( { bounds: box( [ 0, 0, 0 ], 1 ) } );
		const at = cm.camera.position.clone();
		cm._fitViewToScene();
		expect( cm.camera.position.toArray() ).toEqual( at.toArray() );
		expect( cm._onReset ).not.toHaveBeenCalled();

		// Turned well to the side: still in front of it, outside the picture.
		cm.camera.lookAt( - 20, 3, - 2 );
		cm.controls.target.set( - 20, 3, - 2 );
		cm._fitViewToScene();
		expect( cm.controls.target.toArray() ).toEqual( [ 0, 0, 0 ] );
		expect( cm.camera.position.distanceTo( at ) ).toBeGreaterThan( 1 );
		expect( cm._onReset ).toHaveBeenCalledOnce();

	} );

	it( 'frames a camera-less model for the narrower of the picture and the shape its scene asks for, applied after', () => {

		const framed = ( aspect ) => {

			const cm = fitted( { bounds: box( [ 0, 0, 0 ], 1 ) } );
			cm.camera.lookAt( - 20, 3, - 2 );
			cm.controls.target.set( - 20, 3, - 2 );
			cm._fitViewToScene( aspect );
			return cm;

		};

		const cm = framed( 0.5 );
		const half = cm.camera.fov * Math.PI / 360;
		const fit = ( aspect ) => Math.sqrt( 3 ) / Math.sin( Math.min( half, Math.atan( Math.tan( half ) * aspect ) ) );
		expect( cm.camera.aspect ).toBeGreaterThan( 0.5 );
		expect( cm.camera.position.distanceTo( cm.controls.target ) ).toBeCloseTo( fit( 0.5 ), 9 );
		// A wider shape than the picture's changes nothing.
		expect( framed( 4 ).camera.position.distanceTo( cm.controls.target ) ).toBeCloseTo( fit( cm.camera.aspect ), 9 );
		expect( framed().camera.position.distanceTo( cm.controls.target ) ).toBeCloseTo( fit( cm.camera.aspect ), 9 );

	} );

	it( 'hands the load\'s framing the picture shape the scene asks for', () => {

		const fit = vi.fn();
		const app = Object.assign( Object.create( PathTracerApp.prototype ), {
			cameraManager: { _alignTarget() {}, _fitViewToScene: fit, controls: { saveState() {}, update() {} }, walkControls: { fitSpeed() {} } },
			assetLoader: { sceneMetadata: { render: { aspect: 0.5 } }, getSceneScale: () => 1 },
		} );
		app._syncControlsAfterLoad();
		expect( fit ).toHaveBeenCalledWith( 0.5 );

	} );

	it( 'frames what the models show: a hidden part is left out, as Zoom to Fit leaves it', () => {

		const shown = new Mesh( new BoxGeometry( 2, 2, 2 ) );
		shown.position.set( 0, 0, 10 );
		const hidden = Object.assign( new Mesh( new BoxGeometry( 1000, 1000, 1000 ) ), { visible: false } );
		const model = new Group().add( shown, hidden );
		model.userData.__rayzeeSceneObject = true;
		const app = Object.assign( Object.create( PathTracerApp.prototype ), { meshScene: new Scene().add( model ) } );
		expect( app._visibleModelBounds() ).toEqual( new Box3( new Vector3( - 1, - 1, 9 ), new Vector3( 1, 1, 11 ) ) );

	} );

	it( 'frames a character where its bones hold it, as it moves', () => {

		// Modelled in centimetres round the origin; its bone brings it to metres, 5 up.
		const geometry = new BoxGeometry( 200, 200, 200 ), n = geometry.attributes.position.count;
		geometry.setAttribute( 'skinIndex', new Uint16BufferAttribute( new Uint16Array( n * 4 ), 4 ) );
		geometry.setAttribute( 'skinWeight', new Float32BufferAttribute( Float32Array.from( { length: n * 4 }, ( _, i ) => ( i % 4 ? 0 : 1 ) ), 4 ) );
		const mesh = new SkinnedMesh( geometry ), bone = new Bone();
		mesh.bind( new Skeleton( [ bone ] ) );
		bone.scale.setScalar( 0.01 );
		bone.position.y = 5;
		const model = new Group().add( mesh, bone );
		model.userData.__rayzeeSceneObject = true;
		const app = Object.assign( Object.create( PathTracerApp.prototype ), { meshScene: new Scene().add( model ) } );
		const shows = ( y ) => {

			const { min, max } = app._visibleModelBounds();
			[ - 1, y - 1, - 1 ].forEach( ( v, i ) => expect( min.getComponent( i ) ).toBeCloseTo( v, 5 ) );
			[ 1, y + 1, 1 ].forEach( ( v, i ) => expect( max.getComponent( i ) ).toBeCloseTo( v, 5 ) );

		};

		shows( 5 );
		bone.position.y = 8;
		shows( 8 );

	} );

	it( 'leaves the view alone for models of no size', () => {

		const cm = fitted();
		const at = cm.camera.position.clone();
		cm.frameBounds( box( [ 5, 5, 5 ], 0 ) );
		expect( cm.camera.position.toArray() ).toEqual( at.toArray() );
		expect( cm._onReset ).not.toHaveBeenCalled();

	} );

	it( 'frames straight down without turning the picture', () => {

		const cm = fitted();
		cm.camera.position.set( 0, 10, 0 );
		// Looking down, the picture's top towards +x.
		cm.camera.quaternion.setFromUnitVectors( new Vector3( 0, 0, - 1 ), new Vector3( 0, - 1, 0 ) );
		cm.camera.quaternion.premultiply( new Quaternion().setFromAxisAngle( new Vector3( 0, 1, 0 ), - Math.PI / 2 ) );
		const top = () => new Vector3( 0, 1, 0 ).applyQuaternion( cm.camera.quaternion );
		expect( top().x ).toBeCloseTo( 1, 6 );
		cm.frameBounds( box( [ 0, 0, 0 ], 1 ) );
		expect( top().x ).toBeGreaterThan( 0.999 );
		expect( new Vector3( 0, 0, - 1 ).applyQuaternion( cm.camera.quaternion ).y ).toBeLessThan( - 0.999 );

	} );

	it( 'orbits the models\' depth where the centre pick finds nothing, and a far surface it finds, past the zoom limit', async () => {

		const far = box( [ 0, 0, - 1000 ], 500 );
		const missed = fitted( { bounds: far } );
		missed.camera.position.set( 0, 0, 0 );
		missed.camera.lookAt( 0, 0, - 1 );
		missed.controls.target.set( 0, 0, - 0.01 );
		missed.controls.maxDistance = 10;
		missed._fitViewToScene();
		await settle();
		expect( missed.controls.target.toArray() ).toEqual( [ 0, 0, - 1000 ] );
		expect( missed.camera.position.toArray() ).toEqual( [ 0, 0, 0 ] );

		const hit = fitted( { bounds: far, pick: { point: new Vector3( 0, 0, - 5000 ) } } );
		hit.camera.position.set( 0, 0, 0 );
		hit.camera.lookAt( 0, 0, - 1 );
		hit.controls.target.set( 0, 0, - 0.01 );
		hit.controls.maxDistance = 10;
		hit._fitViewToScene();
		await settle();
		expect( hit.controls.target.toArray() ).toEqual( [ 0, 0, - 5000 ] );
		expect( hit.camera.position.toArray() ).toEqual( [ 0, 0, 0 ] );

	} );

} );

describe( 'CameraManager framing (Zoom to Fit)', () => {

	const box = ( [ x, y, z ], r ) => new Box3( new Vector3( x - r, y - r, z - r ), new Vector3( x + r, y + r, z + r ) );

	it( 'frames nothing for empty bounds, and fits again once the target moved, though the camera had not', () => {

		const { cm } = manager();
		expect( cm.frameBounds( new Box3() ) ).toBe( false );
		expect( cm.frameBounds( box( [ 0, 0, 0 ], 1 ) ) ).toBe( true );
		expect( cm.frameBounds( box( [ 0, 0, 0 ], 1 ) ) ).toBe( false );
		// The target moved along the line of sight: the picture is the same, the orbit is not.
		const forward = cm.camera.getWorldDirection( new Vector3() );
		cm.controls.target.addScaledVector( forward, 3 );
		cm.controls.keepView();
		expect( cm.frameBounds( box( [ 0, 0, 0 ], 1 ) ) ).toBe( true );
		expect( cm.controls.target.length() ).toBeLessThan( 1e-9 );

	} );

	it( 'fits straight down once: a second fit finds it already there, the lean included', () => {

		const { cm } = manager();
		cm.camera.position.set( 0, 10, 0 );
		cm.camera.quaternion.setFromUnitVectors( new Vector3( 0, 0, - 1 ), new Vector3( 0, - 1, 0 ) );
		expect( cm.frameBounds( box( [ 0, 0, 0 ], 1 ) ) ).toBe( true );
		expect( cm.frameBounds( box( [ 0, 0, 0 ], 1 ) ) ).toBe( false );

	} );

	it( 'reaches the far plane past a large framing, the projection matrix with it', () => {

		const { cm } = manager();
		cm.camera.far = 100;
		cm.camera.updateProjectionMatrix();
		expect( cm.frameBounds( box( [ 0, 0, 0 ], 1000 ) ) ).toBe( true );
		const distance = cm.camera.position.length();
		expect( cm.camera.far ).toBeGreaterThanOrEqual( 2 * ( distance + Math.sqrt( 3 ) * 1000 ) - 1e-6 );
		const fresh = cm.camera.clone();
		fresh.updateProjectionMatrix();
		expect( cm.camera.projectionMatrix.elements ).toEqual( fresh.projectionMatrix.elements );

	} );

} );
