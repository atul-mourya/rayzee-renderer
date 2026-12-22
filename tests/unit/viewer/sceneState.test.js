import { describe, it, expect, vi } from 'vitest';
import { Box3, BufferGeometry, Color, Group, Mesh, MeshStandardMaterial, Object3D, PerspectiveCamera, PointLight, Scene, Vector2, Vector3 } from 'three';
import { toPortable, fromPortable } from '@/core/Portable.js';
import { captureSceneState, applySceneState, captureStudio, applyStudio, SCENE_STATE_VERSION, STUDIO_FORMAT, STUDIO_SETTINGS } from '@/core/viewer/SceneState.js';
import { VERSION } from '@/core/Version.js';
import { LightManager } from '@/core/lights/LightManager.js';
import { CameraManager } from '@/core/viewer/camera/CameraManager.js';
import { CameraTrack } from '@/core/viewer/animation/CameraTrack.js';
import { RenderSettings, SETTING_SOURCE } from '@/core/RenderSettings.js';
import { ENGINE_DEFAULTS } from '@/core/EngineDefaults.js';
import { MaterialDataManager } from '@/core/materials/MaterialDataManager.js';
import { MATERIAL_DATA_LAYOUT } from '@/core/scene/BufferLayout.js';
import { Volume, VolumeGrid } from '@/core/scene/Volumes.js';

const json = value => JSON.parse( JSON.stringify( value ) );

function canvas() {

	const doc = new EventTarget();
	doc.defaultView = new EventTarget();
	const element = new EventTarget();
	Object.assign( element, { ownerDocument: doc, clientWidth: 800, clientHeight: 400, style: {}, getRootNode: () => doc } );
	return element;

}

function cameraManager( modelCameras = [] ) {

	const cm = new CameraManager( canvas() );
	const settings = { cameraProjection: 'perspective', focusDistance: 5, enableDOF: false, aperture: 16, dofBlur: 0 };
	cm.initCallbacks( {
		onResize: vi.fn(),
		onReset: vi.fn(),
		getSettings: key => settings[ key ],
		applySettings: updates => {

			Object.assign( settings, updates );
			if ( updates.cameraProjection ) cm.applyProjection( updates.cameraProjection );

		},
	} );
	cm.setCameras( [ cm.camera, ...modelCameras ] );
	return { cm, settings };

}

function lightManager() {

	const scene = new Scene();
	const helpers = { visible: false, clear: vi.fn(), remove: vi.fn(), sync: vi.fn(), update: vi.fn() };
	return new LightManager( scene, helpers, { updateLights: vi.fn() } );

}

describe( 'portable values', () => {

	it( 'keeps colours, vectors and infinities through JSON', () => {

		const value = { color: new Color( 0.1, 0.2, 0.3 ), scale: new Vector2( 1, - 1 ), far: Infinity, list: [ 1, new Vector3( 1, 2, 3 ) ], name: 'x' };
		const back = fromPortable( json( toPortable( value ) ) );

		expect( back.color.isColor ).toBe( true );
		expect( back.color.toArray() ).toEqual( value.color.toArray() );
		expect( back.scale.isVector2 ).toBe( true );
		expect( back.far ).toBe( Infinity );
		expect( back.list[ 1 ].toArray() ).toEqual( [ 1, 2, 3 ] );
		expect( back.name ).toBe( 'x' );

	} );

	it( 'leaves out what is not plain data', () => {

		expect( toPortable( { fn: () => 1, object: new Object3D(), ok: 1 } ) ).toEqual( { ok: 1 } );

	} );

} );

describe( 'LightManager sessions', () => {

	it( 'restores every light as it was, targets and masks included', () => {

		const a = lightManager();
		a.addLight( 'SpotLight' );
		a.addLight( 'RectAreaLight' );
		a.addLight( 'DirectionalLight' );
		const [ spot, rect, sun ] = a.scene.getObjectsByProperty( 'isLight', true );
		spot.color.setRGB( 0.25, 0.5, 0.75 );
		spot.angle = 0.3;
		spot.penumbra = 0.4;
		spot.target.position.set( 1, 0, - 2 );
		spot.userData.gobo = { name: 'bars', index: 3, intensity: 0.5, inverted: true, scale: 5 };
		rect.width = 3;
		rect.rotation.set( 0.2, 0.4, 0 );
		sun.userData.angle = 0.01;

		const records = json( a.serialize() );
		const b = lightManager();
		const restored = b.restore( records );

		expect( restored.map( l => l.type ) ).toEqual( [ 'SpotLight', 'RectAreaLight', 'DirectionalLight' ] );
		const withoutUuid = lights => lights.map( light => ( { ...light, uuid: undefined } ) );
		expect( withoutUuid( b.getLights() ) ).toEqual( withoutUuid( a.getLights() ) );
		expect( restored[ 0 ].color.toArray() ).toEqual( [ 0.25, 0.5, 0.75 ] );
		expect( restored[ 0 ].target.parent ).toBe( b.scene );
		expect( restored[ 1 ].quaternion.toArray() ).toEqual( rect.quaternion.toArray() );
		expect( restored[ 0 ].userData.gobo ).toEqual( spot.userData.gobo );

	} );

	it( 'serialises the lights a host added alone, and replaces only those, the model\'s own staying', () => {

		const a = lightManager();
		const model = new Scene();
		const fromFile = new PointLight();
		fromFile.name = 'from the file';
		model.add( fromFile );
		a.transferSceneLights( model );
		a.addLight( 'SpotLight' );
		expect( a.serialize( { added: true } ).map( r => r.type ) ).toEqual( [ 'SpotLight' ] );
		expect( a.serialize().map( r => r.type ).sort() ).toEqual( [ 'PointLight', 'SpotLight' ] );

		const b = lightManager();
		b.transferSceneLights( model );
		b.addLight( 'DirectionalLight' );
		const records = json( a.serialize( { added: true } ) );
		const added = b.replaceUserLights( records );
		expect( added.map( l => l.type ) ).toEqual( [ 'SpotLight' ] );
		expect( b.getLights().map( l => l.name ).sort() ).toEqual( [ records[ 0 ].name, 'from the file' ].sort() );
		// Still the host's: a second studio replaces it in turn.
		expect( b.serialize( { added: true } ).map( r => r.type ) ).toEqual( [ 'SpotLight' ] );

	} );

	it( 'keeps host lights through a rebuild that re-transfers the model lights', () => {

		const lights = lightManager();
		lights.addLight( 'PointLight' );

		const model = new Scene();
		const fromFile = new Object3D();
		model.add( fromFile );
		const light = new ( lights.scene.children[ 0 ].constructor )();
		light.name = 'from the file';
		fromFile.add( light );

		lights.transferSceneLights( model, { keepUserLights: true } );
		expect( lights.getLights().map( l => l.name ).sort() ).toEqual( [ 'Point 1', 'from the file' ] );

		lights.transferSceneLights( model, { keepUserLights: true } );
		expect( lights.getLights() ).toHaveLength( 2 );

		lights.transferSceneLights( model );
		expect( lights.getLights().map( l => l.name ) ).toEqual( [ 'from the file' ] );

	} );

} );

