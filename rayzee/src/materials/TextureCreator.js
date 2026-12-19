import { DataArrayTexture, DataTexture, NoColorSpace, RGBAFormat, RGFormat, RedFormat, LinearFilter, NearestFilter, UnsignedByteType, UnsignedShortType, SRGBColorSpace, LinearSRGBColorSpace, RepeatWrapping, FloatType, HalfFloatType, DataUtils } from "three";
import { MATERIAL_DATA_LAYOUT, BVH_LEAF_MARKERS, assertBVHIndexFits, bvhIndexView } from '../scene/BufferLayout.js';
import { alignBucketWidth, TEXTURE_CONSTANTS, planTextureBuckets, getTextureBucketId, packTextureIndex } from './TextureBuckets.js';
import { packMaterial, isNearest } from './MaterialPacking.js';
import TexturesWorker from './TexturesWorker.js?worker&inline';
import PackWorker from './PackWorker.js?worker&inline';
import { resampleRGBA8, resizedBitmap, resizedPremultiplied } from './ResampleRGBA8.js';
import { drawablePixelsExact, exactReadsKnown, prepareExactReads, readsExactly, readsStraight, restoreUnderAlpha, straightBitmap } from './UnpremultipliedPixels.js';
import { ISSUE_CODES, EngineIssueError } from '../EngineIssues.js';
import { linearToSRGB } from '../output/ToneMapCPU.js';
import { getActiveColorManagement } from '../color/ActiveColor.js';
import { createLogger } from '../Logger.js';
import { createWorker, hardwareThreads, hasWorkers, timeSlicer } from '../Platform.js';

const log = createLogger( 'textures' );

// Memory management constants
export const MEMORY_CONSTANTS = {
	MAX_BUFFER_MEMORY: 1024 * 1024 * 1024,
	MAX_TEXTURE_MEMORY: 2048 * 1024 * 1024,
	CLEANUP_THRESHOLD: 0.8,
	STREAM_BATCH_SIZE: 4
};

// Below this a pack is cheaper than starting a worker for it.
const WORKER_PACK_BYTES = 8 * 2 ** 20;

// Main-thread work allowed between yields while streaming layers to a worker.
const STREAM_YIELD_MS = 16;

const SHARED_PACK_WORKERS = 4;
// Below about one 8K source a bucket packs fast enough alone, and extra workers only compete with the BVH build.
const SHARED_PACK_MIN_PIXELS = 8192 * 8192;

// Buckets pack concurrently; this keeps their workers within the cores, beside the BVH pool's.
const packSlots = { busy: 0, waiting: [] };

async function acquirePackSlot() {

	if ( packSlots.busy < Math.max( 1, hardwareThreads() - 1 ) ) packSlots.busy ++;
	else await new Promise( ( resolve ) => packSlots.waiting.push( resolve ) );

	return () => {

		const next = packSlots.waiting.shift();
		if ( next ) next();
		else packSlots.busy --;

	};

}

// A bucket array past this goes to the layer sink a group of layers at a time, never whole in memory.
const PACK_GROUP_BYTES = 256 * 2 ** 20;

// A bucket array carries ONE colorSpace and the shader reads each slot from a fixed pool, so a
// texture disagreeing with its pool cannot be re-routed — its pixels are re-encoded instead.
const TRANSFER_LUT = { toSRGB: null, toLinear: null };

function transferLUT( direction ) {

	if ( ! TRANSFER_LUT[ direction ] ) {

		const lut = new Uint8Array( 256 );
		for ( let i = 0; i < 256; i ++ ) {

			const c = i / 255;
			const v = direction === 'toSRGB'
				? linearToSRGB( c )
				: ( c <= 0.04045 ? c / 12.92 : Math.pow( ( c + 0.055 ) / 1.055, 2.4 ) );
			lut[ i ] = Math.max( 0, Math.min( 255, Math.round( v * 255 ) ) );

		}

		TRANSFER_LUT[ direction ] = lut;

	}

	return TRANSFER_LUT[ direction ];

}

// Canvas pooling for efficient reuse of canvas elements
class CanvasPool {

	constructor() {

		this.canvasContextPairs = []; // Pool canvas+context pairs together
		this.maxPoolSize = TEXTURE_CONSTANTS.CANVAS_POOL_SIZE;

	}

	getCanvasWithContext( width, height, useOffscreen = false, options = {} ) {

		const defaultOptions = {
			willReadFrequently: true,
			alpha: true,
			desynchronized: true
		};
		const contextOptions = { ...defaultOptions, ...options };

		// Try to get from pool first
		let pair = this.canvasContextPairs.pop();

		if ( ! pair ) {

			// Create new pair
			let canvas;
			if ( useOffscreen && typeof OffscreenCanvas !== 'undefined' ) {

				canvas = new OffscreenCanvas( width, height );

			} else {

				canvas = document.createElement( 'canvas' );

			}

			const context = canvas.getContext( '2d', contextOptions );
			pair = { canvas, context };

		}

		// Set dimensions (this is fast even if unchanged)
		pair.canvas.width = width;
		pair.canvas.height = height;

		return pair;

	}

	releaseCanvasWithContext( pair ) {

		if ( this.canvasContextPairs.length < this.maxPoolSize ) {

			// Reset context state
			pair.context.globalAlpha = 1;
			pair.context.globalCompositeOperation = 'source-over';
			pair.context.imageSmoothingEnabled = true;

			// Clear the canvas
			pair.context.clearRect( 0, 0, pair.canvas.width, pair.canvas.height );

			// Reset to minimal size to save memory
			pair.canvas.width = 1;
			pair.canvas.height = 1;

			this.canvasContextPairs.push( pair );

		}

		// If pool is full, let it be garbage collected

	}

	// Legacy method for backward compatibility
	getCanvas( width, height, useOffscreen = false ) {

		return this.getCanvasWithContext( width, height, useOffscreen ).canvas;

	}

	getContext( canvas, options = {} ) {

		// Find existing context or create new one
		const pair = this.canvasContextPairs.find( p => p.canvas === canvas );
		if ( pair ) return pair.context;

		const defaultOptions = {
			willReadFrequently: true,
			alpha: true,
			desynchronized: true
		};
		return canvas.getContext( '2d', { ...defaultOptions, ...options } );

	}

	dispose() {

		this.canvasContextPairs = [];

	}

}

// Fixed smart buffer pool with proper memory accounting
class SmartBufferPool {

	constructor( options = {} ) {

		this.pools = new Map();
		this.memoryUsage = 0;
		this.maxMemoryUsage = options.maxMemory || MEMORY_CONSTANTS.MAX_BUFFER_MEMORY;
		this.allocatedBuffers = new WeakMap(); // Track which buffers we allocated
		this.sizeStrategy = options.sizeStrategy || 'adaptive'; // 'power2', 'exact', 'adaptive'

	}

	getOptimalSize( requestedSize ) {

		switch ( this.sizeStrategy ) {

			case 'exact':
				return requestedSize;

			case 'power2':
				return Math.pow( 2, Math.ceil( Math.log2( requestedSize ) ) );

			case 'adaptive':
			default:
				// Use exact size for small buffers, power of 2 for large ones
				if ( requestedSize < 1024 ) {

					return requestedSize;

				} else if ( requestedSize < 1024 * 1024 ) {

					// Round to nearest 1KB boundary
					return Math.ceil( requestedSize / 1024 ) * 1024;

				} else if ( requestedSize < 64 * 2 ** 20 ) {

					// Use power of 2 for very large buffers
					return Math.pow( 2, Math.ceil( Math.log2( requestedSize ) ) );

				} else {

					// A bucket array is packed once: rounding it up buys no reuse.
					return Math.ceil( requestedSize / 2 ** 20 ) * 2 ** 20;

				}

		}

	}

	getBuffer( size, Type = Float32Array ) {

		const optimalSize = this.getOptimalSize( size );
		const key = `${Type.name}-${optimalSize}`;
		const pool = this.pools.get( key ) || [];

		let buffer = pool.pop();
		if ( ! buffer ) {

			try {

				buffer = new Type( optimalSize );
				this.memoryUsage += buffer.byteLength;
				this.allocatedBuffers.set( buffer, true );

			} catch {

				// Memory allocation failed - cleanup and try again with smaller strategy
				this.cleanup();

				try {

					buffer = new Type( optimalSize );
					this.memoryUsage += buffer.byteLength;
					this.allocatedBuffers.set( buffer, true );

				} catch ( retryError ) {

					// Still failed - throw with helpful context
					const requestedMB = ( optimalSize * Type.BYTES_PER_ELEMENT ) / ( 1024 * 1024 );
					const currentUsageMB = this.memoryUsage / ( 1024 * 1024 );
					throw new Error( `Buffer allocation failed: requested ${ requestedMB.toFixed( 1 ) }MB, current usage: ${ currentUsageMB.toFixed( 1 ) }MB, max: ${ ( this.maxMemoryUsage / ( 1024 * 1024 ) ).toFixed( 1 ) }MB. Original error: ${ retryError.message }` );

				}

			}

		}

		// Auto cleanup if memory usage is high
		if ( this.memoryUsage > this.maxMemoryUsage * MEMORY_CONSTANTS.CLEANUP_THRESHOLD ) {

			this.cleanup();

		}

		// Check memory health and warn if needed
		this.checkMemoryHealth();

		// Safety check: verify the underlying ArrayBuffer is large enough for the requested view.
		// A recycled buffer may have an undersized ArrayBuffer if it was released with a wrong Type.
		const requiredBytes = buffer.byteOffset + size * Type.BYTES_PER_ELEMENT;
		if ( requiredBytes > buffer.buffer.byteLength ) {

			// Discard the undersized buffer and allocate a fresh one
			buffer = new Type( size );
			this.memoryUsage += buffer.byteLength;

		}

		// Create a fresh view over the full underlying ArrayBuffer to avoid
		// subarray length clamping when the pool recycles a smaller view.
		return new Type( buffer.buffer, buffer.byteOffset, size );

	}

	/** Stops counting a buffer that is being let go rather than returned. */
	forget( buffer ) {

		this.memoryUsage = Math.max( 0, this.memoryUsage - buffer.buffer.byteLength );

	}

	releaseBuffer( buffer, Type = Float32Array ) {

		// Recover the full allocated size from the underlying ArrayBuffer
		const fullLength = ( buffer.buffer.byteLength - buffer.byteOffset ) / Type.BYTES_PER_ELEMENT;
		const optimalSize = this.getOptimalSize( fullLength );
		const key = `${Type.name}-${optimalSize}`;
		const pool = this.pools.get( key ) || [];

		if ( pool.length < TEXTURE_CONSTANTS.BUFFER_POOL_SIZE ) {

			// Store the full-extent view so future getBuffer calls can serve any size <= optimalSize
			pool.push( new Type( buffer.buffer, buffer.byteOffset, fullLength ) );
			this.pools.set( key, pool );

		} else {

			// Only subtract if this was our allocation
			if ( this.allocatedBuffers.has( buffer ) ) {

				this.memoryUsage -= buffer.byteLength;
				this.allocatedBuffers.delete( buffer );

			}

		}

	}

	cleanup() {

		// Clear half the pools, properly accounting for memory
		const entries = Array.from( this.pools.entries() );
		const toRemove = entries.slice( 0, Math.floor( entries.length / 2 ) );

		toRemove.forEach( ( [ key, pool ] ) => {

			pool.forEach( buffer => {

				if ( this.allocatedBuffers.has( buffer ) ) {

					this.memoryUsage -= buffer.byteLength;
					this.allocatedBuffers.delete( buffer );

				}

			} );
			this.pools.delete( key );

		} );

	}

	dispose() {

		// Clean up all pools and reset memory tracking
		this.pools.forEach( pool => {

			pool.forEach( buffer => {

				if ( this.allocatedBuffers.has( buffer ) ) {

					this.allocatedBuffers.delete( buffer );

				}

			} );

		} );

		this.pools.clear();
		this.memoryUsage = 0;

	}

