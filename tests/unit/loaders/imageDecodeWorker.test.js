import { describe, it, expect, vi, afterEach } from 'vitest';
import { decodeOpaque } from '@/core/loaders/ImageDecodeWorker.js';

// ImageDecoder's shape: decode() → { image }, image.copyTo( RGBA bytes ), close() on both.
function fakeDecoder( pixels, width, height ) {

	const closed = { decoder: 0, image: 0 };
	class Decoder {

		constructor( init ) {

			this.init = init;
			Decoder.last = this;

		}

		async decode() {

			return { image: {
				displayWidth: width * 2, displayHeight: height, visibleRect: { width, height },
				allocationSize: ( { format } ) => ( format === 'RGBA' ? pixels.length : 0 ),
				copyTo: async ( out, { format } ) => {

					expect( format ).toBe( 'RGBA' );
					out.set( pixels );

				},
				close: () => closed.image ++,
			} };

		}

		close() {

			closed.decoder ++;

		}

	}

	return { Decoder, closed };

}

describe( 'decodeOpaque', () => {

	it( 'hands back an opaque image\'s pixels, decoded unpremultiplied with no colour conversion, and closes what it opened', async () => {

		const pixels = new Uint8Array( [ 10, 20, 30, 255, 40, 50, 60, 255 ] );
		const { Decoder, closed } = fakeDecoder( pixels, 2, 1 );
		const bytes = new ArrayBuffer( 4 );
		const image = await decodeOpaque( bytes, 'image/png', Decoder );

		expect( Array.from( image.data ) ).toEqual( Array.from( pixels ) );
		expect( [ image.width, image.height ] ).toEqual( [ 2, 1 ] );
		expect( Decoder.last.init ).toEqual( { data: bytes, type: 'image/png', premultiplyAlpha: 'none', colorSpaceConversion: 'none' } );
		expect( closed ).toEqual( { decoder: 1, image: 1 } );

	} );

	it( 'gives null for an image with any alpha below 255: Firefox\'s decoder premultiplies it', async () => {

		const { Decoder, closed } = fakeDecoder( new Uint8Array( [ 255, 255, 255, 255, 72, 72, 72, 72 ] ), 2, 1 );
		expect( await decodeOpaque( new ArrayBuffer( 4 ), 'image/png', Decoder ) ).toBe( null );
		expect( closed ).toEqual( { decoder: 1, image: 1 } );

	} );

	it( 'closes the decoder when decoding fails', async () => {

		const { Decoder, closed } = fakeDecoder( new Uint8Array( 4 ), 1, 1 );
		Decoder.prototype.decode = vi.fn( async () => {

			throw new Error( 'broken file' );

		} );
		await expect( decodeOpaque( new ArrayBuffer( 4 ), 'image/png', Decoder ) ).rejects.toThrow( 'broken file' );
		expect( closed.decoder ).toBe( 1 );

	} );

} );

