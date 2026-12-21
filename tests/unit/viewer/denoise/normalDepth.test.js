import { describe, it, expect, vi, afterEach } from 'vitest';
import { Matrix4 } from 'three';
import { NormalDepth } from '@/core/viewer/denoise/NormalDepth.js';

const KEYS = [ 'pathtracer:normalDepth', 'pathtracer:shadingNormal' ];

function stage() {

	let finish;
	const renderer = {
		compileComputeAsync: vi.fn( () => new Promise( r => ( finish = r ) ) ),
		compute: vi.fn(),
		copyTextureToTexture: vi.fn(),
	};
	const pathTracer = { uniforms: { get: () => ( { value: new Matrix4() } ) } };
	const nd = new NormalDepth( renderer, { pathTracer, width: 4, height: 4 } );
	nd._syncStorageBuffers = () => true;
	nd.cameraRay.sync = () => {};

	const textures = new Map( KEYS.map( k => [ k, { stale: true } ] ) );
	const context = {
		setTexture: ( k, v ) => textures.set( k, v ),
		getTexture: k => textures.get( k ),
		removeTexture: k => textures.delete( k ),
	};
	return { nd, renderer, context, textures, finish: () => finish() };

}

afterEach( () => vi.unstubAllGlobals() );

describe( 'NormalDepth — its pass compiles', () => {

	it( 'in the background, and runs once compiled', async () => {

		vi.stubGlobal( 'requestAnimationFrame', () => 0 );
		const { nd, renderer, context, textures, finish } = stage();

		nd.render( context );
		expect( renderer.compileComputeAsync ).toHaveBeenCalledWith( nd._computeNode );
		expect( renderer.compute ).not.toHaveBeenCalled();
		expect( nd.compiling ).toBeInstanceOf( Promise );
		// The scene before's G-buffer is not left for the denoisers meanwhile.
		expect( KEYS.some( k => textures.has( k ) ) ).toBe( false );

		finish();
		await nd.compiling;
		expect( nd.compiling ).toBe( null );
		nd.render( context );
		expect( renderer.compute ).toHaveBeenCalledTimes( 1 );
		expect( KEYS.every( k => textures.get( k )?.isTexture ) ).toBe( true );

	} );

	it( 'from startCompile(), so the first frame a driver loop draws has it', async () => {

		vi.stubGlobal( 'requestAnimationFrame', () => 0 );
		const { nd, renderer, context, finish } = stage();

		nd.startCompile();
		expect( renderer.compileComputeAsync ).toHaveBeenCalledTimes( 1 );
		expect( nd.compiling ).toBeInstanceOf( Promise );
		nd.startCompile();
		expect( renderer.compileComputeAsync ).toHaveBeenCalledTimes( 1 );

		finish();
		await nd.compiling;
		nd.render( context );
		expect( renderer.compute ).toHaveBeenCalledTimes( 1 );

		// Disabled, it builds nothing.
		const off = stage();
		off.nd.enabled = false;
		off.nd.startCompile();
		expect( off.renderer.compileComputeAsync ).not.toHaveBeenCalled();

	} );

	it( 'at its first dispatch where nothing can compile in the background', () => {

		vi.stubGlobal( 'requestAnimationFrame', undefined );
		const { nd, renderer, context } = stage();

		nd.render( context );
		expect( renderer.compileComputeAsync ).not.toHaveBeenCalled();
		expect( renderer.compute ).toHaveBeenCalledTimes( 1 );

	} );

} );

describe( 'NormalDepth — what it publishes', () => {

	it( 'one depth picture, republished while nothing moves; no previous frame', () => {

		vi.stubGlobal( 'requestAnimationFrame', undefined );
		const { nd, renderer, context, textures } = stage();

		nd.render( context );
		const depth = textures.get( 'pathtracer:normalDepth' );
		expect( depth ).toBe( nd._outputRT.texture );
		expect( renderer.copyTextureToTexture ).toHaveBeenCalledTimes( 2 );

		nd.render( context );
		expect( renderer.compute ).toHaveBeenCalledTimes( 1 );
		expect( textures.get( 'pathtracer:normalDepth' ) ).toBe( depth );

		nd.reset();
		nd.render( context );
		expect( renderer.compute ).toHaveBeenCalledTimes( 2 );
		expect( textures.get( 'pathtracer:normalDepth' ) ).toBe( depth );
		expect( textures.has( 'pathtracer:prevNormalDepth' ) ).toBe( false );

	} );

	it( 'lets every texture go while off, and publishes again once back on', () => {

		vi.stubGlobal( 'requestAnimationFrame', undefined );
		const { nd, renderer, context, textures } = stage();
		nd.context = context;
		nd.render( context );
		const disposed = [];
		for ( const t of [ nd._outputStorageTex, nd._shadingStorageTex, nd._outputRT, nd._shadingRT ] ) {

			t.addEventListener( 'dispose', () => disposed.push( t ) );

		}

		nd.releaseGPUMemory();
		expect( disposed.length ).toBe( 4 );
		expect( KEYS.some( k => textures.has( k ) ) ).toBe( false );

		nd.render( context );
		expect( renderer.compute ).toHaveBeenCalledTimes( 2 );
		expect( textures.get( 'pathtracer:normalDepth' ) ).toBe( nd._outputRT.texture );

	} );

	it( 'follows the path tracer to a new size before republishing, though nothing else changed', () => {

		vi.stubGlobal( 'requestAnimationFrame', undefined );
		const { nd, renderer, context, textures } = stage();
		textures.set( 'pathtracer:color', { image: { width: 4, height: 4 } } );

		nd.render( context );
		nd.render( context );
		expect( renderer.compute ).toHaveBeenCalledTimes( 1 );

		// An exactly proportional canvas resize: the path tracer resizes itself, no camera move, no reset.
		textures.set( 'pathtracer:color', { image: { width: 8, height: 8 } } );
		nd.render( context );
		expect( renderer.compute ).toHaveBeenCalledTimes( 2 );
		expect( [ nd._outputRT.width, nd._outputRT.height ] ).toEqual( [ 8, 8 ] );

	} );

} );