	// Memory monitoring helper
	getMemoryStats() {

		const stats = {
			currentUsage: this.memoryUsage,
			maxUsage: this.maxMemoryUsage,
			utilizationPercentage: ( this.memoryUsage / this.maxMemoryUsage ) * 100,
			poolCount: this.pools.size,
			allocatedBufferCount: this.allocatedBuffers ? this.allocatedBuffers.size || 0 : 0
		};

		return stats;

	}

	// Warning system for memory usage
	checkMemoryHealth() {

		const stats = this.getMemoryStats();

		if ( stats.utilizationPercentage > 90 ) {

			log.warn( `Memory pool critical: ${ stats.utilizationPercentage.toFixed( 1 ) }% used (${ ( stats.currentUsage / ( 1024 * 1024 ) ).toFixed( 1 ) }MB / ${ ( stats.maxUsage / ( 1024 * 1024 ) ).toFixed( 1 ) }MB)` );
			return 'critical';

		} else if ( stats.utilizationPercentage > 70 ) {

			log.warn( `Memory pool high: ${ stats.utilizationPercentage.toFixed( 1 ) }% used (${ ( stats.currentUsage / ( 1024 * 1024 ) ).toFixed( 1 ) }MB / ${ ( stats.maxUsage / ( 1024 * 1024 ) ).toFixed( 1 ) }MB)` );
			return 'high';

		}

		return 'normal';

	}

}

// LRU Cache for textures
class TextureCache {

	constructor( maxSize = TEXTURE_CONSTANTS.CACHE_SIZE_LIMIT ) {

		this.cache = new Map();
		this.accessOrder = [];
		this.maxSize = maxSize;

	}

	generateHash( textures ) {

		let hash = '';
		for ( const texture of textures ) {

			if ( texture?.image ) {

				const width = texture.image.width || 0;
				const height = texture.image.height || 0;
				const src = texture.image.src || texture.uuid || '';
				const flipFlag = ( texture.flipY === false ? 'n' : 'f' ) + ( isNearest( texture ) ? 'p' : '' );
				// What the texture is read *as* is part of its identity: without these, changing a
				// map's colour space handed back the array packed under the old one, and the change
				// silently did nothing.
				const space = `${texture.colorSpace ?? ''}|${texture.userData?.ocioColorSpace ?? ''}`;
				hash += `${width}x${height}_${src.slice( - 8 )}_${flipFlag}_${space}_`;

			}

		}

		return hash + textures.length;

	}

	get( key ) {

		if ( this.cache.has( key ) ) {

			const texture = this.cache.get( key );

			// A pool-backed texture disposed out-of-band (e.g. SceneProcessor._disposeBucketTextures
			// on a scene rebuild) has returned its backing buffer to the SmartBufferPool — a later
			// build may have already reused/overwritten it, so its pixels are now garbage. Never hand
			// it back: drop the stale entry and force a fresh rebuild. (dispose() nulls userData.buffer.)
			if ( texture?.userData && texture.userData.buffer === null ) {

				this.cache.delete( key );
				const stale = this.accessOrder.indexOf( key );
				if ( stale > - 1 ) this.accessOrder.splice( stale, 1 );
				return null;

			}

			// Move to end (most recently used)
			const index = this.accessOrder.indexOf( key );
			if ( index > - 1 ) {

				this.accessOrder.splice( index, 1 );

			}

			this.accessOrder.push( key );

			// Return cached texture directly — clone() fails on large DataArrayTextures
			// because Three.js's copy() calls JSON.stringify on the data array.
			// Each map type stores its own reference so shared instances are safe.
			return texture;

		}

		return null;

	}

	set( key, texture ) {

		if ( this.cache.has( key ) ) {

			// Remove stale access order entry to prevent duplicates
			const index = this.accessOrder.indexOf( key );
			if ( index > - 1 ) this.accessOrder.splice( index, 1 );

		} else if ( this.cache.size >= this.maxSize ) {

			this.evictLRU();

		}

		this.cache.set( key, texture );
		this.accessOrder.push( key );

	}

	evictLRU() {

		if ( this.accessOrder.length > 0 ) {

			const lruKey = this.accessOrder.shift();
			const texture = this.cache.get( lruKey );
			if ( texture && texture.dispose ) {

				texture.dispose();

			}

			this.cache.delete( lruKey );

		}

	}

	dispose() {

		this.cache.forEach( texture => {

			if ( texture && texture.dispose ) texture.dispose();

		} );
		this.cache.clear();
		this.accessOrder = [];

	}

}

export class TextureCreator {

	constructor( options = {} ) {

		this.useWorkers = typeof Worker !== 'undefined';
		this.maxConcurrentWorkers = Math.min( hardwareThreads(), 6 );
		this.activeWorkers = 0;

		this._issues = options.issues ?? null;
		// `allocate( texture )` and `write( texture, firstLayer, data, layers )`: where a large bucket's layers go as they are packed.
		this.layerSink = options.layerSink ?? null;
		this.groupBytes = options.groupBytes ?? PACK_GROUP_BYTES;

		// Longest-edge cap for material-texture arrays. Clamped to the hardware ceiling.
		this.maxTextureSize = this._clampTextureSize(
			options.maxTextureSize ?? TEXTURE_CONSTANTS.DEFAULT_MAX_TEXTURE_SIZE
		);

		// Initialize high-performance components
		this.canvasPool = new CanvasPool();
		this.bufferPool = new SmartBufferPool( {
			maxMemory: options.maxBufferMemory || MEMORY_CONSTANTS.MAX_BUFFER_MEMORY,
			sizeStrategy: options.bufferSizeStrategy || 'adaptive'
		} );
		this.textureCache = new TextureCache();

		// Method selection based on capabilities
		this.capabilities = this.detectCapabilities();
		this.optimalMethod = this.selectOptimalMethod();

	}

	/** A failed map array leaves those surfaces untextured — complete-looking and wrong. @private */
	_reportTextureFailure( map, error ) {

		if ( error instanceof EngineIssueError ) throw error;
		this._issues?.record(
			ISSUE_CODES.TEXTURE_BUILD_FAILED,
			`${map} texture array failed to build — those surfaces render untextured`,
			{ map, cause: String( error?.message ?? error ) }
		);

	}

	// Layers are addressed by position, so a texture that cannot be read keeps its slot.
	_reportTextureLayer( layer, cause ) {

		this._issues?.record(
			ISSUE_CODES.TEXTURE_BUILD_FAILED,
			`texture ${layer} could not be read — its surfaces show a white placeholder`,
			{ layer, cause: String( cause?.message ?? cause ) }
		);

	}

	_clampTextureSize( size ) {

		const n = Math.floor( Number( size ) || TEXTURE_CONSTANTS.DEFAULT_MAX_TEXTURE_SIZE );
		return Math.max( TEXTURE_CONSTANTS.MIN_TEXTURE_WIDTH, Math.min( n, TEXTURE_CONSTANTS.MAX_TEXTURE_SIZE ) );

	}

	setMaxTextureSize( size ) {

		const clamped = this._clampTextureSize( size );
		if ( clamped === this.maxTextureSize ) return clamped; // unchanged — keep cache
		this.maxTextureSize = clamped;
		// Cache keys don't encode size — drop cached arrays so a new cap takes effect.
		this.textureCache?.dispose();
		this.textureCache = new TextureCache();
		return this.maxTextureSize;

	}

	detectCapabilities() {

		return {
			offscreenCanvas: typeof OffscreenCanvas !== 'undefined',
			imageBitmap: typeof createImageBitmap !== 'undefined',
			workers: typeof Worker !== 'undefined',
			hardwareConcurrency: hardwareThreads()
		};

	}

	selectOptimalMethod() {

		if ( this.capabilities.workers && this.capabilities.offscreenCanvas ) {

			return 'worker-offscreen';

		} else if ( this.capabilities.imageBitmap ) {

			return 'imageBitmap';

		} else {

			return 'canvas';

		}

	}

	/**
	 * Convert each colour layer into the working space, once a config is loaded.
	 *
	 * Runs after `_harmonizeTransfer`, so every layer is stored the way the colour pool expects:
	 * sRGB-encoded. Two routes from there:
	 *
	 *   - **Named** — a tag, an override or one of the config's file rules says what the texture is
	 *     (ACEScct, a camera log, sRGB). The full OCIO transform runs on the bytes as stored. Runs
	 *     whether or not a working space is adopted: a log-encoded texture is wrong in linear
	 *     Rec.709 too.
	 *   - **Primaries** — nothing explicit, so the texture is what three.js assumed. Only the
	 *     primaries change, and only once a working space is adopted.
	 *
	 * The named route reads the bytes as the author stored them, so it is refused for a layer
	 * harmonization re-encoded, and for a float source the packer already quantized — in both the
	 * bytes are no longer in the space the name describes, and converting them would be confidently
	 * wrong. Those fall back to the primaries route and say so.
	 *
	 * @param {import('three').DataArrayTexture} arrayTex
	 * @param {Array<import('three').Texture>} textures - pre-normalization list, in layer order
	 * @param {boolean} srgbPool
	 * @param {Set<number>} [reencoded] - layers `_harmonizeTransfer` changed
	 * @param {object} [tally] - collects the counts instead of reporting them
	 */
	_applyColorManagement( arrayTex, textures, srgbPool, reencoded = new Set(), tally = null ) {

		const cm = getActiveColorManagement();
		if ( ! cm?.hasConfig ) return;

		const data = arrayTex?.image?.data;
		if ( ! data ) return;

		// A data pool carries numbers, not colour — a primaries matrix would corrupt it.
		if ( ! srgbPool ) return;

		const kept = textures.filter( t => t?.image );
		const layerSize = arrayTex.image.width * arrayTex.image.height * 4;
		const encoding = 'srgb';
		let named = 0, primaries = 0;
		const refused = [];

		for ( let layer = 0; layer < kept.length; layer ++ ) {

			const start = layer * layerSize;
			const end = Math.min( start + layerSize, data.length );
			if ( start >= data.length ) break;

			const texture = kept[ layer ];
			const view = data.subarray( start, end );

			let resolved = null;
			try {

				resolved = cm.resolveTexture( texture );

			} catch ( error ) {

				log.warn( `could not resolve the colour space of layer ${layer}: ${error.message}` );

			}

			let space = resolved && resolved.via !== 'three' ? resolved.colorSpace : null;
			const floatSource = texture.type === FloatType || texture.type === HalfFloatType;
			if ( space && ( reencoded.has( layer ) || floatSource ) ) {

				refused.push( `${texture.name || `layer ${layer}`} (${space})` );
				space = null;

			}

			try {

				if ( cm.convertTextureBytes( view, { space, encoding } ) ) {

					if ( space ) named ++;
					else primaries ++;

				}

			} catch ( error ) {

				this._issues?.warn(
					ISSUE_CODES.TEXTURE_PROCESSING_FALLBACK,
					`colour conversion failed for layer ${layer} — left in its original space`,
					{ cause: String( error?.message ?? error ), space }
				);

			}

		}

		if ( named + primaries > 0 ) arrayTex.needsUpdate = true;
		if ( tally ) {

			tally.named += named;
			tally.primaries += primaries;
			tally.refused.push( ...refused );

		} else this._reportColorManaged( { named, primaries, refused }, kept.length );

	}

	/** @private */
	_reportColorManaged( { named, primaries, refused }, total ) {

		if ( refused.length ) {

			this._issues?.warn(
				ISSUE_CODES.TEXTURE_PROCESSING_FALLBACK,
				`${refused.length} colour map(s) name a colour space their stored bytes are no longer in ` +
				'(re-encoded or quantized on the way in); converted by primaries only',
				{ textures: refused.slice( 0, 8 ) }
			);

		}

		if ( named + primaries === 0 ) return;
		log.info( `colour maps into ${getActiveColorManagement().workingSpace}: ${named} by named space, ${primaries} by primaries, of ${total}` );

	}

