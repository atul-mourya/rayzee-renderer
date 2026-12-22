/**
 * An object hidden from the camera alone (`userData.visibleToCamera` false) is passed by the camera's own rays and by
 * nothing else. A room seen from above its ceiling then looks as it does with the camera's clip plane under the
 * ceiling: the same view, the ceiling still blocking the sky and standing in the mirror on the floor.
 */

import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { BoxGeometry, FrontSide, InstancedMesh, Matrix4, Mesh, MeshPhysicalMaterial, PlaneGeometry, PointLight, Scene } from 'three';
import { describeGPU } from './gpu.js';
import { nodePlatform } from '@/core/node/NodePlatform.js';
import { NodeWorker } from '@/core/node/NodeWorker.js';
import { configurePlatform } from '@/core/Platform.js';
import { openHeadless } from '@/core/viewer/Headless.js';

const ROOT = new URL( '../../', import.meta.url );
const SIZE = 48;

// Vitest hands the engine's `?worker&inline` imports a dev-server path; run that file in a thread instead.
class SourceWorker extends NodeWorker {

	constructor( url, options ) {

		const file = new URL( String( url ).replace( /^\//, '' ).split( '?' )[ 0 ], ROOT );
		super( `data:text/javascript,${ encodeURIComponent( `import ${ JSON.stringify( file.href ) };` ) }`, options );

	}

}

describeGPU( 'an object hidden from the camera', () => {

	let app;
	const named = name => app.sceneMeshes.find( m => m.name === name );
	const mean = image => image.reduce( ( sum, v, i ) => ( i % 4 === 3 ? sum : sum + v ), 0 ) / ( image.length * 0.75 );
	const off = ( a, b ) => Math.sqrt( a.reduce( ( sum, v, i ) => sum + ( v - b[ i ] ) ** 2, 0 ) / a.length ) / mean( b );

	async function render( { ceiling = 'shown', clipStart = 0, samples = 32 } = {} ) {

		app.camera.userData.clipStart = clipStart;
		for ( const name of [ 'slab', 'tiles' ] ) {

			named( name ).visible = ceiling !== 'gone';
			named( name ).userData.visibleToCamera = ceiling !== 'unseen';

		}

		app.updateAllMeshVisibility();
		await app.renderFrames( samples );
		return ( await app.renderToBuffer( { colorSpace: 'linear' } ) ).data.slice();

	}

	beforeAll( async () => {

		configurePlatform( { ...nodePlatform(), Worker: SourceWorker } );
		app = await openHeadless( { width: SIZE, height: SIZE, strict: false } );

		const material = ( name, color, extra ) => new MeshPhysicalMaterial( { name, color, roughness: 0.9, side: FrontSide, ...extra } );
		const flat = ( mesh, name, x, y, z ) => {

			mesh.name = name;
			mesh.rotation.x = - Math.PI / 2;
			mesh.position.set( x, y, z );
			return mesh;

		};

		const floor = flat( new Mesh( new PlaneGeometry( 8, 8 ), material( 'floor', 0xc08040 ) ), 'floor', 0, 0, 0 );
		const mirror = flat( new Mesh( new PlaneGeometry( 1.5, 1.5 ), material( 'mirror', 0xffffff, { metalness: 1, roughness: 0 } ) ), 'mirror', - 1.2, 0.01, 0 );
		// A ceiling baked in one half and of instances in the other: 5 across, 2.2 up.
		const slab = new Mesh( new BoxGeometry( 2.5, 0.1, 5 ), material( 'slab', 0x4080ff ) );
		slab.name = 'slab';
		slab.position.set( - 1.25, 2.2, 0 );
		const tiles = new InstancedMesh( new BoxGeometry( 2.5, 0.1, 2.5 ), material( 'tiles', 0x40ff80 ), 2 );
		tiles.name = 'tiles';
		for ( let i = 0; i < 2; i ++ ) tiles.setMatrixAt( i, new Matrix4().makeTranslation( 1.25, 2.2, i * 2.5 - 1.25 ) );
		const light = new PointLight( 0xffffff, 6 );
		light.position.set( 0.6, 1.5, 0.4 );
		// On the ceiling's top, which light tracing would draw.
		const above = new PointLight( 0xffffff, 6 );
		above.position.set( - 0.5, 3.5, - 0.5 );

		await app.loadObject3D( new Scene().add( floor, mirror, slab, tiles, light, above ), 'room' );
		await app.environmentManager.setMode( 'color' );
		app.camera.position.set( 0, 6, 0.6 );
		app.camera.lookAt( 0, 0, 0 );
		app.camera.updateMatrixWorld();

	}, 60000 );

	afterAll( () => app?.dispose() );

	// Between the ceiling, 3.75 below the camera at most, and the floor, 6 below.
	const UNDER_CEILING = 4.4;

	it.each( [ 'path', 'bidirectional', 'vcm' ] )( 'shows what is under it, lit as it is with it there (%s)', async ( integrator ) => {

		app.settings.set( 'integrator', integrator );
		const shown = await render();
		const unseen = await render( { ceiling: 'unseen' } );
		const clipped = await render( { clipStart: UNDER_CEILING } );
		const gone = await render( { ceiling: 'gone' } );
		app.settings.set( 'integrator', 'path' );

		expect( off( unseen, clipped ) ).toBeLessThan( 0.002 );
		// Not the ceiling, nor the brighter room without one.
		expect( off( shown, clipped ) ).toBeGreaterThan( 0.2 );
		expect( off( gone, clipped ) ).toBeGreaterThan( 0.2 );

	}, 60000 );

	it( 'is picked through, on the GPU and by the fallback', async () => {

		const manager = app.interactionManager;
		await render( { ceiling: 'unseen', samples: 1 } );
		expect( ( await manager.pickSurfaceAsync( 0.3, 0 ) ).object.name ).toBe( 'floor' );
		expect( manager.pickSurface( - 0.3, 0.5 ).object.name ).toBe( 'floor' );
		await render( { samples: 1 } );
		expect( ( await manager.pickSurfaceAsync( - 0.3, 0.5 ) ).object.name ).toBe( 'slab' );
		expect( manager.pickSurface( - 0.3, 0.5 ).object.name ).toBe( 'slab' );

	} );

	it( 'keeps an emitter hidden from the camera lighting the room', async () => {

		const rebuild = vi.spyOn( app._sdf, 'rebuildEmissiveForVisibility' );
		await render( { ceiling: 'unseen', samples: 1 } );
		const dropped = () => [ 'slab', 'tiles' ].filter( name => rebuild.mock.lastCall[ 0 ].has( app.sceneMeshes.indexOf( named( name ) ) ) );
		expect( dropped() ).toEqual( [] );
		await render( { ceiling: 'gone', samples: 1 } );
		expect( dropped() ).toEqual( [ 'slab', 'tiles' ] );
		rebuild.mockRestore();

	} );

} );
