/**
 * Minimal 4x4 matrix math for the pbrt CTM stack.
 *
 * Matrices are flat 16-element arrays in COLUMN-MAJOR order, identical to
 * THREE.Matrix4.elements (element index = col*4 + row). This lets the scene
 * builder do `new Matrix4().fromArray(ctm)` with no conversion.
 *
 * pbrt's `Transform [16]` directive supplies values that, after pbrt's internal
 * transpose, are exactly column-major — so they map straight onto this layout.
 *
 * Pure JS so the parser stays Three.js-free and unit-testable.
 */

export function identity() {

	return [ 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1 ];

}

/** Determinant of the upper-left 3x3 basis. Negative means the transform mirrors. */
export function determinant3( m ) {

	return m[ 0 ] * ( m[ 5 ] * m[ 10 ] - m[ 6 ] * m[ 9 ] )
		- m[ 4 ] * ( m[ 1 ] * m[ 10 ] - m[ 2 ] * m[ 9 ] )
		+ m[ 8 ] * ( m[ 1 ] * m[ 6 ] - m[ 2 ] * m[ 5 ] );

}

/** Matrix product a*b (applies b first, then a, to a column vector). */
/** a*b written into `out`, so a hot loop over millions of placements allocates nothing. */
export function multiplyInto( out, a, aOff, b ) {

	for ( let c = 0; c < 4; c ++ ) {

		const b0 = b[ c * 4 ], b1 = b[ c * 4 + 1 ], b2 = b[ c * 4 + 2 ], b3 = b[ c * 4 + 3 ];
		for ( let r = 0; r < 4; r ++ ) {

			out[ c * 4 + r ] = a[ aOff + r ] * b0 + a[ aOff + 4 + r ] * b1
				+ a[ aOff + 8 + r ] * b2 + a[ aOff + 12 + r ] * b3;

		}

	}

	return out;

}

export function multiply( a, b ) {

	const a11 = a[ 0 ], a21 = a[ 1 ], a31 = a[ 2 ], a41 = a[ 3 ];
	const a12 = a[ 4 ], a22 = a[ 5 ], a32 = a[ 6 ], a42 = a[ 7 ];
	const a13 = a[ 8 ], a23 = a[ 9 ], a33 = a[ 10 ], a43 = a[ 11 ];
	const a14 = a[ 12 ], a24 = a[ 13 ], a34 = a[ 14 ], a44 = a[ 15 ];

	const b11 = b[ 0 ], b21 = b[ 1 ], b31 = b[ 2 ], b41 = b[ 3 ];
	const b12 = b[ 4 ], b22 = b[ 5 ], b32 = b[ 6 ], b42 = b[ 7 ];
	const b13 = b[ 8 ], b23 = b[ 9 ], b33 = b[ 10 ], b43 = b[ 11 ];
	const b14 = b[ 12 ], b24 = b[ 13 ], b34 = b[ 14 ], b44 = b[ 15 ];

	return [
		a11 * b11 + a12 * b21 + a13 * b31 + a14 * b41,
		a21 * b11 + a22 * b21 + a23 * b31 + a24 * b41,
		a31 * b11 + a32 * b21 + a33 * b31 + a34 * b41,
		a41 * b11 + a42 * b21 + a43 * b31 + a44 * b41,

		a11 * b12 + a12 * b22 + a13 * b32 + a14 * b42,
		a21 * b12 + a22 * b22 + a23 * b32 + a24 * b42,
		a31 * b12 + a32 * b22 + a33 * b32 + a34 * b42,
		a41 * b12 + a42 * b22 + a43 * b32 + a44 * b42,

		a11 * b13 + a12 * b23 + a13 * b33 + a14 * b43,
		a21 * b13 + a22 * b23 + a23 * b33 + a24 * b43,
		a31 * b13 + a32 * b23 + a33 * b33 + a34 * b43,
		a41 * b13 + a42 * b23 + a43 * b33 + a44 * b43,

		a11 * b14 + a12 * b24 + a13 * b34 + a14 * b44,
		a21 * b14 + a22 * b24 + a23 * b34 + a24 * b44,
		a31 * b14 + a32 * b24 + a33 * b34 + a34 * b44,
		a41 * b14 + a42 * b24 + a43 * b34 + a44 * b44
	];

}

export function translate( x, y, z ) {

	return [ 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1 ];

}

export function scale( x, y, z ) {

	return [ x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, 0, 0, 0, 1 ];

}

