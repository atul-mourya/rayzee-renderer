// SceneProcessor.js - Processes scene geometry into GPU-ready data (BVH, textures, materials)
import { BVHBuilder, bvhCore } from '../bvh/BVHBuilder.js';
import { buildBVHParallel, shouldUseParallelBuild, bvhCoreReady } from '../bvh/ParallelBVHBuilder.js';
import { TLASBuilder } from '../bvh/TLASBuilder.js';
import { InstanceTable, IN_PLACE } from './InstanceTable.js';
import { ChunkedRecords, SHARED_MEMORY_AVAILABLE, setChunkObserver, DEFAULT_CHUNK_BYTES } from '../memory/ChunkedRecords.js';
import {
	MemoryLedger, estimateSceneBytes, spillingPeakBytes, probeAddressSpace, isOutOfMemory,
	PREFLIGHT_MIN_BYTES, PREFLIGHT_SAFETY, SAFE_SCENE_BYTES, MAX_SCENE_BYTES,
} from '../memory/HostMemory.js';
import { TextureCreator } from '../materials/TextureCreator.js';
import { GeometryExtractor, geometryBytesOf, usesTextureCoordinates } from './GeometryExtractor.js';
import { EmissiveTriangleBuilder } from '../lights/EmissiveTriangleBuilder.js';
import { BuildTimer } from './BuildTimer.js';
import { createLogger, fmt, workerLogLevel } from '../Logger.js';
import { TRIANGLE_DATA_LAYOUT, TRI_MATERIAL_MASK, BVH_FOLDED_FIRST_LIMIT, assertBVHIndexFits, RECORD_VEC4 } from './BufferLayout.js';
import { TEXTURE_CONSTANTS } from '../materials/TextureBuckets.js';
import { ISSUE_CODES } from '../EngineIssues.js';
import { readNodesInto, restoreBLASes, storeBLASes } from '../storage/BLASCache.js';
import { SCENE_CACHE_MIN_BUILD_MS } from '../storage/StorageAreas.js';
import { SpillStore } from '../storage/SpillStore.js';
import { GeometrySpill } from '../storage/GeometrySpill.js';
import { partitionRange, joinPieces } from '../bvh/SplitBLAS.js';
import { rebaseNodes } from '../bvh/BVHLeafFold.js';
import { vertexColorsOf } from './VertexColors.js';
import BVHWorker from '../bvh/BVHWorker.js?worker&inline';
import TLASWorker from '../bvh/TLASWorker.js?worker&inline';
import { createWorker, hardwareThreads, nextTask, timeSlicer } from '../Platform.js';
import { meshSource, refitBVH, placementOf, refitBLASes, updateMeshTransforms, withGroupSiblings, writeCopyRecord, takeMoveRanges, takeMovedRecordRanges, computeTLASDirtyRange, computeBLASDirtyRanges, updateMeshTrianglePositions, patchMeshSmoothNormals, refitTLAS, scheduleBackgroundRebuild, swapBLAS, cancelBackgroundRebuilds } from './SceneRefit.js';
import { needsSpill, spillToDisk, ensureResident, ensureGeometryResident, ensureMovable, spillTLAS, spillOrderMaps, spillAfterLoad, respill, whenTLASEditable, needsPageInForMove, disposeMatrixSpill, restoreGeometry, disposeGeometrySpill, disposeSpill } from '../memory/SceneSpill.js';
import { updateLoading } from '../EngineEvents.js';
import { setMaxTextureSize, createMaterialTextures, bucketTextures, disposeTextures, disposeBucketTextures, rebuildMaterials, adoptTextureLists } from '../materials/TextureCreator.js';

// Under this the TLAS build is a few ms; the worker round trip would cost more than it saves.
const TLAS_WORKER_MIN_ENTRIES = 50_000;
// Per-copy passes run in slices this long, with a turn for the page between them when one is due.
const SLICE_RECORDS = 1 << 16;

// Meshes past this build across every core, one at a time.
const LARGE_MESH_TRIANGLES = 200000;
// Past this a mesh is built as spatial pieces of at most SPLIT_PIECE_TRIANGLES, joined into one BLAS.
const SPLIT_MESH_TRIANGLES = 2_000_000;
const SPLIT_PIECE_TRIANGLES = 1 << 19;
const SPLIT_WORKERS = 8;
// A piece's build in its worker: its records if copied, the core's references and nodes, the JS tree and its flat form.
const SPLIT_PIECE_BUILD_BYTES = 200;
// Past this many stored triangles, small leaves are folded into their parents: the BVH halves,
// at up to 4 % of traversal time, so only a scene whose BVH nears 2 GB pays it.
const FOLD_LEAVES_TRIANGLES = 40_000_000;
// Past this many TLAS entries the TLAS is built over copy clusters (BufferLayout CLUSTER_LEAF): 128 → ~80 B a copy on the
// GPU, and a quarter of the TLAS build's memory. Below it the old leaves stay, and with them the old code.
const CLUSTER_MIN_ENTRIES = 1_000_000;
// A streamed build's extraction waits while more triangle records than this are in memory.
const STREAM_RESIDENT_BYTES = 1024 ** 3;
// The streaming extractor's pause step (extractStreaming's yieldEvery).
const STREAM_YIELD_TRIANGLES = 1 << 20;
// Less three.js geometry than this comes back at the end of a spilling build: left on disk it costs picking and the
// selection outline, and 24155522.glb's 140 MB was not worth that.
const GEOMETRY_ON_DISK_BYTES = 1024 ** 3;
// Extraction waits while more three.js geometry than this is queued for disk.
const GEOMETRY_QUEUE_BYTES = 256 * 1024 * 1024;
// Tries a BLAS build gets when it runs out of memory, each with one fewer worker at once.
const BLAS_RETRIES = 3;

const log = createLogger( 'scene' );

// A BLAS's nodes: one array, or a split mesh's parts in order — never one array that large.
const nodeParts = nodes => ( Array.isArray( nodes ) ? nodes : [ nodes ] );
const nodeBytes = nodes => nodeParts( nodes ).reduce( ( sum, part ) => sum + part.byteLength, 0 );
const READ_PART_BYTES = 64 * 1024 * 1024;

async function writeNodes( store, at, nodes ) {

	for ( const part of nodeParts( nodes ) ) {

		await store.writeAt( at, part );
		at += part.byteLength;

	}

}

function largestMeshTriangles( object ) {

	let largest = 0;
	object.traverse( node => {

		const g = node.isMesh ? node.geometry : null;
		if ( g ) largest = Math.max( largest, Math.ceil( ( g.index ? g.index.count : ( g.attributes.position?.count ?? 0 ) ) / 3 ) );

	} );
	return largest;

}

/**
 * SceneProcessor - Processes scene geometry into GPU-ready data:
 * BVH acceleration, texture atlas, material buffers.
 */
export class SceneProcessor {

	/**
     * Create a new SceneProcessor
     * @param {Object} options - Configuration options
     * @param {boolean} [options.useWorkers=true] - Use worker threads when available
     * @param {number} [options.bvhDepth=30] - Maximum BVH tree depth
     * @param {number} [options.maxLeafSize=4] - Maximum triangles per BVH leaf
     * @param {boolean} [options.verbose=false] - Enable verbose logging
     * @param {boolean} [options.useFloat32Array=true] - Use Float32Array for triangle data
     * @param {string} [options.textureQuality='adaptive'] - Texture quality mode
     * @param {boolean} [options.enableTextureCache=true] - Enable texture caching
     * @param {import('../EngineIssues.js').IssueLog} [options.issues] - forwarded to TextureCreator
     * @param {number} [options.maxSceneBytes] - refuse a scene estimated above this many CPU
     *   bytes. Defaults to {@link MAX_SCENE_BYTES}; past it the renderer process dies rather
     *   than throwing, so there is nothing to catch. Raise it to try a bigger scene anyway.
     */
	constructor( options = {} ) {

		// Configuration options with defaults
		this.config = {
			useWorkers: true, // Enable workers by default for peak performance
			bvhDepth: 30,
			maxLeafSize: 4,
			verbose: false,
			useFloat32Array: true,
			textureQuality: 'adaptive', // 'low', 'medium', 'high', 'adaptive'
			maxTextureSize: TEXTURE_CONSTANTS.DEFAULT_MAX_TEXTURE_SIZE, // longest-edge cap for material textures
			enableTextureCache: true,
			maxConcurrentTextureTasks: Math.min( hardwareThreads(), 6 ),
			maxSceneBytes: MAX_SCENE_BYTES,
			// Store the per-mesh BVHs of a scene whose build took at least this long (needs a sceneKey).
			sceneCache: true,
			sceneCacheMinBuildMs: SCENE_CACHE_MIN_BUILD_MS,
			...options
		};

		// Initialize geometry data containers
		this.triangleData = null; // uint lanes; this.triangleFloats views the same memory
		this.triangleFloats = null;
		this.triangleCount = 0; // Number of triangles
		this.materials = [];
		this.maps = [];
		this.normalMaps = [];
		this.bumpMaps = [];
		this.roughnessMaps = [];
		this.metalnessMaps = [];
		this.emissiveMaps = [];
		this.displacementMaps = [];
		this.anisotropyMaps = [];
		this.transmissionMaps = [];
		this.clearcoatMaps = [];
		this.clearcoatRoughnessMaps = [];
		this.clearcoatNormalMaps = [];
		this.sheenColorMaps = [];
		this.sheenRoughnessMaps = [];
		this.iridescenceMaps = [];
		this.iridescenceThicknessMaps = [];
		this.specularIntensityMaps = [];
		this.specularColorMaps = [];
		this.diffuseTransmissionMaps = [];
		this.diffuseTransmissionColorMaps = [];
		this.diffuseRoughnessMaps = [];
		this.directionalLights = [];
		this.cameras = [];
		this.spheres = [];
		this.bvhRoot = null;

		// Raw data for storage buffers
		this.bvh = null;
		this.bvhData = null;
		this.bvhIndexChunks = null;
		this.bvhIndex = null;
		this.materialData = null;

		// Two-level BVH (TLAS/BLAS) support
		this.instanceTable = null; // Per-mesh BLAS metadata
		this._refitWorker = null;
		this._refitSharedBuffers = null; // SharedArrayBuffer refs for zero-copy refit
		this._pendingRebuilds = new Map(); // placement → worker
		this._waitingRebuilds = new Map(); // placement → { due, onSwap }
		this._rebuildTimer = null;
		this._triangleVersions = new Map(); // placement → refits written, so a rebuild of older triangles is dropped

		// Initialize texture references.
		// Material maps are packed into consolidated size-bucketed arrays (see _bucketTextures):
		//   srgbBucketTextures[K]  — albedo + emissive  (SRGBColorSpace)
		//   linearBucketTextures[K] — normal/bump/roughness/metalness/displacement
		// A material's per-map index encodes (bucket, layer) via packTextureIndex.
		this.srgbBucketTextures = null;
		this.linearBucketTextures = null;
		this.emissiveTriangleData = null;
		this.emissiveTriangleCount = 0;
		this.lightBVHNodeData = null;
		this.lightBVHNodeCount = 0;
		this.emissiveBitTrailMap = null;

		// Initialize processing components
		this._initProcessors();

		// Processing state
		this.isProcessing = false;
		this.processingStage = null;

		// What the build spent, by phase, and what the preflight expected it to spend.
		this.memory = new MemoryLedger();
		this.memoryPreflight = null;

		// Performance tracking
		this.performanceMetrics = {
			textureCreationTime: 0,
			geometryExtractionTime: 0,
			bvhBuildTime: 0,
			blasBuildTime: 0,
			// Summed per-mesh build time reported by the workers. Divided by blasBuildTime it
			// gives how many workers were actually busy — a health signal, not a cost.
			blasWorkerTime: 0,
			tlasBuildTime: 0,
			bvhAssembleTime: 0,
			totalProcessingTime: 0
		};

	}

	/**
	 * Set the max material-texture dimension applied on the next scene build.
	 * @param {number} size - Longest-edge cap (clamped to the hardware ceiling).
	 */
	setMaxTextureSize( size ) {

		return setMaxTextureSize( this, size );

	}

	/**
     * Initialize processing components with configuration
     * @private
     */
	_initProcessors() {

		// Create and configure geometry extractor
		this.geometryExtractor = new GeometryExtractor( { issues: this.config.issues } );

		// Create and configure BVH builder
		this.bvhBuilder = new BVHBuilder();
		this.bvhBuilder.maxLeafSize = this.config.maxLeafSize;

		// Create and configure texture creator
		this.textureCreator = new TextureCreator( { maxTextureSize: this.config.maxTextureSize, issues: this.config.issues, layerSink: this.config.layerSink } );
		// The optimized TextureCreator will auto-detect capabilities and select optimal methods

		// Create emissive triangle builder for direct lighting
		this.emissiveTriangleBuilder = new EmissiveTriangleBuilder();

		// Create TLAS builder for two-level BVH
		this.tlasBuilder = new TLASBuilder();
		this._tlasWorker = null;
		this._tlasWorkerFailed = false;

	}

	/**
     * Log message if verbose mode is enabled
     * @private
     */
	_log( message, data ) {

		// Visibility is the log level's job now; config.verbose no longer gates this.
		if ( data !== undefined ) log.debug( message, data );
		else log.debug( message );

	}

	/** Whether a scene built in memory would pass SAFE_SCENE_BYTES, so `memorySpill: 'auto'` builds it through disk. */
	needsSpill( object ) {

		return needsSpill( this, object );

	}

	/** Whether the current scene goes to disk: built to spill (see {@link buildBVH}'s `progressive`) and over a chunk. */
	get spilling() {

		return !! this._progressive && ( this.triangles?.chunks?.length ?? 0 ) > 1;

	}