	/**
	 * Re-encodes any layer whose declared colour space disagrees with its pool, so the GPU's
	 * decode — or absence of one — lands on the values the author stored. An untagged texture
	 * keeps its pool's convention, which is what every loader produces for glTF.
	 *
	 * @param {import('three').DataArrayTexture} arrayTex
	 * @param {Array<import('three').Texture>} textures - pre-normalization list, in layer order
	 * @param {boolean} srgbPool - true when the array is tagged SRGBColorSpace
	 * @param {object} [tally] - collects the re-encoded maps instead of reporting them
	 */
	_harmonizeTransfer( arrayTex, textures, srgbPool, tally = null ) {

		const touched = new Set();
		const data = arrayTex?.image?.data;
		if ( ! data ) return touched;

		// Mirrors _normalizeTexturesForProcessing's skip rule, which is what sets layer order.
		const kept = textures.filter( t => t?.image );
		const want = srgbPool ? SRGBColorSpace : LinearSRGBColorSpace;
		const layerSize = arrayTex.image.width * arrayTex.image.height * 4;
		const converted = [];

		for ( let layer = 0; layer < kept.length; layer ++ ) {

			const declared = kept[ layer ].colorSpace;
			// Only an explicit disagreement is acted on; NoColorSpace defers to the pool.
			if ( declared !== SRGBColorSpace && declared !== LinearSRGBColorSpace ) continue;
			if ( declared === want ) continue;

			const lut = transferLUT( srgbPool ? 'toSRGB' : 'toLinear' );
			const start = layer * layerSize;
			const end = Math.min( start + layerSize, data.length );
			// RGB only — alpha is never transfer-encoded.
			for ( let i = start; i < end; i += 4 ) {

				data[ i ] = lut[ data[ i ] ];
				data[ i + 1 ] = lut[ data[ i + 1 ] ];
				data[ i + 2 ] = lut[ data[ i + 2 ] ];

			}

			converted.push( kept[ layer ].name || kept[ layer ].source?.uuid?.slice( 0, 8 ) || `layer ${layer}` );
			touched.add( layer );

		}

		if ( converted.length > 0 ) arrayTex.needsUpdate = true;
		if ( tally ) tally.converted.push( ...converted );
		else this._reportHarmonized( converted, kept.length, srgbPool );
		return touched;

	}

	/** @private */
	_reportHarmonized( converted, total, srgbPool ) {

		if ( converted.length === 0 ) return;
		const names = converted.slice( 0, 4 ).join( ', ' ) + ( converted.length > 4 ? `, +${converted.length - 4} more` : '' );

		if ( srgbPool ) {

			log.info( `re-encoded ${converted.length}/${total} linear-declared colour map(s) to sRGB so the GPU decode round-trips: ${names}` );

		} else {

			// Storing a decoded value in an 8-bit linear array is the lossy direction, and a
			// transfer-encoded data map is almost always an authoring slip rather than intent.
			log.warn( `decoded ${converted.length}/${total} sRGB-declared data map(s) to linear — precision is lost in the darks, check the asset: ${names}` );

		}

	}

	// Unified texture processing with strategy selection
	async createTexturesToDataTexture( textures, { srgbPool = false } = {} ) {

		if ( ! textures || textures.length === 0 ) return null;

		// Pool is part of the identity: the same list packed for the colour pool and the data pool
		// gets different pixels (see _harmonizeTransfer), so one key must not serve both. The
		// working space is part of it for the same reason — adopting one rewrites every colour
		// map, and a key that ignored it would hand back pixels converted for the previous space.
		// So is the config and any override, which change what a texture is read *as*.
		const cm = getActiveColorManagement();
		const colour = cm?.inputKey ?? '-';
		const cacheKey = `${srgbPool ? 's' : 'l'}:${colour}:${this.textureCache.generateHash( textures )}`;
		const cached = this.textureCache.get( cacheKey );
		if ( cached ) return cached;

		if ( typeof createImageBitmap === 'function' ) prepareExactReads();
		const kept = textures.filter( t => t?.image );
		const dims = this.calculateOptimalDimensions( kept );
		if ( this.layerSink && dims.maxWidth * dims.maxHeight * kept.length * 4 > this.groupBytes ) return this._packInGroups( kept, srgbPool, dims );

		let packed;
		try {

			await this._holdImages( textures );
			packed = await this._packTextures( textures, srgbPool );

		} finally {

			releaseImages( textures );

		}

		if ( packed ) this.textureCache.set( cacheKey, packed );
		return packed;

	}

	/** @private */
	_holdImages( textures ) {

		return holdImages( textures, ( error ) => this._issues?.record(
			ISSUE_CODES.TEXTURE_BUILD_FAILED,
			'a material map could not be read again — its surfaces show a white placeholder',
			{ cause: String( error?.message ?? error ) }
		) );

	}

	/**
	 * A bucket handed to the layer sink a group of layers at a time, each group packed by the whole bucket's strategy and
	 * size, so every layer gets the bytes it would get packed whole.
	 * @private
	 */
	async _packInGroups( textures, srgbPool, dims ) {

		const { maxWidth: width, maxHeight: height } = dims;
		const layerBytes = width * height * 4;
		const step = Math.max( 1, Math.floor( this.groupBytes / layerBytes ) );
		const strategy = typeof createImageBitmap === 'undefined' ? null : this.selectProcessingStrategy( textures );
		const tally = { converted: [], named: 0, primaries: 0, refused: [] };
		// Reused: a SharedArrayBuffer is freed only by GC in every thread that saw it.
		const scratch = { shared: null };

		const texture = this.createDataArrayTextureFromBuffer( null, width, height, textures.length );
		texture.source.dataReady = false;
		if ( srgbPool ) texture.colorSpace = SRGBColorSpace;
		this.layerSink.allocate( texture );

		try {

			for ( let first = 0; first < textures.length; first += step ) {

				const group = textures.slice( first, first + step );
				let packed;
				try {

					await this._holdImages( group );
					packed = await this._packTextures( group, srgbPool, { dims, strategy, tally, scratch } );

				} finally {

					releaseImages( group );

				}

				const { data } = packed.image;
				if ( packed.image.width !== width || packed.image.height !== height || packed.image.depth !== group.length ) {

					throw new Error( `texture group packed at ${packed.image.width}x${packed.image.height}x${packed.image.depth}, not ${width}x${height}x${group.length}` );

				}

				await this.layerSink.write( texture, first, data, group.length );
				// Freed now, not at the next GC.
				this.bufferPool.forget( data );
				if ( data.byteLength === data.buffer.byteLength && data.buffer.transfer ) data.buffer.transfer( 0 );

			}

		} catch ( error ) {

			texture.dispose();
			throw error;

		}

		this._reportHarmonized( tally.converted, textures.length, srgbPool );
		this._reportColorManaged( tally, textures.length );
		return texture;

	}

	/**
	 * Packs `textures` into one array and fixes its layers' colour. `dims` and `strategy` default to the list's own.
	 * @private
	 */
	async _packTextures( textures, srgbPool, { dims, strategy, tally, scratch } = {} ) {

		if ( typeof createImageBitmap === 'undefined' ) {

			const packed = await this.processOnCPU( textures, dims );
			const reencoded = this._harmonizeTransfer( packed, textures, srgbPool, tally );
			this._applyColorManagement( packed, textures, srgbPool, reencoded, tally );
			return packed;

		}

		// Normalize non-drawable images (KTX2 CompressedTexture RGBA, DataTexture)
		const { normalized, bitmapsToClose } = await this._normalizeTexturesForProcessing( textures );

		// Select optimal processing strategy
		strategy ??= this.selectProcessingStrategy( normalized );
		let result;

		try {

			switch ( strategy.method ) {

				case 'worker-direct':
					result = await this.processWithWorkerDirect( normalized, dims, scratch );
					break;
				case 'worker-streaming':
					result = await this.processInWorkerStreaming( normalized, dims );
					break;
				case 'main-batch':
					result = await this.processOnMainThreadBatch( normalized, strategy.batchSize, dims );
					break;
				case 'main-streaming':
					result = await this.processOnMainThreadStreaming( normalized, dims );
					break;
				default:
					result = await this.processOnMainThreadSync( normalized, dims );

			}

			// The worker's own memory fallbacks pick a size of their own.
			if ( dims && result && ( result.image.width !== dims.maxWidth || result.image.height !== dims.maxHeight ) ) {

				throw new Error( `packed at ${result.image.width}x${result.image.height}, not the bucket's ${dims.maxWidth}x${dims.maxHeight}` );

			}

			if ( result ) {

				const reencoded = this._harmonizeTransfer( result, textures, srgbPool, tally );
				this._applyColorManagement( result, textures, srgbPool, reencoded, tally );

			}

			return result;

		} catch ( error ) {

			if ( error instanceof EngineIssueError ) throw error;
			this._issues?.warn(
				ISSUE_CODES.TEXTURE_PROCESSING_FALLBACK,
				'worker texture processing failed — retrying on the main thread',
				{ cause: String( error?.message ?? error ) }
			);
			// Images handed to the worker went with it: this reads them again.
			await this._holdImages( textures );
			let fallback;
			try {

				fallback = await this.processOnMainThreadSync( normalized, dims );

			} finally {

				releaseImages( textures );

			}

			const reencoded = this._harmonizeTransfer( fallback, textures, srgbPool, tally );
			this._applyColorManagement( fallback, textures, srgbPool, reencoded, tally );
			return fallback;

		} finally {

			for ( const bmp of bitmapsToClose ) bmp.close();

		}

	}

	selectProcessingStrategy( textures ) {

		const totalPixels = textures.reduce( ( sum, tex ) => {

			const width = tex.image?.width || 0;
			const height = tex.image?.height || 0;
			return sum + width * height;

		}, 0 );

		const estimatedMemory = totalPixels * 4; // RGBA

		if ( this.capabilities.workers && estimatedMemory > MEMORY_CONSTANTS.MAX_TEXTURE_MEMORY ) {

			return { method: 'worker-streaming' };

		} else if ( this.capabilities.workers && totalPixels > 2097152 ) {

			return { method: 'worker-direct' };

		} else if ( totalPixels > 524288 ) {

			return {
				method: 'main-batch',
				batchSize: Math.min( 4, textures.length )
			};

		} else if ( textures.length > 8 ) {

			return { method: 'main-streaming' };

		} else {

			return { method: 'main-sync' };

		}

	}

	// Optimized worker processing with direct transfer
	async processWithWorkerDirect( textures, dims = null, scratch = null ) {

		// Wait for available worker
		while ( this.activeWorkers >= this.maxConcurrentWorkers ) {

			await new Promise( resolve => setTimeout( resolve, 10 ) );

		}

		this.activeWorkers ++;
		let slots = 1;
		let worker = null;

		try {

			// Prepare textures for worker with direct transfer
			const texturesData = await this.prepareTexturesForWorkerDirect( textures );

			const extra = this._sharedPackSlots( texturesData );
			if ( extra > 0 ) {

				slots += extra;
				this.activeWorkers += extra;
				const result = await this._packAcrossWorkers( texturesData, slots, dims, scratch );
				adoptThumbnails( texturesData, result.thumbnails );
				return this.createDataArrayTextureFromResult( result );

			}

			worker = new TexturesWorker();
			const result = await new Promise( ( resolve, reject ) => {

				worker.onmessage = ( e ) => {

					if ( e.data.error ) {

						reject( new Error( e.data.error ) );

					} else {

						resolve( e.data );

					}

				};

				worker.onerror = reject;

				// Collect transferable objects for zero-copy transfer
				const transferables = [];
				texturesData.forEach( tex => {

					if ( tex.data instanceof ArrayBuffer ) {

						transferables.push( tex.data );

					} else if ( tex.bitmap ) {

						transferables.push( tex.bitmap );

					}

				} );

				worker.postMessage( {
					textures: texturesData,
					maxTextureSize: this.maxTextureSize,
					method: 'direct-transfer',
					dims,
					exactReads: exactReadsKnown()
				}, transferables );

			} );

			adoptThumbnails( texturesData, result.thumbnails );
			return this.createDataArrayTextureFromResult( result );

		} finally {

			worker?.terminate();
			this.activeWorkers -= slots;

		}

	}

