/**
 * Each feature the kernels compile in only on demand, compiled alone: the device accepts every kernel, and while no
 * material uses the feature the frame is exactly the one rendered with nothing compiled in. A feature whose code leans
 * on another one's builds only beside it; one that is not exact when unused changes every scene that merely holds it.
 */

import { it, expect, beforeAll } from 'vitest';
import { Mesh, MeshStandardMaterial, PlaneGeometry, SphereGeometry, PointLight, Scene } from 'three';
import { describeGPU } from './gpu.js';
import { nodePlatform } from '@/core/node/NodePlatform.js';
import { NodeWorker } from '@/core/node/NodeWorker.js';
import { configurePlatform } from '@/core/Platform.js';
import { configureAssets } from '@/core/AssetConfig.js';
import { openHeadless } from '@/core/viewer/Headless.js';
import { MATERIAL_LAYERS } from '@/core/shaders/SceneResources.js';

const ROOT = new URL( '../../', import.meta.url );
const NONE = Object.freeze( Object.fromEntries( MATERIAL_LAYERS.map( ( layer ) => [ layer, false ] ) ) );

class SourceWorker extends NodeWorker {

	constructor( url, options ) {

		const file = new URL( String( url ).replace( /^\//, '' ).split( '?' )[ 0 ], ROOT );
		super( `data:text/javascript,${ encodeURIComponent( `import ${ JSON.stringify( file.href ) };` ) }`, options );

	}

}

// Each switch on alone; `null` = everything off.
const FEATURES = {
	none: null,
	...Object.fromEntries( MATERIAL_LAYERS.map( ( layer ) => [ layer, ( pt ) => ( pt._layersToCompile = () => ( { ...NONE, [ layer ]: true } ) ) ] ) ),
	transmission: ( pt ) => ( pt.materialData.hasTransmission = () => true ),
	transmissionMaps: ( pt ) => ( pt.materialData.hasTransmissionMaps = () => true ),
	bumpMaps: ( pt ) => ( pt.materialData.hasBumpMaps = () => true ),
	relativeIOR: ( pt ) => ( pt.materialData.hasRelativeIOR = () => true ),
	metalEdgeTint: ( pt ) => ( pt.materialData.hasMetalEdgeTint = () => true ),
	wrapModes: ( pt ) => ( pt.materialData.hasWrapModes = () => true ),
	emissionMaps: ( pt ) => ( pt.materialData.hasEmissionMaps = () => true ),
	seeThroughAlpha: ( pt ) => ( pt.materialData.seeThroughLevel = () => 1 ),
	seeThroughList: ( pt ) => ( pt.materialData.seeThroughLevel = () => 2 ),
	lightRadius: ( pt ) => ( pt._lightRadiusNeeded = () => true ),
	clearcoatNormals: ( pt ) => ( pt._clearcoatNormalsNeeded = () => true ),
	regularize: ( pt ) => ( pt._regularizeNeeded = () => true ),
	fog: ( pt, app ) => app.settings.set( 'fogDensity', 0.05 ),
};

async function render( name ) {

	configurePlatform( { ...nodePlatform(), Worker: SourceWorker } );
	configureAssets( { oidnWeightsBaseUrl: new URL( 'tests/__nothing__/', ROOT ).href } );
	const app = await openHeadless( { width: 16, height: 16, strict: false } );
	const device = app.renderer.backend.device;
	const errors = [];
	const create = device.createShaderModule.bind( device );
	device.createShaderModule = ( descriptor ) => {

		const module = create( descriptor );
		module.getCompilationInfo?.().then( ( info ) => {

			for ( const m of info.messages ) if ( m.type === 'error' ) errors.push( `${descriptor.label}: ${m.message}` );

		} );
		return module;

	};

	device.addEventListener?.( 'uncapturederror', ( e ) => errors.push( e.error?.message ?? String( e ) ) );

	const pt = app.stages.pathTracer;
	pt._layersToCompile = () => NONE;
	FEATURES[ name ]?.( pt, app );

	const floor = new Mesh( new PlaneGeometry( 8, 8 ), new MeshStandardMaterial( { color: 0xcccccc } ) );
	floor.rotation.x = - Math.PI / 2;
	const ball = new Mesh( new SphereGeometry( 0.6, 16, 8 ), new MeshStandardMaterial( { color: 0x88aacc, roughness: 0.4 } ) );
	ball.position.set( 0, 0.6, 0 );
	const light = new PointLight( 0xffffff, 30 );
	light.position.set( 1, 3, 2 );
	await app.loadObject3D( new Scene().add( floor, ball, light ), name );
	await app.renderFrames( 4 );
	await device.queue.onSubmittedWorkDone();
	const { data } = await app.renderToBuffer( { colorSpace: 'linear' } );
	app.dispose();

	let finite = true, lit = 0;
	for ( let i = 0; i < data.length; i += 4 ) {

		for ( let c = 0; c < 3; c ++ ) if ( ! Number.isFinite( data[ i + c ] ) ) finite = false;
		if ( data[ i ] + data[ i + 1 ] + data[ i + 2 ] > 0 ) lit ++;

	}

	return { errors, finite, lit, data };

}

// These change the light even with no material asking for them.
const CHANGES_LIGHT = new Set( [ 'fog', 'regularize' ] );

describeGPU( 'features compiled alone', () => {

	let bare;

	beforeAll( async () => {

		bare = await render( 'none' );

	}, 120000 );

	it( 'none: every kernel compiles, the frame is finite and lit', () => {

		expect( bare.errors ).toEqual( [] );
		expect( bare.finite ).toBe( true );
		expect( bare.lit ).toBeGreaterThan( 0 );

	} );

	for ( const name of Object.keys( FEATURES ).filter( ( n ) => n !== 'none' ) ) {

		it( `${name}: every kernel compiles, and ${CHANGES_LIGHT.has( name ) ? 'the frame is finite and lit' : 'unused, the frame is the bare one'}`, async () => {

			const { errors, finite, lit, data } = await render( name );
			expect( errors ).toEqual( [] );
			expect( finite ).toBe( true );
			expect( lit ).toBeGreaterThan( 0 );
			if ( CHANGES_LIGHT.has( name ) ) return;
			// Up to a float's last bits: another kernel may order the same arithmetic otherwise.
			let worst = 0;
			for ( let i = 0; i < data.length; i ++ ) {

				worst = Math.max( worst, Math.abs( data[ i ] - bare.data[ i ] ) / Math.max( Math.abs( bare.data[ i ] ), 1e-6 ) );

			}

			expect( worst ).toBeLessThan( 1e-6 );

		}, 120000 );

	}

} );
