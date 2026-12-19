import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import { translucent, restoreUnderAlpha, unpremultipliedPixels, straightBitmap, readsStraight, drawablePixels, exactReadsReady } from '@/core/materials/UnpremultipliedPixels.js';
import { TextureCreator } from '@/core/materials/TextureCreator.js';

const rgba = ( ...texels ) => new Uint8Array( texels.flat() );

// What a 2D canvas hands back: stored premultiplied, so colour under alpha 0 is gone and under low alpha rounded.
const throughCanvas = ( [ r, g, b, a ] ) => {

	const keep = ( c ) => ( a === 0 ? 0 : Math.min( 255, Math.round( Math.round( c * a / 255 ) * 255 / a ) ) );
	return [ keep( r ), keep( g ), keep( b ), a ];

};

// The module keeps one context a thread: each test's is lost after it, so the next makes its own.
const made = [];

// A WebGL2 context reading back what was uploaded, as a straight bitmap holds it.
class FakeGL {

	constructor( { maxSize = 4096, complete = true } = {} ) {

		Object.assign( this, { TEXTURE_2D: 1, FRAMEBUFFER: 2, COLOR_ATTACHMENT0: 3, RGBA8: 4, RGBA: 5, UNSIGNED_BYTE: 6, NONE: 0,
			UNPACK_FLIP_Y_WEBGL: 10, UNPACK_PREMULTIPLY_ALPHA_WEBGL: 11, UNPACK_COLORSPACE_CONVERSION_WEBGL: 12, BROWSER_DEFAULT_WEBGL: 0x9244, MAX_TEXTURE_SIZE: 13,
			FRAMEBUFFER_COMPLETE: 20, NO_ERROR: 0 } );
		this.maxSize = maxSize;
		this.complete = complete;
		this.store = {};
		this.deleted = 0;
		made.push( this );

	}

	isContextLost() {

		return !! this.lost;

	}
	getParameter() {

		return this.maxSize;

	}
	createTexture() {

		return {};

	}
	createFramebuffer() {

		return {};

	}
	bindTexture() {}
	bindFramebuffer() {}
	framebufferTexture2D() {}
	pixelStorei( key, value ) {

		this.store[ key ] = value;

	}
	texImage2D( _t, _l, _f, _fmt, _type, source ) {

		this.source = source;

	}
	checkFramebufferStatus() {

		return this.complete ? this.FRAMEBUFFER_COMPLETE : 0;

	}
	readPixels( _x, _y, _w, _h, _f, _t, out ) {

		out.set( this.source.straight );

	}
	getError() {

		return this.pending?.shift() ?? this.NO_ERROR;

	}
	deleteTexture() {

		this.deleted ++;

	}
	deleteFramebuffer() {

		this.deleted ++;

	}

}

function stubWebGL( gl ) {

	vi.stubGlobal( 'OffscreenCanvas', class {

		getContext( kind ) {

			return kind === 'webgl2' ? gl : null;

		}

	} );

}

afterEach( () => {

	for ( const gl of made.splice( 0 ) ) gl.lost = true;
	vi.unstubAllGlobals();

} );

// The thread's check: the probe PNG decodes straight, (255, 128, 64) at alpha 0, and reads back so through WebGL2.
const probeBitmap = ( straight = rgba( [ 255, 128, 64, 0 ] ) ) => ( { width: 1, height: 1, straight, close() {} } );

beforeAll( async () => {

	stubWebGL( new FakeGL() );
	vi.stubGlobal( 'createImageBitmap', async () => probeBitmap() );
	expect( await exactReadsReady() ).toBe( true );
	for ( const gl of made.splice( 0 ) ) gl.lost = true;
	vi.unstubAllGlobals();

} );

