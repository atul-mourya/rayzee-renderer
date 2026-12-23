import { describe, it, expect } from 'vitest';
import {
	Bone, BoxGeometry, CylinderGeometry, Float32BufferAttribute, Group, InterleavedBuffer, InterleavedBufferAttribute, Int16BufferAttribute, Matrix3,
	Mesh, MeshStandardMaterial, Skeleton, SkinnedMesh, SphereGeometry, Uint16BufferAttribute, Uint8BufferAttribute, Vector3,
} from 'three';
import { poseVertices, posedAttributes, splitBySurface } from '@/core/scene/MeshPose.js';
import { GeometryExtractor } from '@/core/scene/GeometryExtractor.js';
import { TRIANGLE_DATA_LAYOUT as L, unpackNormalOct } from '@/core/scene/BufferLayout.js';

const random = ( seed => () => ( seed = ( seed * 16807 ) % 2147483647 ) / 2147483647 )( 7 );
const near = ( got, want, digits = 5 ) => got.forEach( ( v, i ) => expect( v, `[${i}]` ).toBeCloseTo( want[ i ], digits ) );

/** A bent, twisted, unevenly scaled arm of three bones under a turned parent, with its bones outside the mesh. */
function arm( geometry = new CylinderGeometry( 0.4, 0.4, 3, 16, 12 ) ) {

	const n = geometry.attributes.position.count;
	const index = [], weight = [];
	for ( let i = 0; i < n; i ++ ) {

		const w = [ random(), random(), random(), random() ], sum = w.reduce( ( a, b ) => a + b );
		index.push( 0, 1, 2, i % 3 );
		weight.push( ...w.map( v => v / sum ) );

	}

	geometry.setAttribute( 'skinIndex', new Uint16BufferAttribute( index, 4 ) );
	geometry.setAttribute( 'skinWeight', new Float32BufferAttribute( weight, 4 ) );
	const bones = [ new Bone(), new Bone(), new Bone() ];
	bones[ 0 ].add( bones[ 1 ] );
	bones[ 1 ].add( bones[ 2 ] );
	bones[ 1 ].position.y = bones[ 2 ].position.y = 1;
	const mesh = new SkinnedMesh( geometry, new MeshStandardMaterial() );
	const root = new Group();
	root.add( mesh, bones[ 0 ] );
	root.position.set( 1, 2, 3 );
	root.rotation.set( 0.3, 0.5, 0.1 );
	root.updateMatrixWorld( true );
	mesh.bind( new Skeleton( bones ) );
	bones[ 1 ].rotation.set( 0.4, 0.2, 0.9 );
	bones[ 2 ].rotation.z = - 0.7;
	bones[ 2 ].scale.set( 1, 1.4, 0.8 );
	mesh.position.set( 0.5, 0, 0 );
	root.updateMatrixWorld( true );
	return { mesh, root, bones };

}

/** three.js's own positions, in world space. */
function threes( mesh, world = true ) {

	const out = [], v = new Vector3();
	for ( let i = 0; i < mesh.geometry.attributes.position.count; i ++ ) {

		mesh.getVertexPosition( i, v );
		if ( world ) v.applyMatrix4( mesh.matrixWorld );
		out.push( v.x, v.y, v.z );

	}

	return out;

}

function pose( mesh, world ) {

	const n = mesh.geometry.attributes.position.count * 3;
	const P = new Float32Array( n ), N = new Float32Array( n );
	poseVertices( mesh, P, N, world );
	return { P, N };

}

/** The surface's own normal at each vertex, from two short steps along it posed with it: `at( point )` poses a point. */
function measured( normal, at ) {

	const n = new Vector3( ...normal ), a = new Vector3( n.y, n.z, n.x ).cross( n ).normalize(), b = n.clone().cross( a );
	const h = 1e-3, o = at( new Vector3() );
	return at( a.multiplyScalar( h ) ).sub( o ).cross( at( b.multiplyScalar( h ) ).sub( o ) ).normalize().toArray();

}