/** Axis-angle rotation. `angle` is in DEGREES (pbrt convention). */
export function rotate( angle, x, y, z ) {

	const len = Math.hypot( x, y, z ) || 1;
	x /= len; y /= len; z /= len;

	const rad = angle * Math.PI / 180;
	const c = Math.cos( rad ), s = Math.sin( rad ), t = 1 - c;

	const m00 = t * x * x + c, m01 = t * x * y - s * z, m02 = t * x * z + s * y;
	const m10 = t * x * y + s * z, m11 = t * y * y + c, m12 = t * y * z - s * x;
	const m20 = t * x * z - s * y, m21 = t * y * z + s * x, m22 = t * z * z + c;

	return [
		m00, m10, m20, 0,
		m01, m11, m21, 0,
		m02, m12, m22, 0,
		0, 0, 0, 1
	];

}

function sub( a, b ) {

	return [ a[ 0 ] - b[ 0 ], a[ 1 ] - b[ 1 ], a[ 2 ] - b[ 2 ] ];

}

function cross( a, b ) {

	return [
		a[ 1 ] * b[ 2 ] - a[ 2 ] * b[ 1 ],
		a[ 2 ] * b[ 0 ] - a[ 0 ] * b[ 2 ],
		a[ 0 ] * b[ 1 ] - a[ 1 ] * b[ 0 ]
	];

}

function normalize( a ) {

	const len = Math.hypot( a[ 0 ], a[ 1 ], a[ 2 ] ) || 1;
	return [ a[ 0 ] / len, a[ 1 ] / len, a[ 2 ] / len ];

}

/**
 * Builds the camera-to-world matrix from a pbrt LookAt (eye, look, up).
 * pbrt uses a left-handed camera basis: +z is the viewing direction.
 * Columns: [ right, newUp, dir, eye ].
 */
export function lookAtCameraToWorld( eye, look, up ) {

	const dir = normalize( sub( look, eye ) );
	const right = normalize( cross( normalize( up ), dir ) );
	const newUp = cross( dir, right );

	return [
		right[ 0 ], right[ 1 ], right[ 2 ], 0,
		newUp[ 0 ], newUp[ 1 ], newUp[ 2 ], 0,
		dir[ 0 ], dir[ 1 ], dir[ 2 ], 0,
		eye[ 0 ], eye[ 1 ], eye[ 2 ], 1
	];

}

/** General 4x4 inverse (column-major in/out). Returns identity if singular. */
export function invert( m ) {

	const n11 = m[ 0 ], n21 = m[ 1 ], n31 = m[ 2 ], n41 = m[ 3 ];
	const n12 = m[ 4 ], n22 = m[ 5 ], n32 = m[ 6 ], n42 = m[ 7 ];
	const n13 = m[ 8 ], n23 = m[ 9 ], n33 = m[ 10 ], n43 = m[ 11 ];
	const n14 = m[ 12 ], n24 = m[ 13 ], n34 = m[ 14 ], n44 = m[ 15 ];

	const t11 = n23 * n34 * n42 - n24 * n33 * n42 + n24 * n32 * n43 - n22 * n34 * n43 - n23 * n32 * n44 + n22 * n33 * n44;
	const t12 = n14 * n33 * n42 - n13 * n34 * n42 - n14 * n32 * n43 + n12 * n34 * n43 + n13 * n32 * n44 - n12 * n33 * n44;
	const t13 = n13 * n24 * n42 - n14 * n23 * n42 + n14 * n22 * n43 - n12 * n24 * n43 - n13 * n22 * n44 + n12 * n23 * n44;
	const t14 = n14 * n23 * n32 - n13 * n24 * n32 - n14 * n22 * n33 + n12 * n24 * n33 + n13 * n22 * n34 - n12 * n23 * n34;

	const det = n11 * t11 + n21 * t12 + n31 * t13 + n41 * t14;
	if ( det === 0 ) return identity();
	const idet = 1 / det;

	return [
		t11 * idet,
		( n24 * n33 * n41 - n23 * n34 * n41 - n24 * n31 * n43 + n21 * n34 * n43 + n23 * n31 * n44 - n21 * n33 * n44 ) * idet,
		( n22 * n34 * n41 - n24 * n32 * n41 + n24 * n31 * n42 - n21 * n34 * n42 - n22 * n31 * n44 + n21 * n32 * n44 ) * idet,
		( n23 * n32 * n41 - n22 * n33 * n41 - n23 * n31 * n42 + n21 * n33 * n42 + n22 * n31 * n43 - n21 * n32 * n43 ) * idet,

		t12 * idet,
		( n13 * n34 * n41 - n14 * n33 * n41 + n14 * n31 * n43 - n11 * n34 * n43 - n13 * n31 * n44 + n11 * n33 * n44 ) * idet,
		( n14 * n32 * n41 - n12 * n34 * n41 - n14 * n31 * n42 + n11 * n34 * n42 + n12 * n31 * n44 - n11 * n32 * n44 ) * idet,
		( n12 * n33 * n41 - n13 * n32 * n41 + n13 * n31 * n42 - n11 * n33 * n42 - n12 * n31 * n43 + n11 * n32 * n43 ) * idet,

		t13 * idet,
		( n14 * n23 * n41 - n13 * n24 * n41 - n14 * n21 * n43 + n11 * n24 * n43 + n13 * n21 * n44 - n11 * n23 * n44 ) * idet,
		( n12 * n24 * n41 - n14 * n22 * n41 + n14 * n21 * n42 - n11 * n24 * n42 - n12 * n21 * n44 + n11 * n22 * n44 ) * idet,
		( n13 * n22 * n41 - n12 * n23 * n41 - n13 * n21 * n42 + n11 * n23 * n42 + n12 * n21 * n43 - n11 * n22 * n43 ) * idet,

		t14 * idet,
		( n13 * n24 * n31 - n14 * n23 * n31 + n14 * n21 * n33 - n11 * n24 * n33 - n13 * n21 * n34 + n11 * n23 * n34 ) * idet,
		( n14 * n22 * n31 - n12 * n24 * n31 - n14 * n21 * n32 + n11 * n24 * n32 + n12 * n21 * n34 - n11 * n22 * n34 ) * idet,
		( n12 * n23 * n31 - n13 * n22 * n31 + n13 * n21 * n32 - n11 * n23 * n32 - n12 * n21 * n33 + n11 * n22 * n33 ) * idet
	];

}