describe( 'translucent', () => {

	it( 'finds alpha below 255 only inside its window', () => {

		const data = rgba( [ 1, 2, 3, 255 ], [ 1, 2, 3, 254 ], [ 1, 2, 3, 255 ] );
		expect( translucent( data ) ).toBe( true );
		expect( translucent( data, 0, 4 ) ).toBe( false );
		expect( translucent( data, 4, 4 ) ).toBe( true );
		expect( translucent( data, 8, 4 ) ).toBe( false );

	} );

	it( 'reads a window that is not word-aligned byte by byte', () => {

		const buffer = new Uint8Array( 9 );
		const view = buffer.subarray( 1 );
		view.set( [ 0, 0, 0, 255, 9, 9, 9, 0 ] );
		expect( translucent( view, 0, 4 ) ).toBe( false );
		expect( translucent( view, 4, 4 ) ).toBe( true );

	} );

	it( 'treats colour-only bytes of 255 as opaque', () => {

		expect( translucent( rgba( [ 255, 255, 255, 255 ], [ 0, 0, 0, 255 ] ) ) ).toBe( false );

	} );

} );

describe( 'restoreUnderAlpha', () => {

	const exact = [[ 255, 0, 0, 0 ], [ 0, 255, 0, 10 ], [ 0, 0, 255, 128 ], [ 200, 100, 50, 255 ]];
	const packed = () => rgba( ...exact.map( throughCanvas ) );

	it( 'puts back colour under alpha below 255 and leaves alpha and opaque texels alone', async () => {

		const out = packed();
		const before = Array.from( out );
		const read = vi.fn( () => rgba( [ 255, 0, 0, 1 ], [ 0, 255, 0, 2 ], [ 0, 0, 255, 3 ], [ 9, 9, 9, 4 ] ) );
		expect( await restoreUnderAlpha( out, 0, 4, 1, { width: 4, height: 1 }, read ) ).toBe( true );
		expect( Array.from( out ) ).toEqual( [ 255, 0, 0, 0, 0, 255, 0, 10, 0, 0, 255, 128, ...before.slice( 12 ) ] );

	} );

	it( 'never reads an opaque layer', async () => {

		const out = rgba( [ 1, 2, 3, 255 ], [ 4, 5, 6, 255 ] );
		const read = vi.fn();
		expect( await restoreUnderAlpha( out, 0, 2, 1, { width: 2, height: 1 }, read ) ).toBe( false );
		expect( read ).not.toHaveBeenCalled();
		expect( Array.from( out ) ).toEqual( [ 1, 2, 3, 255, 4, 5, 6, 255 ] );

	} );

	it( 'touches only its own layer of a larger array', async () => {

		const out = rgba( [ 0, 0, 0, 0 ], [ 0, 0, 0, 0 ], [ 0, 0, 0, 0 ], [ 0, 0, 0, 0 ] );
		await restoreUnderAlpha( out, 8, 2, 1, { width: 2, height: 1 }, () => rgba( [ 7, 7, 7, 0 ], [ 8, 8, 8, 0 ] ) );
		expect( Array.from( out ) ).toEqual( [ 0, 0, 0, 0, 0, 0, 0, 0, 7, 7, 7, 0, 8, 8, 8, 0 ] );

	} );

	it( 'leaves the layer as packed when the source cannot be read', async () => {

		for ( const read of [ () => null, () => rgba( [ 1, 1, 1, 1 ] ), () => {

			throw new Error( 'lost' );

		} ] ) {

			const out = packed();
			const before = Array.from( out );
			expect( await restoreUnderAlpha( out, 0, 4, 1, { width: 4, height: 1 }, read ) ).toBe( false );
			expect( Array.from( out ) ).toEqual( before );

		}

	} );

	it( 'resizes a source of another size as a straight bitmap, and closes it', async () => {

		const close = vi.fn();
		const make = vi.fn( async () => ( { width: 4, height: 1, close } ) );
		vi.stubGlobal( 'createImageBitmap', make );
		const read = vi.fn( () => rgba( ...exact ) );
		const out = packed();
		expect( await restoreUnderAlpha( out, 0, 4, 1, { width: 8, height: 2 }, read ) ).toBe( true );
		expect( make ).toHaveBeenCalledWith( { width: 8, height: 2 }, { premultiplyAlpha: 'none', resizeWidth: 4, resizeHeight: 1, resizeQuality: 'high' } );
		expect( read.mock.calls[ 0 ][ 0 ] ).toMatchObject( { width: 4, height: 1 } );
		expect( close ).toHaveBeenCalled();
		expect( Array.from( out.subarray( 0, 4 ) ) ).toEqual( [ 255, 0, 0, 0 ] );

	} );

} );