describe( 'CameraManager sessions', () => {

	it( 'restores the view, the cameras the user added and which one is active', () => {

		const model = new PerspectiveCamera( 35, 1.5, 0.1, 100 );
		model.name = 'Shot A';
		model.position.set( 3, 2, 1 );

		const { cm: a, settings } = cameraManager( [ model ] );
		a.camera.position.set( 0, 3, 8 );
		a.controls.target.set( 0, 1, 0 );
		a.controls.update();
		a.addCameraFromView( 'Mine' );
		a.switchCamera( 1 );
		Object.assign( settings, { enableDOF: true, aperture: 2.8 } );
		a.switchCamera( 2 );
		a.camera.position.set( - 4, 5, 6 );
		a.controls.target.set( 1, 1, 1 );
		a.controls.update();
		a.setAFScreenPoint( 0.2, 0.7 );

		const state = json( a.serialize() );

		const copy = model.clone();
		const { cm: b } = cameraManager( [ copy ] );
		const { mismatched } = b.restore( state );

		expect( mismatched ).toEqual( [] );
		expect( b.getCameraNames() ).toEqual( a.getCameraNames() );
		expect( b.currentCameraIndex ).toBe( 2 );
		expect( b.camera.position.toArray() ).toEqual( a.camera.position.toArray() );
		expect( b.camera.quaternion.toArray() ).toEqual( a.camera.quaternion.toArray() );
		expect( b.controls.target.toArray() ).toEqual( [ 1, 1, 1 ] );
		expect( b.cameras[ 1 ].userData.__rayzeeEffects ).toMatchObject( { enableDOF: true, aperture: 2.8 } );
		expect( b.cameras[ 2 ].userData.__rayzeeOrbitTarget.toArray() ).toEqual( [ 0, 1, 0 ] );
		expect( b.afScreenPoint ).toEqual( { x: 0.2, y: 0.7 } );

		b.switchCamera( 0 );
		a.switchCamera( 0 );
		expect( b.camera.position.toArray() ).toEqual( a.camera.position.toArray() );

	} );

	it( 'keeps a model camera that no longer matches as it loaded', () => {

		const model = new PerspectiveCamera();
		model.name = 'Old';
		const { cm: a } = cameraManager( [ model ] );
		a.cameras[ 1 ].userData.__rayzeeEffects = { aperture: 1 };
		const state = json( a.serialize() );

		const renamed = new PerspectiveCamera();
		renamed.name = 'New';
		const { cm: b } = cameraManager( [ renamed ] );
		expect( b.restore( state ).mismatched ).toEqual( [ 'Old' ] );
		expect( renamed.userData.__rayzeeEffects ).toBeUndefined();

	} );

} );

describe( 'timeline and settings sessions', () => {

	it( 'restores camera keys', () => {

		const a = new CameraTrack();
		a.add( { position: new Vector3( 1, 2, 3 ), target: new Vector3(), fov: 40, orthoHeight: 2 }, 0 );
		a.add( { position: new Vector3( 4, 5, 6 ), target: new Vector3( 1, 0, 0 ), fov: 50, orthoHeight: 3 }, 2 );

		const b = new CameraTrack();
		b.restore( json( a.serialize() ) );

		expect( b.serialize() ).toEqual( a.serialize() );
		expect( b.sample( 1 ).position.toArray() ).toEqual( a.sample( 1 ).position.toArray() );

	} );

	it( 'saves only what a host set and leaves out keys this engine does not route', () => {

		const a = new RenderSettings( { maxBounces: 4, exposure: 1 } );
		a.set( 'maxBounces', 12 );
		a.setMany( { environmentRotation: 35 }, { source: SETTING_SOURCE.SCENE_METADATA } );
		const saved = json( a.serialize() );
		expect( saved ).toEqual( { maxBounces: 12 } );

		const b = new RenderSettings( { maxBounces: 4 } );
		expect( b.restore( { ...saved, retiredSetting: 3 } ) ).toEqual( [ 'retiredSetting' ] );
		expect( b.getEffective().maxBounces ).toMatchObject( { value: 12, source: SETTING_SOURCE.HOST } );

	} );

	it( 'saves every setting a host set and restores each as it was set', () => {

		// Away from its default: a number one up, a flag flipped, a string another value it takes.
		const other = {
			integrator: 'bidirectional', shadowRays: 'all', renderLimitMode: 'time', backgroundColor: '#123456', fogColor: '#654321',
			cameraProjection: 'orthographic', dofMode: 'physical', fogBounds: { min: [ - 1, 0, - 1 ], max: [ 1, 2, 1 ] }, fogFloor: 0.5,
			panoramaLonRange: [ - 90, 90 ], panoramaLatRange: [ - 45, 45 ], pixelFilter: 'triangle',
		};
		const away = ( key, d ) => ( key in other ? other[ key ] : typeof d === 'boolean' ? ! d : typeof d === 'number' ? d + 1 : undefined );
		const a = new RenderSettings( ENGINE_DEFAULTS );
		const asSet = {};
		for ( const [ key, d ] of Object.entries( ENGINE_DEFAULTS ) ) {

			const value = away( key, d );
			expect( value, `a value for ${key}` ).not.toBeUndefined();
			a.set( key, value );
			asSet[ key ] = a.get( key );

		}

		const b = new RenderSettings( ENGINE_DEFAULTS );
		expect( b.restore( json( a.serialize() ) ) ).toEqual( [] );
		const lost = Object.keys( ENGINE_DEFAULTS ).filter( ( key ) => JSON.stringify( toPortable( b.get( key ) ) ) !== JSON.stringify( toPortable( asSet[ key ] ) ) );
		expect( lost ).toEqual( [] );

	} );

	it( 'records the value of every material property a host set', () => {

		const materials = new MaterialDataManager( null );
		materials.materialStorageAttr = { array: new Float32Array( MATERIAL_DATA_LAYOUT.FLOATS_PER_MATERIAL * 2 ) };
		materials._notifyReset = () => {};

		materials.updateMaterialProperty( 1, 'roughness', 0.25 );
		materials.updateMaterialProperty( 1, 'attenuationColor', new Color( 0.5, 0.25, 1 ) );
		materials.updateMaterialProperty( 1, 'attenuationDistance', Infinity );

		const edits = json( materials.serializeHostEdits() );
		expect( edits ).toHaveLength( 1 );
		expect( edits[ 0 ].index ).toBe( 1 );
		const props = fromPortable( edits[ 0 ].props );
		expect( props.roughness ).toBe( 0.25 );
		expect( props.attenuationColor.toArray() ).toEqual( [ 0.5, 0.25, 1 ] );
		expect( props.attenuationDistance ).toBe( Infinity );

	} );

} );

// The same model loaded twice: equal shape and names, new uuids.
function loadedScene() {

	const root = new Scene();
	const model = Object.assign( new Group(), { name: 'Room' } );
	const table = Object.assign( new Group(), { name: 'Table' } );
	const top = Object.assign( new Mesh( new BufferGeometry(), new MeshStandardMaterial( { name: 'Oak' } ) ), { name: 'Top' } );
	const leg = Object.assign( new Mesh( new BufferGeometry(), [ new MeshStandardMaterial( { name: 'Steel' } ) ] ), { name: 'Leg' } );
	const lamp = Object.assign( new Mesh( new BufferGeometry(), new MeshStandardMaterial( { name: 'Shade' } ) ), { name: 'Lamp' } );
	const bulb = Object.assign( new PointLight(), { visible: false } );
	top.userData.materialIndex = 0;
	leg.userData.materialIndex = 1;
	lamp.userData.materialIndex = 2;
	table.add( top, leg );
	model.add( table, lamp, bulb );
	root.add( model );
	return { root, model, table, top, leg, lamp, bulb };

}

