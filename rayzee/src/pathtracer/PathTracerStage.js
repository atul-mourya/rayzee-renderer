import { storage, texture3D, uniform, uniformArray } from 'three/tsl';
import { StorageParts } from '../shaders/ThreePatches.js';
import { StorageInstancedBufferAttribute } from 'three/webgpu';
import { Vector2, Vector3, Matrix4, Data3DTexture, RedFormat, RGFormat, HalfFloatType, LinearFilter, ClampToEdgeWrapping } from 'three';

// Pipeline system
import { RenderStage, StageExecutionMode } from '../pipeline/RenderStage.js';

// Managers (renderer-agnostic)
import { CameraOptimizer } from './CameraOptimizer.js';
import { StorageTexturePool } from './StorageTexturePool.js';
import { UniformManager, LIGHT_FLOATS, lightListCapacity } from './UniformManager.js';
import { MaterialDataManager } from '../materials/MaterialDataManager.js';
import { EnvironmentManager } from '../environment/EnvironmentManager.js';
import { ShaderBuilder } from './ShaderBuilder.js';

// Scene building
import { SceneProcessor } from '../scene/SceneProcessor.js';
import { viewMatrixOf, projectionInverseOf } from '../scene/ViewCamera.js';
import { LightSerializer } from '../lights/LightSerializer';

// Constants
import { ENGINE_DEFAULTS as DEFAULT_STATE } from '../EngineDefaults.js';
import { ISSUE_CODES } from '../EngineIssues.js';
import { TRIANGLE_DATA_LAYOUT, CLUSTER_COPY_HIDDEN, bvhIndexView, VOLUME_LAYOUT } from '../scene/BufferLayout.js';
import { writeVertexColors, isUnlitColor } from '../scene/VertexColors.js';
import { packVolumes, packVolumeFrame, unifyGrids, growReserve, writeVolumeHeaders, volumeUniformArray } from '../scene/Volumes.js';
import { traversalStackSize } from '../bvh/TraversalStack.js';
import { TRI_GEO_ROWS, TRI_SHADE_ROWS, splitStorage } from '../shaders/Common.js';
import { buildCorners, buildWideTree, wideTraversalStack, writeTreeRecords } from './CompactLayout.js';
import { createLogger, fmt } from '../Logger.js';

// Triangles converted per staging pass: 256K is 12 + 8 MB of staging, kept for the stage's life.
const TRIANGLE_UPLOAD_SLICE = 1 << 18;
// Records a material edit uploads apart: closer runs go up as one write.
const TRIANGLE_UPLOAD_GAP = 1 << 12;
// What waits for a frame to upload it, by attribute (`_markForUpload`).
const uploadsWaiting = new WeakMap();

// Texture array layers sent per drained upload: four 2K maps.
const TEXTURE_UPLOAD_SLICE_BYTES = 64 * 2 ** 20;

// A queue that answers onSubmittedWorkDone on a timer (Firefox) keeps a few uploads in flight rather than wait a tick
// after each; one that answers at once waits after each (see drainUploads).
const SLOW_QUEUE_MS = 20;
const UPLOADS_IN_FLIGHT_SLOW = 3;
const QUEUE_PROBES = 3;
const uploadPacing = new WeakMap(); // device → { pending: Promise[], inFlight }

function pacingOf( device ) {

	let pace = uploadPacing.get( device );
	if ( ! pace ) uploadPacing.set( device, pace = { pending: [], inFlight: 0 } );
	return pace;

}

/**
 * Times `onSubmittedWorkDone` on a new device, without waiting for it: {@link paceUpload} follows the answer. Each probe
 * is sent as the last one answers, and the fastest counts: a busy page only delays an answer.
 */
export function measureUploadPacing( device ) {

	const pace = pacingOf( device );
	let fastest = Infinity;
	const probe = ( left ) => {

		const start = performance.now();
		device.queue.onSubmittedWorkDone().then( () => {

			fastest = Math.min( fastest, performance.now() - start );
			if ( left > 1 ) return probe( left - 1 );
			if ( fastest > SLOW_QUEUE_MS ) pace.inFlight = UPLOADS_IN_FLIGHT_SLOW;
			log.debug( `upload pacing: the queue answers in ${fastest.toFixed( 2 )} ms; ${pace.inFlight} uploads kept in flight` );

		}, () => {} );

	};

	probe( QUEUE_PROBES );

}

/** After an upload: resolves once no more uploads are on their way to the GPU than the queue is allowed. */
function paceUpload( device ) {

	const pace = pacingOf( device );
	const done = device.queue.onSubmittedWorkDone();
	done.catch( () => {} ); // held unawaited past a device loss
	pace.pending.push( done );
	return Promise.all( pace.pending.splice( 0, Math.max( 0, pace.pending.length - pace.inFlight ) ) ).then( () => {} );

}

/**
 * Writes `layers` layers of `data` into a texture array's GPU texture from `firstLayer`, a slice at a time, each drained
 * as {@link PathTracerStage#drainUploads} explains.
 */
async function writeTextureLayers( renderer, texture, firstLayer, data, layers ) {

	const gpu = renderer.backend.get( texture ).texture;
	if ( ! gpu ) return; // disposed meanwhile
	const { width, height } = texture.image;
	const layerBytes = data.byteLength / layers;
	const step = Math.max( 1, Math.floor( TEXTURE_UPLOAD_SLICE_BYTES / layerBytes ) );
	const { device } = renderer.backend;
	const { queue } = device;

	for ( let k = 0; k < layers; k += step ) {

		const n = Math.min( step, layers - k );
		queue.writeTexture(
			{ texture: gpu, origin: { x: 0, y: 0, z: firstLayer + k } },
			data.subarray( k * layerBytes, ( k + n ) * layerBytes ),
			{ bytesPerRow: layerBytes / height, rowsPerImage: height },
			{ width, height, depthOrArrayLayers: n }
		);
		await paceUpload( device );

	}

}

/** Writes a box of a 3D texture, `size` texels from `origin`, from `data` (`bytesPerTexel` a texel), in drained slabs. */
async function writeTextureBox( renderer, texture, origin, size, data, bytesPerTexel ) {

	const gpu = renderer.backend.get( texture ).texture;
	if ( ! gpu ) return;
	const bytes = new Uint8Array( data.buffer, data.byteOffset, data.byteLength );
	const sliceBytes = size[ 0 ] * size[ 1 ] * bytesPerTexel;
	const step = Math.max( 1, Math.floor( TEXTURE_UPLOAD_SLICE_BYTES / sliceBytes ) );
	const { device } = renderer.backend;
	const { queue } = device;
	for ( let k = 0; k < size[ 2 ]; k += step ) {

		const n = Math.min( step, size[ 2 ] - k );
		queue.writeTexture(
			{ texture: gpu, origin: { x: origin[ 0 ], y: origin[ 1 ], z: origin[ 2 ] + k } },
			bytes.subarray( k * sliceBytes, ( k + n ) * sliceBytes ),
			{ bytesPerRow: size[ 0 ] * bytesPerTexel, rowsPerImage: size[ 1 ] },
			{ width: size[ 0 ], height: size[ 1 ], depthOrArrayLayers: n }
		);
		if ( k + n < size[ 2 ] ) await paceUpload( device );

	}

}

/** TextureCreator's `layerSink`: a large bucket's layers go onto the GPU as they are packed. */
export function textureLayerSink( renderer ) {

	return {
		allocate: ( texture ) => renderer.initTexture( texture ),
		write: ( texture, firstLayer, data, layers ) => writeTextureLayers( renderer, texture, firstLayer, data, layers ),
	};

}

const log = createLogger( 'pathtracer' );


// Storage buffers the shading kernel binds besides the BVH and triangle parts: rays, hits (with the RNG state and the
// G-buffer), counters, active indices, and the scene data (materials, then lights). Measured on the compiled WGSL.
const SHADE_OTHER_BINDINGS = 5;

/** Read-only storage nodes over `parts`, one node when it is a single buffer. */
function readParts( parts, type ) {

	return splitStorage( parts.attrs.map( ( attr ) => storage( attr, type, attr.count ).toReadOnly() ), parts.elementsPerPart, type );

}

/** The `{ geo, shade }` pair kernels read triangles through (shaders/Common.js `triangleRow`). */
function triangleNodes( geo, shade, clusters = null, colorBase = null ) {

	return {
		geo: geo ? readParts( geo, 'uvec4' ) : null, shade: readParts( shade, shade.withoutUV ? 'uvec2' : 'uvec4' ), withoutUV: shade.withoutUV === true,
		clustered: clusters ? readParts( clusters, 'uvec4' ) : null,
		nodeWordRows: clusters?.nodeWordRows ?? 0,
		clusterNoLanes: clusters?.noLanes === true,
		// Where the vertex colour rows start in the shade buffer (shaders/VertexColor.js), and whether some are an unlit material's.
		colorBase: shade.colorLane ? colorBase : null,
		unlitColors: shade.unlitColors === true,
	};

}

// How long after the last move the view still counts as moving: CameraOptimizer's own delay, whose end also waits for a
// frame begun since the move.
const VIEW_SETTLE_MS = 100;

/**
 * Data layout constants
 */
const BVH_VEC4_PER_NODE = 4;

/**
 * Path Tracing Stage for WebGPU.
 *
 * Full-featured path tracing stage:
 * - BVH-accelerated ray traversal
 * - GGX/Diffuse BSDF sampling
 * - Environment lighting with importance sampling
 * - Progressive and tiled accumulation
 * - MRT outputs for denoising (normal/depth, albedo)
 * - Camera interaction mode optimization
 * - Event-driven pipeline communication
 *
 * Events emitted:
 * - pathtracer:frameComplete - When a frame finishes rendering
 * - camera:moved - When camera position/orientation changes
 * - pipeline:historyReset - temporal history from before is not comparable (render mode change)
 *
 * Textures published to context:
 * - pathtracer:color - Main color output
 * - pathtracer:normalDepth - Normal/depth buffer
 */
export class PathTracerStage extends RenderStage {