describe( 'unpremultipliedPixels', () => {

	it( 'uploads with no premultiply, flip or colour conversion, and frees what it made', () => {

		const gl = new FakeGL();
		stubWebGL( gl );
		const source = { width: 2, height: 1, straight: rgba( [ 255, 0, 0, 0 ], [ 1, 2, 3, 4 ] ) };
		expect( Array.from( unpremultipliedPixels( source ) ) ).toEqual( [ 255, 0, 0, 0, 1, 2, 3, 4 ] );
		expect( gl.store ).toEqual( { 10: false, 11: false, 12: 0x9244 } );
		expect( gl.deleted ).toBe( 2 );

	} );

	it( 'is not failed by an error an earlier call left behind', () => {

		const gl = new FakeGL();
		gl.pending = [ 0x501 ];
		stubWebGL( gl );
		expect( Array.from( unpremultipliedPixels( { width: 1, height: 1, straight: rgba( [ 1, 2, 3, 4 ] ) } ) ) ).toEqual( [ 1, 2, 3, 4 ] );

	} );

	it( 'gives null past the texture limit, without a framebuffer, or with no WebGL2', () => {

		stubWebGL( new FakeGL( { maxSize: 1 } ) );
		expect( unpremultipliedPixels( { width: 2, height: 1, straight: rgba( [ 0, 0, 0, 0 ], [ 0, 0, 0, 0 ] ) } ) ).toBe( null );
		made.at( - 1 ).lost = true;
		stubWebGL( new FakeGL( { complete: false } ) );
		expect( unpremultipliedPixels( { width: 1, height: 1, straight: rgba( [ 0, 0, 0, 0 ] ) } ) ).toBe( null );
		made.at( - 1 ).lost = true;
		vi.unstubAllGlobals();
		expect( unpremultipliedPixels( { width: 1, height: 1 } ) ).toBe( null );

	} );

} );

describe( 'readsStraight', () => {

	it( 'trusts any drawable but a bitmap not marked straight', () => {

		class ImageBitmap {}
		vi.stubGlobal( 'ImageBitmap', ImageBitmap );
		const marked = straightBitmap( new ImageBitmap() );
		expect( readsStraight( marked ) ).toBe( true );
		expect( readsStraight( new ImageBitmap() ) ).toBe( false );
		expect( readsStraight( { width: 1, height: 1 } ) ).toBe( true );
		expect( straightBitmap( null ) ).toBe( null );

	} );

} );