	/**
	 * Price the scene before the build starts spending, and say so if it is over what a healthy
	 * session can place.
	 *
	 * Estimate only — no allocation. Probing the whole scene up front was measurably worse than
	 * not checking: the probe's peak lands on top of the parse's, and a 9 GB probe taken while
	 * the parser still held 3.6 GB doubled a 40M load from 135 s to 268 s. The allocation test
	 * belongs at the step that actually runs out, which is
	 * {@link SceneProcessor#_checkAssemblyHeadroom}.
	 *
	 * The geometry figure reads before `_compressAttributes` halves normals and colours, so it
	 * runs ~7% high on a typical scene. That direction is the safe one.
	 * @private
	 */
	_preflightMemory( object ) {

		const maxBytes = this.config.maxSceneBytes ?? MAX_SCENE_BYTES;
		const survey = this.geometryExtractor.surveyScene( object );
		const estimate = estimateSceneBytes( survey );
		// Streamed, the records held are the cap plus what lands between two pauses (a million triangles and a mesh), or
		// the largest mesh's, which waits for the rest to go, beside the chunk being filled; then its build's scratch
		// (44 B a triangle in the parallel builder, or a piece per split worker). The peak is one phase.
		if ( this._streaming ) {

			const largest = largestMeshTriangles( object ), record = TRIANGLE_DATA_LAYOUT.FLOATS_PER_TRIANGLE * 4;
			const held = Math.max( STREAM_RESIDENT_BYTES + ( STREAM_YIELD_TRIANGLES + Math.min( largest, STREAM_YIELD_TRIANGLES ) ) * record, largest * record + DEFAULT_CHUNK_BYTES );
			const scratch = largest > SPLIT_MESH_TRIANGLES
				? Math.min( Math.ceil( largest / SPLIT_PIECE_TRIANGLES ), SPLIT_WORKERS ) * SPLIT_PIECE_TRIANGLES * SPLIT_PIECE_BUILD_BYTES
				: largest * 44;
			const resident = held + scratch;
			estimate.total = spillingPeakBytes( estimate, survey.placements, Math.min( estimate.triangles, resident ) );

		} else if ( this._progressive ) {

			// Spilled as it is built, the BVH is never resident as a whole.
			estimate.total -= estimate.bvh;

		}

		const report = {
			...survey, estimate,
			safeBytes: SAFE_SCENE_BYTES, maxBytes,
			fits: estimate.total <= SAFE_SCENE_BYTES,
		};
		this.memoryPreflight = report;

		if ( estimate.total < PREFLIGHT_MIN_BYTES ) return report;

		log.debug( fmt.list( [
			`memory preflight: ${fmt.mb( estimate.total )} estimated`,
			`triangles ${fmt.mb( estimate.triangles )} · bvh ${fmt.mb( estimate.bvh )} · geometry ${fmt.mb( estimate.geometry )}`,
			`${fmt.n( survey.triangles )} tris · ${fmt.n( survey.placements )} placements`,
		] ) );

		// Past the hard line the renderer process dies rather than throwing, so there is nothing
		// to catch and nothing to degrade to. Refusing with a reason is the only useful answer.
		if ( estimate.total > maxBytes ) {

			const message = `Scene needs about ${fmt.mb( estimate.total )} of CPU memory, past the ${fmt.mb( maxBytes )} `
				+ 'a browser tab can hold — loading it would crash the tab rather than fail. '
				+ `Reduce the scene (it has ${fmt.n( survey.triangles )} triangles), or raise maxSceneBytes to try anyway.`;

			this.config.issues?.record(
				ISSUE_CODES.SCENE_MEMORY_BUDGET, message, { ...survey, estimate, maxBytes }
			);
			throw new Error( message );

		}

		if ( ! report.fits ) {

			this.config.issues?.warn(
				ISSUE_CODES.SCENE_MEMORY_BUDGET,
				`Scene needs about ${fmt.mb( estimate.total )} of CPU memory, above the ${fmt.mb( SAFE_SCENE_BYTES )} a fresh browser `
					+ 'session can usually place. It may still load, but a long-running session will probably fail during BVH assembly; '
					+ 'restarting the browser recovers the address space.',
				{ ...survey, estimate, safeBytes: SAFE_SCENE_BYTES }
			);

		}

		return report;

	}

	/**
	 * Test the one allocation that has failed every time: the combined BVH.
	 *
	 * By this point the archive and the parser's scratch are gone and the BLASes are about to be
	 * handed over chunk by chunk, so the probe is small (the BVH's own size plus headroom, ~2 GB
	 * at 40M rather than the whole scene's 9 GB) and it is asking the question at the moment the
	 * answer matters. A failure here is still only a warning — the build is allowed to try.
	 * @private
	 */
	_checkAssemblyHeadroom( totalNodes ) {

		const need = totalNodes * 64;
		if ( need < PREFLIGHT_MIN_BYTES ) return true;

		// Same flavour the store uses: shared and non-shared buffers need not come from one pool.
		const probe = probeAddressSpace( Math.ceil( need * PREFLIGHT_SAFETY ), { shared: SHARED_MEMORY_AVAILABLE } );
		if ( this.memoryPreflight ) this.memoryPreflight.assemblyProbed = probe.placed;

		if ( probe.exhausted ) {

			this.config.issues?.warn(
				ISSUE_CODES.SCENE_MEMORY_BUDGET,
				`BVH assembly needs ${fmt.mb( need )} but only ${fmt.mb( probe.placed )} could be allocated. `
					+ 'Restarting the browser usually recovers the address space.',
				{ totalNodes, need, placeable: probe.placed }
			);

		}

		return ! probe.exhausted;

	}

	/**
	 * Byte sizes of the CPU structures alive right now. Anything already released is absent,
	 * which is the point: this is what the peak is made of, not what was ever allocated.
	 * @private
	 */
	_liveMemoryParts() {

		const table = this.instanceTable;
		const parts = {
			triangles: this.triangles?.byteLength ?? 0,
			bvh: this.bvh?.byteLength ?? 0,
			geometry: this._geometryBytes ?? this.memoryPreflight?.geometryBytes ?? 0,
			placements: table?.matrixBytes ?? 0,
			blasScratch: 0,
			orderMaps: 0,
		};

		if ( table ) {

			for ( const blas of table.blasData.values() ) parts.blasScratch += blas ? nodeBytes( blas ) : 0;
			for ( const m of table.bvhToOriginal.values() ) parts.orderMaps += m?.byteLength ?? 0;
			for ( const m of table.originalToBvhMap.values() ) parts.orderMaps += m?.byteLength ?? 0;

		}

		return parts;

	}

	/**
	 * World-space bounds of everything in the BVH, as `{ min: [x,y,z], max: [x,y,z] }`.
	 *
	 * ⚠️ Node 0 is not "the root's box". A BVH inner node stores its two CHILDREN's boxes —
	 * `[Amin, Aidx, Amax, _, Bmin, Bidx, Bmax, _]` — so the first six floats are one subtree,
	 * not the scene. Reading them as the scene box is wrong and looks plausible: the two halves
	 * legitimately rebalance between a build and a refit, so the number moves while the actual
	 * bounds are unchanged. Verified against the union of all 3.7M placement AABBs at 40M.
	 *
	 * @returns {?{min: number[], max: number[]}} null before a BVH is built
	 */
	sceneBounds() {

		if ( ! this.bvh || this.bvh.recordCount === 0 ) return null;
		if ( ! this.bvh.isResident( 0, 1 ) ) return this._spilledRootBounds ?? null;

		const chunk = this.bvh.chunkFor( 0 );
		const base = this.bvh.baseOf( 0 );
		const min = [], max = [];

		for ( let k = 0; k < 3; k ++ ) {

			min.push( Math.min( chunk[ base + k ], chunk[ base + 8 + k ] ) );
			max.push( Math.max( chunk[ base + 4 + k ], chunk[ base + 12 + k ] ) );

		}

		return { min, max };

	}

	/** @private */
	_sampleMemory( label ) {

		this.memory.sample( label, this._liveMemoryParts() );

	}

	/** One line on what the build actually cost, and whether the preflight called it right. @private */
	_logMemoryReport() {

		const { allocatedBytes, peakLiveBytes, byPhase } = this.memory;
		if ( allocatedBytes === 0 ) return;

		const phases = Object.keys( byPhase )
			.filter( name => byPhase[ name ].allocated > 0 )
			.map( name => `${name} ${fmt.mb( byPhase[ name ].allocated )}` );

		const predicted = this.memoryPreflight?.estimate?.total;

		log.debug( fmt.list( [
			`memory: peak live ${fmt.mb( peakLiveBytes )}`,
			`allocated ${fmt.mb( allocatedBytes )}`,
			predicted ? `predicted ${fmt.mb( predicted )}` : null,
			phases.join( ' · ' ),
		] ) );

	}

	/**
     * Build the BVH from a 3D object/scene
     * @param {Object3D} object - Three.js object to process
     * @returns {Promise<SceneProcessor>} - This instance (for chaining)
     */
	/**
	 * @param {Object3D} object
	 * @param {{sceneKey?: ?string}} [options] - what the scene was loaded from; enables the BLAS cache
	 */
	async buildBVH( object, { sceneKey = null, progressive = null } = {} ) {

		if ( this.isProcessing ) {

			throw new Error( "Already processing a scene. Call dispose() first." );

		}

		this.isProcessing = true;
		this.processingStage = 'init';
		this.memory.reset();
		this._geometryBytes = 0;
		// Module-global by design: one build at a time, and `isProcessing` above enforces it.
		setChunkObserver( bytes => this.memory.alloc( bytes ) );

		const timer = new BuildTimer( object.name ?? '', { namespace: 'scene' } );

		try {

			// A rebuild of the same model reads its geometry and matrix lists back first: _reset drops the files.
			if ( this._geometryOwner === object ) await Promise.all( [ this._restoreGeometry( object ), this.ensureMovable() ] );

			// Reset state before beginning
			this._reset();
			this._sceneKey = sceneKey;
			this._blasKey = null;
			this._blasRestored = false;
			this._progressive = progressive?.storage && progressive.uploader ? progressive : null;
			const stored = this.geometryExtractor._countStoredTriangles( object );
			// A spilling build of more than one chunk extracts and builds its BLASes together.
			this._streaming = !! this._progressive && stored > Math.floor( DEFAULT_CHUNK_BYTES / ( TRIANGLE_DATA_LAYOUT.FLOATS_PER_TRIANGLE * 4 ) );
			this._foldLeaves = stored > FOLD_LEAVES_TRIANGLES;
			// No material samples a texture: the GPU keeps no texture coordinates (24 B a triangle).
			this.textureCoordinates = usesTextureCoordinates( object );
			this.bvhBuilder.foldLeaves = this._foldLeaves;
			this._log( 'Starting scene processing' );

			// Step 0: will this scene fit in the address space this process has left?
			this.memory.mark( 'preflight' );
			this._preflightMemory( object );

			// Step 1: Extract geometry (0-20%)
			this.processingStage = 'extraction';
			this.memory.mark( 'extraction' );
			timer.start( 'Geometry extraction' );
			if ( this._streaming ) await this._extractStreaming( object );
			else await this._extractGeometry( object );
			timer.end( 'Geometry extraction' );
			this.performanceMetrics.geometryExtractionTime = timer.getDuration( 'Geometry extraction' );
			// The preflight figure was taken before `_compressAttributes` halved normals and
			// colours; every sample from here on should use what the mirror actually holds.
			this._geometryBytes = geometryBytesOf( object );
			this._sampleMemory( 'after extraction' );

			// Step 2: BVH + textures in parallel (20-95%)
			// Texture creation only needs GeometryExtractor output (materials + texture maps)
			// BVH construction is independent — run both concurrently
			this.processingStage = 'bvh';
			timer.start( 'BVH construction (worker)' );
			timer.start( 'Material textures (parallel)' );

			let texturesDone = false;
			// Emitters are weighed by their emission maps, read beside the BVH build (and before packing renumbers them).
			const emissionMaps = this.emissiveTriangleBuilder.prepareEmissionMaps( this.materials, this.emissiveMaps );
			const bvhPromise = this._buildBVH().then( () => timer.end( 'BVH construction (worker)' ) );
			const texturePromise = this._createMaterialTextures().then( () => {

				timer.end( 'Material textures (parallel)' );
				texturesDone = true;

			} );

			// Await BVH first (it drives progress and reorders triangleData).
			// Emissive extraction needs the final reordered triangle indices,
			// so it runs here — overlapping with any remaining texture work.
			await bvhPromise;
			await emissionMaps;

			updateLoading( { status: "Building light data...", progress: 77 } );
			// A task of its own: it walks every triangle, and would otherwise follow the BVH's last slice.
			await nextTask();
			timer.start( 'Emissive extraction + Light BVH' );
			this._buildEmissiveData();
			timer.end( 'Emissive extraction + Light BVH' );

			if ( ! texturesDone ) {

				updateLoading( { status: "Processing material textures...", progress: 80 } );

			}

			await texturePromise;

			this.performanceMetrics.bvhBuildTime = timer.getDuration( 'BVH construction (worker)' );
			this.performanceMetrics.textureCreationTime = timer.getDuration( 'Material textures (parallel)' );

			// Step 3: BVH data is already flattened inside the worker (or sync path).
			// Only fall back to main-thread flattening if bvhData wasn't produced.
			this.processingStage = 'finalize';
			timer.start( 'BVH data packing' );
			if ( this.bvhRoot && ! this.bvh ) {

				this._setBVHData( this.textureCreator.createBVHRawData( this.bvhRoot ) );

			}

			timer.end( 'BVH data packing' );

			// Create additional scene elements (spheres, etc.)
			this.spheres = this._createSpheres();

			// Calculate total performance
			this.performanceMetrics.totalProcessingTime = performance.now() - timer.totalStart;

			timer.print();

			this.processingStage = 'complete';
			// A spilling build leaves a large model's geometry on disk until something reads it (ensureGeometryResident).
			if ( this._streaming && this._geometrySpill?.bytes >= GEOMETRY_ON_DISK_BYTES ) {

				this._geometryOwner = object;

			} else await this._restoreGeometry( object );
			updateLoading( { status: "Scene data ready", progress: 85 } );
			if ( this._blasKey && ! this._blasRestored && this.performanceMetrics.totalProcessingTime >= this.config.sceneCacheMinBuildMs ) {

				this._blasStoring = this._storeBLASes( object.name ?? '' ).catch( ( error ) => log.debug( 'storing BLASes failed:', error ) );

			}

			return this;

		} catch ( error ) {

			this.processingStage = 'error';
			log.error( 'processing failed:', error );
			updateLoading( {
				status: error.message,
				failed: true,
				progress: 100
			} );
			throw error;

		} finally {

			// A failed build's model is discarded, so its geometry is not read back.
			if ( ! this._geometryOwner ) this._disposeGeometrySpill();
			setChunkObserver( null );
			this._sampleMemory( `at ${this.processingStage}` );
			this._logMemoryReport();
			this.isProcessing = false;

		}

	}

