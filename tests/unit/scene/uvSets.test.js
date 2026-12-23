import { describe, it, expect } from 'vitest';
import { BufferAttribute, BufferGeometry, DataTexture, Float32BufferAttribute, Group, InterleavedBuffer, InterleavedBufferAttribute, Mesh, MeshStandardMaterial, MeshPhysicalMaterial } from 'three';
import { GeometryExtractor } from '@/core/scene/GeometryExtractor.js';
import { IssueLog } from '@/core/EngineIssues.js';
import { TRIANGLE_DATA_LAYOUT as L } from '@/core/scene/BufferLayout.js';

const SETS = { uv: [ 0, 0, 1, 0, 0, 1 ], uv1: [ 0.5, 0.5, 0.75, 0.5, 0.5, 0.75 ], uv2: [ 0, 0, 2, 0, 0, 2 ] };

function triangle( sets = SETS ) {

	const geometry = new BufferGeometry();
	geometry.setAttribute( 'position', new Float32BufferAttribute( [ 0, 0, 0, 1, 0, 0, 0, 1, 0 ], 3 ) );
	for ( const [ name, values ] of Object.entries( sets ) ) geometry.setAttribute( name, new Float32BufferAttribute( values, 2 ) );
	return geometry;

}

const onSet = ( channel ) => Object.assign( new DataTexture( new Uint8Array( 4 ), 1, 1 ), { channel } );

/** The texture coordinates each mesh's one triangle keeps, and what was said. */
function extract( ...meshes ) {

	const issues = new IssueLog();
	const { triangleData } = new GeometryExtractor( { issues } ).extract( new Group().add( ...meshes ) );
	const lanes = triangleData.single ?? triangleData;
	const f = new Float32Array( lanes.buffer, lanes.byteOffset, lanes.length );
	return {
		uvs: meshes.map( ( _, t ) => [ 0, 1, 2, 3 ].map( ( k ) => f[ t * L.FLOATS_PER_TRIANGLE + L.UV_AB_OFFSET + k ] ).concat( [ 0, 1 ].map( ( k ) => f[ t * L.FLOATS_PER_TRIANGLE + L.UV_C_OFFSET + k ] ) ) ),
		said: issues.list.map( ( i ) => i.message ),
	};

}

describe( 'a texture on another set of texture coordinates (glTF texCoord, three.js channel)', () => {

	it( 'takes the set the colour map reads', () => {

		const { uvs, said } = extract( new Mesh( triangle(), new MeshStandardMaterial( { map: onSet( 1 ), normalMap: onSet( 1 ) } ) ) );
		expect( uvs ).toEqual( [ SETS.uv1 ] );
		expect( said ).toEqual( [] );

	} );

	it( 'takes another map\'s without a colour map, and the first set without textures', () => {

		expect( extract( new Mesh( triangle(), new MeshPhysicalMaterial( { transmissionMap: onSet( 2 ) } ) ) ).uvs ).toEqual( [ SETS.uv2 ] );
		expect( extract( new Mesh( triangle(), new MeshStandardMaterial() ) ).uvs ).toEqual( [ SETS.uv ] );

	} );

	it( 'takes the colour map\'s even where the others are on a lower set, then the emission map\'s', () => {

		const { uvs } = extract(
			new Mesh( triangle(), new MeshStandardMaterial( { map: onSet( 1 ), normalMap: onSet( 0 ), emissiveMap: onSet( 0 ) } ) ),
			new Mesh( triangle(), new MeshStandardMaterial( { normalMap: onSet( 1 ), emissiveMap: onSet( 0 ) } ) ) );
		expect( uvs ).toEqual( [ SETS.uv1, SETS.uv ] );

	} );

	it( 'reads sets stored as whole numbers or interleaved', () => {

		const whole = triangle( { uv: SETS.uv } ), interleaved = triangle( { uv: SETS.uv } );
		whole.setAttribute( 'uv1', new BufferAttribute( new Uint16Array( [ 0, 0, 65535, 0, 0, 65535 ] ), 2, true ) );
		interleaved.setAttribute( 'uv1', new InterleavedBufferAttribute( new InterleavedBuffer( new Float32Array( [ 9, 0.5, 0.5, 9, 0.75, 0.5, 9, 0.5, 0.75 ] ), 3 ), 2, 1 ) );
		const on1 = () => new MeshStandardMaterial( { map: onSet( 1 ) } );
		expect( extract( new Mesh( whole, on1() ), new Mesh( interleaved, on1() ) ).uvs ).toEqual( [ SETS.uv, SETS.uv1 ] );

	} );

	it( 'keeps a set for copies that share their triangles', () => {

		const geometry = triangle(), on1 = new MeshStandardMaterial( { map: onSet( 1 ) } ), on0 = new MeshStandardMaterial( { map: onSet( 0 ) } );
		const meshes = [ on1, on1, on0, on0 ].map( ( m, x ) => {

			const mesh = new Mesh( geometry, m );
			mesh.position.x = x;
			return mesh;

		} );
		const extractor = new GeometryExtractor();
		const { triangleData } = extractor.extract( new Group().add( ...meshes ) );
		const lanes = triangleData.single ?? triangleData;
		const f = new Float32Array( lanes.buffer, lanes.byteOffset, lanes.length );
		// Two copies a material on one triangle each.
		expect( extractor.expandedTriangleCount ).toBe( 4 );
		expect( [ 0, 1 ].map( ( t ) => f[ t * L.FLOATS_PER_TRIANGLE + L.UV_AB_OFFSET ] ) ).toEqual( [ 0.5, 0 ] );

	} );

	it( 'keeps both sets of one geometry shown with two materials', () => {

		const geometry = triangle();
		const { uvs } = extract( new Mesh( geometry, new MeshStandardMaterial( { map: onSet( 0 ) } ) ), new Mesh( geometry, new MeshStandardMaterial( { map: onSet( 1 ) } ) ) );
		expect( uvs ).toEqual( [ SETS.uv, SETS.uv1 ] );

	} );

	it( 'takes the first set of a mesh that has no other', () => {

		expect( extract( new Mesh( triangle( { uv: SETS.uv2 } ), new MeshStandardMaterial( { map: onSet( 1 ) } ) ) ).uvs ).toEqual( [ SETS.uv2 ] );

	} );

	it( 'says which maps are read on the colour map\'s, once, and only where the sets differ', () => {

		const mixed = new MeshStandardMaterial( { name: 'paint', map: onSet( 0 ), normalMap: onSet( 1 ), roughnessMap: onSet( 1 ), metalnessMap: onSet( 0 ) } );
		const { uvs, said } = extract( new Mesh( triangle(), mixed ), new Mesh( triangle(), mixed ) );
		expect( uvs[ 0 ] ).toEqual( SETS.uv );
		expect( said ).toEqual( [ '"paint": normalMap, roughnessMap on other texture coordinates than the rest, read on the same' ] );
		// One extractor serves every build of an app's scene.
		const issues = new IssueLog(), extractor = new GeometryExtractor( { issues } );
		for ( let i = 0; i < 2; i ++ ) extractor.extract( new Group().add( new Mesh( triangle(), mixed ) ) );
		expect( issues.list.map( ( issue ) => issue.count ?? 1 ) ).toEqual( [ 1 ] );
		// Exporters copy a set.
		expect( extract( new Mesh( triangle( { uv: SETS.uv, uv1: SETS.uv } ), mixed.clone() ) ).said ).toEqual( [] );

	} );

} );