function stateApp( scene = loadedScene() ) {

	return {
		scene,
		meshScene: scene.root,
		sceneModel: scene.model,
		sceneMeshes: [ scene.top, scene.leg, scene.lamp ],
		assetLoader: { sceneSourceKey: 'room.glb' },
		stages: { pathTracer: { materialData: { materialCount: 3, serializeHostEdits: () => [] } } },
		settings: { serialize: () => ( { exposure: 2 } ), restore: vi.fn( () => [] ) },
		environmentManager: { hdriSource: 'https://x.test/studio.hdr', serialize: () => ( { hdri: 'https://x.test/studio.hdr' } ), restore: vi.fn( async () => {} ) },
		color: null,
		lightManager: { serialize: () => [ { type: 'PointLight' } ], restore: vi.fn( () => [] ) },
		cameraManager: { serialize: () => ( { active: 0 } ), restore: vi.fn( () => ( { mismatched: [] } ) ) },
		timeline: { serialize: () => ( { keys: [ 1 ] } ), restore: vi.fn() },
		transformManager: { movedObjects: [], noteMoved: vi.fn() },
		addModel: vi.fn( async () => {} ),
		setMaterialProperty: vi.fn(),
		updateAllMeshVisibility: vi.fn(),
		updateMeshTransforms: vi.fn(),
		loadEnvironment: vi.fn( async () => {} ),
		loadFile: vi.fn( async () => {} ),
		loadColorConfig: vi.fn( async () => {} ),
		unloadColorConfig: vi.fn( async () => {} ),
		applyColorWorkingSpace: vi.fn( async () => {} ),
		_dispatchCamerasUpdated: vi.fn(),
		reset: vi.fn(),
	};

}

const sections = ( { skipped } ) => skipped.map( s => s.section );

describe( 'captureSceneState', () => {

	it( 'records the edits by place and name, as plain JSON', () => {

		const app = stateApp();
		const { scene } = app;
		scene.leg.visible = false;
		scene.table.position.set( 1, 2, 3 );
		app.transformManager.movedObjects = [ scene.table, new Object3D() ];
		app.stages.pathTracer.materialData.serializeHostEdits = () => [ { index: 2, props: { roughness: 0.3 } }, { index: 9, props: {} } ];
		scene.root.add(
			Object.assign( new Group(), { name: 'vase.glb', userData: { __rayzeeSceneObject: true, __rayzeeName: 'Vase', __rayzeeSourceUrl: 'https://x.test/vase.glb', __rayzeeCacheKey: 'v1' } } ),
			Object.assign( new Group(), { name: 'Mug', userData: { __rayzeeSceneObject: true } } ),
		);
		scene.model.userData.__rayzeeSceneObject = true;

		const state = captureSceneState( app );

		expect( json( state ) ).toEqual( state );
		expect( state ).toMatchObject( {
			v: SCENE_STATE_VERSION,
			engine: VERSION,
			scene: { key: 'room.glb', name: 'Room', meshes: 3, materials: 3 },
			appended: [ { name: 'Vase', url: 'https://x.test/vase.glb', cacheKey: 'v1' }, { name: 'Mug', url: null, cacheKey: null } ],
			settings: { exposure: 2 },
			environment: { hdri: 'https://x.test/studio.hdr' },
			color: null,
			lights: [ { type: 'PointLight' } ],
			cameras: { active: 0 },
			timeline: { keys: [ 1 ] },
			materials: [ { index: 2, props: { roughness: 0.3 }, name: 'Shade' }, { index: 9, props: {}, name: '' } ],
			hidden: [[ 0, 0, 1 ], [ 0, 2 ]],
			moved: [ { path: [ 0, 0 ], name: 'Table', position: [ 1, 2, 3 ], quaternion: [ 0, 0, 0, 1 ], scale: [ 1, 1, 1 ] } ],
		} );

	} );

	it( 'records the colour pipeline by config and view, and the working space only once adopted', () => {

		const app = stateApp();
		app.color = { status: () => ( {
			config: { id: 'studio-config' },
			activeView: { display: 'sRGB', view: 'AgX', configId: 'other' },
			workingSpaceAdopted: false,
			workingSpace: 'ACEScg',
			context: { SHOT: '010' },
		} ) };
		expect( captureSceneState( app ).color ).toEqual( {
			config: { id: 'studio-config' },
			view: { display: 'sRGB', view: 'AgX', look: null },
			transform: null,
			workingSpace: null,
			context: { SHOT: '010' },
		} );

		app.color = { status: () => ( { activeTransform: { id: 'filmic' }, workingSpaceAdopted: true, workingSpace: 'ACEScg' } ) };
		expect( captureSceneState( app ).color ).toEqual( { config: null, view: null, transform: 'filmic', workingSpace: 'ACEScg', context: null } );

	} );

} );

