/**
 * A 2D canvas keeps its pixels premultiplied, so a map read through one loses its colour where alpha is low (rounded),
 * and all of it where alpha is 0: dark rims round cut-out leaves, black under an opaque material's clear texels, a packed
 * mask's channels gone. three.js uploads maps unpremultiplied. Here a drawable is read through WebGL2 instead, which
 * hands back a bitmap's pixels as stored when it was made with `premultiplyAlpha: 'none'`.
 */

import { resizedPremultiplied } from './ResampleRGBA8.js';

let gl = null;
// The OffscreenCanvas that gave no WebGL2: not asked again.
let refusedBy = null;

// Bitmaps made with premultiplyAlpha 'none'. Read through WebGL as stored, a premultiplied bitmap's colour comes back
// multiplied by its alpha.
const straight = new WeakSet();

/** Marks `bitmap` as made with `premultiplyAlpha: 'none'`; returns it. */
export function straightBitmap( bitmap ) {

	if ( bitmap && typeof bitmap === 'object' ) straight.add( bitmap );
	return bitmap;

}

/** Whether {@link unpremultipliedPixels} reads `image` unpremultiplied: any drawable but a bitmap not marked straight. */
export function readsStraight( image ) {

	return typeof ImageBitmap === 'undefined' || ! ( image instanceof ImageBitmap ) || straight.has( image );

}

function context() {

	if ( gl && ! gl.isContextLost() ) return gl;
	gl = null;
	if ( typeof OffscreenCanvas === 'undefined' || refusedBy === OffscreenCanvas ) return null;
	try {

		const made = new OffscreenCanvas( 1, 1 ).getContext( 'webgl2', { antialias: false, depth: false, stencil: false, premultipliedAlpha: false } );
		gl = typeof made?.readPixels === 'function' && typeof made.isContextLost === 'function' ? made : null;

	} catch {

		gl = null;

	}

	refusedBy = gl ? null : OffscreenCanvas;
	return gl;

}

/** Whether any texel of the RGBA8 bytes `data[ offset, offset + length )` has alpha below 255. */
export function translucent( data, offset = 0, length = data.length - offset ) {

	const start = data.byteOffset + offset;
	if ( start % 4 === 0 && length % 4 === 0 ) {

		// Alpha is a word's top byte on every little-endian host.
		const words = new Uint32Array( data.buffer, start, length / 4 );
		for ( let i = 0; i < words.length; i ++ ) if ( words[ i ] < 0xff000000 ) return true;
		return false;

	}

	for ( let i = offset + 3; i < offset + length; i += 4 ) if ( data[ i ] < 255 ) return true;
	return false;

}

/**
 * A drawable's RGBA8 pixels as stored, top row first, or null where WebGL2 cannot read it. Only a bitmap made with
 * `premultiplyAlpha: 'none'` comes back unpremultiplied (see {@link readsStraight}).
 */
export function unpremultipliedPixels( image, width = image.width, height = image.height ) {

	const gl = context();
	if ( ! gl || ! ( width > 0 && height > 0 ) || Math.max( width, height ) > gl.getParameter( gl.MAX_TEXTURE_SIZE ) ) return null;

	const texture = gl.createTexture();
	const framebuffer = gl.createFramebuffer();
	try {

		// An error left by an earlier read would fail this one.
		for ( let i = 0; i < 8 && gl.getError() !== gl.NO_ERROR; i ++ );
		gl.bindTexture( gl.TEXTURE_2D, texture );
		gl.pixelStorei( gl.UNPACK_FLIP_Y_WEBGL, false );
		gl.pixelStorei( gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false );
		// An <img> converted as the 2D canvas converts it (a bitmap ignores this).
		gl.pixelStorei( gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL );
		gl.texImage2D( gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, image );
		gl.bindFramebuffer( gl.FRAMEBUFFER, framebuffer );
		gl.framebufferTexture2D( gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0 );
		if ( gl.checkFramebufferStatus( gl.FRAMEBUFFER ) !== gl.FRAMEBUFFER_COMPLETE ) return null;
		const pixels = new Uint8Array( width * height * 4 );
		gl.readPixels( 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels );
		return gl.getError() === gl.NO_ERROR ? pixels : null;

	} catch {

		return null;

	} finally {

		gl.bindFramebuffer( gl.FRAMEBUFFER, null );
		gl.deleteFramebuffer( framebuffer );
		gl.deleteTexture( texture );

	}

}

/**
 * A drawable's RGBA8 pixels, top row first: through a 2D canvas, and again through WebGL2 only where the canvas lost
 * colour (some alpha below 255) and the image reads straight: a GPU round trip for every map slows a build. Null where
 * neither can read it.
 */
