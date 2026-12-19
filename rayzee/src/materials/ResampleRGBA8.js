/**
 * One RGBA8 layer into its slot of a packed array: bilinear with texel centres aligned (each texel's nearest with
 * `nearest`), a plain copy when the sizes match. flipY puts the last row first. Shared by the main thread and PackWorker.
 * Also resizedBitmap, every bitmap resize of the browser packers.
 */
export function resampleRGBA8( { data: src, width: sw, height: sh, flipY, nearest }, dst, offset, dw, dh ) {

	const rowBytes = dw * 4;

	if ( nearest && ( sw !== dw || sh !== dh ) ) {

		const view32 = ( a ) => ( ( a.byteOffset % 4 ) === 0 ? new Uint32Array( a.buffer, a.byteOffset, a.byteLength >> 2 ) : null );
		const from = view32( src ), to = ( offset + dst.byteOffset ) % 4 === 0 ? new Uint32Array( dst.buffer, dst.byteOffset + offset, dw * dh ) : null;
		for ( let y = 0; y < dh; y ++ ) {

			const sy = Math.min( Math.floor( ( y + 0.5 ) * sh / dh ), sh - 1 ) * sw;
			const row = ( flipY ? dh - 1 - y : y ) * dw;
			for ( let x = 0; x < dw; x ++ ) {

				const s = sy + Math.min( Math.floor( ( x + 0.5 ) * sw / dw ), sw - 1 );
				if ( from && to ) to[ row + x ] = from[ s ];
				else for ( let ch = 0; ch < 4; ch ++ ) dst[ offset + ( row + x ) * 4 + ch ] = src[ s * 4 + ch ];

			}

		}

		return;

	}

	if ( sw === dw && sh === dh ) {

		if ( ! flipY ) {

			dst.set( src.subarray( 0, dh * rowBytes ), offset );
			return;

		}

		for ( let y = 0; y < dh; y ++ ) dst.set( src.subarray( y * rowBytes, ( y + 1 ) * rowBytes ), offset + ( dh - 1 - y ) * rowBytes );
		return;

	}

	// Every row samples the same columns. Enlarged, neighbouring rows also share source rows, so each
	// source row is blended across once, and the slot holding the other row of a pair is never evicted.
	const left = new Int32Array( dw ), right = new Int32Array( dw ), weight = new Float64Array( dw );

	for ( let x = 0; x < dw; x ++ ) {

		const fx = Math.min( Math.max( ( x + 0.5 ) * sw / dw - 0.5, 0 ), sw - 1 );
		const x0 = Math.floor( fx );
		left[ x ] = x0 * 4;
		right[ x ] = Math.min( x0 + 1, sw - 1 ) * 4;
		weight[ x ] = fx - x0;

	}

	if ( dh <= sh ) {

		for ( let y = 0; y < dh; y ++ ) {

			const fy = Math.min( Math.max( ( y + 0.5 ) * sh / dh - 0.5, 0 ), sh - 1 );
			const y0 = Math.floor( fy ), y1 = Math.min( y0 + 1, sh - 1 ), ty = fy - y0;
			const top = y0 * sw * 4, bottom = y1 * sw * 4;
			let out = offset + ( flipY ? dh - 1 - y : y ) * rowBytes;

			for ( let x = 0; x < dw; x ++, out += 4 ) {

				const a = top + left[ x ], b = top + right[ x ], c = bottom + left[ x ], d = bottom + right[ x ], tx = weight[ x ];

				for ( let ch = 0; ch < 4; ch ++ ) {

					const t = src[ a + ch ] + ( src[ b + ch ] - src[ a + ch ] ) * tx;
					const u = src[ c + ch ] + ( src[ d + ch ] - src[ c + ch ] ) * tx;
					dst[ out + ch ] = Math.round( t + ( u - t ) * ty );

				}

			}

		}

		return;

	}

	const slots = [ { row: - 1, data: new Float64Array( rowBytes ) }, { row: - 1, data: new Float64Array( rowBytes ) } ];

	const across = ( sy, keep ) => {

		for ( const slot of slots ) if ( slot.row === sy ) return slot.data;

		const slot = slots[ 0 ].row === keep ? slots[ 1 ] : slots[ 0 ];
		const base = sy * sw * 4, row = slot.data;

		for ( let x = 0, o = 0; x < dw; x ++, o += 4 ) {

			const a = base + left[ x ], b = base + right[ x ], tx = weight[ x ];
			row[ o ] = src[ a ] + ( src[ b ] - src[ a ] ) * tx;
			row[ o + 1 ] = src[ a + 1 ] + ( src[ b + 1 ] - src[ a + 1 ] ) * tx;
			row[ o + 2 ] = src[ a + 2 ] + ( src[ b + 2 ] - src[ a + 2 ] ) * tx;
			row[ o + 3 ] = src[ a + 3 ] + ( src[ b + 3 ] - src[ a + 3 ] ) * tx;

		}

		slot.row = sy;
		return row;

	};

	for ( let y = 0; y < dh; y ++ ) {

		const fy = Math.min( Math.max( ( y + 0.5 ) * sh / dh - 0.5, 0 ), sh - 1 );
		const y0 = Math.floor( fy ), y1 = Math.min( y0 + 1, sh - 1 ), ty = fy - y0;
		const top = across( y0, y1 );
		const bottom = y1 === y0 ? top : across( y1, y0 );
		const out = offset + ( flipY ? dh - 1 - y : y ) * rowBytes;

		for ( let i = 0; i < rowBytes; i ++ ) dst[ out + i ] = Math.round( top[ i ] + ( bottom[ i ] - top[ i ] ) * ty );

	}

}

