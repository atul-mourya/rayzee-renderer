/**
 * Vertex colours (glTF's COLOR_0, three.js's `vertexColors`) against the same surfaces built with a plain material a
 * colour, whichever way the mesh is stored: baked, shared, mirrored, instanced, with texture coordinates or without.
 */

import { afterAll, beforeAll, expect, it } from 'vitest';
import {
	BoxGeometry, BufferAttribute, Color, DataTexture, DoubleSide, Group, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial,
	MeshPhysicalMaterial, PlaneGeometry, SRGBColorSpace,
} from 'three';
import { describeGPU } from './gpu.js';
import { nodePlatform } from '@/core/node/NodePlatform.js';
import { NodeWorker } from '@/core/node/NodeWorker.js';
import { configurePlatform } from '@/core/Platform.js';
import { openHeadless } from '@/core/viewer/Headless.js';

const ROOT = new URL( '../../', import.meta.url );
class SourceWorker extends NodeWorker {

	constructor( url, options ) {

		const file = new URL( String( url ).replace( /^\//, '' ).split( '?' )[ 0 ], ROOT );
		super( `data:text/javascript,${ encodeURIComponent( `import ${ JSON.stringify( file.href ) };` ) }`, options );

	}

}

const SIZE = 48;
const CELLS = 4;

// A colour a cell of a CELLS × CELLS plane, no two alike in a row or column, none symmetric.
const cellColor = ( i ) => new Color().setRGB( ( ( i * 7 ) % 16 ) / 15, ( ( i * 5 + 3 ) % 16 ) / 15, ( ( i * 11 + 6 ) % 16 ) / 15 );

/** A 2 × 2 plane of cells with their own vertices. `colorOf( cell )` → [ r, g, b, a? ]. */
function cellPlane( colorOf, itemSize = 3 ) {

	const geometry = new PlaneGeometry( 2, 2, CELLS, CELLS ).toNonIndexed();
	const colors = new Float32Array( geometry.attributes.position.count * itemSize );
	for ( let v = 0; v < colors.length / itemSize; v ++ ) colors.set( colorOf( Math.floor( v / 6 ) ), v * itemSize );
	geometry.setAttribute( 'color', new BufferAttribute( colors, itemSize ) );
	return geometry;

}

/** The same plane, a mesh and material a cell. */
function plainCells( materialOf ) {

	const group = new Group(), step = 2 / CELLS;
	for ( let i = 0; i < CELLS * CELLS; i ++ ) {

		const cell = new Mesh( new PlaneGeometry( step, step ), materialOf( i ) );
		cell.position.set( - 1 + step * ( i % CELLS + 0.5 ), 1 - step * ( Math.floor( i / CELLS ) + 0.5 ), 0 );
		group.add( cell );

	}

	return group;

}

const rough = ( options ) => new MeshPhysicalMaterial( { roughness: 1, side: DoubleSide, ...options } );
const colouredCells = () => cellPlane( ( i ) => cellColor( i ).toArray() );
const plain = () => plainCells( ( i ) => rough( { color: cellColor( i ) } ) );

const relativeError = ( a, b ) => {

	let difference = 0, total = 0;
	for ( let i = 0; i < a.length; i ++ ) if ( i % 4 < 3 ) {

		difference += Math.abs( a[ i ] - b[ i ] );
		total += b[ i ];

	}

	return difference / total;

};

describeGPU( 'vertex colours', () => {

	let app;
	beforeAll( async () => {

		configurePlatform( { ...nodePlatform(), Worker: SourceWorker } );
		app = await openHeadless( { width: SIZE, height: SIZE, strict: true } );
		app.environmentManager.params.solidSkyColor.copy( new Color( 0xffffff ) );
		await app.environmentManager.setMode( 'color' );
		app.settings.set( 'maxBounces', 3 );

	}, 60000 );

	afterAll( () => app?.dispose() );

	const draw = async ( samples = 32 ) => {

		app.camera.position.set( 0, 0, 3 );
		app.camera.lookAt( 0, 0, 0 );
		await app.renderFrames( samples );
		return ( await app.renderToBuffer( { colorSpace: 'linear' } ) ).data.slice();

	};

	const picture = async ( object, samples ) => {

		await app.loadObject3D( object, 'colours' );
		return draw( samples );

	};

	const posed = ( object, scaleX = 1 ) => {

		object.scale.set( scaleX, 1, 1 );
		object.rotation.set( 0.4, 0.5, 0.2 );
		const group = new Group().add( object );
		const floor = new Mesh( new PlaneGeometry( 6, 6 ), rough( { color: 0xffffff } ) );
		floor.position.z = - 1.2;
		return group.add( floor );

	};

	const rows = () => app.stages.pathTracer.triangleStorageNode.colorBase;

	it.each( [[ 'as it is', 1 ], [ 'mirrored', - 1 ]] )( 'colour a baked mesh as a plain material a cell does (%s)', async ( _, scaleX ) => {

		const truth = await picture( posed( plain(), scaleX ) );
		expect( rows() ).toBeNull();
		const got = await picture( posed( new Mesh( colouredCells(), rough( { vertexColors: true } ) ), scaleX ) );
		expect( rows() ).toBeTruthy();
		expect( relativeError( got, truth ) ).toBeLessThan( 0.01 );

	}, 120000 );

	it.each( [[ 'a shared geometry', 1, false ], [ 'a mirrored shared geometry', - 1, false ], [ 'instances', 1, true ]] )( 'colour every placement of %s', async ( _, scaleX, instanced ) => {

		const place = [[ - 0.6, 0.3, 0.5 ], [ 0.6, - 0.3, 0.4 ]].map( ( [ x, y, s ] ) => new Matrix4().makeRotationZ( x ).setPosition( x, y, 0 ).scale( { x: s * scaleX, y: s, z: s } ) );
		const placed = ( make ) => {

			const group = new Group();
			for ( const matrix of place ) {

				const object = make();
				object.applyMatrix4( matrix );
				group.add( object );

			}

			return group;

		};

		const truth = await picture( placed( plain ) );
		const geometry = colouredCells(), material = rough( { vertexColors: true } );
		let object;
		if ( instanced ) {

			object = new InstancedMesh( geometry, material, place.length );
			place.forEach( ( m, i ) => object.setMatrixAt( i, m ) );
			object = new Group().add( object );

		} else object = placed( () => new Mesh( geometry, material ) );
		expect( relativeError( await picture( object ), truth ) ).toBeLessThan( 0.01 );

	}, 120000 );

	it( 'multiply the material\'s colour and its map, with texture coordinates kept', async () => {

		const map = new DataTexture( new Uint8Array( 4 * 4 * 4 ).map( ( _, i ) => ( i % 4 === 3 ? 255 : i % 4 === 0 ? 188 : 137 ) ), 4, 4 );
		map.colorSpace = SRGBColorSpace;
		map.needsUpdate = true;
		const tint = new Color( 0.8, 0.9, 0.5 );
		const truth = await picture( posed( plainCells( ( i ) => rough( { map, color: cellColor( i ).multiply( tint ) } ) ) ) );
		const got = await picture( posed( new Mesh( colouredCells(), rough( { map, color: tint, vertexColors: true } ) ) ) );
		expect( app.stages.pathTracer.triangleStorageNode.withoutUV ).toBe( false );
		expect( relativeError( got, truth ) ).toBeLessThan( 0.01 );

	}, 120000 );

	it( 'blend over a triangle as three.js blends them, past 1 too, on an unlit plane facing the camera', async () => {

		const geometry = new PlaneGeometry( 2, 2 );
		// Top left, top right, bottom left, bottom right: linear in x and y.
		geometry.setAttribute( 'color', new BufferAttribute( new Float32Array( [ 0, 1, 0.5, 4, 1, 0.5, 0, 0, 0.5, 4, 0, 0.5 ] ), 3 ) );
		const image = await picture( new Mesh( geometry, new MeshBasicMaterial( { vertexColors: true } ) ), 64 );
		const half = 3 * Math.tan( app.camera.fov * Math.PI / 360 );
		let checked = 0;
		for ( let y = 0; y < SIZE; y ++ ) for ( let x = 0; x < SIZE; x ++ ) {

			const px = ( ( x + 0.5 ) / SIZE * 2 - 1 ) * half, py = ( 1 - ( y + 0.5 ) / SIZE * 2 ) * half;
			if ( Math.abs( px ) > 0.9 || Math.abs( py ) > 0.9 ) continue;
			const [ r, g, b ] = image.subarray( ( y * SIZE + x ) * 4 );
			expect( Math.abs( r - ( px + 1 ) * 2 ) ).toBeLessThan( 0.05 );
			expect( Math.abs( g - ( py + 1 ) / 2 ) ).toBeLessThan( 0.02 );
			expect( Math.abs( b - 0.5 ) ).toBeLessThan( 0.002 );
			checked ++;

		}

		expect( checked ).toBeGreaterThan( 200 );

	}, 60000 );

	it( 'light a floor from an unlit surface as its colours do, where light sampling draws it', async () => {

		app.settings.set( 'enableEnvironment', false );
		const lit = ( light ) => {

			const group = new Group().add( light );
			light.rotation.x = Math.PI / 2;
			light.position.y = 0.6;
			const floor = new Mesh( new PlaneGeometry( 6, 6 ), rough( { color: 0xffffff } ) );
			floor.rotation.x = - Math.PI / 2;
			floor.position.y = - 0.8;
			return group.add( floor );

		};

		// The left half dark: read flat, the floor would be lit evenly.
		const side = ( i ) => ( i % CELLS < CELLS / 2 ? [ 0.05, 0, 0 ] : [ 3, 2, 1 ] );
		const unlit = ( options ) => new MeshBasicMaterial( { side: DoubleSide, ...options } );
		const truth = await picture( lit( plainCells( ( i ) => unlit( { color: new Color( ...side( i ) ) } ) ) ), 256 );
		const got = await picture( lit( new Mesh( cellPlane( side ), unlit( { vertexColors: true } ) ) ), 256 );
		app.settings.set( 'enableEnvironment', true );
		// The floor alone, a quarter of the picture at a time: the two draw their light points differently.
		const quarter = ( image, right ) => {

			let sum = 0;
			for ( let y = SIZE * 3 / 4; y < SIZE; y ++ ) for ( let x = 0; x < SIZE / 2; x ++ ) sum += image[ ( y * SIZE + x + ( right ? SIZE / 2 : 0 ) ) * 4 ];
			return sum;

		};

		expect( quarter( truth, true ) / quarter( truth, false ) ).toBeGreaterThan( 1.2 );
		for ( const right of [ false, true ] ) expect( quarter( got, right ) / quarter( truth, right ) ).toBeCloseTo( 1, 1.5 );

	}, 120000 );

	it.each( [
		[ 'blended', ( a ) => ( { transparent: true, opacity: a } ), { transparent: true } ],
		[ 'cut out', ( a ) => ( { alphaTest: 0.5, opacity: a } ), { alphaTest: 0.5 } ],
	] )( 'let light through by their alpha, to the camera and in shadows (%s)', async ( _, plainOptions, options ) => {

		const alpha = ( i ) => [ 0.2, 0.7, 1 ][ i % 3 ];
		const truth = await picture( posed( plainCells( ( i ) => rough( { color: cellColor( i ), ...plainOptions( alpha( i ) ) } ) ) ), 256 );
		const got = await picture( posed( new Mesh( cellPlane( ( i ) => [ ...cellColor( i ).toArray(), alpha( i ) ], 4 ), rough( { vertexColors: true, ...options } ) ) ), 256 );
		const opaque = await picture( posed( new Mesh( cellPlane( ( i ) => cellColor( i ).toArray() ), rough( { vertexColors: true, ...options } ) ) ), 256 );
		expect( relativeError( got, truth ) ).toBeLessThan( 0.02 );
		expect( relativeError( opaque, truth ) ).toBeGreaterThan( 0.05 );

	}, 120000 );

	it( 'tint the light through glass', async () => {

		const glass = ( options ) => new MeshPhysicalMaterial( { transmission: 1, roughness: 0, ior: 1.5, thickness: 0, side: DoubleSide, ...options } );
		const truth = await picture( posed( plainCells( ( i ) => glass( { color: cellColor( i ) } ) ) ), 256 );
		const got = await picture( posed( new Mesh( colouredCells(), glass( { vertexColors: true } ) ) ), 256 );
		expect( relativeError( got, truth ) ).toBeLessThan( 0.02 );

	}, 120000 );

	it.each( [ 'bidirectional', 'vcm' ] )( 'colour every strategy of the integrator that also traces from the lights (%s)', async ( integrator ) => {

		const lit = ( object ) => {

			const group = posed( object );
			const light = new Mesh( new PlaneGeometry( 1.5, 1.5 ), new MeshPhysicalMaterial( { color: 0, emissive: 0xffffff, emissiveIntensity: 20, side: DoubleSide } ) );
			// Behind the camera: seen, its own light would drown what each strategy draws.
			light.position.set( 0.5, 0.8, 3.5 );
			return group.add( light );

		};

		const strategies = [ null, 'connect', 'lightTrace', ...( integrator === 'vcm' ? [ 'merge' ] : [] ) ];
		const all = async ( object ) => {

			await app.loadObject3D( lit( object ), 'colours' );
			const images = [];
			for ( const strategy of strategies ) {

				app.stages.pathTracer.activeIntegrator.setBidirectionalStrategy( strategy ?? 'all', { alone: !! strategy } );
				images.push( await draw( 128 ) );

			}

			app.stages.pathTracer.activeIntegrator.setBidirectionalStrategy();
			return images;

		};

		app.settings.set( 'enableEnvironment', false );
		app.settings.set( 'integrator', integrator );
		const truth = await all( plain() );
		const got = await all( new Mesh( colouredCells(), rough( { vertexColors: true } ) ) );
		app.settings.set( 'integrator', 'path' );
		app.settings.set( 'enableEnvironment', true );
		strategies.forEach( ( strategy, i ) => {

			expect( truth[ i ].reduce( ( sum, v, k ) => ( k % 4 < 3 ? sum + v : sum ), 0 ) / truth[ i ].length, `${strategy} draws something` ).toBeGreaterThan( 0.001 );
			expect( relativeError( got[ i ], truth[ i ] ), strategy ?? 'all' ).toBeLessThan( 0.01 );

		} );

	}, 120000 );

	it( 'are skipped where every one is 1, or the material does not ask for them', async () => {

		await picture( new Mesh( cellPlane( () => [ 1, 1, 1, 1 ], 4 ), rough( { vertexColors: true } ) ), 1 );
		expect( rows() ).toBeNull();
		await picture( new Mesh( colouredCells(), rough() ), 1 );
		expect( rows() ).toBeNull();

	}, 60000 );

	it( 'follow the triangles through a deformation and the rebuild after it', async () => {

		const geometry = new BoxGeometry( 1.2, 1.2, 1.2, 6, 6, 6 ).toNonIndexed();
		const colors = new Float32Array( geometry.attributes.position.count * 3 );
		for ( let v = 0; v < colors.length / 3; v ++ ) colors.set( cellColor( Math.floor( v / 6 ) % 16 ).toArray(), v * 3 );
		geometry.setAttribute( 'color', new BufferAttribute( colors, 3 ) );
		const mesh = new Mesh( geometry, rough( { vertexColors: true } ) );
		mesh.rotation.set( 0.5, 0.6, 0 );
		await app.loadObject3D( mesh, 'box' );

		// Stretched along x: a bend that changes the best tree.
		const source = app.sceneMeshes.find( ( m ) => m.geometry.attributes.color );
		const index = app.sceneMeshes.indexOf( source );
		const bent = geometry.clone().applyMatrix4( new Matrix4().makeScale( 1.4, 0.5, 1 ) );
		const world = bent.clone().applyMatrix4( source.matrixWorld );
		const stage = app.stages.pathTracer;
		const uploads = [];
		const write = stage.writeVertexColors;
		stage.writeVertexColors = function ( ...args ) {

			uploads.push( args );
			return write.apply( this, args );

		};

		app.refitBLASes( [ index ], ( m ) => ( m === index ? world.attributes.position.array.slice() : null ) );
		const refitted = await draw();
		for ( let i = 0; i < 200 && ! uploads.length; i ++ ) await new Promise( ( r ) => setTimeout( r, 50 ) );
		delete stage.writeVertexColors;
		expect( uploads.length ).toBe( 1 );
		const rebuilt = await draw();

		// A whole refit writes every triangle record again.
		await app.refitBVH( ( m ) => ( m === index ? world.attributes.position.array.slice() : null ) );
		const refitAll = await draw();

		const fresh = new Mesh( bent, rough( { vertexColors: true } ) );
		fresh.rotation.set( 0.5, 0.6, 0 );
		const truth = await picture( fresh );
		expect( relativeError( refitted, truth ) ).toBeLessThan( 0.02 );
		expect( relativeError( rebuilt, truth ) ).toBeLessThan( 0.02 );
		expect( relativeError( refitAll, truth ) ).toBeLessThan( 0.02 );

	}, 120000 );

	it( 'come and go with the material a mesh is given', async () => {

		const mesh = new Mesh( colouredCells(), rough( { vertexColors: true } ) );
		const coloured = await picture( mesh );
		const shown = app.sceneMeshes.find( ( m ) => m.geometry.attributes.color );

		shown.material = rough();
		await app.rebuildMaterials();
		const white = await draw();
		expect( relativeError( white, await picture( new Mesh( new PlaneGeometry( 2, 2 ), rough() ) ) ) ).toBeLessThan( 0.01 );

		// Loaded without, then asked for.
		await app.loadObject3D( new Mesh( colouredCells(), rough() ), 'plain' );
		expect( rows() ).toBeNull();
		app.sceneMeshes.find( ( m ) => m.geometry.attributes.color ).material = rough( { vertexColors: true } );
		await app.rebuildMaterials();
		expect( rows() ).toBeTruthy();
		expect( relativeError( await draw(), coloured ) ).toBeLessThan( 0.01 );

	}, 120000 );

} );
