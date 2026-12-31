import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PerspectiveCamera, Scene, Vector3 } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { AREA_LIGHTS_EXTENSION, areaLightsPlugin, LUMENS_PER_WATT } from '@/core/loaders/GLTFAreaLights.js';
import { AssetLoader } from '@/core/loaders/AssetLoader.js';
import { ENGINE_DEFAULTS } from '@/core/EngineDefaults.js';
import { LightSerializer } from '@/core/lights/LightSerializer.js';

const stubControls = () => ( { target: new Vector3(), maxDistance: 0, saveState() {}, update() {} } );

async function load( definition, node = {}, punctual = null ) {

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

	const { scene } = await new GLTFLoader().register( areaLightsPlugin ).parseAsync( JSON.stringify( json ), '' );
	new AssetLoader( new Scene(), new PerspectiveCamera(), stubControls(), { areaLightIntensityScale: () => ENGINE_DEFAULTS.areaLightIntensityScale } )
		.processModelObjects( scene );
	return { light: scene.getObjectByProperty( 'isRectAreaLight', true ), bulb: scene.getObjectByProperty( 'isPointLight', true ) };

}

const serialized = ( light ) => {

	const serializer = new LightSerializer();
	serializer.addRectAreaLight( light );
	const [ , , , ux, uy, uz, vx, vy, vz, r, g, b, power, normalize, spread, shape ] = serializer.areaLightCache[ 0 ].data;
	return { width: 2 * Math.hypot( ux, uy, uz ), height: 2 * Math.hypot( vx, vy, vz ), color: [ r, g, b ], power, normalize, spread, shape };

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

	it( 'makes no light for an index the file does not define', async () => {

		const { light } = await load( undefined );
		expect( light ).toBeUndefined();

	} );

} );