	/**
	 * @param {WebGPURenderer} renderer - Three.js WebGPU renderer
	 * @param {Scene} scene - Three.js scene
	 * @param {PerspectiveCamera} camera - Three.js camera
	 * @param {Object} options - Configuration options
	 */
	constructor( renderer, scene, camera, options = {} ) {

		super( 'PathTracer', {
			...options,
			executionMode: StageExecutionMode.ALWAYS
		} );

		const width = options.width || 1920;
		const height = options.height || 1080;

		this.camera = camera;
		this.width = width;
		this.height = height;
		this.renderer = renderer;
		this.scene = scene;
		this._vertexColorBase = uniform( 0, 'int' );
		// Set by each load (memory/SceneSpill.js planSpill): the scene goes to the GPU packed, and stays static.
		this.compactLayout = false;

		// Scene building
		this.sdfs = new SceneProcessor( { layerSink: textureLayerSink( renderer ) } );
		this.lightSerializer = new LightSerializer();

		// State management
		this.accumulationEnabled = true;
		this.isComplete = false;
		this.cameras = [];
		this.completionThreshold = 0;
		this.renderLimitMode = 'frames';
		this.renderTimeLimit = 0;

		// Initialize data textures
		this._initDataTextures();

		// Initialize storage texture pool (ping-pong compute output)
		this.storageTextures = new StorageTexturePool( 0, 0 );

		// Initialize uniforms via UniformManager
		this.uniforms = new UniformManager( width, height );

		// Define getters for every uniform so that this.maxBounces, this.frame, etc.
		// return the uniform node (backward-compat with this.X.value pattern).
		this._defineUniformGetters();

		// Initialize material data manager
		this.materialData = new MaterialDataManager( this.sdfs );
		this.materialData.callbacks.onReset = () => this.reset();
		this.materialData.callbacks.adoptMaterials = ( data ) => this._adoptMaterials( data );
		// A material edit can switch the diffuse transmission lobe on or off, which the shade kernel compiles in.
		this.materialData.callbacks.onMaterialFeaturesChanged = () => {

			this._materialFeaturesChanged = true;

		};

		// Material edits patch the per-triangle flags lane in the CPU records (`_triangleRecords`
		// when chunked, `_triangleFlat` otherwise — not sdfs.triangleData, which the PathTracerApp
		// build path never fills). The flags live in the shade rows, so only those go up again.
		this.materialData.callbacks.getTriangleData = () => ( {
			array: this._triangleFlat,
			records: this._triangleRecords,
			count: this.triangleCount,
		} );
		this.materialData.callbacks.onTriangleDataChanged = ( runs = null ) => {

			if ( ! this.triangleShadeAttr ) return;
			if ( ! runs ) return this._uploadTriangles( 0, this._triangleRecordCount, { geo: false } );
			for ( let r = 0; r < runs.length; ) {

				const start = runs[ r ][ 0 ];
				let end = start + runs[ r ][ 1 ];
				for ( r ++; r < runs.length && runs[ r ][ 0 ] - end < TRIANGLE_UPLOAD_GAP; r ++ ) end = Math.max( end, runs[ r ][ 0 ] + runs[ r ][ 1 ] );
				this._uploadTriangles( start, end - start, { geo: false } );

			}

		};

		// Initialize environment manager
		this.environment = new EnvironmentManager( this.scene, this.uniforms, this.renderer );
		this.environment.callbacks.onReset = () => this.reset();
		this.environment.callbacks.getSceneTextureNodes = () => this.shaderBuilder.getSceneTextureNodes();

		// Initialize shader composer
		this.shaderBuilder = new ShaderBuilder();

		// Initialize rendering state
		this._initRenderingState();

		// Cache frequently used objects
		this.tempVector2 = new Vector2();
		this.lastCameraMatrix = new Matrix4();
		this.lastProjectionMatrix = new Matrix4();

		// Sampler seed axis — advances per rendered frame, survives accumulation resets.
		// Pinned back to the accumulation index in deterministic mode.
		this._seedTick = 0;
		this._pinSeedToFrame = false;
		// Where a pinned seed axis rewinds to: renderFrames' firstSample.
		this._firstSample = 0;
		// Monotonic, unlike the seed axis; let observers tell a traced frame and a reset apart.
		this.tracedFrames = 0;
		this.resetCount = 0;

		// Denoising management state
		this.lastRenderMode = - 1;
		this.renderModeChangeTimeout = null;
		this.renderModeChangeDelay = 50;
		this.pendingRenderMode = null;

		// Track changes for event emission
		this.cameraChanged = false;
		// When the view was last moved, for viewIsChanging.
		this._lastViewChangeAt = - Infinity;

		// Update completion threshold
		this.updateCompletionThreshold();

	}

	/**
	 * Initialize data texture references and metadata
	 */
	_initDataTextures() {

		// Triangle data: two GPU buffers (TRI_GEO_ROWS / TRI_SHADE_ROWS rows a triangle), one
		// { geo, shade } node pair, and the CPU records they were written from.
		this.triangleGeoAttr = null;
		this.triangleShadeAttr = null;
		this._triangleRecords = null;
		this._triangleFlat = null;
		this._triangleRecordCount = 0;
		this.triangleStorageNode = null;
		this.triangleCount = 0;

		// BVH data (storage buffer for WebGPU)
		this.bvhStorageAttr = null;
		this._bvhRecords = null;
		this.bvhStorageNode = null;
		this.bvhNodeCount = 0;

		// Lights
		this.directionalLightsData = null;
		this.pointLightsData = null;
		this.spotLightsData = null;
		this.areaLightsData = null;

		// Spot light gobo (projection mask) DataArrayTexture. Owned externally
		// (GoboManager); ShaderBuilder reads via this property at graph build time
		// and refreshes the bound TextureNode in-place when it changes.
		this.goboMaps = null;

		// Spot light IES photometric profiles DataArrayTexture. Owned externally
		// (IESManager); ShaderBuilder reads via this property at graph build time
		// and refreshes the bound TextureNode in-place when it changes.
		this.iesProfiles = null;

		/**
		 * @deprecated Always resolved: the engine no longer loads blue-noise textures.
		 * @type {Promise<void>}
		 */
		this.blueNoiseReady = Promise.resolve();

		// Packed light buffer — [lightBVH nodes (4 vec4s each) | emissive triangles (2 vec4s each)]
		// emissiveVec4Offset uniform tracks the vec4-count offset where emissive data starts.
		// Initialized with dummy data so TSL compilation never sees null.
		this.lightStorageAttr = new StorageInstancedBufferAttribute( new Float32Array( 16 ), 4 );
		this.lightStorageNode = storage( this.lightStorageAttr, 'vec4', 1 ).toReadOnly();
		// Set when _rebuildLightBuffer had to grow-reallocate the attribute, or a light list grew
		// (_writeLightList): compiled kernels still bind the old one and must be rebuilt to see the new data.
		this._lightBufferRealloc = false;

		// Volumes (scene/Volumes.js): their atlas, its node, where each landed and the headers Shade reads.
		this._volumeAtlas = null;
		this._volumeAtlasNode = null;
		this._volumeEntries = [];
		this._volumeChannels = 0;
		this._volumeHeaders = uniformArray( volumeUniformArray(), 'vec4' );
		this._volumeCount = uniform( 0, 'int' );
		this._volumeAtlasInverse = uniform( new Vector3( 1, 1, 1 ) );

		// Cached CPU-side data — rebuilt into the packed buffer whenever any source changes.
		this._lbvhDataCache = null;
		this._emissiveDataCache = null;
		// Per-triangle bit-trail map (root→leaf Light BVH path, 1 float per triangleIndex); packed
		// after the emissive entries so the bounce-hit MIS path can re-walk the descent pdf.
		this._bitTrailMapCache = null;
		this._bitTrailOffset = 0;
		this._bitTrailLength = 0;

		// Per-mesh visibility is packed into the TLAS BLAS-pointer leaf's slot [2]
		// (see TLASBuilder.flatten + BVHTraversal.js). The InstanceTable holds the
		// tlasLeafIndex for each mesh so we can patch visibility in place.
		this._instanceTable = null;

		// Spheres
		this.spheres = [];

	}

	/**
	 * Dynamically defines getters for all uniform names so that
	 * this.maxBounces, this.frame, etc. return the uniform node.
	 * Also defines light buffer node getters.
	 * @private
	 */
	_defineUniformGetters() {

		const uniforms = this.uniforms;

		for ( const name of uniforms.keys() ) {

			Object.defineProperty( this, name, {
				get: () => uniforms.get( name ),
				configurable: true,
			} );

		}

		// Light buffer node getters
		const lightBuffers = uniforms.getLightBufferNodes();
		for ( const [ suffix, node ] of Object.entries( lightBuffers ) ) {

			Object.defineProperty( this, `${suffix}LightsBufferNode`, {
				get: () => node,
				configurable: true,
			} );

		}

	}

	/**
	 * Initialize rendering state
	 */
	_initRenderingState() {

		// State flags
		this.isReady = false;
		this.frameCount = 0;

	}

	/**
	 * Initialize camera movement optimizer
	 */
	_initCameraOptimizer() {

		// Create adapter interface for TSL uniforms
		const self = this;
		const materialInterface = {
			uniforms: {
				enableAccumulation: {
					get value() {

						return self.enableAccumulation.value;

					},
					set value( v ) {

						self.enableAccumulation.value = v;

					}
				},
				fireflyThreshold: {
					get value() {

						return self.fireflyThreshold.value;

					},
					set value( v ) {

						self.fireflyThreshold.value = v;

					}
				},
				cameraIsMoving: {
					get value() {

						return self.cameraIsMoving.value;

					},
					set value( v ) {

						self.cameraIsMoving.value = v;

					}
				}
			}
		};

		this.cameraOptimizer = new CameraOptimizer( this.renderer, materialInterface, {
			enabled: DEFAULT_STATE.interactionModeEnabled,
			// Nothing that costs light: the app lowers the resolution instead (PathTracerApp._applyRenderScale).
			// The firefly limit grows with sqrt(frame + 1), and every moving frame is frame 0, where it clipped
			// ~10% of an emissive-lit interior's light. ×8 is the limit a still image reaches at 64 samples:
			// lowest large-area error of the values measured, and half the extra grain of turning it off.
			qualitySettings: {
				enableAccumulation: false,
				fireflyThreshold: ( threshold ) => threshold * 8,
			},
			onEnter: () => this.emit( 'pathtracer:interactionStart' ),
			onExit: () => this.emit( 'pathtracer:interactionEnd' ),
			onReset: () => this.reset(),
		} );

	}

	/**
	 * Setup event listeners for pipeline events
	 */
	setupEventListeners() {

		this.on( 'pipeline:reset', () => {

			this.reset();

		} );

		this.on( 'pipeline:resize', ( data ) => {

			if ( data && data.width && data.height ) {

				this.setSize( data.width, data.height );

			}

		} );

	}

	// ===== PUBLIC API METHODS =====

	/**
	 * Build scene data (BVH, geometry, materials)
	 * @param {Object3D} scene - Three.js scene or object
	 */
	async build( scene ) {

		this.dispose();
		this.scene = scene;

		await this.sdfs.buildBVH( scene );
		this.cameras = this.sdfs.cameras;

		// Update uniforms with scene data
		this.updateSceneUniforms();
		this.updateLights();

		// Initialize camera optimizer after scene is built
		this._initCameraOptimizer();

		// Setup material now that we have scene data
		this.setupMaterial();

	}

