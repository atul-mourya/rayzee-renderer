import { describe, it, expect, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { DataTexture } from 'three';

vi.hoisted( () => {

	globalThis.ProgressEvent ??= class extends Event {};

} );
import { USDFiles, loadUSDScene, materialXSettings, setMaterialXSetting } from '@/core/addons/archives/usd/index.js';
import {
	compileGraph, nodeInputs, perlin2, perlin3, perlinVec2, perlinVec3, cellFloat, worley, packGraph, unpackGraph, imageSampler, bakeGraphRows, bakeMeshRows, simplifyGraph,
} from '@/core/addons/archives/usd/MaterialXGraph.js';
import { srgbByte } from '@/core/addons/archives/pbrt/PBRTTextureBake.js';
import { PBRTSceneBuilder } from '@/core/addons/archives/pbrt/PBRTSceneBuilder.js';

// A node of `category` and output `type`, its inputs values or other nodes ( [ node, output ] ).
const node = ( category, type, inputs = {} ) => ( {
	category, type, name: category, inputs: Object.fromEntries( Object.entries( inputs ).map( ( [ k, v ] ) =>
		[ k, Array.isArray( v ) && v[ 0 ]?.category ? { node: v[ 0 ], output: v[ 1 ] ?? 'out' } : v?.category ? { node: v, output: 'out' } : { value: v } ] ) ),
} );

/** The graph's output at uv (and position), as a plain array. */
function run( root, { uv = [ 0, 0 ], position = [ 0, 0, 0 ], output = 'out', image } = {} ) {

	const program = compileGraph( { node: root, output }, { image } );
	program.point.uv.set( uv );
	program.point.position.set( position );
	return Array.from( program.run() );

}

const close = ( a, b, digits = 6 ) => a.forEach( ( v, i ) => expect( v ).toBeCloseTo( b[ i ], digits ) );

describe( 'MaterialX graphs run point by point', () => {

	it( 'mixes, remaps and ranges as the standard library\'s graphs do', () => {

		close( run( node( 'mix', 'color3', { fg: [ 1, 0, 0 ], bg: [ 0, 0, 1 ], mix: 0.25 } ) ), [ 0.25, 0, 0.75 ] );
		close( run( node( 'remap', 'float', { in: 0.5, inlow: 0, inhigh: 2, outlow: 10, outhigh: 20 } ) ), [ 12.5 ] );
		// range: remapped to 0–1, the gamma's reciprocal power keeping the sign, remapped out, clamped only when asked.
		close( run( node( 'range', 'float', { in: 0.25, gamma: 2, outlow: 0, outhigh: 4 } ) ), [ 2 ] );
		close( run( node( 'range', 'float', { in: - 1, gamma: 1, outlow: 0, outhigh: 1, doclamp: true } ) ), [ 0 ] );
		close( run( node( 'range', 'float', { in: - 1, gamma: 1, outlow: 0, outhigh: 1 } ) ), [ - 1 ] );
		close( run( node( 'smoothstep', 'float', { in: 0.25 } ) ), [ 0.15625 ] );
		close( run( node( 'smoothstep', 'float', { in: 2, low: 0, high: 1 } ) ), [ 1 ] );
		close( run( node( 'overlay', 'float', { fg: 0.25, bg: 0.75 } ) ), [ 1 - 2 * 0.25 * 0.75 ] );
		close( run( node( 'overlay', 'float', { fg: 0.25, bg: 0.25 } ) ), [ 2 * 0.25 * 0.25 ] );

	} );

	it( 'places texture coordinates as place2d\'s graph does, in either order', () => {

		const uv = node( 'texcoord', 'vector2' );
		// rotate2d turns (x, y) by +90° to (y, −x).
		close( run( node( 'rotate2d', 'vector2', { in: uv, amount: 90 } ), { uv: [ 1, 0 ] } ), [ 0, - 1 ] );
		const srt = node( 'place2d', 'vector2', { texcoord: uv, scale: [ 2, 2 ], offset: [ 0.5, 0 ], rotate: 90 } );
		close( run( srt, { uv: [ 1, 0 ] } ), [ - 0.5, - 0.5 ] );
		const trs = node( 'place2d', 'vector2', { texcoord: uv, scale: [ 2, 2 ], offset: [ 0.5, 0 ], rotate: 90, operationorder: 1 } );
		close( run( trs, { uv: [ 1, 0 ] } ), [ 0, - 0.25 ] );

	} );

	it( 'chooses as switch and the conditionals do, booleans included', () => {

		const sw = ( which ) => run( node( 'switch', 'float', { in1: 1, in2: 2, in3: 3, which } ) )[ 0 ];
		expect( [ sw( 0 ), sw( 0.99 ), sw( 1 ), sw( 2.5 ), sw( 12 ) ] ).toEqual( [ 1, 1, 2, 3, 0 ] );
		close( run( node( 'ifgreater', 'color3', { value1: 2, value2: 1, in1: [ 1, 1, 1 ], in2: [ 0, 0, 0 ] } ) ), [ 1, 1, 1 ] );
		close( run( node( 'ifgreater', 'boolean', { value1: 0, value2: 1 } ) ), [ 0 ] );
		// A boolean form with sides of its own chooses between them.
		close( run( node( 'ifequal', 'boolean', { value1: 1, value2: 1, in1: false, in2: true } ) ), [ 0 ] );
		const both = node( 'and', 'boolean', { in1: node( 'ifgreatereq', 'boolean', { value1: 1, value2: 1 } ), in2: true } );
		close( run( node( 'ifequal', 'float', { value1: both, value2: 1, in1: 5, in2: 7 } ) ), [ 5 ] );

	} );

	// Each expected value from MaterialX 1.39's own definitions (stdlib_genglsl_impl.mtlx's source lines, genglsl/*.glsl,
	// stdlib_defs.mtlx), worked by hand.
	it( 'blends as MaterialX\'s compositing nodes do, mix included', () => {

		const f = 0.25, b = 0.75, m = 0.5;
		close( run( node( 'contrast', 'float', { in: 0.75, amount: 2, pivot: 0.5 } ) ), [ 1 ] );
		close( run( node( 'plus', 'float', { fg: f, bg: b, mix: m } ) ), [ m * ( b + f ) + ( 1 - m ) * b ] );
		close( run( node( 'minus', 'float', { fg: f, bg: b, mix: m } ) ), [ m * ( b - f ) + ( 1 - m ) * b ] );
		close( run( node( 'difference', 'float', { fg: b, bg: f, mix: m } ) ), [ m * Math.abs( f - b ) + ( 1 - m ) * f ] );
		close( run( node( 'screen', 'float', { fg: f, bg: b, mix: m } ) ), [ m * ( 1 - ( 1 - f ) * ( 1 - b ) ) + ( 1 - m ) * b ] );
		close( run( node( 'burn', 'float', { fg: f, bg: b, mix: m } ) ), [ m * ( 1 - ( 1 - b ) / f ) + ( 1 - m ) * b ] );
		close( run( node( 'dodge', 'float', { fg: f, bg: b, mix: m } ) ), [ m * ( b / ( 1 - f ) ) + ( 1 - m ) * b ] );
		// burn by 0 and dodge by 1 are 0 (mx_burn_float, mx_dodge_float).
		close( run( node( 'burn', 'float', { fg: 0, bg: b } ) ), [ 0 ] );
		close( run( node( 'dodge', 'float', { fg: 1, bg: b } ) ), [ 0 ] );
		close( run( node( 'inside', 'color3', { in: [ 0.2, 0.4, 0.8 ], mask: 0.5 } ) ), [ 0.1, 0.2, 0.4 ] );
		close( run( node( 'outside', 'color3', { in: [ 0.2, 0.4, 0.8 ], mask: 0.25 } ) ), [ 0.15, 0.3, 0.6 ] );

	} );

	it( 'composites colours with alpha as the Porter-Duff nodes do', () => {

		const fg = [ 0.8, 0.4, 0.2, 0.5 ], bg = [ 0.1, 0.3, 0.9, 0.6 ], mix = 0.75;
		const blend = ( r ) => r.map( ( v, k ) => v * mix + bg[ k ] * ( 1 - mix ) );
		close( run( node( 'in', 'color4', { fg, bg, mix } ) ), blend( fg.map( ( v ) => v * bg[ 3 ] ) ) );
		close( run( node( 'mask', 'color4', { fg, bg, mix } ) ), blend( bg.map( ( v ) => v * fg[ 3 ] ) ) );
		close( run( node( 'out', 'color4', { fg, bg, mix } ) ), blend( fg.map( ( v ) => v * ( 1 - bg[ 3 ] ) ) ) );
		close( run( node( 'over', 'color4', { fg, bg, mix } ) ), blend( fg.map( ( v, k ) => v + bg[ k ] * ( 1 - fg[ 3 ] ) ) ) );
		close( run( node( 'matte', 'color4', { fg, bg, mix } ) ), blend( [ 0, 1, 2 ].map( ( k ) => fg[ k ] * fg[ 3 ] + bg[ k ] * ( 1 - fg[ 3 ] ) ).concat( fg[ 3 ] + bg[ 3 ] * ( 1 - fg[ 3 ] ) ) ) );
		close( run( node( 'premult', 'color4', { in: fg } ) ), [ 0.4, 0.2, 0.1, 0.5 ] );
		close( run( node( 'unpremult', 'color4', { in: [ 0.4, 0.2, 0.1, 0.5 ] } ) ), fg );

	} );

	it( 'turns, measures and crosses vectors as MaterialX does', () => {

		// mx_rotate_vector3: the matrix's rows written as GLSL's columns, so +90° about z takes x to −y, about x z to +y.
		close( run( node( 'rotate3d', 'vector3', { in: [ 1, 0, 0 ], amount: 90, axis: [ 0, 0, 1 ] } ) ), [ 0, - 1, 0 ] );
		close( run( node( 'rotate3d', 'vector3', { in: [ 0, 0, 1 ], amount: 90, axis: [ 2, 0, 0 ] } ) ), [ 0, 1, 0 ] );
		close( run( node( 'rotate3d', 'vector3', { in: [ 0, 1, 0 ], amount: 90, axis: [ 0, 0, 1 ] } ) ), [ 1, 0, 0 ] );
		close( run( node( 'rotate3d', 'vector3', { in: [ 0, 1, 0 ], amount: 90, axis: [ 1, 0, 0 ] } ) ), [ 0, 0, - 1 ] );
		close( run( node( 'rotate3d', 'vector3', { in: [ 1, 0, 0 ], amount: 90, axis: [ 0, 1, 0 ] } ) ), [ 0, 0, 1 ] );
		close( run( node( 'rotate3d', 'vector3', { in: [ 0, 0, 1 ], amount: 90, axis: [ 0, 1, 0 ] } ) ), [ - 1, 0, 0 ] );
		close( run( node( 'magnitude', 'float', { in: [ 3, 4, 12 ] } ) ), [ 13 ] );
		close( run( node( 'crossproduct', 'vector3', { in1: [ 1, 0, 0 ], in2: [ 0, 1, 0 ] } ) ), [ 0, 0, 1 ] );
		close( run( node( 'normalize', 'vector3', { in: [ 0, 3, 4 ] } ) ), [ 0, 0.6, 0.8 ] );
		close( run( node( 'extract', 'float', { in: [ 0.1, 0.2, 0.3 ], index: 2 } ) ), [ 0.3 ] );
		close( run( node( 'combine3', 'color3', { in1: 0.1, in2: 0.2, in3: 0.3 } ) ), [ 0.1, 0.2, 0.3 ] );
		close( run( node( 'combine4', 'vector4', { in1: 1, in2: 2, in3: 3, in4: 4 } ) ), [ 1, 2, 3, 4 ] );
		close( run( node( 'distance', 'float', { in1: [ 1, 2, 2 ], in2: [ 0, 0, 0 ] } ) ), [ 3 ] );
		// GLSL's reflect and refract (ior as their eta): 30° from the normal at η ½ bends to √(1 − ¼ · ¼)…; at η 2, 60° is
		// past the critical angle and gives 0.
		close( run( node( 'reflect', 'vector3', { in: [ 1, - 1, 0 ], normal: [ 0, 1, 0 ] } ) ), [ 1, 1, 0 ] );
		const s = 0.5, c = Math.sqrt( 3 ) / 2, k = 1 - 0.25 * ( 1 - c * c );
		close( run( node( 'refract', 'vector3', { in: [ s, - c, 0 ], normal: [ 0, 1, 0 ], ior: 0.5 } ) ), [ 0.5 * s, - 0.5 * c - ( - 0.5 * c + Math.sqrt( k ) ), 0 ] );
		close( run( node( 'refract', 'vector3', { in: [ c, - s, 0 ], normal: [ 0, 1, 0 ], ior: 2 } ) ), [ 0, 0, 0 ] );

	} );

	it( 'ramps and splits with valuet at v = 0, as mx_ramptb and mx_splittb have it', () => {

		const uv = node( 'texcoord', 'vector2' );
		close( run( node( 'ramplr', 'float', { valuel: 1, valuer: 3, texcoord: uv } ), { uv: [ 0.25, 0.9 ] } ), [ 1.5 ] );
		close( run( node( 'ramplr', 'float', { valuel: 1, valuer: 3, texcoord: uv } ), { uv: [ 1.5, 0 ] } ), [ 3 ] );
		close( run( node( 'ramptb', 'float', { valuet: 1, valueb: 3, texcoord: uv } ), { uv: [ 0.9, 0.25 ] } ), [ 1.5 ] );
		close( run( node( 'splitlr', 'float', { valuel: 1, valuer: 3, center: 0.4, texcoord: uv } ), { uv: [ 0.39, 0 ] } ), [ 1 ] );
		close( run( node( 'splitlr', 'float', { valuel: 1, valuer: 3, center: 0.4, texcoord: uv } ), { uv: [ 0.41, 0 ] } ), [ 3 ] );
		close( run( node( 'splittb', 'float', { valuet: 1, valueb: 3, center: 0.4, texcoord: uv } ), { uv: [ 0, 0.41 ] } ), [ 3 ] );

	} );

	it( 'gives booleans as 0 or 1, and the boolean conditionals MaterialX\'s own defaults', () => {

		close( run( node( 'convert', 'boolean', { in: 3 } ) ), [ 1 ] );
		close( run( node( 'convert', 'boolean', { in: 0 } ) ), [ 0 ] );
		close( run( node( 'or', 'boolean', { in1: false, in2: true } ) ), [ 1 ] );
		close( run( node( 'xor', 'boolean', { in1: true, in2: true } ) ), [ 0 ] );
		close( run( node( 'not', 'boolean', { in: false } ) ), [ 1 ] );
		// ND_ifequal_boolean and _booleanI start at 1 and 0 (false); _booleanB at false and false (true).
		close( run( { ...node( 'ifequal', 'boolean' ), id: 'ND_ifequal_boolean' } ), [ 0 ] );
		close( run( { ...node( 'ifequal', 'boolean' ), id: 'ND_ifequal_booleanI' } ), [ 0 ] );
		close( run( { ...node( 'ifequal', 'boolean' ), id: 'ND_ifequal_booleanB' } ), [ 1 ] );
		// A bake on a worker reads its graph packed: the form's id goes with it.
		const packed = unpackGraph( packGraph( { node: { ...node( 'ifequal', 'boolean', { value2: false } ), id: 'ND_ifequal_booleanB' }, output: 'out' } ) );
		close( Array.from( compileGraph( packed ).run() ), [ 1 ] );
		close( run( node( 'ifequal', 'float', { in1: 5, in2: 7 } ) ), [ 5 ] );
		// A boolean read where a number goes: true is 1.
		close( run( node( 'multiply', 'float', { in1: node( 'convert', 'boolean', { in: - 2 } ), in2: 4 } ) ), [ 4 ] );

	} );

	it( 'converts colours as MaterialX\'s HSV functions do', () => {

		close( run( node( 'hsvadjust', 'color3', { in: [ 1, 0, 0 ], amount: [ 0.5, 1, 1 ] } ) ), [ 0, 1, 1 ] );
		close( run( node( 'hsvadjust', 'color3', { in: [ 0.8, 0.4, 0.2 ], amount: [ 0, 0, 0.5 ] } ) ), [ 0.4, 0.4, 0.4 ] );
		close( run( node( 'rgbtohsv', 'color3', { in: [ 0, 0.5, 1 ] } ) ), [ 7 / 12, 1, 1 ] );
		close( run( node( 'hsvtorgb', 'color3', { in: [ 7 / 12, 1, 1 ] } ) ), [ 0, 0.5, 1 ] );
		close( run( node( 'luminance', 'color3', { in: [ 1, 1, 1 ] } ) ), [ 1, 1, 1 ], 5 );
		close( run( node( 'saturate', 'color3', { in: [ 1, 0, 0 ], amount: 0 } ) ), [ 0.2722287, 0.2722287, 0.2722287 ] );

	} );

	it( 'splits, picks and joins channels', () => {

		const v = node( 'constant', 'vector3', { value: [ 1, 2, 3 ] } );
		close( run( node( 'separate3', 'float', { in: v } ), { output: 'outy' } ), [ 2 ] );
		close( run( node( 'extract', 'float', { in: v, index: 2 } ) ), [ 3 ] );
		const joined = node( 'combine3', 'color3', { in1: [ node( 'separate3', 'float', { in: v } ), 'outz' ], in2: 0.5, in3: v } );
		close( run( joined ), [ 3, 0.5, 1 ] );
		close( run( node( 'convert', 'color4', { in: node( 'constant', 'color3', { value: [ 0.1, 0.2, 0.3 ] } ) } ) ), [ 0.1, 0.2, 0.3, 1 ] );
		close( run( node( 'multiply', 'color3', { in1: [ 1, 2, 3 ], in2: 2 } ) ), [ 2, 4, 6 ] );

	} );

	it( 'runs the top-bottom ramp and split as MaterialX\'s code does: valuet at v = 0', () => {

		close( run( node( 'ramptb', 'float', { valuet: 1, valueb: 0 } ), { uv: [ 0.5, 0.1 ] } ), [ 0.9 ] );
		close( run( node( 'splittb', 'float', { valuet: 1, valueb: 0 } ), { uv: [ 0.5, 0.9 ] } ), [ 0 ] );
		close( run( node( 'splittb', 'float', { valuet: 1, valueb: 0 } ), { uv: [ 0.5, 0.1 ] } ), [ 1 ] );

	} );

	it( 'writes a computed normal in the frame the engine reads it back in', () => {

		// One triangle, u along x, v along y, its corner normals leaning off the facet.
		const mesh = {
			P: Float32Array.of( 0, 0, 0, 1, 0, 0, 0, 1, 0 ), I: Uint32Array.of( 0, 1, 2 ), UV: Float32Array.of( 0, 0, 1, 0, 0, 1 ),
			N: Float32Array.of( 0.3, 0, 1, 0.3, 0, 1, 0.3, 0, 1 ),
		};
		const d = [ 0.2, - 0.5, 0.84 ];
		const program = compileGraph( { node: node( 'constant', 'vector3', { value: d } ), output: 'out' } );
		const values = new Float32Array( 8 * 8 * 3 ), covered = new Uint8Array( 64 );
		bakeMeshRows( program, mesh, { size: 8, use: 'world' }, 0, 8, values, covered );
		const t = covered.indexOf( 1 );
		const enc = Array.from( values.subarray( 3 * t, 3 * t + 3 ), ( x ) => 2 * x - 1 );
		// tangentFrame: T = x made perpendicular to N, B = N × T (v's side).
		const l = Math.hypot( 0.3, 1 ), N = [ 0.3 / l, 0, 1 / l ];
		const T = [ 1 - N[ 0 ] * N[ 0 ], - N[ 0 ] * N[ 1 ], - N[ 0 ] * N[ 2 ] ], lt = Math.hypot( ...T ), Tn = T.map( ( x ) => x / lt );
		const Bn = [ N[ 1 ] * Tn[ 2 ] - N[ 2 ] * Tn[ 1 ], N[ 2 ] * Tn[ 0 ] - N[ 0 ] * Tn[ 2 ], N[ 0 ] * Tn[ 1 ] - N[ 1 ] * Tn[ 0 ] ];
		const back = [ 0, 1, 2 ].map( ( k ) => Tn[ k ] * enc[ 0 ] + Bn[ k ] * enc[ 1 ] + N[ k ] * enc[ 2 ] );
		const ld = Math.hypot( ...d );
		close( back, d.map( ( x ) => x / ld ), 5 );

	} );

	it( 'draws the checkerboard from color2 in the first cell', () => {

		const board = node( 'checkerboard', 'color3', { color1: [ 1, 0, 0 ], color2: [ 0, 0, 1 ], uvtiling: [ 2, 2 ] } );
		close( run( board, { uv: [ 0.1, 0.1 ] } ), [ 0, 0, 1 ] );
		close( run( board, { uv: [ 0.6, 0.1 ] } ), [ 1, 0, 0 ] );
		close( run( board, { uv: [ 0.6, 0.6 ] } ), [ 0, 0, 1 ] );

	} );

	it( 'runs noise at the point it is given, scaled and moved by amplitude and pivot', () => {

		const n = node( 'noise2d', 'float', { texcoord: node( 'multiply', 'vector2', { in1: node( 'texcoord', 'vector2' ), in2: 4 } ), amplitude: 0.5, pivot: 0.5 } );
		close( run( n, { uv: [ 0.3, 0.7 ] } ), [ perlin2( 1.2, 2.8 ) * 0.5 + 0.5 ] );
		close( run( node( 'cellnoise3d', 'float' ), { position: [ 1.5, - 2.5, 7.1 ] } ), [ cellFloat( [ 1.5, - 2.5, 7.1 ], 3 ) ] );
		close( run( node( 'worleynoise3d', 'float', { jitter: 0.5 } ), { position: [ 0.3, 1.7, - 4 ] } ), worley( [ 0.3, 1.7, - 4 ], 3, 0.5, 0, 1, [ 0 ] ) );
		// Perlin noise is 0 on the lattice.
		close( run( node( 'noise3d', 'float' ), { position: [ 3, - 2, 5 ] } ), [ 0 ] );
		// A two-channel fractal's second channel is the one-channel fractal 19, 193, 17 along.
		const at = [ 0.3, 1.1, - 2.4 ];
		const two = run( node( 'fractal3d', 'vector2', { octaves: 2 } ), { position: at } );
		close( [ two[ 1 ] ], run( node( 'fractal3d', 'float', { octaves: 2 } ), { position: [ at[ 0 ] + 19, at[ 1 ] + 193, at[ 2 ] + 17 ] } ) );

	} );

	it( 'samples images through the reader it is given, the default where there is none', () => {

		const image = node( 'tiledimage', 'color3', { uvtiling: [ 2, 3 ], default: [ 0.5, 0.25, 0 ] } );
		const seen = [];
		const reader = { sample: ( u, v, out ) => {

			seen.push( [ u, v ] ); out.fill( 0.75 );

		} };
		close( run( image, { uv: [ 0.25, 0.5 ], image: () => reader } ), [ 0.75, 0.75, 0.75 ] );
		close( seen[ 0 ], [ 0.5, 1.5 ] );
		close( run( image, { uv: [ 0.25, 0.5 ] } ), [ 0.5, 0.25, 0 ] );

	} );

	it( 'says what of the point a graph reads, and which nodes it does not run', () => {

		const p = compileGraph( { node: node( 'fractal3d', 'float', { position: node( 'position', 'vector3', { space: 'world' } ) } ) } );
		expect( [ ...p.uses ] ).toEqual( [ 'position' ] );
		const q = compileGraph( { node: node( 'add', 'float', { in1: node( 'hextiledimage', 'color3' ), in2: node( 'noise2d', 'float' ) } ) } );
		expect( [ ...q.unsupported ] ).toEqual( [ 'hextiledimage' ] );
		expect( [ ...q.uses ] ).toEqual( [ 'uv' ] );
		const a = node( 'add', 'float', { in2: 1 } );
		a.inputs.in1 = { node: a, output: 'out' };
		expect( () => compileGraph( { node: a } ) ).toThrow( /loops/ );

	} );

	// The nodedefs of the MaterialX 1.39 libraries Blender ships, where it is installed.
	const DEFS = '/Applications/Blender.app/Contents/Resources/lib/materialx/libraries/stdlib/stdlib_defs.mtlx';
	it.skipIf( ! existsSync( DEFS ) )( 'defaults every input as MaterialX 1.39\'s nodedefs do', () => {

		const text = readFileSync( DEFS, 'utf8' );
		let checked = 0;
		const wrong = [];
		for ( const [ , category, body ] of text.matchAll( /<nodedef name="[^"]*" node="([^"]*)"[^>]*>([\s\S]*?)<\/nodedef>/g ) ) {

			const ours = nodeInputs( category, /<output name="[^"]*" type="([^"]*)"/.exec( body )?.[ 1 ] );
			if ( ! ours ) continue;
			for ( const [ , name, type, value ] of body.matchAll( /<input name="([^"]*)" type="([^"]*)" value="([^"]*)"/g ) ) {

				// Matrices are not run here; ifequal_boolean's own default (1) is the test's, which nothing reads.
				if ( ! ( name in ours ) || /string|filename|matrix/.test( type ) || ( category === 'ifequal' && /boolean/.test( body ) && name === 'value1' ) ) continue;
				const theirs = type === 'boolean' ? [ value === 'true' ? 1 : 0 ] : value.split( ',' ).map( Number );
				const mine = [ ours[ name ] ].flat();
				if ( typeof mine[ 0 ] === 'string' ) continue;
				checked ++;
				if ( theirs.some( ( v, k ) => Math.abs( v - mine[ mine.length === 1 ? 0 : k ] ) > 1e-6 ) ) wrong.push( `${category}.${name}: ${value} ≠ ${mine}` );

			}

		}

		expect( wrong ).toEqual( [] );
		expect( checked ).toBeGreaterThan( 400 );

	} );


	it( 'takes out what constants switch off, keeping untouched branches the same objects', () => {

		const uv = node( 'texcoord', 'vector2' );
		const kept = node( 'noise2d', 'float', { texcoord: uv } );
		const dropped = node( 'cellnoise2d', 'float', { texcoord: uv } );
		const mixed = node( 'mix', 'float', { fg: dropped, bg: kept, mix: 0 } );
		expect( simplifyGraph( { node: mixed, output: 'out' } ).node ).toBe( kept );
		// A layer at 0 inside a chain: the chain is a copy; the branch under it the same object.
		const scaled = node( 'multiply', 'float', { in1: mixed, in2: 2 } );
		const out = simplifyGraph( { node: scaled, output: 'out' } );
		expect( out.node ).not.toBe( scaled );
		expect( out.node.inputs.in1.node ).toBe( kept );
		expect( simplifyGraph( { node: node( 'multiply', 'color3', { in1: node( 'checkerboard', 'color3' ), in2: [ 1, 1, 1 ] } ), output: 'out' } ).node.category ).toBe( 'checkerboard' );
		expect( simplifyGraph( { node: node( 'switch', 'float', { in1: kept, in2: dropped, which: 1 } ), output: 'out' } ).node ).toBe( dropped );
		expect( simplifyGraph( { node: node( 'multiply', 'float', { in1: kept, in2: 0 } ), output: 'out' } ) ).toEqual( { value: 0 } );
		expect( simplifyGraph( { node: node( 'smoothstep', 'float', { in: 0.25 } ), output: 'out' } ).value[ 0 ] ).toBeCloseTo( 0.15625, 6 );
		// Not a side of another size, nor a node of the surface's.
		const grey = node( 'mix', 'color3', { fg: [ 1, 1, 1 ], bg: kept, mix: 0 } );
		expect( simplifyGraph( { node: grey, output: 'out' } ).node ).toBe( grey );
		const p = node( 'position', 'vector3' );
		expect( simplifyGraph( { node: p, output: 'out' } ).node ).toBe( p );
		// Nothing to take out: the graph itself.
		expect( simplifyGraph( { node: kept, output: 'out' } ).node ).toBe( kept );
		// A loop is kept as it is (compiling it then refuses it), not followed for ever.
		const a = node( 'add', 'float', { in2: 0.1 } ), m = node( 'multiply', 'float', { in1: a, in2: 0.5 } );
		a.inputs.in1 = { node: m, output: 'out' };
		expect( simplifyGraph( { node: a, output: 'out' } ).node ).toBe( a );

	} );

} );

describe( 'MaterialX graphs baked for what a surface input cannot hold', () => {

	const encoder = new TextEncoder();
	const doc = ( graph, surface ) => `<?xml version="1.0"?>
<materialx version="1.39">
  <nodegraph name="NG">
${graph}
  </nodegraph>
  ${surface}
  <surfacematerial name="M" type="material">
    <input name="surfaceshader" type="surfaceshader" nodename="S" />
  </surfacematerial>
</materialx>`;

	// 4 × 4 test images, rows top first as decoded: 'a.png' black-to-white across, 'b.png' a single grey.
	const pixels = {
		'a.png': Uint8Array.from( { length: 64 }, ( _, i ) => ( i % 4 === 3 ? 255 : 85 * ( ( i >> 2 ) % 4 ) ) ),
		'b.png': new Uint8Array( 64 ).fill( 128 ),
	};

	/** The material `doc` gives a quad with uvs over the unit square, and the reader's warnings. */
	const QUAD = `    int[] faceVertexCounts = [4]
    int[] faceVertexIndices = [0, 1, 2, 3]
    point3f[] points = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)]
    texCoord2f[] primvars:st = [(0, 0), (1, 0), (1, 1), (0, 1)] ( interpolation = "vertex" )`;
	async function load( text, mesh = QUAD, keepMaterialX = false ) {

		const root = `#usda 1.0
def "Looks" ( prepend references = @lib.mtlx@</MaterialX/Materials> ) {}
def Mesh "quad" {
${mesh}
    rel material:binding = </Looks/M>
}
`;
		const layers = { 'root.usda': root, 'lib.mtlx': text, 'a.png': '', 'b.png': '' };
		const files = new USDFiles( Object.keys( layers ), async ( p ) => ( layers[ p ] === undefined ? null : encoder.encode( layers[ p ] ) ) );
		const { group, warnings } = await loadUSDScene( {
			files, entryPath: 'root.usda', resolveEnvironment: async () => null, keepMaterialX,
			resolveImage: async ( path ) => {

				const name = path.slice( path.lastIndexOf( '/' ) + 1 );
				if ( ! pixels[ name ] ) return null;
				const t = new DataTexture( pixels[ name ], 4, 4 );
				t.name = name;
				t.flipY = true;
				return t;

			},
		} );
		let material = null;
		group.traverse( ( o ) => {

			if ( o.isMesh ) material = o.material;

		} );
		return { material, warnings };

	}

	// A baked map's texel at uv (u, v), rows top first: its first three bytes.
	const texel = ( map, u, v ) => {

		const { width, height, data } = map.image;
		expect( map.flipY ).toBe( true );
		const i = 4 * ( Math.floor( ( 1 - v ) * height ) * width + Math.floor( u * width ) );
		return Array.from( data.subarray( i, i + 3 ) );

	};

	it( 'bakes a procedural colour and roughness over the unit square, texel for texel', async () => {

		const { material } = await load( doc( `
    <checkerboard name="board" type="color3">
      <input name="color1" type="color3" value="1, 0, 0" />
      <input name="color2" type="color3" value="0, 0, 1" />
      <input name="uvtiling" type="vector2" value="2, 2" />
    </checkerboard>
    <texcoord name="uv" type="vector2" />
    <multiply name="uv8" type="vector2"><input name="in1" type="vector2" nodename="uv" /><input name="in2" type="float" value="8" /></multiply>
    <noise2d name="n" type="float">
      <input name="texcoord" type="vector2" nodename="uv8" />
      <input name="amplitude" type="float" value="0.5" />
      <input name="pivot" type="float" value="0.5" />
    </noise2d>
    <output name="base" type="color3" nodename="board" />
    <output name="rough" type="float" nodename="n" />`, `<standard_surface name="S" type="surfaceshader">
    <input name="base_color" type="color3" nodegraph="NG" output="base" />
    <input name="specular_roughness" type="float" nodegraph="NG" output="rough" />
  </standard_surface>` ) );

		const { map, roughnessMap } = material;
		expect( map.isDataTexture ).toBe( true );
		expect( material.color.toArray() ).toEqual( [ 1, 1, 1 ] );
		expect( texel( map, 0.1, 0.1 ) ).toEqual( [ 0, 0, 255 ] );
		expect( texel( map, 0.6, 0.1 ) ).toEqual( [ 255, 0, 0 ] );
		expect( texel( map, 0.6, 0.6 ) ).toEqual( [ 0, 0, 255 ] );
		// Noise is not periodic over a unit of uv: baked over the unit square, unplaced.
		expect( roughnessMap.image.width ).toBe( 1024 );
		expect( material.roughness ).toBe( 1 );
		for ( const [ u, v ] of [[ 0.3, 0.7 ], [ 0.81, 0.05 ]] ) {

			const x = ( Math.floor( u * 1024 ) + 0.5 ) / 1024, y = ( Math.floor( v * 1024 ) + 0.5 ) / 1024;
			const want = Math.round( 255 * ( perlin2( 8 * x, 8 * y ) * 0.5 + 0.5 ) );
			expect( texel( roughnessMap, u, v ) ).toEqual( [ want, want, want ] );
			// In alpha too, where sheen roughness and specular intensity are read.
			const { width, data } = roughnessMap.image;
			expect( data[ 4 * ( Math.floor( ( 1 - v ) * width ) * width + Math.floor( u * width ) ) + 3 ] ).toBe( want );

		}

	} );

	it( 'bakes a mix of images over one period of their shared tiling, at their size, placed as they were', async () => {

		const { material } = await load( doc( `
    <texcoord name="uv" type="vector2" />
    <multiply name="tiled" type="vector2"><input name="in1" type="vector2" nodename="uv" /><input name="in2" type="float" value="4" /></multiply>
    <image name="a" type="color3"><input name="file" type="filename" value="a.png" colorspace="srgb_texture" /><input name="texcoord" type="vector2" nodename="tiled" /></image>
    <image name="b" type="color3"><input name="file" type="filename" value="b.png" colorspace="srgb_texture" /><input name="texcoord" type="vector2" nodename="tiled" /></image>
    <image name="m" type="float"><input name="file" type="filename" value="a.png" /><input name="texcoord" type="vector2" nodename="tiled" /></image>
    <mix name="mixed" type="color3"><input name="fg" type="color3" nodename="a" /><input name="bg" type="color3" nodename="b" /><input name="mix" type="float" nodename="m" /></mix>
    <output name="base" type="color3" nodename="mixed" />`, `<standard_surface name="S" type="surfaceshader">
    <input name="base_color" type="color3" nodegraph="NG" output="base" />
  </standard_surface>` ) );

		const { map } = material;
		expect( [ map.image.width, map.image.height ] ).toEqual( [ 4, 4 ] );
		expect( map.matrixAutoUpdate ).toBe( false );
		expect( Array.from( map.matrix.elements ) ).toEqual( [ 4, 0, 0, 0, 4, 0, 0, 0, 1 ] );
		// Column x of 'a' is 85·x: the mix by it (linear) of 'a' and 'b' (sRGB), stored as sRGB.
		const lin = ( b ) => ( b / 255 <= 0.04045 ? b / 255 / 12.92 : ( ( b / 255 + 0.055 ) / 1.055 ) ** 2.4 );
		for ( let x = 0; x < 4; x ++ ) {

			const m = 85 * x / 255, want = lin( 128 ) * ( 1 - m ) + lin( 85 * x ) * m;
			const got = texel( map, ( x + 0.5 ) / 4, 0.5 )[ 0 ];
			expect( Math.abs( lin( got ) - want ) ).toBeLessThan( 0.004 );

		}

	} );

	it( 'leaves a placed, scaled image to the readers, and a graph of constants as its value', async () => {

		const { material } = await load( doc( `
    <image name="a" type="color3"><input name="file" type="filename" value="a.png" /></image>
    <multiply name="tinted" type="color3"><input name="in1" type="color3" nodename="a" /><input name="in2" type="color3" value="0.5, 1, 1" /></multiply>
    <smoothstep name="s" type="float"><input name="in" type="float" value="0.25" /></smoothstep>
    <output name="base" type="color3" nodename="tinted" />
    <output name="rough" type="float" nodename="s" />`, `<standard_surface name="S" type="surfaceshader">
    <input name="base_color" type="color3" nodegraph="NG" output="base" />
    <input name="specular_roughness" type="float" nodegraph="NG" output="rough" />
  </standard_surface>` ) );

		expect( material.map.isDataTexture && material.map.name ).toBe( 'a.png' );
		expect( material.color.toArray() ).toEqual( [ 0.5, 1, 1 ] );
		expect( material.roughness ).toBeCloseTo( 0.15625, 6 );
		expect( material.roughnessMap ).toBeFalsy();

	} );

	it( 'bakes a normal map\'s graph and a height\'s, the slope kept as the readers keep a height map\'s', async () => {

		const { material } = await load( doc( `
    <noise2d name="h" type="float"><input name="amplitude" type="float" value="0.25" /></noise2d>
    <heighttonormal name="hn" type="vector3"><input name="in" type="float" nodename="h" /><input name="scale" type="float" value="2" /></heighttonormal>
    <normalmap name="nm" type="vector3"><input name="in" type="vector3" nodename="hn" /><input name="scale" type="float" value="0.5" /></normalmap>
    <output name="n" type="vector3" nodename="nm" />`, `<standard_surface name="S" type="surfaceshader">
    <input name="normal" type="vector3" nodegraph="NG" output="n" />
  </standard_surface>` ) );

		const { bumpMap, bumpScale } = material;
		expect( bumpMap.isDataTexture ).toBe( true );
		// The height's spread over the bake, times both scales, per UV unit over 16 as MaterialX's heighttonormal.
		let lo = Infinity, hi = - Infinity;
		for ( let j = 0; j < 1024; j ++ ) for ( let i = 0; i < 1024; i ++ ) {

			const h = 0.25 * perlin2( ( i + 0.5 ) / 1024, ( j + 0.5 ) / 1024 );
			lo = Math.min( lo, h ); hi = Math.max( hi, h );

		}

		expect( bumpScale ).toBeCloseTo( 2 * 0.5 * ( hi - lo ) * 1024 / 16, 3 );

	} );

	it( 'bakes a coat weight a graph drives into the coat map, and a graph of position into the mesh\'s uvs', async () => {

		const { material } = await load( doc( `
    <ramplr name="r" type="float"><input name="valuel" type="float" value="0" /><input name="valuer" type="float" value="1" /></ramplr>
    <position name="p" type="vector3" />
    <multiply name="p4" type="vector3"><input name="in1" type="vector3" nodename="p" /><input name="in2" type="float" value="4" /></multiply>
    <noise3d name="n3" type="color3"><input name="position" type="vector3" nodename="p4" /><input name="amplitude" type="vector3" value="0.5, 0.5, 0.5" /><input name="pivot" type="float" value="0.5" /></noise3d>
    <output name="coat" type="float" nodename="r" />
    <output name="base" type="color3" nodename="n3" />`, `<open_pbr_surface name="S" type="surfaceshader">
    <input name="coat_weight" type="float" nodegraph="NG" output="coat" />
    <input name="base_color" type="color3" nodegraph="NG" output="base" />
  </open_pbr_surface>` ) );

		// The coat follows the ramp across u, as a map (red, as the engine reads a coat map).
		expect( material.clearcoat ).toBe( 1 );
		expect( texel( material.clearcoatMap, 0.25, 0.5 )[ 0 ] ).toBe( Math.round( 255 * ( Math.floor( 0.25 * 1024 ) + 0.5 ) / 1024 ) );
		// The quad's points are its uvs (z 0): texel (u, v) is the noise at 4 · ( u, v, 0 ), sRGB.
		const { map } = material;
		expect( map.name ).toMatch( /baked on a mesh/ );
		const size = map.image.width;
		const encode = ( v ) => Math.round( 255 * ( v <= 0.0031308 ? v * 12.92 : 1.055 * v ** ( 1 / 2.4 ) - 0.055 ) );
		for ( const [ u, v ] of [[ 0.3, 0.6 ], [ 0.77, 0.12 ]] ) {

			const x = ( Math.floor( u * size ) + 0.5 ) / size, y = ( Math.floor( v * size ) + 0.5 ) / size;
			const n = perlinVec3( 4 * x, 4 * y, 0, [ 0, 0, 0 ] ).map( ( c ) => encode( 0.5 * c + 0.5 ) );
			texel( map, u, v ).forEach( ( b, k ) => expect( Math.abs( b - n[ k ] ) ).toBeLessThanOrEqual( 1 ) );

		}

	} );


	it( 'bakes a normal the graph computes into the mesh\'s tangent frame, as a normal map', async () => {

		const { material } = await load( doc( `
    <normal name="nrm" type="vector3" />
    <add name="tilted" type="vector3"><input name="in1" type="vector3" nodename="nrm" /><input name="in2" type="vector3" value="0.3, 0, 0" /></add>
    <normalize name="n" type="vector3"><input name="in" type="vector3" nodename="tilted" /></normalize>
    <output name="out" type="vector3" nodename="n" />`, `<standard_surface name="S" type="surfaceshader">
    <input name="normal" type="vector3" nodegraph="NG" output="out" />
  </standard_surface>` ) );

		// The quad faces +z with u along x and v along y: the tilt lands on the map's red, green flat, blue mostly up.
		const { normalMap } = material;
		expect( normalMap.name ).toMatch( /baked on a mesh/ );
		expect( material.normalScale.toArray() ).toEqual( [ 1, 1 ] );
		const l = Math.hypot( 0.3, 1 );
		const want = [ 0.3 / l, 0, 1 / l ].map( ( c ) => Math.round( 255 * ( 0.5 * c + 0.5 ) ) );
		texel( normalMap, 0.4, 0.6 ).forEach( ( b, k ) => expect( Math.abs( b - want[ k ] ) ).toBeLessThanOrEqual( 1 ) );

	} );

	it( 'leaves to the readers the one image a layer switched off at 0 leaves, placed as written', async () => {

		const { material } = await load( doc( `
    <texcoord name="uv" type="vector2" />
    <multiply name="t4" type="vector2"><input name="in1" type="vector2" nodename="uv" /><input name="in2" type="float" value="4" /></multiply>
    <multiply name="t9" type="vector2"><input name="in1" type="vector2" nodename="uv" /><input name="in2" type="float" value="9" /></multiply>
    <image name="a" type="color3"><input name="file" type="filename" value="a.png" /><input name="texcoord" type="vector2" nodename="t4" /></image>
    <image name="dust" type="color3"><input name="file" type="filename" value="b.png" /><input name="texcoord" type="vector2" nodename="t9" /></image>
    <constant name="Dust_amount" type="float"><input name="value" type="float" value="0" /></constant>
    <mix name="dusted" type="color3"><input name="fg" type="color3" nodename="dust" /><input name="bg" type="color3" nodename="a" /><input name="mix" type="float" nodename="Dust_amount" /></mix>
    <output name="base" type="color3" nodename="dusted" />`, `<standard_surface name="S" type="surfaceshader">
    <input name="base_color" type="color3" nodegraph="NG" output="base" />
  </standard_surface>` ) );

		// No bake: the image itself, tiled four times, as the readers place one.
		expect( material.map.name ).toBe( 'a.png' );
		expect( Array.from( material.map.matrix.elements ) ).toEqual( [ 4, 0, 0, 0, 4, 0, 0, 0, 1 ] );

	} );


	it( 'bakes a height over the surface per mesh, its spread in the bump scale, and fills past a chart\'s edge', async () => {

		// One triangle: the lower-left half of uv.
		const { material } = await load( doc( `
    <position name="p" type="vector3" />
    <multiply name="p3" type="vector3"><input name="in1" type="vector3" nodename="p" /><input name="in2" type="float" value="3" /></multiply>
    <noise3d name="h" type="float"><input name="position" type="vector3" nodename="p3" /></noise3d>
    <bump name="b" type="vector3"><input name="height" type="float" nodename="h" /><input name="scale" type="float" value="0.5" /></bump>
    <noise3d name="c" type="color3"><input name="position" type="vector3" nodename="p3" /><input name="amplitude" type="vector3" value="0.5, 0.5, 0.5" /><input name="pivot" type="float" value="0.5" /></noise3d>
    <output name="n" type="vector3" nodename="b" />
    <output name="base" type="color3" nodename="c" />`, `<standard_surface name="S" type="surfaceshader">
    <input name="normal" type="vector3" nodegraph="NG" output="n" />
    <input name="base_color" type="color3" nodegraph="NG" output="base" />
  </standard_surface>` ), `    int[] faceVertexCounts = [3]
    int[] faceVertexIndices = [0, 1, 2]
    point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
    texCoord2f[] primvars:st = [(0, 0), (1, 0), (0, 1)] ( interpolation = "vertex" )` );

		const { bumpMap, bumpScale } = material;
		const size = bumpMap.image.width;
		let lo = Infinity, hi = - Infinity;
		for ( let j = 0; j < size; j ++ ) for ( let i = 0; i + j < size; i ++ ) {

			const h = perlin3( 3 * ( i + 0.5 ) / size, 3 * ( j + 0.5 ) / size, 0 );
			lo = Math.min( lo, h ); hi = Math.max( hi, h );

		}

		expect( bumpScale ).toBeCloseTo( 0.5 * ( hi - lo ) * size / 16, 2 );
		// Just past the diagonal the chart's edge is carried on; far past it, nothing.
		const { map } = material, side = map.image.width;
		const inside = texel( map, 0.5 - 1.5 / side, 0.5 - 1.5 / side ), past = texel( map, 0.5 + 1.5 / side, 0.5 + 1.5 / side );
		expect( Math.min( ...inside ) ).toBeGreaterThan( 60 );
		past.forEach( ( b, k ) => expect( Math.abs( b - inside[ k ] ) ).toBeLessThan( 20 ) );
		expect( texel( map, 0.9, 0.9 ) ).toEqual( [ 0, 0, 0 ] );

	} );


	it( 'bakes a coverage graph with the base colour into one map: a cut-out where it is 0 or 1, blended where not', async () => {

		const holes = await load( doc( `
    <checkerboard name="c" type="color3"><input name="color1" type="color3" value="1, 1, 1" /><input name="color2" type="color3" value="0, 0, 0" /><input name="uvtiling" type="vector2" value="4, 4" /></checkerboard>
    <extract name="o" type="float"><input name="in" type="color3" nodename="c" /><input name="index" type="integer" value="0" /></extract>
    <noise2d name="n" type="color3"><input name="amplitude" type="vector3" value="0.2, 0.2, 0.2" /><input name="pivot" type="float" value="0.5" /></noise2d>
    <output name="coverage" type="float" nodename="o" />
    <output name="base" type="color3" nodename="n" />`, `<open_pbr_surface name="S" type="surfaceshader">
    <input name="base_color" type="color3" nodegraph="NG" output="base" />
    <input name="base_weight" type="float" value="0.5" />
    <input name="geometry_opacity" type="float" nodegraph="NG" output="coverage" />
  </open_pbr_surface>` ) );

		const m = holes.material;
		expect( [ m.alphaTest, m.transparent, m.color.toArray() ] ).toEqual( [ 0.5, false, [ 0.5, 0.5, 0.5 ]] );
		const { width, data } = m.map.image;
		const at = ( u, v ) => 4 * ( Math.floor( ( 1 - v ) * width ) * width + Math.floor( u * width ) );
		// The first check (uv near 0) is color2: a hole; the next one solid; the colour the noise either way.
		expect( [ data[ at( 0.1, 0.1 ) + 3 ], data[ at( 0.35, 0.1 ) + 3 ] ] ).toEqual( [ 0, 255 ] );
		const x = ( Math.floor( 0.35 * width ) + 0.5 ) / width, y = ( Math.floor( 0.1 * width ) + 0.5 ) / width;
		const encode = ( v ) => Math.round( 255 * ( v <= 0.0031308 ? v * 12.92 : 1.055 * v ** ( 1 / 2.4 ) - 0.055 ) );
		expect( Math.abs( data[ at( 0.35, 0.1 ) ] - encode( 0.2 * perlinVec2( x, y, [ 0, 0, 0 ] )[ 0 ] + 0.5 ) ) ).toBeLessThanOrEqual( 1 );
		expect( holes.warnings.some( ( w ) => /geometry_opacity/.test( w ) ) ).toBe( false );

		const fade = await load( doc( `
    <ramplr name="r" type="float"><input name="valuel" type="float" value="0" /><input name="valuer" type="float" value="1" /></ramplr>
    <output name="coverage" type="float" nodename="r" />`, `<open_pbr_surface name="S" type="surfaceshader">
    <input name="base_color" type="color3" value="0.2, 0.4, 0.6" />
    <input name="geometry_opacity" type="float" nodegraph="NG" output="coverage" />
  </open_pbr_surface>` ) );
		// A constant colour stays the material's, over a white map whose alpha is the ramp, blended.
		expect( [ fade.material.alphaTest, fade.material.transparent ] ).toEqual( [ 0, true ] );
		fade.material.color.toArray().forEach( ( c, k ) => expect( c ).toBeCloseTo( [ 0.2, 0.4, 0.6 ][ k ], 6 ) );
		expect( texel( fade.material.map, 0.5, 0.5 ) ).toEqual( [ 255, 255, 255 ] );

	} );


	it( 'keeps a cut-out\'s constant colour once, names its bake for both graphs, and reads its coverage images as data', async () => {

		const ramp = `<ramplr name="r" type="float"><input name="valuel" type="float" value="0" /><input name="valuer" type="float" value="1" /></ramplr>
    <output name="coverage" type="float" nodename="r" />`;
		const cutout = () => `<open_pbr_surface name="S" type="surfaceshader">
    <input name="base_color" type="color3" nodegraph="NG" output="base" />
    <input name="geometry_opacity" type="float" nodegraph="NG" output="coverage" />
  </open_pbr_surface>`;
		// A colour graph that comes to a constant: on the material once, over a white map.
		for ( const [ graph, rgb ] of [
			[ '<multiply name="k" type="color3"><input name="in1" type="color3" value="0.8, 0.2, 0.2" /><input name="in2" type="float" value="1" /></multiply>', [ 0.8, 0.2, 0.2 ]],
			[ '<noise2d name="n" type="color3" /><multiply name="k" type="color3"><input name="in1" type="color3" nodename="n" /><input name="in2" type="float" value="0" /></multiply>', [ 0, 0, 0 ]],
		] ) {

			const { material } = await load( doc( `${graph}
    <output name="base" type="color3" nodename="k" />
    ${ramp}`, cutout() ) );
			material.color.toArray().forEach( ( c, k ) => expect( c ).toBeCloseTo( rgb[ k ], 6 ) );
			expect( texel( material.map, 0.5, 0.5 ) ).toEqual( [ 255, 255, 255 ] );

		}

		// Two materials over one coverage graph (a USD scene may share a NodeGraph prim), each with its own colour.
		const surface = ( n, out ) => `def Material "M${n}" {
    token outputs:mtlx:surface.connect = </Looks/M${n}/S.outputs:surface>
    def Shader "S" {
        uniform token info:id = "ND_open_pbr_surface_surfaceshader"
        color3f inputs:base_color.connect = </Looks/NG.outputs:${out}>
        float inputs:geometry_opacity.connect = </Looks/NG.outputs:coverage>
    }
}`;
		const noise = ( name, pivot ) => `def Shader "${name}" {
        uniform token info:id = "ND_noise2d_color3"
        vector3f inputs:amplitude = (0.1, 0.1, 0.1)
        float inputs:pivot = ${pivot}
    }`;
		const quad = ( n ) => `def Mesh "quad${n}" {
${QUAD}
    rel material:binding = </Looks/M${n}>
}`;
		const scene = `#usda 1.0
def "Looks" {
${surface( 1, 'dark' )}
${surface( 2, 'light' )}
def NodeGraph "NG" {
    float outputs:coverage.connect = </Looks/NG/r.outputs:out>
    color3f outputs:dark.connect = </Looks/NG/n1.outputs:out>
    color3f outputs:light.connect = </Looks/NG/n2.outputs:out>
    def Shader "r" {
        uniform token info:id = "ND_ramplr_float"
        float inputs:valuel = 0
        float inputs:valuer = 1
    }
    ${noise( 'n1', 0.2 )}
    ${noise( 'n2', 0.8 )}
}
}
${quad( 1 )}
${quad( 2 )}
`;
		const files = new USDFiles( [ 'root.usda' ], async ( p ) => ( p === 'root.usda' ? encoder.encode( scene ) : null ) );
		const { group } = await loadUSDScene( { files, entryPath: 'root.usda', resolveEnvironment: async () => null, resolveImage: async () => null } );
		const materials = new Set();
		group.traverse( ( o ) => {

			if ( o.isMesh ) materials.add( o.material );

		} );
		const reds = [ ...materials ].map( ( m ) => texel( m.map, 0.5, 0.5 )[ 0 ] );
		expect( reds.length ).toBe( 2 );
		expect( Math.abs( reds[ 0 ] - reds[ 1 ] ) ).toBeGreaterThan( 60 );

		// A colour image as coverage, its colour space unsaid: data, so grey 128 covers half.
		const { material, warnings } = await load( doc( `
    <texcoord name="uv" type="vector2" />
    <noise2d name="wobble" type="vector2"><input name="amplitude" type="vector2" value="0.01, 0.01" /></noise2d>
    <add name="t" type="vector2"><input name="in1" type="vector2" nodename="uv" /><input name="in2" type="vector2" nodename="wobble" /></add>
    <image name="m" type="color3"><input name="file" type="filename" value="b.png" /><input name="texcoord" type="vector2" nodename="t" /></image>
    <output name="coverage" type="color3" nodename="m" />`, `<standard_surface name="S" type="surfaceshader">
    <input name="base_color" type="color3" value="1, 1, 1" />
    <input name="opacity" type="color3" nodegraph="NG" output="coverage" />
  </standard_surface>` ) );
		const { width, data } = material.map.image;
		expect( Math.abs( data[ 4 * ( ( width >> 1 ) * width + ( width >> 1 ) ) + 3 ] - 128 ) ).toBeLessThanOrEqual( 1 );
		expect( material.transparent ).toBe( true );
		// Its coordinates are baked, not folded: nothing is said to be left unread.
		expect( warnings ).toEqual( [] );

	} );


	it( 'leaves a colour that bakes per mesh at its default where no copy is baked', async () => {

		const noUV = QUAD.split( '\n' ).filter( ( l ) => ! l.includes( 'primvars:st' ) ).join( '\n' );
		const graph = `<position name="p" type="vector3" />
    <noise3d name="n" type="color3"><input name="position" type="vector3" nodename="p" /><input name="amplitude" type="vector3" value="0.2, 0.2, 0.2" /><input name="pivot" type="float" value="0.5" /></noise3d>
    <output name="pattern" type="color3" nodename="n" />`;
		const surface = ( inputs ) => `<standard_surface name="S" type="surfaceshader">
    <input name="base" type="float" value="0.5" />
    <input name="emission" type="float" value="1" />${inputs}
  </standard_surface>`;
		const plain = ( await load( doc( graph, surface( '' ) ), noUV ) ).material;
		const { material, warnings } = await load( doc( graph, surface( `
    <input name="base_color" type="color3" nodegraph="NG" output="pattern" />
    <input name="emission_color" type="color3" nodegraph="NG" output="pattern" />` ) ), noUV );
		expect( material.map ).toBe( null );
		expect( material.color.toArray() ).toEqual( plain.color.toArray() );
		expect( material.emissive.toArray() ).toEqual( plain.emissive.toArray() );
		expect( material.emissiveIntensity ).toBe( plain.emissiveIntensity );
		expect( warnings.length ).toBeGreaterThan( 0 );
		// A number over the surface's position has no map to hold it: left at its default, and said.
		const ior = await load( doc( `${graph}
    <extract name="x" type="float"><input name="in" type="color3" nodename="n" /><input name="index" type="integer" value="0" /></extract>
    <output name="r" type="float" nodename="x" />`, surface( '<input name="specular_IOR" type="float" nodegraph="NG" output="r" />' ) ) );
		expect( ior.material.ior ).toBe( plain.ior );
		expect( ior.warnings.some( ( w ) => /specular_IOR/.test( w ) ) ).toBe( true );
		// An input the edge of a metal reads too is baked once, and not said to be left unread.
		const edge = await load( doc( graph, surface( '<input name="specular_color" type="color3" nodegraph="NG" output="pattern" />' ) ) );
		expect( edge.material.specularColorMap ).toBeTruthy();
		expect( edge.warnings.filter( ( w ) => /specular_color/.test( w ) ) ).toEqual( [] );
		// With uvs each copy bakes, under the weight the surface puts on its colour.
		const baked = ( await load( doc( graph, surface( '<input name="base_color" type="color3" nodegraph="NG" output="pattern" />' ) ) ) ).material;
		expect( baked.map ).toBeTruthy();
		const [ r ] = baked.color.toArray();
		expect( baked.color.toArray() ).toEqual( [ r, r, r ] );
		expect( r ).toBeGreaterThan( 0.5 - 1e-6 );

	} );


	it( 'reads a graph that loops back on itself, or has a file constant, as before rather than failing the load', async () => {

		const looped = await load( doc( `
    <add name="a" type="float"><input name="in1" type="float" nodename="m" /><input name="in2" type="float" value="0.1" /></add>
    <multiply name="m" type="float"><input name="in1" type="float" nodename="a" /><input name="in2" type="float" value="0.5" /></multiply>
    <output name="rough" type="float" nodename="a" />`, `<standard_surface name="S" type="surfaceshader">
    <input name="specular_roughness" type="float" nodegraph="NG" output="rough" />
  </standard_surface>` ) );
		expect( looped.material ).toBeTruthy();
		const named = await load( doc( `
    <constant name="f" type="filename"><input name="value" type="filename" value="a.png" /></constant>
    <image name="i" type="color3"><input name="file" type="filename" nodename="f" /></image>
    <noise2d name="n" type="float" />
    <mix name="x" type="color3"><input name="fg" type="color3" nodename="i" /><input name="bg" type="color3" value="0, 0, 0" /><input name="mix" type="float" nodename="n" /></mix>
    <output name="base" type="color3" nodename="x" />`, `<standard_surface name="S" type="surfaceshader">
    <input name="base_color" type="color3" nodegraph="NG" output="base" />
  </standard_surface>` ) );
		expect( named.material ).toBeTruthy();

	} );

	it( 'keeps the defaults on a mesh whose uvs run past the unit square, and the base weight on one it bakes', async () => {

		const graph = `
    <position name="p" type="vector3" />
    <noise3d name="n3" type="color3"><input name="position" type="vector3" nodename="p" /><input name="amplitude" type="vector3" value="0.3, 0.3, 0.3" /><input name="pivot" type="float" value="0.5" /></noise3d>
    <output name="base" type="color3" nodename="n3" />`;
		const surface = `<open_pbr_surface name="S" type="surfaceshader">
    <input name="base_color" type="color3" nodegraph="NG" output="base" />
    <input name="base_weight" type="float" value="0.5" />
  </open_pbr_surface>`;
		const tiled = await load( doc( graph, surface ), `    int[] faceVertexCounts = [4]
    int[] faceVertexIndices = [0, 1, 2, 3]
    point3f[] points = [(0, 0, 0), (1, 0, 0), (1, 1, 0), (0, 1, 0)]
    texCoord2f[] primvars:st = [(0, 0), (2.1, 0), (2.1, 2.1), (0, 2.1)] ( interpolation = "vertex" )` );
		expect( tiled.material.map ).toBeFalsy();
		expect( tiled.warnings.some( ( w ) => /run past the unit square/.test( w ) ) ).toBe( true );
		const baked = await load( doc( graph, surface ) );
		expect( baked.material.map.name ).toMatch( /baked on a mesh/ );
		expect( baked.material.color.toArray() ).toEqual( [ 0.5, 0.5, 0.5 ] );

	} );

	it( 'keeps an emission past 1 as a map up to 1 and a factor', async () => {

		const { material } = await load( doc( `
    <checkerboard name="c" type="color3"><input name="color1" type="color3" value="4, 2, 1" /><input name="color2" type="color3" value="0, 0, 0" /><input name="uvtiling" type="vector2" value="2, 2" /></checkerboard>
    <output name="glow" type="color3" nodename="c" />`, `<standard_surface name="S" type="surfaceshader">
    <input name="emission" type="float" value="1" />
    <input name="emission_color" type="color3" nodegraph="NG" output="glow" />
  </standard_surface>` ) );
		expect( material.emissive.toArray() ).toEqual( [ 4, 4, 4 ] );
		expect( texel( material.emissiveMap, 0.6, 0.1 ) ).toEqual( [ 255, 188, 137 ] );

	} );

	it( 'takes out a normal map a layer at 0 switches off, the one left the readers\'', async () => {

		const { material } = await load( doc( `
    <image name="ia" type="vector3"><input name="file" type="filename" value="a.png" /></image>
    <image name="ib" type="vector3"><input name="file" type="filename" value="b.png" /></image>
    <normalmap name="na" type="vector3"><input name="in" type="vector3" nodename="ia" /></normalmap>
    <normalmap name="nb" type="vector3"><input name="in" type="vector3" nodename="ib" /></normalmap>
    <mix name="x" type="vector3"><input name="fg" type="vector3" nodename="nb" /><input name="bg" type="vector3" nodename="na" /><input name="mix" type="float" value="0" /></mix>
    <output name="n" type="vector3" nodename="x" />`, `<standard_surface name="S" type="surfaceshader">
    <input name="normal" type="vector3" nodegraph="NG" output="n" />
  </standard_surface>` ) );
		expect( material.normalMap.name ).toBe( 'a.png' );

	} );


	describe( 'settings', () => {

		const tiled = doc( `
    <input name="tiles" type="float" value="2" uiname="Tiles" uifolder="Pattern" uimin="1" uimax="16" />
    <input name="ink" type="color3" value="0, 0, 1" uiname="Ink" uifolder="Pattern" />
    <multiply name="t" type="vector2"><input name="in1" type="vector2" nodename="uv" /><input name="in2" type="float" interfacename="tiles" /></multiply>
    <texcoord name="uv" type="vector2" />
    <checkerboard name="board" type="color3">
      <input name="color1" type="color3" value="1, 0, 0" />
      <input name="color2" type="color3" interfacename="ink" />
      <input name="uvtiling" type="vector2" value="1, 1" />
      <input name="texcoord" type="vector2" nodename="t" />
    </checkerboard>
    <output name="base" type="color3" nodename="board" />`, `<standard_surface name="S" type="surfaceshader">
    <input name="base_color" type="color3" nodegraph="NG" output="base" />
  </standard_surface>` );

		it( 'lists a node graph\'s own inputs with the label, folder and range the document gives them', async () => {

			const { material } = await load( tiled, QUAD, true );
			const settings = materialXSettings( material );
			expect( settings.map( ( s ) => [ s.label, s.group, s.type, s.value, s.min, s.max ] ) ).toEqual( [
				[ 'Tiles', 'Pattern', 'float', 2, 1, 16 ], [ 'Ink', 'Pattern', 'color3', [ 0, 0, 1 ], null, null ],
			] );
			// Not kept unless asked: a USD scene's materials.
			expect( materialXSettings( ( await load( tiled ) ).material ) ).toBe( null );

		} );

		it( 'labels a setting named only underscores by its name rather than failing the load', async () => {

			const { material } = await load( doc( `
    <input name="__" type="float" value="3" />
    <texcoord name="uv" type="vector2" />
    <multiply name="t" type="vector2"><input name="in1" type="vector2" nodename="uv" /><input name="in2" type="float" interfacename="__" /></multiply>
    <checkerboard name="board" type="color3"><input name="uvtiling" type="vector2" value="1, 1" /><input name="texcoord" type="vector2" nodename="t" /></checkerboard>
    <output name="base" type="color3" nodename="board" />`, `<standard_surface name="S" type="surfaceshader">
    <input name="base_color" type="color3" nodegraph="NG" output="base" />
  </standard_surface>` ), QUAD, true );
			expect( materialXSettings( material ).map( ( s ) => [ s.label, s.value ] ) ).toEqual( [[ '__', 3 ]] );

		} );

		it( 'bakes again with a setting changed, on the same material object', async () => {

			const { material } = await load( tiled, QUAD, true );
			const { key } = materialXSettings( material ).find( ( s ) => s.label === 'Tiles' );
			const before = material.map;
			// Tile (0.3, 0.1): at 2 tiles the first check (ink), at 4 the second (red).
			expect( texel( before, 0.3, 0.1 ) ).toEqual( [ 0, 0, 255 ] );
			expect( await setMaterialXSetting( material, key, 4 ) ).toEqual( [ material ] );
			expect( material.map ).not.toBe( before );
			expect( texel( material.map, 0.3, 0.1 ) ).toEqual( [ 255, 0, 0 ] );
			expect( materialXSettings( material ).find( ( s ) => s.key === key ).value ).toBe( 4 );
			const ink = materialXSettings( material ).find( ( s ) => s.label === 'Ink' ).key;
			await setMaterialXSetting( material, ink, [ 0, 1, 0 ] );
			expect( texel( material.map, 0.1, 0.1 ) ).toEqual( [ 0, 255, 0 ] );
			await expect( setMaterialXSetting( material, ink, [ 1, 2 ] ) ).rejects.toThrow( /3 numbers/ );
			await expect( setMaterialXSetting( material, 'nope', 1 ) ).rejects.toThrow( /not one of this material's/ );

		} );

		it( 'lists named constants where a document has no inputs of its own, as AMD\'s library writes them', async () => {

			const { material } = await load( doc( `
    <constant name="UVScale" type="float"><input name="value" type="float" value="4" /></constant>
    <constant name="Dust_amount" type="float"><input name="value" type="float" value="0" /></constant>
    <texcoord name="uv" type="vector2" />
    <multiply name="t" type="vector2"><input name="in1" type="vector2" nodename="uv" /><input name="in2" type="float" nodename="UVScale" /></multiply>
    <image name="a" type="color3"><input name="file" type="filename" value="a.png" /><input name="texcoord" type="vector2" nodename="t" /></image>
    <image name="dust" type="color3"><input name="file" type="filename" value="b.png" /><input name="texcoord" type="vector2" nodename="t" /></image>
    <mix name="m" type="color3"><input name="fg" type="color3" nodename="dust" /><input name="bg" type="color3" nodename="a" /><input name="mix" type="float" nodename="Dust_amount" /></mix>
    <output name="base" type="color3" nodename="m" />`, `<standard_surface name="S" type="surfaceshader">
    <input name="base_color" type="color3" nodegraph="NG" output="base" />
  </standard_surface>` ), QUAD, true );

			const settings = materialXSettings( material );
			expect( settings.map( ( s ) => [ s.label, s.value ] ) ).toEqual( [[ 'UV scale', 4 ], [ 'Dust amount', 0 ]] );
			// Dust off: the image itself; on, the mix baked — both at the tiling the scale gives.
			expect( material.map.name ).toBe( 'a.png' );
			await setMaterialXSetting( material, settings[ 1 ].key, 0.5 );
			expect( material.map.name ).toMatch( /baked/ );
			expect( Array.from( material.map.matrix.elements ) ).toEqual( [ 4, 0, 0, 0, 4, 0, 0, 0, 1 ] );
			await setMaterialXSetting( material, settings[ 0 ].key, 2 );
			expect( Array.from( material.map.matrix.elements ) ).toEqual( [ 2, 0, 0, 0, 2, 0, 0, 0, 1 ] );

		} );

		it( 'bakes for the mesh a branch over the surface that a setting switches on, and keeps what a host put on the material', async () => {

			const { material } = await load( doc( `
    <constant name="Dust" type="float"><input name="value" type="float" value="0" /></constant>
    <position name="p" type="vector3" />
    <noise3d name="n3" type="color3"><input name="position" type="vector3" nodename="p" /><input name="amplitude" type="vector3" value="0.5, 0.5, 0.5" /><input name="pivot" type="float" value="0.5" /></noise3d>
    <image name="a" type="color3"><input name="file" type="filename" value="a.png" /></image>
    <mix name="m" type="color3"><input name="fg" type="color3" nodename="n3" /><input name="bg" type="color3" nodename="a" /><input name="mix" type="float" nodename="Dust" /></mix>
    <output name="base" type="color3" nodename="m" />`, `<standard_surface name="S" type="surfaceshader">
    <input name="base_color" type="color3" nodegraph="NG" output="base" />
  </standard_surface>` ), QUAD, true );

			expect( material.map.name ).toBe( 'a.png' );
			material.userData.hostNote = 7;
			const [ dust ] = materialXSettings( material );
			expect( await setMaterialXSetting( material, dust.key, 0 ) ).toBeNull();
			expect( await setMaterialXSetting( material, dust.key, 0.5 ) ).toEqual( [ material ] );
			expect( material.map.name ).toMatch( /baked on a mesh/ );
			expect( material.userData.hostNote ).toBe( 7 );

		} );

		it( 'offers a graph input an image reads in place, and sets it there too; never a file or a string', async () => {

			const { material } = await load( doc( `
    <input name="tiling" type="vector2" value="4, 4" uiname="Tiling" />
    <input name="tex" type="filename" value="a.png" />
    <constant name="note" type="string"><input name="value" type="string" value="hi" /></constant>
    <tiledimage name="t" type="color3"><input name="file" type="filename" interfacename="tex" /><input name="uvtiling" type="vector2" interfacename="tiling" /></tiledimage>
    <output name="base" type="color3" nodename="t" />`, `<standard_surface name="S" type="surfaceshader">
    <input name="base_color" type="color3" nodegraph="NG" output="base" />
  </standard_surface>` ), QUAD, true );

			const settings = materialXSettings( material );
			expect( settings.map( ( s ) => [ s.label, s.type, s.value ] ) ).toEqual( [[ 'Tiling', 'vector2', [ 4, 4 ]]] );
			expect( Array.from( material.map.matrix.elements ).slice( 0, 5 ) ).toEqual( [ 4, 0, 0, 0, 4 ] );
			await setMaterialXSetting( material, settings[ 0 ].key, [ 8, 2 ] );
			expect( Array.from( material.map.matrix.elements ).slice( 0, 5 ) ).toEqual( [ 8, 0, 0, 0, 2 ] );

		} );

		it( 'keeps two materials alike in look apart, each with its own settings', async () => {

			const twin = ( name ) => `<nodegraph name="G${name}">
    <input name="amount" type="float" value="0.5" />
    <ramplr name="r" type="float"><input name="valuel" type="float" value="0" /><input name="valuer" type="float" interfacename="amount" /></ramplr>
    <output name="rough" type="float" nodename="r" />
  </nodegraph>
  <standard_surface name="S${name}" type="surfaceshader"><input name="specular_roughness" type="float" nodegraph="G${name}" output="rough" /></standard_surface>
  <surfacematerial name="${name}" type="material"><input name="surfaceshader" type="surfaceshader" nodename="S${name}" /></surfacematerial>`;
			const text = `<?xml version="1.0"?>\n<materialx version="1.39">\n  ${twin( 'A' )}\n  ${twin( 'B' )}\n</materialx>`;
			const root = `#usda 1.0
def "Looks" ( prepend references = @lib.mtlx@</MaterialX/Materials> ) {}
def Mesh "a" {
${QUAD}
    rel material:binding = </Looks/A>
}
def Mesh "b" {
${QUAD}
    rel material:binding = </Looks/B>
}
`;
			const layers = { 'root.usda': root, 'lib.mtlx': text };
			const files = new USDFiles( Object.keys( layers ), async ( p ) => ( layers[ p ] === undefined ? null : encoder.encode( layers[ p ] ) ) );
			const { group } = await loadUSDScene( { files, entryPath: 'root.usda', resolveImage: async () => null, resolveEnvironment: async () => null, keepMaterialX: true } );
			const found = [];
			group.traverse( ( o ) => {

				if ( o.isMesh ) found.push( o.material );

			} );
			expect( found[ 0 ] ).not.toBe( found[ 1 ] );
			expect( materialXSettings( found[ 0 ] )[ 0 ].key ).not.toBe( materialXSettings( found[ 1 ] )[ 0 ].key );

		} );

		it( 'bakes a per-mesh copy again for the geometry it was baked for', async () => {

			const { material } = await load( doc( `
    <input name="scale" type="float" value="3" uiname="Scale" />
    <position name="p" type="vector3" />
    <multiply name="ps" type="vector3"><input name="in1" type="vector3" nodename="p" /><input name="in2" type="float" interfacename="scale" /></multiply>
    <noise3d name="n3" type="color3"><input name="position" type="vector3" nodename="ps" /><input name="amplitude" type="vector3" value="0.5, 0.5, 0.5" /><input name="pivot" type="float" value="0.5" /></noise3d>
    <output name="base" type="color3" nodename="n3" />`, `<standard_surface name="S" type="surfaceshader">
    <input name="base_color" type="color3" nodegraph="NG" output="base" />
  </standard_surface>` ), QUAD, true );

			expect( material.map.name ).toMatch( /baked on a mesh/ );
			const [ { key } ] = materialXSettings( material );
			await setMaterialXSetting( material, key, 6 );
			const size = material.map.image.width;
			const encode = ( v ) => Math.round( 255 * ( v <= 0.0031308 ? v * 12.92 : 1.055 * v ** ( 1 / 2.4 ) - 0.055 ) );
			const x = ( Math.floor( 0.3 * size ) + 0.5 ) / size, y = ( Math.floor( 0.6 * size ) + 0.5 ) / size;
			const want = perlinVec3( 6 * x, 6 * y, 0, [ 0, 0, 0 ] ).map( ( c ) => encode( 0.5 * c + 0.5 ) );
			texel( material.map, 0.3, 0.6 ).forEach( ( b, k ) => expect( Math.abs( b - want[ k ] ) ).toBeLessThanOrEqual( 1 ) );
			// A drag's step bakes the copy at half size, the value let go in full.
			await setMaterialXSetting( material, key, 7, { draft: true } );
			expect( material.map.image.width ).toBe( size / 2 );
			await setMaterialXSetting( material, key, 7 );
			expect( material.map.image.width ).toBe( size );

		} );

		it( 'bakes a draft at half size, and the same value again in full', async () => {

			const { material } = await load( tiled, QUAD, true );
			const { key } = materialXSettings( material ).find( ( s ) => s.label === 'Tiles' );
			const full = material.map.image.width;
			expect( await setMaterialXSetting( material, key, 4, { draft: true } ) ).toEqual( [ material ] );
			expect( material.map.image.width ).toBe( full / 2 );
			expect( texel( material.map, 0.3, 0.1 ) ).toEqual( [ 255, 0, 0 ] );
			// A draft of the value it has is nothing new; the value let go is, once.
			expect( await setMaterialXSetting( material, key, 4, { draft: true } ) ).toBeNull();
			expect( await setMaterialXSetting( material, key, 4 ) ).toEqual( [ material ] );
			expect( material.map.image.width ).toBe( full );
			expect( await setMaterialXSetting( material, key, 4 ) ).toBeNull();

		} );

		it( 'keeps its workers and decoded images between edits, and lets them go once edits stop', async () => {

			const { material } = await load( tiled, QUAD, true );
			const { key } = materialXSettings( material )[ 0 ];
			const close = vi.spyOn( PBRTSceneBuilder.prototype, 'closePools' );
			vi.useFakeTimers( { toFake: [ 'setTimeout', 'clearTimeout' ], shouldAdvanceTime: true } );
			try {

				await setMaterialXSetting( material, key, 3 );
				await setMaterialXSetting( material, key, 5 );
				// Calls by builder: earlier tests' editors let go on real timers meanwhile.
				vi.advanceTimersByTime( 9000 );
				const before = close.mock.contexts.slice();
				vi.advanceTimersByTime( 1000 );
				const mine = close.mock.contexts.slice( before.length );
				expect( mine ).toHaveLength( 1 );
				expect( before ).not.toContain( mine[ 0 ] );

			} finally {

				vi.useRealTimers();
				close.mockRestore();

			}

		} );

	} );

} );

describe( 'MaterialX bakes in workers', () => {

	// MaterialXBakeWorker's handler, loaded here once under a `self` of its own; a band runs it and returns what it posts.
	let handler = null;
	async function workerBand( data ) {

		const had = 'self' in globalThis, previous = globalThis.self;
		let posted = null;
		try {

			if ( ! handler ) {

				globalThis.self = {};
				await import( '@/core/addons/archives/usd/MaterialXBakeWorker.js?in-test' );
				handler = globalThis.self.onmessage;

			}

			globalThis.self = { postMessage: ( message ) => void ( posted = message ) };
			handler( { data: structuredClone( data ) } );

		} finally {

			if ( had ) globalThis.self = previous;
			else delete globalThis.self;

		}

		return posted;

	}

	const board = node( 'checkerboard', 'color3', { color1: [ 1, 0.5, 0 ], color2: [ 0, 0, 1 ], uvtiling: [ 3, 3 ] } );
	const mixed = node( 'mix', 'color3', { fg: board, bg: [ 0.2, 0.2, 0.2 ], mix: node( 'image', 'float', { file: 'm.png' } ) } );
	const pixels = { data: Uint8Array.from( { length: 64 }, ( _, i ) => ( i % 4 === 3 ? 255 : 16 * ( i >> 2 ) ) ), width: 4, height: 4, float: false, topDown: true };

	it( 'starts again only the pools a close closed: an editor\'s open pool stays between its edits', () => {

		const builder = new PBRTSceneBuilder( { resolvePLY: async () => null } );
		const pool = { close: vi.fn() };
		builder._graphPool = pool;
		builder.reopenPools();
		expect( builder._graphPool ).toBe( pool );
		builder.closePools();
		expect( pool.close ).toHaveBeenCalledOnce();
		expect( builder._graphPool ).toBe( null );
		builder.reopenPools();
		expect( builder._graphPool ).toBe( undefined );

	} );

	it( 'bakes the same rows a band at a time over uv, images and all, as the page does', async () => {

		const all = packGraph( { node: mixed, output: 'out' } );
		const packed = { nodes: all.nodes, root: all.root };
		const imageAt = all.index.get( mixed.inputs.mix.node );
		const bake = { width: 16, height: 16, from: [ 1, 0, 0, 0, 1, 0 ], use: 'color' };
		const options = { wrapS: 'repeat', wrapT: 'repeat', srgb: false, fallback: [ 0 ] };
		const page = new Uint8Array( 16 * 16 * 4 );
		const program = compileGraph( { node: mixed, output: 'out' }, { image: ( n ) => ( n === mixed.inputs.mix.node ? imageSampler( pixels, options ) : null ) } );
		bakeGraphRows( program, bake, 0, 16, page, srgbByte );
		const top = await workerBand( { graph: packed, images: [ { node: imageAt, pixels, ...options } ], bake, j0: 0, j1: 5 } );
		const bottom = await workerBand( { graph: packed, images: [ { node: imageAt, pixels, ...options } ], bake, j0: 5, j1: 16 } );
		expect( [ ...top.band, ...bottom.band ] ).toEqual( [ ...page ] );
		// Not flat: the board and the image both show.
		expect( new Set( page ).size ).toBeGreaterThan( 8 );

	} );

	it( 'bakes the same texels into a mesh\'s uvs, covered alike, in bands as whole', async () => {

		const n3 = node( 'noise3d', 'color3', { position: node( 'multiply', 'vector3', { in1: node( 'position', 'vector3' ), in2: 3 } ), amplitude: 0.5, pivot: 0.5 } );
		const packed = packGraph( { node: n3, output: 'out' } );
		// Two triangles over the left half of uv.
		const mesh = {
			P: Float32Array.of( 0, 0, 0, 1, 0, 0, 1, 1, 0.5, 0, 1, 0.5 ), I: Uint32Array.of( 0, 1, 2, 0, 2, 3 ),
			UV: Float32Array.of( 0, 0, 0.5, 0, 0.5, 1, 0, 1 ), N: null,
		};
		const bake = { size: 32, use: 'color' };
		const program = compileGraph( { node: n3, output: 'out' } );
		const values = new Float32Array( 32 * 32 * 3 ), covered = new Uint8Array( 32 * 32 );
		bakeMeshRows( program, mesh, bake, 0, 32, values, covered );
		const message = { graph: { nodes: packed.nodes, root: packed.root }, images: [], bake, mesh };
		const a = await workerBand( { ...message, j0: 0, j1: 13 } ), b = await workerBand( { ...message, j0: 13, j1: 32 } );
		expect( [ ...a.values, ...b.values ] ).toEqual( [ ...values ] );
		expect( [ ...a.covered, ...b.covered ] ).toEqual( [ ...covered ] );
		// The left half of each row is covered, the right half not.
		expect( covered.slice( 0, 32 ).reduce( ( s, c ) => s + c, 0 ) ).toBe( 16 );
		// Texel (3, row 31 = v 0.5/32): the noise at the surface point there.
		const u = 3.5 / 32, v = 0.5 / 32, p = [ 2 * u, v, 0.5 * v ];
		const want = perlinVec3( 3 * p[ 0 ], 3 * p[ 1 ], 3 * p[ 2 ], [ 0, 0, 0 ] ).map( ( c ) => 0.5 * c + 0.5 );
		close( Array.from( values.subarray( 3 * ( 31 * 32 + 3 ), 3 * ( 31 * 32 + 3 ) + 3 ) ), want, 5 );

	} );

} );
