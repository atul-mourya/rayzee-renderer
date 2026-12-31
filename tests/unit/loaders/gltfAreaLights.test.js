import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Euler, PerspectiveCamera, Quaternion, Scene, Vector3 } from 'three';
import { AREA_LIGHTS_EXTENSION, LUMENS_PER_WATT } from '@/core/loaders/GLTFAreaLights.js';
import { AssetLoader } from '@/core/loaders/AssetLoader.js';
import { ENGINE_DEFAULTS } from '@/core/EngineDefaults.js';
import { IssueLog } from '@/core/EngineIssues.js';
import { LightSerializer } from '@/core/lights/LightSerializer.js';

const stubControls = () => ( { target: new Vector3(), maxDistance: 0, saveState() {}, update() {} } );

async function load( definition, node = {}, punctual = null, { mesh = false, strict = false, tweak = () => {} } = {} ) {

	const json = {
		asset: { version: '2.0' },
		extensionsUsed: [ AREA_LIGHTS_EXTENSION ],
		extensions: { [ AREA_LIGHTS_EXTENSION ]: { lights: [ definition ] } },
		nodes: [ { name: 'panel', ...node, extensions: { [ AREA_LIGHTS_EXTENSION ]: { light: 0 } } } ],
		scenes: [ { nodes: [ 0 ] } ],
		scene: 0,
	};
	if ( punctual ) {

		json.extensionsUsed.push( 'KHR_lights_punctual' );
		json.extensions.KHR_lights_punctual = { lights: [ punctual ] };
		json.nodes.push( { name: 'bulb', extensions: { KHR_lights_punctual: { light: 0 } } } );
		json.scenes[ 0 ].nodes.push( 1 );

	}

	if ( mesh ) {

		const uri = `data:application/octet-stream;base64,${Buffer.from( new Float32Array( [ 0, 0, 0, 1, 0, 0, 0, 1, 0 ] ).buffer ).toString( 'base64' )}`;
		Object.assign( json, {
			buffers: [ { byteLength: 36, uri } ],
			bufferViews: [ { buffer: 0, byteLength: 36 } ],
			accessors: [ { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [ 0, 0, 0 ], max: [ 1, 1, 0 ] } ],
			meshes: [ { primitives: [ { attributes: { POSITION: 0 } } ] } ],
		} );
		json.nodes[ 0 ].mesh = 0;

	}

	tweak( json );
	const issues = new IssueLog( { strict } );
	const assets = new AssetLoader( new Scene(), new PerspectiveCamera(), stubControls(), { issues, areaLightIntensityScale: () => ENGINE_DEFAULTS.areaLightIntensityScale } );
	const { scene } = await ( await assets.createGLTFLoader() ).parseAsync( JSON.stringify( json ), '' );
	assets.processModelObjects( scene );
	const lights = scene.getObjectsByProperty( 'isRectAreaLight', true );
	return { scene, lights, light: lights[ 0 ], bulb: scene.getObjectByProperty( 'isPointLight', true ), issues: issues.list };

}

// `power`: the watts it gives, as areaLightRadiance (LightsSampling.js) makes them.
const serialized = ( light ) => {

	const serializer = new LightSerializer();
	serializer.addRectAreaLight( light );
	const [ , , , ux, uy, uz, vx, vy, vz, r, g, b, intensity, normalize, spread, shape ] = serializer.areaLightCache[ 0 ].data;
	const width = 2 * Math.hypot( ux, uy, uz ), height = 2 * Math.hypot( vx, vy, vz );
	const area = width * height * ( shape ? Math.PI / 4 : 1 );
	return { width, height, color: [ r, g, b ], power: normalize ? intensity : intensity * area, spread, shape };

};

const facing = ( light ) => {

	const serializer = new LightSerializer();
	serializer.addRectAreaLight( light );
	const [ , , , ux, uy, uz, vx, vy, vz ] = serializer.areaLightCache[ 0 ].data;
	return new Vector3( ux, uy, uz ).cross( new Vector3( vx, vy, vz ) ).normalize().toArray();

};