describe( 'poseVertices', () => {

	it( 'puts skinned vertices where three.js does, in world space and in the mesh\'s own', () => {

		const { mesh } = arm();
		near( pose( mesh, true ).P, threes( mesh ) );
		near( pose( mesh, false ).P, threes( mesh, false ) );

	} );

	it( 'reads quantised and interleaved attributes as their values', () => {

		const plain = arm( new BoxGeometry( 1, 1, 1, 2, 2, 2 ) ).mesh;
		const g = plain.geometry, count = g.attributes.position.count;
		const want = pose( plain, true );
		g.setAttribute( 'position', new InterleavedBufferAttribute( new InterleavedBuffer( Float32Array.from( { length: count * 5 }, ( _, i ) => ( i % 5 < 3 ? g.attributes.position.array[ ( i / 5 | 0 ) * 3 + i % 5 ] : 9 ) ), 5 ), 3, 0 ) );
		g.setAttribute( 'normal', new Int16BufferAttribute( Int16Array.from( g.attributes.normal.array, v => Math.round( v * 32767 ) ), 3, true ) );
		const got = pose( plain, true );
		near( got.P, want.P );
		near( got.N, want.N, 4 );
		const weights = Uint8Array.from( g.attributes.skinWeight.array, v => Math.round( v * 255 ) );
		g.setAttribute( 'skinWeight', new Uint8BufferAttribute( weights, 4, true ) );
		near( pose( plain, true ).P, threes( plain ) );
		// Rewritten by the host, as three.js is told of it.
		g.attributes.skinWeight.array.fill( 0 );
		for ( let i = 0; i < count; i ++ ) g.attributes.skinWeight.array[ i * 4 + 1 ] = 255;
		g.attributes.skinWeight.needsUpdate = true;
		near( pose( plain, true ).P, threes( plain ) );

	} );

	it( 'blends morph targets, given as offsets or as shapes, then skins them', () => {

		for ( const relative of [ true, false ] ) {

			const geometry = new SphereGeometry( 1, 12, 8 );
			const base = geometry.attributes.position.array;
			geometry.morphTargetsRelative = relative;
			geometry.morphAttributes.position = [ 0.3, - 0.5 ].map( k => new Float32BufferAttribute( base.map( ( v, i ) => ( relative ? 0 : v ) + k * Math.sin( i ) ), 3 ) );
			const { mesh } = arm( geometry );
			mesh.updateMorphTargets();
			mesh.morphTargetInfluences.splice( 0, 2, 0.8, 0.4 );
			near( pose( mesh, true ).P, threes( mesh ) );

		}

	} );

	it( 'turns the normals with the surface, through uneven scales and mirrors', () => {

		const { mesh, root } = arm();
		for ( const scale of [[ 1, 1, 1 ], [ 2, 0.5, 1 ], [ - 1, 1, 1.5 ]] ) {

			root.scale.set( ...scale );
			root.updateMatrixWorld( true );
			const { N } = pose( mesh, true );
			const geometry = mesh.geometry, rest = geometry.attributes.position;
			const mirrored = mesh.matrixWorld.determinant() < 0 ? - 1 : 1;
			for ( let i = 0; i < rest.count; i += 7 ) {

				const p = new Vector3().fromBufferAttribute( rest, i );
				const n = new Vector3().fromBufferAttribute( geometry.attributes.normal, i ).toArray();
				const at = d => mesh.applyBoneTransform( i, p.clone().add( d ) ).applyMatrix4( mesh.matrixWorld );
				near( [ ...N.slice( i * 3, i * 3 + 3 ) ], measured( n, at ).map( v => v * mirrored ), 2 );

			}

		}

		const still = new Mesh( new SphereGeometry(), new MeshStandardMaterial() );
		still.scale.set( 1, 3, - 1 );
		still.updateMatrixWorld();
		const m = new Matrix3().getNormalMatrix( still.matrixWorld ), v = new Vector3();
		const { N } = pose( still, true );
		for ( let i = 0; i < 50; i ++ ) near( [ ...N.slice( i * 3, i * 3 + 3 ) ], v.fromBufferAttribute( still.geometry.attributes.normal, i ).applyMatrix3( m ).normalize().toArray() );

	} );

	it( 'blends the normals a morph target brings, and keeps the others\' as they are', () => {

		const geometry = new BoxGeometry(), base = geometry.attributes.normal.array;
		geometry.morphTargetsRelative = true;
		geometry.morphAttributes.position = [ new Float32BufferAttribute( new Float32Array( base.length ), 3 ) ];
		const mesh = new Mesh( geometry, new MeshStandardMaterial() );
		mesh.morphTargetInfluences[ 0 ] = 0.5;
		near( pose( mesh, true ).N, base );
		geometry.morphAttributes.normal = [ new Float32BufferAttribute( base.map( ( v, i ) => ( i % 3 === 0 ? 2 : 0 ) ), 3 ) ];
		const v = new Vector3();
		near( pose( mesh, true ).N, Array.from( { length: base.length / 3 }, ( _, i ) => v.fromArray( base, i * 3 ).add( new Vector3( 1, 0, 0 ) ).normalize().toArray() ).flat() );

	} );

	it( 'follows three.js where weights fall short of 1, and with a detached bind', () => {

		for ( const mode of [ 'attached', 'detached' ] ) {

			const { mesh, root } = arm();
			mesh.bindMode = mode;
			const w = mesh.geometry.attributes.skinWeight;
			for ( let i = 0; i < w.count; i += 2 ) w.setXYZW( i, ...( i % 4 ? [ 0.2, 0.1, 0, 0 ] : [ 0, 0, 0, 0 ] ) );
			root.updateMatrixWorld( true );
			near( pose( mesh, true ).P, threes( mesh ) );
			near( pose( mesh, false ).P, threes( mesh, false ) );

		}

	} );

	it( 'gives finite normals where a bone is flattened or scaled to nothing', () => {

		const { mesh, bones, root } = arm();
		for ( const s of [[ 0, 1, 1 ], [ 0, 0, 0 ]] ) {

			for ( const b of bones ) b.scale.set( ...s );
			root.updateMatrixWorld( true );
			expect( pose( mesh, true ).N.every( Number.isFinite ) ).toBe( true );

		}

	} );

} );