	/**
     * Extract geometry data from the object
     * @private
     */
	async _extractGeometry( object ) {

		updateLoading( {
			isLoading: true,
			title: "Processing",
			status: "Extracting geometry...",
			progress: 15
		} );
		await new Promise( r => setTimeout( r, 0 ) );

		// 15-25% range for extraction

		this._log( 'Extracting geometry' );
		const startTime = performance.now();

		try {

			this._adoptExtraction( await this.geometryExtractor.extractSliced( object, timeSlicer() ) );
			const duration = performance.now() - startTime;
			this._log( `Geometry extraction complete (${duration.toFixed( 2 )}ms)`, {
				triangleCount: this.triangleCount,
				materials: this.materials.length,
			} );

			updateLoading( {
				status: `Extracted ${this.triangleCount.toLocaleString()} triangles`,
				progress: 25
			} );

		} catch ( error ) {

			log.error( 'geometry extraction failed:', error );
			updateLoading( {
				status: `Extraction error: ${error.message}`,
				failed: true,
				progress: 25
			} );
			throw error;

		}

	}

	/**
	 * Extraction and the BLAS builds together, for a spilling build of several chunks. Each
	 * stored range goes to a worker the moment it is written, each chunk whose BLASes are all
	 * built goes to the GPU and then to disk, and the extraction waits whenever more than
	 * STREAM_RESIDENT_BYTES of triangles are still in memory — so the records are never all
	 * resident at once, which they are at the start of the BLAS phase otherwise.
	 * @private
	 */
	async _extractStreaming( object ) {

		updateLoading( { isLoading: true, title: 'Processing', status: 'Large scene: building through disk to save memory...', progress: 15 } );
		await new Promise( r => setTimeout( r, 0 ) );
		const startTime = performance.now();

		const extractor = this.geometryExtractor;
		const { storage, uploader } = this._progressive;
		const key = `spill:${Date.now().toString( 36 )}:${Math.random().toString( 36 ).slice( 2 )}`;
		const capacity = extractor._countStoredTriangles( object );
		const probe = ChunkedRecords.lazy( capacity, TRIANGLE_DATA_LAYOUT.FLOATS_PER_TRIANGLE, Uint32Array );
		const stride = probe.recordsPerChunk * probe.lanesPerRecord * 4;

		const triStore = await SpillStore.create( storage, `${key}:tri`, stride, { label: 'Triangle records', expectedBytes: capacity * stride / probe.recordsPerChunk } );
		const blasStore = triStore && await SpillStore.create( storage, `${key}:blas`, 0, { label: 'BLAS nodes (while building)' } );
		if ( ! blasStore ) {

			await triStore?.dispose();
			this._streaming = false;
			return this._extractGeometry( object );

		}

		// The three.js geometry waits on disk from its last read until the build is done.
		const geometry = await GeometrySpill.create( storage, `${key}:geo`, this.memoryPreflight?.geometryBytes ?? 0 );
		this._geometrySpill = geometry;

		const state = {
			key, triStore, blasStore, bvhStore: null,
			blasBytes: 0, blasAt: new Map(),
			pending: [], extractedChunks: 0,
			emitterChunks: new Set(),
			isEmitter: materialIndex => extractor._emissiveMaterial( materialIndex ),
			uploadTriangles: null,
			chain: Promise.resolve(),
			error: null,
		};
		this._spillStores = [ triStore ];
		this._blasKey = null;

		const templates = new Map();
		await bvhCoreReady();
		// Copied, not built in place: a worker keeps each chunk it is handed until it collects garbage, which these
		// seldom do, so chunks spilled here stayed resident (the textured island ran out of memory in extraction).
		const workerOpts = { ...this._blasWorkerOpts(), inPlace: false };
		let waiters = [];
		const built = () => new Promise( resolve => waiters.push( resolve ) );
		const wake = () => {

			const w = waiters;
			waiters = [];
			for ( const resolve of w ) resolve();

		};

		let tri = null;
		const onBuilt = ( t, range, result ) => {

			const nodes = result.bvhData;
			const aabb = new Float32Array( 6 );
			InstanceTable.rootAABB( nodeParts( nodes )[ 0 ], tri, range.start, range.count, aabb, 0 );
			templates.set( t, { result, aabb } );

			const at = state.blasBytes;
			state.blasBytes += nodeBytes( nodes );
			state.blasAt.set( t, at );
			result.nodeCount = nodeBytes( nodes ) / 64;
			result.bvhData = null;
			this._queueSpill( state, () => writeNodes( blasStore, at, nodes ) );

			this._forEachChunk( tri, range.start, range.count, k => {

				if ( -- state.pending[ k ] === 0 && k < state.extractedChunks ) this._finishTriangleChunk( state, k );

			} );
			wake();

		};

		let finished = 0;
		const pool = this._blasPool( workerOpts, () => finished ++, ( t, range, result ) => onBuilt( t, range, result ) );
		let large = Promise.resolve();
		let largePending = 0;
		const advance = ( written ) => {

			const done = written >= tri.recordCount ? tri.chunks.length : Math.floor( written / tri.recordsPerChunk );
			for ( let k = state.extractedChunks; k < done; k ++ ) if ( ! state.pending[ k ] ) this._finishTriangleChunk( state, k );
			state.extractedChunks = Math.max( state.extractedChunks, done );

		};

		let extracted;
		try {

			extracted = await extractor.extractStreaming( object, {

				onStore: store => {

					tri = store;
					this._setTriangleData( store );
					state.uploadTriangles = uploader( store, 'triangles', { textureCoordinates: this.textureCoordinates } );

				},

				onRange: ( t, range ) => {

					this._forEachChunk( tri, range.start, range.count, k => state.pending[ k ] = ( state.pending[ k ] ?? 0 ) + 1 );
					if ( this._isLargeMesh( range ) ) {

						largePending ++;
						large = large.then( async () => {

							onBuilt( t, range, await this._buildLargeBLAS( range, workerOpts ) );
							largePending --;

						} );
						large.catch( error => {

							state.error ??= error;
							wake();

						} );

					} else pool.submit( { m: t, range } );

				},

				releaseGeometry: geometry ? g => geometry.add( g ) : null,

				pause: async ( written, ahead = 0 ) => {

					advance( written );
					if ( geometry?.queuedBytes > GEOMETRY_QUEUE_BYTES ) await geometry.written();
					updateLoading( { status: `Extracted ${written.toLocaleString()} triangles, ${finished.toLocaleString()} BVHs built...`, progress: 15 + Math.floor( 20 * written / Math.max( 1, capacity ) ) } );
					await new Promise( r => setTimeout( r, 0 ) );
					// A timer, not the spill chain: an already-settled promise would spin this loop in
					// microtasks and keep out the worker messages it is waiting for.
					const aheadBytes = ahead * tri.lanesPerRecord * 4;
					while ( tri.byteLength + aheadBytes > STREAM_RESIDENT_BYTES && ( pool.pending > 0 || largePending > 0 ) && ! state.error && ! pool.error ) {

						await Promise.race( [ built(), new Promise( r => setTimeout( r, 50 ) ) ] );

					}

					if ( state.error || pool.error ) throw state.error ?? pool.error;

				},

			} );

			advance( Infinity );
			await Promise.all( [ pool.close(), large ] );
			await state.chain;
			if ( state.error ) throw state.error;

		} catch ( error ) {

			pool.abort( error );
			log.error( 'streamed extraction failed:', error );
			updateLoading( { status: `Extraction error: ${error.message}`, failed: true, progress: 25 } );
			throw error;

		}

		this._adoptExtraction( extracted );
		this._streamed = { state, templates };
		this._log( `Geometry extracted and ${templates.size} BLASes built together (${( performance.now() - startTime ).toFixed( 0 )}ms)` );

	}

	/** Takes over what the extractor produced. @private */
	_adoptExtraction( extractedData ) {

		this._setTriangleData( extractedData.triangleData );
		this.geometryExtractor.releaseTriangles();
		this.triangleCount = assertBVHIndexFits( extractedData.triangleCount, 'triangle count' );
		if ( this._foldLeaves && this.triangleCount > BVH_FOLDED_FIRST_LIMIT ) throw new RangeError( `${this.triangleCount.toLocaleString()} triangles is past the ${BVH_FOLDED_FIRST_LIMIT.toLocaleString()} a folded BVH leaf can address` );
		// Callers build refit buffers by walking meshes, which counts a shared geometry
		// once per placement; storage counts it once.
		this.expandedTriangleCount = extractedData.expandedTriangleCount ?? extractedData.triangleCount;
		this.instanceSource = extractedData.instanceSource || null;
		this.matrixRuns = extractedData.matrixRuns || null;
		this.instanceCount = extractedData.instanceCount || 0;
		this.instanceGroups = extractedData.instanceGroups ?? [];
		this.bakeInverse = extractedData.bakeInverse || null;

		this._log( `Using Float32Array format: ${this.triangleCount} triangles, ${( this.triangles.byteLength / ( 1024 * 1024 ) ).toFixed( 2 )}MB` );

		// Store other extracted data
		this.materials = extractedData.materials;
		this.materialTriangleCounts = extractedData.materialTriangleCounts; // Per-material tri count for sort-bin remap
		this.meshes = extractedData.meshes;
		this.meshTriangleRanges = extractedData.meshTriangleRanges; // Per-mesh { start, count } for TLAS/BLAS
		this.vertexColors = extractedData.vertexColors ?? [];
		this._adoptTextureLists( extractedData );
		this.directionalLights = extractedData.directionalLights;
		this.cameras = extractedData.cameras;

	}

	/**
	 * Build two-level BVH (TLAS/BLAS): one BLAS per mesh, one TLAS over mesh AABBs.
	 * @private
	 */
	async _buildBVH() {

		// A streamed build has reported its BLASes up to 35 % already.
		const startProgress = this._streamed ? 35 : 25;
		updateLoading( {
			status: "Building BVH...",
			progress: startProgress
		} );

		if ( this.triangleCount === 0 ) {

			throw new Error( "No triangles to build BVH from" );

		}

		this._log( 'Building two-level BVH (TLAS/BLAS)' );
		this.memory.mark( 'blas' );
		const startTime = performance.now();
		this._slice = timeSlicer();
		const build = {};

		try {

			const ranges = this.meshTriangleRanges;

			if ( ! ranges || ranges.length === 0 ) {

				throw new Error( "No mesh triangle ranges available for TLAS/BLAS build" );

			}

			await this._buildBLASes( ranges, startProgress, build );
			this.performanceMetrics.blasBuildTime = performance.now() - startTime;
			await this._assembleBVH( build );

			const { blasStats } = build;
			const table = this.instanceTable;
			const duration = performance.now() - startTime;
			// One aggregate line for the whole two-level build; the workers' per-mesh
			// detail sits a level below at `debug`.
			log.debug( fmt.list( [
				`${fmt.n( table.setCount )} BLASes + TLAS`,
				`${fmt.n( this.bvh.recordCount )} nodes`,
				`SAH ${fmt.n( blasStats.sah )} · objMed ${blasStats.objMed} · spatMed ${blasStats.spatMed} · failed ${blasStats.failed}`,
				fmt.ms( duration ),
			] ) );

			updateLoading( {
				status: "BVH construction complete",
				progress: 75
			} );

		} catch ( error ) {

			await build.spill?.chain;
			await build.spill?.blasStore.dispose().catch( () => {} );
			log.error( 'BVH build failed:', error );
			updateLoading( {
				status: `BVH error: ${error.message}`,
				failed: true,
				progress: 75
			} );
			throw error;

		} finally {

			// The stored BVH's lock, held from its restore; released already unless the build failed.
			build.restored?.release();
			this._slice = null;

		}

	}

