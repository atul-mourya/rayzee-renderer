import { describe, it, expect } from 'vitest';
import { BufferGeometry, Float32BufferAttribute, Group, Mesh, MeshStandardMaterial } from 'three';
import { MeshBasicNodeMaterial, MeshLambertNodeMaterial, MeshPhongNodeMaterial, MeshPhysicalNodeMaterial, MeshStandardNodeMaterial, MeshToonNodeMaterial } from 'three/webgpu';
import { GeometryExtractor, deriveAlphaMode } from '@/core/scene/GeometryExtractor.js';
import { TRIANGLE_DATA_LAYOUT as L, unpackNormalOct } from '@/core/scene/BufferLayout.js';

describe( 'three.js materials', () => {

	it( 'read a node material (three/webgpu) as the material it stands for', () => {

		const extractor = new GeometryExtractor();
		const kinds = [ MeshPhysicalNodeMaterial, MeshStandardNodeMaterial, MeshPhongNodeMaterial, MeshLambertNodeMaterial, MeshBasicNodeMaterial, MeshToonNodeMaterial ]
			.map( ( Material ) => extractor.getMaterialType( new Material() ) );
		expect( kinds ).toEqual( [ 'physical', 'standard', 'phong', 'lambert', 'basic', 'toon' ] );

		// Unlit: its colour is emission, as for MeshBasicMaterial.
		const unlit = new MeshBasicNodeMaterial( { color: 0xff8000 } );
		const packed = extractor.createMaterialObject( unlit );
		expect( packed.emissive.getHex() ).toBe( 0xff8000 );
		expect( packed.color.getHex() ).toBe( 0 );

		// Phong: shininess and specular as for MeshPhongMaterial.
		const shiny = extractor.createMaterialObject( new MeshPhongNodeMaterial( { shininess: 1000 } ) );
		expect( shiny.roughness ).toBeLessThan( 0.25 );

	} );

	it( 'see through a hashed-alpha material as three.js does', () => {

		expect( deriveAlphaMode( new MeshStandardMaterial( { alphaHash: true } ) ) ).toBe( 2 );
		expect( deriveAlphaMode( new MeshStandardMaterial( { alphaHash: true, alphaTest: 0.5 } ) ) ).toBe( 1 );
		expect( deriveAlphaMode( new MeshStandardMaterial() ) ).toBe( 0 );

	} );

	it( 'shade a flatShading material with each face\'s own normal', () => {

		// Two faces folded along x = 0, their shared corners given the averaged (smooth) normal.
		const geometry = new BufferGeometry();
		geometry.setAttribute( 'position', new Float32BufferAttribute( [ 0, 0, 0, 1, 0, 1, 0, 1, 0, - 1, 0, 1 ], 3 ) );
		geometry.setIndex( [ 0, 1, 2, 0, 2, 3 ] );
		geometry.computeVertexNormals();
		const normals = ( flatShading ) => {

			const data = new GeometryExtractor().extract( new Group().add( new Mesh( geometry, new MeshStandardMaterial( { flatShading } ) ) ) ).triangleData;
			const u = data.single ?? data;
			return [ 0, 1 ].map( ( t ) => [ L.NORMAL_A_PACKED_OFFSET, L.NORMAL_B_PACKED_OFFSET, L.NORMAL_C_PACKED_OFFSET ]
				.map( ( slot ) => unpackNormalOct( u[ t * L.FLOATS_PER_TRIANGLE + slot ], [] ).map( ( v ) => Math.round( v * 1000 ) / 1000 ) ) );

		};

		expect( normals( true ) ).toEqual( [ Array( 3 ).fill( [ - 0.707, 0, 0.707 ] ), Array( 3 ).fill( [ 0.707, 0, 0.707 ] ) ] );
		expect( normals( false )[ 0 ][ 0 ] ).toEqual( [ 0, 0, 1 ] ); // the fold's corners, smooth

	} );

} );