describe( 'posedAttributes', () => {

	it( 'is null where the geometry is the pose', () => {

		const mesh = new Mesh( new BoxGeometry(), new MeshStandardMaterial() );
		expect( posedAttributes( mesh ) ).toBeNull();
		mesh.geometry.morphAttributes.position = [ mesh.geometry.attributes.position.clone() ];
		mesh.updateMorphTargets();
		expect( posedAttributes( mesh ) ).toBeNull();

	} );

	it( 'brings bones outside the mesh up to date', () => {

		const { mesh, bones, root } = arm();
		bones[ 1 ].rotation.z = 0;
		mesh.updateMatrixWorld();
		const got = posedAttributes( mesh ).position.array;
		root.updateMatrixWorld( true );
		near( got, threes( mesh, false ) );

	} );

} );

describe( 'splitBySurface', () => {

	it( 'gives each material the triangles it had, posed as before', () => {

		const { mesh, root } = arm( new BoxGeometry( 1, 1, 1, 2, 2, 2 ) );
		const { geometry } = mesh;
		const base = geometry.attributes.position.array;
		geometry.morphTargetsRelative = true;
		geometry.morphAttributes.position = [ new Float32BufferAttribute( base.map( ( v, i ) => Math.sin( i ) ), 3 ) ];
		geometry.setAttribute( 'uv', new InterleavedBufferAttribute( new InterleavedBuffer( Float32Array.from( { length: base.length }, ( _, i ) => i ), 3 ), 2, 1 ) );
		mesh.updateMorphTargets();
		mesh.morphTargetInfluences[ 0 ] = 0.3;
		mesh.material = [ 'a', 'b', 'c' ].map( ( name ) => new MeshStandardMaterial( { name } ) );
		geometry.clearGroups();
		for ( const g of [[ 0, 24, 1 ], [ 24, 48, 0 ], [ 72, 24, 1 ], [ 96, 24, 7 ], [ 120, 999, 2 ]] ) geometry.addGroup( ...g );

		const at = ( m ) => {

			const P = threes( m ), { index, attributes } = m.geometry;
			return Array.from( index.array, ( v ) => [ ...P.slice( v * 3, v * 3 + 3 ), attributes.uv.getX( v ), attributes.uv.getY( v ) ] );

		};

		const all = at( mesh ), want = { b: [ ...all.slice( 0, 24 ), ...all.slice( 72, 96 ) ], a: all.slice( 24, 72 ), c: all.slice( 120 ) };
		splitBySurface( mesh );
		root.updateMatrixWorld( true );
		const parts = [ mesh, ...mesh.children ];
		expect( parts.map( ( m ) => m.material.name ) ).toEqual( [ 'b', 'a', 'c' ] );
		for ( const part of parts ) {

			expect( part.isSkinnedMesh && part.skeleton === mesh.skeleton && part.geometry.userData.__rayzeeOwned ).toBe( true );
			near( at( part ).flat(), want[ part.material.name ].flat() );

		}

		// A clip writes one mesh's weights.
		mesh.morphTargetInfluences[ 0 ] = 0;
		expect( mesh.children[ 1 ].morphTargetInfluences[ 0 ] ).toBe( 0 );

	} );

	it( 'keeps a mesh that only morphs a plain one', () => {

		const geometry = new BoxGeometry();
		geometry.morphAttributes.position = [ geometry.attributes.position.clone() ];
		const mesh = new Mesh( geometry, Array.from( { length: 6 }, () => new MeshStandardMaterial() ) );
		splitBySurface( mesh );
		expect( mesh.children ).toHaveLength( 5 );
		expect( mesh.children.every( ( m ) => m.isMesh && ! m.isSkinnedMesh && m.geometry.index.count === 6 && m.geometry.attributes.position.count === 4 ) ).toBe( true );

	} );

} );

