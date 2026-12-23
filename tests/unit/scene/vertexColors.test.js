import { afterEach, describe, expect, it } from 'vitest';
import { BufferAttribute, BufferGeometry, InterleavedBuffer, InterleavedBufferAttribute, Mesh, MeshBasicMaterial, MeshStandardMaterial, PlaneGeometry } from 'three';
import { packRGB9E5, packVertexAlphas, VERTEX_COLOR_SET, VERTEX_COLOR_UNLIT } from '@/core/scene/BufferLayout.js';
import { hasVertexAlpha, noteVertexAlpha, vertexColorsOf, writeVertexColors } from '@/core/scene/VertexColors.js';
import { deriveAlphaMode, GeometryExtractor, packUnitAttribute } from '@/core/scene/GeometryExtractor.js';
import { setWorkingMatrix } from '@/core/color/WorkingMatrix.js';

const unpack = ( p ) => [ 0, 9, 18 ].map( ( s ) => ( ( p >>> s ) & 511 ) * 2 ** ( ( p >>> 27 ) - 24 ) );
const alphasOf = ( w ) => [ 0, 10, 20 ].map( ( s ) => ( ( w >>> s ) & 1023 ) / 1023 );

function coloured( colors, itemSize = 3, material = new MeshStandardMaterial( { vertexColors: true } ) ) {

	const geometry = new BufferGeometry();
	const vertices = colors.length / itemSize;
	geometry.setAttribute( 'position', new BufferAttribute( new Float32Array( vertices * 3 ).map( ( _, i ) => ( i * 7 ) % 5 ), 3 ) );
	geometry.setAttribute( 'color', new BufferAttribute( new Float32Array( colors ), itemSize ) );
	return new Mesh( geometry, material );

}

/** The rows a list writes, by triangle. */
function written( list, orders = {} ) {

	const rows = new Map();
	writeVertexColors( list, ( m ) => orders[ m ] ?? null, ( first, data, n ) => {

		for ( let i = 0; i < n; i ++ ) rows.set( first + i, Array.from( data.subarray( i * 4, i * 4 + 4 ) ) );

	} );
	return rows;

}

describe( 'packRGB9E5', () => {

	it( 'keeps 0 and 1 exact, and any channel within 1/1022 of the largest', () => {

		expect( unpack( packRGB9E5( 1, 1, 1 ) ) ).toEqual( [ 1, 1, 1 ] );
		expect( unpack( packRGB9E5( 0, 0, 0 ) ) ).toEqual( [ 0, 0, 0 ] );
		expect( unpack( packRGB9E5( 1, 0, 0.5 ) ) ).toEqual( [ 1, 0, 0.5 ] );
		for ( let i = 0; i < 2000; i ++ ) {

			const scale = 2 ** ( ( i % 24 ) - 12 );
			const c = [ ( i * 0.6180339 ) % 1, ( i * 0.7548776 ) % 1, ( i * 0.5698402 ) % 1 ].map( ( v ) => v * scale );
			const top = Math.max( ...c );
			unpack( packRGB9E5( ...c ) ).forEach( ( v, k ) => expect( Math.abs( v - c[ k ] ) ).toBeLessThanOrEqual( top / 510 ) );

		}

	} );

	it( 'carries a largest channel that rounds past nine bits into the next power', () => {

		const [ r ] = unpack( packRGB9E5( 0.9999, 0, 0 ) );
		expect( r ).toBeCloseTo( 1, 3 );
		expect( unpack( packRGB9E5( 1.9999, 0, 0 ) )[ 0 ] ).toBeCloseTo( 2, 2 );

	} );

	it( 'reads negatives and NaN as 0 and holds what is past its range', () => {

		expect( unpack( packRGB9E5( - 1, NaN, 0.5 ) ) ).toEqual( [ 0, 0, 0.5 ] );
		expect( unpack( packRGB9E5( Infinity, 1e9, 0 ) ) ).toEqual( [ 65408, 65408, 0 ] );
		expect( packRGB9E5( 1e-12, 0, 0 ) ).toBe( 0 );

	} );

	it( 'keeps three alphas and the marks apart', () => {

		const w = packVertexAlphas( 0, 0.5, 1 );
		expect( alphasOf( w )[ 0 ] ).toBe( 0 );
		expect( alphasOf( w )[ 1 ] ).toBeCloseTo( 0.5, 3 );
		expect( alphasOf( w )[ 2 ] ).toBe( 1 );
		expect( w >= VERTEX_COLOR_SET ).toBe( true );
		expect( packVertexAlphas( 1, 1, 1, true ) - packVertexAlphas( 1, 1, 1 ) ).toBe( VERTEX_COLOR_UNLIT );
		expect( packVertexAlphas( 1, 1, 1, true ) ).toBeLessThan( 2 ** 32 );

	} );

} );

