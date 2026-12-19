import { DataTexture, LinearFilter, LinearMipmapLinearFilter, LoaderUtils, RGBAFormat, Texture, UnsignedByteType } from 'three';
import { createWorker, getPlatform, hardwareThreads, hasWorkers } from '../Platform.js';
import { setImageReader } from '../materials/TextureCreator.js';
import { straightBitmap } from '../materials/UnpremultipliedPixels.js';
import ImageDecodeWorker from './ImageDecodeWorker.js?worker&inline';

// Enough of a file for the size of nearly any PNG or JPEG; JPEG metadata before the frame header can run long.
export const IMAGE_HEADER_BYTES = 256 * 1024;

const MIME_BY_EXTENSION = [[ /\.jpe?g(\?|#|$)/i, 'image/jpeg' ], [ /\.webp(\?|#|$)/i, 'image/webp' ], [ /\.avif(\?|#|$)/i, 'image/avif' ]];

function mimeTypeOf( def ) {

	if ( def.mimeType ) return def.mimeType;
	if ( def.uri?.startsWith( 'data:' ) ) return def.uri.slice( 5, def.uri.indexOf( ';' ) );
	return MIME_BY_EXTENSION.find( ( [ pattern ] ) => pattern.test( def.uri ?? '' ) )?.[ 1 ] ?? 'image/png';

}

// Firefox decodes createImageBitmap images one at a time, from the page or any number of workers; its ImageDecoder runs
// in parallel across workers.
const serialBitmapDecode = () => typeof navigator !== 'undefined' && /\bFirefox\//.test( navigator.userAgent ?? '' );
const DECODE_IDLE_MS = 5000;

const decodes = { workers: [], idle: [], queue: [], waiting: new Map(), next: 0, closer: null, broken: false };

/** Whether an image of `type` is decoded in workers here: a PNG or JPEG, where createImageBitmap decodes one at a time. */
export function decodesInWorkers( type ) {

	return ! decodes.broken && ( type === 'image/png' || type === 'image/jpeg' ) && typeof ImageDecoder !== 'undefined' && hasWorkers() && serialBitmapDecode();

}

// A worker that cannot start or fails takes the pool with it for the session: every image decodes on the page.
function breakPool() {

	decodes.broken = true;
	for ( const job of [ ...decodes.waiting.values(), ...decodes.queue ] ) job.resolve( null );
	decodes.waiting.clear();
	decodes.queue = [];
	for ( const w of decodes.workers ) w.terminate();
	decodes.workers = [];
	decodes.idle = [];

}

function runDecodes() {

	clearTimeout( decodes.closer );
	if ( decodes.broken ) return;
	while ( decodes.queue.length > 0 ) {

		let worker = decodes.idle.pop();
		if ( ! worker && decodes.workers.length < Math.max( 1, Math.min( 6, hardwareThreads() - 1 ) ) ) {

			try {

				worker = createWorker( ImageDecodeWorker );

			} catch {

				breakPool();
				return;

			}

			worker.onmessage = ( { data } ) => {

				const job = decodes.waiting.get( data.id );
				decodes.waiting.delete( data.id );
				job?.resolve( data.error || data.translucent ? null : data );
				decodes.idle.push( worker );
				runDecodes();

			};

			worker.onerror = ( event ) => {

				event?.preventDefault?.();
				breakPool();

			};

			decodes.workers.push( worker );

		}

		if ( ! worker ) return;
		const job = decodes.queue.shift();
		decodes.waiting.set( job.id, job );
		worker.postMessage( { id: job.id, bytes: job.bytes, type: job.type }, [ job.bytes ] );

	}

	if ( decodes.waiting.size === 0 ) decodes.closer = setTimeout( () => {

		for ( const w of decodes.workers ) w.terminate();
		decodes.workers = [];
		decodes.idle = [];

	}, DECODE_IDLE_MS );

}

/** `bytes` decoded opaque in a worker, `{ data, width, height }`; null where it has alpha or failed (decode it here). */
function decodeInWorker( bytes, type ) {

	if ( decodes.broken ) return Promise.resolve( null );
	return new Promise( ( resolve ) => {

		decodes.queue.push( { id: decodes.next ++, bytes, type, resolve } );
		runDecodes();

	} );

}

/**
 * `blob` as an ImageBitmap, as createImageBitmap( blob, options ) makes it (colorSpaceConversion 'none'), decoded in a
 * worker where the browser would decode it on its own one at a time. Only an `upright` image (storedUpright) goes there:
 * ImageDecoder applies no orientation.
 */
export async function decodeImageBitmap( blob, options = {}, upright = false ) {

	if ( upright && decodesInWorkers( blob.type ) ) {

		const image = await decodeInWorker( await blob.arrayBuffer(), blob.type );
		if ( image ) {

			try {

				const pixels = new ImageData( new Uint8ClampedArray( image.data.buffer, image.data.byteOffset, image.data.byteLength ), image.width, image.height );
				return await createImageBitmap( pixels, { premultiplyAlpha: 'none', ...( options.imageOrientation === 'flipY' && { imageOrientation: 'flipY' } ) } );

			} catch { /* decoded on the page below */ } finally {

				// Freed now: left to the collector, a model's pixels were collected during the shader compile.
				image.data.buffer.transfer?.( 0 );

			}

		}

	}

	return createImageBitmap( blob, { ...options, colorSpaceConversion: 'none' } );

}

// Browsers ignore bytes after IEND and exporters leave them there; strict decoders reject the file.
function trimPNG( bytes ) {

	for ( let i = 8; i + 12 <= bytes.length; ) {

		const length = ( ( bytes[ i ] << 24 ) | ( bytes[ i + 1 ] << 16 ) | ( bytes[ i + 2 ] << 8 ) | bytes[ i + 3 ] ) >>> 0;
		const end = i + 12 + length;
		if ( bytes[ i + 4 ] === 0x49 && bytes[ i + 5 ] === 0x45 && bytes[ i + 6 ] === 0x4E && bytes[ i + 7 ] === 0x44 ) return bytes.subarray( 0, end );
		i = end;

	}

	return bytes;

}

// The orientation (TIFF tag 0x0112) of the EXIF block in bytes [start, end): 1 when it names none, 0 when unreadable.
function exifOrientation( bytes, start, end ) {

	if ( end > bytes.length || end - start < 8 ) return 0;
	const le = bytes[ start ] === 0x49 && bytes[ start + 1 ] === 0x49;
	if ( ! le && ! ( bytes[ start ] === 0x4D && bytes[ start + 1 ] === 0x4D ) ) return 0;
	const u16 = ( i ) => ( le ? bytes[ i ] | ( bytes[ i + 1 ] << 8 ) : ( bytes[ i ] << 8 ) | bytes[ i + 1 ] );
	const u32 = ( i ) => ( le ? ( u16( i + 2 ) << 16 ) | u16( i ) : ( u16( i ) << 16 ) | u16( i + 2 ) ) >>> 0;
	const ifd = start + u32( start + 4 );
	if ( ifd + 2 > end || ifd + 2 + u16( ifd ) * 12 > end ) return 0;
	for ( let k = 0, e = ifd + 2; k < u16( ifd ); k ++, e += 12 ) if ( u16( e ) === 0x0112 ) return u16( e + 8 );
	return 1;

}

// Orientations 1–4 keep the stored width and height; 5–8 swap them, and anything else is left to the decoder.
const turns = ( orientation ) => ! ( orientation >= 1 && orientation <= 4 );

/**
 * A PNG's, JPEG's or WebP's size from its header, or null: other formats, a header past `bytes`, and an image whose
 * metadata turns it or cannot be read (a JPEG's Exif or a PNG's eXIf orientation, any WebP EXIF) are decoded to learn it.
 */
export function imageHeaderSize( bytes ) {

	const header = readHeader( bytes );
	return header && { width: header.width, height: header.height };

}

/** Whether an image is stored as shown: its header read and its orientation, if it names one, 1 (none of 2–8 applied). */
export const storedUpright = ( bytes ) => readHeader( bytes )?.orientation === 1;

// imageHeaderSize's reading, with the EXIF orientation (1 where none is named).
function readHeader( bytes ) {

	const u32 = ( i ) => ( ( bytes[ i ] << 24 ) | ( bytes[ i + 1 ] << 16 ) | ( bytes[ i + 2 ] << 8 ) | bytes[ i + 3 ] ) >>> 0;
	const u16 = ( i ) => ( bytes[ i ] << 8 ) | bytes[ i + 1 ];
	const tag = ( i, name ) => String.fromCharCode( bytes[ i ], bytes[ i + 1 ], bytes[ i + 2 ], bytes[ i + 3 ] ) === name;

	if ( bytes.length >= 24 && u32( 0 ) === 0x89504E47 && tag( 12, 'IHDR' ) ) {

		let orientation = 1;
		for ( let i = 8; i + 8 <= bytes.length; i += 12 + u32( i ) ) {

			if ( tag( i + 4, 'eXIf' ) ) {

				orientation = exifOrientation( bytes, i + 8, i + 8 + u32( i ) );
				if ( turns( orientation ) ) return null;

			}

			if ( tag( i + 4, 'IDAT' ) ) return { width: u32( 16 ), height: u32( 20 ), orientation };

		}

		return null;

	}

	if ( bytes.length >= 16 && tag( 0, 'RIFF' ) && tag( 8, 'WEBP' ) ) {

		const le16 = ( i ) => bytes[ i ] | ( bytes[ i + 1 ] << 8 );
		if ( tag( 12, 'VP8 ' ) ) {

			if ( bytes.length < 30 || bytes[ 23 ] !== 0x9D || bytes[ 24 ] !== 0x01 || bytes[ 25 ] !== 0x2A ) return null;
			return { width: le16( 26 ) & 0x3FFF, height: le16( 28 ) & 0x3FFF, orientation: 1 };

		}

		if ( tag( 12, 'VP8L' ) ) {

			if ( bytes.length < 25 || bytes[ 20 ] !== 0x2F ) return null;
			const bits = ( le16( 21 ) | ( le16( 23 ) << 16 ) ) >>> 0;
			return { width: ( bits & 0x3FFF ) + 1, height: ( ( bits >>> 14 ) & 0x3FFF ) + 1, orientation: 1 };

		}

		if ( ! tag( 12, 'VP8X' ) || bytes.length < 30 || bytes[ 20 ] & 0x08 ) return null;
		return { width: ( le16( 24 ) | ( bytes[ 26 ] << 16 ) ) + 1, height: ( le16( 27 ) | ( bytes[ 29 ] << 16 ) ) + 1, orientation: 1 };

	}

	if ( bytes.length < 4 || u16( 0 ) !== 0xFFD8 ) return null;
	let orientation = 1;
	for ( let i = 2; i + 4 <= bytes.length; ) {

		if ( bytes[ i ] !== 0xFF ) return null;
		const marker = bytes[ i + 1 ];
		if ( marker === 0xFF ) {

			i ++;
			continue;

		}

		if ( marker === 0x01 || ( marker >= 0xD0 && marker <= 0xD7 ) ) {

			i += 2;
			continue;

		}

		if ( marker === 0xE1 && i + 10 <= bytes.length && tag( i + 4, 'Exif' ) ) {

			orientation = exifOrientation( bytes, i + 10, i + 2 + u16( i + 2 ) );
			if ( turns( orientation ) ) return null;

		}

		if ( marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC ) {

			return i + 9 <= bytes.length ? { width: u16( i + 7 ), height: u16( i + 5 ), orientation } : null;

		}

		if ( marker === 0xDA || marker === 0xD9 ) return null;
		i += 2 + u16( i + 2 );

	}

	return null;

}

// A model's images go to the texture pack worker, which reads a SharedArrayBuffer where they lie.
function pixelImage( { data, width, height }, { shared = false } = {} ) {

	const view = new Uint8Array( data.buffer, data.byteOffset, width * height * 4 );
	let pixels = view;
	if ( shared && typeof SharedArrayBuffer !== 'undefined' && ! ( view.buffer instanceof SharedArrayBuffer ) ) {

		pixels = new Uint8Array( new SharedArrayBuffer( view.byteLength ) );
		pixels.set( view );

	}

	return { data: pixels, width, height };

}

// `image` null: a texture whose pixels are read later, `image.data` null until then.
function pixelTexture( image, { width = image.width, height = image.height } = {} ) {

	// Filtered as an image texture is (a DataTexture starts nearest), and marked one: its filter is the file's.
	const texture = new DataTexture( image?.data ?? null, width, height, RGBAFormat, UnsignedByteType, undefined, undefined, undefined, LinearFilter, LinearMipmapLinearFilter );
	texture.userData.__rayzeeImage = true;
	texture.needsUpdate = true;
	return texture;

}

// What the bytes are, where a URL does not say (a blob: URL) or says wrong: as a browser decodes an image.
function sniffMimeType( bytes ) {

	const at = ( i, ...magic ) => magic.every( ( b, k ) => bytes[ i + k ] === b );
	if ( at( 0, 0x89, 0x50, 0x4E, 0x47 ) ) return 'image/png';
	if ( at( 0, 0xFF, 0xD8, 0xFF ) ) return 'image/jpeg';
	if ( at( 0, 0x52, 0x49, 0x46, 0x46 ) && at( 8, 0x57, 0x45, 0x42, 0x50 ) ) return 'image/webp';
	return null;

}

function decodeBytes( bytes, mimeType ) {

	const type = sniffMimeType( bytes ) ?? mimeType;
	return getPlatform().decodeImage( type === 'image/png' ? trimPNG( bytes ) : bytes, type );

}

/** A URL's bytes: a `file:` one through the platform's `readFile`, any other fetched. */
export async function fetchBytes( url ) {

	const { readFile } = getPlatform();
	if ( readFile && String( url ).startsWith( 'file:' ) ) return readFile( new URL( url ) );
	const response = await fetch( url );
	if ( ! response.ok ) throw new Error( `HTTP ${response.status}` );
	return new Uint8Array( await response.arrayBuffer() );

}

function imageURL( parser, def ) {

	return parser.options.manager.resolveURL( LoaderUtils.resolveURL( def.uri, parser.options.path ) );

}

function imageBytes( parser, def ) {

	return def.bufferView !== undefined
		? parser.getDependency( 'bufferView', def.bufferView ).then( ( buffer ) => new Uint8Array( buffer ) )
		: fetchBytes( imageURL( parser, def ) );

}

// A glTF image's file as three's ImageBitmapLoader fetches it, telling the loading manager as it does.
function imageBlob( parser, def, loader ) {

	if ( def.bufferView !== undefined ) return parser.getDependency( 'bufferView', def.bufferView ).then( ( buffer ) => new Blob( [ buffer ], { type: def.mimeType } ) );

	const { manager } = parser.options;
	const url = imageURL( parser, def );
	manager.itemStart( url );
	return fetch( url, {
		credentials: loader.crossOrigin === 'anonymous' ? 'same-origin' : 'include',
		headers: loader.requestHeader,
		signal: manager.abortController?.signal,
	} ).then( ( response ) => {

		if ( ! response.ok ) throw new Error( `HTTP ${response.status}` );
		return response.blob();

	} ).catch( ( error ) => {

		manager.itemError( url );
		throw error;

	} ).finally( () => manager.itemEnd( url ) );

}

// GLTFLoader hands an image its extension decodes (KHR_texture_basisu → KTX2Loader) a loader of its own; three's way to
// it is an object URL through `self.URL`, so here the loader parses the bytes.
const ownsLoader = ( parser, loader ) => !! loader && loader !== parser.textureLoader && typeof loader.parse === 'function';

function loadWithOwnLoader( parser, sourceIndex, loader ) {

	if ( parser.sourceCache[ sourceIndex ] !== undefined ) return parser.sourceCache[ sourceIndex ].then( ( texture ) => texture.clone() );

	const promise = imageBytes( parser, parser.json.images[ sourceIndex ] ).then( ( bytes ) => new Promise( ( resolve, reject ) => {

		loader.parse( bytes.buffer.slice( bytes.byteOffset, bytes.byteOffset + bytes.byteLength ), resolve, reject );

	} ) );
	parser.sourceCache[ sourceIndex ] = promise;
	return promise;

}

/**
 * An image file as a texture, decoded by the platform: the counterpart of TextureLoader for hosts
 * with no DOM. Rows stay top first with `flipY` on, exactly as TextureLoader leaves an image.
 */
export async function loadPlatformImage( url, mimeType = mimeTypeOf( { uri: url } ) ) {

	const texture = pixelTexture( pixelImage( await decodeBytes( await fetchBytes( url ), mimeType ) ) );
	texture.flipY = true;
	return texture;

}

/** An image file's bytes as a texture, decoded by the platform: {@link loadPlatformImage} without the fetch. */
export async function platformImageFromBytes( bytes, filename ) {

	const texture = pixelTexture( pixelImage( await decodeBytes( bytes, mimeTypeOf( { uri: filename } ) ), { shared: true } ) );
	texture.flipY = true;
	return texture;

}

/** {@link platformImageFromBytes}'s texture before its pixels: `image` is `{ data: null, width, height }`. */
export function platformImagePlaceholder( width, height ) {

	const texture = pixelTexture( null, { width, height } );
	texture.flipY = true;
	return texture;

}

// A glTF image's texture as three.js gives it, its pixels decoded by `read` only when the arrays are packed.
async function rereadableImage( bytes, read, def, onFailure ) {

	const size = imageHeaderSize( bytes.subarray( 0, IMAGE_HEADER_BYTES ) );
	let texture;
	try {

		texture = await read( size );

	} catch ( error ) {

		onFailure?.( def.uri ?? `bufferView ${def.bufferView}`, error );
		throw error;

	}

	const upright = storedUpright( bytes );
	setImageReader( texture, () => read( null, upright ).then( ( t ) => t.image ), { resident: ! size } );
	if ( def.extras && typeof def.extras === 'object' ) Object.assign( texture.userData, def.extras );
	texture.userData.mimeType = mimeTypeOf( def );
	return texture;

}

/**
 * A GLTFLoader plugin for the browser: an image three's ImageBitmapLoader would read, embedded or a file of its own, is
 * fetched and decoded as that loader does it, but decoded only when the texture arrays are packed (a PNG, JPEG or WebP), and
 * let go once they are. A file that cannot be fetched fails as it does there, through the loading manager.
 */
export function browserImagesPlugin( parser, onFailure = null ) {

	const loadImageSource = parser.loadImageSource;
	parser.loadImageSource = function ( sourceIndex, loader ) {

		const def = this.json.images[ sourceIndex ];
		if ( this.sourceCache[ sourceIndex ] !== undefined || ( def.bufferView === undefined && def.uri === undefined ) || ! loader?.isImageBitmapLoader ) return loadImageSource.call( this, sourceIndex, loader );

		const promise = imageBlob( this, def, loader ).then( async ( blob ) => {

			const read = async ( size, upright = false ) => {

				const bitmap = size ? null : await decodeImageBitmap( blob, loader.options, upright );
				const texture = new Texture( bitmap ? ( loader.options.premultiplyAlpha === 'none' ? straightBitmap( bitmap ) : bitmap ) : { ...size, data: null } );
				texture.needsUpdate = true;
				return texture;

			};

			return rereadableImage( new Uint8Array( await blob.slice( 0, IMAGE_HEADER_BYTES ).arrayBuffer() ), read, def, onFailure );

		} );

		this.sourceCache[ sourceIndex ] = promise;
		return promise;

	};

	return { name: 'RAYZEE_browser_images' };

}

/**
 * A GLTFLoader plugin for a runtime with no way to decode an image (Node without `decodeImage`): each image fails with
 * what to configure, where three.js's own path threw `self is not defined` and took the whole load down.
 */
export function missingImageDecoderPlugin( parser, onFailure = null ) {

	parser.loadImageSource = function ( sourceIndex, loader ) {

		if ( ownsLoader( this, loader ) ) return loadWithOwnLoader( this, sourceIndex, loader );

		const def = this.json.images[ sourceIndex ];
		const error = new Error( 'no image decoder in this runtime: configurePlatform( nodePlatform( { decodeImage } ) ) — see "Running in Node"' );
		onFailure?.( def.uri ?? `bufferView ${def.bufferView}`, error );
		return Promise.reject( error );

	};

	return { name: 'RAYZEE_missing_image_decoder' };

}

/**
 * A GLTFLoader plugin for hosts with the platform's `decodeImage`: every image of the model, embedded
 * or not, is decoded by the host and becomes a DataTexture of its pixels, which the texture packer
 * copies without a canvas. three.js would otherwise need the DOM or createImageBitmap, and `self.URL`
 * for the blob URL it makes of an embedded image.
 *
 * GLTFLoader turns a texture that fails into no texture at all, silently; `onFailure( where, error )`
 * is how that is heard.
 */
export function platformImagesPlugin( parser, onFailure = null ) {

	parser.loadImageSource = function ( sourceIndex, loader ) {

		if ( ownsLoader( this, loader ) ) return loadWithOwnLoader( this, sourceIndex, loader );
		if ( this.sourceCache[ sourceIndex ] !== undefined ) return this.sourceCache[ sourceIndex ].then( ( texture ) => texture.clone() );

		const def = this.json.images[ sourceIndex ];
		const mimeType = mimeTypeOf( def );
		const where = def.uri ?? `bufferView ${def.bufferView}`;

		const promise = imageBytes( this, def ).then( ( bytes ) => {

			const blob = new Blob( [ bytes ] );
			const read = async ( size ) => pixelTexture( size ? null : pixelImage( await decodeBytes( new Uint8Array( await blob.arrayBuffer() ), mimeType ), { shared: true } ), size ?? {} );
			return rereadableImage( bytes, read, def, onFailure );

		}, ( error ) => {

			onFailure?.( where, error );
			throw error;

		} );

		this.sourceCache[ sourceIndex ] = promise;
		return promise;

	};

	return { name: 'RAYZEE_platform_images' };

}
