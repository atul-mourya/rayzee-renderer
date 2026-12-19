import { it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Scene, Mesh, PlaneGeometry, BoxGeometry, SphereGeometry, MeshPhysicalMaterial, Color } from 'three';
import { describeGPU } from './gpu.js';
import { nodePlatform } from '@/core/node/NodePlatform.js';
import { NodeWorker } from '@/core/node/NodeWorker.js';
import { configurePlatform } from '@/core/Platform.js';
import { configureAssets } from '@/core/AssetConfig.js';
import { openHeadless } from '@/core/viewer/Headless.js';
import { OIDNDenoiser } from '@/core/viewer/denoise/OIDNDenoiser.js';

const ROOT = new URL( '../../', import.meta.url );

// Vitest hands the engine's `?worker&inline` imports a dev-server path; run that file in a thread instead.
class SourceWorker extends NodeWorker {

	constructor( url, options ) {

		const file = new URL( String( url ).replace( /^\//, '' ).split( '?' )[ 0 ], ROOT );
		super( `data:text/javascript,${ encodeURIComponent( `import ${ JSON.stringify( file.href ) };` ) }`, options );

	}

}

// A value other than the default for every setting: valid, and one that turns a feature on where the default is off.
const OTHER = {
	integrator: 'bidirectional',
	shadowRays: 'all',
	pixelFilter: 'gaussian',
	renderLimitMode: 'time',
	backgroundColor: '#ff0000',
	fogColor: '#ff0000',
	cameraProjection: 'orthographic',
	dofMode: 'physical',
	fogBounds: { min: [ - 1, - 1, - 1 ], max: [ 1, 1, 1 ] },
	fogFloor: 0.2,
	panoramaLonRange: [ - 90, 90 ],
	panoramaLatRange: [ - 45, 45 ],
	samplingTechnique: 1,
	renderMode: 1,
	visMode: 1,
	whiteBalance: 5000,
	maxTextureSize: 2048,
	samplerSeed: 7,
	maxBounces: 5,
};

function otherValue( key, value ) {

	if ( key in OTHER ) return OTHER[ key ];
	if ( typeof value === 'boolean' ) return ! value;
	if ( typeof value === 'number' ) return value === 0 ? 0.25 : value * 2;
	return undefined;

}

/**
 * The settings whose change rebuilds the path tracer's kernels (seconds on a real scene), each set alone from the
 * defaults. Every other setting must reach the kernels as a uniform. A setting that joins this list is a recompile a
 * slider drag or a host's per-frame update would pay: change the list only for a feature compiled in on purpose.
 */
const REBUILDS = [
	'fogDensity', // the fog's free flight (Fog.js)
	'integrator', // another integrator's kernels
	'pathRegularization',
	'pixelFilter', // a filter other than the 0.5 box
	'pixelFilterRadius',
	'sampleClamp',
	'samplerSeed', // compiled in as a constant; 0 compiles none
	'shadowRays',
];

describeGPU( 'what rebuilds the kernels', () => {

	let app;

	beforeAll( async () => {

		configurePlatform( { ...nodePlatform(), Worker: SourceWorker } );
		configureAssets( { oidnWeightsBaseUrl: new URL( 'tests/__nothing__/', ROOT ).href } );
		vi.spyOn( OIDNDenoiser.prototype, '_fetchWeights' );
		app = await openHeadless( { width: 16, height: 16, strict: false } );
		const floor = new Mesh( new PlaneGeometry( 8, 8 ), new MeshPhysicalMaterial( { color: 0xb0b0b0, roughness: 0.8 } ) );
		floor.rotation.x = - Math.PI / 2;
		const box = new Mesh( new BoxGeometry( 1, 1, 1 ), new MeshPhysicalMaterial( { color: 0x4f7dd6, roughness: 0.4 } ) );
		box.position.set( - 0.8, 0.5, 0 );
		const ball = new Mesh( new SphereGeometry( 0.5, 16, 8 ), new MeshPhysicalMaterial( { color: 0xffc36b, roughness: 0.5 } ) );
		ball.position.set( 0.8, 0.5, 0 );
		await app.loadObject3D( new Scene().add( floor, box, ball ), 'test' );
		app.environmentManager.params.solidSkyColor.copy( new Color( 0xe8edf2 ) );
		await app.environmentManager.setMode( 'color' );
		app.camera.position.set( 0, 1.4, 4.2 );
		app.camera.lookAt( 0, 0.5, 0 );
		await app.renderFrames( 1 );

	}, 60000 );

	afterAll( () => app?.dispose() );

	it( 'is the recorded list of settings, each set alone', async () => {

		const pt = app.stages.pathTracer;
		const settings = app.settings.getEffective();
		const rebuilt = [], untried = [];
		for ( const [ key, { value } ] of Object.entries( settings ) ) {

			const other = otherValue( key, value );
			if ( other === undefined ) {

				untried.push( key );
				continue;

			}

			const before = pt._kernelGeneration;
			app.settings.set( key, other );
			await app.renderFrames( 1 );
			if ( pt._kernelGeneration !== before ) rebuilt.push( key );
			app.settings.set( key, value );
			await app.renderFrames( 1 );

		}

		expect( untried ).toEqual( [] );
		expect( rebuilt.sort(), 'a setting that rebuilds the kernels joined or left the list: see REBUILDS' ).toEqual( REBUILDS );

	}, 300000 );

} );