	/** Extra worker slots a bucket may take now, beyond its own. */
	_sharedPackSlots( texturesData ) {

		if ( typeof SharedArrayBuffer === 'undefined' || ! globalThis.crossOriginIsolated ) return 0;
		if ( texturesData.reduce( ( sum, t ) => sum + t.width * t.height, 0 ) < SHARED_PACK_MIN_PIXELS ) return 0;
		const free = this.maxConcurrentWorkers - this.activeWorkers;
		return Math.max( 0, Math.min( texturesData.length, SHARED_PACK_WORKERS, free + 1 ) - 1 );

	}

	/**
	 * The worker's direct path split across `count` workers, each drawing its layers straight into
	 * one shared array. Large sources dominate (their downscale), so they are dealt out first.
	 */
	async _packAcrossWorkers( texturesData, count, dims = null, scratch = null ) {

		const { maxWidth: width, maxHeight: height } = dims ?? this.calculateOptimalDimensions( texturesData.map( image => ( { image } ) ) );
		const depth = texturesData.length;
		const bytes = width * height * depth * 4;
		const shared = scratch?.shared?.byteLength >= bytes ? scratch.shared : new SharedArrayBuffer( bytes );
		if ( scratch ) scratch.shared = shared;

		const parts = Array.from( { length: count }, () => ( { cost: 0, layers: [], transfer: [] } ) );
		const order = texturesData.map( ( _, index ) => index );
		const cost = index => texturesData[ index ].width * texturesData[ index ].height;
		order.sort( ( a, b ) => cost( b ) - cost( a ) );

		for ( const index of order ) {

			const part = parts.reduce( ( least, p ) => ( p.cost < least.cost ? p : least ) );
			const texture = texturesData[ index ];
			part.layers.push( { index, texture } );
			part.cost += cost( index );
			if ( texture.data instanceof ArrayBuffer ) part.transfer.push( texture.data );
			else if ( texture.bitmap ) part.transfer.push( texture.bitmap );

		}

		const workers = [];
		const thumbnails = [];

		try {

			await Promise.all( parts.filter( part => part.layers.length ).map( part => new Promise( ( resolve, reject ) => {

				const worker = createWorker( TexturesWorker );
				workers.push( worker );
				worker.onmessage = ( { data } ) => {

					if ( data.thumbnails ) thumbnails.push( ...data.thumbnails );
					if ( data.error ) reject( new Error( data.error ) );
					else resolve();

				};

				worker.onerror = ( event ) => reject( new Error( event.message || 'texture worker failed' ) );
				worker.postMessage( { shared, width, height, layers: part.layers, maxTextureSize: this.maxTextureSize, exactReads: exactReadsKnown() }, part.transfer );

			} ) ) );

		} finally {

			for ( const worker of workers ) worker.terminate();

		}

		return { data: new Uint8Array( shared, 0, bytes ), width, height, depth, thumbnails };

	}

	/**
	 * `processOnMainThreadStreaming` with the draw and read moved to a worker: each layer is
	 * resized here exactly as there, so the array is byte-for-byte the same.
	 */
	async processInWorkerStreaming( textures, dims = null ) {

		const validTextures = textures.filter( tex => tex?.image );
		if ( validTextures.length === 0 ) return this.createFallbackTexture();

		const { maxWidth, maxHeight } = dims ?? this.calculateOptimalDimensions( validTextures );
		const depth = validTextures.length;

		while ( this.activeWorkers >= this.maxConcurrentWorkers ) {

			await new Promise( resolve => setTimeout( resolve, 10 ) );

		}

		this.activeWorkers ++;
		const worker = createWorker( TexturesWorker );

		try {

			let acked = 0;
			let wake = null;
			let settle;
			const finished = new Promise( ( resolve, reject ) => settle = { resolve, reject } );
			finished.catch( () => {} );

			worker.onmessage = ( { data } ) => {

				if ( data.error ) settle.reject( new Error( data.error ) );
				else if ( data.stream === 'ack' ) acked ++;
				else settle.resolve( data );
				wake?.();

			};

			worker.onerror = ( event ) => {

				settle.reject( new Error( event.message || 'texture worker failed' ) );
				wake?.();

			};

			worker.postMessage( { stream: 'begin', width: maxWidth, height: maxHeight, depth, exactReads: exactReadsKnown() } );
			let lastYield = performance.now();

			for ( let i = 0; i < depth; i ++ ) {

				while ( i - acked >= MEMORY_CONSTANTS.STREAM_BATCH_SIZE ) {

					await Promise.race( [ new Promise( resolve => wake = resolve ), finished ] );
					lastYield = performance.now();

				}

				const texture = validTextures[ i ];
				const bitmap = await resizedBitmap( texture.image, maxWidth, maxHeight, {
					resizeQuality: isNearest( texture ) ? 'pixelated' : 'high',
					imageOrientation: texture.flipY !== false ? 'flipY' : 'none',
					premultiplyAlpha: 'none',
				} );
				worker.postMessage( { stream: 'layer', index: i, bitmap, premultiplied: resizedPremultiplied( bitmap ) }, [ bitmap ] );

				if ( performance.now() - lastYield > STREAM_YIELD_MS ) {

					await new Promise( resolve => setTimeout( resolve, 0 ) );
					lastYield = performance.now();

				}

			}

			worker.postMessage( { stream: 'end' } );
			return this.createDataArrayTextureFromResult( await finished );

		} finally {

			worker.terminate();
			this.activeWorkers --;

		}

	}

	// Optimized worker preparation - eliminates data copying
	async prepareTexturesForWorkerDirect( textures ) {

		const texturesData = [];
		const stubs = [];
		thumbnailStubs.set( texturesData, stubs );
		const placeholder = () => ( { data: new Uint8ClampedArray( [ 255, 255, 255, 255 ] ).buffer, width: 1, height: 1, isImageData: true } );
		// Each copy below runs on this thread, and a bucket's would otherwise run as one task.
		const slice = timeSlicer();

		for ( let layer = 0; layer < textures.length; layer ++ ) {

			await slice();
			const texture = textures[ layer ];
			if ( ! texture?.image ) {

				this._reportTextureLayer( layer, 'no image' );
				texturesData.push( placeholder() );
				continue;

			}

			const flipY = texture.flipY !== false;

			try {

				// Option 1: Direct ImageBitmap transfer (when supported). Covers HTMLImageElement
				// AND ImageBitmap (what GLTFLoader's ImageBitmapLoader produces) and canvases — the
				// worker extracts pixels on its OffscreenCanvas, so this keeps the full-res
				// getImageData off the main thread (Option 2 blocks it per texture).
				const img = texture.image;
				const canDirect = typeof createImageBitmap !== 'undefined' && (
					( typeof HTMLImageElement !== 'undefined' && img instanceof HTMLImageElement )
					|| ( typeof ImageBitmap !== 'undefined' && img instanceof ImageBitmap )
					|| ( typeof HTMLCanvasElement !== 'undefined' && img instanceof HTMLCanvasElement )
					|| ( typeof OffscreenCanvas !== 'undefined' && img instanceof OffscreenCanvas )
				);
				if ( canDirect ) {

					// An image this pack alone holds goes as it is, and the worker makes its copy and thumbnail: the first
					// use of a decoded image prepares it, on whichever thread touches it first.
					const taken = ! flipY && takeImage( texture );
					const bitmap = taken?.image ?? await createImageBitmap( texture.image, {
						imageOrientation: flipY ? 'flipY' : 'none',
						premultiplyAlpha: 'none',
					} );
					const data = {
						bitmap: bitmap,
						width: texture.image.width,
						height: texture.image.height,
						isDirect: true,
						nearest: isNearest( texture ),
					};
					if ( taken ) {

						data.copy = true;
						if ( ! taken.stub.thumbnail ) data.thumbnail = { id: stubs.push( taken.stub ) - 1, ...thumbnailSize( bitmap ) };

					}

					texturesData.push( data );

				} else { // Option 2: Efficient canvas-based transfer

					const w = texture.image.width;
					const h = texture.image.height;
					const bitmap = await createImageBitmap( texture.image, {
						imageOrientation: flipY ? 'flipY' : 'none',
						premultiplyAlpha: 'none',
					} );
					const pixels = await drawablePixelsExact( straightBitmap( bitmap ), w, h );
					bitmap.close();
					if ( ! pixels ) throw new Error( 'its pixels could not be read' );
					texturesData.push( { data: pixels.buffer, width: w, height: h, isImageData: true, nearest: isNearest( texture ) } );

				}

			} catch ( error ) {

				this._reportTextureLayer( layer, error );
				texturesData.push( placeholder() );

			}

		}

		return texturesData;

	}

	/**
	 * Packing without a browser (no createImageBitmap, no 2D canvas): each layer must already be
	 * pixels — a DataTexture, or an image the platform's decodeImage decoded. A layer that matches its
	 * bucket is copied exactly; one that does not is resampled bilinearly, where a browser's canvas
	 * would use its own filter, so those texels can differ slightly from a browser render. A large
	 * bucket packs in a worker: on the main thread it starved the BVH workers of their next task.
	 */
	async processOnCPU( textures, dims = null ) {

		const layers = textures.map( ( texture, layer ) => {

			const image = texture?.image;
			const pixels = texture?.isCompressedTexture ? texture.mipmaps?.[ 0 ] : image;
			const data = texture?.isCompressedTexture ? pixels?.data : rgba8Pixels( texture );
			if ( data && pixels.width > 0 && pixels.height > 0 && data.byteLength >= pixels.width * pixels.height * 4 ) {

				return { data: new Uint8Array( data.buffer, data.byteOffset, pixels.width * pixels.height * 4 ), width: pixels.width, height: pixels.height, flipY: texture.flipY !== false, nearest: isNearest( texture ) };

			}

			this._reportTextureLayer( layer, image ? 'not decoded to pixels, and there is no browser to decode it' : 'no image' );
			return { data: new Uint8Array( [ 255, 255, 255, 255 ] ), width: 1, height: 1, flipY: false };

		} );

		const { maxWidth, maxHeight } = dims ?? this.calculateOptimalDimensions( layers.map( ( image ) => ( { image } ) ) );
		const layerBytes = maxWidth * maxHeight * 4;

		const packed = hasWorkers() && layerBytes * layers.length >= WORKER_PACK_BYTES
			? await this._packInWorker( layers, maxWidth, maxHeight )
			: null;
		if ( packed ) return this.createDataArrayTextureFromBuffer( packed, maxWidth, maxHeight, layers.length );

		const data = this.bufferPool.getBuffer( layerBytes * layers.length, Uint8Array );
		layers.forEach( ( layer, i ) => resampleRGBA8( layer, data, i * layerBytes, maxWidth, maxHeight ) );

		return this.createDataArrayTextureFromBuffer( data, maxWidth, maxHeight, layers.length );

	}

	/** The packed pixels, or null to pack on the main thread instead. */
	async _packInWorker( layers, width, height ) {

		const release = await acquirePackSlot();
		let worker = null;

		try {

			// A SharedArrayBuffer view crosses as itself; anything else as a copy of just its bytes,
			// made only once this bucket has its slot so waiting buckets hold no copies.
			const transfer = [];
			const sent = layers.map( ( layer ) => {

				if ( typeof SharedArrayBuffer !== 'undefined' && layer.data.buffer instanceof SharedArrayBuffer ) return layer;
				const data = layer.data.slice();
				transfer.push( data.buffer );
				return { ...layer, data };

			} );

			worker = createWorker( PackWorker );
			return await new Promise( ( resolve, reject ) => {

				worker.onmessage = ( e ) => ( e.data.error ? reject( new Error( e.data.error ) ) : resolve( e.data.data ) );
				worker.onerror = ( e ) => reject( e.error ?? new Error( e.message ?? 'texture pack worker failed' ) );
				worker.postMessage( { layers: sent, width, height }, transfer );

			} );

		} catch ( error ) {

			this._issues?.warn(
				ISSUE_CODES.TEXTURE_PROCESSING_FALLBACK,
				'worker texture packing failed — packing on the main thread',
				{ cause: String( error?.message ?? error ) }
			);
			return null;

		} finally {

			worker?.terminate();
			release();

		}

	}