describe( 'which meshes have vertex colours', () => {

	it( 'needs the material to ask and a colour other than 1', () => {

		expect( vertexColorsOf( coloured( [ 1, 0, 0, 1, 1, 1, 1, 1, 1 ] ) ) ).not.toBeNull();
		expect( vertexColorsOf( coloured( [ 1, 1, 1, 1, 1, 1, 1, 1, 1 ] ) ) ).toBeNull();
		expect( vertexColorsOf( coloured( [ 1, 0, 0, 1, 1, 1, 1, 1, 1 ], 3, new MeshStandardMaterial() ) ) ).toBeNull();
		expect( vertexColorsOf( new Mesh( new PlaneGeometry(), new MeshStandardMaterial( { vertexColors: true } ) ) ) ).toBeNull();
		// White, one vertex see-through.
		expect( vertexColorsOf( coloured( [ 1, 1, 1, 1, 1, 1, 1, 0.5, 1, 1, 1, 1 ], 4 ) ) ).not.toBeNull();

	} );

	it( 'sees an attribute edited since', () => {

		const mesh = coloured( [ 1, 1, 1, 1, 1, 1, 1, 1, 1 ] );
		expect( vertexColorsOf( mesh ) ).toBeNull();
		mesh.geometry.attributes.color.setX( 1, 0.5 );
		mesh.geometry.attributes.color.needsUpdate = true;
		expect( vertexColorsOf( mesh ) ).not.toBeNull();

	} );

	it( 'blends a transparent material only where some vertex is see-through', () => {

		const clear = coloured( [ 1, 0, 0, 1, 0, 1, 0, 0.5, 0, 0, 1, 1 ], 4, new MeshStandardMaterial( { vertexColors: true, transparent: true } ) );
		expect( deriveAlphaMode( clear.material ) ).toBe( 0 );
		expect( noteVertexAlpha( clear ) ).toBe( true );
		expect( hasVertexAlpha( clear.material ) ).toBe( true );
		expect( deriveAlphaMode( clear.material ) ).toBe( 2 );

		const solid = coloured( [ 1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1 ], 4, new MeshStandardMaterial( { vertexColors: true, transparent: true } ) );
		expect( noteVertexAlpha( solid ) ).toBe( false );
		expect( deriveAlphaMode( solid.material ) ).toBe( 0 );

		// Without the flag three.js draws it opaque.
		const opaque = coloured( [ 1, 0, 0, 1, 0, 1, 0, 0.5, 0, 0, 1, 1 ], 4 );
		noteVertexAlpha( opaque );
		expect( deriveAlphaMode( opaque.material ) ).toBe( 0 );

	} );

	it( 'gives a shared material its blend whichever mesh brings the see-through vertices', () => {

		const material = new MeshStandardMaterial( { vertexColors: true, transparent: true } );
		const extractor = new GeometryExtractor();
		const first = coloured( [ 1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1 ], 4, material );
		first.add( coloured( [ 1, 0, 0, 1, 0, 1, 0, 0.2, 0, 0, 1, 1 ], 4, material ) );
		first.updateMatrixWorld( true );
		const { materials, vertexColors } = extractor.extract( first );
		expect( materials ).toHaveLength( 1 );
		expect( materials[ 0 ].alphaMode ).toBe( 2 );
		expect( vertexColors.map( ( c ) => [ c.start, c.count, c.flips ] ) ).toEqual( [[ 0, 1, [ false ]], [ 1, 1, [ false ]]] );

	} );

} );