	/**
	 * The BVH build's first step: a BLAS for every mesh range, built, restored from storage or adopted from a streamed
	 * build, and the instance table that places them. Fills `build` as it goes, so a failed build can let go of what
	 * it holds.
	 * @private
	 */
	async _buildBLASes( ranges, startProgress, build ) {

		// One entry per PLACEMENT, not per object: an InstancedMesh contributes a matrix per
		// instance while the scene graph still holds one object. The extractor hands over the
		// transforms as one contiguous pool, which the table adopts rather than copying.
		const pooled = this.instanceCount > 0;
		const meshCount = pooled ? this.instanceCount : ranges.length;
		const instSource = this.instanceSource;
		const worldPool = pooled ? this.matrixRuns : null;
		const sourceOf = m => ( pooled ? instSource[ m ] : m );

		this.instanceTable = new InstanceTable();
		this.instanceTable.allocate( meshCount, ranges.length, worldPool, pooled ? instSource : null );
		this.instanceTable.tplBakeInverse = this.bakeInverse;
		this.instanceTable.setGroups( pooled ? this.instanceGroups : null );
		const clustered = this._clusterCopies( this.instanceTable );
		if ( clustered ) this.instanceTable.planClusters();
		const tlasEntries = clustered ? this.instanceTable.clusterCount : this.instanceTable.entryCount;
		const blasBase = TLASBuilder.nodeCountFor( tlasEntries ) + this.instanceTable.groupNodeCount;

		// Built while the geometry was extracted (the streaming path): only adopt the results.
		const streamed = this._streamed;
		this._streamed = null;

		// Separate into worker-pool tasks and multi-worker parallel tasks
		const poolTasks = [];
		const parallelTasks = [];
		const streamedTasks = [];

		// Placements that reuse another's triangles reuse its BLAS too — the whole point of
		// storing geometry in object space. Only the first placement of a range is built. A column, not a Map: a Map
		// holds at most 2^24 entries, and the Moana island has 51M placements.
		const aliasOf = new Int32Array( meshCount ).fill( - 1 );
		const ownerOfRange = new Map();

		for ( let m = 0; m < meshCount; m ++ ) {

			if ( ( m & 0xffff ) === 0xffff ) await this._turn( 'Matching copies to their shapes', m, meshCount, startProgress );
			const range = ranges[ sourceOf( m ) ];
			if ( ! range || range.count === 0 ) continue;

			const owner = ownerOfRange.get( range.start );
			if ( owner !== undefined ) {

				aliasOf[ m ] = owner;
				continue;

			}

			ownerOfRange.set( range.start, m );

			if ( streamed ) streamedTasks.push( { m, range } );
			else if ( this._isLargeMesh( range ) ) parallelTasks.push( { m, range } );
			else poolTasks.push( { m, range } );

		}

		await bvhCoreReady();
		const workerOpts = this._blasWorkerOpts();

		const totalTasks = poolTasks.length + parallelTasks.length;
		let doneTasks = 0;
		const reportBLASProgress = () => {

			doneTasks ++;
			updateLoading( {
				status: `Building BLAS ${doneTasks}/${totalTasks}...`,
				progress: 25 + Math.floor( ( doneTasks / totalTasks ) * 45 )
			} );

		};

		const owners = [ ...poolTasks, ...parallelTasks ]
			.map( ( { m, range } ) => ( { m, range, t: sourceOf( m ), triOffset: range.start, triCount: range.count } ) )
			.sort( ( a, b ) => a.t - b.t );
		const restored = build.restored = streamed ? null : await this._restoreBLASes( owners, blasBase, workerOpts );
		const spill = build.spill = streamed ? streamed.state
			: ! restored && this._progressive && this.triangles.chunks.length > 1 ? await this._beginProgressiveSpill( owners ) : null;
		const onBuilt = spill && ! streamed ? ( m, range, result ) => this._onBLASBuilt( spill, sourceOf( m ), range, result ) : null;
		if ( streamed ) {

			for ( const [ t, built ] of streamed.templates ) {

				this.instanceTable.tplObjectAABB.set( built.aabb, t * 6 );

			}

		}

		if ( restored ) {

			poolTasks.length = 0;
			parallelTasks.length = 0;
			updateLoading( { status: 'Restored stored BVHs', progress: 68 } );

		}

		// Build all meshes via bounded worker pool (main thread stays free)
		const poolPromise = restored ? Promise.resolve( restored.results )
			: streamed ? Promise.resolve( streamedTasks.map( ( { m, range } ) => ( { m, range, result: streamed.templates.get( sourceOf( m ) ).result } ) ) )
				: this._buildBLASesWithPool( poolTasks, workerOpts, reportBLASProgress, onBuilt );

		// One at a time: each build already spreads over every core and pins ~200 bytes per
		// triangle of SharedArrayBuffer until it finishes. This is a memory bound, not a core one.
		const parallelResults = [];
		const parallelPromise = ( async () => {

			for ( const { m, range } of parallelTasks ) {

				const result = await this._buildLargeBLAS( range, workerOpts );
				onBuilt?.( m, range, result );
				parallelResults.push( { m, range, result } );
				reportBLASProgress();

			}

		} )();

		const [ poolResults ] = await Promise.all( [ poolPromise, parallelPromise ] );
		if ( spill ) {

			await spill.chain;
			if ( spill.error ) throw spill.error;

		}

		// Store all results, summing per-mesh split stats for one aggregate BVH line
		const blasStats = { sah: 0, objMed: 0, spatMed: 0, failed: 0 };

		for ( const { m, range, result } of [ ...poolResults, ...parallelResults ] ) {

			const st = result.splitStats;
			if ( st ) {

				blasStats.sah += st.sahSplits ?? 0;
				blasStats.objMed += st.objectMedianSplits ?? 0;
				blasStats.spatMed += st.spatialMedianSplits ?? 0;
				blasStats.failed += st.failedSplits ?? 0;
				this.performanceMetrics.blasWorkerTime += st.totalBuildTime ?? 0;

			}

			this.instanceTable.setEntry( {
				meshIndex: m,
				blasNodeCount: result.nodeCount ?? nodeBytes( result.bvhData ) / 64,
				triOffset: range.start,
				triCount: range.count,
				originalToBvhMap: result.originalToBvh || null,
				bvhData: result.bvhData,
				matrixWorld: pooled ? IN_PLACE : ( this.meshes?.[ m ]?.matrixWorld?.elements ?? null ),
				expandedStart: range.expandedStart,
				sourceMesh: sourceOf( m ),
			} );

		}

		for ( let m = 0; m < meshCount; m ++ ) {

			if ( ( m & 0xffff ) === 0xffff ) await this._turn( 'Placing copies', m, meshCount, 70 );
			const owner = aliasOf[ m ];
			if ( owner < 0 ) continue;
			this.instanceTable.setAlias(
				m, owner,
				pooled ? IN_PLACE : ( this.meshes?.[ m ]?.matrixWorld?.elements ?? null ),
				ranges[ sourceOf( m ) ].expandedStart,
				sourceOf( m )
			);

		}

		updateLoading( { status: 'Built all BLASes', progress: 70 } );
		Object.assign( build, { clustered, tlasEntries, blasStats } );

	}

	/**
	 * The second step: the TLAS over the placements, then one buffer [TLAS][groups][BLAS_0]…[BLAS_M][copy records].
	 * @private
	 */
	async _assembleBVH( { clustered, tlasEntries, restored, spill } ) {

		updateLoading( { status: "Building TLAS...", progress: 72 } );
		this._sampleMemory( 'BLASes built' );
		this.memory.mark( 'tlas' );
		const tlasStart = performance.now();

		const table = this.instanceTable;

		// Always build a TLAS — even for a single mesh — so the BLAS-pointer leaf
		// carries packed per-mesh visibility in its slot [2]. The 1-node TLAS
		// overhead (one extra leaf fetch per ray) is negligible and eliminates
		// a dedicated visibility storage buffer binding.
		this.instanceTable.computeAABBs( this.triangles, { owners: ! spill } );
		this.instanceTable.computeGroupAABBs();
		if ( clustered ) {

			// Each entry's world box picks its cluster and sizes its byte box; dropped once the leaves are written. Shared,
			// so workers can group the copies.
			let world = null;
			if ( SHARED_MEMORY_AVAILABLE && ! this._tlasWorkerFailed ) try {

				world = new Float32Array( new SharedArrayBuffer( table.entryCount * 24 ) );

			} catch { /* grouped on the page */ }

			const shared = world !== null;
			table.clusterWorld = world ?? new Float32Array( table.entryCount * 6 );
			for ( let e = 0; e < table.entryCount; e += SLICE_RECORDS ) {

				table.writeEntryWorldAABBs( table.clusterWorld, e, Math.min( table.entryCount, e + SLICE_RECORDS ) );
				await this._turn( 'Measuring copies', e, table.entryCount, 72 );

			}

			table.clusterBounds = shared ? await this._groupCopiesInWorkers( table ) : null;
			if ( ! table.clusterBounds ) {

				const steps = table.clusterSteps( table.clusterWorld );
				let step;
				while ( ! ( step = steps.next() ).done ) await this._turn( 'Grouping copies', step.value, table.entryCount, 72 );
				table.clusterBounds = step.value;

			}

		}

		// Node count is exact up front (every leaf holds one entry), so BLAS offsets can be
		// assigned before the build and the TLAS is written in a single pass.
		this.instanceTable.assignOffsets( TLASBuilder.nodeCountFor( tlasEntries ) );
		const totalNodes = this.instanceTable.totalNodeCount;

		// Chunked for the same reason triangles are: 64 B a node puts the 2 GB array cap at
		// 33.4M nodes, which a large instanced scene reaches well before the GPU's 4 GB.
		// Lazy, and walked in template order so offsets ascend: chunks are allocated as the fill
		// reaches them and each BLAS is released as it lands, never both fully resident.
		// Made before the TLAS, which a worker writes into its first chunks.
		if ( ! spill ) this._checkAssemblyHeadroom( totalNodes );
		this._setBVHData( ChunkedRecords.lazy( totalNodes, 16, Float32Array, undefined, SHARED_MEMORY_AVAILABLE ) );

		let tlasData = await this._buildTLAS( table );
		if ( this._streaming && clustered ) {

			const world = table.clusterWorld;
			this._spillMeshBounds = this._instancedMeshBounds( ( e, out ) => {

				for ( let k = 0; k < 6; k ++ ) out[ k ] = world[ e * 6 + k ];

			} );

		}

		table.clusterWorld = null;
		table.clusterBounds = null;
		this.performanceMetrics.tlasBuildTime = performance.now() - tlasStart;

		// Assemble combined buffer: [TLAS][BLAS_0][BLAS_1]...[BLAS_M]
		this.memory.mark( 'assemble' );
		const assembleStart = performance.now();
		const flushBVH = spill ? await this._beginBVHSpill( spill, table.blasBase ) : null;
		if ( tlasData ) this.bvh.setRecords( 0, tlasData );
		if ( table.groupNodeCount ) this.bvh.setRecords( table.groupNodeStart, table.groupNodeBlock() );
		// Hundreds of megabytes at millions of placements, and the chunks below need the room
		// more than a later refit needs the cache.
		tlasData = null;
		this.tlasBuilder.releaseFlattenBuffer();

		// Sample ~32 times across the fill rather than per template: this is where every
		// allocation failure so far has landed, and the live total moves in both directions
		// as chunks are taken and BLASes released.
		const sampleEvery = Math.max( 1, Math.ceil( table.templateCount / 32 ) );

		if ( restored ) {

			// Stored already assembled: same template order, same offsets, indices already rebased.
			try {

				const readStart = performance.now();
				await readNodesInto( restored.nodes, this.bvh, table.blasBase, table.totalBLASNodes );
				this.performanceMetrics.blasRestore.readMs = performance.now() - readStart;

			} finally {

				restored.release();

			}

			table.blasData.clear();

		} else {

			for ( let t = 0; t < table.templateCount; t ++ ) {

				await this._turn( 'Assembling the scene', t, table.templateCount, 74 );
				// Only owning templates hold one; spilled, they are read back one at a time.
				const blas = spill ? await this._readSpilledBLAS( spill, t ) : table.blasData.get( t );
				if ( ! blas ) continue;

				const blasOffset = table.tplBlasOffset[ t ];
				let end = blasOffset;
				for ( const part of nodeParts( blas ) ) {

					this.bvh.setRecords( end, part );
					end += part.length / 16;

				}

				this._offsetBLASInPlace( blasOffset, end - blasOffset, blasOffset, table.tplTriOffset[ t ] );
				table.blasData.delete( t );
				await flushBVH?.( end );

				if ( t % sampleEvery === 0 ) this._sampleMemory( `assembling ${t}/${table.templateCount}` );

			}

			if ( clustered ) await this._writeCopyRecords( flushBVH );
			await flushBVH?.( totalNodes, true );
			if ( spill ) await spill.blasStore.dispose();

		}

		if ( clustered && restored ) await this._writeCopyRecords( null );
		this._setBVHData( this.bvh.materializeAll() );

		if ( restored ) for ( const [ t, map ] of restored.orders ) table.bvhToOriginal.set( t, map );
		else this._buildBvhToOriginalMaps();
		this.performanceMetrics.bvhAssembleTime = performance.now() - assembleStart;

		table.originalToBvhMap.clear();
		table.blasData.clear();

		this.bvhRoot = true;
		this._disposeRefitWorker();

	}

	/** During a build, a turn for the page once a slice of it has passed, with how far `what` has got. @private */
	_turn( what, done, total, progress ) {

		const turn = this._slice?.();
		if ( turn ) updateLoading( { status: `${what}: ${done.toLocaleString()} of ${total.toLocaleString()}`, progress } );
		return turn;

	}

	/** Worker config shared by all BLAS builds. @private */
	_blasWorkerOpts() {

		return {
			depth: this.config.bvhDepth,
			reinsertionOptimization: {
				enabled: this.bvhBuilder.enableReinsertionOptimization,
				batchSizeRatio: this.bvhBuilder.reinsertionBatchSizeRatio,
				maxIterations: this.bvhBuilder.reinsertionMaxIterations
			},
			// BVH build params — previously omitted, so the pool path built at the
			// BVHBuilder default (leaf 8) instead of the configured value.
			maxLeafSize: this.bvhBuilder.maxLeafSize,
			foldLeaves: this._foldLeaves === true,
			numBins: this.bvhBuilder.numBins,
			maxBins: this.bvhBuilder.maxBins,
			minBins: this.bvhBuilder.minBins,
			logLevel: workerLogLevel(),
		};

	}

	/** @private */
	_isLargeMesh( range ) {

		return range.count >= LARGE_MESH_TRIANGLES && shouldUseParallelBuild( range.count );

	}

	/**
	 * One mesh's BLAS across every core. The range is read straight into the SharedArrayBuffer
	 * the builder works in, and its BVH order written back chunk by chunk, so the mesh is held
	 * once rather than three times.
	 * @private
	 */
	async _buildLargeBLAS( range, workerOpts ) {

		if ( range.count > SPLIT_MESH_TRIANGLES ) return this._buildSplitBLAS( range, workerOpts );

		const meshTriData = new Uint32Array( new SharedArrayBuffer( range.count * this.triangles.lanesPerRecord * 4 ) );
		this.triangles.readRecords( range.start, range.count, meshTriData );
		// The builder has its own copy and the order comes back into every record of the range, so
		// the chunks wholly inside it can go meanwhile — 1 GB at the build's peak for a 15M mesh.
		this.triangles.release( range.start, range.count );

		const result = await buildBVHParallel( meshTriData, this.config.bvhDepth, null, workerOpts );

		if ( result.reorderedTriangles ) {

			this.triangles.setRecords( range.start, result.reorderedTriangles );
			delete result.reorderedTriangles;

		} else if ( result.order ) {

			this._writeInOrder( range.start, result.triangles, result.order );
			delete result.order;
			delete result.triangles;

		}

		return result;

	}

