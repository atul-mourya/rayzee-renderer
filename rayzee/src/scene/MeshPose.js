/**
 * Where a skinned or morphed mesh's vertices and normals are in its current pose, on the CPU: at load (GeometryExtractor)
 * and for each frame of a clip (AnimationManager). Positions are three.js's `getVertexPosition`; normals turn with them.
 * Also its split into one mesh a material (AssetLoader), which has to keep what bends it.
 */

import { BufferAttribute, BufferGeometry, Matrix4, Mesh, SkinnedMesh } from 'three';

const _toMesh = new Matrix4();
const _bone = new Matrix4();
const _decoded = new WeakMap();
const READ = [ 'getX', 'getY', 'getZ', 'getW' ];

/** An attribute's values as a plain array of `size` a vertex, decoded once where it is quantised or interleaved. */
function valuesOf( attribute, size ) {

	const plain = ! attribute.isInterleavedBufferAttribute && ! attribute.isFloat16BufferAttribute && attribute.itemSize === size
		&& ( attribute.array instanceof Float32Array || ! attribute.normalized );
	if ( plain ) return attribute.array;
	const source = attribute.data ?? attribute;
	const known = _decoded.get( attribute );
	if ( known && known.version === source.version ) return known.values;
	const values = new Float32Array( attribute.count * size );
	for ( let i = 0; i < attribute.count; i ++ ) for ( let c = 0; c < size; c ++ ) values[ i * size + c ] = attribute[ READ[ c ] ]( i );
	_decoded.set( attribute, { version: source.version, values } );
	return values;

}

/** `base` plus the weighted morph targets, into `out`: absolute targets are blended as offsets from the base. */
function morph( base, targets, weights, relative, out ) {

	out.set( base );
	if ( ! targets || ! weights ) return;
	for ( let t = 0; t < targets.length; t ++ ) {

		const w = weights[ t ];
		if ( ! w ) continue;
		const target = valuesOf( targets[ t ], 3 );
		if ( relative ) for ( let i = 0; i < out.length; i ++ ) out[ i ] += w * target[ i ];
		else for ( let i = 0; i < out.length; i ++ ) out[ i ] += w * ( target[ i ] - base[ i ] );

	}

}

/** Normals through the cofactors of `m`'s 3×3: its inverse transpose up to a scale, and defined where it is flat. */
function turn( N, i, a, b, c, d, e, f, g, h, k ) {

	const x = N[ i ], y = N[ i + 1 ], z = N[ i + 2 ];
	const nx = ( e * k - f * h ) * x + ( c * h - b * k ) * y + ( b * f - c * e ) * z;
	const ny = ( f * g - d * k ) * x + ( a * k - c * g ) * y + ( c * d - a * f ) * z;
	const nz = ( d * h - e * g ) * x + ( b * g - a * h ) * y + ( a * e - b * d ) * z;
	// Cofactors of a mirror point the other way from its inverse transpose.
	const side = a * ( e * k - f * h ) - b * ( d * k - f * g ) + c * ( d * h - e * g ) < 0 ? - 1 : 1;
	const l = side / ( Math.sqrt( nx * nx + ny * ny + nz * nz ) || 1 );
	N[ i ] = nx * l;
	N[ i + 1 ] = ny * l;
	N[ i + 2 ] = nz * l;

}

/**
 * The mesh's posed vertices, and normals of length 1. World matrices (the mesh's and its bones') must be current.
 *
 * @param {import('three').Mesh} mesh
 * @param {Float32Array} P - written: 3 floats a vertex
 * @param {Float32Array|null} N - written likewise, or null where nothing reads them
 * @param {boolean} [world=true] - world space, else the mesh's own
 */
