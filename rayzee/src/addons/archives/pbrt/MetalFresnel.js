/**
 * A metal's reflectance from its complex index, and the edge tint that carries it: Schlick's curve from the head-on
 * colour, times `tint` at cos θ = 1/7 (82°), the F82-tint model of OpenPBR (Kutz et al. 2021). The shader's twin is
 * fresnelMetal (shaders/Fresnel.js).
 */

export const EDGE_COSINE = 1 / 7;

/** Unpolarised reflectance of a conductor with index n + ik, at the cosine `cos` of the angle from its normal. */
export function conductorReflectance( n, k, cos ) {

	const c2 = cos * cos, s2 = 1 - c2;
	const t0 = n * n - k * k - s2;
	const ab = Math.sqrt( t0 * t0 + 4 * n * n * k * k );
	const t1 = ab + c2, t2 = 2 * cos * Math.sqrt( Math.max( 0, ( ab + t0 ) / 2 ) );
	const rs = ( t1 - t2 ) / ( t1 + t2 );
	const t3 = c2 * ab + s2 * s2, t4 = t2 * s2;
	return rs * ( 1 + ( t3 + t4 > 0 ? ( t3 - t4 ) / ( t3 + t4 ) : 1 ) ) / 2; // 0 / 0 head on at n = k = 0

}

const schlick = ( f0, cos ) => f0 + ( 1 - f0 ) * ( 1 - cos ) ** 5;

/** The tint taking Schlick's curve from the head-on `f0` to the reflectance `f82` at 82°. */
export const edgeTintOf = ( f0, f82 ) => f82 / Math.max( schlick( f0, EDGE_COSINE ), 1e-6 );

/** The metal's reflectance at the cosine `cos`, from its head-on `f0` and edge `tint`. */
export function metalReflectance( f0, tint, cos ) {

	const dip = schlick( f0, EDGE_COSINE ) * ( 1 - tint ) / ( EDGE_COSINE * ( 1 - EDGE_COSINE ) ** 6 );
	return Math.min( 1, Math.max( 0, schlick( f0, cos ) - dip * cos * ( 1 - cos ) ** 6 ) );

}

/** The complex index of Gulbrandsen's artistic metal (MaterialX's artistic_ior): [ n, k ] from a reflectivity and an edge colour. */
export function artisticIndex( reflectivity, edge ) {

	const r = Math.min( 0.99, Math.max( 0, reflectivity ) ), root = Math.sqrt( r );
	const n = ( 1 - edge ) * ( 1 + root ) / ( 1 - root ) + edge * ( 1 - r ) / ( 1 + r );
	return [ n, Math.sqrt( Math.max( 0, ( ( n + 1 ) ** 2 * r - ( n - 1 ) ** 2 ) / ( 1 - r ) ) ) ];

}

/** The edge tint of such an artistic metal. */
export function artisticEdgeTint( reflectivity, edge ) {

	const [ n, k ] = artisticIndex( reflectivity, edge );
	return edgeTintOf( conductorReflectance( n, k, 1 ), conductorReflectance( n, k, EDGE_COSINE ) );

}

/** Gives `material` (a metal) the edge tint `rgb`: its `specularColor`, which a metal reads only with `metalEdgeTint`. */
export function setMetalEdgeTint( material, rgb ) {

	if ( rgb.every( ( v ) => Math.abs( v - 1 ) < 0.005 ) ) return;
	material.metalEdgeTint = true;
	material.specularColor.setRGB( rgb[ 0 ], rgb[ 1 ], rgb[ 2 ] );

}