	/**
	 * Update scene uniforms from SceneProcessor data
	 */
	updateSceneUniforms() {

		// Set data references
		this.setTriangleData( this.sdfs.triangleData, this.sdfs.triangleCount );
		this.setBVHData( this.sdfs.bvhData );
		this.setInstanceTable( this.sdfs.instanceTable );
		this.materialData.setMaterialData( this.sdfs.materialData, this.sdfs.materials?.map( m => m.sources ), this.sdfs.materials?.map( m => m.emissiveSide ) );

		// Material texture arrays
		this.materialData.loadTexturesFromSdfs();

		// Emissive triangles (storage buffer)
		if ( this.sdfs.emissiveTriangleData ) {

			this.setEmissiveTriangleData( this.sdfs.emissiveTriangleData, this.sdfs.emissiveTriangleCount || 0 );

		} else {

			this.emissiveTriangleCount.value = 0;

		}

		// Light BVH
		if ( this.sdfs.lightBVHNodeData ) {

			this.setLightBVHData( this.sdfs.lightBVHNodeData, this.sdfs.lightBVHNodeCount || 0 );

		} else {

			this.lightBVHNodeCount.value = 0;

		}

		// Per-mesh visibility — collect meshes from scene ordered by meshIndex
		this._meshRefs = this._collectMeshRefs( this.scene );
		this.setMeshVisibilityData( this._meshRefs );

		// Spheres
		this.spheres = this.sdfs.spheres || [];

	}

	/**
	 * Update lights from scene
	 */
	updateLights() {

		// Process scene lights
		const mockMaterial = {
			uniforms: {
				directionalLights: { value: null },
				pointLights: { value: null },
				spotLights: { value: null },
				areaLights: { value: null }
			},
			defines: {}
		};

		this.lightSerializer.processSceneLights( this.scene, mockMaterial );

		// Store light data
		this.directionalLightsData = mockMaterial.uniforms.directionalLights.value;
		this.pointLightsData = mockMaterial.uniforms.pointLights.value;
		this.spotLightsData = mockMaterial.uniforms.spotLights.value;
		this.areaLightsData = mockMaterial.uniforms.areaLights.value;

		// Update TSL uniform buffer nodes from raw Float32Array data
		this._updateLightBufferNodes();

	}

	/**
	 * Update TSL uniformArray nodes with current light Float32Array data
	 */
	_updateLightBufferNodes() {

		this._writeLightList( 'directional', this.directionalLightsData, this.numDirectionalLights );
		this._writeLightList( 'area', this.areaLightsData, this.numAreaLights );
		this._writeLightList( 'point', this.pointLightsData, this.numPointLights );
		this._writeLightList( 'spot', this.spotLightsData, this.numSpotLights );

	}

	/**
	 * In place, because the shader bakes the list's length: sized per scene it compiled a program per
	 * light count, and three.js uploads only what fits the length it was built with, so a light added
	 * after a build was dropped. A list grows only past its capacity, and that rebuilds the kernels.
	 * @private
	 */
	_writeLightList( type, data, count ) {

		const floats = LIGHT_FLOATS[ type ];
		const node = this[ `${type}LightsBufferNode` ];
		const lights = data ? Math.floor( data.length / floats ) : 0;
		const used = lights * floats;

		if ( used > node.array.length ) {

			node.array = new Float32Array( lightListCapacity( type, lights ) * floats );
			this._lightBufferRealloc = true;

		}

		if ( used > 0 ) node.array.set( data.subarray( 0, used ) );
		node.array.fill( 0, used );
		count.value = lights;

	}

	/**
	 * Packs `volumes` into the atlas and headers the shading kernel reads, in place of the last set. The kernels rebuild
	 * when what they compile changes (volumes come or go, or start to emit).
	 * @param {import('../scene/Volumes.js').Volume[]} volumes
	 */
	async setVolumes( volumes ) {

		let packed = null, atlas = null;
		if ( volumes.length > VOLUME_LAYOUT.MAX ) this.issues?.warn( ISSUE_CODES.VOLUME_DOWNSAMPLED, `${volumes.length} volumes: the first ${VOLUME_LAYOUT.MAX} are drawn`, { volumes: volumes.length } );
		if ( volumes.length ) {

			const maxDimension = this.renderer?.backend?.device?.limits?.maxTextureDimension3D ?? 2048;
			packed = packVolumes( volumes, { maxDimension } );
			if ( packed.halved.length ) this.issues?.warn( ISSUE_CODES.VOLUME_DOWNSAMPLED, `volume grids halved to fit the GPU: ${packed.halved.join( ', ' )}`, { halved: packed.halved } );
			const [ width, height, depth ] = packed.size;
			atlas = new Data3DTexture( packed.data, width, height, depth );
			atlas.format = packed.channels === 2 ? RGFormat : RedFormat;
			atlas.type = HalfFloatType;
			atlas.minFilter = atlas.magFilter = LinearFilter;
			atlas.wrapS = atlas.wrapT = atlas.wrapR = ClampToEdgeWrapping;
			atlas.generateMipmaps = false;
			atlas.unpackAlignment = 1;
			// Allocated by three.js (a version past 0), written here a slab at a time.
			atlas.needsUpdate = true;
			atlas.source.dataReady = false;
			this.renderer.initTexture( atlas );
			await writeTextureLayers( this.renderer, atlas, 0, new Uint8Array( packed.data.buffer ), depth );
			atlas.image.data = null;
			this._volumeAtlasInverse.value.set( 1 / width, 1 / height, 1 / depth );

		}

		// Swapped in whole once uploaded, read through the kernels' node: a frame meanwhile would rebuild without volumes.
		const previous = this._volumeAtlas;
		this._volumeAtlas = atlas;
		this._volumeEntries = packed?.entries ?? [];
		this._volumeChannels = packed?.channels ?? 0;
		if ( atlas && this._volumeAtlasNode ) this._volumeAtlasNode.value = atlas;
		else if ( atlas ) this._volumeAtlasNode = texture3D( atlas );
		this._volumeCount.value = this._volumeEntries.length;
		this.refreshVolumes();
		previous?.dispose();

	}

	/**
	 * Puts these volumes' current grids on the GPU: each into its slot of the atlas when it fits, else every volume is
	 * packed again with room to grow (a sequence's frame bigger than any before it).
	 * @param {import('../scene/Volumes.js').Volume[]} volumes
	 */
	async updateVolumeFrames( volumes ) {

		const grow = [], written = [];
		for ( const volume of volumes ) {

			const entry = this._volumeEntries.find( ( e ) => e.volume === volume );
			// A copy's slot, written for the one before it.
			const twin = entry && written.find( ( e ) => e.atlas === entry.atlas && e.source === volume.grid && e.sourceEmission === ( volume.emissionGrid ?? null ) );
			if ( twin ) {

				Object.assign( entry, twin, { volume } );
				continue;

			}

			const { grid, emission } = entry ? unifyGrids( volume.grid, volume.emissionGrid ?? null ) : {};
			const frame = entry && packVolumeFrame( entry, grid, emission, this._volumeChannels );
			if ( ! frame ) {

				grow.push( volume );
				continue;

			}

			entry.source = volume.grid;
			entry.sourceEmission = emission ? volume.emissionGrid : null;
			written.push( entry );
			const texel = this._volumeChannels * 2;
			await writeTextureBox( this.renderer, this._volumeAtlas, frame.voxelOrigin, frame.voxelSize, frame.voxels, texel );
			await writeTextureBox( this.renderer, this._volumeAtlas, frame.majorantOrigin, frame.majorantSize, frame.majorants, texel );

		}

		if ( grow.length ) {

			for ( const volume of grow ) volume.reserve = growReserve( volume );
			await this.setVolumes( this.volumes );

		} else this.refreshVolumes();

	}

	/** Rewrites the volumes' headers from their objects as they stand: matrices, visibility, inputs. */
	refreshVolumes() {

		writeVolumeHeaders( this._volumeHeaders.array, this._volumeEntries );

	}

	/** The volumes packed now, in their atlas's order. */
	get volumes() {

		return this._volumeEntries.map( ( entry ) => entry.volume );

	}

	/**
	 * Reset accumulation
	 */
	reset() {

		this.resetCount ++;
		this.frameCount = 0;
		this.frame.value = 0;
		this.hasPreviousAccumulated.value = 0;
		this.storageTextures.currentTarget = 0;

		// Update completion threshold
		this.updateCompletionThreshold();
		this.isComplete = false;

		// lastRenderMode is deliberately NOT invalidated here — clearing it made
		// resetHistoryOnRenderModeChange see a phantom mode change 50 ms after every reset, wiping
		// the denoisers' history. A real mode change is still caught by the renderMode comparison.

		// Only deterministic mode and lockstep readbacks rewind the seed axis; see _pinSeedToFrame.
		const rewinds = this._pinSeedToFrame || this._lockstep;
		if ( rewinds ) this._seedTick = this._firstSample;
		this._accumulationFirstSample = rewinds ? this._firstSample : null;
		this._accumulationLockstep = !! this._lockstep;

	}

	/**
	 * Set render size
	 * @param {number} width
	 * @param {number} height
	 */
	setSize( width, height ) {

		this.width = width;
		this.height = height;

		this.resolution.value.set( width, height );
		this.createStorageTextures( width, height );

	}

	/**
	 * Set accumulation enabled state
	 * @param {boolean} enabled
	 */
	setAccumulationEnabled( enabled ) {

		this.accumulationEnabled = enabled;
		this.enableAccumulation.value = enabled ? 1 : 0;

	}

	// ===== MANAGER DELEGATION METHODS =====

	/** @param {boolean} [inFrame=false] - seen by a frame already begun (see CameraOptimizer.enterInteractionMode) */
	enterInteractionMode( inFrame = false ) {

		this.cameraOptimizer?.enterInteractionMode( inFrame );

	}

	/** A frame of the render loop began (interaction mode ends only once one has since the last move). */
	noteFrame() {

		this.cameraOptimizer?.noteFrame();

	}

	setInteractionModeEnabled( enabled ) {

		this.cameraOptimizer?.setInteractionModeEnabled( enabled );

	}

	// ===== PROPERTY GETTERS =====

	get interactionMode() {

		return this.cameraOptimizer?.isInInteractionMode() ?? false;

	}

	/**
	 * Whether the view is being moved right now — the camera or a gizmo — whether or not interaction
	 * mode is on. Interaction mode answers a narrower question (may quality be reduced) and is a
	 * switch a host can turn off; what a denoiser needs to know is only whether this frame is about
	 * to be thrown away by the next move.
	 */
	get viewIsChanging() {

		return this.interactionMode || performance.now() - this._lastViewChangeAt < VIEW_SETTLE_MS;

	}

	// Called by the host loop on a frame whose reset came from the view moving.
	noteViewChanged() {

		this._lastViewChangeAt = performance.now();

	}

	// ===== TEXTURE SETTERS =====

