import { it, expect, beforeAll, afterAll } from 'vitest';
import {
	mx_noise_float, mx_noise_vec3, mx_cell_noise_float, mx_cell_noise_vec3, mx_fractal_noise_float,
	mx_fractal_noise_vec3, mx_worley_noise_float_3d, mx_worley_noise_vec3, int, float, vec2, vec3, vec4,
} from 'three/tsl';
import { describeGPU, createRenderer, evaluate } from './gpu.js';
import { perlin2, perlin3, perlinVec2, perlinVec3, cellFloat, cellVec3, fractal, worley } from '@/core/addons/archives/usd/MaterialXGraph.js';

// The evaluator's noise against three.js's TSL port of mx_noise.glsl, run on the GPU: cell noise (the hash alone) to the
// bit's worth, the rest to float rounding.
const N = 4096;
let state = 12345;
const random = () => ( ( state = ( Math.imul( state, 1664525 ) + 1013904223 ) >>> 0 ) / 4294967296 );
const points = ( dims, span ) => Float32Array.from( { length: N * dims }, () => ( random() - 0.5 ) * 2 * span );

describeGPU( 'MaterialX noise on the CPU = three.js\'s port of MaterialX\'s on the GPU', () => {

	let renderer;
	beforeAll( async () => {

		renderer = await createRenderer();

	} );
	afterAll( () => renderer?.dispose() );

	const worst = ( gpu, cpu ) => gpu.reduce( ( m, v, i ) => Math.max( m, Math.abs( v - cpu[ i ] ) ), 0 );

	it( 'gives Perlin noise of 2D and 3D points, one channel and three', async () => {

		const p2 = points( 2, 40 ), p3 = points( 4, 40 );
		const f2 = new Float32Array( await evaluate( renderer, N, { p: [ p2, 'vec2' ] }, 'float', ( { p } ) => mx_noise_float( vec2( p ) ) ) );
		const f3 = new Float32Array( await evaluate( renderer, N, { p: [ p3, 'vec4' ] }, 'float', ( { p } ) => mx_noise_float( vec3( p.xyz ) ) ) );
		const v2 = new Float32Array( await evaluate( renderer, N, { p: [ p2, 'vec2' ] }, 'vec4', ( { p } ) => vec4( mx_noise_vec3( vec2( p ) ), 0 ) ) );
		const v3 = new Float32Array( await evaluate( renderer, N, { p: [ p3, 'vec4' ] }, 'vec4', ( { p } ) => vec4( mx_noise_vec3( vec3( p.xyz ) ), 0 ) ) );
		const out = new Float64Array( 3 );
		const cpu = { f2: [], f3: [], v2: [], v3: [] };
		for ( let i = 0; i < N; i ++ ) {

			cpu.f2.push( perlin2( p2[ 2 * i ], p2[ 2 * i + 1 ] ) );
			cpu.f3.push( perlin3( p3[ 4 * i ], p3[ 4 * i + 1 ], p3[ 4 * i + 2 ] ) );
			cpu.v2.push( ...perlinVec2( p2[ 2 * i ], p2[ 2 * i + 1 ], out ), 0 );
			cpu.v3.push( ...perlinVec3( p3[ 4 * i ], p3[ 4 * i + 1 ], p3[ 4 * i + 2 ], out ), 0 );

		}

		for ( const [ name, gpu ] of Object.entries( { f2, f3, v2, v3 } ) ) expect( worst( gpu, cpu[ name ] ), name ).toBeLessThan( 2e-5 );
		// Not flat: the noise spans most of its range.
		expect( Math.max( ...cpu.f3 ) - Math.min( ...cpu.f3 ) ).toBeGreaterThan( 1 );

	} );

	it( 'gives cell noise of 2D and 3D points, one channel and three', async () => {

		const p = points( 4, 50 );
		const f2 = new Float32Array( await evaluate( renderer, N, { p: [ p, 'vec4' ] }, 'float', ( { p: q } ) => mx_cell_noise_float( vec2( q.xy ) ) ) );
		const f3 = new Float32Array( await evaluate( renderer, N, { p: [ p, 'vec4' ] }, 'float', ( { p: q } ) => mx_cell_noise_float( vec3( q.xyz ) ) ) );
		const v3 = new Float32Array( await evaluate( renderer, N, { p: [ p, 'vec4' ] }, 'vec4', ( { p: q } ) => vec4( mx_cell_noise_vec3( vec3( q.xyz ) ), 0 ) ) );
		const out = new Float64Array( 3 );
		const cpu = { f2: [], f3: [], v3: [] };
		for ( let i = 0; i < N; i ++ ) {

			const q = p.subarray( 4 * i, 4 * i + 4 );
			cpu.f2.push( cellFloat( q, 2 ) );
			cpu.f3.push( cellFloat( q, 3 ) );
			cpu.v3.push( ...cellVec3( q, 3, out ), 0 );

		}

		for ( const [ name, gpu ] of Object.entries( { f2, f3, v3 } ) ) expect( worst( gpu, cpu[ name ] ), name ).toBeLessThan( 1e-6 );

	} );

	it( 'sums octaves as MaterialX\'s fractal noise does', async () => {

		const p = points( 4, 20 );
		const f2 = new Float32Array( await evaluate( renderer, N, { p: [ p, 'vec4' ] }, 'float', ( { p: q } ) => mx_fractal_noise_float( vec3( q.xy, 0 ), 5, 2, 0.5 ) ) );
		const f3 = new Float32Array( await evaluate( renderer, N, { p: [ p, 'vec4' ] }, 'float', ( { p: q } ) => mx_fractal_noise_float( vec3( q.xyz ), 4, 2, 0.6 ) ) );
		const v3 = new Float32Array( await evaluate( renderer, N, { p: [ p, 'vec4' ] }, 'vec4', ( { p: q } ) => vec4( mx_fractal_noise_vec3( vec3( q.xyz ), 3, 2, 0.5 ), 0 ) ) );
		const out = new Float64Array( 3 );
		const cpu = { f2: [], f3: [], v3: [] };
		for ( let i = 0; i < N; i ++ ) {

			const q = p.subarray( 4 * i, 4 * i + 4 );
			cpu.f2.push( fractal( [ q[ 0 ], q[ 1 ], 0 ], 3, 5, 2, 0.5, 1, out )[ 0 ] );
			cpu.f3.push( fractal( q, 3, 4, 2, 0.6, 1, out )[ 0 ] );
			cpu.v3.push( ...fractal( q, 3, 3, 2, 0.5, 3, out ), 0 );

		}

		for ( const [ name, gpu ] of Object.entries( { f2, f3, v3 } ) ) expect( worst( gpu, cpu[ name ] ), name ).toBeLessThan( 5e-5 );

	} );

	it( 'finds the same nearest feature points (Worley, 3D)', async () => {

		const p = points( 4, 30 );
		const f = new Float32Array( await evaluate( renderer, N, { p: [ p, 'vec4' ] }, 'float', ( { p: q } ) => mx_worley_noise_float_3d( vec3( q.xyz ), float( 0.8 ), int( 0 ) ) ) );
		const v = new Float32Array( await evaluate( renderer, N, { p: [ p, 'vec4' ] }, 'vec4', ( { p: q } ) => vec4( mx_worley_noise_vec3( vec3( q.xyz ), float( 1 ), int( 0 ) ), 0 ) ) );
		const out = new Float64Array( 3 );
		const cpu = { f: [], v: [] };
		for ( let i = 0; i < N; i ++ ) {

			const q = p.subarray( 4 * i, 4 * i + 4 );
			cpu.f.push( worley( q, 3, 0.8, 0, 1, out )[ 0 ] );
			cpu.v.push( ...worley( q, 3, 1, 0, 3, out ), 0 );

		}

		expect( worst( f, cpu.f ) ).toBeLessThan( 1e-4 );
		expect( worst( v, cpu.v ) ).toBeLessThan( 1e-4 );

	} );

} );