// ── pbrt-v4's noise (util/noise.cpp), in its constants ────────────────

const NOISE_PERM_HALF = [
	151, 160, 137, 91, 90, 15, 131, 13, 201, 95, 96, 53, 194, 233, 7, 225, 140, 36, 103, 30, 69, 142, 8, 99, 37, 240, 21, 10, 23, 190, 6, 148,
	247, 120, 234, 75, 0, 26, 197, 62, 94, 252, 219, 203, 117, 35, 11, 32, 57, 177, 33, 88, 237, 149, 56, 87, 174, 20, 125, 136, 171, 168, 68, 175,
	74, 165, 71, 134, 139, 48, 27, 166, 77, 146, 158, 231, 83, 111, 229, 122, 60, 211, 133, 230, 220, 105, 92, 41, 55, 46, 245, 40, 244, 102, 143, 54,
	65, 25, 63, 161, 1, 216, 80, 73, 209, 76, 132, 187, 208, 89, 18, 169, 200, 196, 135, 130, 116, 188, 159, 86, 164, 100, 109, 198, 173, 186, 3, 64,
	52, 217, 226, 250, 124, 123, 5, 202, 38, 147, 118, 126, 255, 82, 85, 212, 207, 206, 59, 227, 47, 16, 58, 17, 182, 189, 28, 42, 223, 183, 170, 213,
	119, 248, 152, 2, 44, 154, 163, 70, 221, 153, 101, 155, 167, 43, 172, 9, 129, 22, 39, 253, 19, 98, 108, 110, 79, 113, 224, 232, 178, 185, 112, 104,
	218, 246, 97, 228, 251, 34, 242, 193, 238, 210, 144, 12, 191, 179, 162, 241, 81, 51, 145, 235, 249, 14, 239, 107, 49, 192, 214, 31, 181, 199, 106, 157,
	184, 84, 204, 176, 115, 121, 50, 45, 127, 4, 150, 254, 138, 236, 205, 93, 222, 114, 67, 29, 24, 72, 243, 141, 128, 195, 78, 66, 215, 61, 156, 180,
];
// Twice over, as pbrt keeps it: an index plus a coordinate stays inside.
const NOISE_PERM = Int32Array.from( [ ...NOISE_PERM_HALF, ...NOISE_PERM_HALF ] );
const NOISE_WRAP = 2 ** 30;
const F_199 = Math.fround( 1.99 ), F_DELTA = Math.fround( 0.01 ), F_005 = Math.fround( 0.05 );