	/**
	 * Sets the triangle data. The records stay whole on the CPU and are split into the geo and
	 * shade GPU buffers as they go up. Later calls swap the nodes' attributes, which keeps the
	 * compiled shader graph.
	 * @param {Uint32Array|import('../memory/ChunkedRecords.js').ChunkedRecords} triangleData
	 * @param {number} triangleCount - Number of triangles
	 * @param {{ textureCoordinates?: boolean, vertexColors?: Object }} [options] - `vertexColors`: SceneProcessor's vertexColorSource()
	 */
	setTriangleData( triangleData, triangleCount, { textureCoordinates = true, vertexColors = null } = {} ) {

		if ( ! triangleData ) return;

		const chunked = triangleData.chunks && triangleData.chunks.length > 1 ? triangleData : null;
		const flat = chunked ? null : ( triangleData.chunks ? triangleData.chunks[ 0 ] : triangleData );
		const records = chunked ? chunked.recordCount : Math.ceil( flat.length / TRIANGLE_DATA_LAYOUT.FLOATS_PER_TRIANGLE );
		const pre = chunked?._gpuUpload?.triangles ? chunked._gpuUpload : null;
		const { geo, shade } = pre ?? this._allocateTriangleBuffers( records, { textureCoordinates, geo: ! this.compactLayout, vertexColors } );
		const withoutUV = shade.withoutUV === true;
		const node = this.triangleStorageNode;

		if ( node && geo && node.geo && geo.attrs.length === 1 && shade.attrs.length === 1 && ! node.geo.isSplitStorage && ! node.shade.isSplitStorage && !! node.withoutUV === withoutUV && ! node.clustered
			&& !! node.colorBase === !! shade.colorLane && node.unlitColors === ( shade.unlitColors === true ) ) {

			node.geo.value = geo.attrs[ 0 ];
			node.geo.bufferCount = geo.attrs[ 0 ].count;
			node.shade.value = shade.attrs[ 0 ];
			node.shade.bufferCount = shade.attrs[ 0 ].count;

		} else {

			// Kernels rebuild with the scene (setupMaterial), so a new layout takes new nodes.
			this.triangleStorageNode = triangleNodes( geo, shade, null, this._vertexColorBase );

		}

		this._disposeClusters();
		this._clusterLeafNodes = null;
		this._geoParts = geo;
		this._shadeParts = shade;
		this.triangleGeoAttr = geo?.attrs[ 0 ] ?? null;
		this.triangleShadeAttr = shade.attrs[ 0 ];
		this._triangleRecords = chunked;
		this._triangleFlat = flat;
		this._triangleRecordCount = records;
		this.triangleCount = triangleCount;
		this._uploadTriangles( 0, records, { skipChunks: pre?.uploaded } );
		// Adopted once: a later call with these records uploads them again, in the layout it asks for.
		if ( pre ) chunked._gpuUpload = null;
		this._vertexColorBase.value = shade.colorLane ? shade.colorLane / shade.itemSize : 0;
		// These records have no room for colours, or went to disk before any were asked for: a rebuild does not ask again.
		this._vertexColorsDropped = !! vertexColors && ! shade.colorLane;
		if ( vertexColors ) this.writeVertexColors( vertexColors );

		log.debug( `${fmt.n( this.triangleCount )} triangles (storage buffer)` );

	}

	/**
	 * GPU-only geo and shade buffers for `records` triangles, in as many parts as one binding's limit needs. Without
	 * texture coordinates the shade buffer keeps only flags and mesh index, a uvec2 a triangle (shaders/Common.js
	 * `triangleRow`): 24 B a triangle less, 2.65 GB on the whole Moana island, which samples no texture. @private
	 */
	_allocateTriangleBuffers( records, { textureCoordinates = true, geo: withGeo = true, vertexColors = null } = {} ) {

		const n = Math.max( 1, records );
		const max = this._maxPartBytes();
		// The compact layout packs the corners once the BVH is final (buildClusteredCorners): no geo store is made.
		const geo = withGeo ? new StorageParts( n * TRI_GEO_ROWS * 4, TRI_GEO_ROWS * 4, max, Uint32Array ) : null;
		const lanes = textureCoordinates ? TRI_SHADE_ROWS * 4 : 2;
		// The vertex colour rows sit behind every shade record, in the one part they and the records must fit.
		const colored = !! vertexColors && withGeo && ( n * ( lanes + 4 ) + lanes ) * 4 <= max;
		const shade = new StorageParts( n * ( lanes + ( colored ? 4 : 0 ) ), lanes, max, Uint32Array, textureCoordinates ? 4 : 2 );
		shade.withoutUV = ! textureCoordinates;
		if ( colored ) {

			shade.colorLane = n * lanes;
			shade.unlitColors = vertexColors.meshes.some( isUnlitColor );

		}

		this._assertBindings( { geo: geo ? geo.attrs.length : 1, shade: shade.attrs.length, bvh: 1 } );
		geo?.create( this.renderer.backend );
		shade.create( this.renderer.backend );
		return { geo, shade };

	}

	/** Whether showing `source`'s colours takes other triangle buffers than the ones up now. */
	vertexColorsNeedBuffers( source ) {

		if ( ! source || ! this._geoParts || this._shadeParts.attrs.length > 1 || this._vertexColorsDropped ) return false;
		if ( this._triangleRecords?.chunks.some( ( chunk ) => ! chunk ) ) return false; // on disk: they cannot go up again
		const { colorLane, unlitColors } = this._shadeParts;
		return ! colorLane || ( ! unlitColors && source.meshes.some( isUnlitColor ) );

	}

	/**
	 * Writes the vertex colour rows of `source` ({@link SceneProcessor#vertexColorSource}): all of a load's, or a mesh's
	 * whose triangles changed order.
	 */
	writeVertexColors( source ) {

		const shade = this._shadeParts;
		if ( ! shade?.colorLane ) {

			this.issues?.warn( ISSUE_CODES.VERTEX_COLORS_DROPPED, 'no room for vertex colours in a scene this large, or built through disk — those surfaces show their material colour', { meshes: source.meshes.length } );
			return;

		}

		writeVertexColors( source.meshes, source.orderOf, ( first, rows, n ) => shade.write( this.renderer.backend, shade.colorLane + first * 4, rows, 0, n * 4 ) );

	}

	/**
	 * Writes triangles [start, start + count) of the CPU records into the geo and shade buffers:
	 * the first TRI_GEO_ROWS rows of each record to one, the rest to the other.
	 * @param {number} start
	 * @param {number} count
	 * @param {{ geo?: boolean, shade?: boolean, skipChunks?: Set<number>, source?: Uint32Array, sourceStart?: number }} [options]
	 *   `source` writes those records instead of reading the stage's own (a chunk being handed over).
	 * @private
	 */
	_uploadTriangles( start, count, { geo = true, shade = true, skipChunks = null, source = null, sourceStart = 0, geoParts = this._geoParts, shadeParts = this._shadeParts } = {} ) {

		if ( count <= 0 || ! shadeParts ) return;
		if ( ! geoParts ) geo = false;

		const backend = this.renderer.backend;
		const LANES = TRIANGLE_DATA_LAYOUT.FLOATS_PER_TRIANGLE;
		const GEO = TRI_GEO_ROWS * 4;
		// Without texture coordinates only the flags and mesh index lanes go up.
		const SHADE = shadeParts.withoutUV ? 2 : TRI_SHADE_ROWS * 4;
		const SHADE_FROM = LANES - SHADE;
		const records = this._triangleRecords;
		const perChunk = source ? count : records ? records.recordsPerChunk : this._triangleRecordCount;
		// One staging pair for every upload: a fresh one per chunk was churn that failed to
		// allocate on a scene already at the edge of the address space.
		const slice = TRIANGLE_UPLOAD_SLICE;
		this._triangleStaging ??= { geo: new Uint32Array( slice * GEO ), shade: new Uint32Array( slice * TRI_SHADE_ROWS * 4 ) };
		const geoStage = this._triangleStaging.geo;
		const shadeStage = this._triangleStaging.shade;

		for ( let at = start, end = start + count; at < end; ) {

			const k = source ? 0 : Math.floor( at / perChunk );
			const chunkStart = source ? start : k * perChunk;
			const chunkEnd = Math.min( end, chunkStart + perChunk );
			if ( skipChunks?.has( k ) ) {

				at = chunkEnd;
				continue;

			}

			const src = source ?? ( records ? records.chunks[ k ] : this._triangleFlat );
			if ( ! src ) throw new Error( `triangle chunk ${k} is on disk and was never uploaded` );

			const n = Math.min( slice, chunkEnd - at );
			let s = ( source ? at - start + sourceStart : at - chunkStart ) * LANES;
			for ( let i = 0, g = 0, h = 0; i < n; i ++, s += LANES ) {

				if ( geo ) for ( let l = 0; l < GEO; l ++ ) geoStage[ g ++ ] = src[ s + l ];
				if ( shade ) for ( let l = SHADE_FROM; l < LANES; l ++ ) shadeStage[ h ++ ] = src[ s + l ];

			}

			if ( geo ) geoParts.write( backend, at * GEO, geoStage, 0, n * GEO );
			if ( shade ) shadeParts.write( backend, at * SHADE, shadeStage, 0, n * SHADE );
			at += n;

		}

	}

	/**
	 * Allocates the GPU buffer for chunked `records` now and returns a function that writes one
	 * chunk into it, so a build can hand chunks over as it finishes them and let them go (the
	 * memory spill). setTriangleData / setBVHData then adopt that buffer rather than upload again.
	 * @param {import('../memory/ChunkedRecords.js').ChunkedRecords} records
	 * @returns {function(number): Promise<void>} uploads chunk k from `records.chunks[ k ]`; resolves with {@link drainUploads}
	 */
	createChunkUploader( records ) {

		// The objects' trees go to the GPU 4-wide once the load has the binary tree (buildWideBVH).
		if ( this.compactLayout ) return () => Promise.resolve();
		const parts = this._allocateBVHParts( records.recordCount * records.lanesPerRecord );
		const backend = this.renderer.backend;
		const lanesPerChunk = records.recordsPerChunk * records.lanesPerRecord;
		const uploaded = new Set();
		records._gpuUpload = { parts, uploaded };

		return k => {

			const chunk = records.chunks[ k ];
			parts.write( backend, k * lanesPerChunk, chunk, 0, chunk.length );
			uploaded.add( k );
			return this.drainUploads();

		};

	}

	/**
	 * Resolves once the GPU has taken the uploads so far ({@link paceUpload}: all but a few where the queue answers on a
	 * timer). Chrome passes each upload through a shared memory pool that grows to the most ever sent before the GPU
	 * caught up and is kept until the page closes; awaiting this after each chunk keeps it to one.
	 */
	drainUploads() {

		return paceUpload( this.renderer.backend.device );

	}

	/**
	 * Uploads freshly packed texture arrays a slice at a time. One without pixels is on the GPU already.
	 * @param {Array<import('three').DataArrayTexture|null>} textures
	 */
	async uploadTextureArrays( textures ) {

		for ( const texture of textures ) {

			const data = texture?.image?.data;
			if ( ! data ) continue;
			// three.js only allocates it.
			texture.source.dataReady = false;
			this.renderer.initTexture( texture );
			await writeTextureLayers( this.renderer, texture, 0, data, texture.image.depth );

		}

	}