describe( 'decodeImageBitmap', () => {

	// A worker that answers each decode as the real one would: pixels for an opaque image, `translucent` otherwise.
	class FakeDecodeWorker {

		static made = 0;
		static answer = 'opaque';
		static instances = [];

		constructor() {

			if ( FakeDecodeWorker.answer === 'refuse' ) throw new Error( 'blocked by the page\'s policy' );
			FakeDecodeWorker.made ++;
			FakeDecodeWorker.instances.push( this );
			this.terminated = false;

		}

		postMessage( { id } ) {

			if ( FakeDecodeWorker.answer === 'crash' ) return setTimeout( () => this.onerror( new Event( 'error' ) ) );
			setTimeout( () => this.onmessage( { data: FakeDecodeWorker.answer === 'opaque'
				? { id, data: new Uint8Array( [ 1, 2, 3, 255 ] ), width: 1, height: 1 }
				: FakeDecodeWorker.answer === 'error' ? { id, error: 'broken' } : { id, translucent: true } } ) );

		}

		terminate() {

			this.terminated = true;

		}

	}

	const setup = async ( userAgent ) => {

		vi.resetModules();
		vi.stubGlobal( 'navigator', { userAgent, hardwareConcurrency: 4 } );
		vi.stubGlobal( 'ImageDecoder', class {} );
		vi.stubGlobal( 'ImageData', class {

			constructor( data, width, height ) {

				Object.assign( this, { data, width, height } );

			}

		} );
		// A bitmap holds its own copy of the pixels, as the browser's does.
		const made = vi.fn( async ( source, options ) => ( { source, options, pixels: source.data && Array.from( source.data ) } ) );
		vi.stubGlobal( 'createImageBitmap', made );
		const platform = await import( '@/core/Platform.js' );
		platform.configurePlatform( { Worker: FakeDecodeWorker } );
		const loader = await import( '@/core/loaders/PlatformImageLoader.js' );
		return { ...loader, made, platform };

	};

	afterEach( async () => {

		vi.unstubAllGlobals();
		vi.resetModules();

	} );

	it( 'decodes a PNG in a worker where the browser decodes one at a time, and makes the bitmap from its pixels', async () => {

		FakeDecodeWorker.answer = 'opaque';
		const { decodeImageBitmap, decodesInWorkers, made, platform } = await setup( 'Mozilla/5.0 Gecko/20100101 Firefox/147.0' );
		expect( decodesInWorkers( 'image/png' ) ).toBe( true );
		expect( decodesInWorkers( 'image/jpeg' ) ).toBe( true );
		expect( decodesInWorkers( 'image/webp' ) ).toBe( false );

		const bitmap = await decodeImageBitmap( new Blob( [ new Uint8Array( 8 ) ], { type: 'image/png' } ), { premultiplyAlpha: 'none' }, true );
		expect( bitmap.pixels ).toEqual( [ 1, 2, 3, 255 ] );
		expect( bitmap.source.data.buffer.byteLength ).toBe( 0 );
		expect( bitmap.options ).toEqual( { premultiplyAlpha: 'none' } );
		expect( made ).toHaveBeenCalledTimes( 1 );
		platform.configurePlatform( { Worker: null } );

	} );

	it( 'decodes on the page an image the worker finds translucent or cannot decode, as before', async () => {

		for ( const answer of [ 'translucent', 'error' ] ) {

			FakeDecodeWorker.answer = answer;
			const { decodeImageBitmap, made, platform } = await setup( 'Mozilla/5.0 Gecko/20100101 Firefox/147.0' );
			const blob = new Blob( [ new Uint8Array( 8 ) ], { type: 'image/png' } );
			const bitmap = await decodeImageBitmap( blob, { premultiplyAlpha: 'none' }, true );
			expect( bitmap.source ).toBe( blob );
			expect( bitmap.options ).toEqual( { premultiplyAlpha: 'none', colorSpaceConversion: 'none' } );
			expect( made ).toHaveBeenCalledTimes( 1 );
			platform.configurePlatform( { Worker: null } );

		}

	} );

	it( 'decodes every image on the page once a worker fails, those still queued included', async () => {

		FakeDecodeWorker.answer = 'crash';
		const { decodeImageBitmap, decodesInWorkers, made, platform } = await setup( 'Mozilla/5.0 Gecko/20100101 Firefox/147.0' );
		const blobs = Array.from( { length: 7 }, () => new Blob( [ new Uint8Array( 8 ) ], { type: 'image/png' } ) );
		const bitmaps = await Promise.all( blobs.map( ( blob ) => decodeImageBitmap( blob, {}, true ) ) );
		expect( bitmaps.map( ( b ) => b.source ) ).toEqual( blobs );
		expect( made ).toHaveBeenCalledTimes( 7 );
		expect( decodesInWorkers( 'image/png' ) ).toBe( false );
		platform.configurePlatform( { Worker: null } );

	} );

	it( 'decodes on the page an image that may be turned (no header size): ImageDecoder applies no orientation', async () => {

		FakeDecodeWorker.answer = 'opaque';
		FakeDecodeWorker.made = 0;
		const { decodeImageBitmap, made, platform } = await setup( 'Mozilla/5.0 Gecko/20100101 Firefox/147.0' );
		const blob = new Blob( [ new Uint8Array( 8 ) ], { type: 'image/jpeg' } );
		expect( ( await decodeImageBitmap( blob, {} ) ).source ).toBe( blob );
		expect( made ).toHaveBeenCalledTimes( 1 );
		expect( FakeDecodeWorker.made ).toBe( 0 );
		platform.configurePlatform( { Worker: null } );

	} );

	it( 'decodes on the page when no worker can start, and asks no worker again', async () => {

		FakeDecodeWorker.answer = 'refuse';
		const { decodeImageBitmap, decodesInWorkers, made, platform } = await setup( 'Mozilla/5.0 Gecko/20100101 Firefox/147.0' );
		const blobs = [ 0, 1, 2 ].map( () => new Blob( [ new Uint8Array( 8 ) ], { type: 'image/png' } ) );
		const bitmaps = await Promise.all( blobs.map( ( blob ) => decodeImageBitmap( blob, {}, true ) ) );
		expect( bitmaps.map( ( b ) => b.source ) ).toEqual( blobs );
		expect( decodesInWorkers( 'image/png' ) ).toBe( false );
		FakeDecodeWorker.answer = 'opaque';
		const later = new Blob( [ new Uint8Array( 8 ) ], { type: 'image/png' } );
		expect( ( await decodeImageBitmap( later, {}, true ) ).source ).toBe( later );
		expect( made ).toHaveBeenCalledTimes( 4 );
		platform.configurePlatform( { Worker: null } );

	} );

	it( 'leaves every other browser on createImageBitmap', async () => {

		FakeDecodeWorker.made = 0;
		const { decodeImageBitmap, decodesInWorkers, made, platform } = await setup( 'Mozilla/5.0 AppleWebKit/537.36 Chrome/159.0 Safari/537.36' );
		expect( decodesInWorkers( 'image/png' ) ).toBe( false );
		const blob = new Blob( [ new Uint8Array( 8 ) ], { type: 'image/png' } );
		expect( ( await decodeImageBitmap( blob, {} ) ).source ).toBe( blob );
		expect( made ).toHaveBeenCalledTimes( 1 );
		expect( FakeDecodeWorker.made ).toBe( 0 );
		platform.configurePlatform( { Worker: null } );

	} );

	it( 'keeps at most the pool\'s workers busy, and lets them go when idle', async () => {

		vi.useFakeTimers();
		try {

			FakeDecodeWorker.answer = 'opaque';
			FakeDecodeWorker.made = 0;
			const { decodeImageBitmap, platform } = await setup( 'Mozilla/5.0 Gecko/20100101 Firefox/147.0' );
			const decodes = Array.from( { length: 9 }, () => decodeImageBitmap( new Blob( [ new Uint8Array( 8 ) ], { type: 'image/png' } ), {}, true ) );
			for ( let i = 0; i < 20; i ++ ) await vi.advanceTimersByTimeAsync( 1 );
			await Promise.all( decodes );
			// hardwareConcurrency 4: three workers, let go 5 s after the last decode.
			expect( FakeDecodeWorker.made ).toBe( 3 );
			const pool = FakeDecodeWorker.instances.slice( - 3 );
			expect( pool.some( ( w ) => w.terminated ) ).toBe( false );
			await vi.advanceTimersByTimeAsync( 5000 );
			expect( pool.every( ( w ) => w.terminated ) ).toBe( true );
			platform.configurePlatform( { Worker: null } );

		} finally {

			vi.useRealTimers();

		}

	} );

	it( 'keeps an idle pool for a decode that comes within 5 s, and starts a fresh one after it closed', async () => {

		vi.useFakeTimers();
		try {

			FakeDecodeWorker.answer = 'opaque';
			FakeDecodeWorker.made = 0;
			const { decodeImageBitmap, platform } = await setup( 'Mozilla/5.0 Gecko/20100101 Firefox/147.0' );
			const decode = async () => {

				const done = decodeImageBitmap( new Blob( [ new Uint8Array( 8 ) ], { type: 'image/png' } ), {}, true );
				for ( let i = 0; i < 5; i ++ ) await vi.advanceTimersByTimeAsync( 1 );
				return done;

			};

			await decode();
			const first = FakeDecodeWorker.instances.at( - 1 );
			await vi.advanceTimersByTimeAsync( 4000 );
			await decode();
			await vi.advanceTimersByTimeAsync( 4000 );
			expect( first.terminated ).toBe( false );
			expect( FakeDecodeWorker.made ).toBe( 1 );
			await vi.advanceTimersByTimeAsync( 1000 );
			expect( first.terminated ).toBe( true );
			await decode();
			expect( FakeDecodeWorker.made ).toBe( 2 );
			expect( FakeDecodeWorker.instances.at( - 1 ) ).not.toBe( first );
			platform.configurePlatform( { Worker: null } );

		} finally {

			vi.useRealTimers();

		}

	} );

	it( 'turns the bitmap over only where the loader asked for it', async () => {

		FakeDecodeWorker.answer = 'opaque';
		const { decodeImageBitmap, made, platform } = await setup( 'Mozilla/5.0 Gecko/20100101 Firefox/147.0' );
		const png = () => new Blob( [ new Uint8Array( 8 ) ], { type: 'image/png' } );
		expect( ( await decodeImageBitmap( png(), { imageOrientation: 'flipY', premultiplyAlpha: 'none' }, true ) ).options ).toEqual( { premultiplyAlpha: 'none', imageOrientation: 'flipY' } );
		expect( ( await decodeImageBitmap( png(), { imageOrientation: 'from-image' }, true ) ).options ).toEqual( { premultiplyAlpha: 'none' } );
		expect( made ).toHaveBeenCalledTimes( 2 );
		platform.configurePlatform( { Worker: null } );

	} );

} );

