/**
 * Bakes a band of rows of a MaterialX graph bake (MaterialXGraph): over uv (bakeGraphRows) or into a mesh's uvs
 * (bakeMeshRows, where `mesh` is given).
 *
 * Input:  { graph, images, bake, mesh, j0, j1 } — graph as packGraph lays it out; images `{ node, pixels, wrapS, wrapT,
 *         srgb, fallback }` by node index; mesh `{ P, I, UV, N }`; the large arrays in shared memory
 * Output: { done: true, band } over uv (bytes, or floats for a height), { done: true, values, covered } on a mesh — all
 *         rows j0..j1, transferred; or { error }
 */

import { compileGraph, unpackGraph, imageSampler, bakeGraphRows, bakeMeshRows } from './MaterialXGraph.js';
import { srgbByte } from '../pbrt/PBRTTextureBake.js';

self.onmessage = function ( e ) {

	const { graph, images, bake, mesh, j0, j1 } = e.data;

	try {

		const samplers = new Map( images.map( ( { node, pixels, ...options } ) => [ node, imageSampler( pixels, options ) ] ) );
		const program = compileGraph( unpackGraph( graph ), { image: ( node ) => samplers.get( node.index ) ?? null } );
		const rows = j1 - j0;
		if ( mesh ) {

			const values = new Float32Array( rows * bake.size * ( bake.use === 'height' ? 1 : 3 ) );
			const covered = new Uint8Array( rows * bake.size );
			bakeMeshRows( program, mesh, bake, j0, j1, values, covered );
			self.postMessage( { done: true, values, covered }, [ values.buffer, covered.buffer ] );
			return;

		}

		const band = bake.use === 'height' ? new Float32Array( rows * bake.width ) : new Uint8Array( rows * bake.width * 4 );
		bakeGraphRows( program, bake, j0, j1, band, srgbByte );
		self.postMessage( { done: true, band }, [ band.buffer ] );

	} catch ( error ) {

		self.postMessage( { error: String( error?.message || error || 'bake failed' ) } );

	}

};
