import { describe, it, expect, vi } from 'vitest';

vi.mock( 'oidn-webgpu', () => ( { loadDenoiser: async () => ( { dispose() {} } ) } ) );
vi.stubGlobal( 'fetch', async () => ( { ok: true, arrayBuffer: async () => new ArrayBuffer( 4 ) } ) );
vi.stubGlobal( 'GPUBufferUsage', { COPY_DST: 8, COPY_SRC: 4, STORAGE: 128 } );
vi.stubGlobal( 'GPUTextureUsage', { COPY_SRC: 1, TEXTURE_BINDING: 4, STORAGE_BINDING: 8 } );

const { OIDNDenoiser } = await import( '@/core/viewer/denoise/OIDNDenoiser.js' );

const priorityFor = ( width, height, cap = 1024 ) => {

	const dn = new OIDNDenoiser( { domElement: { width: 8, height: 8 } } );
	dn.maxTileSize = cap;
	return dn._priority( width, height );

};

describe( 'OIDNDenoiser — whole or strips', () => {

	it( 'denoises a frame within the cap\'s area whole, border included', () => {

		expect( priorityFor( 1024, 1024 ) ).toBe( 'throughput' );
		expect( priorityFor( 512, 512 ) ).toBe( 'throughput' );

	} );

	// oidn-webgpu's memory follows the frame's area: 1312×752 is smaller than the 1056² already allowed.
	it( 'keeps a wide frame whole when its area fits', () => {

		expect( priorityFor( 1280, 720 ) ).toBe( 'throughput' );
		expect( priorityFor( 1024, 256 ) ).toBe( 'throughput' );

	} );

	it( 'splits a frame larger in area into strips', () => {

		expect( priorityFor( 1920, 1080 ) ).toBe( 'responsive' );
		expect( priorityFor( 1025, 1025 ) ).toBe( 'responsive' );
		expect( priorityFor( 256, 256, 128 ) ).toBe( 'responsive' );

	} );

	// The network holds nothing sized to the frame.
	it( 'loads no network on a resize or a smaller moving frame', () => {

		const dn = new OIDNDenoiser( { domElement: { width: 8, height: 8 } } );
		dn.setSize( 1024, 1024 );
		const rebuild = vi.spyOn( dn, '_setupUNetDenoiser' );

		dn.setFrameSize( 512, 512 );
		dn.setFrameSize( 2048, 2048 );

		expect( rebuild ).not.toHaveBeenCalled();
		expect( [ dn._renderWidth, dn._frameWidth ] ).toEqual( [ 2048, 2048 ] );

	} );

} );

describe( 'OIDNDenoiser — a denoise run', () => {

	const output = { data: {} };
	const denoiserAt = ( width, height, parts ) => {

		const dn = new OIDNDenoiser( { domElement: { width: 8, height: 8 } } );
		dn.setSize( width, height );
		dn._gpuInputBufferSize = { width, height };
		dn.state.abortController = new AbortController();
		dn.gpuDevice = { features: new Set( [ 'timestamp-query' ] ) };
		dn.unet = { denoise: vi.fn( async ( inputs, { progress, profile } ) => {

			for ( const [ index, region ] of parts.entries() ) await progress( { output, region, index, count: parts.length } );
			return { output, stats: { route: parts.length > 1 ? 'strips' : 'whole', parts: parts.length }, profile: profile ? { totalMs: 5, layers: [] } : undefined };

		} ) };
		return dn;

	};

	it( 'writes each part into the picture as it lands, in frame pixels without the border', async () => {

		const dn = denoiserAt( 1920, 1080, [ { x: 0, y: 0, width: 1952, height: 560 }, { x: 0, y: 560, width: 1952, height: 560 } ] );
		const unpack = vi.spyOn( dn, '_unpackToTexture' ).mockImplementation( () => {} );

		await dn._executeWithAbortGPU( {}, true );

		const [ , options ] = dn.unet.denoise.mock.calls[ 0 ];
		expect( options ).toMatchObject( { priority: 'responsive', scheduling: 'animation-frame', profile: false } );
		expect( options.signal ).toBe( dn.state.abortController.signal );
		expect( unpack.mock.calls.map( call => call[ 1 ] ) ).toEqual( [ { x: 0, y: 0, width: 1920, height: 544 }, { x: 0, y: 544, width: 1920, height: 536 } ] );
		expect( dn.lastRoute ).toEqual( { route: 'strips', parts: 2 } );

	} );

	it( 'denoises a smaller moving frame whole, and the closing denoise on the event loop', async () => {

		const dn = denoiserAt( 1920, 1080, [ { x: 0, y: 0, width: 992, height: 576 } ] );
		vi.spyOn( dn, '_unpackToTexture' ).mockImplementation( () => {} );
		dn.setFrameSize( 960, 540 );

		await dn._executeWithAbortGPU( {}, false );

		expect( dn.unet.denoise.mock.calls[ 0 ][ 1 ] ).toMatchObject( { priority: 'throughput', scheduling: 'event-loop' } );

	} );

	it( 'profiles only the run it was armed for', async () => {

		const dn = denoiserAt( 512, 512, [ { x: 0, y: 0, width: 544, height: 544 } ] );
		vi.spyOn( dn, '_unpackToTexture' ).mockImplementation( () => {} );

		expect( dn.profileNextDenoise() ).toBe( true );
		await dn._executeWithAbortGPU( {} );
		expect( await dn.getLastDenoiseProfile() ).toEqual( { totalMs: 5, layers: [] } );

		await dn._executeWithAbortGPU( {} );
		expect( dn.unet.denoise.mock.calls[ 1 ][ 1 ].profile ).toBe( false );

		dn.gpuDevice = { features: new Set() };
		expect( dn.profileNextDenoise() ).toBe( false );
		expect( await dn.getLastDenoiseProfile() ).toBeNull();

	} );

} );

