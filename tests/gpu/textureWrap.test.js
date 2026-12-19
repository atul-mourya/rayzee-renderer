/**
 * A map's wrap mode, as three.js reads it: repeat, clamp to edge, mirrored repeat. The texture arrays' sampler repeats,
 * so sampleBucket folds and clamps the coordinates itself, half a texel inside the layer's edge.
 */

import { afterAll, beforeAll, expect, it } from 'vitest';
import { ClampToEdgeWrapping, DataArrayTexture, DataTexture, LinearFilter, Mesh, MeshStandardMaterial, MirroredRepeatWrapping, PlaneGeometry, RepeatWrapping, Scene } from 'three';
import { int, float, vec2, vec4, mat3, vec3 } from 'three/tsl';
import { describeGPU, createRenderer, evaluate } from './gpu.js';
import { sampleBucket, buildBucketTextureNodes, mapUV, processBump, NO_UV_AXES } from '@/core/shaders/TextureSampling.js';
import { nodePlatform } from '@/core/node/NodePlatform.js';
import { NodeWorker } from '@/core/node/NodeWorker.js';
import { configurePlatform } from '@/core/Platform.js';
import { openHeadless } from '@/core/viewer/Headless.js';

const ROOT = new URL( '../../', import.meta.url );

// Vitest hands the engine's `?worker&inline` imports a dev-server path; run that file in a thread instead.
class SourceWorker extends NodeWorker {

