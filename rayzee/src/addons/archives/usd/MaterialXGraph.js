/**
 * MaterialX node graphs run point by point: the standard library's nodes (MaterialX 1.39) as its reference shader code
 * computes them, for bakes of what an input cannot hold as a constant or a placed texture. Noise is mx_noise.glsl's,
 * its integer hash exact.
 *
 * A graph is plain data: a node is `{ category, type, name, inputs }`, an input `{ value }` (an array, or a string for
 * a token or file) or `{ node, output }`. `compileGraph` turns the nodes behind one output into a program that reads a
 * point (`uv`, `position`, `normal`, `tangent`, `bitangent`) and writes that output's channels.
 */

// ── noise (mx_noise.glsl) ─────────────────────────────────────

// Jenkins' lookup3 on int32 lanes; `| 0` keeps every sum mod 2³².
const rotl = ( x, k ) => ( x << k ) | ( x >>> ( 32 - k ) );

function bjfinal( a, b, c ) {

	c ^= b; c = ( c - rotl( b, 14 ) ) | 0;
	a ^= c; a = ( a - rotl( c, 11 ) ) | 0;
	b ^= a; b = ( b - rotl( a, 25 ) ) | 0;
	c ^= b; c = ( c - rotl( b, 16 ) ) | 0;
	a ^= c; a = ( a - rotl( c, 4 ) ) | 0;
	b ^= a; b = ( b - rotl( a, 14 ) ) | 0;
	c ^= b; c = ( c - rotl( b, 24 ) ) | 0;
	return c >>> 0;

}

const MIXED = new Int32Array( 3 );
function bjmix( a, b, c ) {

	a = ( a - c ) | 0; a ^= rotl( c, 4 ); c = ( c + b ) | 0;
	b = ( b - a ) | 0; b ^= rotl( a, 6 ); a = ( a + c ) | 0;
	c = ( c - b ) | 0; c ^= rotl( b, 8 ); b = ( b + a ) | 0;
	a = ( a - c ) | 0; a ^= rotl( c, 16 ); c = ( c + b ) | 0;
	b = ( b - a ) | 0; b ^= rotl( a, 19 ); a = ( a + c ) | 0;
	c = ( c - b ) | 0; c ^= rotl( b, 4 ); b = ( b + a ) | 0;
	MIXED[ 0 ] = a; MIXED[ 1 ] = b; MIXED[ 2 ] = c;

}

const seed = ( n ) => ( 0xdeadbeef + ( n << 2 ) + 13 ) | 0;
const S1 = seed( 1 ), S2 = seed( 2 ), S3 = seed( 3 ), S4 = seed( 4 ), S5 = seed( 5 );

const hash1 = ( x ) => bjfinal( ( S1 + x ) | 0, S1, S1 );
const hash2 = ( x, y ) => bjfinal( ( S2 + x ) | 0, ( S2 + y ) | 0, S2 );
const hash3 = ( x, y, z ) => bjfinal( ( S3 + x ) | 0, ( S3 + y ) | 0, ( S3 + z ) | 0 );

function hash4( x, y, z, xx ) {

	bjmix( ( S4 + x ) | 0, ( S4 + y ) | 0, ( S4 + z ) | 0 );
	return bjfinal( ( MIXED[ 0 ] + xx ) | 0, MIXED[ 1 ], MIXED[ 2 ] );

}

function hash5( x, y, z, xx, yy ) {

	bjmix( ( S5 + x ) | 0, ( S5 + y ) | 0, ( S5 + z ) | 0 );
	return bjfinal( ( MIXED[ 0 ] + xx ) | 0, ( MIXED[ 1 ] + yy ) | 0, MIXED[ 2 ] );

}

const bits01 = ( h ) => h / 4294967295;
const fade = ( t ) => t * t * t * ( t * ( t * 6 - 15 ) + 10 );
const lerp2 = ( v0, v1, v2, v3, s, t ) => ( 1 - t ) * ( v0 * ( 1 - s ) + v1 * s ) + t * ( v2 * ( 1 - s ) + v3 * s );

function grad2( h, x, y ) {

	h &= 7;
	const u = h < 4 ? x : y, v = 2 * ( h < 4 ? y : x );
	return ( h & 1 ? - u : u ) + ( h & 2 ? - v : v );

}

function grad3( h, x, y, z ) {

	h &= 15;
	const u = h < 8 ? x : y, v = h < 4 ? y : ( h === 12 || h === 14 ? x : z );
	return ( h & 1 ? - u : u ) + ( h & 2 ? - v : v );

}

export function perlin2( x, y ) {

	const X = Math.floor( x ), Y = Math.floor( y ), fx = x - X, fy = y - Y;
	return 0.6616 * lerp2(
		grad2( hash2( X, Y ), fx, fy ), grad2( hash2( X + 1, Y ), fx - 1, fy ),
		grad2( hash2( X, Y + 1 ), fx, fy - 1 ), grad2( hash2( X + 1, Y + 1 ), fx - 1, fy - 1 ), fade( fx ), fade( fy ) );

}

export function perlin3( x, y, z ) {

	const X = Math.floor( x ), Y = Math.floor( y ), Z = Math.floor( z ), fx = x - X, fy = y - Y, fz = z - Z;
	const u = fade( fx ), v = fade( fy ), w = fade( fz );
	const near = lerp2(
		grad3( hash3( X, Y, Z ), fx, fy, fz ), grad3( hash3( X + 1, Y, Z ), fx - 1, fy, fz ),
		grad3( hash3( X, Y + 1, Z ), fx, fy - 1, fz ), grad3( hash3( X + 1, Y + 1, Z ), fx - 1, fy - 1, fz ), u, v );
	const far = lerp2(
		grad3( hash3( X, Y, Z + 1 ), fx, fy, fz - 1 ), grad3( hash3( X + 1, Y, Z + 1 ), fx - 1, fy, fz - 1 ),
		grad3( hash3( X, Y + 1, Z + 1 ), fx, fy - 1, fz - 1 ), grad3( hash3( X + 1, Y + 1, Z + 1 ), fx - 1, fy - 1, fz - 1 ), u, v );
	return 0.9820 * ( ( 1 - w ) * near + w * far );

}

const CORNER = new Float64Array( 8 );

/** mx_perlin_noise_vec3 of a 2D point into `out`: a gradient per byte of one hash. */
export function perlinVec2( x, y, out ) {

	const X = Math.floor( x ), Y = Math.floor( y ), fx = x - X, fy = y - Y, u = fade( fx ), v = fade( fy );
	const h0 = hash2( X, Y ), h1 = hash2( X + 1, Y ), h2 = hash2( X, Y + 1 ), h3 = hash2( X + 1, Y + 1 );
	for ( let k = 0, s = 0; k < 3; k ++, s += 8 ) {

		out[ k ] = 0.6616 * lerp2( grad2( ( h0 >>> s ) & 255, fx, fy ), grad2( ( h1 >>> s ) & 255, fx - 1, fy ),
			grad2( ( h2 >>> s ) & 255, fx, fy - 1 ), grad2( ( h3 >>> s ) & 255, fx - 1, fy - 1 ), u, v );

	}

	return out;

}

/** mx_perlin_noise_vec3 of a 3D point into `out`. */
export function perlinVec3( x, y, z, out ) {

	const X = Math.floor( x ), Y = Math.floor( y ), Z = Math.floor( z ), fx = x - X, fy = y - Y, fz = z - Z;
	const u = fade( fx ), v = fade( fy ), w = fade( fz );
	for ( let i = 0; i < 8; i ++ ) CORNER[ i ] = hash3( X + ( i & 1 ), Y + ( ( i >> 1 ) & 1 ), Z + ( i >> 2 ) );
	const gx = fx - 1, gy = fy - 1, gz = fz - 1;
	for ( let k = 0, s = 0; k < 3; k ++, s += 8 ) {

		const near = lerp2(
			grad3( ( CORNER[ 0 ] >>> s ) & 255, fx, fy, fz ), grad3( ( CORNER[ 1 ] >>> s ) & 255, gx, fy, fz ),
			grad3( ( CORNER[ 2 ] >>> s ) & 255, fx, gy, fz ), grad3( ( CORNER[ 3 ] >>> s ) & 255, gx, gy, fz ), u, v );
		const far = lerp2(
			grad3( ( CORNER[ 4 ] >>> s ) & 255, fx, fy, gz ), grad3( ( CORNER[ 5 ] >>> s ) & 255, gx, fy, gz ),
			grad3( ( CORNER[ 6 ] >>> s ) & 255, fx, gy, gz ), grad3( ( CORNER[ 7 ] >>> s ) & 255, gx, gy, gz ), u, v );
		out[ k ] = 0.9820 * ( ( 1 - w ) * near + w * far );

	}

	return out;

}

const fl = Math.floor;

/** mx_cell_noise_float of a point of 1–4 dimensions. */
export function cellFloat( p, n ) {

	if ( n === 1 ) return bits01( hash1( fl( p[ 0 ] ) ) );
	if ( n === 2 ) return bits01( hash2( fl( p[ 0 ] ), fl( p[ 1 ] ) ) );
	if ( n === 3 ) return bits01( hash3( fl( p[ 0 ] ), fl( p[ 1 ] ), fl( p[ 2 ] ) ) );
	return bits01( hash4( fl( p[ 0 ] ), fl( p[ 1 ] ), fl( p[ 2 ] ), fl( p[ 3 ] ) ) );

}