describe( 'OIDNDenoiser — moving-camera frames', () => {

	const fakeDevice = () => ( {
		createBuffer: vi.fn( ( { size } ) => ( { size, destroy: vi.fn() } ) ),
		createTexture: vi.fn( ( { size } ) => ( { size, destroy: vi.fn() } ) ),
	} );

	const denoiserAt = ( width, height ) => {

		const dn = new OIDNDenoiser( { domElement: { width: 8, height: 8 } } );
		dn.setSize( width, height );
		dn.gpuDevice = fakeDevice();
		return dn;

	};

	it( 'cancels a run sized for the other frame, and waits for it before the next', () => {

		const dn = denoiserAt( 1024, 1024 );
		dn._enabled = true;
		dn.unet = {};
		dn.state.isDenoising = true;
		const abort = vi.spyOn( dn, 'abort' );

		dn.setFrameSize( 512, 512 );

		expect( abort ).toHaveBeenCalledOnce();
		expect( dn._drainAborted ).toBe( true );
		expect( [ dn._frameWidth, dn._frameHeight ] ).toEqual( [ 512, 512 ] );

	} );

	it( 'reuses the input buffers, which are sized for the render', () => {

		const dn = denoiserAt( 1024, 1024 );
		dn._ensureGPUInputBuffers( 1024, 1024 );
		const buffer = dn._gpuInputBuffers.color;

		dn._ensureGPUInputBuffers( 512, 512 );

		expect( dn._gpuInputBuffers.color ).toBe( buffer );
		expect( buffer.size ).toBe( 1056 * 1056 * 16 );
		expect( dn._gpuInputBufferSize ).toEqual( { width: 512, height: 512 } );

	} );

	// The picture it replaces is on screen until the run publishes; each move goes small and back.
	it( 'keeps the other size\'s picture alive and takes it back', () => {

		const dn = denoiserAt( 1024, 1024 );
		const device = dn.gpuDevice;
		dn._ensureOutputTexture( device, 1024, 1024 );
		const full = dn._outGPUTexture;

		dn._ensureOutputTexture( device, 512, 512 );
		const small = dn._outGPUTexture;
		expect( full.destroy ).not.toHaveBeenCalled();

		dn._ensureOutputTexture( device, 1024, 1024 );
		expect( dn._outGPUTexture ).toBe( full );
		expect( small.destroy ).not.toHaveBeenCalled();
		expect( device.createTexture ).toHaveBeenCalledTimes( 2 );

		dn._ensureOutputTexture( device, 256, 256 );
		expect( small.destroy ).toHaveBeenCalledOnce();
		expect( full.destroy ).not.toHaveBeenCalled();

	} );

} );