	constructor( url, options ) {

		const file = new URL( String( url ).replace( /^\//, '' ).split( '?' )[ 0 ], ROOT );
		super( `data:text/javascript,${ encodeURIComponent( `import ${ JSON.stringify( file.href ) };` ) }`, options );

	}

}

// Four texels along u, red 10, 20, 30, 40 (of 255); one row.
function strip() {

	const data = new Uint8Array( [ 10, 0, 0, 255, 20, 0, 0, 255, 30, 0, 0, 255, 40, 0, 0, 255 ] );
	const t = new DataArrayTexture( data, 4, 1, 1 );
	t.minFilter = t.magFilter = LinearFilter;
	t.wrapS = t.wrapT = RepeatWrapping;
	t.generateMipmaps = false;
	t.needsUpdate = true;
	return t;

}

describeGPU( 'texture wrap', () => {

	let renderer, buckets;
	beforeAll( async () => {

		renderer = await createRenderer();
		buckets = buildBucketTextureNodes( [ strip() ] );

	} );
	afterAll( () => renderer?.dispose() );

	// Red (0–255) sampled at each u, the row's centre in v, under one wrap code.
	const sample = async ( us, code ) => {

		const uv = new Float32Array( us.length * 4 );
		us.forEach( ( u, i ) => uv.set( [ u, 0.5, 0, 0 ], i * 4 ) );
		const out = new Float32Array( await evaluate( renderer, us.length, { uv: [ uv, 'vec4' ] }, 'vec4',
			( { uv: at } ) => sampleBucket( buckets, int( 0 ), at.xy, code === null ? null : vec2( code, code ) ),
			{ linearBuckets: buckets, wrapModes: true } ) );
		return us.map( ( _, i ) => Math.round( out[ i * 4 ] * 255 ) );

	};

	it( 'repeats as the sampler does with no codes, and with code 0', async () => {

		const us = [ 0.375, 1.375, - 0.625, 0.99 ];
		const plain = await sample( us, null );
		expect( plain[ 0 ] ).toBe( 20 );
		expect( plain[ 1 ] ).toBe( 20 );
		expect( plain[ 2 ] ).toBe( 20 );
		// Past the last texel's centre the sampler blends towards the first.
		expect( plain[ 3 ] ).toBeLessThan( 40 );
		expect( await sample( us, 0 ) ).toEqual( plain );

	} );

	it( 'clamps to the edge texels, never blending in the opposite edge', async () => {

		expect( await sample( [ 1.3, 0.99, 7, - 0.5, 0.01, - 3 ], 1 ) ).toEqual( [ 40, 40, 40, 10, 10, 10 ] );
		// Inside, as repeat.
		expect( await sample( [ 0.375, 0.625 ], 1 ) ).toEqual( [ 20, 30 ] );

	} );

	it( 'mirrors every other repeat', async () => {

		// 1.125 → 0.875, 1.375 → 0.625, −0.125 → 0.125, 2.375 → 0.375, 1.0 and 2.0 hold the edge texels.
		expect( await sample( [ 1.125, 1.375, - 0.125, 2.375, 0.375 ], 2 ) ).toEqual( [ 40, 30, 10, 20, 20 ] );
		expect( await sample( [ 0.999, 1.001, 1.999, 2.001 ], 2 ) ).toEqual( [ 40, 40, 10, 10 ] );

	} );

	it( 'takes a clamped bump map\'s slope inside its edge: flat past it', async () => {

		// Heights rising along u, 0 → 255 over 16 texels.
		const data = new Uint8Array( 16 * 4 );
		for ( let x = 0; x < 16; x ++ ) data.fill( x * 17, x * 4, x * 4 + 4 );
		const ramp = new DataArrayTexture( data, 16, 1, 1 );
		ramp.minFilter = ramp.magFilter = LinearFilter;
		ramp.wrapS = ramp.wrapT = RepeatWrapping;
		ramp.needsUpdate = true;
		const linearBuckets = buildBucketTextureNodes( [ ramp ] );
		const tilt = async ( code, u ) => new Float32Array( await evaluate( renderer, 1, { uv: [ new Float32Array( [ u, 0.5, 0, 0 ] ), 'vec4' ] }, 'vec4', ( { uv } ) => {

			const material = { bumpMapIndex: int( 0 ), bumpScale: float( 1 ), bumpDistance: float( 0 ), bumpMapSize: vec2( 0, 0 ),
				bumpTransform: mat3( vec3( 1, 0, code ), vec3( 0, 1, code ), vec3( 0, 0, 1 ) ) };
			return vec4( processBump( vec3( 0, 0, 1 ), material, { bumpUV: uv.xy }, NO_UV_AXES ), 0 );

		}, { linearBuckets, wrapModes: true } ) );
		const lean = ( n ) => Math.hypot( n[ 0 ], n[ 1 ] );

		expect( lean( await tilt( 0, 1.5 ) ) ).toBeGreaterThan( 0.01 );
		expect( lean( await tilt( 1, 1.5 ) ) ).toBe( 0 );

	} );

	it( 'leaves a transformed uv unwrapped only while some map clamps or mirrors', async () => {

		// u' = 2u + 0.25: at u = 0.6, 1.45.
		const transform = mat3( vec3( 2, 0, 0 ), vec3( 0, 1, 0 ), vec3( 0.25, 0, 1 ) );
		const at = async ( wrapModes ) => new Float32Array( await evaluate( renderer, 1, { uv: [ new Float32Array( [ 0.6, 0.5, 0, 0 ] ), 'vec4' ] }, 'vec4',
			( { uv } ) => vec4( mapUV( uv.xy, transform ), 0, 0 ), { linearBuckets: buckets, wrapModes } ) )[ 0 ];
		expect( await at( true ) ).toBeCloseTo( 1.45, 5 );
		expect( await at( false ) ).toBeCloseTo( 0.45, 5 );

	} );

} );

describeGPU( 'texture wrap in a scene', () => {

	let app;
	beforeAll( async () => {

		configurePlatform( { ...nodePlatform(), Worker: SourceWorker } );
		app = await openHeadless( { width: 64, height: 64, strict: false, settings: { maxBounces: 1 } } );
		await app.environmentManager.setMode( 'color' );
		app.environmentManager.envParams.solidSkyColor.set( 0x000000 );

	}, 60000 );
	afterAll( () => app?.dispose() );

	// A plane facing the camera, glowing with a map red on its left half and blue on its right, repeated twice across.
	// The colour at the centre of each quarter of the plane: 'r' or 'b'.
	const quarters = async ( wrap ) => {

		const data = new Uint8Array( 8 * 4 );
		for ( let x = 0; x < 8; x ++ ) data.set( x < 4 ? [ 255, 0, 0, 255 ] : [ 0, 0, 255, 255 ], x * 4 );
		const map = new DataTexture( data, 8, 1 );
		map.wrapS = map.wrapT = wrap;
		map.repeat.set( 2, 1 );
		map.needsUpdate = true;
		const plane = new Mesh( new PlaneGeometry( 2, 2 ), new MeshStandardMaterial( { color: 0x000000, emissive: 0xffffff, emissiveMap: map } ) );
		await app.loadObject3D( new Scene().add( plane ), 'wrap' );
		app.camera.position.set( 0, 0, 3 );
		app.camera.lookAt( 0, 0, 0 );
		await app.renderFrames( 4 );
		const { data: pixels, width, height } = await app.renderToBuffer( { colorSpace: 'linear' } );
		const halfWidth = 3 * Math.tan( app.camera.fov * Math.PI / 360 ) * app.camera.aspect;
		const row = Math.floor( height / 2 );
		return [ - 0.75, - 0.25, 0.25, 0.75 ].map( ( x ) => {

			const at = ( row * width + Math.floor( ( 0.5 + x / ( 2 * halfWidth ) ) * width ) ) * 4;
			return pixels[ at ] > pixels[ at + 2 ] ? 'r' : 'b';

		} ).join( '' );

	};

	it( 'repeats, clamps and mirrors a map as three.js does', async () => {

		expect( await quarters( RepeatWrapping ) ).toBe( 'rbrb' );
		expect( await quarters( ClampToEdgeWrapping ) ).toBe( 'rbbb' );
		expect( await quarters( MirroredRepeatWrapping ) ).toBe( 'rbbr' );

	}, 60000 );

} );