/** mx_cell_noise_vec3 of a point of 1–4 dimensions into `out`. */
export function cellVec3( p, n, out ) {

	for ( let k = 0; k < 3; k ++ ) {

		out[ k ] = bits01( n === 1 ? hash2( fl( p[ 0 ] ), k ) : n === 2 ? hash3( fl( p[ 0 ] ), fl( p[ 1 ] ), k )
			: n === 3 ? hash4( fl( p[ 0 ] ), fl( p[ 1 ] ), fl( p[ 2 ] ), k ) : hash5( fl( p[ 0 ] ), fl( p[ 1 ] ), fl( p[ 2 ] ), fl( p[ 3 ] ), k ) );

	}

	return out;

}

const NOISE = new Float64Array( 3 );

function fractalFloat( p, dims, octaves, lacunarity, diminish, ox, oy, oz ) {

	let x = p[ 0 ] + ox, y = p[ 1 ] + oy, z = dims === 3 ? p[ 2 ] + oz : 0, sum = 0, amplitude = 1;
	for ( let i = 0; i < octaves; i ++ ) {

		sum += amplitude * ( dims === 3 ? perlin3( x, y, z ) : perlin2( x, y ) );
		amplitude *= diminish; x *= lacunarity; y *= lacunarity; z *= lacunarity;

	}

	return sum;

}

/** mx_fractal2d/3d_noise: `channels` 1, 2, 3 or 4 into `out`, the point in `p` (2 or 3 dimensions). */
export function fractal( p, dims, octaves, lacunarity, diminish, channels, out ) {

	if ( channels === 1 || channels === 2 ) {

		out[ 0 ] = fractalFloat( p, dims, octaves, lacunarity, diminish, 0, 0, 0 );
		if ( channels === 2 ) out[ 1 ] = fractalFloat( p, dims, octaves, lacunarity, diminish, 19, 193, 17 );
		return out;

	}

	out[ 0 ] = out[ 1 ] = out[ 2 ] = 0;
	let x = p[ 0 ], y = p[ 1 ], z = dims === 3 ? p[ 2 ] : 0, amplitude = 1;
	for ( let i = 0; i < octaves; i ++ ) {

		if ( dims === 3 ) perlinVec3( x, y, z, NOISE ); else perlinVec2( x, y, NOISE );
		for ( let k = 0; k < 3; k ++ ) out[ k ] += amplitude * NOISE[ k ];
		amplitude *= diminish; x *= lacunarity; y *= lacunarity; z *= lacunarity;

	}

	if ( channels === 4 ) out[ 3 ] = fractalFloat( p, dims, octaves, lacunarity, diminish, 19, 193, 17 );
	return out;

}

const CELL = new Float64Array( 4 ), JIT = new Float64Array( 3 );

/**
 * mx_worley_noise of a 2D or 3D point: the nearest `channels` (1–3) feature points' distances (Euclidean, metric 0),
 * or with style 1 the nearest's cell noise.
 */
export function worley( p, dims, jitter, style, channels, out ) {

	const X = fl( p[ 0 ] ), Y = fl( p[ 1 ] ), Z = dims === 3 ? fl( p[ 2 ] ) : 0;
	const lx = p[ 0 ] - X, ly = p[ 1 ] - Y, lz = dims === 3 ? p[ 2 ] - Z : 0;
	let d0 = 1e6, d1 = 1e6, d2 = 1e6, mx = 0, my = 0, mz = 0;
	for ( let x = - 1; x <= 1; x ++ ) for ( let y = - 1; y <= 1; y ++ ) for ( let z = dims === 3 ? - 1 : 0; z <= ( dims === 3 ? 1 : 0 ); z ++ ) {

		CELL[ 0 ] = x + X; CELL[ 1 ] = y + Y; CELL[ 2 ] = z + Z;
		cellVec3( CELL, dims, JIT );
		const cx = x + ( JIT[ 0 ] - 0.5 ) * jitter + 0.5 - lx, cy = y + ( JIT[ 1 ] - 0.5 ) * jitter + 0.5 - ly;
		const cz = dims === 3 ? z + ( JIT[ 2 ] - 0.5 ) * jitter + 0.5 - lz : 0;
		const d = cx * cx + cy * cy + cz * cz;
		if ( d < d0 ) {

			d2 = d1; d1 = d0; d0 = d; mx = cx; my = cy; mz = cz;

		} else if ( d < d1 ) {

			d2 = d1; d1 = d;

		} else if ( d < d2 ) d2 = d;

	}

	if ( style === 1 ) {

		CELL[ 0 ] = mx + p[ 0 ]; CELL[ 1 ] = my + p[ 1 ]; CELL[ 2 ] = mz + ( dims === 3 ? p[ 2 ] : 0 );
		if ( channels === 1 ) out[ 0 ] = cellFloat( CELL, dims );
		else {

			cellVec3( CELL, dims, JIT );
			for ( let k = 0; k < channels; k ++ ) out[ k ] = JIT[ k ];

		}

		return out;

	}

	out[ 0 ] = Math.sqrt( d0 );
	if ( channels > 1 ) out[ 1 ] = Math.sqrt( d1 );
	if ( channels > 2 ) out[ 2 ] = Math.sqrt( d2 );
	return out;

}

// ── colour (mx_hsv.glsl) ──────────────────────────────────────

function hsvToRgb( h, s, v, out ) {

	if ( s < 0.0001 ) {

		out[ 0 ] = out[ 1 ] = out[ 2 ] = v;
		return out;

	}

	h = 6 * ( h - Math.floor( h ) );
	const hi = Math.trunc( h ), f = h - hi, p = v * ( 1 - s ), q = v * ( 1 - s * f ), t = v * ( 1 - s * ( 1 - f ) );
	switch ( hi ) {

		case 0: out[ 0 ] = v; out[ 1 ] = t; out[ 2 ] = p; break;
		case 1: out[ 0 ] = q; out[ 1 ] = v; out[ 2 ] = p; break;
		case 2: out[ 0 ] = p; out[ 1 ] = v; out[ 2 ] = t; break;
		case 3: out[ 0 ] = p; out[ 1 ] = q; out[ 2 ] = v; break;
		case 4: out[ 0 ] = t; out[ 1 ] = p; out[ 2 ] = v; break;
		default: out[ 0 ] = v; out[ 1 ] = p; out[ 2 ] = q;

	}

	return out;

}

function rgbToHsv( r, g, b, out ) {

	const min = Math.min( r, g, b ), max = Math.max( r, g, b ), delta = max - min;
	const s = max > 0 ? delta / max : 0;
	let h = 0;
	if ( s > 0 ) {

		h = ( r >= max ? ( g - b ) / delta : g >= max ? 2 + ( b - r ) / delta : 4 + ( r - g ) / delta ) / 6;
		if ( h < 0 ) h += 1;

	}

	out[ 0 ] = h; out[ 1 ] = s; out[ 2 ] = max;
	return out;

}

// ── nodes ─────────────────────────────────────────────────────

const TYPE_SIZE = { float: 1, integer: 1, boolean: 1, vector2: 2, vector3: 3, color3: 3, vector4: 4, color4: 4, matrix33: 9, matrix44: 16 };
const HSV = new Float64Array( 3 );
const LUMA = [ 0.2722287, 0.6740818, 0.0536895 ];
const DEG = Math.PI / 180;
const at = ( a, k ) => ( a.length === 1 ? a[ 0 ] : a[ k ] );
const glslSign = ( x ) => ( x > 0 ? 1 : x < 0 ? - 1 : 0 );
const fract = ( x ) => x - Math.floor( x );

/** A node computing each channel of its output from the same channel of each input (one channel stands for all). */
const each = ( f ) => ( { f } );

// `each`'s step, its inputs' arrays bound once: their lengths never change, only their contents.
function elementwise( f, ins, out ) {

	const len = out.length;
	const [ a, b, c, d, e ] = ins;
	const i = ( x ) => ( x.length > 1 ? 1 : 0 );
	const [ sa, sb, sc, sd, se ] = ins.map( i );
	switch ( ins.length ) {

		case 1: return () => {

			for ( let k = 0; k < len; k ++ ) out[ k ] = f( a[ k * sa ] );

		};

		case 2: return () => {

			for ( let k = 0; k < len; k ++ ) out[ k ] = f( a[ k * sa ], b[ k * sb ] );

		};

		case 3: return () => {

			for ( let k = 0; k < len; k ++ ) out[ k ] = f( a[ k * sa ], b[ k * sb ], c[ k * sc ] );

		};

		default: return () => {

			for ( let k = 0; k < len; k ++ ) out[ k ] = f( a[ k * sa ], b[ k * sb ], c[ k * sc ], d[ k * sd ], e?.[ k * se ] );

		};

	}

}