	/**
	 * createChunkUploader for triangle records: both GPU buffers are allocated now and each
	 * chunk is split into them as it is handed over.
	 * @param {import('../memory/ChunkedRecords.js').ChunkedRecords} records
	 * @returns {function(number): Promise<void>}
	 */
	createTriangleChunkUploader( records, { textureCoordinates = true, vertexColors = null } = {} ) {

		const { geo, shade } = this._allocateTriangleBuffers( records.recordCount, { textureCoordinates, geo: ! this.compactLayout, vertexColors } );
		const uploaded = new Set();
		records._gpuUpload = { triangles: true, geo, shade, uploaded };
		const perChunk = records.recordsPerChunk;

		return k => {

			const first = k * perChunk;
			const count = Math.min( perChunk, records.recordCount - first );
			this._uploadTriangles( first, count, { source: records.chunks[ k ], geoParts: geo, shadeParts: shade } );
			uploaded.add( k );
			return this.drainUploads();

		};

	}

	/** Drops the CPU records edits read (triangles, tree, instance table); the GPU buffers stay drawn. */
	releaseSceneData() {

		this._triangleRecords = null;
		this._triangleFlat = null;
		this._bvhRecords = null;
		this._binaryFlat = null;
		this._instanceTable = null;
		this.materialData.releaseRuns();

	}

	/** The binary tree as one array, when it is not chunked: what edits write, whatever layout the GPU has. */
	get cpuTree() {

		return this._binaryFlat ?? this.bvhStorageAttr?.array ?? null;

	}

	/** Fresh read-only nodes over the scene's BVH and triangles, for a stage that builds a kernel of its own. */
	sceneStorageNodes() {

		if ( ! this.bvhStorageAttr || this.bvhStorageAttr.binaryOnly || ! ( this._geoParts || this._clusterParts ) ) return null;
		const bvh = this._bvhParts ? readParts( this._bvhParts, 'vec4' ) : storage( this.bvhStorageAttr, 'vec4', this.bvhStorageAttr.count ).toReadOnly();
		return { bvh, triangles: triangleNodes( this._geoParts, this._shadeParts, this._clusterParts, this._vertexColorBase ) };

	}

	/**
	 * Packs the corners in clusters (scene/TriangleClusters.js, pathtracer/CompactLayout.js) from the triangle records and
	 * the final BVH where they are. With `compactLayout` the load calls it after uploadToPathTracer, in place of the geo
	 * store it never made.
	 * @returns {Promise<Object>} the clusters' sizes
	 */
	async buildClusteredCorners() {

		this._disposeClusters();
		const { parts, stats } = await buildCorners( this );
		this._clusterParts = parts;
		this.triangleStorageNode = triangleNodes( this._geoParts, this._shadeParts, parts );
		// Stages that trace on their own (NormalDepth) rebind when this changes.
		this.triangleGeoAttr = parts.attrs[ 0 ];
		this.triangleClusterStats = stats;
		log.info( `clustered corners: ${fmt.n( stats.triangles )} triangles, ${( stats.bytes / 2 ** 30 ).toFixed( 2 )} GiB (geo store ${( stats.geoBytes / 2 ** 30 ).toFixed( 2 )} GiB), ${stats.jobs} jobs on ${stats.workers}, ${fmt.ms( stats.buildMs )}` );
		return stats;

	}

	/** @private */
	_disposeClusters() {

		for ( const attr of this._clusterParts?.attrs ?? [] ) attr.dispose();
		this._clusterParts = null;

	}

	/**
	 * The objects' trees 4-wide under the binary top level, with the copy records packed (pathtracer/CompactLayout.js),
	 * from the binary tree where it is. The load calls it under `compactLayout`, once visibility is patched in; later
	 * writes to the top level and the copy records go through {@link _writeTreeRecords}.
	 * @returns {Promise<Object>} the tree's sizes
	 */
	async buildWideBVH() {

		const { parts, attr, stats } = await buildWideTree( this );
		this.bvhStorageNode = readParts( parts, 'vec4' );
		this.bvhStorageAttr = attr;
		this._bvhParts = parts;
		this._wideBuilt = true;
		this.wideBVHStats = stats;
		log.info( `wide BVH: ${fmt.n( stats.binaryNodes - stats.topNodes )} object nodes → ${fmt.n( stats.objectNodes )}, ${( stats.bytes / 2 ** 30 ).toFixed( 2 )} GiB (binary ${( stats.binaryBytes / 2 ** 30 ).toFixed( 2 )} GiB), ${stats.jobs} jobs on ${stats.workers}, ${fmt.ms( stats.buildMs )}` );
		return stats;

	}

	/** @private */
	_bvhIndexView( f ) {

		const views = this._indexViews ??= new WeakMap();
		let idx = views.get( f );
		if ( ! idx ) views.set( f, idx = bvhIndexView( f ) );
		return idx;

	}

	/**
	 * Most bytes one storage buffer may hold: past it WebGPU hands back an invalid buffer and every write to it fails
	 * quietly, so a larger store is split into parts. `bufferPartBytes` lowers it, for tests to force several parts.
	 * @private
	 */
	_maxPartBytes() {

		const limits = this.renderer?.backend?.device?.limits;
		const max = Math.min( limits?.maxBufferSize ?? Infinity, limits?.maxStorageBufferBindingSize ?? Infinity );
		return Math.min( max, this.bufferPartBytes ?? Infinity );

	}

	/**
	 * Every part of the tree and triangle stores is a binding of its own, and the shading kernel binds them all beside
	 * SHADE_OTHER_BINDINGS others, so past the device's per-stage limit no kernel could be built: refuse before upload.
	 * @private
	 */
	_assertBindings( counts ) {

		// The latest allocation of each: a build allocates its triangles before its BVH, and the previous scene's parts
		// must not count against the next one.
		this._partCounts = { ...( this._partCounts ?? { bvh: 1, geo: 1, shade: 1 } ), ...counts };
		const { bvh, geo, shade } = this._partCounts;
		const limit = this.renderer?.backend?.device?.limits?.maxStorageBuffersPerShaderStage ?? 10;
		if ( SHADE_OTHER_BINDINGS + bvh + geo + shade <= limit ) return;
		throw new Error(
			`the scene's BVH and triangles need ${bvh + geo + shade} GPU buffers (BVH ${bvh}, triangles ${geo} + ${shade}), ` +
			`more than the ${limit - SHADE_OTHER_BINDINGS} one GPU program can bind beside the rest — load fewer triangles or copies`
		);

	}

	/** GPU-only BVH buffers for `lanes` floats, in as many parts as one binding's limit needs. @private */
	_allocateBVHParts( lanes ) {

		const parts = new StorageParts( lanes, 16, this._maxPartBytes(), Float32Array );
		this._assertBindings( { bvh: parts.attrs.length } );
		parts.create( this.renderer.backend );
		return parts;

	}

	/** Uploads chunked records into `parts`, or — for parts a build already filled — whatever it has not. @private */
	_uploadChunked( parts, records ) {

		const pre = records._gpuUpload?.parts === parts ? records._gpuUpload : null;
		const lanesPerChunk = records.recordsPerChunk * records.lanesPerRecord;
		const backend = this.renderer.backend;
		for ( let k = 0; k < records.chunks.length; k ++ ) {

			if ( pre?.uploaded.has( k ) ) continue;
			const chunk = records.chunks[ k ];
			if ( ! chunk ) throw new Error( `chunk ${k} is on disk and was never uploaded` );
			parts.write( backend, k * lanesPerChunk, chunk, 0, chunk.length );
			pre?.uploaded.add( k );

		}

	}

	/**
	 * Sets the BVH data from raw Float32Array via storage buffer.
	 * @param {Float32Array} bvhImageData - Raw BVH data from DataTexture.image.data
	 */
	setBVHData( bvhImageData ) {

		if ( ! bvhImageData ) return;

		// Same story as the triangles: past the ~2 GB array cap the nodes arrive as several
		// chunks and still become one GPU buffer.
		const chunked = bvhImageData.chunks && bvhImageData.chunks.length > 1 ? bvhImageData : null;
		const flat = chunked ? null : ( bvhImageData.chunks ? bvhImageData.chunks[ 0 ] : bvhImageData );
		const lanes = chunked ? chunked.recordCount * chunked.lanesPerRecord : flat.length;
		const vec4Count = lanes / 4;

		if ( this.compactLayout ) {

			// The tree stays here, binary, until buildWideBVH sends it to the GPU, its objects 4-wide.
			this.bvhStorageAttr = { array: flat, foldedLeaves: bvhImageData.foldedLeaves === true, copyRecordBase: bvhImageData.copyRecordBase, binaryOnly: true };
			this._binaryFlat = flat;
			this._bvhParts = null;
			this._bvhRecords = chunked;
			if ( chunked ) chunked._gpuUpload = null;
			this._wideLeafLanes = new Map();
			this._wideBuilt = false;
			this.bvhNodeCount = Math.floor( vec4Count / BVH_VEC4_PER_NODE );
			return;

		}

		this._wideBuilt = false;
		this._wide = null;
		this._binaryFlat = null;

		// A flat array keeps a CPU-backed attribute (patches go up through its update ranges); chunked records go to
		// GPU-only parts, as many as one binding's limit needs.
		const parts = chunked ? chunked._gpuUpload?.parts ?? this._allocateBVHParts( lanes ) : null;
		const attrs = parts ? parts.attrs : [ new StorageInstancedBufferAttribute( flat, 4 ) ];
		if ( ! parts ) this._assertBindings( { bvh: 1 } );

		if ( this.bvhStorageNode && attrs.length === 1 && ! this.bvhStorageNode.isSplitStorage ) {

			this.bvhStorageNode.value = attrs[ 0 ];
			this.bvhStorageNode.bufferCount = vec4Count;

		} else {

			this.bvhStorageNode = parts ? readParts( parts, 'vec4' ) : storage( attrs[ 0 ], 'vec4', vec4Count ).toReadOnly();

		}

		this.bvhStorageAttr = attrs[ 0 ];
		this.bvhStorageAttr.foldedLeaves = bvhImageData.foldedLeaves === true;
		this.bvhStorageAttr.copyRecordBase = bvhImageData.copyRecordBase;
		this.remeasureTraversalStack( bvhImageData );
		this._bvhParts = parts;
		this._bvhRecords = chunked;
		if ( chunked ) this._uploadChunked( parts, chunked );
		if ( chunked ) chunked._gpuUpload = null;

		this.bvhNodeCount = Math.floor( vec4Count / BVH_VEC4_PER_NODE );
		log.debug( `${fmt.n( this.bvhNodeCount )} BVH nodes (storage buffer)` );

	}

	/**
	 * Bind the InstanceTable used to locate each mesh's TLAS leaf for in-place
	 * visibility patching. Called by SceneProcessor during upload.
	 * @param {import('../scene/InstanceTable.js').InstanceTable} instanceTable
	 */
	setInstanceTable( instanceTable ) {

		this._instanceTable = instanceTable;

	}

