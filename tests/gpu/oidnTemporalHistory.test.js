import { it, expect, beforeAll } from 'vitest';
import { Matrix4, PerspectiveCamera, DataUtils } from 'three';
import { describeGPU } from './gpu.js';
import { OIDNTemporalHistory, OIDNFrameWindow } from '@/core/viewer/denoise/OIDNTemporalHistory.js';
import { LEAF_REFLECTIVE } from '@/core/viewer/denoise/DenoiserSettings.js';

// A camera at the origin looking down −Z at a wall 5 units away, normal facing it.
const WALL = 5;

describeGPU( 'OIDN motion history and frame window', () => {

	let device;

	beforeAll( async () => {

		device = await ( await navigator.gpu.requestAdapter() ).requestDevice();

	} );

	function camera( width, height, x = 0 ) {

		const cam = new PerspectiveCamera( 50, width / height, 0.1, 100 );
		cam.position.x = x;
		cam.updateMatrixWorld();
		const viewProj = new Matrix4().multiplyMatrices( cam.projectionMatrix, cam.matrixWorldInverse );
		return { world: cam.matrixWorld.elements, projInv: cam.projectionMatrixInverse.elements, viewProj: viewProj.elements, orthographic: false };

	}

	function texture( format, width, height, data, bytes ) {

		const tex = device.createTexture( { size: [ width, height ], format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC } );
		device.queue.writeTexture( { texture: tex }, data, { bytesPerRow: width * bytes, rowsPerImage: height }, [ width, height ] );
		return tex;

	}

	// The frame a path tracer and NormalDepth would hand over: flat colour on the wall, the wall's depth along each ray.
	function frame( width, height, value, { leaf = 1, reflective = false, roughness = 1, wall = WALL, gradient = false, base = 0.5 } = {} ) {

		const cam = camera( width, height );
		const projInv = new Matrix4().fromArray( cam.projInv );
		const n = width * height;
		const color = new Float32Array( n * 4 ), albedo = new Float32Array( n * 4 ), normal = new Float32Array( n * 4 );
		const geo = new Uint16Array( n * 4 ), shading = new Uint16Array( n * 4 ), leaves = new Uint32Array( n );
		for ( let y = 0; y < height; y ++ ) for ( let x = 0; x < width; x ++ ) {

			const i = y * width + x;
			const ndc = [ ( x + 0.5 ) / width * 2 - 1, 1 - ( y + 0.5 ) / height * 2 ];
			const e = projInv.elements;
			const rx = e[ 0 ] * ndc[ 0 ] + e[ 4 ] * ndc[ 1 ] + e[ 8 ] + e[ 12 ], ry = e[ 1 ] * ndc[ 0 ] + e[ 5 ] * ndc[ 1 ] + e[ 9 ] + e[ 13 ];
			const rz = e[ 2 ] * ndc[ 0 ] + e[ 6 ] * ndc[ 1 ] + e[ 10 ] + e[ 14 ], rw = e[ 3 ] * ndc[ 0 ] + e[ 7 ] * ndc[ 1 ] + e[ 11 ] + e[ 15 ];
			const d = [ rx / rw, ry / rw, rz / rw ], l = Math.hypot( ...d );
			const depth = wall / ( - d[ 2 ] / l );
			const v = gradient ? value + x / width + y / height * 10 : value;
			color.set( [ v, v, v, 1 ], i * 4 );
			albedo.set( [ base, base, base, 1 ], i * 4 );
			normal.set( [ 0.5, 0.5, 1, 1 ], i * 4 );
			geo.set( [ 0.5, 0.5, 1, depth ].map( DataUtils.toHalfFloat ), i * 4 );
			shading.set( [ 0.5, 0.5, 1, roughness ].map( DataUtils.toHalfFloat ), i * 4 );
			leaves[ i ] = leaf | ( reflective ? LEAF_REFLECTIVE : 0 );

		}

		return {
			width, height,
			color: texture( 'rgba32float', width, height, color, 16 ),
			albedo: texture( 'rgba32float', width, height, albedo, 16 ),
			normal: texture( 'rgba32float', width, height, normal, 16 ),
			geo: texture( 'rgba16float', width, height, geo, 8 ),
			shading: texture( 'rgba16float', width, height, shading, 8 ),
			leaf: texture( 'r32uint', width, height, leaves, 4 ),
		};

	}

	async function pixels( tex, width, height ) {

		const bytesPerRow = Math.ceil( width * 16 / 256 ) * 256;
		const buffer = device.createBuffer( { size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ } );
		const encoder = device.createCommandEncoder();
		encoder.copyTextureToBuffer( { texture: tex }, { buffer, bytesPerRow }, [ width, height ] );
		device.queue.submit( [ encoder.finish() ] );
		await buffer.mapAsync( GPUMapMode.READ );
		const raw = new Float32Array( buffer.getMappedRange().slice( 0 ) );
		buffer.destroy();
		const out = new Float32Array( width * height * 4 );
		for ( let y = 0; y < height; y ++ ) out.set( raw.subarray( y * bytesPerRow / 4, y * bytesPerRow / 4 + width * 4 ), y * width * 4 );
		return out;

	}

	const inner = ( data, width, height, channel = 0 ) => {

		const out = [];
		for ( let y = 1; y < height - 1; y ++ ) for ( let x = 1; x < width - 1; x ++ ) out.push( data[ ( y * width + x ) * 4 + channel ] );
		return out;

	};

	it( 'averages restarted frames of a still view', async () => {

		const history = new OIDNTemporalHistory( device );
		const a = frame( 8, 8, 1 ), b = frame( 8, 8, 3 );
		history.accumulate( a, camera( 8, 8 ) );
		history.accumulate( b, camera( 8, 8 ) );
		const { color, albedo } = history.textures;
		expect( new Set( inner( await pixels( color, 8, 8 ), 8, 8 ) ) ).toEqual( new Set( [ 2 ] ) );
		expect( new Set( inner( await pixels( albedo, 8, 8 ), 8, 8, 3 ) ) ).toEqual( new Set( [ 2 ] ) );
		history.dispose();

	} );

	it( 'keeps its history when the frame grows, each history pixel shared by the pixels it covers', async () => {

		const history = new OIDNTemporalHistory( device );
		history.reserve( 16, 16 );
		history.accumulate( frame( 8, 8, 2 ), camera( 8, 8 ) );
		history.accumulate( frame( 16, 16, 0 ), camera( 16, 16 ) );
		expect( [ history.width, history.height ] ).toEqual( [ 16, 16 ] );
		// Each 8×8 pixel's length 1 split four ways: the new frame weighs 1 / 1.25.
		const values = inner( await pixels( history.textures.color, 16, 16 ), 16, 16 );
		expect( Math.min( ...values ) ).toBeCloseTo( 0.4, 3 );
		expect( Math.max( ...values ) ).toBeCloseTo( 0.4, 3 );
		history.dispose();

	} );

	it( 'carries each history pixel to the pixels it covers, not elsewhere', async () => {

		const history = new OIDNTemporalHistory( device );
		history.reserve( 16, 16 );
		history.accumulate( frame( 8, 8, 0, { gradient: true } ), camera( 8, 8 ) );
		history.accumulate( frame( 16, 16, 0 ), camera( 16, 16 ) );
		const out = await pixels( history.textures.color, 16, 16 );
		let worst = 0;
		for ( let y = 2; y < 14; y ++ ) for ( let x = 2; x < 14; x ++ ) {

			const parent = Math.floor( x / 2 ) / 8 + Math.floor( y / 2 ) / 8 * 10;
			worst = Math.max( worst, Math.abs( out[ ( y * 16 + x ) * 4 ] - parent * 0.2 ) );

		}

		expect( worst ).toBeLessThan( 1e-4 );
		history.dispose();

	} );

	it( 'merges a smaller history into a still accumulation by sample count', async () => {

		const history = new OIDNTemporalHistory( device );
		history.reserve( 16, 16 );
		history.accumulate( frame( 8, 8, 2 ), camera( 8, 8 ) );
		const merged = history.merge( frame( 16, 16, 0 ), 4, camera( 16, 16 ) );
		const values = inner( await pixels( merged.color, 16, 16 ), 16, 16 );
		// history 1 / 4, accumulation 4: 2 · 0.25 / 4.25
		expect( Math.max( ...values ) ).toBeCloseTo( 2 * 0.25 / 4.25, 3 );
		expect( Math.min( ...values ) ).toBeCloseTo( 2 * 0.25 / 4.25, 3 );
		history.dispose();

	} );

	it( 'keeps a short history on reflective surfaces only', async () => {

		const run = async ( options ) => {

			const history = new OIDNTemporalHistory( device );
			for ( let k = 0; k < 6; k ++ ) history.accumulate( frame( 8, 8, k, options ), camera( 8, 8 ) );
			const len = inner( await pixels( history.textures.albedo, 8, 8 ), 8, 8, 3 )[ 0 ];
			history.dispose();
			return len;

		};

		expect( await run( { roughness: 0.1 } ) ).toBe( 6 );
		expect( await run( { roughness: 0.1, reflective: true } ) ).toBe( 2 );

	} );

	it( 'averages past frames of an export with a tent, and starts again after a cut', async () => {

		const window = new OIDNFrameWindow( device );
		const outs = [];
		for ( const v of [ 1, 2, 3 ] ) {

			const out = window.step( frame( 8, 8, v ), camera( 8, 8 ) );
			outs.push( inner( await pixels( out, 8, 8 ), 8, 8 )[ 0 ] );

		}

		expect( outs[ 0 ] ).toBeCloseTo( 1, 5 );
		expect( outs[ 1 ] ).toBeCloseTo( ( 2 + 1 * 0.8 ) / 1.8, 4 );
		expect( outs[ 2 ] ).toBeCloseTo( ( 3 + 2 * 0.8 + 1 * 0.6 ) / 2.4, 4 );

		window.cut();
		const after = window.step( frame( 8, 8, 5 ), camera( 8, 8 ) );
		expect( inner( await pixels( after, 8, 8 ), 8, 8 )[ 0 ] ).toBeCloseTo( 5, 5 );
		window.dispose();

	} );

	it( 'averages the light, so a past frame\'s texture never shows', async () => {

		const window = new OIDNFrameWindow( device );
		window.step( frame( 8, 8, 0.5 * 0.2, { base: 0.2 } ), camera( 8, 8 ) );
		const out = window.step( frame( 8, 8, 0.5 * 0.8, { base: 0.8 } ), camera( 8, 8 ) );
		expect( inner( await pixels( out, 8, 8 ), 8, 8 )[ 0 ] ).toBeCloseTo( 0.4, 5 );
		window.dispose();

	} );

	it( 'drops a past frame whose view of the point turned too far', async () => {

		const run = async ( x ) => {

			const window = new OIDNFrameWindow( device );
			window.step( frame( 8, 8, 1 ), camera( 8, 8 ) );
			const out = window.step( frame( 8, 8, 2 ), camera( 8, 8, x ) );
			const v = inner( await pixels( out, 8, 8 ), 8, 8 );
			window.dispose();
			return v;

		};

		// 2 cm across at 5 units turns the view by 0.2°: counted. 1 unit, 11°: not.
		expect( Math.max( ...( await run( 0.02 ) ) ) ).toBeCloseTo( ( 2 + 0.8 ) / 1.8, 4 );
		expect( Math.min( ...( await run( 1 ) ) ) ).toBeCloseTo( 2, 5 );

	} );

	it( 'does not average another object that took the pixel', async () => {

		const window = new OIDNFrameWindow( device );
		window.step( frame( 8, 8, 1, { leaf: 3 } ), camera( 8, 8 ) );
		const out = window.step( frame( 8, 8, 2, { leaf: 4 } ), camera( 8, 8 ) );
		expect( inner( await pixels( out, 8, 8 ), 8, 8 )[ 0 ] ).toBeCloseTo( 2, 5 );
		window.dispose();

	} );

	it( 'finds a moved object where it stood in each past frame', async () => {

		const run = async ( tracked ) => {

			const window = new OIDNFrameWindow( device );
			// The move turns the view of each point; only the tracking is under test here.
			window.settings.viewTurn = [ 170, 180 ];
			const matrix = new Float32Array( new Matrix4().elements );
			if ( tracked ) window.track( 0, () => matrix );
			window.step( frame( 8, 8, 1 ), camera( 8, 8 ) );
			matrix.set( new Matrix4().makeTranslation( 0, 0, - 1 ).elements );
			const out = window.step( frame( 8, 8, 2, { wall: WALL + 1 } ), camera( 8, 8 ) );
			const v = inner( await pixels( out, 8, 8 ), 8, 8 )[ 0 ];
			window.dispose();
			return v;

		};

		// A moved object keeps two past frames: tent weight 2/3 on the one before.
		expect( await run( true ) ).toBeCloseTo( ( 2 + 2 / 3 ) / ( 5 / 3 ), 4 );
		expect( await run( false ) ).toBeCloseTo( 2, 5 );

	} );

} );