// A default's channels; a geometric one (texcoord, position, normal…) names what the point gives.
const GEOM = { uv: '@uv', P: '@position', N: '@normal', T: '@tangent', B: '@bitangent' };

/**
 * Each node: its inputs' defaults (a number stands for every channel, a string names a geometric default or a token)
 * and `run( I, out, node, pt )`, I its inputs by name. `uses` names what of the point it reads.
 */
const NODES = {

	constant: { inputs: { value: 0 }, run: ( I, out ) => ( I.value ? out.set( I.value.length === out.length ? I.value : Array.from( out, ( _, k ) => at( I.value, k ) ) ) : out.fill( 0 ) ) },
	dot: { inputs: { in: 0 }, run: ( I, out ) => copy( I.in, out ) },
	add: { inputs: { in1: 0, in2: 0 }, run: each( ( a, b ) => a + b ), names: [ 'in1', 'in2' ] },
	subtract: { inputs: { in1: 0, in2: 0 }, run: each( ( a, b ) => a - b ), names: [ 'in1', 'in2' ] },
	multiply: { inputs: { in1: 0, in2: 1 }, run: each( ( a, b ) => a * b ), names: [ 'in1', 'in2' ] },
	divide: { inputs: { in1: 0, in2: 1 }, run: each( ( a, b ) => a / b ), names: [ 'in1', 'in2' ] },
	modulo: { inputs: { in1: 0, in2: 1 }, run: each( ( a, b ) => a - b * Math.floor( a / b ) ), names: [ 'in1', 'in2' ] },
	fract: { inputs: { in: 0 }, run: each( fract ), names: [ 'in' ] },
	invert: { inputs: { in: 0, amount: 1 }, run: each( ( a, x ) => a - x ), names: [ 'amount', 'in' ] },
	absval: { inputs: { in: 0 }, run: each( Math.abs ), names: [ 'in' ] },
	sign: { inputs: { in: 0 }, run: each( glslSign ), names: [ 'in' ] },
	floor: { inputs: { in: 0 }, run: each( Math.floor ), names: [ 'in' ] },
	ceil: { inputs: { in: 0 }, run: each( Math.ceil ), names: [ 'in' ] },
	round: { inputs: { in: 0 }, run: each( ( x ) => Math.sign( x ) * Math.round( Math.abs( x ) ) ), names: [ 'in' ] },
	power: { inputs: { in1: 0, in2: 1 }, run: each( Math.pow ), names: [ 'in1', 'in2' ] },
	safepower: { inputs: { in1: 0, in2: 1 }, run: each( ( a, b ) => glslSign( a ) * Math.abs( a ) ** b ), names: [ 'in1', 'in2' ] },
	sin: { inputs: { in: 0 }, run: each( Math.sin ), names: [ 'in' ] },
	cos: { inputs: { in: 0 }, run: each( Math.cos ), names: [ 'in' ] },
	tan: { inputs: { in: 0 }, run: each( Math.tan ), names: [ 'in' ] },
	asin: { inputs: { in: 0 }, run: each( Math.asin ), names: [ 'in' ] },
	acos: { inputs: { in: 0 }, run: each( Math.acos ), names: [ 'in' ] },
	atan2: {
		inputs: { iny: 0, inx: 1 }, typed: { vector2: { iny: 1, inx: 0 }, vector3: { iny: 1, inx: 0 }, vector4: { iny: 1, inx: 0 } },
		run: each( Math.atan2 ), names: [ 'iny', 'inx' ],
	},
	sqrt: { inputs: { in: 0 }, run: each( Math.sqrt ), names: [ 'in' ] },
	ln: { inputs: { in: 1 }, run: each( Math.log ), names: [ 'in' ] },
	exp: { inputs: { in: 0 }, run: each( Math.exp ), names: [ 'in' ] },
	clamp: { inputs: { in: 0, low: 0, high: 1 }, run: each( ( x, lo, hi ) => Math.min( Math.max( x, lo ), hi ) ), names: [ 'in', 'low', 'high' ] },
	min: { inputs: { in1: 0, in2: 0 }, run: each( Math.min ), names: [ 'in1', 'in2' ] },
	max: { inputs: { in1: 0, in2: 0 }, run: each( Math.max ), names: [ 'in1', 'in2' ] },
	mix: { inputs: { fg: 0, bg: 0, mix: 0 }, run: each( ( f, b, m ) => b * ( 1 - m ) + f * m ), names: [ 'fg', 'bg', 'mix' ] },
	remap: {
		inputs: { in: 0, inlow: 0, inhigh: 1, outlow: 0, outhigh: 1 },
		run: each( ( x, il, ih, ol, oh ) => ol + ( x - il ) * ( oh - ol ) / ( ih - il ) ), names: [ 'in', 'inlow', 'inhigh', 'outlow', 'outhigh' ],
	},
	range: {
		inputs: { in: 0, inlow: 0, inhigh: 1, gamma: 1, outlow: 0, outhigh: 1, doclamp: 0 },
		run: ( I, out ) => {

			for ( let k = 0; k < out.length; k ++ ) {

				const r = ( at( I.in, k ) - at( I.inlow, k ) ) / ( at( I.inhigh, k ) - at( I.inlow, k ) );
				const g = Math.abs( r ) ** ( 1 / at( I.gamma, k ) ) * glslSign( r );
				const ol = at( I.outlow, k ), oh = at( I.outhigh, k ), v = ol + g * ( oh - ol );
				out[ k ] = I.doclamp[ 0 ] ? Math.min( Math.max( v, ol ), oh ) : v;

			}

		},
	},
	smoothstep: {
		inputs: { in: 0, low: 0, high: 1 },
		run: each( ( x, lo, hi ) => {

			if ( x >= hi ) return 1;
			if ( x <= lo ) return 0;
			const t = ( x - lo ) / ( hi - lo );
			return t * t * ( 3 - 2 * t );

		} ), names: [ 'in', 'low', 'high' ],
	},
	contrast: { inputs: { in: 0, amount: 1, pivot: 0.5 }, run: each( ( x, a, p ) => ( x - p ) * a + p ), names: [ 'in', 'amount', 'pivot' ] },
	plus: { inputs: { fg: 0, bg: 0, mix: 1 }, run: each( ( f, b, m ) => m * ( b + f ) + ( 1 - m ) * b ), names: [ 'fg', 'bg', 'mix' ] },
	minus: { inputs: { fg: 0, bg: 0, mix: 1 }, run: each( ( f, b, m ) => m * ( b - f ) + ( 1 - m ) * b ), names: [ 'fg', 'bg', 'mix' ] },
	difference: { inputs: { fg: 0, bg: 0, mix: 1 }, run: each( ( f, b, m ) => m * Math.abs( b - f ) + ( 1 - m ) * b ), names: [ 'fg', 'bg', 'mix' ] },
	screen: { inputs: { fg: 0, bg: 0, mix: 1 }, run: each( ( f, b, m ) => m * ( 1 - ( 1 - f ) * ( 1 - b ) ) + ( 1 - m ) * b ), names: [ 'fg', 'bg', 'mix' ] },
	burn: { inputs: { fg: 0, bg: 0, mix: 1 }, run: each( ( f, b, m ) => ( Math.abs( f ) < 1e-6 ? 0 : m * ( 1 - ( 1 - b ) / f ) + ( 1 - m ) * b ) ), names: [ 'fg', 'bg', 'mix' ] },
	dodge: { inputs: { fg: 0, bg: 0, mix: 1 }, run: each( ( f, b, m ) => ( Math.abs( 1 - f ) < 1e-6 ? 0 : m * ( b / ( 1 - f ) ) + ( 1 - m ) * b ) ), names: [ 'fg', 'bg', 'mix' ] },
	overlay: {
		inputs: { fg: 0, bg: 0, mix: 1 },
		run: each( ( f, b, m ) => ( 1 - m ) * b + m * ( b >= 0.5 ? 1 - 2 * ( 1 - b ) * ( 1 - f ) : 2 * f * b ) ), names: [ 'fg', 'bg', 'mix' ],
	},
	inside: { inputs: { in: 0, mask: 1 }, run: each( ( x, m ) => x * m ), names: [ 'in', 'mask' ] },
	outside: { inputs: { in: 0, mask: 0 }, run: each( ( x, m ) => x * ( 1 - m ) ), names: [ 'in', 'mask' ] },
	in: { inputs: { fg: 0, bg: 0, mix: 1 }, run: ( I, out ) => porterDuff( I, out, ( f, b, k ) => f[ k ] * b[ 3 ] ) },
	mask: { inputs: { fg: 0, bg: 0, mix: 1 }, run: ( I, out ) => porterDuff( I, out, ( f, b, k ) => b[ k ] * f[ 3 ] ) },
	out: { inputs: { fg: 0, bg: 0, mix: 1 }, run: ( I, out ) => porterDuff( I, out, ( f, b, k ) => f[ k ] * ( 1 - b[ 3 ] ) ) },
	over: { inputs: { fg: 0, bg: 0, mix: 1 }, run: ( I, out ) => porterDuff( I, out, ( f, b, k ) => f[ k ] + b[ k ] * ( 1 - f[ 3 ] ) ) },
	matte: {
		inputs: { fg: 0, bg: 0, mix: 1 },
		run: ( I, out ) => porterDuff( I, out, ( f, b, k ) => ( k < 3 ? f[ k ] * f[ 3 ] + b[ k ] * ( 1 - f[ 3 ] ) : f[ 3 ] + b[ 3 ] * ( 1 - f[ 3 ] ) ) ),
	},
	premult: { inputs: { in: [ 0, 0, 0, 1 ] }, run: ( I, out ) => {

		for ( let k = 0; k < 4; k ++ ) out[ k ] = k < 3 ? I.in[ k ] * I.in[ 3 ] : I.in[ 3 ];

	} },
	unpremult: { inputs: { in: [ 0, 0, 0, 1 ] }, run: ( I, out ) => {

		for ( let k = 0; k < 4; k ++ ) out[ k ] = k < 3 && I.in[ 3 ] !== 0 ? I.in[ k ] / I.in[ 3 ] : I.in[ k ];

	} },

	// Vectors
	dotproduct: { inputs: { in1: 0, in2: 0 }, run: ( I, out ) => {

		out[ 0 ] = dotOf( I.in1, I.in2 );

	} },
	magnitude: { inputs: { in: 0 }, run: ( I, out ) => {

		out[ 0 ] = Math.sqrt( dotOf( I.in, I.in ) );

	} },
	distance: { inputs: { in1: 0, in2: 0 }, run: ( I, out ) => {

		let s = 0; for ( let k = 0; k < Math.max( I.in1.length, I.in2.length ); k ++ ) s += ( at( I.in1, k ) - at( I.in2, k ) ) ** 2; out[ 0 ] = Math.sqrt( s );

	} },
	normalize: { inputs: { in: 0 }, run: ( I, out ) => {

		const m = Math.sqrt( dotOf( I.in, I.in ) ); for ( let k = 0; k < out.length; k ++ ) out[ k ] = at( I.in, k ) / m;

	} },
	crossproduct: {
		inputs: { in1: 0, in2: 0 },
		run: ( { in1: a, in2: b }, out ) => {

			out[ 0 ] = a[ 1 ] * b[ 2 ] - a[ 2 ] * b[ 1 ]; out[ 1 ] = a[ 2 ] * b[ 0 ] - a[ 0 ] * b[ 2 ]; out[ 2 ] = a[ 0 ] * b[ 1 ] - a[ 1 ] * b[ 0 ];

		},
	},
	reflect: {
		inputs: { in: [ 1, 0, 0 ], normal: GEOM.N },
		run: ( { in: i, normal: n }, out ) => {

			const d = 2 * dotOf( n, i ); for ( let k = 0; k < 3; k ++ ) out[ k ] = i[ k ] - d * n[ k ];

		},
	},
	refract: {
		inputs: { in: [ 1, 0, 0 ], normal: GEOM.N, ior: 1 },
		run: ( { in: i, normal: n, ior }, out ) => {

			const eta = ior[ 0 ], d = dotOf( n, i ), k2 = 1 - eta * eta * ( 1 - d * d );
			for ( let k = 0; k < 3; k ++ ) out[ k ] = k2 < 0 ? 0 : eta * i[ k ] - ( eta * d + Math.sqrt( k2 ) ) * n[ k ];

		},
	},
	rotate2d: {
		inputs: { in: 0, amount: 0 },
		run: ( I, out ) => {

			const r = I.amount[ 0 ] * DEG, s = Math.sin( r ), c = Math.cos( r ), x = I.in[ 0 ], y = I.in[ 1 ];
			out[ 0 ] = c * x + s * y; out[ 1 ] = - s * x + c * y;

		},
	},
	rotate3d: { inputs: { in: 0, amount: 0, axis: [ 0, 1, 0 ] }, run: ( I, out ) => rotate3( I.in, I.amount[ 0 ] * DEG, I.axis, out ) },
	place2d: {
		inputs: { texcoord: [ 0, 0 ], pivot: [ 0, 0 ], scale: [ 1, 1 ], rotate: 0, offset: [ 0, 0 ], operationorder: 0 },
		run: ( I, out ) => {

			const r = I.rotate[ 0 ] * DEG, s = Math.sin( r ), c = Math.cos( r );
			const turn = ( x, y ) => [ c * x + s * y, - s * x + c * y ];
			let x = I.texcoord[ 0 ] - I.pivot[ 0 ], y = I.texcoord[ 1 ] - at( I.pivot, 1 );
			if ( I.operationorder[ 0 ] >= 1 ) {

				[ x, y ] = turn( x - I.offset[ 0 ], y - at( I.offset, 1 ) );
				x /= I.scale[ 0 ]; y /= at( I.scale, 1 );

			} else {

				[ x, y ] = turn( x / I.scale[ 0 ], y / at( I.scale, 1 ) );
				x -= I.offset[ 0 ]; y -= at( I.offset, 1 );

			}

			out[ 0 ] = x + I.pivot[ 0 ]; out[ 1 ] = y + at( I.pivot, 1 );

		},
	},

	// Channels
	convert: {
		inputs: { in: 0 },
		run: ( I, out ) => {

			for ( let k = 0; k < out.length; k ++ ) out[ k ] = I.in.length === 1 ? I.in[ 0 ] : k < I.in.length ? I.in[ k ] : k === 3 ? 1 : 0;
			// A boolean is true or false: ND_convert_integer_boolean's 3 is true.
			if ( out.isBoolean ) out[ 0 ] = out[ 0 ] !== 0 ? 1 : 0;

		},
	},
	extract: { inputs: { in: 0, index: 0 }, run: ( I, out ) => {

		out[ 0 ] = at( I.in, I.index[ 0 ] );

	} },
	combine2: { inputs: { in1: 0, in2: 0 }, run: ( I, out ) => concat( [ I.in1, I.in2 ], out ) },
	combine3: { inputs: { in1: 0, in2: 0, in3: 0 }, run: ( I, out ) => concat( [ I.in1, I.in2, I.in3 ], out ) },
	combine4: { inputs: { in1: 0, in2: 0, in3: 0, in4: 0 }, run: ( I, out ) => concat( [ I.in1, I.in2, I.in3, I.in4 ], out ) },
	separate2: { inputs: { in: 0 }, run: ( I, out ) => copy( I.in, out ), separate: true },
	separate3: { inputs: { in: 0 }, run: ( I, out ) => copy( I.in, out ), separate: true },
	separate4: { inputs: { in: 0 }, run: ( I, out ) => copy( I.in, out ), separate: true },

	// Logic
	ifgreater: { inputs: { value1: 1, value2: 0, in1: 0, in2: 0 }, run: ( I, out, node ) => choose( I, out, node, I.value1[ 0 ] > I.value2[ 0 ] ) },
	ifgreatereq: { inputs: { value1: 1, value2: 0, in1: 0, in2: 0 }, run: ( I, out, node ) => choose( I, out, node, I.value1[ 0 ] >= I.value2[ 0 ] ) },
	// The boolean forms comparing numbers start unequal (1 and 0), the one comparing booleans equal.
	ifequal: {
		inputs: { value1: 0, value2: 0, in1: 0, in2: 0 }, typed: { boolean: { value1: 1 } }, ids: { ND_ifequal_booleanB: { value1: 0 } },
		run: ( I, out, node ) => choose( I, out, node, I.value1[ 0 ] === I.value2[ 0 ] ),
	},
	switch: {
		inputs: { in1: 0, in2: 0, in3: 0, in4: 0, in5: 0, in6: 0, in7: 0, in8: 0, in9: 0, in10: 0, which: 0 },
		run: ( I, out ) => {

			const which = I.which[ 0 ];
			let pick = null;
			for ( let i = 1; i <= 10 && ! pick; i ++ ) if ( i > which ) pick = I[ `in${i}` ];
			for ( let k = 0; k < out.length; k ++ ) out[ k ] = pick ? at( pick, k ) : 0;

		},
	},
	and: { inputs: { in1: 0, in2: 0 }, run: ( I, out ) => {

		out[ 0 ] = I.in1[ 0 ] && I.in2[ 0 ] ? 1 : 0;

	} },
	or: { inputs: { in1: 0, in2: 0 }, run: ( I, out ) => {

		out[ 0 ] = I.in1[ 0 ] || I.in2[ 0 ] ? 1 : 0;

	} },
	xor: { inputs: { in1: 0, in2: 0 }, run: ( I, out ) => {

		out[ 0 ] = ( ! I.in1[ 0 ] ) !== ( ! I.in2[ 0 ] ) ? 1 : 0;

	} },
	not: { inputs: { in: 0 }, run: ( I, out ) => {

		out[ 0 ] = I.in[ 0 ] ? 0 : 1;

	} },

	// Colour
	luminance: {
		inputs: { in: 0, lumacoeffs: LUMA },
		run: ( I, out ) => {

			const y = dotOf3( I.in, I.lumacoeffs ); out[ 0 ] = out[ 1 ] = out[ 2 ] = y; if ( out.length === 4 ) out[ 3 ] = at( I.in, 3 );

		},
	},
	saturate: {
		inputs: { in: 0, amount: 1, lumacoeffs: LUMA },
		run: ( I, out ) => {

			const y = dotOf3( I.in, I.lumacoeffs ), a = I.amount[ 0 ];
			for ( let k = 0; k < out.length; k ++ ) out[ k ] = k < 3 ? y * ( 1 - a ) + at( I.in, k ) * a : at( I.in, k );

		},
	},
	rgbtohsv: { inputs: { in: 0 }, run: ( I, out ) => {

		rgbToHsv( at( I.in, 0 ), at( I.in, 1 ), at( I.in, 2 ), out ); if ( out.length === 4 ) out[ 3 ] = at( I.in, 3 );

	} },
	hsvtorgb: { inputs: { in: 0 }, run: ( I, out ) => {

		hsvToRgb( at( I.in, 0 ), at( I.in, 1 ), at( I.in, 2 ), out ); if ( out.length === 4 ) out[ 3 ] = at( I.in, 3 );

	} },
	hsvadjust: {
		inputs: { in: 0, amount: [ 0, 1, 1 ] },
		run: ( I, out ) => {

			const hsv = rgbToHsv( at( I.in, 0 ), at( I.in, 1 ), at( I.in, 2 ), HSV ), a = I.amount;
			hsvToRgb( hsv[ 0 ] + at( a, 0 ), hsv[ 1 ] * at( a, 1 ), hsv[ 2 ] * at( a, 2 ), out );
			if ( out.length === 4 ) out[ 3 ] = at( I.in, 3 );

		},
	},

	// Geometry: the point's own, objects and worlds alike (a bake's point is in the space it is baked in).
	texcoord: { inputs: { index: 0 }, uses: 'uv', run: ( I, out, node, pt ) => {

		out[ 0 ] = pt.uv[ 0 ]; out[ 1 ] = pt.uv[ 1 ]; if ( out.length === 3 ) out[ 2 ] = 0;

	} },
	position: { inputs: { space: 'object' }, uses: 'position', run: ( I, out, node, pt ) => copy( pt.position, out ) },
	normal: { inputs: { space: 'object' }, uses: 'normal', run: ( I, out, node, pt ) => copy( pt.normal, out ) },
	tangent: { inputs: { space: 'object', index: 0 }, uses: 'tangent', run: ( I, out, node, pt ) => copy( pt.tangent, out ) },
	bitangent: { inputs: { space: 'object', index: 0 }, uses: 'bitangent', run: ( I, out, node, pt ) => copy( pt.bitangent, out ) },
	transformpoint: { inputs: { in: 0, fromspace: '', tospace: '' }, uses: 'space', run: ( I, out ) => copy( I.in, out ) },
	transformvector: { inputs: { in: 0, fromspace: '', tospace: '' }, uses: 'space', run: ( I, out ) => copy( I.in, out ) },
	transformnormal: { inputs: { in: [ 0, 0, 1 ], fromspace: '', tospace: '' }, uses: 'space', run: ( I, out ) => copy( I.in, out ) },
	time: { inputs: { fps: 24 }, run: ( I, out ) => {

		out[ 0 ] = 0;

	} },
	frame: { inputs: {}, run: ( I, out ) => {

		out[ 0 ] = 1;

	} },

	// Procedural
	ramplr: { inputs: { valuel: 0, valuer: 0, texcoord: GEOM.uv }, run: ( I, out ) => lerpInto( I.valuel, I.valuer, clamp01( I.texcoord[ 0 ] ), out ) },
	// As MaterialX's own code has them: valuet at v = 0 (mx_ramptb, mx_splittb).
	ramptb: { inputs: { valuet: 0, valueb: 0, texcoord: GEOM.uv }, run: ( I, out ) => lerpInto( I.valuet, I.valueb, clamp01( I.texcoord[ 1 ] ), out ) },
	splitlr: { inputs: { valuel: 0, valuer: 0, center: 0.5, texcoord: GEOM.uv }, run: ( I, out ) => lerpInto( I.valuel, I.valuer, I.texcoord[ 0 ] >= I.center[ 0 ] ? 1 : 0, out ) },
	splittb: { inputs: { valuet: 0, valueb: 0, center: 0.5, texcoord: GEOM.uv }, run: ( I, out ) => lerpInto( I.valuet, I.valueb, I.texcoord[ 1 ] >= I.center[ 0 ] ? 1 : 0, out ) },
	ramp4: {
		inputs: { valuetl: 0, valuetr: 0, valuebl: 0, valuebr: 0, texcoord: GEOM.uv },
		run: ( I, out ) => {

			const s = clamp01( I.texcoord[ 0 ] ), t = clamp01( I.texcoord[ 1 ] );
			for ( let k = 0; k < out.length; k ++ ) {

				const top = at( I.valuetl, k ) * ( 1 - s ) + at( I.valuetr, k ) * s, bottom = at( I.valuebl, k ) * ( 1 - s ) + at( I.valuebr, k ) * s;
				out[ k ] = top * ( 1 - t ) + bottom * t;

			}

		},
	},
	checkerboard: {
		inputs: { color1: [ 1, 1, 1 ], color2: [ 0, 0, 0 ], uvtiling: [ 8, 8 ], uvoffset: [ 0, 0 ], texcoord: GEOM.uv },
		run: ( I, out ) => {

			const x = Math.floor( I.texcoord[ 0 ] * I.uvtiling[ 0 ] - I.uvoffset[ 0 ] ), y = Math.floor( I.texcoord[ 1 ] * at( I.uvtiling, 1 ) - at( I.uvoffset, 1 ) );
			const m = ( x + y ) - 2 * Math.floor( ( x + y ) / 2 );
			lerpInto( I.color2, I.color1, m, out );

		},
	},
	noise2d: {
		inputs: { amplitude: 1, pivot: 0, texcoord: GEOM.uv },
		run: ( I, out ) => {

			const x = I.texcoord[ 0 ], y = I.texcoord[ 1 ];
			if ( out.length === 1 ) out[ 0 ] = perlin2( x, y );
			else {

				perlinVec2( x, y, out );
				if ( out.length === 4 ) out[ 3 ] = perlin2( x + 19, y + 73 );

			}

			for ( let k = 0; k < out.length; k ++ ) out[ k ] = out[ k ] * at( I.amplitude, k ) + I.pivot[ 0 ];

		},
	},
	noise3d: {
		inputs: { amplitude: 1, pivot: 0, position: GEOM.P },
		run: ( I, out ) => {

			const [ x, y, z ] = I.position;
			if ( out.length === 1 ) out[ 0 ] = perlin3( x, y, z );
			else {

				perlinVec3( x, y, z, out );
				if ( out.length === 4 ) out[ 3 ] = perlin3( x + 19, y + 73, z + 29 );

			}

			for ( let k = 0; k < out.length; k ++ ) out[ k ] = out[ k ] * at( I.amplitude, k ) + I.pivot[ 0 ];

		},
	},
	fractal2d: {
		inputs: { amplitude: 1, octaves: 3, lacunarity: 2, diminish: 0.5, texcoord: GEOM.uv },
		run: ( I, out ) => {

			fractal( I.texcoord, 2, Math.trunc( I.octaves[ 0 ] ), I.lacunarity[ 0 ], I.diminish[ 0 ], out.length, out );
			for ( let k = 0; k < out.length; k ++ ) out[ k ] *= at( I.amplitude, k );

		},
	},
	fractal3d: {
		inputs: { amplitude: 1, octaves: 3, lacunarity: 2, diminish: 0.5, position: GEOM.P },
		run: ( I, out ) => {

			fractal( I.position, 3, Math.trunc( I.octaves[ 0 ] ), I.lacunarity[ 0 ], I.diminish[ 0 ], out.length, out );
			for ( let k = 0; k < out.length; k ++ ) out[ k ] *= at( I.amplitude, k );

		},
	},
	cellnoise2d: { inputs: { texcoord: GEOM.uv }, run: ( I, out ) => cellOut( I.texcoord, 2, out ) },
	cellnoise3d: { inputs: { position: GEOM.P }, run: ( I, out ) => cellOut( I.position, 3, out ) },
	worleynoise2d: { inputs: { texcoord: GEOM.uv, jitter: 1, style: 0 }, run: ( I, out ) => worley( I.texcoord, 2, I.jitter[ 0 ], I.style[ 0 ], out.length, out ) },
	worleynoise3d: { inputs: { position: GEOM.P, jitter: 1, style: 0 }, run: ( I, out ) => worley( I.position, 3, I.jitter[ 0 ], I.style[ 0 ], out.length, out ) },

	// Images: sampled by the caller's reader (`image( node )`), the default where it has none.
	image: { inputs: { file: '', default: 0, texcoord: GEOM.uv, uaddressmode: 'periodic', vaddressmode: 'periodic', filtertype: 'linear' }, image: true },
	tiledimage: {
		inputs: { file: '', default: 0, texcoord: GEOM.uv, uvtiling: [ 1, 1 ], uvoffset: [ 0, 0 ], realworldimagesize: [ 1, 1 ], realworldtilesize: [ 1, 1 ], filtertype: 'linear' },
		image: true,
	},

};