function grad( x, y, z, dx, dy, dz ) {

	const h = NOISE_PERM[ NOISE_PERM[ NOISE_PERM[ x ] + y ] + z ] & 15;
	const u = h < 8 || h === 12 || h === 13 ? dx : dy;
	const v = h < 4 || h === 12 || h === 13 ? dy : dz;
	return ( h & 1 ? - u : u ) + ( h & 2 ? - v : v );

}

const noiseWeight = ( t ) => t * t * t * ( t * ( t * 6 - 15 ) + 10 );
const lerp = ( t, a, b ) => ( 1 - t ) * a + t * b;

/** pbrt's Perlin noise at a point, in [−1, 1]. */
export function noise( x, y, z ) {

	x %= NOISE_WRAP; y %= NOISE_WRAP; z %= NOISE_WRAP;
	const fx = Math.floor( x ), fy = Math.floor( y ), fz = Math.floor( z );
	const dx = x - fx, dy = y - fy, dz = z - fz;
	const ix = fx & 255, iy = fy & 255, iz = fz & 255;
	const wx = noiseWeight( dx ), wy = noiseWeight( dy ), wz = noiseWeight( dz );
	const x00 = lerp( wx, grad( ix, iy, iz, dx, dy, dz ), grad( ix + 1, iy, iz, dx - 1, dy, dz ) );
	const x10 = lerp( wx, grad( ix, iy + 1, iz, dx, dy - 1, dz ), grad( ix + 1, iy + 1, iz, dx - 1, dy - 1, dz ) );
	const x01 = lerp( wx, grad( ix, iy, iz + 1, dx, dy, dz - 1 ), grad( ix + 1, iy, iz + 1, dx - 1, dy, dz - 1 ) );
	const x11 = lerp( wx, grad( ix, iy + 1, iz + 1, dx, dy - 1, dz - 1 ), grad( ix + 1, iy + 1, iz + 1, dx - 1, dy - 1, dz - 1 ) );
	return lerp( wz, lerp( wy, x00, x10 ), lerp( wy, x01, x11 ) );

}

/** pbrt's DNoise: the noise's gradient by forward differences of 0.01, into `out`. */
function dNoise( x, y, z, out = [ 0, 0, 0 ] ) {

	const n = noise( x, y, z );
	out[ 0 ] = ( noise( x + F_DELTA, y, z ) - n ) / F_DELTA;
	out[ 1 ] = ( noise( x, y + F_DELTA, z ) - n ) / F_DELTA;
	out[ 2 ] = ( noise( x, y, z + F_DELTA ) - n ) / F_DELTA;
	return out;

}

const clamp01 = ( v ) => Math.min( 1, Math.max( 0, v ) );
const gradient = [ 0, 0, 0 ];

/**
 * pbrt-v4's CloudMedium density at a point in the medium's space (media.h `Density`): five octaves of noise, the point
 * first moved by two of its gradient (`wispiness`), thinning with height and filled below y = ½.
 */
export function cloudDensity( x, y, z, { density = 1, wispiness = 1, frequency = 5 } = {} ) {

	let px = frequency * x, py = frequency * y, pz = frequency * z;
	if ( wispiness > 0 ) {

		let vomega = F_005 * wispiness, vlambda = 10;
		for ( let i = 0; i < 2; i ++ ) {

			dNoise( vlambda * px, vlambda * py, vlambda * pz, gradient );
			px += vomega * gradient[ 0 ]; py += vomega * gradient[ 1 ]; pz += vomega * gradient[ 2 ];
			vomega *= 0.5;
			vlambda *= F_199;

		}

	}

	let d = 0, omega = 0.5, lambda = 1;
	for ( let i = 0; i < 5; i ++ ) {

		d += omega * noise( lambda * px, lambda * py, lambda * pz );
		omega *= 0.5;
		lambda *= F_199;

	}

	d = clamp01( ( 1 - y ) * 4.5 * density * d );
	d += 2 * Math.max( 0, 0.5 - y );
	return clamp01( d );

}