	async processOnMainThreadBatch( textures, batchSize, dims = null ) {

		const validTextures = textures.filter( tex => tex?.image );
		if ( validTextures.length === 0 ) return this.createFallbackTexture();

		const { maxWidth, maxHeight } = dims ?? this.calculateOptimalDimensions( validTextures );
		const depth = validTextures.length;
		const data = this.bufferPool.getBuffer( maxWidth * maxHeight * depth * 4, Uint8Array );

		// Process in batches for memory efficiency
		for ( let batchStart = 0; batchStart < validTextures.length; batchStart += batchSize ) {

			const batchEnd = Math.min( batchStart + batchSize, validTextures.length );
			const batchPromises = [];

			// Create all ImageBitmaps for this batch in parallel
			for ( let i = batchStart; i < batchEnd; i ++ ) {

				const texture = validTextures[ i ];
				const flipY = texture.flipY !== false;

				const bitmapPromise = resizedBitmap( texture.image, maxWidth, maxHeight, {
					resizeQuality: isNearest( texture ) ? 'pixelated' : 'high',
					imageOrientation: flipY ? 'flipY' : 'none',
					premultiplyAlpha: 'none',
				} );

				batchPromises.push(
					bitmapPromise.then( bitmap => ( { bitmap, index: i } ) )
				);

			}

			const bitmaps = await Promise.all( batchPromises );

			// Process each bitmap
			const pair = this.canvasPool.getCanvasWithContext( maxWidth, maxHeight );
			pair.context.imageSmoothingEnabled = false; // Fast processing for batches

			for ( const { bitmap, index } of bitmaps ) {

				pair.context.clearRect( 0, 0, maxWidth, maxHeight );
				pair.context.drawImage( bitmap, 0, 0 );

				const imageData = pair.context.getImageData( 0, 0, maxWidth, maxHeight );
				const offset = maxWidth * maxHeight * 4 * index;
				data.set( imageData.data, offset );
				await restoreUnderAlpha( data, offset, maxWidth, maxHeight, bitmap );

				bitmap.close();

			}

			this.canvasPool.releaseCanvasWithContext( pair );

		}

		return this.createDataArrayTextureFromBuffer( data, maxWidth, maxHeight, depth );

	}

	async processOnMainThreadStreaming( textures, dims = null ) {

		const validTextures = textures.filter( tex => tex?.image );
		if ( validTextures.length === 0 ) return this.createFallbackTexture();

		const { maxWidth, maxHeight } = dims ?? this.calculateOptimalDimensions( validTextures );
		const depth = validTextures.length;
		const data = this.bufferPool.getBuffer( maxWidth * maxHeight * depth * 4, Uint8Array );

		const pair = this.canvasPool.getCanvasWithContext( maxWidth, maxHeight );
		pair.context.imageSmoothingEnabled = true;
		pair.context.imageSmoothingQuality = 'high';

		for ( let i = 0; i < validTextures.length; i ++ ) {

			const texture = validTextures[ i ];
			const bitmap = await resizedBitmap( texture.image, maxWidth, maxHeight, {
				resizeQuality: isNearest( texture ) ? 'pixelated' : 'high',
				imageOrientation: texture.flipY !== false ? 'flipY' : 'none',
				premultiplyAlpha: 'none',
			} );

			pair.context.clearRect( 0, 0, maxWidth, maxHeight );
			pair.context.drawImage( bitmap, 0, 0 );

			const imageData = pair.context.getImageData( 0, 0, maxWidth, maxHeight );
			const offset = maxWidth * maxHeight * 4 * i;
			data.set( imageData.data, offset );
			await restoreUnderAlpha( data, offset, maxWidth, maxHeight, bitmap );
			bitmap.close();

			// Allow GC between frames
			if ( i % MEMORY_CONSTANTS.STREAM_BATCH_SIZE === 0 ) {

				await new Promise( resolve => setTimeout( resolve, 0 ) );

			}

		}

		this.canvasPool.releaseCanvasWithContext( pair );
		return this.createDataArrayTextureFromBuffer( data, maxWidth, maxHeight, depth );

	}

	async processOnMainThreadSync( textures, dims = null ) {

		const validTextures = textures.filter( tex => tex?.image );
		if ( validTextures.length === 0 ) return this.createFallbackTexture();

		const { maxWidth, maxHeight } = dims ?? this.calculateOptimalDimensions( validTextures );
		const depth = validTextures.length;
		const data = this.bufferPool.getBuffer( maxWidth * maxHeight * depth * 4, Uint8Array );

		const pair = this.canvasPool.getCanvasWithContext( maxWidth, maxHeight );
		pair.context.imageSmoothingEnabled = true;
		pair.context.imageSmoothingQuality = 'high';

		for ( let i = 0; i < validTextures.length; i ++ ) {

			const texture = validTextures[ i ];
			const bitmap = await resizedBitmap( texture.image, maxWidth, maxHeight, {
				resizeQuality: isNearest( texture ) ? 'pixelated' : 'high',
				imageOrientation: texture.flipY !== false ? 'flipY' : 'none',
				premultiplyAlpha: 'none',
			} );

			pair.context.clearRect( 0, 0, maxWidth, maxHeight );
			pair.context.drawImage( bitmap, 0, 0 );

			const imageData = pair.context.getImageData( 0, 0, maxWidth, maxHeight );
			const offset = maxWidth * maxHeight * 4 * i;
			data.set( imageData.data, offset );
			await restoreUnderAlpha( data, offset, maxWidth, maxHeight, bitmap );
			bitmap.close();

		}

		this.canvasPool.releaseCanvasWithContext( pair );
		return this.createDataArrayTextureFromBuffer( data, maxWidth, maxHeight, depth );

	}

	/**
	 * Build raw material Float32Array without DataTexture wrapping.
	 * Used by WebGPU backend which feeds data into storage buffers.
	 */
	createMaterialRawData( materials ) {

		const stride = MATERIAL_DATA_LAYOUT.FLOATS_PER_MATERIAL;
		const data = new Float32Array( materials.length * stride );
		for ( let i = 0; i < materials.length; i ++ ) packMaterial( data, i * stride, materials[ i ] );
		return data;

	}

	/**
	 * Build raw BVH Float32Array without DataTexture wrapping.
	 * Used by WebGPU backend which feeds data into storage buffers.
	 */
	createBVHRawData( bvhRoot ) {

		const nodes = [];
		const flattenBVH = ( node ) => {

			const nodeIndex = nodes.length;
			nodes.push( node );
			if ( node.leftChild ) {

				const leftIndex = flattenBVH( node.leftChild );
				const rightIndex = flattenBVH( node.rightChild );
				node.leftChild = leftIndex;
				node.rightChild = rightIndex;

			}

			return nodeIndex;

		};

		flattenBVH( bvhRoot );

		// Layout: 4 vec4 per node (16 floats). Bounds are floats; every index field is a u32
		// bit pattern (see EngineDefaults.BVH_LEAF_MARKERS).
		// Inner: [leftMin.xyz, leftChild] [leftMax.xyz, rightChild] [rightMin.xyz, 0] [rightMax.xyz, 0]
		// Leaf:  [triOffset, triCount, 0, TRIANGLE_LEAF] [0,0,0,0] [0,0,0,0] [0,0,0,0]
		const floatsPerNode = TEXTURE_CONSTANTS.VEC4_PER_BVH_NODE * TEXTURE_CONSTANTS.FLOATS_PER_VEC4;
		assertBVHIndexFits( nodes.length, 'BVH node count' );
		const size = nodes.length * floatsPerNode;
		const data = new Float32Array( size );
		const idx = bvhIndexView( data ); // index fields are u32 bit patterns

		for ( let i = 0; i < nodes.length; i ++ ) {

			const stride = i * floatsPerNode;
			const node = nodes[ i ];

			if ( node.leftChild !== null ) {

				// Inner node: leftChild/rightChild are now flat indices after recursive pass
				const leftIdx = node.leftChild;
				const rightIdx = node.rightChild;
				const left = nodes[ leftIdx ];
				const right = nodes[ rightIdx ];

				data[ stride ] = left.boundsMin.x;
				data[ stride + 1 ] = left.boundsMin.y;
				data[ stride + 2 ] = left.boundsMin.z;
				idx[ stride + 3 ] = leftIdx;

				data[ stride + 4 ] = left.boundsMax.x;
				data[ stride + 5 ] = left.boundsMax.y;
				data[ stride + 6 ] = left.boundsMax.z;
				idx[ stride + 7 ] = rightIdx;

				data[ stride + 8 ] = right.boundsMin.x;
				data[ stride + 9 ] = right.boundsMin.y;
				data[ stride + 10 ] = right.boundsMin.z;

				data[ stride + 12 ] = right.boundsMax.x;
				data[ stride + 13 ] = right.boundsMax.y;
				data[ stride + 14 ] = right.boundsMax.z;

			} else {

				idx[ stride ] = node.triangleOffset;
				idx[ stride + 1 ] = node.triangleCount;
				idx[ stride + 3 ] = BVH_LEAF_MARKERS.TRIANGLE_LEAF;

			}

		}

		return data;

	}

	/**
	 * Create only material and texture-related textures (excludes triangle and BVH textures)
	 * @param {Object} params - Parameters object
	 * @returns {Promise<Object>} - Object containing created textures
	 */
	async createMaterialTextures( params ) {

		const { materials, maps, normalMaps, bumpMaps, roughnessMaps, metalnessMaps, emissiveMaps, displacementMaps } = params;

		log.debug( 'Creating material textures only' );
		const startTime = performance.now();

		try {

			// Validate inputs
			if ( ! materials || materials.length === 0 ) {

				throw new Error( 'No materials provided for texture creation' );

			}

			// Clear any cached textures that might interfere
			this.textureCache.dispose();
			this.textureCache = new TextureCache();

			// Create texture arrays
			const texturePromises = [];

			for ( const [ type, list ] of [
				[ 'albedo', maps ],
				[ 'normal', normalMaps ],
				[ 'bump', bumpMaps ],
				[ 'roughness', roughnessMaps ],
				[ 'metalness', metalnessMaps ],
				[ 'emissive', emissiveMaps ],
				[ 'displacement', displacementMaps ],
			] ) {

				if ( ! list || list.length === 0 ) continue;

				texturePromises.push(
					this.createTexturesToDataTexture( list )
						.then( texture => ( { type, texture } ) )
						.catch( error => {

							this._reportTextureFailure( type, error );
							return { type, texture: null };

						} )
				);

			}

			// Wait for all texture arrays to complete
			const textureResults = await Promise.allSettled( texturePromises );

			// allSettled would otherwise swallow a strict host's EngineIssueError.
			const refused = textureResults.find( ( r ) => r.status === 'rejected' );
			if ( refused ) throw refused.reason;

			// Organize results
			const textures = {};

			// Process texture results (successful or failed)
			textureResults.forEach( ( result ) => {

				if ( result.status === 'fulfilled' && result.value ) {

					const { type, texture } = result.value;

					if ( texture ) {

						switch ( type ) {

							case 'albedo': texture.colorSpace = SRGBColorSpace; textures.albedoTexture = texture; break;
							case 'normal': textures.normalTexture = texture; break;
							case 'bump': textures.bumpTexture = texture; break;
							case 'roughness': textures.roughnessTexture = texture; break;
							case 'metalness': textures.metalnessTexture = texture; break;
							case 'emissive': texture.colorSpace = SRGBColorSpace; textures.emissiveTexture = texture; break;
							case 'displacement': textures.displacementTexture = texture; break;

						}

					}

				}

			} );

			const duration = performance.now() - startTime;
			log.debug( `Material texture creation complete (${duration.toFixed( 2 )}ms)` );

			return textures;

		} catch ( error ) {

			log.error( 'Material texture creation error:', error );
			throw new Error( `Material texture creation failed: ${error.message}` );

		}

	}