function cellOut( p, dims, out ) {

	if ( out.length === 1 ) out[ 0 ] = cellFloat( p, dims );
	else cellVec3( p, dims, out );

}

const clamp01 = ( x ) => Math.min( Math.max( x, 0 ), 1 );
const dotOf = ( a, b ) => {

	let s = 0; for ( let k = 0; k < Math.max( a.length, b.length ); k ++ ) s += at( a, k ) * at( b, k ); return s;

};

const dotOf3 = ( a, b ) => at( a, 0 ) * b[ 0 ] + at( a, 1 ) * b[ 1 ] + at( a, 2 ) * b[ 2 ];

function copy( from, out ) {

	for ( let k = 0; k < out.length; k ++ ) out[ k ] = at( from, k ) ?? 0;

}

function concat( parts, out ) {

	let k = 0;
	for ( const p of parts ) for ( let i = 0; i < p.length && k < out.length; i ++ ) out[ k ++ ] = p[ i ];

}

function lerpInto( a, b, t, out ) {

	for ( let k = 0; k < out.length; k ++ ) out[ k ] = at( a, k ) * ( 1 - t ) + at( b, k ) * t;

}

function choose( I, out, node, yes ) {

	// A boolean form with nothing to choose between (ifgreater_boolean) gives the test itself.
	if ( out.isBoolean && ! node.inputs.in1 && ! node.inputs.in2 ) out[ 0 ] = yes ? 1 : 0;
	else for ( let k = 0; k < out.length; k ++ ) out[ k ] = at( yes ? I.in1 : I.in2, k );

}