	/**
	 * Initialize packed visibility for each mesh from current world-visibility.
	 * Patches the TLAS leaf slots in the combined BVH buffer that was just uploaded.
	 * @param {Array} meshes - Array of Three.js mesh objects, ordered by meshIndex
	 */
	setMeshVisibilityData( meshes ) {

		if ( ! meshes || meshes.length === 0 || ! this._instanceTable ) return;

		this._patchVisibilityFromMeshes( meshes );
		this._flushBVHEdits();

	}

	/**
	 * Resolve each placement's visibility from the object it came from. Entries are per
	 * instance, so an InstancedMesh covers a whole run of them with one authored flag.
	 * @private
	 */
	_patchVisibilityFromMeshes( meshes ) {

		const table = this._instanceTable;
		const shown = new Uint8Array( table.templateCount ); // 0 not looked up yet, 1 visible, 2 hidden

		for ( let i = 0; i < table.count; i ++ ) {

			if ( ! table.isSet[ i ] ) continue;

			const src = table.sourceMesh[ i ];
			if ( shown[ src ] === 0 ) shown[ src ] = this._isWorldVisible( meshes[ src ] ) ? 1 : 2;
			const visible = shown[ src ] === 1;
			// Leaves are written from these flags, so a placement whose flag stands has nothing to patch.
			if ( table.visible[ i ] === ( visible ? 1 : 0 ) ) continue;
			this._patchTLASLeafVisibility( i, visible );

		}

		this._patchGroupNodes();

	}

	/**
	 * Rewrites the group trees: a hidden member's child points at the empty leaf. Every copy of a group shares its
	 * tree, as every instance of an InstancedMesh shares its visibility.
	 * @private
	 */
	_patchGroupNodes() {

		const table = this._instanceTable;
		if ( ! table?.groupNodeCount || ! this.bvhStorageAttr ) return;

		table.computeGroupAABBs();
		const block = table.groupNodeBlock();
		const start = table.groupNodeStart;
		if ( this._bvhRecords ) this._bvhRecords.setRecords( start, block );
		else this.cpuTree.set( block, start * 16 );

		this._dirtyBVHLeaves ??= new Set();
		for ( let n = 0; n < table.groupNodeCount; n ++ ) this._dirtyBVHLeaves.add( start + n );

	}

	/**
	 * Update visibility for a single mesh by patching its TLAS leaf slot [2].
	 * @param {number} meshIndex
	 * @param {boolean} visible
	 */
	updateMeshVisibility( meshIndex, visible ) {

		this._whenTLASResident( () => {

			// Leaves are per placement: an InstancedMesh holds a run of them, and shifts every index after it.
			const run = this._instanceTable?.placementRunOf( meshIndex );
			let patched = false;
			for ( let p = run?.start; run && p < run.start + run.count; p ++ ) patched = this._patchTLASLeafVisibility( p, visible ) || patched;
			if ( ! patched ) return;
			this._patchGroupNodes();
			this._flushBVHEdits();

		} );

	}

	/**
	 * Recompute world-visibility for all meshes and patch TLAS leaves in place.
	 * Call this when group visibility changes at runtime.
	 */
	updateAllMeshVisibility() {

		if ( ! this._meshRefs || ! this._instanceTable ) return;

		this._whenTLASResident( () => {

			this._patchVisibilityFromMeshes( this._meshRefs );
			this._flushBVHEdits();

		} );

	}

	/**
	 * Runs `edit` once the TLAS is in memory: a spilling build of clustered copies leaves it on disk (SceneProcessor
	 * `_spillTLAS`), and the first edit reads it back, where it then stays.
	 * @private
	 */
	_whenTLASResident( edit ) {

		const records = this._bvhRecords, table = this._instanceTable;
		if ( ! records || ! table || records.isResident( 0, table.blasBase ) ) return edit();
		this._tlasReading ??= records.ensureResident( 0, table.blasBase ).finally( () => {

			this._tlasReading = null;

		} );
		this._tlasReading.then( edit );

	}

	/**
	 * Patch a single TLAS leaf's visibility flag in the combined BVH buffer.
	 * Returns true if the placement's flag or its leaf changed.
	 * @private
	 */
	_patchTLASLeafVisibility( meshIndex, visible ) {

		const table = this._instanceTable;
		if ( ! table || ! table.isSet?.[ meshIndex ] || ! this.bvhStorageAttr ) return false;

		const leaf = table.leafOfPlacement( meshIndex );
		if ( leaf < 0 ) return false;

		const changed = table.visible[ meshIndex ] !== ( visible ? 1 : 0 );
		table.visible[ meshIndex ] = visible ? 1 : 0;
		// A group copy's leaf is shared by its members: it stays in while any of them is visible.
		const shown = table.entryVisible( table.entryOf( meshIndex ) );

		// A chunked attribute owns no CPU array; write into the chunk that holds this leaf.
		const f = this._bvhRecords ? this._bvhRecords.chunkFor( leaf ) : this.cpuTree;
		const o = this._bvhRecords ? this._bvhRecords.baseOf( leaf ) : leaf * 16;
		if ( table.clusterCount ) {

			const views = this._indexViews ??= new WeakMap();
			let idx = views.get( f );
			if ( ! idx ) views.set( f, idx = bvhIndexView( f ) );
			const w = o + table.copyWordSlot( table.tlasLeafIndex[ meshIndex ] );
			const word = ( shown ? idx[ w ] & ~ CLUSTER_COPY_HIDDEN : idx[ w ] | CLUSTER_COPY_HIDDEN ) >>> 0;
			if ( word === idx[ w ] ) return changed;
			idx[ w ] = word;

		} else {

			const flag = shown ? 1.0 : 0.0;
			if ( f[ o + 2 ] === flag ) return changed;
			f[ o + 2 ] = flag;

		}

		this._dirtyBVHLeaves ??= new Set();
		this._dirtyBVHLeaves.add( leaf );
		return true;

	}

	/** Binary tree lanes [offset, offset + count), as edits leave them, to the compact layout (CompactLayout.js). @private */
	_writeTreeRecords( offset, count ) {

		writeTreeRecords( this, offset, count );

	}

	/**
	 * Push BVH edits to the GPU. A chunked attribute cannot go through three.js's dirty flag,
	 * so the touched leaves are written straight into the buffer.
	 * @private
	 */
	_flushBVHEdits() {

		if ( ! this.bvhStorageAttr ) return;
		// Not on the GPU yet: the wide build copies the edits in.
		if ( this.bvhStorageAttr.binaryOnly ) {

			this._dirtyBVHLeaves?.clear();
			return;

		}

		if ( this._wideBuilt ) {

			for ( const leaf of this._dirtyBVHLeaves ?? [] ) this._writeTreeRecords( leaf * 16, 16 );
			this._dirtyBVHLeaves?.clear();
			return;

		}

		if ( ! this._bvhRecords ) {

			// Leaves sit in the TLAS at the front; needsUpdate would re-upload every BLAS too.
			let lo = Infinity, hi = - 1;
			for ( const leaf of this._dirtyBVHLeaves ?? [] ) {

				if ( leaf < lo ) lo = leaf;
				if ( leaf > hi ) hi = leaf;

			}

			if ( hi >= 0 ) this._markForUpload( this.bvhStorageAttr, lo * 16, ( hi - lo + 1 ) * 16 );

			this._dirtyBVHLeaves?.clear();
			return;

		}

		for ( const leaf of this._dirtyBVHLeaves ?? [] ) {

			this._bvhParts.writeRecords( this.renderer.backend, this._bvhRecords, leaf * 16, 16 );

		}

		this._dirtyBVHLeaves?.clear();

	}

	/**
	 * Collect mesh references from scene, ordered by meshIndex (assigned during extraction).
	 * @param {Object3D} scene
	 * @returns {Array}
	 * @private
	 */
	_collectMeshRefs( scene ) {

		if ( ! scene ) return [];

		const meshes = [];
		scene.traverse( obj => {

			if ( obj.isMesh && obj.userData.meshIndex !== undefined ) {

				meshes[ obj.userData.meshIndex ] = obj;

			}

		} );

		return meshes;

	}

	/**
	 * Walk the parent chain to determine world-space visibility; a hidden material hides its mesh, as in three.js.
	 * @param {Object3D} object
	 * @returns {boolean}
	 * @private
	 */
	_isWorldVisible( object ) {

		if ( object?.material?.visible === false ) return false;
		while ( object ) {

			if ( ! object.visible ) return false;
			object = object.parent;

		}

		return true;

	}

	// ===== FAST BUFFER UPDATES (BVH Refit / Animation) =====

	/**
	 * Update an existing GPU storage buffer in-place (no reallocation).
	 * @param {StorageInstancedBufferAttribute} attr
	 * @param {Float32Array} data
	 * @private
	 */
	_updateStorageBuffer( attr, data ) {

		if ( ! attr ) return;
		attr.array.set( data );
		attr.clearUpdateRanges();
		this._markForUpload( attr, 0, attr.array.length );

	}

	/**
	 * Adds to what the next frame uploads of an attribute. Every write says its range, a whole one too: three.js uploads
	 * the ranges alone where there are any, so one left out, or cleared by a later write, stays old on the GPU. A range
	 * waits once however often it is written before a frame, and ranges that add up to all of it become one of everything.
	 * @private
	 */
	_markForUpload( attr, start, count ) {

		attr.version ++;
		const all = attr.array.length, { updateRanges } = attr;
		let waiting = uploadsWaiting.get( attr );
		if ( ! waiting || ! updateRanges.length ) uploadsWaiting.set( attr, waiting = { total: 0, counts: new Map() } );
		if ( waiting.counts.get( start ) >= count ) return;
		waiting.counts.set( start, count );
		waiting.total += count;
		if ( waiting.total < all ) attr.addUpdateRange( start, count );
		else {

			attr.clearUpdateRanges();
			attr.addUpdateRange( 0, all );

		}

	}

	/**
	 * Re-uploads triangles from the CPU records, adopting `triangleData` as them when given.
	 * @param {Object} [triangleData]
	 * @param {Array<{offset:number,count:number}>} [ranges] - only these, in record lanes; every triangle when omitted
	 */
	updateTriangleData( triangleData, ranges ) {

		if ( triangleData?.chunks?.length > 1 ) this._triangleRecords = triangleData;
		else if ( triangleData ) this._triangleFlat = triangleData.chunks ? triangleData.chunks[ 0 ] : triangleData;
		if ( ranges ) this.updateBufferRanges( ranges, [] );
		else this._uploadTriangles( 0, this._triangleRecordCount );

	}

	/**
	 * Update BVH node data in the existing GPU buffer.
	 * @param {Object} [bvhData]
	 * @param {Array<{offset:number,count:number}>} [ranges] - only these, in floats; every node when omitted
	 */
	/** The stack the traversal needs for the tree as it now stands; the kernels grow theirs at the next frame. */
	remeasureTraversalStack( bvhData ) {

		if ( this._wideBuilt ) this.bvhStorageAttr.traversalStack = wideTraversalStack( this );
		else if ( this.bvhStorageAttr ) this.bvhStorageAttr.traversalStack = traversalStackSize( bvhData );

	}

