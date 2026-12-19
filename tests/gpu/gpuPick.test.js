/**
 * A GPU pick traces the rendered BVH: over a grid of rays it finds the object (and InstancedMesh copy) and distance
 * three's raycast finds among the visible meshes; a hidden mesh in front, which three's raycast still hits, it passes.
 */

import { it, expect, beforeAll, afterAll } from 'vitest';
import { Scene, Mesh, InstancedMesh, BoxGeometry, SphereGeometry, PlaneGeometry, MeshPhysicalMaterial, Matrix4, Vector3, Raycaster, FrontSide, PerspectiveCamera, Box3 } from 'three';
import { vec4 } from 'three/tsl';
import { describeGPU, createRenderer, evaluate } from './gpu.js';
import { buildInvDir } from '@/core/shaders/BVHTraversal.js';
import { nodePlatform } from '@/core/node/NodePlatform.js';
import { NodeWorker } from '@/core/node/NodeWorker.js';
import { configurePlatform } from '@/core/Platform.js';
import { configureAssets } from '@/core/AssetConfig.js';
import { Volume, VolumeGrid } from '@/core/scene/Volumes.js';
import { openHeadless } from '@/core/viewer/Headless.js';

const ROOT = new URL( '../../', import.meta.url );

class SourceWorker extends NodeWorker {