function porterDuff( I, out, f ) {

	const fg = [ 0, 1, 2, 3 ].map( ( k ) => at( I.fg, k ) ), bg = [ 0, 1, 2, 3 ].map( ( k ) => at( I.bg, k ) ), m = I.mix[ 0 ];
	for ( let k = 0; k < 4; k ++ ) out[ k ] = f( fg, bg, k ) * m + bg[ k ] * ( 1 - m );

}

function rotate3( v, angle, axis, out ) {

	const len = Math.hypot( axis[ 0 ], axis[ 1 ], axis[ 2 ] ) || 1;
	const x = axis[ 0 ] / len, y = axis[ 1 ] / len, z = axis[ 2 ] / len, s = Math.sin( angle ), c = Math.cos( angle ), oc = 1 - c;
	const [ a, b, d ] = [ v[ 0 ], v[ 1 ], v[ 2 ] ];
	out[ 0 ] = ( oc * x * x + c ) * a + ( oc * x * y + z * s ) * b + ( oc * z * x - y * s ) * d;
	out[ 1 ] = ( oc * x * y - z * s ) * a + ( oc * y * y + c ) * b + ( oc * y * z + x * s ) * d;
	out[ 2 ] = ( oc * z * x + y * s ) * a + ( oc * y * z - x * s ) * b + ( oc * z * z + c ) * d;

}

