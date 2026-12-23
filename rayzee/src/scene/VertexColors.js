import { convertLinearTriple } from '../color/WorkingMatrix.js';
import { packRGB9E5, packVertexAlphas } from './BufferLayout.js';

/**
 * Vertex colours (glTF's COLOR_0, three.js's `vertexColors`): one uvec4 a triangle, behind the shading rows in the same
 * GPU buffer. The triangle records have no room for them, and only a scene that has some pays for the rows.
 */

const ROW_SLICE = 1 << 16;

const inspected = new WeakMap(); // attribute → { version, white, translucent }
const translucentMaterials = new WeakSet();

/** One pass over an attribute: whether every colour is 1 (exporters write such), and whether some alpha is below 1. */
function inspect( attribute ) {

	const version = attribute.data?.version ?? attribute.version;
	const known = inspected.get( attribute );
	if ( known?.version === version ) return known;
	const alpha = attribute.itemSize > 3;
	const found = { version, white: true, translucent: false };
	for ( let i = 0; i < attribute.count && ( found.white || ( alpha && ! found.translucent ) ); i ++ ) {

		found.translucent ||= alpha && attribute.getW( i ) < 1;
		found.white &&= ! found.translucent && attribute.getX( i ) === 1 && attribute.getY( i ) === 1 && attribute.getZ( i ) === 1;

	}

	inspected.set( attribute, found );
	return found;

}

/** The colour attribute three.js would draw `mesh` with, or null: none, switched off, or white everywhere. */
export function vertexColorsOf( mesh ) {

	const attribute = mesh.geometry?.attributes?.color;
	if ( ! mesh.material?.vertexColors || ! attribute?.count || attribute.itemSize < 3 ) return null;
	return inspect( attribute ).white ? null : attribute;

}

/** Remembers that some mesh gives its material alphas below 1; true when this one does. */
export function noteVertexAlpha( mesh ) {

	const attribute = vertexColorsOf( mesh );
	if ( ! attribute || ! inspect( attribute ).translucent ) return false;
	translucentMaterials.add( mesh.material );
	return true;

}

/** An unlit material's colours are its emission's. */
export const isUnlitColor = ( { mesh } ) => !! ( mesh.material.isMeshBasicMaterial || mesh.material.isMeshBasicNodeMaterial );

export const hasVertexAlpha = ( material ) => material.vertexColors === true && translucentMaterials.has( material );

/**
 * Writes the rows of every coloured mesh, in the order its tree keeps its triangles. A mesh whose colours have gone
 * since it was listed gets zeros, which read as white.
 * @param {Array<{ mesh: import('three').Mesh, meshIndex: number, start: number, count: number, flips: boolean[] }>} coloured
 *   - GeometryExtractor's list: each mesh's stored range, and whether each baked copy winds the other way
 * @param {function(number): ?Uint32Array} orderOf - a mesh's stored triangle → its own
 * @param {function(number, Uint32Array, number): void} write - ( first triangle, rows, triangles )
 */
export function writeVertexColors( coloured, orderOf, write ) {

	const rows = new Uint32Array( ROW_SLICE * 4 );
	const rgb = [ 0, 0, 0 ];

	for ( const entry of coloured ) {

		const { mesh, meshIndex, start, count, flips } = entry;
		const unlit = isUnlitColor( entry );
		const colors = vertexColorsOf( mesh );
		const index = mesh.geometry.index;
		const order = orderOf( meshIndex );
		const perCopy = count / flips.length;

		// Packed once a vertex, not once for each triangle around it.
		const vertices = colors?.count ?? 0;
		const packed = new Uint32Array( vertices );
		const alphas = colors?.itemSize > 3 ? new Uint16Array( vertices ) : null;
		for ( let v = 0; v < vertices; v ++ ) {

			rgb[ 0 ] = colors.getX( v ); rgb[ 1 ] = colors.getY( v ); rgb[ 2 ] = colors.getZ( v );
			convertLinearTriple( rgb );
			packed[ v ] = packRGB9E5( rgb[ 0 ], rgb[ 1 ], rgb[ 2 ] );
			if ( alphas ) alphas[ v ] = packVertexAlphas( colors.getW( v ), 0, 0 ) & 1023;

		}

		const flags = packVertexAlphas( 0, 0, 0, unlit ), opaque = packVertexAlphas( 1, 1, 1, unlit );
		const corners = index?.array;
		if ( ! colors ) rows.fill( 0 );
		for ( let at = 0; at < count; at += ROW_SLICE ) {

			const n = Math.min( ROW_SLICE, count - at );
			for ( let i = 0, o = 0; colors && i < n; i ++, o += 4 ) {

				const own = order ? order[ at + i ] : at + i;
				const flip = flips[ Math.floor( own / perCopy ) ] ? 1 : 0;
				const t = ( own % perCopy ) * 3;
				const a = corners ? corners[ t ] : t;
				const b = corners ? corners[ t + 1 + flip ] : t + 1 + flip;
				const c = corners ? corners[ t + 2 - flip ] : t + 2 - flip;
				rows[ o ] = packed[ a ]; rows[ o + 1 ] = packed[ b ]; rows[ o + 2 ] = packed[ c ];
				rows[ o + 3 ] = alphas ? flags + ( alphas[ a ] | alphas[ b ] << 10 | alphas[ c ] << 20 ) : opaque;

			}

			write( start + at, rows, n );

		}

	}

}