	/**
	 * A mesh too large to build in one piece: its records are sorted in place into spatial pieces,
	 * each piece built by a pool worker like any mesh, and the pieces joined under the halving that
	 * made them. Held once, in the store, with a piece's copy per worker — where one build across
	 * every core held a second copy of the whole mesh and 44 B a triangle of shared scratch.
	 * @private
	 */
	async _buildSplitBLAS( range, workerOpts ) {

		const tri = this.triangles;
		const { order, pieces, tree } = await partitionRange( tri, range.start, range.count, SPLIT_PIECE_TRIANGLES, { pause: () => new Promise( r => setTimeout( r, 0 ) ) } );
		const pool = this._blasPool( workerOpts, null, null, Math.min( hardwareThreads(), SPLIT_WORKERS ) );
		pieces.forEach( ( p, k ) => pool.submit( { m: k, range: { start: range.start + p.start, count: p.count } } ) );

		const built = [];
		const splitStats = {};
		for ( const { m: k, range: r, result } of await pool.close() ) {

			result.aabb = new Float32Array( 6 );
			InstanceTable.rootAABB( result.bvhData, tri, r.start, r.count, result.aabb, 0 );
			built[ k ] = result;
			for ( const [ key, value ] of Object.entries( result.splitStats ?? {} ) ) if ( typeof value === 'number' ) splitStats[ key ] = ( splitStats[ key ] ?? 0 ) + value;

		}

		return { ...joinPieces( tree, pieces, built, order ), splitStats };

	}

	_restoreBLASes( owners, blasBase, workerOpts ) {

		return restoreBLASes( this, owners, blasBase, workerOpts );

	}

	/** Record `start + j` of the store becomes record `order[ j ]` of `src`, chunk by chunk. @private */
	_writeInOrder( start, src, order ) {

		const store = this.triangles;
		const lanes = store.lanesPerRecord;
		for ( let j = 0, n = order.length; j < n; ) {

			const dst = store.chunkFor( start + j );
			const end = Math.min( n, ( ( ( ( start + j ) / store.recordsPerChunk ) | 0 ) + 1 ) * store.recordsPerChunk - start );
			for ( let d = store.baseOf( start + j ); j < end; j ++, d += lanes ) {

				const s = order[ j ] * lanes;
				for ( let l = 0; l < lanes; l ++ ) dst[ d + l ] = src[ s + l ];

			}

		}

	}

	/** Puts records [start, start + count) in built order: slot j takes caller's triangle order[ j ]. @private */
	_permuteRange( start, count, order ) {

		let identity = true;
		for ( let j = 0; j < count && identity; j ++ ) identity = order[ j ] === j;
		if ( identity ) return;

		const lanes = this.triangles.lanesPerRecord;
		// A view when the range sits in one chunk: read from it, write a fresh buffer, copy back once.
		const src = this.triangles.slice( start, count );
		const out = new src.constructor( src.length );
		if ( lanes === 20 ) {

			for ( let j = 0, d = 0; j < count; j ++, d += 20 ) {

				const s = order[ j ] * 20;
				out[ d ] = src[ s ]; out[ d + 1 ] = src[ s + 1 ]; out[ d + 2 ] = src[ s + 2 ]; out[ d + 3 ] = src[ s + 3 ];
				out[ d + 4 ] = src[ s + 4 ]; out[ d + 5 ] = src[ s + 5 ]; out[ d + 6 ] = src[ s + 6 ]; out[ d + 7 ] = src[ s + 7 ];
				out[ d + 8 ] = src[ s + 8 ]; out[ d + 9 ] = src[ s + 9 ]; out[ d + 10 ] = src[ s + 10 ]; out[ d + 11 ] = src[ s + 11 ];
				out[ d + 12 ] = src[ s + 12 ]; out[ d + 13 ] = src[ s + 13 ]; out[ d + 14 ] = src[ s + 14 ]; out[ d + 15 ] = src[ s + 15 ];
				out[ d + 16 ] = src[ s + 16 ]; out[ d + 17 ] = src[ s + 17 ]; out[ d + 18 ] = src[ s + 18 ]; out[ d + 19 ] = src[ s + 19 ];

			}

		} else {

			for ( let j = 0; j < count; j ++ ) {

				const s = order[ j ] * lanes;
				const d = j * lanes;
				for ( let l = 0; l < lanes; l ++ ) out[ d + l ] = src[ s + l ];

			}

		}

		this.triangles.setRecords( start, out );

	}

	_storeBLASes( label ) {

		return storeBLASes( this, label );

	}

	/**
	 * Memory spill during the build (8c): each BLAS goes to a scratch file as it arrives, and each
	 * triangle chunk goes to the GPU and then to disk once every BLAS over it is built — so the
	 * triangles and the BVH are never all in memory at once. Chunks holding emitters stay: the
	 * emissive pass reads them. Null when storage cannot take it, and the build carries on as usual.
	 * @private
	 */
	async _beginProgressiveSpill( owners ) {

		const { storage, uploader } = this._progressive;
		const tri = this.triangles;
		const key = `spill:${Date.now().toString( 36 )}:${Math.random().toString( 36 ).slice( 2 )}`;
		const stride = tri.recordsPerChunk * tri.lanesPerRecord * tri.LaneType.BYTES_PER_ELEMENT;

		const triStore = await SpillStore.create( storage, `${key}:tri`, stride, { label: 'Triangle records', expectedBytes: tri.byteLength } );
		const blasStore = triStore && await SpillStore.create( storage, `${key}:blas`, 0, { label: 'BLAS nodes (while building)' } );
		if ( ! blasStore ) {

			await triStore?.dispose();
			return null;

		}

		const state = {
			key, triStore, blasStore, bvhStore: null,
			blasBytes: 0, blasAt: new Map(),
			pending: new Int32Array( tri.chunks.length ),
			emitterChunks: new Set(),
			isEmitter: materialIndex => {

				const m = this.materials[ materialIndex ];
				return ( m?.emissiveIntensity ?? 0 ) > 0 && !! m.emissive && ( m.emissive.r > 0 || m.emissive.g > 0 || m.emissive.b > 0 );

			},
			uploadTriangles: uploader( tri, 'triangles', { textureCoordinates: this.textureCoordinates } ),
			chain: Promise.resolve(),
			error: null,
		};

		this._spillStores = [ triStore ];
		this._blasKey = null;
		for ( const { triOffset, triCount } of owners ) this._forEachChunk( tri, triOffset, triCount, k => state.pending[ k ] ++ );
		for ( let k = 0; k < tri.chunks.length; k ++ ) if ( state.pending[ k ] === 0 ) this._finishTriangleChunk( state, k );
		return state;

	}

	/** @private */
	_forEachChunk( records, start, count, fn ) {

		if ( count <= 0 ) return;
		const last = ( ( start + count - 1 ) / records.recordsPerChunk ) | 0;
		for ( let k = ( start / records.recordsPerChunk ) | 0; k <= last; k ++ ) fn( k );

	}

	/** A BLAS has landed: its bounds are taken now, its nodes go to scratch. @private */
	_onBLASBuilt( state, t, range, result ) {

		const table = this.instanceTable;
		const nodes = result.bvhData;
		table.tplTriOffset[ t ] = range.start;
		table.tplTriCount[ t ] = range.count;
		table._readRootAABB( nodeParts( nodes )[ 0 ], t, this.triangles, table.tplObjectAABB, t * 6 );

		const at = state.blasBytes;
		state.blasBytes += nodeBytes( nodes );
		state.blasAt.set( t, at );
		result.nodeCount = nodeBytes( nodes ) / 64;
		result.bvhData = null;

		this._queueSpill( state, () => writeNodes( state.blasStore, at, nodes ) );
		this._forEachChunk( this.triangles, range.start, range.count, k => {

			if ( -- state.pending[ k ] === 0 ) this._finishTriangleChunk( state, k );

		} );

	}

	/** @private */
	_queueSpill( state, step ) {

		state.chain = state.chain.then( step ).catch( error => {

			state.error ??= error;

		} );

	}

	/** Every BLAS over chunk `k` is built: upload it, and let it go unless it holds emitters. @private */
	_finishTriangleChunk( state, k ) {

		this._queueSpill( state, async () => {

			const tri = this.triangles;
			const chunk = tri.chunks[ k ];
			if ( ! chunk ) return;
			await state.uploadTriangles( k );

			const lanes = tri.lanesPerRecord;
			for ( let o = TRIANGLE_DATA_LAYOUT.MATERIAL_FLAGS_OFFSET; o < chunk.length; o += lanes ) {

				if ( state.isEmitter( chunk[ o ] & TRI_MATERIAL_MASK ) ) {

					state.emitterChunks.add( k );
					return;

				}

			}

			await tri.spillChunk( k, state.triStore );

		} );

	}

	/** @private */
	async _readSpilledBLAS( state, t ) {

		const at = state.blasAt.get( t );
		if ( at === undefined ) return null;
		const bytes = this.instanceTable.tplNodeCount[ t ] * 64;
		const parts = [];
		for ( let off = 0; off < bytes; off += READ_PART_BYTES ) parts.push( new Float32Array( await state.blasStore.readAt( at + off, Math.min( READ_PART_BYTES, bytes - off ) ) ) );
		return parts;

	}

	/**
	 * The combined BVH is filled in ascending order, so every chunk the fill has passed is done:
	 * upload it and let it go. The TLAS chunks stay, as they do after any spill.
	 * @returns {Promise<?function(number, boolean=): Promise<void>>} call with the fill's end
	 * @private
	 */
	async _beginBVHSpill( state, tlasNodeCount ) {

		const { storage, uploader } = this._progressive;
		const bvh = this.bvh;
		const stride = bvh.recordsPerChunk * bvh.lanesPerRecord * bvh.LaneType.BYTES_PER_ELEMENT;
		const bvhStore = await SpillStore.create( storage, `${state.key}:bvh`, stride, { label: 'BLAS nodes', expectedBytes: bvh.recordCount * 64 } );
		const upload = uploader( bvh );
		const tlasChunks = Math.ceil( tlasNodeCount / bvh.recordsPerChunk );
		if ( bvhStore ) this._spillStores.push( bvhStore );
		this._bvhSpillStore = bvhStore;
		let next = tlasChunks;

		return async ( filledTo, last = false ) => {

			while ( next < bvh.chunks.length && ( last || ( next + 1 ) * bvh.recordsPerChunk <= filledTo ) ) {

				if ( ! bvh.chunks[ next ] ) bvh._materialize( next );
				await upload( next );
				if ( bvhStore ) await bvh.spillChunk( next, bvhStore );
				next ++;

			}

			if ( last ) for ( let k = 0; k < Math.min( tlasChunks, bvh.chunks.length ); k ++ ) {

				if ( ! bvh.chunks[ k ] ) bvh._materialize( k );
				await upload( k );

			}

		};

	}

	_offsetBLASInPlace( startNode, nodeCount, nodeOffset, triOffset ) {

		const idx = this.bvhIndexChunks;

		for ( let n = startNode, end = startNode + nodeCount; n < end; ) {

			const chunk = idx.chunkFor( n );
			const stop = Math.min( end, ( ( ( n / idx.recordsPerChunk ) | 0 ) + 1 ) * idx.recordsPerChunk );
			const from = idx.baseOf( n );
			rebaseNodes( chunk, nodeOffset, triOffset, from, from + ( stop - n ) * 16 );
			n = stop;

		}

	}

	/**
	 * Build multiple BLASes using a bounded worker pool.
	 * Each mesh is dispatched to an available BVHWorker; at most poolSize workers run concurrently.
	 *
	 * @param {Array<{m: number, range: {start: number, count: number}}>} tasks
	 * @param {Object} opts - Worker build options (depth, reinsertionOptimization)
	 * @param {Function} onProgress - Called with (completedCount) as builds finish
	 * @returns {Promise<Array<{m, range, result}>>}
	 * @private
	 */
	_buildBLASesWithPool( tasks, opts, onProgress, onResult = null ) {

		const pool = this._blasPool( opts, onProgress, onResult );
		for ( const task of tasks ) pool.submit( task );
		return pool.close();

	}