	updateBVHData( bvhData, ranges ) {

		if ( this._wideBuilt ) {

			if ( bvhData?.chunks?.length > 1 ) this._bvhRecords = bvhData;
			else if ( bvhData && ! this._bvhRecords ) this._binaryFlat = bvhData.chunks ? bvhData.chunks[ 0 ] : bvhData;
			if ( ! ranges ) throw new Error( 'compact layout: the whole tree cannot be uploaded again' );
			this.updateBufferRanges( [], ranges );
			return;

		}

		if ( this._bvhRecords ) {

			if ( bvhData?.chunks?.length > 1 ) this._bvhRecords = bvhData;
			if ( ranges ) this.updateBufferRanges( [], ranges );
			else this._bvhParts.writeRecords( this.renderer.backend, this._bvhRecords, 0, this._bvhRecords.recordCount * this._bvhRecords.lanesPerRecord );
			return;

		}

		const flat = bvhData?.chunks ? bvhData.chunks[ 0 ] : bvhData;
		if ( ! ranges ) {

			this._updateStorageBuffer( this.bvhStorageAttr, flat );
			return;

		}

		// The attribute keeps its own array once the refit has moved the nodes into shared memory.
		const own = this.bvhStorageAttr?.array;
		if ( flat && own && flat !== own ) for ( const r of ranges ) own.set( flat.subarray( r.offset, r.offset + r.count ), r.offset );
		this.updateBufferRanges( [], ranges );

	}

	/**
	 * Update only specific ranges of the GPU storage buffers.
	 * Uses addUpdateRange for partial GPU upload instead of full buffer copy.
	 *
	 * @param {Array<{offset: number, count: number}>} triRanges - Dirty triangle ranges (element index + count)
	 * @param {Array<{offset: number, count: number}>} bvhRanges - Dirty BVH node ranges (element index + count)
	 */
	updateBufferRanges( triRanges, bvhRanges ) {

		if ( this.triangleGeoAttr && triRanges.length > 0 ) {

			// Ranges are in lanes of the CPU records; the GPU copy is written a triangle at a time.
			const lanes = TRIANGLE_DATA_LAYOUT.FLOATS_PER_TRIANGLE;
			for ( const r of triRanges ) {

				const first = Math.floor( r.offset / lanes );
				this._uploadTriangles( first, Math.ceil( ( r.offset + r.count ) / lanes ) - first );

			}

		}

		if ( this.bvhStorageAttr && bvhRanges.length > 0 ) {

			if ( this._wideBuilt ) {

				for ( const r of bvhRanges ) this._writeTreeRecords( r.offset, r.count );

			} else if ( this._bvhRecords ) {

				for ( const r of bvhRanges ) {

					this._bvhParts.writeRecords( this.renderer.backend, this._bvhRecords, r.offset, r.count );

				}

			} else {

				for ( const r of bvhRanges ) this._markForUpload( this.bvhStorageAttr, r.offset, r.count );

			}

		}

	}

	// ===== STORAGE TEXTURES =====

	/**
	 * Creates storage textures for compute accumulation.
	 * @param {number} width
	 * @param {number} height
	 */
	createStorageTextures( width, height ) {

		if ( this.storageTextures.writeColor ) {

			// Resize existing textures — preserves JS object references
			// so the compiled compute node's bindings remain valid
			this.storageTextures.setSize( width, height );

		} else {

			// Initial creation
			this.storageTextures.create( width, height );

		}

		// Update resolution uniform
		this.resolution.value.set( width, height );

	}

	// ===== MATERIAL SETUP =====

	/**
	 * Creates the path tracing material and quad.
	 * On subsequent calls (after the first), updates texture node values
	 * in-place instead of rebuilding the entire shader to avoid TSL/WGSL
	 * compilation failures from duplicate variable names.
	 */
	setupMaterial() {

		// Ensure camera optimizer exists (build() creates it, but loadSceneData() skips build())
		if ( ! this.cameraOptimizer ) {

			this._initCameraOptimizer();

		}

		if ( ! this.triangleStorageNode ) {

			log.error( 'triangle data required' );
			return;

		}

		if ( ! this.bvhStorageNode ) {

			log.error( 'BVH data required' );
			return;

		}

		// If compute nodes already exist, update texture nodes in-place
		// instead of rebuilding the shader (avoids TSL recompilation issues)
		if ( this.isReady && this.shaderBuilder.getSceneTextureNodes() ) {

			this.shaderBuilder.updateSceneTextures( this );
			return;

		}

		this._ensureStorageTextures();

		// Build the shared scene texture nodes (prev*, adaptive, scene textures, gobo/IES) the kernels read.
		this.shaderBuilder.createSceneTextureNodes( this, this.storageTextures );

		this.isReady = true;

	}

	/**
	 * Ensure storage textures exist at correct size
	 */
	_ensureStorageTextures() {

		const canvas = this.renderer.domElement;
		const width = Math.max( 1, canvas.width || this.width );
		const height = Math.max( 1, canvas.height || this.height );

		if ( this.storageTextures.ensureSize( width, height ) ) {

			this.resolution.value.set( width, height );

		}

	}

	/**
	 * Handle canvas resize
	 */
	_handleResize() {

		const canvas = this.renderer.domElement;
		const { width, height } = canvas;

		if ( width !== this.storageTextures.renderWidth || height !== this.storageTextures.renderHeight ) {

			this.createStorageTextures( width, height );
			this.frameCount = 0;
			this._accumulationLockstep = false;

		}

		this.resolution.value.set( width, height );

	}

	/**
	 * Compare two Matrix4 with tolerance to avoid false positives from
	 * floating-point drift (e.g. OrbitControls spherical↔cartesian round-trips).
	 * @param {Matrix4} a
	 * @param {Matrix4} b
	 * @param {number} epsilon
	 * @returns {boolean} True if matrices are approximately equal
	 */
	_matricesApproxEqual( a, b, epsilon = 1e-10 ) {

		const ae = a.elements;
		const be = b.elements;
		for ( let i = 0; i < 16; i ++ ) {

			if ( Math.abs( ae[ i ] - be[ i ] ) > epsilon ) return false;

		}

		return true;

	}

	/** A camera's up as the panorama levels to it: unit, and +y exactly while it is +y. @private */
	_panoUpOf( up ) {

		return ( this._panoUpScratch ??= new Vector3() ).copy( up ).normalize();

	}

	/**
	 * Update camera uniforms
	 * @returns {boolean} True if camera changed
	 */
	_updateCameraUniforms() {

		// Only an imported camera's clip plane: `near` is the viewer's own for its default camera.
		const clipStart = Math.max( this.camera.userData?.clipStart ?? 0, 0 );

		const up = this.camera.up;
		const upChanged = up.lengthSq() > 0 && ! this._panoUpOf( up ).equals( this.panoUp.value );
		if ( ! this._matricesApproxEqual( this.lastCameraMatrix, this.camera.matrixWorld ) ||
			! this._matricesApproxEqual( this.lastProjectionMatrix, this.camera.projectionMatrixInverse ) ||
			clipStart !== this.cameraClipStart.value || upChanged ) {

			if ( upChanged ) this.panoUp.value.copy( this._panoUpOf( up ) );
			this.cameraWorldMatrix.value.copy( this.camera.matrixWorld );
			viewMatrixOf( this.camera, this.cameraViewMatrix.value );
			this.cameraProjectionMatrix.value.copy( this.camera.projectionMatrix );
			projectionInverseOf( this.camera, this.cameraProjectionMatrixInverse.value );
			this.cameraClipStart.value = clipStart;

			this.lastCameraMatrix.copy( this.camera.matrixWorld );
			this.lastProjectionMatrix.copy( this.camera.projectionMatrixInverse );

			return true;

		}

		return false;

	}

	/**
	 * Update accumulation uniforms
	 * @param {number} frameValue
	 */
	_updateAccumulationUniforms( frameValue ) {

		const currentInteractionMode = this.cameraOptimizer?.isInInteractionMode() ?? false;

		if ( this.accumulationEnabled ) {

			if ( currentInteractionMode ) {

				this.accumulationAlpha.value = 1.0;
				this.hasPreviousAccumulated.value = 0;

			} else {

				this.accumulationAlpha.value = 1 / ( frameValue + 1 );

				this.hasPreviousAccumulated.value = frameValue > 0 ? 1 : 0;

			}

		} else {

			this.accumulationAlpha.value = 1.0;
			this.hasPreviousAccumulated.value = 0;

		}

	}

	/**
	 * Publish textures to pipeline context
	 * @param {PipelineContext} context
	 * @param {Object} writeTex - The just-written StorageTexture set { color, normalDepth, albedo }
	 */
	_publishTexturesToContext( context, writeTex ) {

		context.setTexture( 'pathtracer:color', writeTex.color );
		context.setTexture( 'pathtracer:normalDepth', writeTex.normalDepth );
		context.setTexture( 'pathtracer:albedo', writeTex.albedo );

		// Not the same as the context's own `accumulatedFrames`, which counts pipeline renders — this
		// freezes when the frame retires or the camera moves, which is what a denoiser needs.
		context.setState( 'pathtracer:samples', this.frameCount );
		context.setState( 'renderMode', this.renderMode.value );
		// What a camera ray that sees nothing shows; the colour texture's alpha is 0 there in every case.
		context.setState( 'pathtracer:backdrop', this.uniforms.get( 'transparentBackground' ).value ? 'transparent'
			: this.uniforms.get( 'showBackground' ).value ? 'environment' : 'color' );

	}

	/**
	 * Emit state change events
	 */
	_emitStateEvents() {

		this.emit( 'pathtracer:frameComplete', {
			frame: this.frameCount,
			isComplete: this.isComplete
		} );

		if ( this.cameraChanged ) {

			this.emit( 'camera:moved' );
			this.cameraChanged = false;

		}

	}

	/**
	 * Update completion threshold based on render mode. The ceiling holds in 'frames' and 'time' —
	 * uncapping it under a time budget lets a generous deadline silently slow every render. Only
	 * 'timeOnly' lifts it, and only while a deadline is armed: without one nothing would stop the render.
	 */
	updateCompletionThreshold() {

		this.completionThreshold = this.renderLimitMode === 'timeOnly' && this.renderTimeLimit > 0
			? Infinity
			: this.maxSamples.value;

	}

	setRenderLimitMode( mode, timeLimit = this.renderTimeLimit ) {

		this.renderLimitMode = mode;
		this.renderTimeLimit = timeLimit;
		this.updateCompletionThreshold();

	}

	// ===== DENOISER HISTORY =====

	resetHistoryOnRenderModeChange( renderMode ) {

		if ( renderMode !== this.lastRenderMode ) {

			if ( this.renderModeChangeTimeout ) {

				clearTimeout( this.renderModeChangeTimeout );

			}

			this.pendingRenderMode = renderMode;

			this.renderModeChangeTimeout = setTimeout( () => {

				if ( this.pendingRenderMode !== null && this.pendingRenderMode !== this.lastRenderMode ) {

					this.lastRenderMode = this.pendingRenderMode;
					// History from the previous mode is not comparable.
					this.emit( 'pipeline:historyReset' );

				}

				this.renderModeChangeTimeout = null;
				this.pendingRenderMode = null;

			}, this.renderModeChangeDelay );

		}

	}