	// Helper methods
	calculateOptimalDimensions( textures ) {

		let maxWidth = 0;
		let maxHeight = 0;

		for ( const texture of textures ) {

			maxWidth = Math.max( maxWidth, texture.image.width );
			maxHeight = Math.max( maxHeight, texture.image.height );

		}

		// Scale down proportionally only when the cap is exceeded; native res is kept below it.
		const longest = Math.max( maxWidth, maxHeight );
		if ( longest > this.maxTextureSize ) {

			const scale = this.maxTextureSize / longest;
			maxWidth = Math.round( maxWidth * scale );
			maxHeight = Math.round( maxHeight * scale );

		}

		return { maxWidth: alignBucketWidth( maxWidth, this.maxTextureSize ), maxHeight: Math.max( 1, maxHeight ) };

	}

	createDataArrayTextureFromResult( result ) {

		const textureData = ArrayBuffer.isView( result.data ) ? result.data : new Uint8Array( result.data );

		return this.createDataArrayTextureFromBuffer( textureData, result.width, result.height, result.depth );

	}

	createDataArrayTextureFromBuffer( data, width, height, depth ) {

		const texture = new DataArrayTexture( data, width, height, depth );

		texture.minFilter = LinearFilter;
		texture.magFilter = LinearFilter;
		// glTF's default sampler wrap is REPEAT; array layers are independent (not an atlas),
		// so per-layer repeat is safe and lets tiling UVs (outside [0,1]) tile instead of
		// clamping. MIRRORED_REPEAT / per-texture wrap is a follow-up (not stored per-slot yet).
		texture.wrapS = RepeatWrapping;
		texture.wrapT = RepeatWrapping;
		texture.format = RGBAFormat;
		texture.type = UnsignedByteType;
		texture.needsUpdate = true;
		texture.generateMipmaps = false;

		// Enhanced disposal
		texture.userData = { buffer: data, bufferType: Uint8Array };

		// Nothing reads these pixels once they are on the GPU — a rebuild packs new arrays from the
		// three.js sources — so the CPU copy goes as soon as three.js has uploaded it. Not back to
		// the pool, which would keep it alive; a cache lookup then sees `buffer: null` and rebuilds.
		texture.onUpdate = () => {

			const buffer = texture.userData.buffer;
			if ( ! buffer ) return;
			this.bufferPool.forget( buffer );
			texture.userData.buffer = null;
			texture.image.data = null;

		};

		const originalDispose = texture.dispose.bind( texture );
		texture.dispose = () => {

			if ( texture.userData.buffer ) {

				this.bufferPool.releaseBuffer( texture.userData.buffer, texture.userData.bufferType );
				texture.userData.buffer = null;

			}

			originalDispose();

		};

		return texture;

	}

	// ── KTX2 / DataTexture normalization ────────────────────────────────

	/**
	 * Normalize textures so every entry has a drawable `.image`.
	 * - RGBA CompressedTexture (KTX2 Basis → RGBA): pixel data from mipmaps[0]
	 * - GPU-compressed texture (BC7/ASTC/ETC2): warning (should be pre-decompressed)
	 * - DataTexture (raw RGBA pixels): pixel data from image.data
	 * - Regular texture: passed through as-is
	 *
	 * Bitmap creation is parallelized via Promise.all.
	 */
	async _normalizeTexturesForProcessing( textures ) {

		const normalized = [];
		const bitmapsToClose = [];
		const bitmapJobs = []; // { index, promise }
		// Each conversion copies its pixels on this thread.
		const slice = timeSlicer();

		for ( const tex of textures ) {

			await slice();
			if ( ! tex?.image ) {

				this._reportTextureLayer( normalized.length, 'no image' );
				normalized.push( null );
				continue;

			}

			// RGBA CompressedTexture (KTX2 Basis transcode wraps output as CompressedTexture)
			if ( tex.isCompressedTexture && tex.format === RGBAFormat && tex.mipmaps?.[ 0 ]?.data ) {

				const mip = tex.mipmaps[ 0 ];
				const idx = normalized.length;
				normalized.push( null ); // placeholder — filled after Promise.all
				bitmapJobs.push( { index: idx, flipY: tex.flipY, magFilter: isNearest( tex ) ? tex.magFilter : undefined, promise: _rawPixelsToBitmap( mip.data, mip.width, mip.height ) } );
				continue;

			}

			// True GPU-compressed texture in a mixed group — can't extract pixels on CPU.
			// All-compressed groups are handled by the CompressedArrayTexture path upstream.
			if ( tex.isCompressedTexture ) {

				log.warn( 'GPU-compressed texture in mixed group — using placeholder' );
				normalized.push( null );
				continue;

			}

			// DataTexture with raw pixel array
			if ( tex.image.data && ! ( typeof HTMLImageElement !== 'undefined' && tex.image instanceof HTMLImageElement ) &&
				! ( typeof HTMLCanvasElement !== 'undefined' && tex.image instanceof HTMLCanvasElement ) &&
				! ( typeof ImageBitmap !== 'undefined' && tex.image instanceof ImageBitmap ) ) {

				const idx = normalized.length;
				normalized.push( null );
				const pixels = rgba8Pixels( tex );
				bitmapJobs.push( { index: idx, flipY: tex.flipY, magFilter: isNearest( tex ) ? tex.magFilter : undefined, promise: pixels ? _rawPixelsToBitmap( pixels, tex.image.width, tex.image.height ) : Promise.reject( new Error( 'pixels in a layout the texture arrays cannot take' ) ) } );
				continue;

			}

			normalized.push( tex );

		}

		// Resolve all bitmap conversions in parallel
		if ( bitmapJobs.length > 0 ) {

			const results = await Promise.allSettled( bitmapJobs.map( j => j.promise ) );

			for ( let i = 0; i < bitmapJobs.length; i ++ ) {

				const { index, flipY, magFilter } = bitmapJobs[ i ];
				const result = results[ i ];

				if ( result.status === 'fulfilled' ) {

					const bitmap = result.value;
					bitmapsToClose.push( bitmap );
					normalized[ index ] = { image: bitmap, flipY, magFilter };

				} else {

					this._reportTextureLayer( index, result.reason );

				}

			}

		}

		// Replace any remaining nulls (failed conversions) with a 1x1 white placeholder
		// to preserve array indexing alignment with material texture indices.
		for ( let i = 0; i < normalized.length; i ++ ) {

			if ( normalized[ i ] === null ) {

				const placeholder = new Uint8ClampedArray( [ 255, 255, 255, 255 ] );
				const bitmap = await createImageBitmap( new ImageData( placeholder, 1, 1 ) );
				bitmapsToClose.push( bitmap );
				normalized[ i ] = { image: bitmap, flipY: false };

			}

		}

		return { normalized, bitmapsToClose };

	}

	createFallbackTexture() {

		const data = new Uint8Array( [ 255, 255, 255, 255 ] );
		const texture = new DataArrayTexture( data, 1, 1, 1 );

		texture.minFilter = LinearFilter;
		texture.magFilter = LinearFilter;
		texture.format = RGBAFormat;
		texture.type = UnsignedByteType;
		texture.needsUpdate = true;
		texture.generateMipmaps = false;

		return texture;

	}

	dispose() {

		this.canvasPool.dispose();
		this.bufferPool.dispose();
		this.textureCache.dispose();

	}

}

// ── Helpers ──────────────────────────────────────────────────────────

/** Convert raw RGBA pixel data to an ImageBitmap (zero-copy Uint8ClampedArray view). */
// Async, so a bad layer rejects into its placeholder instead of throwing through the whole bucket.
async function _rawPixelsToBitmap( data, width, height ) {

	// ImageData refuses shared memory (Ptex pages are written into it by workers): those pixels are copied.
	const shared = typeof SharedArrayBuffer !== 'undefined' && data.buffer instanceof SharedArrayBuffer;
	const clamped = shared ? new Uint8ClampedArray( data ) : new Uint8ClampedArray( data.buffer, data.byteOffset, data.byteLength );
	return createImageBitmap( new ImageData( clamped, width, height ), { premultiplyAlpha: 'none' } );

}

/**
 * A data texture's pixels as RGBA8 (the arrays are 8-bit), or null. Float and half-float maps — an archive's EXR, HDR or
 * PFM — clamp to [0, 1]; one channel fills grey. Read as bytes, a float buffer was noise in Node and failed the bucket in
 * the browser.
 */
export function rgba8Pixels( texture ) {

	const image = texture?.image;
	const data = image?.data;
	if ( ! data || ! ( image.width > 0 ) || ! ( image.height > 0 ) ) return null;
	const count = image.width * image.height;
	if ( data instanceof Uint8Array || data instanceof Uint8ClampedArray ) {

		return data.byteLength >= count * 4 ? new Uint8Array( data.buffer, data.byteOffset, count * 4 ) : null;

	}

	const channels = { [ RGBAFormat ]: 4, [ RGFormat ]: 2, [ RedFormat ]: 1 }[ texture.format ] ?? Math.round( data.length / count );
	if ( ! ( channels >= 1 && channels <= 4 ) || data.length < count * channels ) return null;
	const half = texture.type === HalfFloatType;
	const scale = texture.type === UnsignedShortType ? 1 / 65535 : 1;
	const out = new Uint8Array( count * 4 );
	for ( let i = 0; i < count; i ++ ) {

		for ( let c = 0; c < 4; c ++ ) {

			const raw = c < channels ? data[ i * channels + c ] : null;
			const v = raw === null ? ( c === 3 ? 1 : out[ i * 4 ] / 255 ) : ( half ? DataUtils.fromHalfFloat( raw ) : raw * scale );
			out[ i * 4 + c ] = Math.max( 0, Math.min( 255, Math.round( v * 255 ) ) );

		}

	}

	return out;

}

// ── Images read again ────────────────────────────────────────────────

// TextureSource → { read, users, loading, stub }
const rereadable = new WeakMap();
const THUMBNAIL_SIZE = 128;

/**
 * Lets the packer drop `texture`'s pixels once its arrays are built and decode them again with `read()`, which resolves
 * to the image as the loader first made it. Without pixels, `image` is `{ width, height, data: null, thumbnail }`;
 * `resident: false` says it is that already.
 */
export function setImageReader( texture, read, { resident = true } = {} ) {

	const source = texture?.source;
	const image = source?.data;
	if ( ! ( image?.width > 0 && image?.height > 0 ) ) return;
	rereadable.set( source, { read, users: 0, loading: null, stub: resident ? null : Object.assign( image, { thumbnail: null } ) } );

}

function rereadableSources( textures ) {

	const out = new Map();
	for ( const texture of textures ) {

		const entry = texture?.source && rereadable.get( texture.source );
		if ( entry ) out.set( texture.source, entry );

	}

	return out;

}

/** Puts back the pixels of every image in `textures` that was let go; each call is undone by one `releaseImages`. */
export async function holdImages( textures, onError = null ) {

	await Promise.all( [ ...rereadableSources( textures ) ].map( async ( [ source, entry ] ) => {

		entry.users ++;
		if ( source.data !== entry.stub ) return;
		entry.loading ??= entry.read()
			.catch( ( error ) => {

				onError?.( error );
				return { data: new Uint8Array( [ 255, 255, 255, 255 ] ), width: 1, height: 1 };

			} )
			.then( ( image ) => {

				source.data = image;

			} )
			.finally( () => {

				entry.loading = null;

			} );
		await entry.loading;

	} ) );

}

/**
 * `texture`'s image for a packer to transfer, when that packer is its only holder: it would be let go after the pack
 * anyway. The source points at its stub at once, so a later hold reads it again; the packer gives the stub its thumbnail.
 * @returns {{ image: ImageBitmap, stub: Object }|null}
 */
function takeImage( texture ) {

	const source = texture?.source;
	const entry = source && rereadable.get( source );
	const image = source?.data;
	if ( ! entry || entry.users !== 1 || typeof ImageBitmap === 'undefined' || ! ( image instanceof ImageBitmap ) ) return null;

	const stub = entry.stub ??= { width: image.width, height: image.height, data: null, thumbnail: null };
	source.data = stub;
	return { image, stub };

}