describe( 'drawablePixels', () => {

	// A canvas that stores premultiplied, beside a WebGL2 context that reads the image as stored.
	function stubBoth( gl ) {

		vi.stubGlobal( 'OffscreenCanvas', class {

			getContext( kind ) {

				if ( kind === 'webgl2' ) return gl;
				return {
					drawImage( image ) {

						this.image = image;

					},
					getImageData() {

						const data = new Uint8ClampedArray( this.image.straight.length );
						for ( let i = 0; i < data.length; i += 4 ) data.set( throughCanvas( Array.from( this.image.straight.subarray( i, i + 4 ) ) ), i );
						return { data };

					},
				};

			}

		} );

	}

	it( 'keeps the canvas read of an opaque image and never touches WebGL', () => {

		const gl = new FakeGL();
		gl.texImage2D = vi.fn();
		stubBoth( gl );
		const image = { width: 2, height: 1, straight: rgba( [ 1, 2, 3, 255 ], [ 4, 5, 6, 255 ] ) };
		expect( Array.from( drawablePixels( image ) ) ).toEqual( [ 1, 2, 3, 255, 4, 5, 6, 255 ] );
		expect( gl.texImage2D ).not.toHaveBeenCalled();

	} );

	it( 'reads a translucent image again as stored, unless it is a bitmap not marked straight', () => {

		stubBoth( new FakeGL() );
		const straight = rgba( [ 40, 160, 30, 0 ], [ 40, 160, 30, 3 ] );
		expect( Array.from( drawablePixels( { width: 2, height: 1, straight } ) ) ).toEqual( Array.from( straight ) );

		class ImageBitmap {

			constructor() {

				Object.assign( this, { width: 2, height: 1, straight } );

			}

		}

		vi.stubGlobal( 'ImageBitmap', ImageBitmap );
		expect( Array.from( drawablePixels( new ImageBitmap() ) ) ).toEqual( [ ...throughCanvas( [ 40, 160, 30, 0 ] ), ...throughCanvas( [ 40, 160, 30, 3 ] ) ] );
		expect( Array.from( drawablePixels( straightBitmap( new ImageBitmap() ) ) ) ).toEqual( Array.from( straight ) );

	} );

	it( 'falls back to WebGL2 where no 2D canvas reads', () => {

		const gl = new FakeGL();
		vi.stubGlobal( 'OffscreenCanvas', class {

			getContext( kind ) {

				return kind === 'webgl2' ? gl : null;

			}

		} );
		expect( Array.from( drawablePixels( { width: 1, height: 1, straight: rgba( [ 7, 8, 9, 255 ] ) } ) ) ).toEqual( [ 7, 8, 9, 255 ] );

	} );

} );

describe( 'TextureCreator — a canvas pack keeps colour under alpha', () => {

	// A bitmap holds its source's straight texels; a canvas stores them premultiplied.
	class FakeBitmap {

		constructor( source ) {

			Object.assign( this, { width: source.width, height: source.height, straight: source.straight } );

		}

		close() {}

	}

	class FakeCanvas {

		constructor( width = 1, height = 1 ) {

			Object.assign( this, { width, height } );

		}

		getContext( kind ) {

			if ( kind === 'webgl2' ) return FakeCanvas.gl;
			const canvas = this;
			return ( this.context ??= {
				clearRect() {

					this.pixels = new Uint8ClampedArray( canvas.width * canvas.height * 4 );

				},
				drawImage( bitmap ) {

					for ( let i = 0; i < bitmap.straight.length; i += 4 ) this.pixels.set( throughCanvas( Array.from( bitmap.straight.subarray( i, i + 4 ) ) ), i );

				},
				getImageData() {

					return { data: this.pixels.slice() };

				},
			} );

		}

	}

	for ( const [ name, pack ] of [
		[ 'sync', ( creator, list ) => creator.processOnMainThreadSync( list ) ],
		[ 'batch', ( creator, list ) => creator.processOnMainThreadBatch( list, 2 ) ],
		[ 'streaming', ( creator, list ) => creator.processOnMainThreadStreaming( list ) ],
	] ) it( `${name}: packs a translucent layer's colour as stored and an opaque layer as the canvas did`, async () => {

		FakeCanvas.gl = new FakeGL();
		vi.stubGlobal( 'OffscreenCanvas', FakeCanvas );
		vi.stubGlobal( 'document', { createElement: () => new FakeCanvas() } );
		const make = vi.fn( async ( source ) => new FakeBitmap( source ) );
		vi.stubGlobal( 'createImageBitmap', make );

		// 64 wide: a bucket's width is aligned, and these fakes do not resize.
		const row = ( ...texels ) => rgba( ...Array.from( { length: 64 }, ( _, i ) => texels[ i % texels.length ] ) );
		const leaf = { image: { width: 64, height: 1, straight: row( [ 40, 160, 30, 0 ], [ 40, 160, 30, 200 ], [ 40, 160, 30, 3 ] ) }, flipY: false };
		const wall = { image: { width: 64, height: 1, straight: row( [ 90, 80, 70, 255 ], [ 10, 20, 30, 255 ] ) }, flipY: false };
		const packed = await pack( new TextureCreator(), [ leaf, wall ] );
		const layers = packed.image.data;

		expect( Array.from( layers.subarray( 0, 256 ) ) ).toEqual( Array.from( leaf.image.straight ) );
		expect( Array.from( layers.subarray( 256 ) ) ).toEqual( Array.from( wall.image.straight ) );
		expect( make.mock.calls.every( ( [ , options ] ) => options?.premultiplyAlpha === 'none' ) ).toBe( true );

		// What main packed: the leaf's colour gone under alpha 0 and rounded under 3.
		expect( throughCanvas( [ 40, 160, 30, 0 ] ) ).toEqual( [ 0, 0, 0, 0 ] );
		expect( throughCanvas( [ 40, 160, 30, 3 ] ) ).not.toEqual( [ 40, 160, 30, 3 ] );

	} );

} );