export function poseVertices( mesh, P, N, world = true ) {

	const { attributes, morphAttributes, morphTargetsRelative } = mesh.geometry;
	const weights = mesh.morphTargetInfluences;
	morph( valuesOf( attributes.position, 3 ), morphAttributes.position, weights, morphTargetsRelative, P );
	if ( N ) morph( valuesOf( attributes.normal, 3 ), morphAttributes.normal, weights, morphTargetsRelative, N );

	const skeleton = mesh.isSkinnedMesh ? mesh.skeleton : null;
	if ( ! skeleton ) {

		const m = world ? mesh.matrixWorld.elements : _bone.identity().elements;
		for ( let i = 0; i < P.length; i += 3 ) {

			const x = P[ i ], y = P[ i + 1 ], z = P[ i + 2 ];
			P[ i ] = m[ 0 ] * x + m[ 4 ] * y + m[ 8 ] * z + m[ 12 ];
			P[ i + 1 ] = m[ 1 ] * x + m[ 5 ] * y + m[ 9 ] * z + m[ 13 ];
			P[ i + 2 ] = m[ 2 ] * x + m[ 6 ] * y + m[ 10 ] * z + m[ 14 ];
			if ( N ) turn( N, i, m[ 0 ], m[ 1 ], m[ 2 ], m[ 4 ], m[ 5 ], m[ 6 ], m[ 8 ], m[ 9 ], m[ 10 ] );

		}

		return;

	}

	// Each bone's whole path once a pose: three.js multiplies the matrices again for every vertex.
	const { bones, boneInverses } = skeleton;
	const palette = new Float64Array( bones.length * 12 );
	_toMesh.copy( mesh.bindMatrixInverse );
	if ( world ) _toMesh.premultiply( mesh.matrixWorld );
	for ( let b = 0; b < bones.length; b ++ ) {

		if ( ! bones[ b ] ) continue;
		const e = _bone.multiplyMatrices( _toMesh, bones[ b ].matrixWorld ).multiply( boneInverses[ b ] ).multiply( mesh.bindMatrix ).elements;
		for ( let c = 0; c < 4; c ++ ) for ( let r = 0; r < 3; r ++ ) palette[ b * 12 + c * 3 + r ] = e[ c * 4 + r ];

	}

	const joints = valuesOf( attributes.skinIndex, 4 ), shares = valuesOf( attributes.skinWeight, 4 );
	const m = new Float64Array( 12 );
	const { 12: tx, 13: ty, 14: tz } = _toMesh.elements;
	for ( let v = 0, i = 0; i < P.length; v += 4, i += 3 ) {

		m.fill( 0 );
		let rest = 1;
		for ( let j = 0; j < 4; j ++ ) {

			const w = shares[ v + j ];
			if ( w === 0 ) continue;
			rest -= w;
			const o = joints[ v + j ] * 12;
			for ( let k = 0; k < 12; k ++ ) m[ k ] += w * palette[ o + k ];

		}

		// Weights short of 1 scale the bones' part alone, not the way back to the mesh.
		const x = P[ i ], y = P[ i + 1 ], z = P[ i + 2 ];
		P[ i ] = m[ 0 ] * x + m[ 3 ] * y + m[ 6 ] * z + m[ 9 ] + rest * tx;
		P[ i + 1 ] = m[ 1 ] * x + m[ 4 ] * y + m[ 7 ] * z + m[ 10 ] + rest * ty;
		P[ i + 2 ] = m[ 2 ] * x + m[ 5 ] * y + m[ 8 ] * z + m[ 11 ] + rest * tz;
		if ( N ) turn( N, i, m[ 0 ], m[ 1 ], m[ 2 ], m[ 3 ], m[ 4 ], m[ 5 ], m[ 6 ], m[ 7 ], m[ 8 ] );

	}

}

/**
 * The attributes a skinned or morphed mesh is drawn from in the pose it is in, in its own space; null where that pose is
 * its geometry as it stands. Its bones' world matrices are brought up to date.
 *
 * @param {import('three').Mesh} mesh - its own world matrix current
 * @param {boolean} [withNormals=true]
 * @returns {{ position: BufferAttribute, normal: ?BufferAttribute, modelled: Float32Array }|null} `modelled`: the positions
 *   it was modelled at
 */