describe( 'writeVertexColors', () => {

	afterEach( () => setWorkingMatrix( null ) );

	// Six vertices, two triangles, a grey a vertex: 0, 1/8 … 5/8.
	const greys = () => coloured( Array.from( { length: 18 }, ( _, i ) => Math.floor( i / 3 ) / 8 ) );
	const corners = ( row ) => row.slice( 0, 3 ).map( ( p ) => unpack( p )[ 0 ] * 8 );

	it( 'follows the index, the tree\'s order and the swapped corners of a mirrored bake', () => {

		const mesh = greys();
		mesh.geometry.setIndex( [ 5, 4, 3, 0, 1, 2 ] );
		const rows = written( [ { mesh, meshIndex: 7, start: 10, count: 2, flips: [ false ] } ], { 7: Uint32Array.of( 1, 0 ) } );
		expect( corners( rows.get( 10 ) ) ).toEqual( [ 0, 1, 2 ] );
		expect( corners( rows.get( 11 ) ) ).toEqual( [ 5, 4, 3 ] );
		const flipped = written( [ { mesh, meshIndex: 7, start: 0, count: 2, flips: [ true ] } ] );
		expect( corners( flipped.get( 0 ) ) ).toEqual( [ 5, 3, 4 ] );

	} );

	it( 'repeats a mesh\'s colours for each copy baked, each with its own winding', () => {

		const rows = written( [ { mesh: greys(), meshIndex: 0, start: 0, count: 4, flips: [ false, true ] } ], { 0: Uint32Array.of( 3, 0, 1, 2 ) } );
		expect( corners( rows.get( 0 ) ) ).toEqual( [ 3, 5, 4 ] );
		expect( corners( rows.get( 1 ) ) ).toEqual( [ 0, 1, 2 ] );
		expect( corners( rows.get( 2 ) ) ).toEqual( [ 3, 4, 5 ] );
		expect( corners( rows.get( 3 ) ) ).toEqual( [ 0, 2, 1 ] );

	} );

	it( 'marks an unlit material\'s, keeps alphas, and clears a mesh whose colours were switched off', () => {

		const unlit = coloured( [ 1, 0, 0, 0.25, 0, 1, 0, 0.5, 0, 0, 1, 1 ], 4, new MeshBasicMaterial( { vertexColors: true } ) );
		const row = written( [ { mesh: unlit, meshIndex: 0, start: 0, count: 1, flips: [ false ] } ] ).get( 0 );
		expect( ( row[ 3 ] >>> 30 ) & 1 ).toBe( 1 );
		alphasOf( row[ 3 ] ).forEach( ( a, i ) => expect( a ).toBeCloseTo( [ 0.25, 0.5, 1 ][ i ], 2 ) );

		const mesh = greys();
		mesh.material.vertexColors = false;
		expect( written( [ { mesh, meshIndex: 0, start: 0, count: 2, flips: [ false ] } ] ).get( 1 ) ).toEqual( [ 0, 0, 0, 0 ] );

	} );

	it( 'converts them into the working space', () => {

		// Red and green swapped.
		setWorkingMatrix( [ 0, 1, 0, 1, 0, 0, 0, 0, 1 ], 'swapped' );
		const mesh = coloured( [ 1, 0, 0, 1, 0, 0, 1, 0, 0 ] );
		expect( unpack( written( [ { mesh, meshIndex: 0, start: 0, count: 1, flips: [ false ] } ] ).get( 0 )[ 0 ] ) ).toEqual( [ 0, 1, 0 ] );

	} );

	it( 'crosses its own slices without a gap', () => {

		const triangles = 65536 + 3;
		const mesh = coloured( new Float32Array( triangles * 9 ).map( ( _, i ) => ( Math.floor( i / 9 ) % 256 ) / 256 ) );
		const rows = written( [ { mesh, meshIndex: 0, start: 5, count: triangles, flips: [ false ] } ] );
		expect( rows.size ).toBe( triangles );
		for ( const t of [ 0, 65535, 65536, triangles - 1 ] ) expect( unpack( rows.get( 5 + t )[ 0 ] )[ 0 ] ).toBeCloseTo( ( t % 256 ) / 256, 2 );

	} );

} );

describe( 'packUnitAttribute', () => {

	it( 'leaves an interleaved attribute as it is: its array is every attribute\'s', () => {

		// position, normal: within ±1, as a small model's are.
		const buffer = new InterleavedBuffer( new Float32Array( [ 0.1, 0.2, 0.3, 0, 0, 1, 0.4, 0.5, 0.6, 0, 1, 0, 0.7, 0.8, 0.9, 1, 0, 0 ] ), 6 );
		const geometry = new BufferGeometry();
		geometry.setAttribute( 'position', new InterleavedBufferAttribute( buffer, 3, 0 ) );
		geometry.setAttribute( 'normal', new InterleavedBufferAttribute( buffer, 3, 3 ) );
		packUnitAttribute( geometry, 'normal' );
		const { normal } = geometry.attributes;
		expect( normal.count ).toBe( 3 );
		expect( [ 0, 1, 2 ].map( ( i ) => [ normal.getX( i ), normal.getY( i ), normal.getZ( i ) ] ) ).toEqual( [[ 0, 0, 1 ], [ 0, 1, 0 ], [ 1, 0, 0 ]] );

	} );

} );
