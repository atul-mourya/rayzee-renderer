import { describe, it, expect, vi, afterEach } from 'vitest';

// A browser whose medium / high resize of a straight bitmap does (Firefox) or does not raise alpha to the brightest
// colour channel. Bitmaps carry their pixels; drawing one on a 2D canvas hands them back.
function fakeBrowser( { raisesAlpha } ) {

	const calls = [];
	vi.stubGlobal( 'ImageData', class {

		constructor( data, width, height ) {

			Object.assign( this, { data, width, height } );

		}

	} );
	vi.stubGlobal( 'createImageBitmap', vi.fn( async ( source, options = {} ) => {

		calls.push( { source, options } );
		let data = source.data;
		const width = options.resizeWidth ?? source.width, height = options.resizeHeight ?? source.height;
		if ( data && options.resizeWidth ) {

			// Scaled from texel 0 (the check's source is one colour); Firefox's straight resize raises alpha.
			const [ r, g, b, a ] = data;
			const broken = raisesAlpha && options.premultiplyAlpha !== 'premultiply' && [ 'medium', 'high' ].includes( options.resizeQuality );
			data = new Uint8ClampedArray( width * height * 4 ).map( ( _, i ) => [ r, g, b, broken ? Math.max( a, r, g, b ) : a ][ i % 4 ] );

		}

		return { width, height, data, close() {} };

	} ) );
	vi.stubGlobal( 'OffscreenCanvas', class {

		constructor( width, height ) {

			Object.assign( this, { width, height } );

		}

		getContext() {

			let drawn;
			return { drawImage: ( bitmap ) => drawn = bitmap, getImageData: () => ( { data: drawn.data } ) };

		}

	} );
	return calls;

}

async function fresh() {

	vi.resetModules();
	return import( '@/core/materials/ResampleRGBA8.js' );

}

afterEach( () => vi.unstubAllGlobals() );