	constructor( url, options ) {

		const file = new URL( String( url ).replace( /^\//, '' ).split( '?' )[ 0 ], ROOT );
		super( `data:text/javascript,${ encodeURIComponent( `import ${ JSON.stringify( file.href ) };` ) }`, options );

	}

}

const material = ( name ) => new MeshPhysicalMaterial( { name, roughness: 0.5 } );

describeGPU( 'GPU picking', () => {

	let app;

	beforeAll( async () => {

		configurePlatform( { ...nodePlatform(), Worker: SourceWorker } );
		configureAssets( { oidnWeightsBaseUrl: new URL( 'tests/__nothing__/', ROOT ).href } );
		app = await openHeadless( { width: 32, height: 32, strict: false } );

		const floor = new Mesh( new PlaneGeometry( 12, 12 ), material( 'floor' ) );
		floor.name = 'floor';
		floor.rotation.x = - Math.PI / 2;
		const box = new Mesh( new BoxGeometry( 1, 1, 1 ), material( 'box' ) );
		box.name = 'box';
		box.position.set( - 1.6, 0.5, 0 );
		const ball = new Mesh( new SphereGeometry( 0.5, 24, 12 ), material( 'ball' ) );
		ball.name = 'ball';
		ball.position.set( 1.6, 0.5, 0 );

		// One geometry and material on two meshes: stored once, in object space, behind a leaf each.
		const shared = new BoxGeometry( 0.6, 0.6, 0.6 ), twinMaterial = material( 'twin' );
		const twinA = new Mesh( shared, twinMaterial );
		twinA.name = 'twinA';
		twinA.position.set( - 0.5, 0.3, 1.2 );
		twinA.rotation.y = 0.4;
		const twinB = new Mesh( shared, twinMaterial );
		twinB.name = 'twinB';
		twinB.position.set( 0.5, 0.3, 1.2 );
		twinB.scale.setScalar( 1.3 );

		// Tall, behind the rest: in view above it.
		const crowd = new InstancedMesh( new BoxGeometry( 0.4, 1.8, 0.4 ), material( 'crowd' ), 3 );
		crowd.name = 'crowd';
		for ( let i = 0; i < 3; i ++ ) crowd.setMatrixAt( i, new Matrix4().makeTranslation( - 0.9 + i * 0.9, 0.9, - 2.5 ) );

		// In front of the box, hidden: the render looks through it.
		const ghost = new Mesh( new BoxGeometry( 0.8, 0.8, 0.2 ), material( 'ghost' ) );
		ghost.name = 'ghost';
		ghost.position.set( - 1.6, 0.5, 1 );
		ghost.visible = false;

		// One-sided and turned away from the camera: culled for camera rays by both.
		const away = new Mesh( new PlaneGeometry( 0.8, 0.8 ), Object.assign( material( 'away' ), { side: FrontSide } ) );
		away.name = 'away';
		away.position.set( 1.6, 0.6, 1.6 );
		away.rotation.y = Math.PI;

		await app.loadObject3D( new Scene().add( floor, box, ball, twinA, twinB, crowd, ghost, away ), 'pick' );
		app.updateAllMeshVisibility();
		app.camera.position.set( 0, 2.2, 6 );
		app.camera.lookAt( 0, 0.4, 0 );
		app.camera.updateMatrixWorld();
		await app.renderFrames( 1 );

	}, 60000 );

	afterAll( () => app?.dispose() );

	// three's raycast over the same scene, hidden meshes left out as the render leaves them out.
	function reference( x, y ) {

		const raycaster = new Raycaster();
		raycaster.setFromCamera( { x, y }, app.camera );
		const visible = ( o ) => {

			for ( let n = o; n; n = n.parent ) if ( ! n.visible ) return false;
			return true;

		};

		return raycaster.intersectObjects( app.meshScene.children, true ).find( h => h.object.isMesh && visible( h.object ) && h.object !== app.assetLoader.floorPlane ) ?? null;

	}

	it( 'finds what three\'s raycast finds among visible meshes: object, copy and distance', async () => {

		const seen = new Set();
		let rays = 0;
		for ( let y = - 0.9; y <= 0.9; y += 0.08 ) for ( let x = - 0.9; x <= 0.9; x += 0.08 ) {

			const want = reference( x, y );
			const got = await app.interactionManager.pickSurfaceAsync( x, y, { anySurface: true } );
			rays ++;
			if ( ! want ) {

				expect( got ).toBe( null );
				continue;

			}

			expect( got, `ray ${x.toFixed( 2 )}, ${y.toFixed( 2 )}` ).not.toBe( null );
			expect( got.object?.name ).toBe( want.object.name );
			if ( want.instanceId !== undefined ) expect( got.instanceId ).toBe( want.instanceId );
			expect( Math.abs( got.distance - want.distance ) ).toBeLessThan( 1e-3 * want.distance );
			seen.add( want.object.name + ( want.instanceId ?? '' ) );

		}

		expect( rays ).toBeGreaterThan( 200 );
		for ( const name of [ 'floor', 'box', 'ball', 'twinA', 'twinB', 'crowd0', 'crowd1', 'crowd2' ] ) expect( seen ).toContain( name );
		expect( seen ).not.toContain( 'ghost' );

	} );

	it( 'hits along an axis: the centre of a view straight down −z, a shared geometry\'s copy included', async () => {

		const { position, quaternion } = app.camera;
		const saved = [ position.clone(), quaternion.clone() ];
		try {

			for ( const [ name, x, y ] of [[ 'box', - 1.6, 0.5 ], [ 'twinB', 0.5, 0.3 ]] ) {

				app.camera.position.set( x, y, 6 );
				app.camera.lookAt( x, y, 0 );
				app.camera.updateMatrixWorld();
				const want = reference( 0, 0 );
				const raycaster = new Raycaster();
				raycaster.setFromCamera( { x: 0, y: 0 }, app.camera );
				// Exactly along the axis: the case a jittered render ray never meets.
				expect( [ raycaster.ray.direction.x, raycaster.ray.direction.y ] ).toEqual( [ 0, 0 ] );
				const got = await app.interactionManager.pickSurfaceAsync( 0, 0, { anySurface: true } );
				expect( got?.object?.name, name ).toBe( want.object.name );
				expect( Math.abs( got.distance - want.distance ) ).toBeLessThan( 1e-3 * want.distance );

			}

		} finally {

			position.copy( saved[ 0 ] );
			quaternion.copy( saved[ 1 ] );
			app.camera.updateMatrixWorld();

		}

	} );

	it( 'walks a ray exactly along an axis, unturned: a placed or shared box off its edges', async () => {

		await app.interactionManager.pickSurfaceAsync( 0, 0 );
		const pick = app.interactionManager._gpuPick;
		for ( const [ x, y, z ] of [[ - 1.4, 0.55, 0.5 ], [ 0.6, 0.35, 1.59 ]] ) {

			const hit = await pick._trace( app.stages.pathTracer, new Vector3( x, y, 6 ), new Vector3( 0, 0, - 1 ), - 1 );
			expect( hit?.point.z ).toBeCloseTo( z, 4 );

		}

	} );

	// Most trees shrug a NaN off on Apple GPUs, so the inverse is checked itself: a real model's axis-aligned centre missed.
	it( 'inverts a direction with exact zero components to a large finite value, never NaN', async () => {

		const d = new Float32Array( [ 0, 0, - 1, 0, - 0, 0, - 1, 0, 1e-9, 0, - 1, 0, 0.5, 0.5, - 0.7, 0 ] );
		const out = await evaluate( await createRenderer(), 4, { d: [ d, 'vec4' ] }, 'vec4', ( { d } ) => vec4( buildInvDir( d.xyz ), 0 ) );
		expect( Array.from( new Float32Array( out ) ) ).toEqual( [ 1e8, 1e8, - 1, 0, 1e8, 1e8, - 1, 0, 1e8, 1e8, - 1, 0, 2, 2, Math.fround( 1 / - 0.7 ), 0 ] );

	} );

	it( 'sees through a hidden mesh, which the CPU pick still returns, and selects a copy as the CPU pick does', async () => {

		const at = new Vector3( - 1.6, 0.5, 0.5 ).project( app.camera );
		expect( app.interactionManager.pickSurface( at.x, at.y )?.object.name ).toBe( 'ghost' );
		expect( ( await app.interactionManager.pickSurfaceAsync( at.x, at.y ) ).object.name ).toBe( 'box' );

		const copy = new Vector3( 0.9, 1.6, - 2.3 ).project( app.camera );
		expect( app.interactionManager.pickSurface( copy.x, copy.y )?.object.name ).toBe( 'crowd' );
		expect( await app.interactionManager.pickSurfaceAsync( copy.x, copy.y ) ).toMatchObject( { object: { name: 'crowd' }, instanceId: 2 } );

	} );

} );

describeGPU( 'The orbit target a load leaves', () => {

	let app;

	beforeAll( async () => {

		configurePlatform( { ...nodePlatform(), Worker: SourceWorker } );
		configureAssets( { oidnWeightsBaseUrl: new URL( 'tests/__nothing__/', ROOT ).href } );
		app = await openHeadless( { width: 32, height: 32, strict: false } );

	}, 60000 );

	afterAll( () => app?.dispose() );

	const orbitDistance = () => app.camera.position.distanceTo( app.cameraManager.controls.target );
	const until = async ( done ) => {

		for ( let i = 0; i < 250 && ! done(); i ++ ) await new Promise( ( resolve ) => setTimeout( resolve, 20 ) );

	};

	const sceneWith = ( size, at, camera = null ) => {

		const box = new Mesh( new BoxGeometry( size, size, size ), material( 'box' ) );
		box.position.set( ...at );
		return camera ? new Scene().add( box, camera ) : new Scene().add( box );

	};

	it( 'an imported camera orbits the surface at its view\'s centre, picked once the model is on the GPU', async () => {

		const camera = new PerspectiveCamera( 40, 1, 0.1, 100 );
		camera.position.set( 0.2, 0.5, 8 );
		camera.lookAt( 0.2, 0.5, 0 );
		await app.loadObject3D( sceneWith( 1, [ 0.2, 0.5, 0 ], camera ), 'camera' );
		expect( app.cameraManager.currentCameraIndex ).toBe( 1 );
		await until( () => Math.abs( orbitDistance() - 7.5 ) < 1e-3 );
		expect( orbitDistance() ).toBeCloseTo( 7.5, 3 );

	} );

	it( 'where its view\'s centre shows no surface, the models\' depth along it, not a fixed 0.8', async () => {

		const camera = new PerspectiveCamera( 40, 1, 1, 100 );
		camera.position.set( 0, 0, 10000 );
		camera.lookAt( 0, 0, 0 );
		await app.loadObject3D( sceneWith( 1000, [ 5000, 0, 0 ], camera ), 'beside' );
		// Picks run in turn: this one lands after the load's own.
		await app.interactionManager.pickSurfaceAsync( 0, 0, { afterLoad: true } );
		expect( orbitDistance() ).toBeCloseTo( 10000, 1 );

	} );

	// The default camera where a fresh engine leaves it, looking down −z at the origin.
	const fresh = () => {

		app.cameraManager.switchCamera( 0 );
		app.camera.position.set( 0, 0, 5 );
		app.camera.lookAt( 0, 0, 0 );
		app.cameraManager.controls.target.set( 0, 0, 0 );
		Object.assign( app.cameraManager.controls, { minDistance: 0, maxDistance: Infinity } );
		app.cameraManager.controls.update();

	};

	// The distance that fits a sphere of `radius` in the picture.
	const fitting = ( radius ) => {

		const half = app.camera.fov * Math.PI / 360;
		return radius / Math.sin( Math.min( half, Math.atan( Math.tan( half ) * app.camera.aspect ) ) );

	};

	for ( const [ where, size, centre ] of [[ 'around the camera (a chair in millimetres)', [ 652, 1000, 696 ], [ 260, 500, 227 ]], [ 'wholly behind it', [ 100, 100, 100 ], [ 0, 0, 3000 ]]] ) {

		it( `a camera-less model ${ where }: framed from the camera's own direction`, async () => {

			fresh();
			// Left by an earlier scene, the zoom limits must not clamp the framing.
			app.cameraManager.controls.minDistance = 1e5;
			const box = new Mesh( new BoxGeometry( ...size ), material( 'box' ) );
			box.position.set( ...centre );
			await app.loadObject3D( new Scene().add( box ), 'unseen' );
			const radius = new Vector3( ...size ).length() / 2;
			expect( app.cameraManager.controls.target.distanceTo( new Vector3( ...centre ) ) ).toBeLessThan( 1e-6 * radius );
			expect( orbitDistance() / fitting( radius ) ).toBeCloseTo( 1, 6 );
			expect( app.camera.getWorldDirection( new Vector3() ).angleTo( new Vector3( 0, 0, - 1 ) ) ).toBeLessThan( 1e-9 );

		} );

	}

	it( 'a camera-less model is framed by what it shows: a hidden part is left out', async () => {

		fresh();
		const box = new Mesh( new BoxGeometry( 100, 100, 100 ), material( 'box' ) );
		box.position.set( 0, 0, 3000 );
		const hidden = Object.assign( new Mesh( new BoxGeometry( 1e5, 10, 10 ), material( 'hidden' ) ), { visible: false } );
		hidden.position.set( 5e4, 0, 3000 );
		await app.loadObject3D( new Scene().add( box, hidden ), 'hidden part' );
		const radius = new Vector3( 100, 100, 100 ).length() / 2;
		expect( app.cameraManager.controls.target.distanceTo( box.position ) ).toBeLessThan( 1e-6 * radius );
		expect( orbitDistance() / fitting( radius ) ).toBeCloseTo( 1, 6 );

	} );

	it( 'a camera-less model far larger than the view: the camera stays, its orbit target goes onto the model', async () => {

		fresh();
		const before = app.camera.position.clone();
		await app.loadObject3D( sceneWith( 20000, [ 0, 0, - 15000 ] ), 'large' );
		expect( app.camera.position.distanceTo( before ) ).toBeLessThan( 1e-9 );
		// The pick lands after the load: the view is the same, so nothing restarts.
		let changes = 0;
		const count = () => changes ++;
		app.cameraManager.controls.addEventListener( 'change', count );
		await app.interactionManager.pickSurfaceAsync( 0, 0, { afterLoad: true } );
		app.cameraManager.updateControls();
		app.cameraManager.controls.removeEventListener( 'change', count );
		expect( changes ).toBe( 0 );
		expect( orbitDistance() ).toBeCloseTo( 5005, 0 );
		expect( app.camera.position.distanceTo( before ) ).toBeLessThan( 1e-9 );
		// Reset Camera orbits the surface too.
		app.cameraManager.resetView();
		expect( orbitDistance() ).toBeCloseTo( 5005, 0 );

	} );

	it( 'a camera inside a room at room scale stays where it was, orbiting what it did', async () => {

		fresh();
		const before = app.camera.position.clone();
		await app.loadObject3D( sceneWith( 20, [ 0, 5, 0 ] ), 'room' );
		await app.interactionManager.pickSurfaceAsync( 0, 0, { afterLoad: true } );
		expect( app.camera.position.distanceTo( before ) ).toBeLessThan( 1e-9 );
		expect( orbitDistance() ).toBeCloseTo( 5, 6 );

	} );

	it( 'a panorama is never framed; an orthographic view is sized to the models instead', async () => {

		const chair = () => sceneWith( 1000, [ 260, 500, 227 ] );
		try {

			app.settings.set( 'cameraProjection', 'equirectangular' );
			fresh();
			const before = app.camera.position.clone();
			await app.loadObject3D( chair(), 'panorama' );
			expect( app.camera.position.distanceTo( before ) ).toBeLessThan( 1e-9 );

			app.settings.set( 'cameraProjection', 'orthographic' );
			fresh();
			await app.loadObject3D( chair(), 'orthographic' );
			const radius = Math.sqrt( 3 ) * 500;
			expect( app.cameraManager.orthoHeight / ( 2 * radius / Math.min( 1, app.camera.aspect ) ) ).toBeCloseTo( 1, 6 );

		} finally {

			app.settings.set( 'cameraProjection', 'perspective' );

		}

	} );

	it( 'Zoom to Fit frames the models, then the selection, from where the camera looks, in any picture shape', async () => {

		fresh();
		const big = new Mesh( new BoxGeometry( 2, 2, 2 ), material( 'big' ) );
		big.position.set( 0, 1, 0 );
		const small = new Mesh( new BoxGeometry( 0.5, 0.5, 0.5 ), material( 'small' ) );
		small.name = 'small';
		small.position.set( 3, 0.25, 1 );
		await app.loadObject3D( new Scene().add( big, small ), 'fit' );
		const near0 = app.camera.near;
		const corners = ( box ) => [ 0, 1, 2, 3, 4, 5, 6, 7 ].map( ( i ) => new Vector3( i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z ) );
		const inPicture = ( box ) => corners( box ).every( ( p ) => {

			const q = p.clone().project( app.camera );
			return Math.abs( q.x ) <= 1 + 1e-9 && Math.abs( q.y ) <= 1 + 1e-9 && q.z < 1;

		} );

		try {

			for ( const aspect of [ 0.5, 1, 2 ] ) {

				app.camera.position.set( 20, 15, 30 );
				app.camera.lookAt( 10, 0, 0 );
				Object.assign( app.camera, { aspect } ).updateProjectionMatrix();
				app.cameraManager.controls.target.set( 10, 0, 0 );
				const direction = app.camera.getWorldDirection( new Vector3() );
				expect( app.fitToView() ).toBe( true );
				const bounds = app.getModelBounds();
				expect( app.cameraManager.controls.target.distanceTo( bounds.getCenter( new Vector3() ) ) ).toBeLessThan( 1e-9 );
				expect( app.camera.getWorldDirection( new Vector3() ).angleTo( direction ) ).toBeLessThan( 1e-9 );
				expect( inPicture( bounds ), `aspect ${ aspect }` ).toBe( true );

			}

			// Again: already there, nothing restarts.
			expect( app.fitToView() ).toBe( false );

			// What is hidden is left out (the load's own copy of it).
			const shown = app.meshScene.getObjectByName( 'small' );
			shown.visible = false;
			app.camera.position.set( 20, 15, 30 );
			expect( app.fitToView() ).toBe( true );
			expect( app.cameraManager.controls.target.distanceTo( new Vector3( 0, 1, 0 ) ) ).toBeLessThan( 1e-9 );
			shown.visible = true;

			// The selection alone, kept between the clip planes the overlays use.
			app.interactionManager.selectedObject = small;
			app.camera.near = 50;
			expect( app.fitToView() ).toBe( true );
			const own = new Box3().setFromObject( small );
			const ownRadius = own.getSize( new Vector3() ).length() / 2;
			expect( app.cameraManager.controls.target.distanceTo( own.getCenter( new Vector3() ) ) ).toBeLessThan( 1e-9 );
			expect( orbitDistance() / fitting( ownRadius ) ).toBeCloseTo( 1, 6 );
			expect( app.camera.near ).toBeLessThan( orbitDistance() - ownRadius );
			// Reset Camera puts the clip planes back.
			app.cameraManager.resetView();
			expect( app.camera.near ).toBe( near0 );

			// Never nearer than an imported camera's clip start.
			app.camera.userData.clipStart = 10;
			expect( app.fitToView() ).toBe( true );
			expect( orbitDistance() - ownRadius ).toBeGreaterThan( 10 );
			app.camera.userData.clipStart = 0;

			// Every copy of an instanced mesh, wherever they stand round it.
			const copies = new InstancedMesh( new BoxGeometry( 1, 1, 1 ), material( 'copies' ), 2 );
			copies.setMatrixAt( 0, new Matrix4().makeTranslation( 10, 0, 0 ) );
			copies.setMatrixAt( 1, new Matrix4().makeTranslation( 30, 0, 0 ) );
			app.interactionManager.selectedObject = copies;
			expect( app.fitToView() ).toBe( true );
			expect( app.cameraManager.controls.target.distanceTo( new Vector3( 20, 0, 0 ) ) ).toBeLessThan( 1e-9 );
			// A spilled scene's copies: their list emptied on the page, their box kept, and kept as it is.
			app.camera.position.set( 20, 15, 30 );
			copies.instanceMatrix.array = new Float32Array( 0 );
			expect( app.fitToView() ).toBe( true );
			expect( copies.boundingBox.min.toArray() ).toEqual( [ 9.5, - 0.5, - 0.5 ] );
			expect( app.cameraManager.controls.target.distanceTo( new Vector3( 20, 0, 0 ) ) ).toBeLessThan( 1e-9 );

			// A cloud by its own bounds; an empty group round where it is.
			const cloud = new Volume( VolumeGrid.fromFunction( 8, () => 1 ), {} );
			cloud.position.set( - 5, 1, 0 );
			cloud.scale.setScalar( 3 );
			app.interactionManager.selectedObject = cloud;
			expect( app.fitToView() ).toBe( true );
			const cloudBox = cloud.getLocalBounds( new Box3() ).applyMatrix4( cloud.matrixWorld );
			expect( app.cameraManager.controls.target.distanceTo( cloudBox.getCenter( new Vector3() ) ) ).toBeLessThan( 1e-9 );
			const marker = new Scene();
			marker.position.set( 5, 5, 5 );
			app.interactionManager.selectedObject = marker;
			expect( app.fitToView() ).toBe( true );
			expect( app.cameraManager.controls.target.distanceTo( marker.position ) ).toBeLessThan( 1e-9 );

			// Locked (a final render, Results, a video export): the view stays.
			app.camera.position.set( 20, 15, 30 );
			app.cameraManager.controls.enabled = false;
			expect( app.fitToView() ).toBe( false );
			app.cameraManager.controls.enabled = true;

			// A panorama sees every way at once: left as it is.
			app.settings.set( 'cameraProjection', 'equirectangular' );
			const before = app.camera.position.clone();
			expect( app.fitToView() ).toBe( false );
			expect( app.camera.position.distanceTo( before ) ).toBe( 0 );

		} finally {

			app.settings.set( 'cameraProjection', 'perspective' );
			app.interactionManager.selectedObject = null;
			Object.assign( app.camera, { aspect: 1 } ).updateProjectionMatrix();

		}

	} );

	it( 'Reset Camera keeps the clip planes a model added widened', async () => {

		fresh();
		await app.loadObject3D( sceneWith( 1, [ 0, 0, 0 ] ), 'small' );
		const far0 = app.camera.far;
		await app.addModelFromObject3D( sceneWith( 5000, [ 0, 0, - 3000 ] ), { name: 'terrain' } );
		const grown = app.camera.far;
		expect( grown ).toBeGreaterThan( far0 );
		app.cameraManager.resetView();
		expect( app.camera.far ).toBe( grown );

	} );

} );