	/**
	 * A BLAS worker pool that takes builds while it runs: `submit( { m, range } )` queues one,
	 * `close()` resolves with every result once the queue has drained. Workers start as work
	 * arrives, up to the pool size. `opts.inPlace: false` copies every range out and back.
	 * @private
	 */
	_blasPool( opts, onProgress, onResult = null, poolSize = this.config.maxConcurrentTextureTasks || 4 ) {

		const queue = [];
		const results = [];
		const workers = [];
		const idle = [];
		let closed = false, running = 0, completed = 0, failure = null, limit = poolSize;
		let settle;
		const done = new Promise( ( resolve, reject ) => settle = { resolve, reject } );
		done.catch( () => {} );

		const fail = ( error ) => {

			if ( failure ) return;
			failure = error;
			workers.forEach( w => w.terminate() );
			settle.reject( error );

		};

		const finishIfDrained = () => {

			if ( failure || ! closed || queue.length > 0 || running > 0 ) return;
			workers.forEach( w => w.terminate() );
			settle.resolve( results );

		};

		// Out of memory, here or in a worker: the build runs again with one fewer at once (the worker that failed stops;
		// the last waits for the collector), up to BLAS_RETRIES times. Records an in-place build already moved cannot.
		const retry = ( worker, task, error, recordsMoved = false ) => {

			const tries = ( task.tries ?? 0 ) + 1;
			if ( recordsMoved || tries > BLAS_RETRIES || ! isOutOfMemory( error ) ) return false;
			task.tries = tries;
			queue.unshift( task );
			if ( running > 0 ) {

				worker.terminate();
				workers.splice( workers.indexOf( worker ), 1 );
				limit = Math.max( 1, workers.length );

			} else setTimeout( () => failure || dispatch( worker ), 200 );

			log.warn( `BLAS build ran out of memory, retried with ${Math.max( 1, running )} at once` );
			return true;

		};

		const dispatch = ( worker ) => {

			const task = queue.shift();
			if ( ! task ) {

				idle.push( worker );
				finishIfDrained();
				return;

			}

			const { m, range } = task;
			running ++;
			try {

				// A range in one shared chunk is built and reordered where it sits; any other is copied out and back.
				const inPlace = opts.inPlace !== false && this.triangles.shared && this.triangles.isContiguous( range.start, range.count );
				const meshTriData = inPlace ? this.triangles.slice( range.start, range.count ) : this.triangles.copyOf( range.start, range.count );

				const triCount = range.count;

				worker._currentTask = task;
				worker.postMessage( {
					triangleData: meshTriData.buffer,
					triangleByteOffset: meshTriData.byteOffset,
					triangleByteLength: meshTriData.byteLength,
					triangleCount: triCount,
					depth: opts.depth,
					reportProgress: false,
					sharedReorderBuffer: null,
					inPlace,
					reinsertionOptimization: opts.reinsertionOptimization,
					maxLeafSize: opts.maxLeafSize,
					foldLeaves: opts.foldLeaves,
					numBins: opts.numBins,
					maxBins: opts.maxBins,
					minBins: opts.minBins,
					logLevel: opts.logLevel,
					bvhCore: bvhCore(),
				}, inPlace ? [] : [ meshTriData.buffer ] );

			} catch ( error ) {

				running --;
				if ( ! retry( worker, task, error ) ) fail( error );

			}

		};

		const onWorkerMessage = ( worker, e ) => {

			const data = e.data;

			if ( data.error ) {

				running --;
				if ( ! retry( worker, worker._currentTask, data.error, data.recordsMoved ) ) fail( new Error( data.error ) );
				return;

			}

			if ( data.progress !== undefined ) return; // Ignore progress messages

			const { m, range } = worker._currentTask;
			running --;

			try {

				// Write back now: holding one copy per mesh until the pool drains is the whole
				// triangle buffer over again, ~3 GB at 40M.
				if ( data.triangles ) this.triangles.setRecords( range.start, data.triangles );

				const result = {
					bvhData: data.bvhData,
					originalToBvh: data.originalToBvh || null,
					splitStats: data.splitStats || null,
				};
				onResult?.( m, range, result );
				results.push( { m, range, result } );

			} catch ( error ) {

				// Thrown here, it would stop the pool with the promise never settled.
				fail( error );
				return;

			}

			completed ++;
			onProgress?.( completed );
			dispatch( worker );

		};

		const spawn = () => {

			const worker = createWorker( BVHWorker );
			worker.onmessage = ( e ) => onWorkerMessage( worker, e );
			worker.onerror = ( err ) => fail( err );
			workers.push( worker );
			return worker;

		};

		return {

			submit( task ) {

				if ( failure ) return;
				queue.push( task );
				try {

					const worker = idle.pop() ?? ( workers.length < limit ? spawn() : null );
					if ( worker ) dispatch( worker );

				} catch ( error ) {

					fail( error );

				}

			},

			close() {

				closed = true;
				finishIfDrained();
				return done;

			},

			abort( error ) {

				fail( error ?? new Error( 'BLAS pool aborted' ) );

			},

			/** Builds queued or running. */
			get pending() {

				return queue.length + running;

			},

			get error() {

				return failure;

			},

		};

	}

	/**
	 * Build the per-template bvhToOriginal maps: stored-order index → the caller's triangle index.
	 * Only this direction is kept — every reader walks stored order, so the forward map was a
	 * second copy of the same permutation (114 MB at 30M triangles) that nothing needed.
	 * @private
	 */
	_buildBvhToOriginalMaps() {

		const table = this.instanceTable;
		for ( let m = 0; m < table.count; m ++ ) {

			// Aliases read the owner's map straight out of the table; nothing to store.
			if ( ! table.isSet[ m ] || ! table.isOwner( m ) ) continue;

			const t = table.sourceMesh[ m ];
			const triCount = table.tplTriCount[ t ];
			const originalToBvh = table.originalToBvhMap.get( t );

			// Build per-mesh bvhToOriginal (inverse map for sequential writes)
			const bvhToOrig = new Uint32Array( triCount );

			if ( originalToBvh ) {

				for ( let i = 0; i < triCount; i ++ ) bvhToOrig[ originalToBvh[ i ] ] = i;

			} else {

				for ( let i = 0; i < triCount; i ++ ) bvhToOrig[ i ] = i;

			}

			table.bvhToOriginal.set( t, bvhToOrig );
			table.originalToBvhMap.delete( t ); // consumed; the caller clears the rest anyway

		}

	}

	_createMaterialTextures() {

		return createMaterialTextures( this );

	}

	_bucketTextures() {

		return bucketTextures( this );

	}

	/**
	 * Extract emissive triangles and build Light BVH.
	 * MUST run after BVH reordering — emissive data stores triangle indices
	 * that reference the main triangle storage buffer.
	 * @private
	 */
	_buildEmissiveData() {

		this.emissiveTriangleCount = this.emissiveTriangleBuilder.extractEmissiveTriangles(
			this.triangles,
			this.materials,
			this.triangleCount,
			this.instanceTable ?? null
		);

		this.emissiveTriangleData = this.emissiveTriangleBuilder.createEmissiveRawData();
		this.emissiveTotalPower = this.emissiveTriangleBuilder.totalEmissivePower;
		this._log( 'Emissive triangle extraction complete', this.emissiveTriangleBuilder.getStats() );

		// Build Light BVH for spatially-aware emissive sampling
		this.emissiveTriangleBuilder.buildLightBVH();
		this.lightBVHNodeData = this.emissiveTriangleBuilder.lightBVHNodeData;
		this.lightBVHNodeCount = this.emissiveTriangleBuilder.lightBVHNodeCount;
		// Replace emissiveTriangleData with sorted version (LBVH reorders it)
		this.emissiveTriangleData = this.emissiveTriangleBuilder.emissiveTriangleData || this.emissiveTriangleData;
		// Per-triangle bit-trail map for the bounce-hit MIS re-walk
		this.emissiveBitTrailMap = this.emissiveTriangleBuilder.emissiveBitTrailMap;
		// buildLightBVH is authoritative for the sampled (visible-subset) count/power
		this.emissiveTriangleCount = this.emissiveTriangleBuilder.emissiveCount;
		this.emissiveTotalPower = this.emissiveTriangleBuilder.totalEmissivePower;

	}

	/**
     * Create additional sphere objects if needed
     * @private
     */
	_createSpheres() {

		// Factory method for creating any additional scene elements
		// Currently returns an empty array by default
		// const white = new Color( 0xffffff );
		// const black = new Color( 0x000000 );
		return [
			// { position: new Vector3( - 4, 2, 0 ), radius: 0.8, material: { color: white, emissive: black, emissiveIntensity: 0, roughness: 1.0 } },
			// { position: new Vector3( - 1.5, 2, 0 ), radius: 0.8, material: { color: white, emissive: black, emissiveIntensity: 0, roughness: 1.0 } },
			// { position: new Vector3( 1.5, 2, 0 ), radius: 0.8, material: { color: white, emissive: black, emissiveIntensity: 0, roughness: 1.0 } },
			// { position: new Vector3( 4, 2, 0 ), radius: 0.8, material: { color: white, emissive: black, emissiveIntensity: 0, roughness: 1.0 } },

			// { position: new Vector3( 0, 2, 0 ), radius: 1, material: { color: white, emissive: black, emissiveIntensity: 0, roughness: 1.0 } },
		];

	}

	/**
	 * Lets go of the scene's CPU data while what it drew stays on the GPU: a replace load does it before it parses, or
	 * the old scene and the new one's parse are in memory together. Textures stay too, the stage binds them.
	 */
	releaseSceneData() {

		if ( ! this.isProcessing ) this._reset( { keepTextures: true } );

	}

	/**
     * Reset all data before processing a new scene
     * @private
     */
	_reset( { keepTextures = false } = {} ) {

		this._geometryVersion = ( this._geometryVersion ?? 0 ) + 1;
		this._disposeSpill();
		this._disposeGeometrySpill();
		this._disposeMatrixSpill();
		this._orderSpill?.store.dispose().catch( () => {} );
		this._orderSpill = null;
		this._spilledAfterLoad = false;

		// First dispose any existing resources
		if ( ! keepTextures ) this._disposeTextures();

		// Reset all containers
		this.meshes = [];
		this.vertexColors = null;
		this.geometryExtractor?.resetArrays();
		this.triangles = [];
		this._setTriangleData( null );
		this.triangleCount = 0;
		this.materials = [];
		this.meshTriangleRanges = null;
		this.maps = [];
		this.normalMaps = [];
		this.bumpMaps = [];
		this.roughnessMaps = [];
		this.metalnessMaps = [];
		this.emissiveMaps = [];
		this.displacementMaps = [];
		this.anisotropyMaps = [];
		this.transmissionMaps = [];
		this.clearcoatMaps = [];
		this.clearcoatRoughnessMaps = [];
		this.clearcoatNormalMaps = [];
		this.sheenColorMaps = [];
		this.sheenRoughnessMaps = [];
		this.iridescenceMaps = [];
		this.iridescenceThicknessMaps = [];
		this.specularIntensityMaps = [];
		this.specularColorMaps = [];
		this.diffuseTransmissionMaps = [];
		this.diffuseTransmissionColorMaps = [];
		this.diffuseRoughnessMaps = [];
		this.directionalLights = [];
		this.cameras = [];
		this.spheres = [];
		this.bvhRoot = null;
		this.bvh = null;
		this.bvhData = null;
		this.bvhIndexChunks = null;
		this.bvhIndex = null;
		this.cancelBackgroundRebuilds();
		this._sharedRefitWarned = null;
		this.instanceTable = null;
		this.lightBVHNodeData = null;
		this.lightBVHNodeCount = 0;
		this.emissiveBitTrailMap = null;

		// Reset performance metrics
		this.performanceMetrics = {
			textureCreationTime: 0,
			geometryExtractionTime: 0,
			bvhBuildTime: 0,
			blasBuildTime: 0,
			// Summed per-mesh build time reported by the workers. Divided by blasBuildTime it
			// gives how many workers were actually busy — a health signal, not a cost.
			blasWorkerTime: 0,
			tlasBuildTime: 0,
			bvhAssembleTime: 0,
			totalProcessingTime: 0
		};

	}

	_disposeTextures() {

		return disposeTextures( this );

	}

	_disposeBucketTextures() {

		return disposeBucketTextures( this );

	}

	/**
     * Rebuild only materials and textures without touching triangle/BVH data
     * @param {Object3D} object - Three.js object to extract materials from
     * @returns {Promise<SceneProcessor>} - This instance (for chaining)
     */
	rebuildMaterials( object ) {

		return rebuildMaterials( this, object );

	}

	_adoptTextureLists( extractedData ) {

		return adoptTextureLists( this, extractedData );

	}

	/**
     * Get statistics about the current state
     * @returns {Object} - Statistics object
     */
	getStatistics() {

		const baseStats = {
			triangleCount: this.triangleCount,
			materialCount: this.materials.length,
			textureCount: this.maps.length,
			lightCount: this.directionalLights.length,
			cameraCount: this.cameras.length,
			processingComplete: this.processingStage === 'complete',
			hasBVH: !! this.bvhRoot,
			hasTextures: !! this.materialData && !! this.bvh,
			useFloat32Array: this.config.useFloat32Array,
			triangleDataSize: this.triangles ? ( this.triangles.byteLength / ( 1024 * 1024 ) ).toFixed( 2 ) + 'MB' : '0MB'
		};

		// Add performance metrics
		if ( this.performanceMetrics.totalProcessingTime > 0 ) {

			baseStats.performance = {
				totalTime: this.performanceMetrics.totalProcessingTime,
				textureTime: this.performanceMetrics.textureCreationTime,
				bvhTime: this.performanceMetrics.bvhBuildTime,
				extractionTime: this.performanceMetrics.geometryExtractionTime,
				texturePercentage: ( ( this.performanceMetrics.textureCreationTime / this.performanceMetrics.totalProcessingTime ) * 100 ).toFixed( 1 ) + '%'
			};

		}

		// Add texture creator capabilities if available
		if ( this.textureCreator && this.textureCreator.capabilities ) {

			baseStats.textureCapabilities = this.textureCreator.capabilities;

		}

		return baseStats;

	}

	/**
     * Update configuration
     * @param {Object} newConfig - New configuration options
     */
	updateConfig( newConfig ) {

		Object.assign( this.config, newConfig );

		// Update component configurations
		if ( this.bvhBuilder ) {

			this.bvhBuilder.maxLeafSize = this.config.maxLeafSize;

		}

		// Note: TextureCreator auto-configures based on capabilities
		// but could be enhanced to accept runtime configuration updates

		this._log( 'Configuration updated', this.config );

	}

	_meshSource( source, what ) {

		return meshSource( this, source, what );

	}

	/**
	 * Refit BVH with updated vertex positions (same topology — no triangle add/remove).
	 * O(N) bottom-up AABB update instead of full O(N log N) SAH rebuild.
	 *
	 * @param {Float32Array|function(number, number): Float32Array} newPositions - either 9 floats
	 *   per triangle for the whole scene (meshes in `this.meshes` order), or a callback given a
	 *   mesh index and its triangle count that returns just that mesh's 9-floats-per-triangle
	 *   slice. Prefer the callback: the scene-wide form is 1,030 MB at 30M triangles.
	 * @param {Float32Array|function(number, number): Float32Array} [newNormals] - same two shapes
	 * @returns {Promise<{ refitTimeMs: number }>}
	 */
	refitBVH( newPositions, newNormals ) {

		return refitBVH( this, newPositions, newNormals );

	}

	_placementOf( meshIndex ) {

		return placementOf( this, meshIndex );

	}