/** pbrt-v4's InsidePolkaDot (textures.cpp): whether ( s, t ) is in the dot its cell may hold, the cell and dot by noise. */
export function insidePolkaDot( s, t ) {

	const sCell = Math.floor( s + 0.5 ), tCell = Math.floor( t + 0.5 );
	if ( noise( sCell + 0.5, tCell + 0.5, 0.5 ) <= 0 ) return false;
	const radius = Math.fround( 0.35 ), maxShift = 0.5 - radius;
	const ds = s - ( sCell + maxShift * noise( sCell + 1.5, tCell + 2.8, 0.5 ) );
	const dt = t - ( tCell + maxShift * noise( sCell + 4.5, tCell + 9.8, 0.5 ) );
	return ds * ds + dt * dt < radius * radius;

}

// ── pbrt-v4's solid textures (util/noise.cpp FBm, Turbulence; textures.h/.cpp) ────────────────

const smoothStep = ( x, a, b ) => {

	const t = clamp01( ( x - a ) / ( b - a ) );
	return t * t * ( 3 - 2 * t );

};

// The octaves a footprint resolves: `len2` is the larger squared length of dp/dx and dp/dy (0 resolves all).
const octavesFor = ( len2, maxOctaves ) => Math.min( maxOctaves, Math.max( 0, - 1 - Math.log2( len2 ) / 2 ) );

/** pbrt's FBm: octaves of noise, each 1.99× the frequency and `omega`× the weight of the last, the last faded in. */
export function fbm( x, y, z, len2, omega, maxOctaves ) {

	const n = octavesFor( len2, maxOctaves ), whole = Math.floor( n );
	let sum = 0, lambda = 1, o = 1;
	for ( let i = 0; i < whole; i ++ ) {

		sum += o * noise( lambda * x, lambda * y, lambda * z );
		lambda *= F_199;
		o *= omega;

	}

	return sum + o * smoothStep( n - whole, 0.3, 0.7 ) * noise( lambda * x, lambda * y, lambda * z );

}

/** pbrt's Turbulence (the `wrinkled` texture): FBm of |noise|, octaves past the footprint at their mean, 0.2. */
export function turbulence( x, y, z, len2, omega, maxOctaves ) {

	const n = octavesFor( len2, maxOctaves ), whole = Math.floor( n );
	let sum = 0, lambda = 1, o = 1;
	for ( let i = 0; i < whole; i ++ ) {

		sum += o * Math.abs( noise( lambda * x, lambda * y, lambda * z ) );
		lambda *= F_199;
		o *= omega;

	}

	sum += o * lerp( smoothStep( n - whole, 0.3, 0.7 ), 0.2, Math.abs( noise( lambda * x, lambda * y, lambda * z ) ) );
	for ( let i = whole; i < maxOctaves; i ++ ) {

		sum += o * 0.2;
		o *= omega;

	}

	return sum;

}

/** pbrt's `windy`: waves of six octaves, as high as three slow octaves of wind are strong there. */
export function windy( x, y, z, len2 ) {

	const F_01 = Math.fround( 0.1 );
	return Math.abs( fbm( F_01 * x, F_01 * y, F_01 * z, F_01 * F_01 * len2, 0.5, 3 ) ) * fbm( x, y, z, len2, 0.5, 6 );

}

// pbrt's marble spline: 9 control points, 6 cubic segments.
const MARBLE = [[ .58, .58, .6 ], [ .58, .58, .6 ], [ .58, .58, .6 ], [ .5, .5, .5 ], [ .6, .59, .58 ], [ .58, .58, .6 ], [ .58, .58, .6 ], [ .2, .2, .33 ], [ .58, .58, .6 ]]
	.map( ( c ) => c.map( Math.fround ) );

/** pbrt's `marble` colour (linear rgb, into `out`): bands along y, turned by FBm, through its spline at 1.5×. */
export function marble( x, y, z, len2, { octaves = 8, omega = 0.5, scale = 1, variation = 0.2 } = {}, out = [ 0, 0, 0 ] ) {

	x *= scale; y *= scale; z *= scale;
	const m = y + variation * fbm( x, y, z, scale * scale * len2, omega, octaves );
	let t = 0.5 + 0.5 * Math.sin( m );
	const first = Math.min( Math.floor( t * 6 ), 5 );
	t = t * 6 - first;
	for ( let c = 0; c < 3; c ++ ) {

		const [ p0, p1, p2, p3 ] = [ 0, 1, 2, 3 ].map( ( k ) => MARBLE[ first + k ][ c ] );
		const a = lerp( t, p0, p1 ), b = lerp( t, p1, p2 ), d = lerp( t, p2, p3 );
		out[ c ] = 1.5 * lerp( t, lerp( t, a, b ), lerp( t, b, d ) );

	}

	return out;

}