describe( 'a posed mesh at load', () => {

	/** The stored corners' positions and normals of a mesh's triangles, in triangle order. */
	function stored( extractor, { start, count } ) {

		const records = extractor.getTriangleData(), P = [], N = [];
		for ( let t = start; t < start + count; t ++ ) {

			const u = records.chunkFor( t ), f = new Float32Array( u.buffer, u.byteOffset, u.length ), b = records.baseOf( t );
			for ( const o of [ L.POSITION_A_OFFSET, L.POSITION_B_OFFSET, L.POSITION_C_OFFSET ] ) P.push( f[ b + o ], f[ b + o + 1 ], f[ b + o + 2 ] );
			for ( const o of [ L.NORMAL_A_PACKED_OFFSET, L.NORMAL_B_PACKED_OFFSET, L.NORMAL_C_PACKED_OFFSET ] ) {

				const n = [ 0, 0, 0 ];
				unpackNormalOct( u[ b + o ], n );
				N.push( ...n );

			}


		}

		return { P, N };

	}

	const corners = ( values, index ) => Array.from( index.array ).flatMap( v => [ ...values.slice( v * 3, v * 3 + 3 ) ] );

	it( 'is stored as its skeleton stands, normals with it', () => {

		const { mesh, root } = arm();
		const extractor = new GeometryExtractor();
		const data = extractor.extract( root );
		const got = stored( extractor, data.meshTriangleRanges[ 0 ] ), want = pose( mesh, false );
		near( got.P, corners( want.P, mesh.geometry.index ) );
		near( got.N, corners( want.N, mesh.geometry.index ), 2 );
		near( [ ...mesh.geometry.attributes.position.array.slice( 0, 3 ) ], [ ...new CylinderGeometry( 0.4, 0.4, 3, 16, 12 ).attributes.position.array.slice( 0, 3 ) ] );

	} );

	it( 'has the box-projected uvs it was modelled with', () => {

		const uvs = ( bend ) => {

			const { mesh, root, bones } = arm();
			mesh.geometry.deleteAttribute( 'uv' );
			mesh.geometry.computeBoundingBox();
			if ( ! bend ) for ( const b of bones ) b.rotation.set( 0, 0, 0 ), b.scale.setScalar( 1 );
			else bones[ 0 ].scale.setScalar( 100 );
			root.updateMatrixWorld( true );
			const extractor = new GeometryExtractor();
			const { start, count } = extractor.extract( root ).meshTriangleRanges[ 0 ], records = extractor.getTriangleData();
			return Array.from( { length: count }, ( _, i ) => {

				const u = records.chunkFor( start + i ), f = new Float32Array( u.buffer, u.byteOffset, u.length ), b = records.baseOf( start + i );
				return [ ...f.slice( b + L.UV_AB_OFFSET, b + L.UV_AB_OFFSET + 4 ), ...f.slice( b + L.UV_C_OFFSET, b + L.UV_C_OFFSET + 2 ) ];

			} ).flat();

		};

		const bent = uvs( true );
		expect( new Set( bent ).size ).toBeGreaterThan( 20 );
		expect( bent ).toEqual( uvs( false ) );

	} );

	it( 'is stored with the morph weights the file gives it, and a flat one with its faces\' normals', () => {

		const geometry = new BoxGeometry();
		const base = geometry.attributes.position;
		geometry.morphTargetsRelative = true;
		geometry.morphAttributes.position = [ new Float32BufferAttribute( base.array.map( ( v, i ) => ( i % 3 === 1 && v > 0 ? base.array[ i - 1 ] : 0 ) ), 3 ) ];
		const mesh = new Mesh( geometry, new MeshStandardMaterial( { flatShading: true } ) );
		mesh.morphTargetInfluences[ 0 ] = 0.5;
		const extractor = new GeometryExtractor();
		const { P, N } = stored( extractor, extractor.extract( new Group().add( mesh ) ).meshTriangleRanges[ 0 ] );
		near( P, corners( threes( mesh ), geometry.index ) );
		// The top leans: its faces' normals are no longer straight up.
		expect( N.some( ( v, i ) => i % 3 === 1 && v > 0.5 && v < 0.99 ) ).toBe( true );

	} );

} );
