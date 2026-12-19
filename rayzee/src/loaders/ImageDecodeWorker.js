/**
 * Decodes an image file to RGBA8 with WebCodecs' ImageDecoder, off the page. Firefox decodes createImageBitmap images one
 * at a time, from the page or any worker; its ImageDecoder runs in parallel across workers. It premultiplies whatever it
 * is asked, so an image with alpha below 255 anywhere comes back `translucent`, for createImageBitmap, which honours
 * premultiplyAlpha 'none'.
 *
 * Input:  { id, bytes: ArrayBuffer, type }
 * Output: { id, data: Uint8Array, width, height } (its buffer transferred), { id, translucent: true } or { id, error }
 */

/** `bytes` decoded opaque, `{ data, width, height }`, or null where some texel has alpha below 255. */
export async function decodeOpaque( bytes, type, Decoder = globalThis.ImageDecoder ) {

	const decoder = new Decoder( { data: bytes, type, premultiplyAlpha: 'none', colorSpaceConversion: 'none' } );
	try {

		const { image } = await decoder.decode();
		try {

			const data = new Uint8Array( image.allocationSize( { format: 'RGBA' } ) );
			await image.copyTo( data, { format: 'RGBA' } );
			const words = new Uint32Array( data.buffer );
			for ( let i = 0; i < words.length; i ++ ) if ( words[ i ] < 0xff000000 ) return null;
			// copyTo writes the visible rectangle; the display size may be scaled by a pixel aspect.
			return { data, width: image.visibleRect.width, height: image.visibleRect.height };

		} finally {

			image.close();

		}

	} finally {

		decoder.close();

	}

}

if ( typeof globalThis.WorkerGlobalScope === 'function' && self instanceof globalThis.WorkerGlobalScope ) {

	self.onmessage = async ( { data: { id, bytes, type } } ) => {

		try {

			const image = await decodeOpaque( bytes, type );
			if ( image ) self.postMessage( { id, ...image }, [ image.data.buffer ] );
			else self.postMessage( { id, translucent: true } );

		} catch ( error ) {

			self.postMessage( { id, error: String( error?.message ?? error ) } );

		}

	};

}