describe( 'EXT_lights_area', () => {

	// three's FileLoader makes one per streamed chunk; Node has none (nodePlatform() defines it for hosts).
	beforeAll( () => typeof ProgressEvent === 'undefined' && vi.stubGlobal( 'ProgressEvent', class extends Event {} ) );
	afterAll( () => vi.unstubAllGlobals() );

	it( 'gives a rect light the lumens its nits and size make, as watts, whatever areaLightIntensityScale is', async () => {

		const { light } = await load( { type: 'rect', intensity: 1000, size: 0.5, rect: { aspect: 2 } } );
		const { width, height, power } = serialized( light );
		expect( [ width, height ] ).toEqual( [ expect.closeTo( 1, 6 ), expect.closeTo( 0.5, 6 ) ] );
		expect( power * LUMENS_PER_WATT ).toBeCloseTo( 1000 * Math.PI * 0.5, 6 );

	} );

	it( 'takes its size from the node\'s scale', async () => {

		const { light } = await load( { type: 'rect', intensity: 1000, size: 70 }, { scale: [ 0.01, 0.01, 0.01 ] } );
		const { width, power } = serialized( light );
		expect( width ).toBeCloseTo( 0.7, 6 );
		expect( power * LUMENS_PER_WATT ).toBeCloseTo( 1000 * Math.PI * 0.49, 5 );

	} );

	it( 'grows evenly by the largest component of an uneven or mirrored scale', async () => {

		for ( const scale of [[ 2, 1, 1 ], [ 1, 1, 2 ], [ - 2, 1, 1 ]] ) {

			const { light } = await load( { type: 'rect', intensity: 1000, size: 1, rect: { aspect: 1.5 } }, { scale } );
			const { width, height, power } = serialized( light );
			expect( [ width, height ] ).toEqual( [ expect.closeTo( 3, 6 ), expect.closeTo( 2, 6 ) ] );
			expect( power * LUMENS_PER_WATT ).toBeCloseTo( 1000 * Math.PI * 6, 5 );

		}

	} );

	it( 'reads a disk by its diameter', async () => {

		const { light } = await load( { type: 'disk', intensity: 1000, size: 0.6 } );
		const { width, power, shape } = serialized( light );
		expect( width ).toBeCloseTo( 0.6, 6 );
		expect( shape ).toBe( 1 );
		expect( power * LUMENS_PER_WATT ).toBeCloseTo( 1000 * Math.PI * Math.PI * 0.09, 6 );

	} );

	it( 'gives a point and an area light of the same lumens the same power', async () => {

		const lumens = 3000;
		const { light, bulb } = await load( { type: 'rect', intensity: lumens / Math.PI, size: 1 }, {}, { type: 'point', intensity: lumens / ( 4 * Math.PI ) } );
		expect( serialized( light ).power ).toBeCloseTo( bulb.intensity, 6 );

	} );

	it( 'takes the draft\'s defaults, and spread and shape from the node\'s extras', async () => {

		const plain = serialized( ( await load( {} ) ).light );
		expect( plain ).toMatchObject( { shape: 0, color: [ 1, 1, 1 ] } );
		expect( plain.power * LUMENS_PER_WATT ).toBeCloseTo( 1000 * Math.PI, 6 );

		const { light } = await load( { size: 1 }, { extras: { spread: 1, shape: 'ellipse', light: { power: 5 } } } );
		expect( serialized( light ) ).toMatchObject( { spread: 1, shape: 1 } );
		expect( serialized( light ).power ).toBeCloseTo( plain.power * Math.PI / 4, 6 );
		expect( light.userData.light ).toEqual( { power: 5 } );

	} );

	it( 'keeps spread and shape when the node holds a mesh too, and reads them from the light', async () => {

		const beside = await load( {}, { extras: { spread: 1, shape: 'ellipse' } }, null, { mesh: true } );
		expect( beside.light.parent.children ).toHaveLength( 2 );
		expect( serialized( beside.light ) ).toMatchObject( { spread: 1, shape: 1 } );

		const { light } = await load( { extras: { spread: 1, shape: 'ellipse' } }, { extras: { spread: 2 } } );
		expect( serialized( light ) ).toMatchObject( { spread: 2, shape: 1 } );

	} );

	it( 'reads no shape but an ellipse from the extras, alone on its node or not', async () => {

		for ( const mesh of [ false, true ] ) {

			const disk = await load( { type: 'disk' }, { extras: { shape: 'dome', spread: 'wide' } }, null, { mesh } );
			expect( serialized( disk.light ) ).toMatchObject( { shape: 1, spread: Math.PI } );
			expect( serialized( disk.light ).power * LUMENS_PER_WATT ).toBeCloseTo( 1000 * Math.PI * Math.PI / 4, 6 );
			const rect = await load( {}, { extras: { shape: 'disk' } }, null, { mesh } );
			expect( serialized( rect.light ).shape ).toBe( 0 );

		}

	} );

	it( 'keeps its nits at any size, and whatever else the extras hold', async () => {

		for ( const mesh of [ false, true ] ) {

			const extras = { exposure: 2, useTemperature: true, temperature: 2000, normalize: true, note: 'kept' };
			const { scene, light } = await load( {}, { extras }, null, { mesh } );
			const holder = scene.children[ 0 ];
			expect( holder.userData.note ).toBe( 'kept' );

			for ( const scale of [ 1, 2 ] ) {

				holder.scale.setScalar( scale );
				const { width, height, power, color } = serialized( light );
				expect( power * LUMENS_PER_WATT / ( Math.PI * width * height ) ).toBeCloseTo( 1000, 5 );
				expect( color ).toEqual( [ 1, 1, 1 ] );

			}

		}

	} );

	it( 'keeps its shape and spread in every scene that shares its node', async () => {

		for ( const shown of [ 0, 1 ] ) {

			const tweak = ( json ) => Object.assign( json, { scenes: [ { nodes: [ 0 ] }, { nodes: [ 0 ] } ], scene: shown } );
			const { light } = await load( { type: 'disk', extras: { spread: 1 } }, { extras: { shape: 'dome' } }, null, { tweak } );
			expect( serialized( light ) ).toMatchObject( { shape: 1, spread: 1 } );

		}

	} );

	it( 'aims as a spot light on the same node does, mirrored or not', async () => {

		const turn = { rotation: new Quaternion().setFromEuler( new Euler( 0.5, 0.4, 0.3 ) ).toArray() };
		for ( const scale of [[ 1, 1, 1 ], [ - 1, 1, 1 ], [ 1, 1, - 1 ], [ - 1, - 1, - 1 ]] ) for ( const [ own, parent ] of [[ { scale }, {} ], [ {}, { scale } ]] ) {

			const tweak = ( json ) => {

				Object.assign( json.nodes[ 1 ], turn, own );
				json.nodes.push( { children: [ 0, 1 ], ...parent } );
				json.scenes[ 0 ].nodes = [ 2 ];

			};

			const { scene, light } = await load( {}, { ...turn, ...own }, { type: 'spot', spot: {} }, { tweak } );
			scene.updateMatrixWorld( true );
			const spot = scene.getObjectByProperty( 'isSpotLight', true );
			const aim = spot.target.getWorldPosition( new Vector3() ).sub( spot.getWorldPosition( new Vector3() ) ).normalize();
			expect( aim.distanceTo( new Vector3( ...facing( light ) ) ) ).toBeLessThan( 1e-6 );

		}

	} );

	it( 'keeps its size and aim on a flattened node, and gives no light at a scale of zero', async () => {

		const down = [ - Math.SQRT1_2, 0, 0, Math.SQRT1_2 ];
		const { light } = await load( { size: 1 }, { scale: [ 2, 2, 0 ], rotation: down } );
		const { width, height, power } = serialized( light );
		expect( [ width, height ] ).toEqual( [ expect.closeTo( 2, 6 ), expect.closeTo( 2, 6 ) ] );
		expect( power * LUMENS_PER_WATT ).toBeCloseTo( 1000 * Math.PI * 4, 5 );
		expect( facing( light ).map( ( v ) => Math.round( v ) + 0 ) ).toEqual( [ 0, - 1, 0 ] );

		const gone = new LightSerializer();
		gone.addRectAreaLight( ( await load( {}, { scale: [ 0, 0, 0 ] } ) ).light );
		expect( gone.areaLightCache ).toHaveLength( 0 );

	} );

	it( 'makes one light of a node that is a RectAreaLightPlaceholder too', async () => {

		const definition = { intensity: 1000, size: 1 };
		const extras = { type: 'RectAreaLight', name: 'ceilingLight', color: [ 1, 1, 1 ], intensity: 1000 / LUMENS_PER_WATT, width: 1, height: 1 };
		for ( const [ node, options ] of [[ { extras } ], [ { extras }, { mesh: true } ], [ {} ]] ) {

			const { lights, issues } = await load( definition, { name: 'RectAreaLightPlaceholder_1', ...node }, null, options );
			expect( lights ).toHaveLength( 1 );
			expect( serialized( lights[ 0 ] ).power * LUMENS_PER_WATT ).toBeCloseTo( 1000 * Math.PI, 6 );
			expect( issues ).toEqual( [] );

		}

	} );

	it( 'keeps a placeholder\'s own light when a node under it has an area light', async () => {

		const extras = { type: 'RectAreaLight', name: 'ceilingLight', color: [ 1, 1, 1 ], intensity: 1, width: 3, height: 3 };
		const tweak = ( json ) => {

			json.nodes.push( { name: 'RectAreaLightPlaceholder_1', extras, children: [ 0 ] } );
			json.scenes[ 0 ].nodes = [ 1 ];

		};

		const { lights } = await load( { size: 1 }, {}, null, { tweak } );
		expect( lights.map( ( light ) => light.width ).sort() ).toEqual( [ 1, 3 ] );

	} );

	it( 'records a light the file does not define or whose type it does not know, and makes none', async () => {

		for ( const [ definition, type ] of [[ undefined, undefined ], [ { type: 'sphere' }, 'sphere' ]] ) {

			const { light, issues } = await load( definition );
			expect( light ).toBeUndefined();
			expect( issues ).toEqual( [ expect.objectContaining( { code: 'light.area_skipped', detail: { node: 'panel', light: 0, type } } ) ] );
			await expect( load( definition, {}, null, { strict: true } ) ).rejects.toMatchObject( { name: 'EngineIssueError', code: 'light.area_skipped' } );

		}

	} );

} );