// prepareTexturesForWorkerDirect's list → the stubs of the images it took, by the thumbnail id the worker hands back.
const thumbnailStubs = new WeakMap();

function adoptThumbnails( texturesData, thumbnails ) {

	const stubs = thumbnailStubs.get( texturesData );
	for ( const { id, bitmap, premultiplied } of thumbnails ?? [] ) {

		const stub = stubs?.[ id ];
		if ( stub && ! stub.thumbnail ) stub.thumbnail = premultiplied ? bitmap : straightBitmap( bitmap );
		else bitmap.close();

	}

}

export function releaseImages( textures ) {

	for ( const [ source, entry ] of rereadableSources( textures ) ) {

		entry.users = Math.max( 0, entry.users - 1 );
		if ( entry.users > 0 || source.data === entry.stub ) continue;

		const image = source.data;
		const stub = entry.stub ??= { width: image.width, height: image.height, data: null, thumbnail: null };
		source.data = stub;
		if ( typeof image?.close !== 'function' ) continue;
		if ( stub.thumbnail || typeof createImageBitmap !== 'function' ) {

			image.close();
			continue;

		}

		thumbnailQueue.push( [ stub, image ] );
		thumbnailing ??= makeThumbnails();

	}

}

// Each thumbnail is a resize on this thread, and a bucket's would otherwise all start in one task.
const thumbnailQueue = [];
let thumbnailing = null;

async function makeThumbnails() {

	const slice = timeSlicer();
	while ( thumbnailQueue.length > 0 ) {

		await slice();
		const [ stub, image ] = thumbnailQueue.shift();
		if ( stub.thumbnail ) {

			image.close();
			continue;

		}

		thumbnailOf( image )
			.then( ( thumbnail ) => {

				stub.thumbnail = thumbnail;

			}, () => {} )
			.finally( () => image.close() );

	}

	thumbnailing = null;

}

function thumbnailSize( image ) {

	const scale = Math.min( 1, THUMBNAIL_SIZE / Math.max( image.width, image.height ) );
	return { width: Math.max( 1, Math.round( image.width * scale ) ), height: Math.max( 1, Math.round( image.height * scale ) ) };

}

function thumbnailOf( image ) {

	const { width, height } = thumbnailSize( image );
	return resizedBitmap( image, width, height, { resizeQuality: 'medium', premultiplyAlpha: 'none' } ).then( ( bitmap ) => ( resizedPremultiplied( bitmap ) ? bitmap : straightBitmap( bitmap ) ) );

}

// ── Alpha maps ───────────────────────────────────────────────────────

// source → the maps carrying it in their alpha, by map, channel and orientation
const alphaMerges = new WeakMap();

const pixelSize = ( texture ) => {

	const image = texture?.isCompressedTexture ? texture.mipmaps?.[ 0 ] : texture?.image;
	const width = image?.width || image?.naturalWidth, height = image?.height || image?.naturalHeight;
	return width > 0 && height > 0 ? [ width, height ] : null;

};

const readable = ( texture ) => !! pixelSize( texture ) && ( ! texture.isCompressedTexture || ( texture.format === RGBAFormat && !! texture.mipmaps[ 0 ].data ) );

/**
 * `map` (white where there is none) with `source`'s channel (0 red, 1 green) multiplied into its alpha, as three.js
 * reads that channel, placed as `map` is (else as `source`); null where either's pixels cannot be read. Its pixels exist
 * only while it is packed.
 */
export function withAlphaFrom( map, source, channel ) {

	if ( ! readable( source ) || ( map && ! readable( map ) ) ) return null;

	const base = map ?? source;
	const nearest = isNearest( base ), alphaNearest = isNearest( source );
	const key = `${map?.source.uuid}:${channel}:${base.flipY !== false}:${source.flipY !== false}:${base.colorSpace}:${source.colorSpace}:${nearest}:${alphaNearest}`;
	let merges = alphaMerges.get( source.source );
	if ( ! merges ) alphaMerges.set( source.source, merges = new Map() );
	let texture = merges.get( key );
	if ( ! texture ) {

		const [ aw, ah ] = pixelSize( source ), [ cw, ch ] = pixelSize( base );
		const width = Math.max( aw, cw ), height = Math.max( ah, ch );
		texture = new DataTexture( null, width, height );
		texture.name = base.name;
		texture.flipY = base.flipY !== false;
		texture.colorSpace = map ? map.colorSpace : NoColorSpace;
		// Filtered as `base` is, as a decoded image is (a DataTexture starts nearest, read linear).
		texture.magFilter = nearest ? NearestFilter : LinearFilter;
		texture.userData.__rayzeeImage = true;
		setImageReader( texture, () => readWithAlpha( map, source, channel, width, height ), { resident: false } );
		merges.set( key, texture );

	}

	for ( const field of [ 'offset', 'repeat', 'center', 'matrix' ] ) texture[ field ].copy( base[ field ] );
	texture.rotation = base.rotation;
	texture.matrixAutoUpdate = base.matrixAutoUpdate;
	texture.wrapS = base.wrapS;
	texture.wrapT = base.wrapT;
	texture.channel = base.channel;
	return texture;

}

async function readWithAlpha( map, source, channel, width, height ) {

	const textures = map ? [ map, source ] : [ source ];
	let failure = null;
	await holdImages( textures, ( error ) => ( failure ??= error ) );
	try {

		if ( failure ) throw failure;
		const color = map && await rgba8Of( map ), alpha = await rgba8Of( source );
		if ( ! alpha || ( map && ! color ) ) throw new Error( `"${map?.name || source.name}": its pixels could not be read` );

		const out = new Uint8Array( width * height * 4 );
		// Each brought to the larger size as it is sampled: a nearest map's texels kept whole.
		if ( color ) resampleRGBA8( { ...color, nearest: isNearest( map ) }, out, 0, width, height );
		else out.fill( 255 );
		const from = new Uint8Array( width * height * 4 );
		const flipped = !! map && ( map.flipY !== false ) !== ( source.flipY !== false );
		resampleRGBA8( { ...alpha, flipY: flipped, nearest: isNearest( source ) }, from, 0, width, height );
		const curve = source.colorSpace === SRGBColorSpace ? srgbBytesToLinear() : null;
		for ( let i = 3; i < out.length; i += 4 ) {

			const v = from[ i - 3 + channel ];
			out[ i ] = Math.round( out[ i ] * ( curve ? curve[ v ] : v ) / 255 );

		}

		return { data: out, width, height };

	} finally {

		releaseImages( textures );

	}

}

// A map's pixels as RGBA8, rows as stored: data as it is, a drawable unpremultiplied where its bitmap allows.
async function rgba8Of( texture ) {

	const [ width, height ] = pixelSize( texture );
	const data = texture.isCompressedTexture ? texture.mipmaps[ 0 ].data : rgba8Pixels( texture );
	if ( data ) return { data, width, height, flipY: false };

	const image = typeof createImageBitmap === 'function' && ! readsStraight( texture.image ) && await readsExactly()
		? straightBitmap( await createImageBitmap( texture.image, { premultiplyAlpha: 'none' } ) )
		: texture.image;
	try {

		const read = await drawablePixelsExact( image, width, height );
		return read && { data: new Uint8Array( read.buffer, read.byteOffset, read.byteLength ), width, height, flipY: false };

	} finally {

		if ( image !== texture.image ) image.close();

	}

}

let srgbCurve = null;

function srgbBytesToLinear() {

	return srgbCurve ??= Uint8Array.from( { length: 256 }, ( _, i ) => {

		const c = i / 255;
		return Math.round( 255 * ( c <= 0.04045 ? c / 12.92 : ( ( c + 0.055 ) / 1.055 ) ** 2.4 ) );

	} );

}

// SceneProcessor's material textures: each function takes the processor first.

const sceneLog = createLogger( 'scene' );

// The per-type texture lists an extraction hands over (GeometryExtractor.getExtractedData).
const TEXTURE_LISTS = Object.freeze( [
	'maps', 'normalMaps', 'bumpMaps', 'roughnessMaps', 'metalnessMaps', 'emissiveMaps', 'displacementMaps',
	'anisotropyMaps', 'transmissionMaps', 'clearcoatMaps', 'clearcoatRoughnessMaps', 'clearcoatNormalMaps', 'sheenColorMaps',
	'sheenRoughnessMaps', 'iridescenceMaps', 'iridescenceThicknessMaps', 'specularIntensityMaps', 'specularColorMaps',
	'diffuseTransmissionMaps', 'diffuseTransmissionColorMaps', 'diffuseRoughnessMaps',
] );

export function setMaxTextureSize( processor, size ) {

	processor.config.maxTextureSize = size;
	return processor.textureCreator?.setMaxTextureSize( size );

}

/**
 * Create material textures and emissive data concurrently with BVH.
 * Only depends on GeometryExtractor output, NOT on BVH.
 */
export async function createMaterialTextures( processor ) {

	processor._log( 'Creating material textures (parallel with BVH)' );

	try {

		// Group the extractor's per-type arrays into consolidated colorSpace×size-bucket
		// pools, and rewrite each material's per-map index to the packed (bucket, layer)
		// form. Must run BEFORE createMaterialRawData (which reads mat.map etc.).
		const { srgbLists, linearLists, remap } = processor._bucketTextures();
		remapMaterialTextureIndices( processor, remap );

		// Material raw data for storage buffers (sync, ~1-5ms) — now holds packed indices.
		if ( processor.materials?.length ) {

			processor.materialData = processor.textureCreator.createMaterialRawData( processor.materials );

		}

		// One DataArrayTexture per non-empty bucket. The sRGB pool (albedo + emissive — both
		// authored in sRGB per glTF) carries SRGBColorSpace so the GPU decodes sRGB→linear
		// before lighting; the linear pool (normal/roughness/metalness/bump/displacement —
		// data textures) stays linear. Applied consistently across load AND rebuildMaterials
		// (the prior model-load path omitted this, leaving albedo un-decoded / too bright).
		const buildBucket = ( list, srgb ) => list.length === 0
			? Promise.resolve( null )
			: processor.textureCreator.createTexturesToDataTexture( list, { srgbPool: srgb } ).then( tex => {

				if ( tex && srgb ) tex.colorSpace = SRGBColorSpace;
				return tex;

			} );

		const [ srgbTextures, linearTextures ] = await Promise.all( [
			Promise.all( srgbLists.map( list => buildBucket( list, true ) ) ),
			Promise.all( linearLists.map( list => buildBucket( list, false ) ) ),
		] );

		processor.srgbBucketTextures = srgbTextures;
		processor.linearBucketTextures = linearTextures;

		processor._log( 'Material textures complete', {
			materialData: !! processor.materialData,
			srgbBuckets: srgbTextures.map( t => ( t ? `${t.image.width}x${t.image.height}x${t.image.depth}` : '-' ) ).join( ',' ),
			linearBuckets: linearTextures.map( t => ( t ? `${t.image.width}x${t.image.height}x${t.image.depth}` : '-' ) ).join( ',' ),
		} );

	} catch ( error ) {

		sceneLog.error( 'texture creation failed:', error );
		throw error;

	}

}

/**
 * Group the extractor's seven per-type texture arrays into two consolidated colorSpace
 * pools (sRGB: albedo+emissive; linear: normal/bump/roughness/metalness/displacement),
 * each split into at most MATERIAL_BUCKET_COUNT buckets whose shapes are planned from the
 * pool's own texture dimensions. Textures are deduped across types within a (pool, bucket)
 * so a shared image (e.g. ORM) costs one layer.
 * @returns {{ srgbLists: Array<Array>, linearLists: Array<Array>, remap: Object }}
 *          bucket lists + per-type remap arrays (old per-type layer → packed bucket index).
 */