describe( 'applySceneState', () => {

	function saved( edit = () => {} ) {

		const before = stateApp();
		edit( before );
		return json( captureSceneState( before ) );

	}

	it( 'refuses another version', async () => {

		await expect( applySceneState( stateApp(), { v: 99 } ) ).rejects.toThrow( /version 99/ );
		await expect( applySceneState( stateApp(), null ) ).rejects.toThrow( /version undefined/ );

	} );

	it( 'puts back what is hidden from the camera, over what the file says; an older state leaves the file\'s', async () => {

		const fromFile = () => {

			const app = stateApp();
			app.scene.lamp.userData.visibleToCamera = false;
			return app;

		};

		const before = fromFile();
		before.scene.leg.userData.visibleToCamera = false;
		before.scene.lamp.userData.visibleToCamera = true;
		const state = json( captureSceneState( before ) );

		const app = fromFile();
		await applySceneState( app, state );
		expect( app.scene.leg.userData.visibleToCamera ).toBe( false );
		expect( app.scene.leg.visible ).toBe( true );
		expect( app.scene.lamp.userData.visibleToCamera ).not.toBe( false );

		delete state.hiddenFromCamera;
		const older = fromFile();
		await applySceneState( older, state );
		expect( older.scene.lamp.userData.visibleToCamera ).toBe( false );

	} );

	it( 'puts visibility, moves and material edits back on a fresh load of the same scene', async () => {

		const state = saved( ( app ) => {

			app.scene.leg.visible = false;
			app.scene.bulb.visible = true;
			app.scene.table.position.set( 0, 5, 0 );
			app.scene.table.rotation.set( 0, 0.5, 0 );
			app.scene.table.scale.setScalar( 2 );
			app.transformManager.movedObjects = [ app.scene.table ];
			app.stages.pathTracer.materialData.serializeHostEdits = () => [ { index: 0, props: { roughness: 0.3, color: toPortable( new Color( 1, 0, 0 ) ) } } ];

		} );
		const app = stateApp();
		const { top, leg, table, lamp, bulb } = app.scene;
		const color = top.material.color;

		const { skipped } = await applySceneState( app, state );

		expect( skipped ).toEqual( [] );
		expect( leg.visible ).toBe( false );
		expect( top.visible && lamp.visible && table.visible ).toBe( true );
		// Loaded off, shown before the save: shown again, as an object would be.
		expect( bulb.visible ).toBe( true );
		expect( app.updateAllMeshVisibility ).toHaveBeenCalledOnce();
		expect( table.position.toArray() ).toEqual( [ 0, 5, 0 ] );
		expect( table.rotation.y ).toBeCloseTo( 0.5, 12 );
		expect( table.matrixWorld.elements[ 0 ] ).toBeCloseTo( 2 * Math.cos( 0.5 ), 12 );
		expect( app.transformManager.noteMoved ).toHaveBeenCalledWith( table );
		expect( app.updateMeshTransforms ).toHaveBeenCalledWith( [ 0, 1 ] );
		expect( top.material.roughness ).toBe( 0.3 );
		// Raster passes (the selection outline) rebuild it too.
		expect( top.material.version ).toBeGreaterThan( 0 );
		expect( top.material.color ).toBe( color );
		expect( color.toArray() ).toEqual( [ 1, 0, 0 ] );
		expect( app.setMaterialProperty ).toHaveBeenCalledWith( 0, 'roughness', 0.3 );
		expect( app.settings.restore ).toHaveBeenCalledWith( { exposure: 2 } );
		expect( app.lightManager.restore ).toHaveBeenCalledWith( [ { type: 'PointLight' } ] );
		expect( app.cameraManager.restore ).toHaveBeenCalledWith( { active: 0 } );
		expect( app._dispatchCamerasUpdated ).toHaveBeenCalledOnce();
		expect( app.timeline.restore ).toHaveBeenCalledWith( { keys: [ 1 ] } );
		expect( app.reset ).toHaveBeenCalledOnce();

	} );

	it( 'brings a model light hidden in the outliner back hidden, its traced copy too, and one click shows both', async () => {

		const session = ( scene ) => {

			scene.bulb.visible = true;
			const app = stateApp( scene );
			const lights = lightManager();
			lights.transferSceneLights( scene.root );
			app.lightManager = lights;
			app.updateAllMeshVisibility = vi.fn( () => lights.followVisibility() );
			const copy = () => lights.getLights().find( ( l ) => l.type === 'PointLight' );
			return { app, lights, copy };

		};

		const before = session( loadedScene() );
		before.app.scene.bulb.visible = false;
		before.app.updateAllMeshVisibility();
		expect( before.copy().visible ).toBe( false );
		const state = json( captureSceneState( before.app ) );

		const after = session( loadedScene() );
		expect( after.copy().visible ).toBe( true );
		await applySceneState( after.app, state );
		expect( after.app.scene.bulb.visible ).toBe( false );
		expect( after.copy().visible ).toBe( false );

		after.app.scene.bulb.visible = true;
		after.app.updateAllMeshVisibility();
		expect( after.copy().visible ).toBe( true );

		// Hidden in the outliner, its copy switched back on in the Lights panel: both come back so.
		const lit = session( loadedScene() );
		lit.app.scene.bulb.visible = false;
		lit.app.updateAllMeshVisibility();
		lit.lights.scene.getObjectsByProperty( 'isLight', true ).find( ( l ) => l.isPointLight ).visible = true;
		const litState = json( captureSceneState( lit.app ) );
		const back = session( loadedScene() );
		await applySceneState( back.app, litState );
		expect( back.app.scene.bulb.visible ).toBe( false );
		expect( back.copy().visible ).toBe( true );

	} );

	it( 'leaves objects and materials as loaded when the scene is another one, and says so', async () => {

		const state = saved( ( app ) => {

			app.scene.leg.visible = false;
			app.stages.pathTracer.materialData.serializeHostEdits = () => [ { index: 0, props: { roughness: 0.3 } } ];

		} );
		const app = stateApp();
		app.sceneMeshes = app.sceneMeshes.slice( 1 );

		const result = await applySceneState( app, state );

		expect( sections( result ) ).toEqual( [ 'scene' ] );
		expect( result.skipped[ 0 ] ).toMatchObject( { saved: { meshes: 3 }, now: { meshes: 2 } } );
		expect( app.scene.leg.visible ).toBe( true );
		expect( app.setMaterialProperty ).not.toHaveBeenCalled();
		expect( app.settings.restore ).toHaveBeenCalled();
		expect( app.reset ).toHaveBeenCalledOnce();

	} );

	it( 'skips a renamed material or object, and keeps going', async () => {

		const state = saved( ( app ) => {

			app.transformManager.movedObjects = [ app.scene.lamp ];
			app.stages.pathTracer.materialData.serializeHostEdits = () => [ { index: 1, props: { metalness: 1 } }, { index: 2, props: { roughness: 0.1 } } ];

		} );
		const app = stateApp();
		app.scene.leg.material[ 0 ].name = 'Iron';
		app.scene.lamp.name = 'Sconce';

		const result = await applySceneState( app, state );

		expect( result.skipped ).toEqual( [
			{ section: 'materials', reason: 'no such material', index: 1, name: 'Steel' },
			{ section: 'moved', reason: 'no such object', name: 'Lamp' },
		] );
		expect( app.setMaterialProperty.mock.calls ).toEqual( [[ 2, 'roughness', 0.1 ]] );
		expect( app.updateMeshTransforms ).not.toHaveBeenCalled();

	} );

	it( 'adds the appended models back by URL, and says which it could not', async () => {

		const state = saved( ( app ) => app.scene.root.add(
			Object.assign( new Group(), { userData: { __rayzeeSceneObject: true, __rayzeeName: 'Vase', __rayzeeSourceUrl: 'vase.glb', __rayzeeCacheKey: 'v1' } } ),
			Object.assign( new Group(), { userData: { __rayzeeSceneObject: true, __rayzeeName: 'Mug' } } ),
			Object.assign( new Group(), { userData: { __rayzeeSceneObject: true, __rayzeeName: 'Bowl', __rayzeeSourceUrl: 'bowl.glb' } } ),
		) );
		const app = stateApp();
		app.addModel = vi.fn( async ( url ) => {

			if ( url === 'bowl.glb' ) throw new Error( '404' );

		} );

		const { skipped } = await applySceneState( app, state );

		expect( app.addModel.mock.calls ).toEqual( [[ 'vase.glb', { name: 'Vase', cacheKey: 'v1' } ], [ 'bowl.glb', { name: 'Bowl', cacheKey: undefined } ]] );
		expect( skipped ).toEqual( [
			{ section: 'appended', reason: 'added from memory, not a file', name: 'Mug' },
			{ section: 'appended', reason: '404', name: 'Bowl' },
		] );

	} );

	it( 'draws an added cloud or smoke again, with its inputs and where it stood; a volume read from a file is skipped', async () => {

		const added = ( volume, name ) => Object.assign( new Group().add( volume ), { userData: { __rayzeeSceneObject: true, __rayzeeName: name } } );
		const state = saved( ( app ) => {

			const cloud = new Volume( VolumeGrid.procedural( 'cloud', { resolution: 12, seed: 7 } ), { density: 3, color: 0xffeedd, anisotropy: 0.5 } );
			cloud.name = 'Cloud';
			cloud.position.set( 1, 4, - 2 );
			cloud.rotation.set( 0.25, 0, 0 );
			cloud.scale.setScalar( 2.5 );
			cloud.visible = false;
			// Edited after it was added: the density, the colour, the group moved.
			cloud.density = 9;
			cloud.color.setRGB( 0.2, 0.4, 0.6 );
			const group = added( cloud, 'Cloud' );
			group.position.set( 0, 1, 0 );
			const read = new Volume( new VolumeGrid( { width: 2, height: 2, depth: 2, data: new Float32Array( 8 ).fill( 1 ) } ) );
			app.scene.root.add( group, added( read, 'Explosion' ) );

		} );
		const app = stateApp();
		app.addModelFromObject3D = vi.fn( async () => 'id' );

		const { skipped } = await applySceneState( app, state );

		expect( skipped ).toEqual( [ { section: 'appended', reason: 'added from memory, not a file', name: 'Explosion' } ] );
		expect( app.addModelFromObject3D ).toHaveBeenCalledOnce();
		const [ group, options ] = app.addModelFromObject3D.mock.calls[ 0 ];
		expect( options ).toEqual( { name: 'Cloud' } );
		const [ volume ] = group.children;
		const drawn = VolumeGrid.procedural( 'cloud', { resolution: 12, seed: 7 } );
		expect( volume.isVolume ).toBe( true );
		expect( volume.grid.recipe ).toEqual( { v: 1, kind: 'cloud', resolution: 12, seed: 7 } );
		expect( Array.from( volume.grid.data ) ).toEqual( Array.from( drawn.data ) );
		expect( [ volume.name, volume.density, volume.anisotropy, ...volume.color.toArray() ] ).toEqual( [ 'Cloud', 9, 0.5, 0.2, 0.4, 0.6 ] );
		expect( volume.position.toArray() ).toEqual( [ 1, 4, - 2 ] );
		expect( volume.rotation.x ).toBeCloseTo( 0.25, 12 );
		expect( volume.scale.toArray() ).toEqual( [ 2.5, 2.5, 2.5 ] );
		expect( volume.visible ).toBe( false );
		expect( group.position.toArray() ).toEqual( [ 0, 1, 0 ] );

	} );

	it( 'skips a cloud it cannot draw again, and restores the rest; keeps a cloud hidden from its group', async () => {

		const state = saved( ( app ) => {

			for ( const [ name, seed ] of [[ 'Big', 1 ], [ 'Next', 2 ], [ 'Odd', 4 ], [ 'Hidden', 3 ]] ) {

				const group = Object.assign( new Group().add( new Volume( VolumeGrid.procedural( 'smoke', { resolution: 8, seed } ) ) ), { userData: { __rayzeeSceneObject: true, __rayzeeName: name } } );
				group.visible = name !== 'Hidden';
				app.scene.root.add( group );

			}

		} );
		state.appended[ 0 ].volume.recipe.resolution = 800; // a shared file asking for 1.9 GB
		state.appended[ 1 ].volume.recipe.v = 99; // drawn by a later build's noise
		state.appended[ 2 ].volume.recipe.resolution = 1.5; // hand-edited
		const app = stateApp();
		app.addModelFromObject3D = vi.fn( async () => 'id' );

		const { skipped } = await applySceneState( app, state );

		expect( skipped ).toEqual( [
			{ section: 'appended', reason: 'a smoke of resolution 800: past the 134217728 voxels the session\'s volumes may draw', name: 'Big' },
			{ section: 'appended', reason: 'a smoke drawn by recipe version 99, not 1', name: 'Next' },
			{ section: 'appended', reason: 'a smoke of resolution 1.5, seed 4', name: 'Odd' },
		] );
		const [ group ] = app.addModelFromObject3D.mock.calls[ 0 ];
		expect( group.visible ).toBe( false );
		expect( group.children[ 0 ].visible ).toBe( true );
		// The sections after it still apply.
		expect( app.settings.restore ).toHaveBeenCalled();
		expect( app.reset ).toHaveBeenCalledOnce();

		// A failed add is skipped the same way.
		const failing = stateApp();
		failing.addModelFromObject3D = vi.fn( async () => {

			throw new Error( 'another load is already in progress' );

		} );
		expect( ( await applySceneState( failing, state ) ).skipped.at( - 1 ) ).toEqual( { section: 'appended', reason: 'another load is already in progress', name: 'Hidden' } );

	} );

	it( 'draws any recipe VolumeGrid.procedural draws, up to the voxels the volume atlas holds in all', async () => {

		const state = saved( ( app ) => {

			for ( const name of [ 'A', 'B', 'C', 'D' ] ) app.scene.root.add( Object.assign( new Group().add( new Volume( VolumeGrid.procedural( 'cloud', { resolution: 4, seed: 1 } ) ) ), { userData: { __rayzeeSceneObject: true, __rayzeeName: name } } ) );

		} );
		// 384² × 288 = 42.5M voxels each: three fit in 2²⁷, a fourth does not. A null seed draws as VolumeGrid.procedural does.
		for ( const entry of state.appended ) entry.volume.recipe.resolution = 384;
		state.appended[ 0 ].volume.recipe.seed = null;
		const app = stateApp();
		app.addModelFromObject3D = vi.fn( async () => 'id' );
		const draw = vi.spyOn( VolumeGrid, 'procedural' ).mockImplementation( ( kind, { resolution, seed } ) => Object.assign( new VolumeGrid( { width: 1, height: 1, depth: 1, data: new Float32Array( 1 ) } ), { recipe: { v: 1, kind, resolution, seed } } ) );
		try {

			const { skipped } = await applySceneState( app, state );
			expect( draw.mock.calls.map( ( [ , options ] ) => options ) ).toEqual( [ { resolution: 384, seed: null }, { resolution: 384, seed: 1 }, { resolution: 384, seed: 1 } ] );
			expect( skipped ).toEqual( [ { section: 'appended', reason: 'a cloud of resolution 384: past the 134217728 voxels the session\'s volumes may draw', name: 'D' } ] );

		} finally {

			draw.mockRestore();

		}

	} );

	it( 'keeps what was hidden or moved after an added object it could not put back', async () => {

		const state = saved( ( app ) => {

			const cloud = Object.assign( new Group().add( new Volume( VolumeGrid.procedural( 'cloud', { resolution: 4, seed: 1 } ) ) ), { userData: { __rayzeeSceneObject: true, __rayzeeName: 'Cloud' } } );
			const vase = Object.assign( new Group(), { name: 'Vase', userData: { __rayzeeSceneObject: true, __rayzeeName: 'Vase', __rayzeeSourceUrl: 'vase.glb' } } );
			vase.add( Object.assign( new Group(), { name: 'Lid' } ) );
			// One more after it, which will not come back either: only those before an object move it up.
			const lamp = Object.assign( new Group(), { name: 'Lamp', userData: { __rayzeeSceneObject: true, __rayzeeName: 'Lamp', __rayzeeSourceUrl: 'lamp.glb' } } );
			app.scene.root.add( cloud, vase, lamp );
			vase.children[ 0 ].visible = false;
			vase.position.set( 3, 0, 0 );
			app.transformManager.movedObjects = [ vase ];

		} );
		state.appended[ 0 ].volume.recipe.v = 99;
		const app = stateApp();
		const vase = Object.assign( new Group(), { name: 'Vase' } );
		vase.add( Object.assign( new Group(), { name: 'Lid' } ) );
		app.addModel = vi.fn( async ( url ) => {

			if ( url === 'lamp.glb' ) throw new Error( 'gone' );
			app.scene.root.add( vase );

		} );

		const { skipped } = await applySceneState( app, state );

		expect( skipped.map( s => s.name ) ).toEqual( [ 'Cloud', 'Lamp' ] );
		expect( vase.children[ 0 ].visible ).toBe( false );
		expect( vase.visible ).toBe( true );
		expect( vase.position.toArray() ).toEqual( [ 3, 0, 0 ] );

	} );

	it( 'names the settings and model cameras it could not restore', async () => {

		const app = stateApp();
		app.settings.restore = () => [ 'retired' ];
		app.cameraManager.restore = () => ( { mismatched: [ 'Cam.001' ] } );

		const { skipped } = await applySceneState( app, saved() );
		expect( skipped ).toEqual( [
			{ section: 'settings', reason: 'not settings in this engine', keys: [ 'retired' ] },
			{ section: 'cameras', reason: 'model cameras changed', names: [ 'Cam.001' ] },
		] );

	} );

	it( 'gives restored lights their gobo and IES profile once those are loaded', async () => {

		const app = stateApp();
		const light = { uuid: 'L1', userData: { gobo: { name: 'window', scale: 2 }, ies: { name: 'cone', intensity: 3 } } };
		const plain = { uuid: 'L2', userData: {} };
		app.lightManager.restore = () => [ plain, light ];
		app.goboManager = { entries: [ {} ], setLightGobo: vi.fn() };
		app.iesManager = { entries: [], setSpotLightProfile: vi.fn() };

		await applySceneState( app, saved() );
		expect( app.goboManager.setLightGobo ).toHaveBeenCalledOnce();
		expect( app.goboManager.setLightGobo ).toHaveBeenCalledWith( 'L1', 'window', { name: 'window', scale: 2 } );
		expect( app.iesManager.setSpotLightProfile ).not.toHaveBeenCalled();

		app.iesManager.entries = [ {} ];
		await applySceneState( app, saved() );
		expect( app.iesManager.setSpotLightProfile ).toHaveBeenCalledWith( 'L1', 'cone', 3, { applyAutoCone: false } );

	} );

	describe( 'the environment', () => {

		const withSky = ( hdri ) => ( { ...saved(), environment: { hdri } } );

		it( 'reloads a URL sky that differs, and restores the rest of its state', async () => {

			const app = stateApp();
			await applySceneState( app, withSky( 'https://x.test/dusk.hdr' ) );
			expect( app.loadEnvironment ).toHaveBeenCalledWith( 'https://x.test/dusk.hdr' );
			expect( app.environmentManager.restore ).toHaveBeenCalledWith( { hdri: 'https://x.test/dusk.hdr' } );

			const same = stateApp();
			await applySceneState( same, withSky( 'https://x.test/studio.hdr' ) );
			expect( same.loadEnvironment ).not.toHaveBeenCalled();

		} );

		it( 'asks the host for a local sky: a file, a URL, or nothing', async () => {

			const file = { name: 'dusk.hdr' };
			const app = stateApp();
			const resolve = vi.fn( async () => file );
			await applySceneState( app, withSky( 'dusk.hdr' ), { resolve } );
			expect( resolve ).toHaveBeenCalledWith( { kind: 'environment', source: 'dusk.hdr' } );
			expect( app.loadFile ).toHaveBeenCalledWith( file );

			await applySceneState( app, withSky( 'dusk.hdr' ), { resolve: async () => 'blob:sky' } );
			expect( app.loadEnvironment ).toHaveBeenCalledWith( 'blob:sky' );

			const { skipped } = await applySceneState( app, withSky( 'dusk.hdr' ) );
			expect( skipped ).toEqual( [ { section: 'environment', reason: 'source unavailable', source: 'dusk.hdr' } ] );

		} );

		it( 'skips a sky that fails to load, and still restores the environment state', async () => {

			const app = stateApp();
			app.loadEnvironment = async () => {

				throw new Error( 'bad header' );

			};

			const { skipped } = await applySceneState( app, withSky( 'https://x.test/dusk.hdr' ) );
			expect( skipped ).toEqual( [ { section: 'environment', reason: 'bad header', source: 'https://x.test/dusk.hdr' } ] );
			expect( app.environmentManager.restore ).toHaveBeenCalledOnce();

		} );

	} );

	describe( 'the colour pipeline', () => {

		class ColorPipeline {

			static builtins = [ { name: 'studio-config' } ];

			static async listBuiltinConfigs() {

				return ColorPipeline.builtins;

			}

			constructor( status = {} ) {

				this._status = status;
				this.workingSpaceAdopted = !! status.workingSpaceAdopted;
				this.workingSpace = status.workingSpace;
				this.setContext = vi.fn();
				this.setView = vi.fn();
				this.setActiveView = vi.fn();
				this.setWorkingSpace = vi.fn();

			}

			status() {

				return this._status;

			}

		}

		const withColor = ( color ) => ( { ...saved(), color } );
		const view = { display: 'sRGB', view: 'AgX', look: null };

		it( 'leaves a pipeline already as saved alone', async () => {

			const app = stateApp();
			app.color = new ColorPipeline( { config: { id: 'studio-config' }, activeView: { ...view } } );
			await applySceneState( app, withColor( { config: { id: 'studio-config' }, view } ) );
			expect( app.color.setView ).not.toHaveBeenCalled();
			expect( app.loadColorConfig ).not.toHaveBeenCalled();

		} );

		it( 'loads a built-in config the host did not, then the view, context and working space', async () => {

			const app = stateApp();
			app.color = new ColorPipeline();
			const resolve = vi.fn( async () => false );

			const { skipped } = await applySceneState( app, withColor( { config: { id: 'studio-config' }, view, context: { SHOT: '1' }, workingSpace: 'ACEScg' } ), { resolve } );

			expect( skipped ).toEqual( [] );
			expect( resolve ).toHaveBeenCalledWith( { kind: 'colorConfig', config: { id: 'studio-config' } } );
			expect( app.loadColorConfig ).toHaveBeenCalledWith( { builtin: 'studio-config', registerViews: false } );
			expect( app.color.setContext ).toHaveBeenCalledWith( { SHOT: '1' } );
			expect( app.color.setView ).toHaveBeenCalledWith( view );
			expect( app.color.setWorkingSpace ).toHaveBeenCalledWith( 'ACEScg' );
			expect( app.applyColorWorkingSpace ).toHaveBeenCalledOnce();

		} );

		it( 'puts back the saved working space where this scene had adopted another, the view already the same', async () => {

			const app = stateApp();
			app.color = new ColorPipeline( { config: { id: 'studio-config' }, activeView: { ...view }, workingSpaceAdopted: true, workingSpace: 'ACEScg' } );
			await applySceneState( app, withColor( { config: { id: 'studio-config' }, view, workingSpace: null } ) );
			expect( app.color.setWorkingSpace ).toHaveBeenCalledWith( null );
			expect( app.applyColorWorkingSpace ).toHaveBeenCalledOnce();

		} );

		it( 'leaves the pipeline alone for a state saved with none, and settles on a transform alone', async () => {

			const app = stateApp();
			app.color = new ColorPipeline( { activeTransform: { id: 'filmic' } } );
			await applySceneState( app, withColor( null ) );
			await applySceneState( app, withColor( { config: null, view: null, transform: 'filmic' } ) );
			expect( app.color.setActiveView ).not.toHaveBeenCalled();
			await applySceneState( app, withColor( { config: null, view: null, transform: 'agx' } ) );
			expect( app.color.setActiveView ).toHaveBeenCalledWith( 'agx' );

		} );

		it( 'changes only the view where the config loaded is the saved one', async () => {

			const app = stateApp();
			app.color = new ColorPipeline( { config: { id: 'studio-config' }, activeView: { display: 'sRGB', view: 'Filmic', look: null } } );
			await applySceneState( app, withColor( { config: { id: 'studio-config' }, view } ) );
			expect( app.color.setView ).toHaveBeenCalledWith( view );
			expect( app.unloadColorConfig ).not.toHaveBeenCalled();
			expect( app.loadColorConfig ).not.toHaveBeenCalled();

		} );

		it( 'takes a config the host loaded itself', async () => {

			const app = stateApp();
			app.color = new ColorPipeline();
			await applySceneState( app, withColor( { config: { id: 'ocio://custom' }, transform: 'filmic' } ), { resolve: async () => true } );
			expect( app.loadColorConfig ).not.toHaveBeenCalled();
			expect( app.color.setActiveView ).toHaveBeenCalledWith( 'filmic' );

		} );

		it( 'skips a config nobody can load', async () => {

			const app = stateApp();
			app.color = new ColorPipeline();
			const { skipped } = await applySceneState( app, withColor( { config: { id: 'lost-config' }, view } ) );
			expect( skipped ).toEqual( [ { section: 'color', reason: 'config unavailable', config: 'lost-config' } ] );
			expect( app.color.setView ).not.toHaveBeenCalled();

		} );

		it( 'unloads a config a session saved without, and records a step that fails', async () => {

			const app = stateApp();
			app.color = new ColorPipeline( { config: { id: 'studio-config' }, workingSpaceAdopted: true, workingSpace: 'ACEScg' } );
			await applySceneState( app, withColor( { config: null, view: null } ) );
			expect( app.unloadColorConfig ).toHaveBeenCalledOnce();
			expect( app.color.setWorkingSpace ).toHaveBeenCalledWith( undefined );

			app.unloadColorConfig = async () => {

				throw new Error( 'runtime gone' );

			};

			const { skipped } = await applySceneState( app, withColor( { config: null, view: null } ) );
			expect( skipped ).toEqual( [ { section: 'color', reason: 'runtime gone', config: null } ] );

		} );

	} );

} );

