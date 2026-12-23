import { describe, it, expect, vi } from 'vitest';
import { BoxGeometry, BufferAttribute, Mesh, MeshPhysicalMaterial, Texture } from 'three';
vi.mock( '@/lib/appProxy', () => ( { getApp: () => null } ) );
vi.hoisted( () => {

	globalThis.window ??= {};

} );
import { PolyHavenMaterialLoader } from '@/services/PolyHavenMaterialLoader';
import { MaterialService } from '@/services/MaterialService';

function relief( geometry, scale = 1 ) {

	const material = new MeshPhysicalMaterial( { displacementMap: new Texture() } );
	material.displacementMap.repeat.set( 2, 2 );
	const mesh = new Mesh( geometry, material );
	mesh.scale.setScalar( scale );
	PolyHavenMaterialLoader.fitDisplacement( mesh, material );
	return material.displacementScale / PolyHavenMaterialLoader.RELIEF_OF_TILE;

}

describe( 'PolyHaven relief', () => {

	it( 'sizes a mesh without uvs as the engine projects it: one uv unit its largest extent', () => {

		const box = new BoxGeometry( 4, 2, 1 );
		// Each face of BoxGeometry spans the whole uv square: the 4 × 2 face's tile is 2 wide at repeat 2.
		expect( relief( box ) ).toBeGreaterThan( 0 );
		box.deleteAttribute( 'uv' );
		expect( relief( box ) ).toBeCloseTo( 2, 9 );
		expect( relief( box, 3 ) ).toBeCloseTo( 6, 9 );

	} );

	it( 'measures the set of texture coordinates the old material read, which the new one takes', () => {

		const box = new BoxGeometry( 2, 2, 2 );
		const size = relief( box );
		box.setAttribute( 'uv1', new BufferAttribute( box.attributes.uv.array.map( ( v ) => v * 4 ), 2 ) );
		const old = new MeshPhysicalMaterial( { emissiveMap: Object.assign( new Texture(), { channel: 1 } ) } );
		const fresh = new MeshPhysicalMaterial( { map: new Texture(), displacementMap: new Texture() } );
		fresh.displacementMap.repeat.set( 2, 2 );
		const mesh = new Mesh( box, old );
		MaterialService.replaceMaterial( mesh, old, fresh );
		expect( [ mesh.material, fresh.map.channel, fresh.displacementMap.channel ] ).toEqual( [ fresh, 1, 1 ] );
		PolyHavenMaterialLoader.fitDisplacement( mesh, fresh );
		expect( fresh.displacementScale / PolyHavenMaterialLoader.RELIEF_OF_TILE ).toBeCloseTo( size / 4, 9 );

	} );

} );
