import { describe, it, expect, vi } from 'vitest';
import { BufferAttribute, BufferGeometry, Mesh, Scene } from 'three';
import { OutlineHelper } from '@/core/viewer/overlays/OutlineHelper.js';
import { ViewCamera } from '@/core/scene/ViewCamera.js';

const renderer = () => ( { autoClear: true, setRenderTarget: vi.fn(), render: vi.fn() } );

describe( 'OutlineHelper', () => {

	it( 'rebuilds for a camera turned orthographic, keeping what is selected', () => {

		const camera = new ViewCamera( 60, 1, 0.1, 100 );
		const helper = new OutlineHelper( new Scene(), camera );
		const selected = new Mesh();
		helper.setSelectedObjects( [ selected ] );
		const built = helper._outlineNode;

		camera.orthographic = true;
		helper.render( renderer() );

		expect( helper._outlineNode ).not.toBe( built );
		expect( helper._outlineNode.selectedObjects ).toEqual( [ selected ] );
		expect( helper.visible ).toBe( true );

		const rebuilt = helper._outlineNode;
		helper.render( renderer() );
		expect( helper._outlineNode ).toBe( rebuilt );

	} );

	describe( 'a mesh with a shape a frame', () => {

		const cloth = ( shapes ) => {

			const geometry = new BufferGeometry().setAttribute( 'position', new BufferAttribute( new Float32Array( 9 ), 3 ) );
			geometry.morphTargetsRelative = true;
			geometry.morphAttributes.position = Array.from( { length: shapes }, ( _, i ) => new BufferAttribute( new Float32Array( 9 ).fill( i + 1 ), 3 ) );
			geometry.computeBoundingSphere();
			return new Mesh( geometry );

		};

		// What a mesh is drawn from: the outline's passes run inside the quad's render.
		const drawn = ( helper, meshes ) => {

			const seen = [];
			helper._quad.render = () => meshes.forEach( ( { geometry } ) => seen.push( { geometry, y: geometry.attributes.position.array[ 1 ], version: geometry.attributes.position.version, morphs: geometry.morphAttributes.position?.length ?? 0 } ) );
			helper.render( renderer() );
			return seen;

		};

		it( 'is drawn from a copy in its pose, selected or not, and gets its own geometry back', () => {

			const scene = new Scene(), long = cloth( 300 ), face = cloth( 52 ), helper = new OutlineHelper( scene, new ViewCamera( 60, 1, 0.1, 100 ) );
			scene.add( long, face );
			const own = long.geometry;
			helper.setSelectedObjects( [ face ] );

			long.morphTargetInfluences[ 9 ] = 0.5;
			const [ a, b ] = drawn( helper, [ long, face ] );
			expect( [ a.y, a.morphs, b.morphs ] ).toEqual( [ 5, 0, 52 ] );
			expect( a.geometry.boundingSphere ).toBe( own.boundingSphere );
			expect( long.geometry ).toBe( own );

			// The same pose is not uploaded again; a new one is, in the same buffer.
			const [ again ] = drawn( helper, [ long ] );
			expect( [ again.geometry, again.version ] ).toEqual( [ a.geometry, a.version ] );
			long.morphTargetInfluences.fill( 0 );
			const [ flat ] = drawn( helper, [ long ] );
			expect( [ flat.geometry, flat.y ] ).toEqual( [ a.geometry, 0 ] );
			expect( flat.version ).toBeGreaterThan( a.version );

		} );

		it( 'gets it back when drawing fails, and the copy is freed with the selection', () => {

			const scene = new Scene(), long = cloth( 300 ), helper = new OutlineHelper( scene, new ViewCamera( 60, 1, 0.1, 100 ) );
			scene.add( long );
			const own = long.geometry, freed = vi.fn();
			helper.setSelectedObjects( [ long ] );
			drawn( helper, [ long ] )[ 0 ].geometry.addEventListener( 'dispose', freed );
			helper._quad.render = () => {

				throw new Error( 'lost' );

			};

			expect( () => helper.render( renderer() ) ).toThrow( 'lost' );
			expect( long.geometry ).toBe( own );

			helper.setSelectedObjects( [ long ] );
			expect( freed ).not.toHaveBeenCalled();
			helper.setSelectedObjects( [] );
			expect( freed ).toHaveBeenCalledOnce();

		} );

	} );

} );