	// ===== UNIFORM & DATA SETTERS =====

	/**
	 * Generic uniform setter. Handles booleans (→ int 0/1),
	 * vectors/matrices (→ .copy()), and plain scalars automatically.
	 * @param {string} name - Uniform name (e.g. 'maxBounces', 'showBackground')
	 * @param {*} value
	 */
	setUniform( name, value ) {

		this.uniforms.set( name, value );

	}

	/** @deprecated No shader reads a blue-noise texture any more; kept so existing callers do not break. */
	setBlueNoiseTexture() {}

	/**
	 * Takes the material block into the scene data buffer, in front of the light data, and hands the buffer back as
	 * the material storage. @private
	 */
	_adoptMaterials( data ) {

		this._materialFloats = data.length;
		this._pendingMaterials = data;
		this._rebuildLightBuffer();
		return { attr: this.lightStorageAttr, node: this.lightStorageNode };

	}

	/**
	 * Rebuild the scene data buffer: [ materials | lightBVH (LBVH_STRIDE vec4s per node) | emissive (EMISSIVE_STRIDE
	 * vec4s per entry) | bit-trail map ]. One binding for materials and lights: Shade's ten were all spoken for. The
	 * light offsets are within the light data, which starts at `lightVec4Offset`.
	 *
	 * The compiled wavefront kernels bind the attribute that existed at kernel-build
	 * time and NEVER pick up a `lightStorageNode.value` reassignment — so runtime
	 * updates MUST write in-place into the bound attribute. Only grow-reallocate when the data outgrows capacity, and
	 * flag it so the kernels get rebuilt against the new attribute. Materials are edited in place (MaterialDataManager)
	 * and carried over as they stand; only a new material block replaces them.
	 * @private
	 */
	_rebuildLightBuffer() {

		const LBVH_STRIDE = 4; // vec4s per LBVH node — must match LightBVHSampling.js
		const lbvh = this._lbvhDataCache;
		const emis = this._emissiveDataCache;
		const held = this.lightStorageAttr?.array;
		const matLen = this._materialFloats ?? 0;
		const materials = this._pendingMaterials ?? ( held && matLen ? held.subarray( 0, matLen ) : null );
		this._pendingMaterials = null;
		const lbvhLen = lbvh ? lbvh.length : 0;
		const emisLen = emis ? emis.length : 0;
		// The bit-trail map (4 B a triangle) lives only in the light buffer: without a new one, the current one stays
		// where it is when nothing before it changed size (a light tree refit), else is carried over from there.
		const kept = ! this._bitTrailMapCache && held && this._bitTrailLength > 0 && this._bitTrailOffset === matLen + lbvhLen + emisLen ? this._bitTrailLength : 0;
		const carried = () => held.slice( this._bitTrailOffset, this._bitTrailOffset + this._bitTrailLength );
		let trail = this._bitTrailMapCache ?? ( held && this._bitTrailLength && ! kept ? carried() : null );
		this._bitTrailMapCache = null;
		// Bit-trail map packs 4 trails per vec4 → pad to a vec4 boundary.
		const trailPadded = Math.ceil( ( trail ? trail.length : kept ) / 4 ) * 4;

		// Ensure at least a minimal non-empty buffer so GPU allocation remains valid.
		const totalLen = Math.max( matLen + lbvhLen + emisLen + trailPadded, 4 );
		const reuse = this.lightStorageAttr && totalLen <= this.lightStorageAttr.array.length && this._builtMaterialFloats === matLen;

		if ( reuse ) {

			// In-place update of the bound attribute. Stale floats past the new data
			// are unreachable — all reads are gated by the count/offset uniforms.
			const arr = this.lightStorageAttr.array;
			const newMaterials = materials && materials.buffer !== arr.buffer;
			if ( newMaterials ) arr.set( materials, 0 );
			if ( lbvh ) arr.set( lbvh, matLen );
			if ( emis ) arr.set( emis, matLen + lbvhLen );
			if ( trail ) arr.set( trail, matLen + lbvhLen + emisLen );
			// A range, not the whole buffer: a material edit's own range may be pending beside it (pitfall 13). A map
			// left in place is not sent again.
			const from = newMaterials ? 0 : matLen;
			this.lightStorageAttr.addUpdateRange( from, ( kept ? matLen + lbvhLen + emisLen : totalLen ) - from );
			this.lightStorageAttr.needsUpdate = true;

		} else {

			if ( kept ) trail = carried();
			const combined = new Float32Array( totalLen );
			if ( materials ) combined.set( materials, 0 );
			if ( lbvh ) combined.set( lbvh, matLen );
			if ( emis ) combined.set( emis, matLen + lbvhLen );
			if ( trail ) combined.set( trail, matLen + lbvhLen + emisLen );

			this.lightStorageAttr = new StorageInstancedBufferAttribute( combined, 4 );
			this.lightStorageNode.value = this.lightStorageAttr;
			this.lightStorageNode.bufferCount = combined.length / 4;
			if ( this.materialData && this.materialData.materialStorageNode === this.lightStorageNode ) this.materialData.materialStorageAttr = this.lightStorageAttr;

			// Already-compiled kernels still bind the old attribute — request a rebuild.
			// (During scene load this is a no-op: setupMaterial rebuilds kernels anyway.)
			this._lightBufferRealloc = true;

		}

		this._builtMaterialFloats = matLen;
		this.lightVec4Offset.value = matLen / 4;
		// Offset (in vec4 elements) where emissive data starts.
		this.emissiveVec4Offset.value = ( this.lightBVHNodeCount.value || 0 ) * LBVH_STRIDE;
		// Offset (in vec4 elements) where the bit-trail map starts (lbvhLen + emisLen are float
		// counts, both multiples of 4, so this divides cleanly).
		this.reverseMapVec4Offset.value = ( lbvhLen + emisLen ) / 4;
		this._bitTrailOffset = matLen + lbvhLen + emisLen;
		this._bitTrailLength = trail ? trail.length : kept;

	}

	/**
	 * The light data as kernels read it: the scene data buffer behind the materials. One binding with the materials,
	 * whichever of the two a kernel reads.
	 */
	get lightDataNode() {

		const node = this.lightStorageNode, base = this.lightVec4Offset;
		return { isLightData: true, node, element: ( index ) => node.element( base.add( index ) ) };

	}

	setEmissiveTriangleData( emissiveData, count, totalPower = 0, bitTrailMap = null ) {

		if ( ! emissiveData ) return;

		this._emissiveDataCache = emissiveData;
		if ( bitTrailMap ) this._bitTrailMapCache = bitTrailMap;
		this.emissiveTriangleCount.value = count;
		this.emissiveTotalPower.value = totalPower;
		this._rebuildLightBuffer();
		log.debug( `${fmt.n( count )} emissive triangles · totalPower ${totalPower.toFixed( 4 )} (storage buffer)` );

	}

	setLightBVHData( nodeData, nodeCount ) {

		if ( ! nodeData ) return;

		this._lbvhDataCache = nodeData;
		this.lightBVHNodeCount.value = nodeCount;
		this._rebuildLightBuffer();
		log.debug( `light BVH ${fmt.n( nodeCount )} nodes` );

	}

	// ===== UTILITY METHODS =====

	updateUniforms( updates ) {

		let hasChanges = false;

		for ( const [ key, value ] of Object.entries( updates ) ) {

			if ( this[ key ] && this[ key ].value !== undefined ) {

				if ( this[ key ].value !== value ) {

					this[ key ].value = value;
					hasChanges = true;

				}

			}

		}

		if ( hasChanges ) {

			this.reset();

		}

	}

	async rebuildMaterials( scene ) {

		if ( ! this.sdfs ) {

			throw new Error( "Scene not built yet. Call build() first." );

		}

		try {

			log.debug( 'material rebuild started' );

			const mat = this.materialData;
			const previous = [ ...( mat.srgbBuckets ?? [] ), ...( mat.linearBuckets ?? [] ) ];
			await this.sdfs.rebuildMaterials( scene );
			// Before the new material data: frames traced meanwhile keep the old arrays and the indices into them.
			await this.uploadTextureArrays( [ ...( this.sdfs.srgbBucketTextures ?? [] ), ...( this.sdfs.linearBucketTextures ?? [] ) ] );
			// Materials and textures only. `sdfs` is not the processor that built the scene
			// (PathTracerApp._sdf is), so re-uploading everything from it put its empty emissive
			// data and instance table in place of the scene's: emitters stopped being sampled.
			this.materialData.setMaterialData( this.sdfs.materialData, this.sdfs.materials?.map( m => m.sources ), this.sdfs.materials?.map( m => m.emissiveSide ) );
			this.materialData.loadTexturesFromSdfs();
			this.shaderBuilder.updateSceneTextures( this );
			this.updateLights();
			this.reset();
			// The arrays bound before (the load's, or this processor's last) once nothing binds them: kept, they doubled texture memory.
			const bound = new Set( [ ...( mat.srgbBuckets ?? [] ), ...( mat.linearBuckets ?? [] ) ] );
			for ( const texture of previous ) if ( texture && ! bound.has( texture ) ) texture.dispose();

			log.debug( 'material rebuild complete' );

		} catch ( error ) {

			log.error( 'material rebuild failed:', error );

			try {

				log.warn( 'attempting recovery by resetting the path tracer' );
				this.reset();

			} catch ( recoveryError ) {

				log.error( 'recovery failed:', recoveryError );

			}

			throw error;

		}

	}

	// ===== DISPOSE =====

	/**
	 * Disposes of GPU resources.
	 */
	dispose() {

		// Clear timeouts
		if ( this.renderModeChangeTimeout ) {

			clearTimeout( this.renderModeChangeTimeout );
			this.renderModeChangeTimeout = null;

		}

		// Dispose managers
		this.cameraOptimizer?.dispose();
		this.materialData?.dispose();
		this.environment?.dispose();
		this.shaderBuilder?.dispose();
		this.uniforms?.dispose();

		// Dispose storage textures
		this.storageTextures?.dispose();

		// Dispose textures
		this.placeholderTexture?.dispose();
		this._volumeAtlas?.dispose();
		this._volumeAtlas = this._volumeAtlasNode = null;
		this._volumeEntries = [];

		// Clear data references
		this.triangleGeoAttr = null;
		this.triangleShadeAttr = null;
		this._triangleStaging = null;
		this._triangleRecords = null;
		this._triangleFlat = null;
		this._triangleRecordCount = 0;
		this.triangleStorageNode = null;
		this.bvhStorageAttr = null;
		this._bvhRecords = null;
		this.bvhStorageNode = null;
		this.placeholderTexture = null;

		this.isReady = false;

	}

}