export function drawablePixels( image, width = image.width, height = image.height ) {

	const data = canvasPixels( image, width, height );
	if ( data && ! translucent( data ) ) return data;
	return ( glExact && readsStraight( image ) && unpremultipliedPixels( image, width, height ) ) || data;

}

/** {@link drawablePixels}, a translucent image read again through {@link exactPixels}. */
export async function drawablePixelsExact( image, width = image.width, height = image.height ) {

	const data = canvasPixels( image, width, height );
	if ( data && ! translucent( data ) ) return data;
	return ( readsStraight( image ) && await exactPixels( image, width, height ) ) || data;

}

function canvasPixels( image, width, height ) {

	let data = null;
	try {

		const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas( width, height ) : globalThis.document?.createElement( 'canvas' );
		const context = canvas && Object.assign( canvas, { width, height } ).getContext( '2d', { willReadFrequently: true } );
		if ( context ) {

			context.drawImage( image, 0, 0 );
			data = context.getImageData( 0, 0, width, height ).data;

		}

	} catch {

		data = null;

	}

	return data;

}

// A 1×1 PNG, (255, 128, 64) at alpha 0: a reader that premultiplies hands back black.
const PROBE_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP43+DAAAAGAQHAI93gwgAAAABJRU5ErkJggg==';
const probeBitmap = () => createImageBitmap( new Blob( [ Uint8Array.from( atob( PROBE_PNG ), ( c ) => c.charCodeAt( 0 ) ) ], { type: 'image/png' } ), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' } );
const isProbe = ( [ r, g, b, a ] ) => r === 255 && g === 128 && b === 64 && a === 0;

// Safari decodes every image premultiplied whatever premultiplyAlpha says (the probe comes back black), so no read gets
// its colour back and one would hand back darker colour than the canvas kept: a thread reads through WebGL2 only once
// the probe, decoded straight, reads back exact there.
let glCheck;
let glExact; // undefined until the check settles
function checkGL() {

	if ( glCheck ) return glCheck;
	// Not settled where there is nothing to decode or read with (Node, a thread with no WebGL2): it may yet come.
	if ( typeof createImageBitmap !== 'function' || ! context() ) return Promise.resolve( false );
	glCheck = ( async () => {

		const probe = await probeBitmap();
		try {

			const pixels = unpremultipliedPixels( probe, 1, 1 );
			return !! pixels && isProbe( pixels );

		} finally {

			probe.close();

		}

	} )().catch( () => false ).then( ( exact ) => glExact = exact );
	return glCheck;

}

// How long a thread's first read waits for the WebGPU check (started with the pack: prepareExactReads) before taking
// WebGL; later reads wait for nothing. Chrome passes it in 3–12 ms, Firefox fails it in 200.
const GPU_WAIT_MS = 10;
let gpuCheck;
let gpuDevice; // undefined until the check settles, then a device or null
let gpuWaited = false;

// A bitmap's pixels through WebGPU's copyExternalImageToTexture (premultipliedAlpha false): Chrome's WebGL takes
// ~23 ms a megapixel to read a decoded bitmap, this 2–3 ms.
async function gpuPixels( device, image, width, height ) {

	const row = Math.ceil( width * 4 / 256 ) * 256;
	// Past the device's limits the copy fails and the buffer reads back zeros: left to WebGL2.
	const { maxTextureDimension2D: side, maxBufferSize } = device.limits;
	if ( width > side || height > side || row * height > maxBufferSize ) return null;
	const texture = device.createTexture( { size: [ width, height ], format: 'rgba8unorm', usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT } );
	const buffer = device.createBuffer( { size: row * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ } );
	try {

		device.queue.copyExternalImageToTexture( { source: image }, { texture, premultipliedAlpha: false }, [ width, height ] );
		const encoder = device.createCommandEncoder();
		encoder.copyTextureToBuffer( { texture }, { buffer, bytesPerRow: row }, [ width, height ] );
		device.queue.submit( [ encoder.finish() ] );
		await buffer.mapAsync( GPUMapMode.READ );
		const mapped = new Uint8Array( buffer.getMappedRange() );
		const pixels = new Uint8Array( width * height * 4 );
		if ( row === width * 4 ) pixels.set( mapped.subarray( 0, pixels.length ) );
		else for ( let y = 0; y < height; y ++ ) pixels.set( mapped.subarray( y * row, y * row + width * 4 ), y * width * 4 );
		return pixels;

	} finally {

		buffer.destroy();
		texture.destroy();

	}

}

// This thread's WebGPU device where it reads the probe exactly, else null (no WebGPU; Firefox premultiplies it).
function checkGPU() {

	gpuCheck ??= ( async () => {

		const gpu = globalThis.navigator?.gpu;
		if ( ! gpu || typeof createImageBitmap !== 'function' ) return null;
		const device = await ( await gpu.requestAdapter() )?.requestDevice();
		if ( ! device ) return null;
		const probe = await probeBitmap();
		if ( isProbe( await gpuPixels( device, probe, 1, 1 ).finally( () => probe.close() ) ) ) {

			// A lost device is checked again at the next read.
			device.lost.then( () => {

				if ( gpuDevice !== device ) return;
				gpuDevice = gpuCheck = undefined;
				gpuWaited = false;

			} );
			return device;

		}

		device.destroy();
		return null;

	} )().catch( () => null ).then( ( device ) => gpuDevice = device );
	return gpuCheck;

}

/**
 * Starts this thread's checks ahead of the first read, so that read need not wait for them.
 * @param {boolean} [known] - the page's {@link exactReadsKnown}: false settles both as failed, unrun (Safari is slow to
 * make each worker's WebGL2 context and WebGPU device)
 */
export function prepareExactReads( known ) {

	if ( known === false ) {

		glCheck ??= Promise.resolve( glExact = false );
		gpuCheck ??= Promise.resolve( gpuDevice = null );

	}

	checkGL();
	checkGPU();

}

/** True where this thread reads straight bitmaps exactly, false where neither check passed, undefined until known. */
export function exactReadsKnown() {

	if ( glExact || gpuDevice ) return true;
	return glExact === false && gpuDevice === null ? false : undefined;

}

/** Resolves true once either check passes, false once both have failed. */
export function readsExactly() {

	return new Promise( ( resolve ) => {

		let failed = 0;
		const fail = () => ++ failed === 2 && resolve( false );
		checkGL().then( ( exact ) => ( exact ? resolve( true ) : fail() ) );
		checkGPU().then( ( device ) => ( device ? resolve( true ) : fail() ) );

	} );

}

/** Resolves once this thread knows whether it reads straight bitmaps exactly: await it before {@link drawablePixels}. */
export const exactReadsReady = () => checkGL();

/**
 * A straight bitmap's RGBA8 pixels as {@link unpremultipliedPixels} reads them, through WebGPU where this thread's check
 * has passed, else WebGL2. Null where neither can read it.
 */
export async function exactPixels( image, width = image.width, height = image.height ) {

	if ( gpuDevice === undefined && ! gpuWaited ) {

		gpuWaited = true;
		await Promise.race( [ checkGPU(), new Promise( ( resolve ) => setTimeout( resolve, GPU_WAIT_MS ) ) ] );

	} else checkGPU();
	if ( gpuDevice ) {

		const pixels = await gpuPixels( gpuDevice, image, width, height ).catch( () => null );
		if ( pixels ) return pixels;

	}

	return await checkGL() ? unpremultipliedPixels( image, width, height ) : null;

}

// `source` read at `width` × `height`, resized by createImageBitmap at `quality`.
async function readAtSize( source, width, height, read, quality ) {

	if ( source.width === width && source.height === height ) return await read( source, width, height );
	if ( typeof createImageBitmap !== 'function' ) return null;
	const bitmap = await createImageBitmap( source, { premultiplyAlpha: 'none', resizeWidth: width, resizeHeight: height, resizeQuality: quality } );
	try {

		return await read( bitmap, width, height );

	} finally {

		bitmap.close();

	}

}

/**
 * Puts back the colour a canvas pack lost: in the layer `out[ offset … ]` (`width` × `height` RGBA8), every texel whose
 * alpha is below 255 takes its RGB from `source` read unpremultiplied at the layer's size. Opaque texels are left as
 * they are, so an opaque layer stays byte for byte. `source` is drawn as the layer was (already turned over).
 * @param {Function} [read] - reads a drawable's pixels; {@link exactPixels} unless a test passes its own
 * @param {string} [quality] - createImageBitmap's resizeQuality for a source of another size ('pixelated' for a nearest map)
 * @returns {Promise<boolean>} whether anything was read
 */
export async function restoreUnderAlpha( out, offset, width, height, source, read = exactPixels, quality = 'high' ) {

	const bytes = width * height * 4;
	// A premultiplied source would hand back darker colour than the canvas kept.
	if ( ! source || resizedPremultiplied( source ) || ! translucent( out, offset, bytes ) ) return false;
	// Nothing resized for a read that cannot be exact (Safari's).
	if ( read === exactPixels && ! await readsExactly() ) return false;

	const pixels = await readAtSize( source, width, height, read, quality ).catch( () => null );
	if ( ! pixels || pixels.length < bytes ) return false;
	for ( let i = 0; i < bytes; i += 4 ) {

		const at = offset + i;
		if ( out[ at + 3 ] === 255 ) continue;
		out[ at ] = pixels[ i ];
		out[ at + 1 ] = pixels[ i + 1 ];
		out[ at + 2 ] = pixels[ i + 2 ];

	}

	return true;

}