/**
 * The inputs a node of `type` reads and their defaults (MaterialX 1.39's nodedefs), for the categories run here; `id`,
 * its nodedef's name where a form's defaults are its own.
 */
export const nodeInputs = ( category, type, id = null ) => ( NODES[ category ] ? { ...NODES[ category ].inputs, ...NODES[ category ].typed?.[ type ], ...NODES[ category ].ids?.[ id ] } : null );

const SEPARATE_OUTPUTS = { outx: 0, outy: 1, outz: 2, outw: 3, outr: 0, outg: 1, outb: 2, outa: 3 };

/**
 * The program computing `root` (`{ node, output }`): `run()` returns its channels at `point` (a view reused per call;
 * write `point.uv`, `.position`, `.normal`, `.tangent` and `.bitangent` first).
 * `image( node )` gives a node's sampler — `sample( u, v, out )` writing the image's channels at (u, v), v up — or
 * null. Nodes this evaluator does not run are listed in `unsupported` and give zeros; `uses` lists what of the point
 * the graph reads ('uv', 'position', 'normal', 'tangent', 'bitangent', 'space').
 * @param {{ node: object, output?: string }} root
 * @param {{ image?: function(object): ({ sample: function(number, number, Float64Array): void } | null) }} [options]
 */
export function compileGraph( root, { image = () => null } = {} ) {

	const compiled = new Map();
	const steps = [];
	// The point the program reads: the caller writes it before each run.
	const point = { uv: new Float64Array( 2 ), position: new Float64Array( 3 ), normal: Float64Array.of( 0, 0, 1 ), tangent: Float64Array.of( 1, 0, 0 ), bitangent: Float64Array.of( 0, 1, 0 ) };
	const unsupported = new Set();
	const uses = new Set();
	const pending = new Set();

	const valueOf = ( value, size ) => {

		if ( typeof value === 'boolean' ) value = value ? 1 : 0;
		const a = typeof value === 'number' ? [ value ] : Array.isArray( value ) || ArrayBuffer.isView( value ) ? Array.from( value, Number ) : null;
		if ( ! a ) return null;
		return Float64Array.from( a.length === 1 || ! size ? a : Array.from( { length: size }, ( _, k ) => a[ k ] ?? 0 ) );

	};

	function geometric( name ) {

		const key = name.slice( 1 );
		uses.add( key );
		return key;

	}

	function compile( node ) {

		if ( compiled.has( node ) ) return compiled.get( node );
		if ( pending.has( node ) ) throw new Error( `MaterialX graph loops through "${node.name}"` );
		pending.add( node );
		const def = NODES[ node.category ];
		const size = TYPE_SIZE[ node.type ] ?? 1;
		const out = new Float64Array( def?.separate ? 4 : size );
		if ( node.type === 'boolean' ) out.isBoolean = true;
		if ( ! def ) {

			unsupported.add( node.category );
			const entry = { out };
			compiled.set( node, entry );
			pending.delete( node );
			return entry;

		}

		if ( def.uses ) uses.add( def.uses );
		const I = {};
		const strings = {};
		for ( const [ name, dflt ] of Object.entries( nodeInputs( node.category, node.type, node.id ) ) ) {

			const input = node.inputs?.[ name ];
			if ( input?.node ) I[ name ] = source( input );
			else if ( input && typeof input.value === 'string' ) strings[ name ] = input.value;
			else if ( input && input.value !== undefined && input.value !== null ) I[ name ] = valueOf( input.value ) ?? valueOf( typeof dflt === 'string' ? 0 : dflt );
			else if ( typeof dflt === 'string' && dflt.startsWith( '@' ) ) I[ name ] = point[ geometric( dflt ) ];
			else if ( typeof dflt === 'string' ) strings[ name ] = dflt;
			else I[ name ] = valueOf( dflt );

		}

		// A string input that names a number (an enum given as its index).
		for ( const [ name, s ] of Object.entries( strings ) ) if ( ! I[ name ] && /^-?\d+(\.\d+)?$/.test( s ) ) I[ name ] = Float64Array.of( Number( s ) );

		let run = def.run;
		if ( def.image ) {

			const sampler = image( node );
			const fallback = I.default;
			const tiled = node.category === 'tiledimage';
			run = ( J, o ) => {

				if ( ! sampler ) return copy( fallback, o );
				let u = J.texcoord[ 0 ], v = J.texcoord[ 1 ];
				if ( tiled ) {

					// NG_tiledimage: ( uv · tiling − offset ) / real-world image size · real-world tile size.
					u = ( u * J.uvtiling[ 0 ] - J.uvoffset[ 0 ] ) / J.realworldimagesize[ 0 ] * J.realworldtilesize[ 0 ];
					v = ( v * at( J.uvtiling, 1 ) - at( J.uvoffset, 1 ) ) / at( J.realworldimagesize, 1 ) * at( J.realworldtilesize, 1 );

				}

				sampler.sample( u, v, o );

			};

		}

		const entry = { out, node };
		steps.push( def.names ? elementwise( def.run.f, def.names.map( ( name ) => I[ name ] ), out ) : () => run( I, out, node, point ) );
		compiled.set( node, entry );
		pending.delete( node );
		return entry;

	}

	function source( { node, output } ) {

		const { out } = compile( node );
		if ( NODES[ node.category ]?.separate ) return out.subarray( SEPARATE_OUTPUTS[ output ] ?? 0, ( SEPARATE_OUTPUTS[ output ] ?? 0 ) + 1 );
		return out;

	}

	const result = source( root );
	const channels = result.length;
	return {
		channels,
		uses,
		unsupported,
		nodes: compiled.size,
		point,
		run() {

			for ( let i = 0; i < steps.length; i ++ ) steps[ i ]();
			return result;

		},
	};

}

// ── bakes ─────────────────────────────────────────────────────

const srgbToLinear = ( v ) => ( v <= 0.04045 ? v / 12.92 : ( ( v + 0.055 ) / 1.055 ) ** 2.4 );

const WRAP = {
	repeat: ( x ) => x - Math.floor( x ),
	clamp: ( x ) => Math.min( Math.max( x, 0 ), 1 ),
	black: ( x ) => Math.min( Math.max( x, 0 ), 1 ),
	mirror: ( x ) => {

		const t = x - 2 * Math.floor( x / 2 );
		return t > 1 ? 2 - t : t;

	},
};