	refitBLASes( affectedMeshIndices, newPositions, newNormals ) {

		return refitBLASes( this, affectedMeshIndices, newPositions, newNormals );

	}

	/**
	 * Move objects without touching their geometry: the placements a mesh contributed get new
	 * transforms, the TLAS leaves get the matching world-to-object matrices, and the TLAS boxes
	 * are refit. Triangles, BLASes and the GPU triangle buffer are all left alone.
	 *
	 * This is what a gizmo drag wants. {@link refitBLASes} exists for geometry that actually
	 * deformed; used for a rigid move it would bake the new world positions into triangles that
	 * a second placement of the same geometry may be sharing, and drag that one along too.
	 *
	 * @param {number[]} meshIndices - indices into `this.meshes`
	 * @returns {{ refitTimeMs: number, placements: number }}
	 */
	updateMeshTransforms( meshIndices ) {

		return updateMeshTransforms( this, meshIndices );

	}

	_withGroupSiblings( meshIndices ) {

		return withGroupSiblings( this, meshIndices );

	}

	_writeCopyRecord( r, p ) {

		return writeCopyRecord( this, r, p );

	}

	/**
	 * What the last {@link updateMeshTransforms} rewrote, as float ranges of the BVH for an upload: the TLAS nodes its
	 * refit touched (all of them after a full refit) and the copy records.
	 */
	takeMoveRanges() {

		return takeMoveRanges( this );

	}

	/** The copy records rewritten since the last call, as float ranges of the BVH for an upload, one a chunk. */
	takeMovedRecordRanges() {

		return takeMovedRecordRanges( this );

	}

	/** The TLAS and the group trees occupy the front of the BVH buffer, the only part a move rewrites. */
	computeTLASDirtyRange() {

		return computeTLASDirtyRange( this );

	}

	/**
	 * Computes the dirty buffer ranges for a set of affected mesh BLASes.
	 * Used for partial GPU upload after per-mesh refit instead of full buffer copy.
	 *
	 * @param {number[]} affectedMeshIndices
	 * @returns {{ triRanges: Array<{offset:number,count:number}>, bvhRanges: Array<{offset:number,count:number}> }}
	 */
	computeBLASDirtyRanges( affectedMeshIndices ) {

		return computeBLASDirtyRanges( this, affectedMeshIndices );

	}

	/**
	 * Transfers all scene data (geometry, BVH, materials, textures, emissive, lights)
	 * from this SceneProcessor to the PathTracer stage for GPU rendering.
	 *
	 * @param {import('../pathtracer/PathTracer.js').PathTracer} pathTracer
	 * @param {import('../lights/LightManager.js').LightManager} lightManager
	 * @param {import('three').Scene} meshScene
	 * @param {import('three').Texture|null} environmentTexture
	 * @param {{keepUserLights?: boolean}} [options] - an incremental rebuild keeps the lights a host added
	 * @returns {boolean} false if critical data is missing
	 */
	/**
	 * Uploads the triangle and BVH stores chunk by chunk, each awaited ({@link PathTracerStage#drainUploads}), so
	 * {@link uploadToPathTracer} adopts them rather than send a scene's worth at once. A store of one chunk, or one a
	 * spilling build already uploaded, is left to it.
	 * @param {function(Object, string=, Object=): function(number): Promise<void>} uploader
	 */
	async uploadChunks( uploader ) {

		for ( const [ records, kind ] of [[ this.triangles, 'triangles' ], [ this.bvh, 'bvh' ]] ) {

			if ( ! records?.chunks || records.chunks.length < 2 || records._gpuUpload ) continue;
			const upload = uploader( records, kind, { textureCoordinates: this.textureCoordinates, vertexColors: this.vertexColorSource() } );
			for ( let k = 0; k < records.chunks.length; k ++ ) if ( records.chunks[ k ] ) await upload( k );

		}

	}

	/**
	 * What the path tracer writes vertex colour rows from (scene/VertexColors.js), or null when no mesh shows any.
	 * @param {{ meshIndex?: number, all?: boolean }} [options] - `meshIndex`: only the mesh whose triangles this one shows;
	 *   `all`: meshes that no longer show theirs too, whose rows are cleared
	 */
	vertexColorSource( { meshIndex = null, all = false } = {} ) {

		const start = meshIndex === null ? null : this.meshTriangleRanges?.[ meshIndex ]?.start;
		const meshes = ( this.vertexColors ?? [] ).filter( ( c ) => ( all || vertexColorsOf( c.mesh ) ) && ( start === null || c.start === start ) );
		return meshes.length ? { meshes, orderOf: ( m ) => this.instanceTable?.bvhToOriginal.get( m ) ?? null } : null;

	}

	uploadToPathTracer( pathTracer, lightManager, meshScene, environmentTexture, { keepUserLights = false } = {} ) {

		if ( ! this.triangles ) {

			log.error( 'failed to get triangle data' );
			return false;

		}

		pathTracer.setTriangleData( this.triangles, this.triangleCount, { textureCoordinates: this.textureCoordinates, vertexColors: this.vertexColorSource() } );

		if ( ! this.bvh ) {

			log.error( 'failed to get BVH data' );
			return false;

		}

		pathTracer.setBVHData( this.bvh );
		pathTracer.setInstanceTable( this.instanceTable );

		if ( this.materialData ) {

			pathTracer.materialData.setMaterialData( this.materialData, this.materials.map( m => m.sources ), this.materials.map( m => m.emissiveSide ) );

		} else {

			log.warn( 'no material data, using defaults' );

		}

		if ( environmentTexture ) {

			pathTracer.environment.setEnvironmentTexture( environmentTexture );

		}

		pathTracer.materialData.setMaterialTextures( {
			srgbBuckets: this.srgbBucketTextures,
			linearBuckets: this.linearBucketTextures,
		} );
		// Hand the uuid→packed maps to materialData so runtime edits (updateMaterial) can
		// re-pack a texture's index against this scene's bucket layout.
		pathTracer.materialData.setTexturePackMaps?.( this._srgbTexPacked, this._linearTexPacked );

		if ( this.emissiveTriangleData ) {

			pathTracer.setEmissiveTriangleData(
				this.emissiveTriangleData,
				this.emissiveTriangleCount,
				this.emissiveTotalPower,
				this.emissiveBitTrailMap,
			);
			// The light buffer holds the map from here; a rebuild makes a new one.
			this._releaseBitTrailMap();

		}

		if ( this.lightBVHNodeData ) {

			pathTracer.setLightBVHData(
				this.lightBVHNodeData,
				this.lightBVHNodeCount,
			);

		}

		lightManager.transferSceneLights( meshScene, { keepUserLights } );
		return true;

	}

	/**
	 * Updates material emissive data and rebuilds emissive triangle sampling data.
	 * Returns null if no change, or the updated emissive data for GPU upload.
	 *
	 * @param {number} materialIndex
	 * @param {string} property - 'emissive' | 'emissiveIntensity'
	 * @param {*} value
	 * @returns {{ rawData: Float32Array, emissiveCount: number, totalPower: number }|null}
	 */
	updateMaterialEmissive( materialIndex, property, value ) {

		return this.updateMaterialsEmissive( [ { materialIndex, property, value } ] );

	}

	/**
	 * Several emissive edits, one rebuild (an animation keys emission every frame).
	 * @param {Array<{ materialIndex: number, property: string, value: * }>} edits
	 * @returns {object|null} GPU upload payload, or null when nothing changed
	 */
	updateMaterialsEmissive( edits ) {

		if ( ! this.emissiveTriangleBuilder ) return null;

		let changed = false;
		const tree = this.emissiveTriangleBuilder._lastTree;
		for ( const { materialIndex, property, value } of edits ) {

			const mat = this.materials[ materialIndex ];
			if ( ! mat ) continue;

			if ( property === 'emissive' ) mat.emissive = value;
			else if ( property === 'emissiveIntensity' ) mat.emissiveIntensity = value;
			else continue;

			if ( this.emissiveTriangleBuilder.updateMaterialEmissive(
				materialIndex, mat,
				this.triangles, this.materials, this.triangleCount, this.instanceTable ?? null,
			) ) changed = true;

		}

		// Emission alone (no emitter gained or lost): the same tree, its powers brought up to date.
		if ( ! changed ) return null;
		return tree && tree === this.emissiveTriangleBuilder._lastTree ? this._collectEmissivePayload( { refit: true } ) : this._collectEmissivePayload();

	}

	/**
	 * Re-read every emitter's colour, after the working space changed.
	 *
	 * `rebuildMaterials` re-packs the material buffer but leaves this list alone, and next-event
	 * estimation lights the scene from this list — so without a rebuild, emitters would be seen in
	 * the new space and cast light in the old one.
	 *
	 * @returns {object|null} GPU upload payload
	 */
	rebuildEmissiveColors() {

		if ( ! this.emissiveTriangleBuilder || ! this.triangleCount ) return null;

		this.emissiveTriangleBuilder.extractEmissiveTriangles(
			this.triangles,
			this.materials,
			this.triangleCount,
			this.instanceTable ?? null
		);
		this.emissiveTriangleBuilder.createEmissiveRawData();
		return this._collectEmissivePayload();

	}

	/**
	 * Re-derive the sampled emissive set from per-mesh visibility.
	 * @param {Set<number>|Iterable<number>} hiddenMeshIndices - meshIndex values that are world-hidden
	 * @param {boolean} force - rebuild even if the effective hidden set is unchanged
	 * @returns {object|null} GPU upload payload, or null when nothing changed
	 */
	rebuildEmissiveForVisibility( hiddenMeshIndices, force = false ) {

		if ( ! this.emissiveTriangleBuilder ) return null;

		const changed = this.emissiveTriangleBuilder.setHiddenMeshes( hiddenMeshIndices );
		if ( ! changed && ! force ) return null;

		return this._collectEmissivePayload();

	}

	/** Whether any of these meshes emits light. */
	movesEmitters( meshIndices ) {

		const emitters = this.emissiveTriangleBuilder?.emissiveMeshes;
		return !! emitters?.size && meshIndices.some( m => emitters.has( m ) );

	}

	/**
	 * Re-measure emitters at their current placements and rebuild the light hierarchy.
	 * @returns {object|null} GPU upload payload, or null when the scene has no emitters
	 */
	refreshEmissiveTransforms() {

		const builder = this.emissiveTriangleBuilder;
		if ( ! builder?.emissiveTriangles.length || ! this.instanceTable || ! this.triangles ) return null;

		builder.refreshTransforms( this.triangles, this.instanceTable );
		return this._collectEmissivePayload();

	}

	/**
	 * Rebuild the Light BVH + sorted emissive data + bit-trail map (over the visible
	 * subset) so the stochastic descent and the bounce-hit MIS re-walk stay consistent,
	 * then sync the processor fields and return the GPU upload payload.
	 * @private
	 */
	_collectEmissivePayload( { refit = false } = {} ) {

		if ( ! ( refit && this.emissiveTriangleBuilder.refitLightPowers() ) ) this.emissiveTriangleBuilder.buildLightBVH();
		this.lightBVHNodeData = this.emissiveTriangleBuilder.lightBVHNodeData;
		this.lightBVHNodeCount = this.emissiveTriangleBuilder.lightBVHNodeCount;
		this.emissiveTriangleData = this.emissiveTriangleBuilder.emissiveTriangleData;
		this.emissiveBitTrailMap = this.emissiveTriangleBuilder.emissiveBitTrailMap;
		this.emissiveTriangleCount = this.emissiveTriangleBuilder.emissiveCount;
		this.emissiveTotalPower = this.emissiveTriangleBuilder.totalEmissivePower;

		const bitTrailMap = this.emissiveBitTrailMap;
		this._releaseBitTrailMap();

		return {
			rawData: this.emissiveTriangleData,
			emissiveCount: this.emissiveTriangleCount,
			totalPower: this.emissiveTotalPower,
			bitTrailMap,
			lightBVHNodeData: this.lightBVHNodeData,
			lightBVHNodeCount: this.lightBVHNodeCount,
		};

	}

	/** Whether any triangle records or BLAS nodes are on disk (see {@link spillToDisk}). */
	get spilled() {

		return !! ( this.triangles?.spilledChunks || this.bvh?.spilledChunks || this._orderSpill );

	}

	/**
	 * Experimental memory spill: once the scene is on the GPU, moves the triangle records and the
	 * BLAS part of the BVH to disk. The TLAS stays, so visibility and rigid moves need nothing
	 * back; anything that reads triangles or BLAS nodes awaits {@link ensureResident} first.
	 * Multi-chunk scenes only — below a chunk the saving is small and the cost is not.
	 * @param {import('../addons/storage/StorageManager.js').StorageManager} storage
	 * @returns {Promise<?{bytes: number, ms: number}>} null when nothing was spilled
	 */
	spillToDisk( storage ) {

		return spillToDisk( this, storage );

	}

	/** Reads every spilled triangle record, BLAS node and order map back, then drops the scratch files. */
	ensureResident() {

		return ensureResident( this );

	}

	/** Whether the model's three.js geometry is on disk: its arrays are empty until {@link ensureGeometryResident}. */
	get geometryOnDisk() {

		return !! this._geometryOwner;

	}

	/** Reads back the three.js geometry and matrix lists a spilling build left on disk. */
	ensureGeometryResident() {

		return ensureGeometryResident( this );

	}

	/** Whether the InstancedMesh matrix lists the instance table reads are on disk (a move reads them back). */
	get matricesOnDisk() {

		return !! this._matrixSpill;

	}

	/**
	 * Reads back what moving `meshIndices` needs that a spilling build left on disk: the matrix lists, the TLAS and the
	 * copy records of those meshes. Without meshes, the matrix lists alone.
	 */
	ensureMovable( meshIndices ) {

		return ensureMovable( this, meshIndices );

	}

	_spillTLAS() {

		return spillTLAS( this );

	}

	_spillOrderMaps() {

		return spillOrderMaps( this );

	}

	/**
	 * Once the load no longer needs them (initial visibility, emitters), a spilling build's matrix lists, TLAS and order
	 * maps go to disk. Edits wait for it ({@link whenTLASEditable}, {@link ensureMovable}).
	 */
	spillAfterLoad() {

		return spillAfterLoad( this );

	}

