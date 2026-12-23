/**
 * A metal's edge tint from the material to the picture: a flat mirror under a white sky shows its reflectance at the
 * angle it is seen from, so every step between (extraction, packing, the material read, Shade) has to carry the tint.
 */

import { it, expect, beforeAll, afterAll } from 'vitest';
import { Scene, Mesh, PlaneGeometry, MeshPhysicalMaterial, Color } from 'three';
import { describeGPU } from './gpu.js';
import { nodePlatform } from '@/core/node/NodePlatform.js';
import { NodeWorker } from '@/core/node/NodeWorker.js';
import { configurePlatform } from '@/core/Platform.js';
import { openHeadless } from '@/core/viewer/Headless.js';
import { metalReflectance } from '@/core/addons/archives/pbrt/MetalFresnel.js';

const ROOT = new URL( '../../', import.meta.url );
const SIZE = 16;

// Vitest hands the engine's `?worker&inline` imports a dev-server path; run that file in a thread instead.
class SourceWorker extends NodeWorker {

	constructor( url, options ) {

		const file = new URL( String( url ).replace( /^\//, '' ).split( '?' )[ 0 ], ROOT );
		super( `data:text/javascript,${ encodeURIComponent( `import ${ JSON.stringify( file.href ) };` ) }`, options );

	}

}

// A pbrt rgb conductor's red, then two milder channels.
const F0 = [ 0.573, 0.51, 0.55 ], TINT = [ 0.687, 0.75, 0.9 ];
const metal = ( extra ) => Object.assign( new MeshPhysicalMaterial( { metalness: 1, roughness: 0 } ), { color: new Color( ...F0 ), specularColor: new Color( ...TINT ) }, extra );

describeGPU( 'a metal edge tint in a picture', () => {

	let app;

	beforeAll( async () => {

		configurePlatform( { ...nodePlatform(), Worker: SourceWorker } );
		app = await openHeadless( { width: SIZE, height: SIZE, strict: true } );
		app.environmentManager.params.solidSkyColor.copy( new Color( 0xffffff ) );
		await app.environmentManager.setMode( 'color' );

	}, 60000 );

	afterAll( () => app?.dispose() );

	const load = ( material ) => app.loadObject3D( new Scene().add( new Mesh( new PlaneGeometry( 40, 40 ), material ) ), 'mirror' );

	/** The mirror's colour seen `degrees` off its normal. */
	const seenAt = async ( degrees, samples = 4 ) => {

		const a = degrees * Math.PI / 180;
		app.camera.fov = 2;
		app.camera.updateProjectionMatrix();
		app.camera.position.set( 3 * Math.sin( a ), 0, 3 * Math.cos( a ) );
		app.camera.lookAt( 0, 0, 0 );
		await app.renderFrames( samples );
		const { data } = await app.renderToBuffer( { colorSpace: 'linear' } );
		return [ 0, 1, 2 ].map( ( c ) => data.filter( ( _, i ) => i % 4 === c ).reduce( ( s, v ) => s + v, 0 ) / ( SIZE * SIZE ) );

	};

	const expectSeen = async ( tint, label ) => {

		for ( const degrees of [ 0, 60, 80 ] ) {

			const seen = await seenAt( degrees ), cos = Math.cos( degrees * Math.PI / 180 );
			seen.forEach( ( v, c ) => expect( Math.abs( v - metalReflectance( F0[ c ], tint[ c ], cos ) ), `${label}, ${degrees}° ${'rgb'[ c ]}: ${v}` ).toBeLessThan( 0.008 ) );

		}

	};

	it( 'dims it toward the edge, with either integrator', async () => {

		await load( metal( { metalEdgeTint: true } ) );
		await expectSeen( TINT, 'path' );
		app.settings.set( 'integrator', 'bidirectional' );
		try {

			await expectSeen( TINT, 'bidirectional' );

		} finally {

			app.settings.set( 'integrator', 'path' );

		}

	}, 120000 );

	it( 'comes and goes with an edit, and a specular colour alone changes no metal', async () => {

		await load( metal() );
		const index = app.sceneMeshes.find( ( m ) => m.material.metalness === 1 ).userData.materialIndex;
		await expectSeen( [ 1, 1, 1 ], 'without the flag' );
		app.setMaterialProperty( index, 'metalEdgeTint', true );
		await expectSeen( TINT, 'switched on' );
		app.setMaterialProperty( index, 'metalEdgeTint', false );
		await expectSeen( [ 1, 1, 1 ], 'switched off' );

	}, 120000 );

} );