describe( 'the decode worker', () => {

	afterEach( () => {

		vi.unstubAllGlobals();
		vi.resetModules();

	} );

	async function worker( pixels ) {

		class WorkerGlobalScope {}
		const scope = Object.assign( new WorkerGlobalScope(), { postMessage: vi.fn() } );
		vi.stubGlobal( 'WorkerGlobalScope', WorkerGlobalScope );
		vi.stubGlobal( 'self', scope );
		vi.stubGlobal( 'ImageDecoder', pixels ? fakeDecoder( pixels, 1, 1 ).Decoder : class {

			async decode() {

				throw new Error( 'not an image' );

			}

			close() {}

		} );
		vi.resetModules();
		await import( '@/core/loaders/ImageDecodeWorker.js' );
		return scope;

	}

	it( 'posts an opaque image\'s pixels with their buffer handed over', async () => {

		const scope = await worker( new Uint8Array( [ 1, 2, 3, 255 ] ) );
		await scope.onmessage( { data: { id: 7, bytes: new ArrayBuffer( 4 ), type: 'image/png' } } );
		const [ message, transfer ] = scope.postMessage.mock.calls[ 0 ];
		expect( message ).toMatchObject( { id: 7, width: 1, height: 1 } );
		expect( Array.from( message.data ) ).toEqual( [ 1, 2, 3, 255 ] );
		expect( transfer ).toEqual( [ message.data.buffer ] );

	} );

	it( 'answers translucent for an image with alpha below 255, and the error for one it cannot decode', async () => {

		let scope = await worker( new Uint8Array( [ 1, 2, 3, 128 ] ) );
		await scope.onmessage( { data: { id: 1, bytes: new ArrayBuffer( 4 ), type: 'image/png' } } );
		expect( scope.postMessage ).toHaveBeenCalledWith( { id: 1, translucent: true } );
		scope = await worker( null );
		await scope.onmessage( { data: { id: 2, bytes: new ArrayBuffer( 4 ), type: 'image/png' } } );
		expect( scope.postMessage ).toHaveBeenCalledWith( { id: 2, error: 'not an image' } );

	} );

} );