/**
 * An image node's reader: bilinear between texel centres, v up, each axis wrapped as its address mode says ('repeat',
 * 'mirror', 'clamp', or 'black' — MaterialX's constant — giving `fallback` outside the unit square). `pixels` is
 * `{ data, width, height, float, topDown }`, 8-bit values decoded from sRGB where `srgb` (alpha never).
 */
export function imageSampler( pixels, { wrapS, wrapT, srgb, fallback = [ 0 ] } ) {

	const { data, width: w, height: h } = pixels;
	const stride = data.length / ( w * h );
	const unit = pixels.float ? null : Float64Array.from( { length: 256 }, ( _, i ) => ( srgb ? srgbToLinear( i / 255 ) : i / 255 ) );
	const value = ( i, k ) => {

		const c = stride === 1 ? ( k < 3 ? 0 : - 1 ) : stride === 2 ? ( k < 3 ? 0 : 1 ) : k < stride ? k : - 1;
		if ( c < 0 ) return 1;
		const v = data[ i * stride + c ];
		return unit ? ( k === 3 ? v / 255 : unit[ v ] ) : v;

	};

	const wrapU = WRAP[ wrapS ] ?? WRAP.repeat, wrapV = WRAP[ wrapT ] ?? WRAP.repeat;
	const tiles = ( mode ) => ! mode || mode === 'repeat';
	const col = ( x ) => ( tiles( wrapS ) ? ( ( x % w ) + w ) % w : Math.min( Math.max( x, 0 ), w - 1 ) );
	const row = ( y ) => ( tiles( wrapT ) ? ( ( y % h ) + h ) % h : Math.min( Math.max( y, 0 ), h - 1 ) );
	return {
		width: w, height: h,
		sample( u, v, out ) {

			if ( ( wrapS === 'black' && ( u < 0 || u > 1 ) ) || ( wrapT === 'black' && ( v < 0 || v > 1 ) ) ) {

				for ( let k = 0; k < out.length; k ++ ) out[ k ] = fallback[ fallback.length === 1 ? 0 : k ] ?? 0;
				return;

			}

			const s = wrapU( u ) * w - 0.5, t = ( pixels.topDown === false ? wrapV( v ) : 1 - wrapV( v ) ) * h - 0.5;
			const x0 = Math.floor( s ), y0 = Math.floor( t ), fx = s - x0, fy = t - y0;
			const i00 = row( y0 ) * w + col( x0 ), i10 = row( y0 ) * w + col( x0 + 1 ), i01 = row( y0 + 1 ) * w + col( x0 ), i11 = row( y0 + 1 ) * w + col( x0 + 1 );
			for ( let k = 0; k < out.length; k ++ ) {

				out[ k ] = ( value( i00, k ) * ( 1 - fx ) + value( i10, k ) * fx ) * ( 1 - fy ) + ( value( i01, k ) * ( 1 - fx ) + value( i11, k ) * fx ) * fy;

			}

		},
	};

}

/**
 * Rows j0..j1 of a bake, rows top first, into `out` from row j0 on: texel (i, j) is the graph at uv = `from` · its
 * centre (an affine map in UV_IDENTITY's layout, [ a, b, c, d, e, f ]). `use` 'color' writes sRGB bytes ('coloralpha'
 * with the fourth channel as linear alpha), 'scalar' the first channel in all four, 'normal' three channels as they
 * are (alpha 255). 'height' writes the first
 * channel as floats, one a texel. `encode( v )`, linear → sRGB byte, for colours, after dividing by `gain` (a colour past
 * 1 kept as a map up to 1 and a factor).
 */
export function bakeGraphRows( program, { width, height, from: m, use, gain = 1 }, j0, j1, out, encode ) {

	const uv = program.point.uv;
	const n = program.channels;
	for ( let j = j0, o = 0; j < j1; j ++ ) {

		const y = 1 - ( j + 0.5 ) / height;
		for ( let i = 0; i < width; i ++ ) {

			const x = ( i + 0.5 ) / width;
			uv[ 0 ] = m[ 0 ] * x + m[ 1 ] * y + m[ 2 ];
			uv[ 1 ] = m[ 3 ] * x + m[ 4 ] * y + m[ 5 ];
			const v = program.run();
			if ( use === 'height' ) {

				out[ o ++ ] = v[ 0 ];
				continue;

			}

			if ( use === 'color' || use === 'coloralpha' ) for ( let k = 0; k < 3; k ++ ) out[ o + k ] = encode( v[ n < 3 ? 0 : k ] / gain );
			else for ( let k = 0; k < 3; k ++ ) out[ o + k ] = Math.round( 255 * Math.min( 1, Math.max( 0, v[ use === 'normal' && n >= 3 ? k : 0 ] ) ) );
			// A scalar in alpha too: sheen roughness and specular intensity are read from there; a colour's own alpha linear.
			out[ o + 3 ] = use === 'scalar' ? out[ o ] : use === 'coloralpha' ? Math.round( 255 * Math.min( 1, Math.max( 0, v[ 3 ] ) ) ) : 255;
			o += 4;

		}

	}

}

/** A graph as data a worker can take: `{ nodes, root }`, inputs naming nodes by their place in `nodes`. */
export function packGraph( root ) {

	const index = new Map(), nodes = [];
	const add = ( node ) => {

		if ( index.has( node ) ) return index.get( node );
		const at = nodes.length;
		index.set( node, at );
		// The nodedef id too: a form's own defaults go by it (ifequal's boolean forms).
		const packed = { category: node.category, type: node.type, name: node.name, id: node.id, inputs: {} };
		nodes.push( packed );
		for ( const [ name, input ] of Object.entries( node.inputs ) ) {

			packed.inputs[ name ] = input.node ? { node: add( input.node ), output: input.output } : { value: input.value };

		}

		return at;

	};

	return { nodes, root: { node: add( root.node ), output: root.output }, index };

}

/** packGraph's data as a graph again: the root `{ node, output }`, each node carrying its place as `index`. */
export function unpackGraph( { nodes, root } ) {

	const built = nodes.map( ( n, index ) => ( { ...n, index, inputs: {} } ) );
	nodes.forEach( ( n, i ) => {

		for ( const [ name, input ] of Object.entries( n.inputs ) ) built[ i ].inputs[ name ] = input.node !== undefined ? { node: built[ input.node ], output: input.output } : input;

	} );
	return { node: built[ root.node ], output: root.output };

}

const sizeOf = ( ref ) => ( ref.node ? ( NODES[ ref.node.category ]?.separate ? 1 : TYPE_SIZE[ ref.node.type ] ?? 1 ) : null );

/**
 * `root` with what its constants decide taken out: a mix by 0 or 1 is its side, a conditional or switch with constant
 * tests its choice, an add of 0 or a multiply by 1 its other input, a multiply by 0 zero, and a node of constants its
 * value. A node nothing below it changed stays the same object, so a caller can tell an untouched branch. Returns a
 * ref `{ node, output }`, or `{ value }` where the whole graph is a constant.
 */