export function bucketTextures( processor ) {

	const cap = processor.config.maxTextureSize;
	const K = TEXTURE_CONSTANTS.MATERIAL_BUCKET_COUNT;
	const STRIDE = TEXTURE_CONSTANTS.BUCKET_LAYER_STRIDE;

	const poolSizes = ( types ) => {

		const seen = new Set();
		const sizes = [];

		for ( const arr of types ) {

			for ( const tex of arr || [] ) {

				if ( ! tex?.image ) continue;
				const uuid = tex.source?.uuid ?? tex.uuid;
				if ( seen.has( uuid ) ) continue;
				seen.add( uuid );
				sizes.push( { width: tex.image.width, height: tex.image.height } );

			}

		}

		return sizes;

	};

	const srgbTypes = [ processor.maps, processor.emissiveMaps, processor.sheenColorMaps, processor.specularColorMaps, processor.diffuseTransmissionColorMaps ];
	const linearTypes = [
		processor.normalMaps, processor.bumpMaps, processor.roughnessMaps, processor.metalnessMaps, processor.displacementMaps,
		processor.anisotropyMaps, processor.transmissionMaps, processor.clearcoatMaps, processor.clearcoatRoughnessMaps, processor.clearcoatNormalMaps,
		processor.sheenRoughnessMaps, processor.iridescenceMaps, processor.iridescenceThicknessMaps, processor.specularIntensityMaps,
		processor.diffuseTransmissionMaps, processor.diffuseRoughnessMaps,
	];

	const srgbShapes = planTextureBuckets( poolSizes( srgbTypes ), cap, K );
	const linearShapes = planTextureBuckets( poolSizes( linearTypes ), cap, K );
	processor._srgbBucketShapes = srgbShapes;
	processor._linearBucketShapes = linearShapes;

	// Always K-length even when the plan needs fewer shapes: downstream nodes are built
	// per MATERIAL_BUCKET_COUNT and a short array would leave stale bindings behind.
	const srgbLists = Array.from( { length: K }, () => [] );
	const linearLists = Array.from( { length: K }, () => [] );
	const srgbDedup = Array.from( { length: K }, () => new Map() );
	const linearDedup = Array.from( { length: K }, () => new Map() );

	// Persistent uuid → packed maps so runtime material edits (updateMaterial) can re-pack
	// a texture's index against the CURRENT bucket layout instead of the stale per-type index.
	processor._srgbTexPacked = new Map();
	processor._linearTexPacked = new Map();

	let bucketOverflowReported = false;
	let undecodedReported = false;

	// Assign one texture to its (bucket, layer) within a pool; dedup by source uuid.
	const assign = ( tex, lists, dedup, flat, shapes ) => {

		if ( ! tex ) return - 1;

		// A map whose image has not landed yet is indistinguishable here from no map at
		// all, and the material would render untextured with nothing in the log.
		if ( ! tex.image ) {

			if ( ! undecodedReported ) processor.config.issues?.record(
				ISSUE_CODES.TEXTURE_BUILD_FAILED,
				'a material map had not finished decoding when the scene was packed; it renders untextured',
				{ texture: tex.name || tex.source?.uuid || tex.uuid }
			);
			undecodedReported = true;
			return - 1;

		}

		const bucket = getTextureBucketId( tex.image.width, tex.image.height, shapes );
		const uuid = tex.source?.uuid ?? tex.uuid;
		const seen = dedup[ bucket ].get( uuid );
		if ( seen !== undefined ) return packTextureIndex( bucket, seen );
		if ( lists[ bucket ].length >= STRIDE ) {

			sceneLog.warn( `texture bucket ${bucket} full (${STRIDE}); dropping a map` );
			if ( ! bucketOverflowReported ) processor.config.issues?.record(
				ISSUE_CODES.TEXTURE_LIMIT_EXCEEDED,
				`texture bucket ${bucket} full (${STRIDE} layers); the rest render untextured`,
				{ bucket, limit: STRIDE }
			);
			bucketOverflowReported = true;
			return - 1;

		}

		lists[ bucket ].push( tex );
		const layer = lists[ bucket ].length - 1;
		dedup[ bucket ].set( uuid, layer );
		const packed = packTextureIndex( bucket, layer );
		flat.set( uuid, packed );
		return packed;

	};

	// Per-type arrays hold unique textures indexed by the layer the extractor assigned
	// (= array position), so remap[type][oldLayer] = packed index.
	const remapType = ( arr, lists, dedup, flat, shapes ) => ( arr || [] ).map( tex => assign( tex, lists, dedup, flat, shapes ) );

	const remap = {
		albedo: remapType( processor.maps, srgbLists, srgbDedup, processor._srgbTexPacked, srgbShapes ),
		emissive: remapType( processor.emissiveMaps, srgbLists, srgbDedup, processor._srgbTexPacked, srgbShapes ),
		normal: remapType( processor.normalMaps, linearLists, linearDedup, processor._linearTexPacked, linearShapes ),
		bump: remapType( processor.bumpMaps, linearLists, linearDedup, processor._linearTexPacked, linearShapes ),
		roughness: remapType( processor.roughnessMaps, linearLists, linearDedup, processor._linearTexPacked, linearShapes ),
		metalness: remapType( processor.metalnessMaps, linearLists, linearDedup, processor._linearTexPacked, linearShapes ),
		displacement: remapType( processor.displacementMaps, linearLists, linearDedup, processor._linearTexPacked, linearShapes ),
		anisotropy: remapType( processor.anisotropyMaps, linearLists, linearDedup, processor._linearTexPacked, linearShapes ),
		// Extension maps — data maps → linear pool; color maps (sheenColor, specularColor) → sRGB pool.
		transmission: remapType( processor.transmissionMaps, linearLists, linearDedup, processor._linearTexPacked, linearShapes ),
		clearcoat: remapType( processor.clearcoatMaps, linearLists, linearDedup, processor._linearTexPacked, linearShapes ),
		clearcoatRoughness: remapType( processor.clearcoatRoughnessMaps, linearLists, linearDedup, processor._linearTexPacked, linearShapes ),
		clearcoatNormal: remapType( processor.clearcoatNormalMaps, linearLists, linearDedup, processor._linearTexPacked, linearShapes ),
		sheenColor: remapType( processor.sheenColorMaps, srgbLists, srgbDedup, processor._srgbTexPacked, srgbShapes ),
		sheenRoughness: remapType( processor.sheenRoughnessMaps, linearLists, linearDedup, processor._linearTexPacked, linearShapes ),
		iridescence: remapType( processor.iridescenceMaps, linearLists, linearDedup, processor._linearTexPacked, linearShapes ),
		iridescenceThickness: remapType( processor.iridescenceThicknessMaps, linearLists, linearDedup, processor._linearTexPacked, linearShapes ),
		specularIntensity: remapType( processor.specularIntensityMaps, linearLists, linearDedup, processor._linearTexPacked, linearShapes ),
		specularColor: remapType( processor.specularColorMaps, srgbLists, srgbDedup, processor._srgbTexPacked, srgbShapes ),
		diffuseTransmission: remapType( processor.diffuseTransmissionMaps, linearLists, linearDedup, processor._linearTexPacked, linearShapes ),
		diffuseTransmissionColor: remapType( processor.diffuseTransmissionColorMaps, srgbLists, srgbDedup, processor._srgbTexPacked, srgbShapes ),
		diffuseRoughness: remapType( processor.diffuseRoughnessMaps, linearLists, linearDedup, processor._linearTexPacked, linearShapes ),
	};

	return { srgbLists, linearLists, remap };

}

/**
 * Rewrite each material's per-map index from the extractor's per-type layer to the
 * packed (bucket, layer) index. Idempotency is NOT guaranteed — call exactly once per
 * extraction (materials are freshly extracted on each process/rebuild).
 */
function remapMaterialTextureIndices( processor, remap ) {

	const fix = ( v, table ) => ( v >= 0 && v < table.length ? table[ v ] : - 1 );
	for ( const mat of processor.materials ) {

		mat.map = fix( mat.map, remap.albedo );
		mat.emissiveMap = fix( mat.emissiveMap, remap.emissive );
		mat.normalMap = fix( mat.normalMap, remap.normal );
		mat.bumpMap = fix( mat.bumpMap, remap.bump );
		mat.roughnessMap = fix( mat.roughnessMap, remap.roughness );
		mat.metalnessMap = fix( mat.metalnessMap, remap.metalness );
		mat.displacementMap = fix( mat.displacementMap, remap.displacement );
		mat.anisotropyMap = fix( mat.anisotropyMap, remap.anisotropy );
		mat.transmissionMap = fix( mat.transmissionMap, remap.transmission );
		mat.clearcoatMap = fix( mat.clearcoatMap, remap.clearcoat );
		mat.clearcoatRoughnessMap = fix( mat.clearcoatRoughnessMap, remap.clearcoatRoughness );
		mat.clearcoatNormalMap = fix( mat.clearcoatNormalMap, remap.clearcoatNormal );
		mat.sheenColorMap = fix( mat.sheenColorMap, remap.sheenColor );
		mat.sheenRoughnessMap = fix( mat.sheenRoughnessMap, remap.sheenRoughness );
		mat.iridescenceMap = fix( mat.iridescenceMap, remap.iridescence );
		mat.iridescenceThicknessMap = fix( mat.iridescenceThicknessMap, remap.iridescenceThickness );
		mat.specularIntensityMap = fix( mat.specularIntensityMap, remap.specularIntensity );
		mat.specularColorMap = fix( mat.specularColorMap, remap.specularColor );
		mat.diffuseTransmissionMap = fix( mat.diffuseTransmissionMap, remap.diffuseTransmission );
		mat.diffuseTransmissionColorMap = fix( mat.diffuseTransmissionColorMap, remap.diffuseTransmissionColor );
		mat.diffuseRoughnessMap = fix( mat.diffuseRoughnessMap, remap.diffuseRoughness );

	}

}

/**
 * Dispose of texture resources
 */
export function disposeTextures( processor ) {

	processor._disposeBucketTextures();

}

/**
 * Dispose the consolidated bucket arrays (srgb/linear), each an Array<K> of
 * DataArrayTexture | null.
 */
export function disposeBucketTextures( processor ) {

	for ( const prop of [ 'srgbBucketTextures', 'linearBucketTextures' ] ) {

		const arr = processor[ prop ];
		if ( ! arr ) continue;
		for ( const tex of arr ) {

			if ( tex && typeof tex.dispose === 'function' ) {

				try {

					tex.dispose();

				} catch ( error ) {

					sceneLog.warn( `error disposing ${prop}:`, error );

				}

			}

		}

		processor[ prop ] = null;

	}

}

export async function rebuildMaterials( processor, object ) {

	if ( processor.isProcessing ) {

		throw new Error( "Already processing. Cannot rebuild materials during processing." );

	}

	processor._log( 'Rebuilding materials and textures' );
	const startTime = performance.now();

	try {

		// Set processing flag to prevent concurrent operations
		processor.isProcessing = true;

		// Extract only material-related data from the scene (skip geometry extraction)
		const extractedData = processor.geometryExtractor.extractMaterialsOnly( object );

		// The old arrays may still be the ones bound: whoever swaps the new ones in frees them.
		processor.srgbBucketTextures = processor.linearBucketTextures = null;
		processor.textureCreator.textureCache = new TextureCache();

		// Update material arrays (but keep existing triangle data)
		processor.materials = extractedData.materials;
		processor.meshes = extractedData.meshes; // Update mesh data
		processor._adoptTextureLists( extractedData );

		// Bucket textures, remap material indices, regenerate raw material data, and
		// build the consolidated bucket arrays — same path as the initial build.
		await processor._createMaterialTextures();

		const duration = performance.now() - startTime;
		processor._log( `Material rebuild complete (${duration.toFixed( 2 )}ms)`, {
			materials: processor.materials.length,
			textures: processor.maps.length
		} );

		return processor;

	} catch ( error ) {

		sceneLog.error( 'material rebuild failed:', error );
		throw error;

	} finally {

		// Always clear processing flag
		processor.isProcessing = false;

	}

}

/** The extraction's material indices point into these lists, so every one is taken from it. */
export function adoptTextureLists( processor, extractedData ) {

	for ( const name of TEXTURE_LISTS ) processor[ name ] = extractedData[ name ] ?? [];

}