describe( 'exactPixels — WebGPU where its check passes', () => {

	// A WebGPU device copying a source's straight pixels (or premultiplied, as Firefox's does), rows padded to 256 bytes.
	function fakeGPU( { premultiplies = false, adapterDelay = 0, limits } = {} ) {

		const log = { copies: 0, destroyed: 0, buffers: [] };
		let lose;
		const device = {
			lost: new Promise( ( resolve ) => lose = resolve ),
			// WebGPU's defaults, which requestDevice() with no limits asked for gives.
			limits: { maxTextureDimension2D: 8192, maxBufferSize: 268435456, ...limits },
			createTexture: ( { size } ) => ( { size, destroy: () => log.destroyed ++ } ),
			createBuffer: ( { size } ) => {

				const buffer = { data: new Uint8Array( size ), destroy: () => log.destroyed ++, mapAsync: async () => {}, getMappedRange: () => buffer.data.buffer, unmap() {} };
				log.buffers.push( buffer );
				return buffer;

			},
			queue: {
				copyExternalImageToTexture: ( { source }, { texture, premultipliedAlpha } ) => {

					log.copies ++;
					expect( premultipliedAlpha ).toBe( false );
					texture.pixels = Uint8Array.from( source.pixels, ( v, i ) => ( premultiplies && i % 4 !== 3 ? Math.round( v * source.pixels[ i - i % 4 + 3 ] / 255 ) : v ) );

				},
				submit() {},
			},
			createCommandEncoder: () => ( {
				copyTextureToBuffer: ( { texture }, { buffer, bytesPerRow } ) => {

					const [ width, height ] = texture.size;
					expect( bytesPerRow % 256 ).toBe( 0 );
					for ( let y = 0; y < height; y ++ ) buffer.data.set( texture.pixels.subarray( y * width * 4, ( y + 1 ) * width * 4 ), y * bytesPerRow );

				},
				finish: () => ( {} ),
			} ),
			destroy: () => log.deviceDestroyed = true,
		};
		vi.stubGlobal( 'navigator', { gpu: { requestAdapter: async () => {

			if ( adapterDelay ) await new Promise( ( resolve ) => setTimeout( resolve, adapterDelay ) );
			return { requestDevice: async () => device };

		} } } );
		vi.stubGlobal( 'GPUTextureUsage', { COPY_DST: 1, COPY_SRC: 2, RENDER_ATTACHMENT: 4 } );
		vi.stubGlobal( 'GPUBufferUsage', { COPY_DST: 1, MAP_READ: 2 } );
		vi.stubGlobal( 'GPUMapMode', { READ: 1 } );
		// The check's PNG decodes to what it holds: (255, 128, 64) at alpha 0.
		vi.stubGlobal( 'createImageBitmap', async ( blob, options ) => {

			expect( blob.type ).toBe( 'image/png' );
			expect( options.premultiplyAlpha ).toBe( 'none' );
			return { width: 1, height: 1, pixels: rgba( [ 255, 128, 64, 0 ] ), straight: rgba( [ 255, 128, 64, 0 ] ), close() {} };

		} );
		return { log, lose: () => lose() };

	}

	async function fresh() {

		vi.resetModules();
		return import( '@/core/materials/UnpremultipliedPixels.js' );

	}

	// Three texels a row: 12 bytes, padded to 256 in the copy.
	const source = { width: 3, height: 2, pixels: rgba( [ 255, 0, 0, 0 ], [ 0, 255, 0, 10 ], [ 1, 2, 3, 255 ], [ 9, 8, 7, 0 ], [ 6, 5, 4, 1 ], [ 3, 2, 1, 2 ] ) };

	it( 'reads through WebGPU where the check comes back exact, rows unpadded, and frees its texture and buffer', async () => {

		const { log } = fakeGPU();
		const gl = new FakeGL();
		stubWebGL( gl );
		const { exactPixels } = await fresh();
		expect( Array.from( await exactPixels( source ) ) ).toEqual( Array.from( source.pixels ) );
		expect( log.copies ).toBe( 2 );
		expect( log.destroyed ).toBe( 4 );
		expect( gl.source ).toBeUndefined();

	} );

	it( 'leaves a bitmap past the device\'s limits to WebGL2: the copy fails there and reads back zeros', async () => {

		for ( const limits of [ { maxTextureDimension2D: 2 }, { maxBufferSize: 256 } ] ) {

			const { log } = fakeGPU( { limits } );
			const gl = new FakeGL();
			stubWebGL( gl );
			const { exactPixels } = await fresh();
			const read = { ...source, straight: source.pixels };
			expect( Array.from( await exactPixels( read ) ) ).toEqual( Array.from( source.pixels ) );
			expect( gl.source ).toBe( read );
			// The probe alone: 3 texels wide is past the first, two rows of 256 bytes past the second.
			expect( log.copies ).toBe( 1 );
			expect( log.buffers ).toHaveLength( 1 );

		}

	} );

	it( 'keeps WebGL where the check comes back premultiplied, and lets the device go', async () => {

		const { log } = fakeGPU( { premultiplies: true } );
		const gl = new FakeGL();
		stubWebGL( gl );
		const { exactPixels } = await fresh();
		const read = { ...source, straight: source.pixels };
		expect( Array.from( await exactPixels( read ) ) ).toEqual( Array.from( source.pixels ) );
		expect( gl.source ).toBe( read );
		expect( log.copies ).toBe( 1 );
		expect( log.deviceDestroyed ).toBe( true );

	} );

	it( 'reads through WebGL while the check is slow, and through WebGPU once it has passed', async () => {

		const { log } = fakeGPU( { adapterDelay: 80 } );
		const gl = new FakeGL();
		stubWebGL( gl );
		const { exactPixels } = await fresh();
		const read = { ...source, straight: source.pixels };
		const started = performance.now();
		await exactPixels( read );
		expect( performance.now() - started ).toBeLessThan( 70 );
		expect( gl.source ).toBe( read );
		// Only a thread's first read waits.
		gl.source = undefined;
		const again = performance.now();
		await exactPixels( read );
		expect( performance.now() - again ).toBeLessThan( 5 );
		expect( gl.source ).toBe( read );
		expect( log.copies ).toBe( 0 );
		await new Promise( ( resolve ) => setTimeout( resolve, 100 ) );
		gl.source = undefined;
		await exactPixels( read );
		expect( log.copies ).toBe( 2 );
		expect( gl.source ).toBeUndefined();

	} );

	it( 'checks again after the device is lost', async () => {

		const gpu = fakeGPU();
		stubWebGL( new FakeGL() );
		const { exactPixels } = await fresh();
		await exactPixels( source );
		expect( gpu.log.copies ).toBe( 2 );
		gpu.lose();
		await new Promise( ( resolve ) => setTimeout( resolve ) );
		await exactPixels( source );
		expect( gpu.log.copies ).toBe( 4 );

	} );

	it( 'reads nothing again where the probe comes back premultiplied (Safari): the canvas\'s colour stays', async () => {

		const gl = new FakeGL();
		stubWebGL( gl );
		vi.stubGlobal( 'createImageBitmap', async () => probeBitmap( rgba( [ 0, 0, 0, 0 ] ) ) );
		const { exactPixels, exactReadsReady: ready, drawablePixels: draw, restoreUnderAlpha: restore, straightBitmap: straight } = await fresh();
		expect( await ready() ).toBe( false );
		const read = { width: 1, height: 1, straight: rgba( [ 9, 8, 7, 0 ] ) };
		expect( await exactPixels( read ) ).toBeNull();
		const out = rgba( [ 0, 0, 0, 0 ] );
		expect( await restore( out, 0, 1, 1, read ) ).toBe( false );
		// A translucent drawable keeps what the canvas read.
		vi.stubGlobal( 'OffscreenCanvas', class {

			getContext( kind ) {

				return kind === 'webgl2' ? gl : { drawImage() {}, getImageData: () => ( { data: rgba( [ 0, 0, 0, 0 ] ) } ) };

			}

		} );
		vi.stubGlobal( 'ImageBitmap', class {} );
		expect( Array.from( draw( straight( read ), 1, 1 ) ) ).toEqual( [ 0, 0, 0, 0 ] );

	} );

	it( 'says what its checks found: nothing until they settle, then true once one passes', async () => {

		fakeGPU();
		stubWebGL( new FakeGL() );
		const { exactReadsKnown, readsExactly } = await fresh();
		expect( exactReadsKnown() ).toBeUndefined();
		expect( await readsExactly() ).toBe( true );
		expect( exactReadsKnown() ).toBe( true );

	} );

	it( 'resizes nothing where neither check passes (Safari), and says so', async () => {

		fakeGPU();
		stubWebGL( new FakeGL() );
		// Safari decodes the probe premultiplied: black under alpha 0, through WebGL2 and WebGPU alike.
		const resized = [];
		vi.stubGlobal( 'createImageBitmap', async ( source, options ) => {

			if ( options?.resizeWidth ) resized.push( options.resizeWidth );
			return { width: 1, height: 1, pixels: rgba( [ 0, 0, 0, 0 ] ), straight: rgba( [ 0, 0, 0, 0 ] ), close() {} };

		} );
		const { exactReadsKnown, restoreUnderAlpha: restore } = await fresh();
		expect( await restore( rgba( [ 0, 0, 0, 0 ] ), 0, 1, 1, { width: 2, height: 2 } ) ).toBe( false );
		expect( resized ).toEqual( [] );
		expect( exactReadsKnown() ).toBe( false );

	} );

	it( 'runs no check in a thread the page has told neither can pass, then or at a later message', async () => {

		const adapters = vi.fn();
		const contexts = vi.fn();
		const bitmaps = vi.fn();
		vi.stubGlobal( 'navigator', { gpu: { requestAdapter: adapters } } );
		vi.stubGlobal( 'OffscreenCanvas', class {

			getContext( kind ) {

				contexts( kind );
				return null;

			}

		} );
		vi.stubGlobal( 'createImageBitmap', bitmaps );
		const { prepareExactReads, exactReadsKnown, exactPixels, restoreUnderAlpha: restore } = await fresh();
		prepareExactReads( false );
		prepareExactReads();
		expect( exactReadsKnown() ).toBe( false );
		expect( await exactPixels( { width: 1, height: 1 } ) ).toBeNull();
		expect( await restore( rgba( [ 0, 0, 0, 0 ] ), 0, 1, 1, { width: 2, height: 2 } ) ).toBe( false );
		expect( adapters ).not.toHaveBeenCalled();
		expect( contexts ).not.toHaveBeenCalled();
		expect( bitmaps ).not.toHaveBeenCalled();

	} );

	it( 'is what restoreUnderAlpha reads with unless it is handed a reader', async () => {

		fakeGPU();
		stubWebGL( new FakeGL() );
		const { restoreUnderAlpha: restore } = await fresh();
		const out = rgba( ...[[ 255, 0, 0, 0 ], [ 0, 255, 0, 10 ], [ 1, 2, 3, 255 ], [ 9, 8, 7, 0 ], [ 6, 5, 4, 1 ], [ 3, 2, 1, 2 ]].map( throughCanvas ) );
		expect( await restore( out, 0, 3, 2, source ) ).toBe( true );
		expect( Array.from( out ) ).toEqual( Array.from( source.pixels ) );

	} );

} );