	/**
	 * Puts back on disk what edits have read back since ({@link ensureMovable}, {@link whenTLASEditable}) — 3.7 GB after a
	 * move on the Moana island. The renderer calls it once edits have settled; skipped while one is reading.
	 */
	respill() {

		return respill( this );

	}

	/** Null when the TLAS can be edited in memory now, else a promise for when it can: it is being spilled, or is on disk. */
	whenTLASEditable() {

		return whenTLASEditable( this );

	}

	/** Whether moving `meshIndices` has to read anything back from disk first ({@link ensureMovable}). */
	needsPageInForMove( meshIndices ) {

		return needsPageInForMove( this, meshIndices );

	}

	/**
	 * Each InstancedMesh the table reads in place, with its world bounds: the union of its copies' boxes, `boxOf( entry,
	 * out )`. Its host is at the origin, so world is its own space. `missingOnly` skips a mesh that has bounds.
	 * @private
	 */
	_instancedMeshBounds( boxOf, missingOnly = false ) {

		const table = this.instanceTable;
		const adopted = new Set( table.adoptedMatrices() );
		const out = new Map();
		const box = new Float64Array( 6 );
		( this.meshes ?? [] ).forEach( ( mesh, m ) => {

			if ( ! mesh?.isInstancedMesh || ! adopted.has( mesh.instanceMatrix ) || ( missingOnly && mesh.boundingBox ) ) return;
			const run = table.placementRunOf( m );
			if ( ! run ) return;
			const b = [ Infinity, Infinity, Infinity, - Infinity, - Infinity, - Infinity ];
			for ( let p = run.start; p < run.start + run.count; p ++ ) {

				boxOf( table.entryOf( p ), box );
				for ( let a = 0; a < 3; a ++ ) {

					if ( box[ a ] < b[ a ] ) b[ a ] = box[ a ];
					if ( box[ 3 + a ] > b[ 3 + a ] ) b[ 3 + a ] = box[ 3 + a ];

				}

			}

			out.set( mesh, b );

		} );
		return out;

	}

	_disposeMatrixSpill() {

		return disposeMatrixSpill( this );

	}

	_restoreGeometry( object ) {

		return restoreGeometry( this, object );

	}

	_disposeGeometrySpill() {

		return disposeGeometrySpill( this );

	}

	_disposeSpill() {

		return disposeSpill( this );

	}

	/** The map goes to the path tracer's light buffer and is not kept here as well. */
	_releaseBitTrailMap() {

		this.emissiveBitTrailMap = null;
		if ( this.emissiveTriangleBuilder ) this.emissiveTriangleBuilder.emissiveBitTrailMap = null;

	}

	/**
	 * Copy world-space positions into `dst`, each mesh's range carried into its own space.
	 * @private
	 */
	/**
	 * Build the TLAS, off the main thread when a worker is available.
	 *
	 * The worker returns structure only; leaf payloads are filled here. On any failure the
	 * synchronous path runs instead, so a blocked or unavailable worker costs responsiveness,
	 * never a scene.
	 * @private
	 */
	/** Whether to build the TLAS over copy clusters: `config.clusterCopies`, or by default past CLUSTER_MIN_ENTRIES. @private */
	_clusterCopies( table ) {

		const choice = this.config.clusterCopies ?? 'auto';
		return choice === 'auto' ? table.entryCount >= CLUSTER_MIN_ENTRIES : choice === true;

	}

	/**
	 * The copy records behind the BLASes: each entry's world-to-object rows in cluster order, four records to three
	 * nodes, written a batch at a time and handed to the spill as the fill passes its chunks. @private
	 */
	async _writeCopyRecords( flushBVH ) {

		const table = this.instanceTable;
		const n = table.entryCount;
		const batch = 4096; // records, a multiple of 4
		const nodes = batch * RECORD_VEC4 / 4;
		const stage = new Float32Array( nodes * 16 );
		for ( let r = 0; r < n; r += batch ) {

			const count = Math.min( batch, n - r );
			stage.fill( 0 );
			for ( let i = 0; i < count; i ++ ) table.writeRecord( stage, i * RECORD_VEC4 * 4, table.repOf( table.recordEntry[ r + i ] ) );
			const at = table.recordNodeStart + r * RECORD_VEC4 / 4;
			const used = Math.ceil( count * RECORD_VEC4 / 4 );
			this.bvh.setRecords( at, used === nodes ? stage : stage.subarray( 0, used * 16 ) );
			await flushBVH?.( at + used );
			await this._turn( 'Writing copy records', r, n, 74 );

		}

	}

	async _buildTLAS( table ) {

		const clustered = table.clusterCount > 0;
		const n = clustered ? table.clusterCount : table.entryCount;

		// Below this the build is a few ms and the round trip costs more than it saves.
		if ( n >= TLAS_WORKER_MIN_ENTRIES && ! this._tlasWorkerFailed ) {

			try {

				// The worker needs a buffer it can own, and world bounds are derived anyway.
				const aabbs = clustered ? table.clusterBounds : new Float64Array( n * 6 );
				if ( ! clustered ) table.writeEntryWorldAABBs( aabbs );
				updateLoading( { status: 'Building the scene tree...', progress: 73 } );
				// A shared store takes the tree in its own chunks: no buffer of the whole tree, and no copy of it.
				const store = this.bvh?.shared ? this.bvh : null;
				const per = store?.recordsPerChunk ?? 0;
				const chunks = store ? Array.from( { length: Math.ceil( TLASBuilder.nodeCountFor( n ) / per ) }, ( _, k ) => store.chunkFor( k * per ) ) : null;
				const { tlasData, nodeCount } = await this._runTLASWorker( aabbs, n, chunks && { chunks: chunks.map( ( c ) => c.buffer ), perChunk: per } );
				for ( let node = 0; node < nodeCount; node += SLICE_RECORDS ) {

					const to = Math.min( nodeCount, node + SLICE_RECORDS );
					if ( ! chunks ) TLASBuilder.fillLeaves( tlasData, nodeCount, table, node, to );
					else for ( let from = node; from < to; ) {

						const k = ( from / per ) | 0, end = Math.min( to, ( k + 1 ) * per );
						TLASBuilder.fillLeaves( chunks[ k ], nodeCount, table, from, end, k * per );
						from = end;

					}

					await this._turn( 'Writing the scene tree', node, nodeCount, 73 );

				}

				return tlasData;

			} catch ( error ) {

				this._tlasWorkerFailed = true;
				log.warn( `TLAS worker unavailable (${error.message}); building on the main thread` );

			}

		}

		return this.tlasBuilder.build( table ).data;

	}

	/**
	 * Groups the copies into clusters across TLAS workers, as `table.clusterSteps` does on the page: one splits the top
	 * of the order into ranges, then every worker finishes ranges, largest first, in the shared `sorted`. Null, and
	 * nothing kept, when a worker fails. @private
	 */
	async _groupCopiesInWorkers( table ) {

		const n = table.entryCount, world = table.clusterWorld;
		let sorted, workers = [];
		try {

			sorted = new Int32Array( new SharedArrayBuffer( n * 4 ) );
			for ( let e = 0; e < n; e ++ ) sorted[ e ] = e;
			const count = Math.min( 8, Math.max( 1, hardwareThreads() - 1 ) );
			for ( let i = 0; i < count; i ++ ) workers.push( createWorker( TLASWorker ) );
			const run = ( worker, lo, hi, floor ) => this._workerJob( worker, { type: 'runs', sorted: sorted.buffer, world: world.buffer, lo, hi, floor } );

			updateLoading( { status: 'Grouping copies...', progress: 72 } );
			const { ranges } = await run( workers[ 0 ], 0, n, Math.ceil( n / ( count * 4 ) ) );
			const queue = [];
			for ( let i = 0; i < ranges.length; i += 2 ) queue.push( [ ranges[ i ], ranges[ i + 1 ] ] );
			queue.sort( ( a, b ) => ( b[ 1 ] - b[ 0 ] ) - ( a[ 1 ] - a[ 0 ] ) );
			await Promise.all( workers.map( async ( worker ) => {

				while ( queue.length ) {

					const [ lo, hi ] = queue.shift();
					await run( worker, lo, hi, 0 );

				}

			} ) );

		} catch ( error ) {

			log.warn( `copies grouped on the page: ${error.message}` );
			return null;

		} finally {

			workers.forEach( ( w ) => w.terminate() );

		}

		return table.finishClusters( sorted, world );

	}

	/** One message to `worker` and its answer. @private */
	_workerJob( worker, message ) {

		return new Promise( ( resolve, reject ) => {

			worker.onmessage = ( e ) => ( e.data?.error ? reject( new Error( e.data.error ) ) : resolve( e.data ) );
			worker.onerror = ( e ) => reject( new Error( e.message || 'worker error' ) );
			worker.postMessage( message );

		} );

	}

	/** @private */
	_runTLASWorker( aabbs, count, into = null ) {

		if ( ! this._tlasWorker ) this._tlasWorker = createWorker( TLASWorker );
		const worker = this._tlasWorker;

		return new Promise( ( resolve, reject ) => {

			const done = ( event ) => {

				worker.removeEventListener( 'message', done );
				worker.removeEventListener( 'error', failed );
				if ( event.data?.error ) reject( new Error( event.data.error ) );
				else resolve( event.data );

			};

			const failed = ( event ) => {

				worker.removeEventListener( 'message', done );
				worker.removeEventListener( 'error', failed );
				reject( new Error( event.message || 'worker error' ) );

			};

			worker.addEventListener( 'message', done );
			worker.addEventListener( 'error', failed );
			worker.postMessage(
				{ aabbs: aabbs.buffer, count, logLevel: workerLogLevel(), ...into },
				[ aabbs.buffer ]
			);

		} );

	}

	/** Keep the f32 view in step with the uint record buffer. @private */
	/** Keep the chunked BVH and its u32 index view in step. @private */
	_setBVHData( data ) {

		const records = ! data ? null
			: ( data instanceof ChunkedRecords
				? data
				: ChunkedRecords.adopt( [ data ], data.length / 16, 16, data.length / 16 ) );

		this.bvh = records;
		// Read by the traversal when it is built: only a folded BVH gets that code, only a clustered one the copy records.
		if ( records && this._foldLeaves ) records.foldedLeaves = true;
		if ( records && this.instanceTable?.clusterCount ) records.copyRecordBase = this.instanceTable.recordNodeStart * 4;
		this.bvhIndexChunks = records ? records.viewAs( Uint32Array ) : null;
		// Null once the BVH needs more than one chunk; hot paths use `bvh` / `bvhIndexChunks`.
		this.bvhData = records ? records.single : null;
		this.bvhIndex = this.bvhIndexChunks ? this.bvhIndexChunks.single : null;

	}

	_setTriangleData( data ) {

		const FPT = TRIANGLE_DATA_LAYOUT.FLOATS_PER_TRIANGLE;
		const records = ! data ? null
			: ( data instanceof ChunkedRecords
				? data
				: ChunkedRecords.adopt( [ data ], data.length / FPT, FPT, data.length / FPT ) );

		this.triangles = records;
		this.triangleFloatChunks = records ? records.viewAs( Float32Array ) : null;
		// Null once the scene needs more than one chunk; everything hot goes through
		// `triangles` / `triangleFloatChunks` instead.
		this.triangleData = records ? records.single : null;
		this.triangleFloats = this.triangleFloatChunks ? this.triangleFloatChunks.single : null;

	}

	_updateMeshTrianglePositions( i, meshPositions ) {

		return updateMeshTrianglePositions( this, i, meshPositions );

	}

	_patchMeshSmoothNormals( i, meshNormals ) {

		return patchMeshSmoothNormals( this, i, meshNormals );

	}

	_refitTLAS( leaves ) {

		return refitTLAS( this, leaves );

	}

	/**
	 * Schedule background BLAS rebuilds for affected meshes: each starts once its mesh has gone `REBUILD_QUIET_MS`
	 * without another refit, at most `hardwareThreads() - 1` at a time, builds a SAH BVH in a worker and swaps it into
	 * the combined buffer. One whose mesh's triangles were written while it ran is dropped.
	 *
	 * @param {number[]} meshIndices - Mesh indices to rebuild
	 * @param {Function} onSwap - Called after a successful swap (for GPU upload)
	 */
	scheduleBackgroundRebuild( meshIndices, onSwap ) {

		return scheduleBackgroundRebuild( this, meshIndices, onSwap );

	}

	_swapBLAS( meshIdx, entry, workerData, onSwap ) {

		return swapBLAS( this, meshIdx, entry, workerData, onSwap );

	}

	/**
	 * Cancel all pending background rebuilds.
	 */
	cancelBackgroundRebuilds() {

		return cancelBackgroundRebuilds( this );

	}

	/**
	 * Terminate the refit worker if active.
	 * @private
	 */
	_disposeRefitWorker() {

		if ( this._refitWorker ) {

			this._refitWorker.terminate();
			this._refitWorker = null;

		}

		this._refitSharedBuffers = null;
		this.cancelBackgroundRebuilds();

	}

	/** @private */
	_disposeTLASWorker() {

		if ( this._tlasWorker ) {

			this._tlasWorker.terminate();
			this._tlasWorker = null;

		}

	}

	/**
     * Completely dispose of all resources
     * Call this when the instance is no longer needed
     */
	dispose() {

		this._geometryVersion = ( this._geometryVersion ?? 0 ) + 1;

		this._log( 'Disposing resources' );

		// Dispose workers
		this._disposeRefitWorker();
		this._disposeTLASWorker();

		// Dispose textures
		this._disposeTextures();

		// Clear all data
		this._reset();

		// Dispose texture creator
		if ( this.textureCreator ) {

			this.textureCreator.dispose();
			this.textureCreator = null;

		}

		// Clear reference to other processing components
		this.geometryExtractor = null;
		this.bvhBuilder = null;
		this.tlasBuilder = null;
		this._blasRefitter = null;

	}

}