describe( 'resizedBitmap', () => {

	const map = { width: 256, height: 256 };

	it( 'asks for no resize at the source\'s own size, keeping the other options', async () => {

		const calls = fakeBrowser( { raisesAlpha: true } );
		const { resizedBitmap } = await fresh();
		await resizedBitmap( map, 256, 256, { resizeQuality: 'high', imageOrientation: 'flipY', premultiplyAlpha: 'none' } );
		expect( calls ).toEqual( [ { source: map, options: { imageOrientation: 'flipY', premultiplyAlpha: 'none' } } ] );

	} );

	it( 'resizes a source whose stated size is not its pixels\' (an <img> with a width attribute)', async () => {

		const calls = fakeBrowser( { raisesAlpha: false } );
		const { resizedBitmap } = await fresh();
		const img = { width: 256, height: 256, pixels: 1024 };
		const realCreate = globalThis.createImageBitmap;
		vi.stubGlobal( 'createImageBitmap', vi.fn( async ( source, options = {} ) => {

			const bitmap = await realCreate( source, options );
			return source === img && ! options.resizeWidth ? { ...bitmap, width: 1024, height: 1024 } : bitmap;

		} ) );
		const bitmap = await resizedBitmap( img, 256, 256, { premultiplyAlpha: 'none' } );
		expect( [ bitmap.width, bitmap.height ] ).toEqual( [ 256, 256 ] );
		expect( calls.filter( ( c ) => c.source === img ).map( ( c ) => c.options.resizeWidth ) ).toEqual( [ undefined, 256 ] );

	} );

	it( 'shares one check between callers that start together', async () => {

		const calls = fakeBrowser( { raisesAlpha: true } );
		const { resizedBitmap } = await fresh();
		await Promise.all( [ 1, 2, 3 ].map( () => resizedBitmap( map, 128, 128, { premultiplyAlpha: 'none' } ) ) );
		expect( calls.filter( ( c ) => c.source !== map ).length ).toBe( 2 );

	} );

	it( 'resizes straight where the browser keeps alpha, checking it once', async () => {

		const calls = fakeBrowser( { raisesAlpha: false } );
		const { resizedBitmap } = await fresh();
		await resizedBitmap( map, 128, 128, { imageOrientation: 'flipY' } );
		await resizedBitmap( map, 64, 64, { resizeQuality: 'medium', premultiplyAlpha: 'none' } );
		const own = calls.filter( ( c ) => c.source === map ).map( ( c ) => c.options );
		expect( own ).toEqual( [
			{ imageOrientation: 'flipY', resizeWidth: 128, resizeHeight: 128, resizeQuality: 'high' },
			{ premultiplyAlpha: 'none', resizeWidth: 64, resizeHeight: 64, resizeQuality: 'medium' },
		] );
		expect( calls.length - own.length ).toBe( 2 );

	} );

	it( 'resizes premultiplied where a straight medium or high resize raises alpha (Firefox)', async () => {

		const calls = fakeBrowser( { raisesAlpha: true } );
		const { resizedBitmap } = await fresh();
		await resizedBitmap( map, 128, 128, { premultiplyAlpha: 'none', imageOrientation: 'flipY' } );
		await resizedBitmap( map, 128, 128, { resizeQuality: 'medium' } );
		const own = calls.filter( ( c ) => c.source === map ).map( ( c ) => c.options.premultiplyAlpha );
		expect( own ).toEqual( [ 'premultiply', 'premultiply' ] );

	} );

	it( 'keeps a low or pixelated resize straight even there: those keep alpha', async () => {

		const calls = fakeBrowser( { raisesAlpha: true } );
		const { resizedBitmap } = await fresh();
		await resizedBitmap( map, 128, 128, { resizeQuality: 'pixelated', premultiplyAlpha: 'none' } );
		await resizedBitmap( map, 128, 128, { resizeQuality: 'low' } );
		expect( calls.filter( ( c ) => c.source === map ).map( ( c ) => c.options.premultiplyAlpha ) ).toEqual( [ 'none', undefined ] );

	} );

	it( 'marks a resize made premultiplied though asked straight, and the colour restore leaves its layer as drawn', async () => {

		fakeBrowser( { raisesAlpha: true } );
		vi.resetModules();
		const { resizedBitmap, resizedPremultiplied } = await import( '@/core/materials/ResampleRGBA8.js' );
		const { restoreUnderAlpha } = await import( '@/core/materials/UnpremultipliedPixels.js' );
		const premultiplied = await resizedBitmap( map, 128, 128, { premultiplyAlpha: 'none' } );
		const straight = await resizedBitmap( map, 128, 128, { premultiplyAlpha: 'none', resizeQuality: 'low' } );
		const asked = await resizedBitmap( map, 128, 128, {} );
		expect( [ premultiplied, straight, asked ].map( resizedPremultiplied ) ).toEqual( [ true, false, false ] );
		const read = vi.fn( () => new Uint8Array( 4 ) );
		expect( await restoreUnderAlpha( new Uint8Array( [ 9, 9, 9, 10 ] ), 0, 1, 1, premultiplied, read ) ).toBe( false );
		expect( read ).not.toHaveBeenCalled();

	} );

	it( 'resizes straight when the check itself cannot run', async () => {

		const calls = fakeBrowser( { raisesAlpha: true } );
		vi.stubGlobal( 'OffscreenCanvas', undefined );
		const { resizedBitmap } = await fresh();
		await resizedBitmap( map, 128, 128, { premultiplyAlpha: 'none' } );
		expect( calls.filter( ( c ) => c.source === map )[ 0 ].options.premultiplyAlpha ).toBe( 'none' );

	} );

} );

describe( 'TexturesWorker — the thumbnails it makes', () => {

	it( 'says which it resized premultiplied (Firefox), so the page marks only the straight ones', async () => {

		for ( const raisesAlpha of [ true, false ] ) {

			fakeBrowser( { raisesAlpha } );
			vi.resetModules();
			const posted = [];
			vi.stubGlobal( 'self', { postMessage: ( data ) => posted.push( data ) } );
			await import( '@/core/materials/TexturesWorker.js' );
			const bitmap = { width: 512, height: 256, data: new Uint8ClampedArray( 512 * 256 * 4 ), close() {} };
			const texture = { isDirect: true, copy: true, bitmap, width: 512, height: 256, thumbnail: { id: 3, width: 128, height: 64 } };
			await self.onmessage( { data: { textures: [ texture ], maxTextureSize: 512, method: 'direct-transfer' } } );

			expect( posted[ 0 ].thumbnails ).toEqual( [ { id: 3, bitmap: expect.objectContaining( { width: 128, height: 64 } ), premultiplied: raisesAlpha } ] );

		}

	} );

} );