export function simplifyGraph( root ) {

	const memo = new Map();
	const visit = ( ref ) => {

		if ( ! ref.node ) return ref;
		if ( ! memo.has( ref.node ) ) {

			// A loop back to a node being reduced keeps it as it is; compiling it later refuses the loop.
			memo.set( ref.node, { node: ref.node } );
			memo.set( ref.node, reduce( ref.node ) );

		}

		const done = memo.get( ref.node );
		return done.node === ref.node ? ref : done.node ? { node: done.node, output: done.output ?? ref.output } : done;

	};

	function reduce( node ) {

		const def = NODES[ node.category ];
		const inputs = {};
		let changed = false;
		for ( const [ name, input ] of Object.entries( node.inputs ) ) {

			inputs[ name ] = visit( input );
			if ( inputs[ name ] !== input ) changed = true;

		}

		const self = changed ? { ...node, inputs } : node;
		if ( ! def || ! TYPE_SIZE[ node.type ] ) return { node: self };
		const dflts = nodeInputs( node.category, node.type, node.id );
		const given = ( name ) => inputs[ name ] ?? ( typeof dflts[ name ] === 'string' ? null : { value: dflts[ name ] } );
		const constant = ( name ) => {

			let v = given( name );
			// A constant node's value, as the readers see through one.
			if ( v?.node?.category === 'constant' && ! v.node.inputs.value?.node ) v = { value: v.node.inputs.value?.value ?? 0 };
			if ( ! v || v.node || typeof v.value === 'string' ) return null;
			const a = ( typeof v.value === 'object' && v.value !== null ? Array.from( v.value ) : [ v.value ] ).map( ( x ) => ( typeof x === 'boolean' ? + x : x ) );
			return a.every( ( x ) => typeof x === 'number' ) ? a : null;

		};

		const all = ( name, x ) => constant( name )?.every( ( v ) => v === x ) ?? false;
		// A side stands for the node only where it gives the node's own channels.
		const side = ( name ) => {

			const v = given( name );
			return v && ( ! v.node || sizeOf( v ) === TYPE_SIZE[ node.type ] ) ? v : null;

		};

		let pick = null;
		const c = node.category;
		if ( c === 'mix' && constant( 'mix' )?.length === 1 ) {

			const m = constant( 'mix' )[ 0 ];
			if ( m === 0 ) pick = side( 'bg' );
			else if ( m === 1 ) pick = side( 'fg' );

		} else if ( ( c === 'ifgreater' || c === 'ifgreatereq' || c === 'ifequal' ) && node.type !== 'boolean' && constant( 'value1' ) && constant( 'value2' ) ) {

			const a = constant( 'value1' )[ 0 ], b = constant( 'value2' )[ 0 ];
			pick = side( ( c === 'ifgreater' ? a > b : c === 'ifgreatereq' ? a >= b : a === b ) ? 'in1' : 'in2' );

		} else if ( c === 'switch' && constant( 'which' ) ) {

			const which = constant( 'which' )[ 0 ];
			let chosen = null;
			for ( let i = 1; i <= 10 && ! chosen; i ++ ) if ( i > which ) chosen = `in${i}`;
			pick = chosen ? side( chosen ) : { value: 0 };

		} else if ( ( c === 'add' || c === 'subtract' ) && all( 'in2', 0 ) ) pick = side( 'in1' );
		else if ( c === 'add' && all( 'in1', 0 ) ) pick = side( 'in2' );
		else if ( c === 'multiply' && ( all( 'in1', 0 ) || all( 'in2', 0 ) ) ) pick = { value: 0 };
		else if ( ( c === 'multiply' || c === 'divide' ) && all( 'in2', 1 ) ) pick = side( 'in1' );
		else if ( c === 'multiply' && all( 'in1', 1 ) ) pick = side( 'in2' );
		else if ( c === 'dot' ) pick = side( 'in' );
		if ( pick ) return pick.node ? { node: pick.node, output: pick.output } : { value: pick.value };

		// A node of constants is its value; a constant node stays one, so the branches reading it stay as written.
		if ( c !== 'constant' && ! def.image && ! def.separate && Object.values( inputs ).every( ( i ) => ! i.node ) ) {

			const program = compileGraph( { node: self, output: 'out' } );
			if ( ! program.uses.size && ! program.unsupported.size ) return { value: Array.from( program.run() ) };

		}

		return { node: self };

	}

	return visit( root );

}

const E1 = new Float64Array( 3 ), E2 = new Float64Array( 3 ), T = new Float64Array( 3 ), B = new Float64Array( 3 ), F = new Float64Array( 3 );
const G = new Float64Array( 3 ), H = new Float64Array( 3 );

function unit( v ) {

	const l = Math.hypot( v[ 0 ], v[ 1 ], v[ 2 ] ) || 1;
	v[ 0 ] /= l; v[ 1 ] /= l; v[ 2 ] /= l;

}

/**
 * Rows r0..r1 (top first) of a graph baked into a mesh's uvs (`size`² texels, the uvs wrapped into it): each triangle of
 * `mesh` ({ P, I, UV, N }) drawn in uv, each texel it covers the graph at the surface point there — position and normal
 * in the mesh's own space, tangent and bitangent along u and v. Writes the band's `values` (3 a texel, 1 for 'height')
 * and `covered` (1 a texel covered). 'world' writes a normal the graph computes in the frame a normal map is read in
 * (tangent, bitangent, normal), each axis 0–1; 'scalar' the first channel in all three.
 */
export function bakeMeshRows( program, { P, I, UV, N }, { size, use }, r0, r1, values, covered ) {

	const { uv, position, normal, tangent, bitangent } = program.point;
	const n = program.channels;
	const per = use === 'height' ? 1 : 3;
	for ( let t = 0; t < I.length; t += 3 ) {

		const a = I[ t ], b = I[ t + 1 ], c = I[ t + 2 ];
		const ua = UV[ 2 * a ], va = UV[ 2 * a + 1 ], ub = UV[ 2 * b ], vb = UV[ 2 * b + 1 ], uc = UV[ 2 * c ], vc = UV[ 2 * c + 1 ];
		const area = ( ub - ua ) * ( vc - va ) - ( uc - ua ) * ( vb - va );
		if ( ! ( Math.abs( area ) > 1e-12 ) ) continue;
		const y0 = Math.floor( Math.min( va, vb, vc ) * size - 0.5 ), y1 = Math.ceil( Math.max( va, vb, vc ) * size - 0.5 );
		const x0 = Math.floor( Math.min( ua, ub, uc ) * size - 0.5 ), x1 = Math.ceil( Math.max( ua, ub, uc ) * size - 0.5 );
		if ( ( x1 - x0 + 1 ) * ( y1 - y0 + 1 ) > 4 * size * size ) continue;
		// The triangle's frame: its facet normal, and the directions u and v run along it.
		for ( let k = 0; k < 3; k ++ ) {

			E1[ k ] = P[ 3 * b + k ] - P[ 3 * a + k ];
			E2[ k ] = P[ 3 * c + k ] - P[ 3 * a + k ];

		}

		F[ 0 ] = E1[ 1 ] * E2[ 2 ] - E1[ 2 ] * E2[ 1 ]; F[ 1 ] = E1[ 2 ] * E2[ 0 ] - E1[ 0 ] * E2[ 2 ]; F[ 2 ] = E1[ 0 ] * E2[ 1 ] - E1[ 1 ] * E2[ 0 ];
		unit( F );
		const du1 = ub - ua, dv1 = vb - va, du2 = uc - ua, dv2 = vc - va;
		for ( let k = 0; k < 3; k ++ ) {

			T[ k ] = ( E1[ k ] * dv2 - E2[ k ] * dv1 ) / area;
			B[ k ] = ( E2[ k ] * du1 - E1[ k ] * du2 ) / area;

		}

		unit( T ); unit( B );
		for ( let y = y0; y <= y1; y ++ ) {

			// The texel row, wrapped into the map, top first: only the band's.
			const ty = size - 1 - ( ( ( y % size ) + size ) % size );
			if ( ty < r0 || ty >= r1 ) continue;
			const v = ( y + 0.5 ) / size;
			for ( let x = x0; x <= x1; x ++ ) {

				const u = ( x + 0.5 ) / size;
				const wb = ( ( u - ua ) * ( vc - va ) - ( uc - ua ) * ( v - va ) ) / area;
				const wc = ( ( ub - ua ) * ( v - va ) - ( u - ua ) * ( vb - va ) ) / area;
				const wa = 1 - wb - wc;
				if ( wa < - 1e-6 || wb < - 1e-6 || wc < - 1e-6 ) continue;
				for ( let k = 0; k < 3; k ++ ) {

					position[ k ] = wa * P[ 3 * a + k ] + wb * P[ 3 * b + k ] + wc * P[ 3 * c + k ];
					normal[ k ] = N ? wa * N[ 3 * a + k ] + wb * N[ 3 * b + k ] + wc * N[ 3 * c + k ] : F[ k ];
					tangent[ k ] = T[ k ];
					bitangent[ k ] = B[ k ];

				}

				unit( normal );
				uv[ 0 ] = u; uv[ 1 ] = v;
				const out = program.run();
				const texel = ( ty - r0 ) * size + ( ( x % size ) + size ) % size;
				covered[ texel ] = 1;
				const o = per * texel;
				if ( use === 'height' ) values[ o ] = out[ 0 ];
				else if ( use === 'world' ) {

					// The frame the engine reads a normal map in (tangentFrame): u's axis made perpendicular to the
					// normal, the bitangent N × T turned to v's side.
					const nt = normal[ 0 ] * T[ 0 ] + normal[ 1 ] * T[ 1 ] + normal[ 2 ] * T[ 2 ];
					for ( let k = 0; k < 3; k ++ ) G[ k ] = T[ k ] - nt * normal[ k ];
					unit( G );
					H[ 0 ] = normal[ 1 ] * G[ 2 ] - normal[ 2 ] * G[ 1 ]; H[ 1 ] = normal[ 2 ] * G[ 0 ] - normal[ 0 ] * G[ 2 ]; H[ 2 ] = normal[ 0 ] * G[ 1 ] - normal[ 1 ] * G[ 0 ];
					const side = H[ 0 ] * B[ 0 ] + H[ 1 ] * B[ 1 ] + H[ 2 ] * B[ 2 ] < 0 ? - 1 : 1;
					const l = Math.hypot( out[ 0 ], out[ 1 ], out[ 2 ] ) || 1;
					values[ o ] = 0.5 * ( out[ 0 ] * G[ 0 ] + out[ 1 ] * G[ 1 ] + out[ 2 ] * G[ 2 ] ) / l + 0.5;
					values[ o + 1 ] = 0.5 * side * ( out[ 0 ] * H[ 0 ] + out[ 1 ] * H[ 1 ] + out[ 2 ] * H[ 2 ] ) / l + 0.5;
					values[ o + 2 ] = 0.5 * ( out[ 0 ] * normal[ 0 ] + out[ 1 ] * normal[ 1 ] + out[ 2 ] * normal[ 2 ] ) / l + 0.5;

				} else for ( let k = 0; k < 3; k ++ ) values[ o + k ] = out[ use === 'scalar' || n < 3 ? 0 : k ];

			}

		}

	}

}