export function posedAttributes( mesh, withNormals = true ) {

	const skinned = mesh.isSkinnedMesh && mesh.skeleton && mesh.geometry.attributes.skinIndex && mesh.geometry.attributes.skinWeight;
	if ( ! skinned && ! ( mesh.geometry.morphAttributes.position && mesh.morphTargetInfluences?.some( ( w ) => w !== 0 ) ) ) return null;
	if ( skinned ) for ( const bone of mesh.skeleton.bones ) bone?.updateWorldMatrix( true, false );
	const { position } = mesh.geometry.attributes;
	const P = new Float32Array( position.count * 3 ), N = withNormals ? new Float32Array( position.count * 3 ) : null;
	poseVertices( mesh, P, N, false );
	return { position: new BufferAttribute( P, 3 ), normal: N && new BufferAttribute( N, 3 ), modelled: valuesOf( position, 3 ) };

}

/** `attribute` at `vertices` alone, bit for bit. */
function picked( attribute, vertices ) {

	const { itemSize, normalized } = attribute;
	const { array, stride = itemSize } = attribute.data ?? attribute, offset = attribute.offset ?? 0;
	const out = new array.constructor( vertices.length * itemSize );
	for ( let i = 0; i < vertices.length; i ++ ) for ( let c = 0; c < itemSize; c ++ ) out[ i * itemSize + c ] = array[ vertices[ i ] * stride + offset + c ];
	return new ( attribute.isInterleavedBufferAttribute ? BufferAttribute : attribute.constructor )( out, itemSize, normalized );

}

/**
 * Splits a skinned or morphed mesh of several materials into one mesh a material: the mesh itself keeps the first, the
 * others become its children. All follow the same skeleton and morph weights; three.js's own split drops both.
 *
 * @param {import('three').Mesh} mesh - `material` an array
 */
export function splitBySurface( mesh ) {

	const { geometry, material: materials } = mesh;
	const { index, groups, attributes, morphAttributes } = geometry;
	const total = index ? index.count : attributes.position.count;
	const corners = new Map(); // a list of corners by material
	for ( const { start, count, materialIndex = 0 } of groups ) {

		if ( ! materials[ materialIndex ] ) continue;
		if ( ! corners.has( materialIndex ) ) corners.set( materialIndex, [] );
		const list = corners.get( materialIndex );
		for ( let i = start; i < Math.min( start + count, total ); i ++ ) list.push( index ? index.getX( i ) : i );

	}

	let first = true;
	for ( const [ materialIndex, list ] of corners ) {

		const vertices = [], slot = new Int32Array( attributes.position.count ).fill( - 1 );
		const indices = Uint32Array.from( list, ( v ) => ( slot[ v ] < 0 ? slot[ v ] = vertices.push( v ) - 1 : slot[ v ] ) );
		const own = new BufferGeometry().setIndex( new BufferAttribute( indices, 1 ) );
		for ( const name in attributes ) own.setAttribute( name, picked( attributes[ name ], vertices ) );
		for ( const name in morphAttributes ) own.morphAttributes[ name ] = morphAttributes[ name ].map( ( target ) => picked( target, vertices ) );
		own.morphTargetsRelative = geometry.morphTargetsRelative;
		own.userData = { ...geometry.userData, __rayzeeOwned: true };

		if ( first ) {

			Object.assign( mesh, { geometry: own, material: materials[ materialIndex ] } );
			first = false;
			continue;

		}

		const part = mesh.isSkinnedMesh ? new SkinnedMesh( own, materials[ materialIndex ] ) : new Mesh( own, materials[ materialIndex ] );
		part.name = mesh.name;
		if ( mesh.isSkinnedMesh ) {

			part.bindMode = mesh.bindMode;
			part.bind( mesh.skeleton, mesh.bindMatrix );
			part.bindMatrixInverse.copy( mesh.bindMatrixInverse );

		}

		// The array itself: a clip writes the weights in place.
		part.morphTargetInfluences = mesh.morphTargetInfluences;
		part.morphTargetDictionary = mesh.morphTargetDictionary;
		mesh.add( part );

	}

}
