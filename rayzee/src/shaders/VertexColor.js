/**
 * Vertex colours (glTF's COLOR_0): a triangle's three corner colours and alphas, one uvec4 behind the shading rows
 * (scene/VertexColors.js), blended over it. They multiply the base colour and its alpha, and an unlit material's
 * emission. Compiled in only while the scene has some (`tris.colorBase`).
 */

import { Fn, wgslFn, vec2, vec3, vec4, uvec4, float, int, uint, dot, clamp, If, uintBitsToFloat } from 'three/tsl';
import { instanceRows, triangleGeoRows } from './Common.js';
import { VERTEX_COLOR_SET, VERTEX_COLOR_UNLIT } from '../scene/BufferLayout.js';

/** Whether the scene behind `tris` has vertex colours. */
export const usesVertexColors = ( tris ) => !! tris?.colorBase;

/** Whether some of them are an unlit material's, which light sampling then reads. */
export const usesUnlitColors = ( tris ) => usesVertexColors( tris ) && tris.unlitColors;

// GPU twin of packRGB9E5 and packVertexAlphas (scene/BufferLayout.js); a row of zeros is white.
const decodeVertexColor = /*@__PURE__*/ wgslFn( `
	fn decodeVertexColor( row: vec4u, bary: vec2f ) -> vec4f {

		if ( row.w < ${VERTEX_COLOR_SET}u ) { return vec4f( 1.0 ); }

		let w = vec3f( 1.0 - bary.x - bary.y, bary.x, bary.y );
		let scale = bitcast<vec3f>( ( ( row.xyz >> vec3u( 27u ) ) + vec3u( 103u ) ) << vec3u( 23u ) ) * w;
		let r = vec3f( row.xyz & vec3u( 511u ) );
		let g = vec3f( ( row.xyz >> vec3u( 9u ) ) & vec3u( 511u ) );
		let b = vec3f( ( row.xyz >> vec3u( 18u ) ) & vec3u( 511u ) );
		let a = vec3f( ( vec3u( row.w ) >> vec3u( 0u, 10u, 20u ) ) & vec3u( 1023u ) );
		return vec4f( dot( r, scale ), dot( g, scale ), dot( b, scale ), dot( a, w ) / 1023.0 );

	}
` );

function vertexColorRow( tris, triIndex ) {

	const base = int( tris.colorBase );
	if ( ! tris.withoutUV ) return tris.shade.element( base.add( int( triIndex ) ) );
	const at = base.add( int( triIndex ).mul( 2 ) ).toVar();
	return uvec4( tris.shade.element( at ), tris.shade.element( at.add( 1 ) ) );

}

/** A colour in one u32, RGB9E5: what a stored light or camera path vertex carries (PackedRayBuffer's vertex record). */
export const packVertexColor = /*@__PURE__*/ wgslFn( `
	fn packVertexColor( color: vec3f ) -> u32 {

		let c = clamp( color, vec3f( 0.0 ), vec3f( 65408.0 ) );
		let top = max( c.x, max( c.y, c.z ) );
		if ( top < 1e-7 ) { return 0u; }

		// The largest channel's exponent, one more where it would round past nine bits.
		var e = max( i32( bitcast<u32>( top ) >> 23u ) - 126, - 15 );
		if ( ldexp( top, 9 - e ) >= 511.5 ) { e = e + 1; }
		let v = vec3u( round( ldexp( c, vec3i( 9 - e ) ) ) );
		return ( u32( e + 15 ) << 27u ) | ( v.z << 18u ) | ( v.y << 9u ) | v.x;

	}
` );

export const unpackVertexColor = /*@__PURE__*/ wgslFn( `
	fn unpackVertexColor( packed: u32 ) -> vec3f {

		return vec3f( vec3u( packed, packed >> 9u, packed >> 18u ) & vec3u( 511u ) ) * bitcast<f32>( ( ( packed >> 27u ) + 103u ) << 23u );

	}
` );

const isSet = ( row, bit ) => row.w.bitAnd( uint( bit ) ).notEqual( uint( 0 ) );

/** The colour at `bary` (the second and third corners' weights) of a triangle. */
export const vertexColorAt = ( tris, triIndex, bary ) => decodeVertexColor( { row: vertexColorRow( tris, triIndex ), bary } );

/** What an unlit triangle's colours make of its emission at `bary`; 1 for any other. */
export const unlitColorAt = Fn( ( [ tris, triIndex, bary ] ) => {

	const row = vertexColorRow( tris, triIndex ).toVar();
	const tint = vec3( 1.0 ).toVar();
	If( isSet( row, VERTEX_COLOR_UNLIT ), () => {

		tint.assign( decodeVertexColor( { row, bary } ).rgb );

	} );
	return tint;

} );

/**
 * Multiplies a hit's `albedo` (alpha too) by its colour, and `emission` where the material is unlit; returns the colour.
 * The hit record keeps texture coordinates, not barycentrics: they come back from the point, in the triangle's own space.
 */
export function applyVertexColor( { tris, triIndex, hitPoint, bvhBuffer, instanceLeaf, albedo, emission = null } ) {

	const row = vertexColorRow( tris, triIndex ).toVar();
	const color = vec4( 1.0 ).toVar();
	If( isSet( row, VERTEX_COLOR_SET ), () => {

		const p = vec3( hitPoint ).toVar();
		If( instanceLeaf.greaterThanEqual( int( 0 ) ), () => {

			const rows = instanceRows( bvhBuffer, instanceLeaf );
			const at = vec4( hitPoint, 1.0 ).toVar();
			p.assign( vec3( dot( rows[ 0 ], at ), dot( rows[ 1 ], at ), dot( rows[ 2 ], at ) ) );

		} );

		const [ a, b, c ] = triangleGeoRows( tris, triIndex ).map( ( corner ) => uintBitsToFloat( corner.xyz ) );
		const e1 = b.sub( a ).toVar();
		const e2 = c.sub( a ).toVar();
		const ep = p.sub( a ).toVar();
		const d11 = dot( e1, e1 ).toVar(), d12 = dot( e1, e2 ).toVar(), d22 = dot( e2, e2 ).toVar();
		const dp1 = dot( ep, e1 ).toVar(), dp2 = dot( ep, e2 ).toVar();
		const den = d11.mul( d22 ).sub( d12.mul( d12 ) ).toVar();
		const v = float( 0.0 ).toVar(), w = float( 0.0 ).toVar();
		If( den.greaterThan( d11.mul( d22 ).mul( 1e-12 ) ), () => {

			v.assign( clamp( d22.mul( dp1 ).sub( d12.mul( dp2 ) ).div( den ), 0.0, 1.0 ) );
			w.assign( clamp( d11.mul( dp2 ).sub( d12.mul( dp1 ) ).div( den ), 0.0, float( 1.0 ).sub( v ) ) );

		} );

		color.assign( decodeVertexColor( { row, bary: vec2( v, w ) } ) );
		albedo.mulAssign( color );
		if ( emission && tris.unlitColors ) If( isSet( row, VERTEX_COLOR_UNLIT ), () => {

			emission.mulAssign( color.rgb );

		} );

	} );
	return color;

}