// Firefox's medium and high resize scales a straight (unpremultiplied) bitmap as if it were premultiplied and raises
// each alpha to its brightest colour channel; resized premultiplied, alpha is kept. Checked once a thread, on a 2×2 red
// at alpha 0.
let straightResizeCheck;
function straightResizeKeepsAlpha() {

	straightResizeCheck ??= ( async () => {

		const red = new ImageData( new Uint8ClampedArray( 16 ).map( ( _, i ) => ( i % 4 === 0 ? 200 : 0 ) ), 2, 2 );
		const probe = await createImageBitmap( red, { premultiplyAlpha: 'none' } );
		const resized = await createImageBitmap( probe, { premultiplyAlpha: 'none', resizeWidth: 4, resizeHeight: 4, resizeQuality: 'high' } );
		const context = new OffscreenCanvas( 4, 4 ).getContext( '2d', { willReadFrequently: true } );
		context.drawImage( resized, 0, 0 );
		const alpha = context.getImageData( 0, 0, 4, 4 ).data[ 3 ];
		probe.close();
		resized.close();
		return alpha === 0;

	} )().catch( () => true );
	return straightResizeCheck;

}

/**
 * createImageBitmap( source, options ) at `width` × `height`: with no resize where its pixels are that size already,
 * and where a medium or high resize of a straight bitmap loses its alpha (Firefox), resized premultiplied (its colour
 * under low alpha rounded, as a 2D canvas draws it anyway; WebGL uploads such a bitmap premultiplied).
 * @param {ImageBitmapSource} source
 * @param {Object} [options] - createImageBitmap's, without resizeWidth / resizeHeight; resizeQuality defaults to 'high'
 */
export async function resizedBitmap( source, width, height, options = {} ) {

	const { resizeQuality = 'high', ...rest } = options;
	if ( source.width === width && source.height === height ) {

		// An <img>'s width is its attribute or laid-out size, not always its pixels'.
		const bitmap = await createImageBitmap( source, rest );
		if ( bitmap.width === width && bitmap.height === height ) return bitmap;
		bitmap.close();

	}

	const premultiply = ( resizeQuality === 'medium' || resizeQuality === 'high' ) && ! await straightResizeKeepsAlpha();
	const bitmap = await createImageBitmap( source, { ...rest, resizeWidth: width, resizeHeight: height, resizeQuality, ...( premultiply && { premultiplyAlpha: 'premultiply' } ) } );
	if ( premultiply && rest.premultiplyAlpha === 'none' ) premultipliedResizes.add( bitmap );
	return bitmap;

}

// Bitmaps resizedBitmap made premultiplied though asked for straight ones: their colour under low alpha is rounded.
const premultipliedResizes = new WeakSet();

/** Whether resizedBitmap made `bitmap` premultiplied where it was asked for a straight one (this thread's bitmaps). */
export const resizedPremultiplied = ( bitmap ) => premultipliedResizes.has( bitmap );