describe( 'studios', () => {

	// A scene as a studio sees it: real settings and lights, its models in `bounds`, a stand-in for the rest.
	function studioApp( settings = {}, bounds = new Box3( new Vector3( - 1, - 1, - 1 ), new Vector3( 1, 1, 1 ) ) ) {

		const app = stateApp();
		app.settings = new RenderSettings( ENGINE_DEFAULTS );
		app.settings.setMany( settings );
		app.lightManager = lightManager();
		app.getModelBounds = () => bounds.clone();
		return app;

	}

	const userLights = ( app ) => app.lightManager.scene.getObjectsByProperty( 'isLight', true ).filter( ( l ) => l.userData.__rayzeeUserLight );

	it( 'carries the look settings at their values, the environment, the colour and the added lights, not the scene\'s own', () => {

		const app = studioApp( { exposure: 1.5, focusDistance: 7, fogDensity: 0.2, maxBounces: 9, cameraProjection: 'orthographic', enableDOF: true } );
		app.lightManager.addLight( 'RectAreaLight' );
		const model = new Scene().add( Object.assign( new PointLight(), { name: 'lamp' } ) );
		app.lightManager.transferSceneLights( model, { keepUserLights: true } );
		const studio = json( captureStudio( app ) );

		expect( studio ).toMatchObject( { format: STUDIO_FORMAT, v: 1, environment: { hdri: 'https://x.test/studio.hdr' }, frame: { center: [ 0, 0, 0 ], size: 2 * Math.sqrt( 3 ) } } );
		expect( studio.settings.exposure ).toBe( 1.5 );
		// A look setting never touched travels at its value too: the look is the studio's whole.
		expect( studio.settings.saturation ).toBe( ENGINE_DEFAULTS.saturation );
		expect( Object.keys( studio.settings ).sort() ).toEqual( [ ...STUDIO_SETTINGS ].sort() );
		// The camera's, the scene's sizes and seeds, quality and sampling, the device's and debug ones stay behind.
		for ( const key of [ 'focusDistance', 'fogDensity', 'maxBounces', 'maxSamples', 'cameraProjection', 'panoramaLonRange', 'enableDOF',
			'dofMode', 'aperture', 'groundProjectionLevel', 'groundProjectionRadius', 'enableEmissiveTriangleSampling', 'maxTextureSize',
			'convergenceOverlay', 'visMode', 'unitsPerMetre', 'sampleClamp', 'integrator' ] ) expect( studio.settings, key ).not.toHaveProperty( key );
		expect( studio.lights.map( r => r.type ) ).toEqual( [ 'RectAreaLight' ] );

	} );

	it( 'names only settings this engine has', () => {

		for ( const key of STUDIO_SETTINGS ) expect( ENGINE_DEFAULTS, key ).toHaveProperty( key );

	} );

	it( 'lands on another model: its look and sky replaced, its own lights, camera and scene-unit settings kept', async () => {

		const from = studioApp( { exposure: 2, saturation: 1.3 } );
		from.lightManager.addLight( 'SpotLight' );
		const studio = json( captureStudio( from ) );
		// A file edited by hand: a setting the studio does not carry is still not its to set.
		Object.assign( studio.settings, { focusDistance: 99, cameraProjection: 'orthographic', maxBounces: 30 } );

		const to = studioApp( { exposure: - 1, focusDistance: 3, fogDensity: 0.5 } );
		to.lightManager.transferSceneLights( new Scene().add( Object.assign( new PointLight(), { name: 'its own' } ) ) );
		to.lightManager.addLight( 'DirectionalLight' );
		const { skipped } = await applyStudio( to, studio );

		expect( skipped ).toEqual( [] );
		expect( to.settings.get( 'exposure' ) ).toBe( 2 );
		expect( to.settings.get( 'saturation' ) ).toBe( 1.3 );
		expect( to.settings.get( 'focusDistance' ) ).toBe( 3 );
		expect( to.settings.get( 'fogDensity' ) ).toBe( 0.5 );
		expect( to.settings.get( 'cameraProjection' ) ).toBe( ENGINE_DEFAULTS.cameraProjection );
		expect( to.settings.get( 'maxBounces' ) ).toBe( ENGINE_DEFAULTS.maxBounces );
		expect( to.environmentManager.restore ).toHaveBeenCalledWith( { hdri: 'https://x.test/studio.hdr' } );
		expect( to.lightManager.getLights().map( l => l.name ).sort() ).toEqual( [ studio.lights[ 0 ].name, 'its own' ].sort() );

	} );

	it( 'places its lights round the models as they were round the studio\'s, as bright on them', async () => {

		const from = studioApp();
		const lights = from.lightManager;
		const add = ( type, props ) => {

			const light = from.lightManager.scene.getObjectByProperty( 'uuid', lights.addLight( type ).uuid );
			Object.assign( light, props );
			return light;

		};

		add( 'PointLight', { intensity: 10, decay: 2, distance: 3 } ).position.set( 1, 0, 0 );
		add( 'SpotLight', { intensity: 5, decay: 1 } ).target.position.set( 0, - 1, 0 );
		add( 'RectAreaLight', { intensity: 8, width: 1, height: 0.5 } ).position.set( 0, 1, 0 );
		const raw = add( 'RectAreaLight', { intensity: 8 } );
		raw.userData.normalize = false;
		add( 'DirectionalLight', { intensity: 3 } );
		const studio = json( captureStudio( from ) );

		// Twice the size, moved 10 along x.
		const to = studioApp( {}, new Box3( new Vector3( 8, - 2, - 2 ), new Vector3( 12, 2, 2 ) ) );
		await applyStudio( to, studio );
		const [ point, spot, rect, rectRaw, sun ] = userLights( to );

		expect( point.position.toArray() ).toEqual( [ 12, 0, 0 ] );
		expect( point.intensity ).toBeCloseTo( 40, 9 );
		expect( point.distance ).toBeCloseTo( 6, 9 );
		expect( spot.intensity ).toBeCloseTo( 10, 9 );
		expect( spot.target.position.toArray() ).toEqual( [ 10, - 2, 0 ] );
		expect( [ rect.width, rect.height, rect.intensity ] ).toEqual( [ 2, 1, 32 ] );
		expect( rect.position.toArray() ).toEqual( [ 10, 2, 0 ] );
		expect( rectRaw.intensity ).toBe( 8 );
		expect( sun.intensity ).toBe( 3 );

		// The same frame: every record as saved, bit for bit.
		const same = studioApp();
		await applyStudio( same, studio );
		expect( json( same.lightManager.serialize( { added: true } ) ).map( ( r ) => ( { ...r, name: 0 } ) ) ).toEqual( studio.lights.map( ( r ) => ( { ...r, name: 0 } ) ) );

	} );

	it( 'fits a light\'s radius and keeps a no-falloff light\'s strength; places nothing where either frame is unknown', async () => {

		const from = studioApp();
		const bulb = from.lightManager.scene.getObjectByProperty( 'uuid', from.lightManager.addLight( 'PointLight' ).uuid );
		Object.assign( bulb, { decay: 0, intensity: 7 } );
		bulb.userData.radius = 0.5;
		bulb.position.set( 1, 0, 0 );
		const studio = json( captureStudio( from ) );

		const to = studioApp( {}, new Box3( new Vector3( - 2, - 2, - 2 ), new Vector3( 2, 2, 2 ) ) );
		await applyStudio( to, studio );
		const [ fitted ] = userLights( to );
		expect( fitted.position.toArray() ).toEqual( [ 2, 0, 0 ] );
		expect( fitted.userData.radius ).toBe( 1 );
		expect( fitted.intensity ).toBe( 7 );

		// A file from before frames, a model of no size, or none: the lights stay where they were.
		const old = { ...studio, frame: undefined };
		await applyStudio( to, old );
		expect( userLights( to )[ 0 ].position.toArray() ).toEqual( [ 1, 0, 0 ] );
		const point = studioApp( {}, new Box3( new Vector3( 3, 3, 3 ), new Vector3( 3, 3, 3 ) ) );
		expect( captureStudio( point ).frame ).toBeNull();
		await applyStudio( point, studio );
		expect( userLights( point )[ 0 ].position.toArray() ).toEqual( [ 1, 0, 0 ] );

	} );

	it( 'puts a rig back exactly round the frame it was made in, off the origin too', async () => {

		const bounds = new Box3( new Vector3( - 1, - 1.6216389961408686, - 1 ), new Vector3( 1, 0.3783610038591314, 1 ) );
		const from = studioApp( {}, bounds );
		from.lightManager.scene.getObjectByProperty( 'uuid', from.lightManager.addLight( 'PointLight' ).uuid ).position.set( 3.876, 2.608, 2.584 );
		const studio = json( captureStudio( from ) );
		const same = studioApp( {}, bounds );
		await applyStudio( same, studio );
		expect( userLights( same )[ 0 ].position.toArray() ).toEqual( [ 3.876, 2.608, 2.584 ] );

	} );

	it( 'gives a studio\'s lights their gobo once the gobos are loaded', async () => {

		const from = studioApp();
		const spot = from.lightManager.scene.getObjectByProperty( 'uuid', from.lightManager.addLight( 'SpotLight' ).uuid );
		spot.userData.gobo = { name: 'window', index: 1, intensity: 1, inverted: false, scale: 2 };
		const studio = json( captureStudio( from ) );
		const to = studioApp();
		to.goboManager = { entries: [ {} ], setLightGobo: vi.fn() };
		await applyStudio( to, studio );
		expect( to.goboManager.setLightGobo ).toHaveBeenCalledWith( userLights( to )[ 0 ].uuid, 'window', spot.userData.gobo );

	} );

	it( 'keeps the scene\'s lights when a record is broken, and reports types it does not know', async () => {

		const app = studioApp();
		app.lightManager.addLight( 'PointLight' );
		const before = userLights( app ).map( ( l ) => l.uuid );
		const good = json( app.lightManager.serialize( { added: true } ) )[ 0 ];

		expect( () => app.lightManager.replaceUserLights( [ good, { ...good, color: null } ] ) ).toThrow();
		expect( userLights( app ).map( ( l ) => l.uuid ) ).toEqual( before );
		expect( app.lightManager.scene.getObjectsByProperty( 'isLight', true ) ).toHaveLength( 1 );

		const studio = json( captureStudio( app ) );
		studio.lights.push( { ...good, type: 'HemisphereGlow' } );
		const { skipped } = await applyStudio( app, studio );
		expect( skipped ).toEqual( [ { section: 'lights', reason: 'light types this engine does not know', types: [ 'HemisphereGlow' ] } ] );
		expect( userLights( app ) ).toHaveLength( 1 );

	} );

	it( 'takes a sky whole or not at all: an image it cannot reach leaves this scene\'s, a sky showing none needs none', async () => {

		const studio = json( captureStudio( studioApp() ) );
		const resolve = vi.fn( async () => null );

		// A physical sky, the sharer's last image a file on their computer: the sky comes, the image is not asked for.
		const sky = studioApp();
		const procedural = { ...studio, environment: { mode: 'procedural', hdri: 'local:sunset.hdr', skyTurbidity: 4 } };
		expect( ( await applyStudio( sky, procedural, { resolve } ) ).skipped ).toEqual( [] );
		expect( resolve ).not.toHaveBeenCalled();
		expect( sky.environmentManager.restore ).toHaveBeenCalledWith( procedural.environment );

		// That image shown: nothing of the sky changes, and it says why.
		const shown = studioApp();
		const local = { ...studio, environment: { mode: 'hdri', hdri: 'local:sunset.hdr' } };
		expect( ( await applyStudio( shown, local, { resolve } ) ).skipped ).toEqual( [ { section: 'environment', reason: 'source unavailable', source: 'local:sunset.hdr' } ] );
		expect( shown.environmentManager.restore ).not.toHaveBeenCalled();

		// An image on the web loads, and the rest follows.
		const web = studioApp();
		const linked = { ...studio, environment: { mode: 'hdri', hdri: 'https://x.test/dusk.hdr' } };
		expect( ( await applyStudio( web, linked ) ).skipped ).toEqual( [] );
		expect( web.loadEnvironment ).toHaveBeenCalledWith( 'https://x.test/dusk.hdr' );
		expect( web.environmentManager.restore ).toHaveBeenCalledWith( linked.environment );

	} );

	it( 'refuses what is not a studio, a saved scene state included, and says when a newer Rayzee saved it', async () => {

		const app = studioApp();
		await expect( applyStudio( app, json( captureSceneState( app ) ) ) ).rejects.toThrow( /not a Rayzee studio/ );
		await expect( applyStudio( app, { format: STUDIO_FORMAT, v: 0 } ) ).rejects.toThrow( /not a Rayzee studio of version 1/ );
		await expect( applyStudio( app, { format: STUDIO_FORMAT, v: 2 } ) ).rejects.toThrow( /newer Rayzee/ );

	} );

} );
