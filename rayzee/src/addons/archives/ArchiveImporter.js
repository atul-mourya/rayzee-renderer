/**
 * Scene archives (.zip, .tar, .tar.gz) and the pbrt scenes in them — `rayzee/addons/archives`. The asset loader reads
 * single files itself; an archive needs this importer installed on it (PathTracerApp installs it):
 *
 * @example
 * import { ArchiveImporter } from 'rayzee/addons/archives';
 * renderer.assetLoader.setArchiveImporter( new ArchiveImporter( renderer.assetLoader ) );
 */

import { FloatType, EquirectangularReflectionMapping, Texture, SRGBColorSpace, NoColorSpace, RepeatWrapping, LoadingManager, Group, Box3, MeshPhysicalMaterial, DataTexture, DoubleSide } from 'three';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { strFromU8 } from 'three/addons/libs/fflate.module.js';
import {
	detectArchiveKind, readTarGz, elementFilter, isSceneFileElement, listArchiveElements, openTar, indexTarHeaders, openFolder } from './ArchiveReader.js';
import { openZip, readZipDirectory } from './ZipReader.js';
import { unpackTarGz, loadTarIndex, saveTarIndex } from './ArchiveCache.js';
import { setEnvironmentSource } from '../../storage/CDFCache.js';
import { fileIdentity, folderIdentity, identityKey, sampleHash } from '../../storage/FileIdentity.js';
import { ENGINE_AREAS, worthStoring } from '../../storage/StorageAreas.js';
import { encodeSceneGraph, writeSceneGraph, decodeSceneGraph, SceneGraphUnsupported, SCENE_GRAPH_FORMAT, ARCHIVE_PATH, ARCHIVE_LOADER } from './SceneGraphCodec.js';
import { VERSION } from '../../Version.js';
import { loadPBRTScene, pickEntryPath, VirtualFS, PBRT_BUILD_REVISION, texturePixels } from './pbrt/index.js';
import { loadUSDScene, listUSDRootLayers, listUSDParts, USDFiles, USDStage, USD_LAYER, USD_BUILD_REVISION, MATERIALX, materialXPreview, materialXSettings, setMaterialXSetting } from './usd/index.js';
import { exrColorSpace, rec709From } from './pbrt/PBRTMaterials.js';
import { extractSceneMetadata } from '../../loaders/SceneMetadata.js';
import { convertLinearPixels } from '../../loaders/AssetLoader.js';
import { ISSUE_CODES, ISSUE_SEVERITY, EngineIssueError } from '../../EngineIssues.js';
import { ARCHIVE_FORMATS } from '../../loaders/ArchiveFormats.js';
import { withHostWorker, getPlatform, nextTask, timeSlicer } from '../../Platform.js';
import { platformImageFromBytes, platformImagePlaceholder, imageHeaderSize, IMAGE_HEADER_BYTES } from '../../loaders/PlatformImageLoader.js';
import { setImageReader } from '../../materials/TextureCreator.js';
import { straightBitmap } from '../../materials/UnpremultipliedPixels.js';
import { SAFE_SCENE_BYTES, estimateSceneBytes } from '../../memory/HostMemory.js';
import { updateLoading } from '../../EngineEvents.js';
import { createLogger } from '../../Logger.js';
import { frameRuns } from '../../loaders/FrameSequence.js';

const log = createLogger( 'archive' );

const MTL_TEXTURE_TIMEOUT_MS = 30000;
const MAIN_MODEL_FILES = [ 'scene.gltf', 'scene.glb', 'model.gltf', 'model.glb', 'main.gltf', 'main.glb', 'asset.gltf', 'asset.glb' ];

// An entry is bytes already read, or a Blob read only when a loader asks for it.
const asBlob = entry => ( entry instanceof Blob ? entry : new Blob( [ entry ], { type: 'application/octet-stream' } ) );
// Bytes that hold no larger buffer alive (an in-memory archive's view is copied out); a Blob as it is.
const ownBytes = entry => ( entry instanceof Uint8Array && entry.byteLength !== entry.buffer.byteLength ? entry.slice() : entry );
/** A compressed archive entry, inflated each time it is read: as a Blob it was inflated up front and held. */
class PackedEntry {

	constructor( size, read ) {

		this.size = size;
		this.read = read;

	}

}

const bytesOf = async entry => ( entry instanceof Blob ? new Uint8Array( await entry.arrayBuffer() ) : entry instanceof PackedEntry ? entry.read() : entry );
const textOf = async entry => ( entry instanceof Blob ? entry.text() : strFromU8( entry ) );
const joinPath = ( dir, ref ) => {

	const out = [];
	for ( const part of `${dir}/${ref}`.split( '/' ) ) {

		if ( part === '..' ) out.pop();
		else if ( part && part !== '.' ) out.push( part );

	}

	return out.join( '/' );

};

const imageKind = ( fname ) => {

	const ext = fname.split( '.' ).pop().toLowerCase();
	return [ 'exr', 'hdr', 'pfm', 'tga' ].includes( ext ) ? ext : 'drawable';

};

// What `_pbrtTextureFromBytes` makes of a png / jpg / webp / gif / bmp, pixels or none.
const drawableTexture = ( tex ) => {

	tex.colorSpace = SRGBColorSpace;
	tex.wrapS = tex.wrapT = RepeatWrapping;
	tex.needsUpdate = true;
	return tex;

};

const bufferOf = async entry => {

	const bytes = await bytesOf( entry );
	return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;

};

/**
 * Unpacked size past which a multi-part scene archive asks which parts to load rather than
 * taking all of them. Not a hard limit — picking every part is a valid answer.
 *
 * Measured on Moana: a 7.5 GB archive of 15 parts parses to 40M triangles and ~7.3 GB of CPU
 * memory, which loads on a freshly started browser and fails on one that has been up a while.
 * Anything near that is worth a question, because the failure past it kills the tab rather than
 * throwing. Override per load with `promptBytes`.
 */
export const ARCHIVE_ELEMENT_PROMPT_BYTES = 4_000_000_000;

/** The same question for a USD scene, in USD layer bytes: binary layers hold far more geometry a byte than pbrt text. */
const USD_ELEMENT_PROMPT_BYTES = 1_000_000_000;

const dirOf = ( path ) => path.slice( 0, path.lastIndexOf( '/' ) + 1 );
const stemOf = ( path ) => path.slice( path.lastIndexOf( '/' ) + 1 ).replace( /\.[^.]+$/, '' );
const LOD_SUFFIX = /_LOD(\d+)$/i;
const IMAGE_FILE = /\.(png|jpe?g|webp|tga|bmp|gif|exr)$/i;
const OWN_MAPS = [ 'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'bumpMap', 'alphaMap' ];

// A texture's role by the last word(s) of its name: Megascans, Poly Haven and ambientCG name them so.
const TEXTURE_ROLES = [
	[ 'map', /^(base_?colou?r|albedo|diffuse|diff|colou?r)$/i ],
	[ 'normalMap', /^(normal|normal_?gl|nor_?gl)$/i ],
	[ 'normalDX', /^(normal_?dx|nor_?dx)$/i ],
	[ 'roughnessMap', /^(roughness|rough)$/i ],
	[ 'metalnessMap', /^(metal|metallic|metalness)$/i ],
	[ 'opacity', /^(opacity|alpha)$/i ],
	[ 'translucency', /^translucency$/i ],
];

function textureRole( path ) {

	// Resolution and format words go; a billboard's maps are for its lowest-detail card.
	const words = stemOf( path ).split( /[_\-. ]+/ ).filter( ( w ) => w && ! /^(\d+k|lod\d+|jpe?g|png)$/i.test( w ) );
	if ( words.some( ( w ) => /^billboard$/i.test( w ) ) ) return null;
	for ( const n of [ 2, 1 ] ) {

		if ( words.length < n ) continue;
		const role = TEXTURE_ROLES.find( ( [ , pattern ] ) => pattern.test( words.slice( - n ).join( '_' ) ) );
		if ( role ) return { role: role[ 0 ], prefix: words.slice( 0, - n ).join( '_' ).toLowerCase() };

	}

	return null;

}

/** The textures in a model's folder by role, each the one sharing most of the model's name, then the largest. */
function textureSet( modelPath, files ) {

	const dir = dirOf( modelPath );
	const stem = stemOf( modelPath ).replace( LOD_SUFFIX, '' ).toLowerCase();
	const shared = ( s ) => {

		let n = 0;
		while ( n < s.length && s[ n ] === stem[ n ] ) n ++;
		return n;

	};

	const best = {};
	for ( const file of files ) {

		if ( dirOf( file ) !== dir || ! IMAGE_FILE.test( file ) ) continue;
		const found = textureRole( file );
		if ( ! found ) continue;
		const score = shared( found.prefix ) * 1e6 + Number( /(?:^|[_-])(\d+)k(?=[_.-]|$)/i.exec( stemOf( file ) )?.[ 1 ] ?? 0 );
		if ( ! best[ found.role ] || score > best[ found.role ].score ) best[ found.role ] = { file, score };

	}

	const roles = Object.keys( best );
	return roles.length ? Object.fromEntries( roles.map( ( role ) => [ role, best[ role ].file ] ) ) : null;

}

/**
 * An asset kit's models — no scene file, the shallowest models in two or more folders — each object once: its lowest
 * LOD, and glTF first where one object comes in several formats. Null when the archive is not one.
 */
function kitPaths( models ) {

	const byObject = new Map();
	for ( const path of models ) {

		if ( USD_LAYER.test( path ) ) continue;
		const object = stemOf( path ).replace( LOD_SUFFIX, '' ).toLowerCase();
		if ( ! byObject.has( object ) ) byObject.set( object, [] );
		byObject.get( object ).push( path );

	}

	const picked = [];
	const lod = ( path ) => Number( LOD_SUFFIX.exec( stemOf( path ) )?.[ 1 ] ?? 0 );
	for ( const paths of byObject.values() ) {

		const extension = ( paths.find( ( p ) => /\.(gltf|glb)$/i.test( p ) ) ?? paths[ 0 ] ).split( '.' ).pop().toLowerCase();
		const byFolder = new Map();
		for ( const path of paths ) {

			if ( path.split( '.' ).pop().toLowerCase() !== extension ) continue;
			const held = byFolder.get( dirOf( path ) );
			if ( ! held || lod( path ) < lod( held ) ) byFolder.set( dirOf( path ), path );

		}

		picked.push( ...byFolder.values() );

	}

	const depth = ( path ) => path.split( '/' ).length;
	const top = Math.min( ...picked.map( depth ) );
	const kit = picked.filter( ( path ) => depth( path ) === top );
	return new Set( kit.map( dirOf ) ).size > 1 ? kit : null;

}

/** Sets models out in rows on the ground, largest first, a quarter of a typical one's width apart. */
function layOut( models ) {

	const items = models.map( ( model ) => {

		model.updateMatrixWorld( true );
		const box = new Box3().setFromObject( model );
		return { model, box, width: box.max.x - box.min.x, depth: box.max.z - box.min.z };

	} ).filter( ( item ) => ! item.box.isEmpty() );
	if ( items.length === 0 ) return models;

	items.sort( ( a, b ) => Math.max( b.width, b.depth ) - Math.max( a.width, a.depth ) );
	const sizes = items.map( ( item ) => Math.max( item.width, item.depth ) ).sort( ( a, b ) => a - b );
	const gap = 0.25 * sizes[ sizes.length >> 1 ];
	const rowLength = Math.sqrt( items.reduce( ( sum, item ) => sum + ( item.width + gap ) * ( item.depth + gap ), 0 ) );

	let x = 0, z = 0, rowDepth = 0;
	for ( const item of items ) {

		if ( x > 0 && x + item.width > rowLength ) {

			x = 0;
			z += rowDepth + gap;
			rowDepth = 0;

		}

		item.model.position.x += x - item.box.min.x;
		item.model.position.y -= item.box.min.y;
		item.model.position.z += z - item.box.min.z;
		x += item.width + gap;
		rowDepth = Math.max( rowDepth, item.depth );

	}

	return models;

}

/** The .pbrt file a chosen part names, if one does: that scene is the one to load. */
const sceneFileElement = ( element ) => ( Array.isArray( element ) ? element : [ element ] ).find( isSceneFileElement ) ?? null;

export class ArchiveImporter {

	/** The archive formats it adds to the loader's. */
	static FORMATS = ARCHIVE_FORMATS;

	/** @param {import('../../loaders/AssetLoader.js').AssetLoader} loader - the loader it reads archives for */
	constructor( loader ) {

		this.loader = loader;
		this._store = null;
		this.lastPBRTStats = null;
		this.lastUSDStats = null;

	}

	/** Abandons a parsed scene the engine has not accepted: the model it was for is gone, or its load failed. */
	release() {

		this._store?.decide( false );
		this._store = null;

	}

	/** First bytes of a file, without pulling the whole thing into memory. */
	async _readHead( file, bytes = 512 ) {

		if ( file instanceof Uint8Array ) return file.subarray( 0, bytes );
		if ( typeof file.slice === 'function' && typeof file.arrayBuffer === 'function' ) {

			return new Uint8Array( await file.slice( 0, bytes ).arrayBuffer() );

		}

		return new Uint8Array( ( await this.loader.readFileAsArrayBuffer( file ) ).slice( 0, bytes ) );

	}

	/**
	 * Enumerates a TAR/TAR.GZ archive without keeping any of it, so a caller can offer a
	 * choice before committing memory. ZIP archives are random-access and report directly.
	 * @returns {Promise<{kind:string, root:string|null, elements:Array, entryCount:number, totalBytes:number}>}
	 */
	async inspectArchive( file ) {

		const kind = detectArchiveKind( await this._readHead( file ) );
		const scanning = p => updateLoading( {
			isLoading: true, status: `Scanning archive… ${( p.bytes / 1e9 ).toFixed( 1 )} GB`, progress: 4
		} );

		let listing;
		if ( kind === 'gzip' ) {

			const unpacked = await this._unpackGzip( file, file.name );
			if ( unpacked ) {

				listing = unpacked.index.listing;
				unpacked.release();

			} else {

				( { listing } = await readTarGz( file, { filter: () => false, onProgress: scanning } ) );

			}

		} else if ( kind === 'tar' ) {

			listing = ( await loadTarIndex( file, this.loader.storage ) )?.listing ?? await indexTarHeaders( file, { onProgress: scanning } );

		} else {

			listing = ( await readZipDirectory( file ) ).map( e => ( { path: e.name, size: e.size } ) );

		}

		const { root, elements } = listArchiveElements( listing );
		return {
			kind: kind ?? 'zip', root, elements,
			entryCount: listing.length,
			totalBytes: listing.reduce( ( n, e ) => n + e.size, 0 )
		};

	}

	/**
	 * A .tar.gz unpacked to storage, or null to read it the old way (no storage, or no room).
	 * @private
	 */
	async _unpackGzip( file, filename, element = null ) {

		const chosen = ( Array.isArray( element ) ? element : [ element ] ).filter( Boolean );
		try {

			return await unpackTarGz( file, {
				storage: this.loader.storage,
				label: filename,
				...( chosen.length ? { filter: elementFilter( chosen ), part: [ ...chosen ].sort().join( ',' ) } : {} ),
				onProgress: bytes => updateLoading( {
					isLoading: true, status: `Unpacking archive… ${( bytes / 1e9 ).toFixed( 1 )} GB`, progress: 4
				} ),
			} );

		} catch ( error ) {

			// A corrupt stream fails the same way in memory, where the error reads better.
			log.warn( `Unpacking "${filename}" to storage failed, reading it in memory: ${error.message}` );
			return null;

		}

	}

	/**
	 * @param {File|Blob} file
	 * @param {string} filename
	 * @param {object} [options]
	 * @param {string} [options.pbrtEntry] - which .pbrt to load when the archive holds several
	 *   independent scenes; the issue log lists what else was available.
	 * @param {string|string[]} [options.element] - path prefix of one subtree to load on its own,
	 *   or several to load together, as reported by `inspectArchive()`. Everything above them
	 *   (scene file, materials, textures) comes along; subtrees left out are skipped without ever
	 *   being held in memory, and the Includes that point at them only warn.
	 * @param {number} [options.byteBudget] - cap on retained bytes when no element is chosen.
	 * @param {number} [options.promptBytes] - size past which a multi-part archive asks which
	 *   parts to load instead of taking all of them.
	 * @param {boolean} [options.transient] - the file may not be readable once the load returns (a download: storage the
	 *   cache can evict or replace, or memory): images keep their own copies rather than read it again.
	 * @param {number} [options.maxTriangles] - stop past this many STORED triangles.
	 * @param {number} [options.maxPlacements] - stop past this many instance placements.
	 * @param {number} [options.mergeShapesAbove] - merge small non-instanced shapes past this count.
	 * @param {number} [options.curveSteps] - samples per spline span when tessellating curves.
	 * @param {number} [options.curveSides] - 1 ribbon, 2 crossed ribbons, >=3 closed tube.
	 * @param {number} [options.curveTolerance] - how far a curve strip may stray from the curve, as a
	 *   fraction of its half-width (default 0.05); 0 samples every span `curveSteps` times.
	 * @param {boolean} [options.instanceIncludes] - place a file included again under the same
	 *   material as another instance of its first reading (default true).
	 * @param {number} [options.displacementTriangles] - the most triangles one displaced pbrt plymesh is refined to (1M).
	 */
	async loadArchiveFromFile( file, filename, { pbrtEntry = null, element = null, byteBudget, promptBytes, transient = false, ...pbrt } = {} ) {

		pbrtEntry ??= sceneFileElement( element );

		try {

			const kind = detectArchiveKind( await this._readHead( file ) );
			const archiveId = this.loader.storage ? identityKey( await fileIdentity( file ) ) : null;
			const lazy = { element, promptBytes, pbrtEntry, pbrt, archiveId, transient };

			// A seekable archive is indexed rather than read: entries are pulled out as the scene
			// asks for them and never all held at once. That is the difference between a 7 GB archive
			// being refused and loading. A .tar.gz becomes seekable by unpacking it to storage.
			if ( kind === 'tar' ) return await this._loadSeekable( file, filename, lazy );

			if ( kind === 'gzip' ) {

				const unpacked = await this._unpackGzip( file, filename, element );
				if ( unpacked ) {

					try {

						return await this._loadSeekable( unpacked.file, filename, { ...lazy, index: unpacked.index, transient: true } );

					} finally {

						unpacked.release();

					}

				}

				const entries = await this._readStreamedArchive( file, filename, kind, element, byteBudget );

				// A pbrt scene archive takes priority — it owns its own geometry/texture refs.
				if ( pickEntryPath( entries ) ) return await this.loadPBRTFromZip( entries, filename, pbrtEntry, pbrt );
				const result = await this._loadNonPBRTArchive( entries, filename );
				this.loader._sourceKey = this.loader._keyed( 'archive', archiveId );
				return result;

			}

			return await this._loadSeekable( file, filename, { ...lazy, zip: true } );

		} catch ( error ) {

			if ( error?.code !== 'ARCHIVE_NEEDS_ELEMENT' ) log.error( 'Error loading archive:', error );
			throw error;

		}

	}

	/**
	 * Loads a folder as it would the same folder zipped — a glTF with its .bin and textures, an OBJ with its
	 * materials, a pbrt scene — reading each file only when the scene asks for it.
	 * @param {{name: string, files: Array<{path: string, file: Blob}>}} folder - from `localFolder`
	 * @param {object} [options] - `element`, `pbrtEntry`, `promptBytes` and the pbrt options, as loadArchiveFromFile
	 */
	async loadFolder( folder, { pbrtEntry = null, element = null, promptBytes, ...pbrt } = {} ) {

		pbrtEntry ??= sceneFileElement( element );
		const chosen = ( Array.isArray( element ) ? element : [ element ] ).filter( Boolean );
		const source = openFolder( folder, { filter: chosen.length ? elementFilter( chosen ) : null } );
		const totalBytes = source.listing.reduce( ( n, e ) => n + e.size, 0 );
		if ( chosen.length === 0 ) this._requireElementChoice( folder.name, source.listing, totalBytes, promptBytes );

		log.info(
			`Folder "${folder.name}": ${source.listing.length} files, ${( totalBytes / 1e9 ).toFixed( 1 )} GB` +
			( chosen.length ? `, ${chosen.length} part${chosen.length > 1 ? 's' : ''} selected.` : '.' )
		);

		const archiveId = this.loader.storage ? identityKey( await folderIdentity( folder ) ) : null;
		return await this._loadSource( source, folder.name, { element, pbrtEntry, pbrt, archiveId, promptBytes, kind: 'folder' } );

	}

	async _loadNonPBRTArchive( entries, filename ) {

		const result = await this.processObjMtlPairsInZip( entries, filename );
		if ( result ) return result;
		return await this.findAndLoadModelFromZip( entries, filename );

	}

	/**
	 * Loads a seekable archive — a .tar (or a .tar.gz unpacked to one) or a .zip — reading each
	 * entry only when the scene asks for it.
	 * @private
	 */
	async _loadSeekable( file, filename, { element, promptBytes, pbrtEntry, pbrt, index = null, zip = false, archiveId = null, transient = false } ) {

		const source = await this._openSeekableArchive( file, filename, element, promptBytes, { index, zip } );
		// Storage that can be evicted once the load lets go of it: images are copied out, not referenced.
		source.transient = transient;
		return await this._loadSource( source, filename, { element, pbrtEntry, pbrt, archiveId, promptBytes } );

	}

	/** Loads what an opened archive or folder holds. @private */
	async _loadSource( source, filename, { element, pbrtEntry, pbrt, archiveId, promptBytes, kind = 'archive' } ) {

		source.archiveId = archiveId;
		source.elements = ( Array.isArray( element ) ? element : [ element ] ).filter( Boolean );
		if ( source.listing.some( e => e.path.toLowerCase().endsWith( '.pbrt' ) ) ) {

			return await this.loadPBRTFromZip( {}, filename, pbrtEntry, pbrt, source );

		}

		const sequence = await this._loadSequence( source.listing.map( e => e.path ), ( path ) => source.read( path ), filename );
		if ( sequence ) {

			this.loader._sourceKey = this.loader._keyed( kind, archiveId );
			return sequence;

		}

		// A USD scene reads its files as composition reaches them: a zip's compressed ones are inflated then, not all
		// up front into Blobs (past 500 MB of them a fresh Chrome profile refuses to read any).
		const kept = source.listing.filter( e => e.offset !== undefined );
		const usd = this._mainModelPath( kept.map( e => e.path ) )?.usd;
		const entries = Object.create( null );
		for ( const e of kept ) {

			entries[ e.path ] = source.entries[ e.path ] ?? ( usd && e.packed ? new PackedEntry( e.size, () => source.read( e.path ) ) : await source.slice( e.path ) );

		}

		const result = usd
			? await this.loadUSDScene( entries, filename, { ...pbrt, element, promptBytes, listing: source.listing, transient: source.transient, source } )
			: await this._loadNonPBRTArchive( entries, filename );
		this.loader._sourceKey = this.loader._keyed( kind, archiveId );
		return result;

	}

	/**
	 * The parsed scene stored for this archive and these options, decoded — its textures read back
	 * out of the archive — or null.
	 * @private
	 */
	async _loadStoredGraph( key, source, { imageFromBytes, envFromBytes } ) {

		const area = this.loader.storage?.area( ENGINE_AREAS.SCENES );
		const entry = area ? await area.open( key ) : null;
		if ( ! entry ) return null;

		const start = performance.now();
		let failure = null;
		try {

			updateLoading( { isLoading: true, status: 'Opening the stored scene...', progress: 6 } );
			const manifest = await entry.json( 'graph.json' );
			const data = await entry.file( 'data.bin' );
			const vfs = new VirtualFS( {}, source );
			const decoded = await decodeSceneGraph( manifest, data, {
				loadTexture: async ( path, loader ) => {

					const bytes = loader === 'environment' ? await vfs.readPath( path ) : await vfs.readBlob( path );
					if ( ! bytes ) return null;
					return loader === 'environment' ? envFromBytes( bytes, path ) : imageFromBytes( bytes, path, () => vfs.readBlob( path ) );

				},
			} );

			return {
				...decoded.stats,
				group: decoded.root,
				environment: decoded.environment ? {
					texture: decoded.environment, rotation: decoded.stats.environmentRotation ?? 0, intensity: decoded.stats.environmentIntensity ?? 1,
				} : null,
				animations: decoded.animations,
				report: null,
				parseMs: 0,
				buildMs: performance.now() - start,
				fromStorage: true,
			};

		} catch ( error ) {

			// A strict host's throw, not a broken entry: neither re-parse nor drop the stored scene.
			if ( error instanceof EngineIssueError ) throw error;
			failure = error;
			return null;

		} finally {

			entry.release();
			if ( failure ) {

				log.warn( `The stored scene could not be used, parsing the archive instead: ${failure.message}` );
				this.loader._issues?.warn( ISSUE_CODES.STORAGE_ENTRY_CORRUPT, `stored scene unusable: ${failure.message}`, { key } );
				area.remove( key ).catch( () => {} );

			}

		}

	}

	/** A stored scene's images that failed to decode at its build, reported again: a reopen reads like the first load. */
	_replayImageFailures( stored ) {

		for ( const { where, message } of stored?.imageFailures ?? [] ) this.loader._reportImageFailure( where, new Error( message ) );

	}

	/** Past the in-memory line a scene is built through disk, which only a still one can be. @private */
	_tooLargeToPlay( group, { triangleCount, placementCount } ) {

		const arrays = new Set();
		group.traverse( ( { geometry } ) => {

			if ( geometry?.index ) arrays.add( geometry.index.array );
			for ( const name in geometry?.attributes ) arrays.add( geometry.attributes[ name ].array );

		} );
		const geometryBytes = [ ...arrays ].reduce( ( sum, array ) => sum + ( array?.byteLength ?? 0 ), 0 );
		return estimateSceneBytes( { triangles: triangleCount, placements: placementCount, geometryBytes } ).total > SAFE_SCENE_BYTES;

	}

	/**
	 * Stores a freshly parsed scene for the next open. Encoded here, before onModelLoad or the
	 * build touch it; written in the background, and visible to an open only once the engine
	 * accepts the scene ({@link commitPendingGraph}).
	 * @private
	 */
	_storeGraph( key, built, label ) {

		const area = this.loader.storage?.area( ENGINE_AREAS.SCENES );
		if ( ! area ) return;

		let encoded;
		try {

			encoded = encodeSceneGraph( built.group, {
				environment: built.environment?.texture ?? null,
				animations: built.animations ?? [],
				stats: {
					meshCount: built.meshCount, entryPath: built.entryPath, candidates: built.candidates, frames: built.frames,
					warnings: built.warnings, triangleCount: built.triangleCount, placementCount: built.placementCount,
					mergedShapes: built.mergedShapes, skippedForBudget: built.skippedForBudget, droppedNoTemplate: built.droppedNoTemplate,
					render: built.render ?? null, parameters: built.parameters ?? null, fitNote: built.fitNote ?? null,
					environmentRotation: built.environment?.rotation ?? null, environmentIntensity: built.environment?.intensity ?? null,
					imageFailures: built.imageFailures ?? [],
				},
			} );

		} catch ( error ) {

			if ( error instanceof SceneGraphUnsupported ) log.info( `Scene not stored for next time: ${error.message}` );
			else log.warn( 'Scene not stored for next time:', error );
			return;

		}

		let settle;
		const stop = new AbortController();
		const store = {
			key, encoded, label, model: built.group, writing: false, signal: stop.signal,
			parseMs: ( built.parseMs ?? 0 ) + ( built.buildMs ?? 0 ), triangles: built.triangleCount ?? null,
			accepted: new Promise( resolve => {

				settle = resolve;

			} ),
			decide: accepted => {

				settle( accepted );
				if ( ! accepted ) stop.abort();

			},
		};
		this._store = store;

		// A parse slow enough on its own is written now, during the build. Held until the build
		// ends, it kept every array the build replaces alive with it — the float normals and the
		// instance matrices, ~1 GB on the whole Moana subset, at the build's peak.
		if ( worthStoring( store.parseMs, encoded.byteLength ) ) this._writeGraph( area, store );

	}

	/**
	 * Writes the scene encoded at parse time once the build is done, when the whole cold load —
	 * parse plus build — was slow enough to be worth it (decision D6).
	 * @param {number} buildMs - the SceneProcessor build that followed the parse
	 */
	flushPendingGraph( buildMs ) {

		const store = this._store;
		if ( ! store || store.writing ) return;
		const area = this.loader.storage?.area( ENGINE_AREAS.SCENES );
		if ( area && worthStoring( store.parseMs + buildMs, store.encoded.byteLength ) ) this._writeGraph( area, store );
		else this._store = null;

	}

	/**
	 * The engine accepted `model`: the scene stored for it is committed once written. Until then the
	 * entry has no metadata, so no open can restore it.
	 * @param {import('three').Object3D} model - the model whose load the engine finished
	 */
	commitPendingGraph( model ) {

		const store = this._store;
		if ( ! store || store.model !== model ) return;
		this._store = null;
		store.model = null;
		store.decide( store.writing );

	}

	/** Writes an encoded graph in the background, letting each array go once it is on disk. @private */
	_writeGraph( area, store ) {

		store.writing = true;
		( async () => {

			let writer = null;
			try {

				writer = await area.create( store.key, { label: `${store.label} (scene)`, expectedBytes: store.encoded.byteLength } );
				if ( ! writer ) return;
				await writeSceneGraph( writer, store.encoded, { release: true, signal: store.signal } );
				store.encoded = null;
				if ( await store.accepted ) await writer.commit( { triangles: store.triangles } );
				else await writer.abort();

			} catch ( error ) {

				await writer?.abort().catch( () => {} );
				if ( ! store.signal.aborted ) log.warn( 'Storing the scene failed:', error );

			} finally {

				store.encoded = null;

			}

		} )();

	}

	/**
	 * Index a seekable archive without retaining it. Entries are read back from the File on
	 * demand, so residency is the open include chain rather than the whole archive.
	 *
	 * Indexing is cheap and the whole archive is never held, but *parsing* all of it is not:
	 * the scene that comes out is what runs the tab out of memory. So a large multi-part archive
	 * stops here and asks which parts to load, the same as the streamed path does. The index is
	 * already built at that point, so the question costs nothing.
	 * @private
	 */
	async _openSeekableArchive( file, filename, element, promptBytes, { index = null, zip = false } = {} ) {

		const chosen = Array.isArray( element ) ? element.filter( Boolean ) : ( element ? [ element ] : [] );
		const filter = chosen.length ? elementFilter( chosen ) : null;

		let source;
		if ( zip ) {

			source = await openZip( file, { filter } );

		} else {

			const saved = index ?? await loadTarIndex( file, this.loader.storage );
			source = await openTar( file, {
				index: saved,
				headersOnly: true,
				filter,
				onProgress: p => updateLoading( {
					isLoading: true, status: `Indexing archive… ${( p.bytes / 1e9 ).toFixed( 1 )} GB`, progress: 4
				} ),
			} );
			if ( ! saved ) saveTarIndex( file, this.loader.storage, source.index ).catch( () => {} );

		}

		const totalBytes = source.listing.reduce( ( n, e ) => n + e.size, 0 );

		if ( chosen.length === 0 ) this._requireElementChoice( filename, source.listing, totalBytes, promptBytes );

		log.info(
			`Archive "${filename}": indexed ${source.indexed} entries, ` +
			`${( totalBytes / 1e9 ).toFixed( 1 )} GB, none resident` +
			( chosen.length ? `, ${chosen.length} part${chosen.length > 1 ? 's' : ''} selected.` : '.' )
		);

		return source;

	}

	/**
	 * Stop and ask which parts to load, when the archive is big enough that the answer matters
	 * and it actually has parts to choose between. Not a capability limit — selecting every part
	 * is a valid answer and loads the whole scene.
	 * @private
	 */
	_requireElementChoice( filename, listing, totalBytes, promptBytes = ARCHIVE_ELEMENT_PROMPT_BYTES ) {

		// A sequence reads one frame at a time, however large the whole.
		if ( totalBytes < promptBytes || this._sequenceRun( listing.map( e => e.path ) ) ) return;

		const { root, elements } = listArchiveElements( listing );
		if ( elements.length < 2 ) return;

		const error = new Error(
			`"${filename}" holds ${( totalBytes / 1e9 ).toFixed( 1 )} GB across ${elements.length} parts. ` +
			'Choose which to load — loading all of them at once may exhaust memory.'
		);
		error.code = 'ARCHIVE_NEEDS_ELEMENT';
		error.root = root;
		error.elements = elements;
		error.totalBytes = totalBytes;

		// Logged as a warning on purpose: recording an ERROR makes a strict host throw an
		// EngineIssueError from inside record(), and the caller never learns which parts it
		// could have chosen. The typed throw below is the refusal, and it carries the list.
		this.loader._issues?.record(
			ISSUE_CODES.ASSET_ARCHIVE_TOO_LARGE,
			`archive holds ${( totalBytes / 1e9 ).toFixed( 1 )} GB across ${elements.length} parts; choose which to load`,
			{ root, elements: elements.map( e => e.prefix ), totalBytes },
			ISSUE_SEVERITY.WARNING
		);

		throw error;

	}

	async _readStreamedArchive( file, filename, kind, element, byteBudget ) {

		const chosen = Array.isArray( element ) ? element.filter( Boolean ) : ( element ? [ element ] : [] );
		const { entries, listing, retainedBytes, truncated } = await readTarGz( file, {
			filter: chosen.length ? elementFilter( chosen ) : null,
			...( byteBudget === undefined ? {} : { byteBudget } ),
			onProgress: p => updateLoading( {
				isLoading: true,
				status: `Reading archive… ${( p.bytes / 1e9 ).toFixed( 1 )} GB`,
				progress: 4
			} )
		} );

		// Choosing every part is a valid answer, so a selection is not refused again for being
		// large: the read budget exists to stop an unasked-for whole-archive load. Past this
		// point the scene's own memory preflight is what refuses, with a figure to act on.
		if ( truncated && chosen.length === 0 ) {

			const { root, elements } = listArchiveElements( listing );
			const total = listing.reduce( ( n, e ) => n + e.size, 0 );
			const error = new Error(
				`"${filename}" unpacks to ${( total / 1e9 ).toFixed( 1 )} GB, past the load budget. ` +
				`Load one of its ${elements.length} parts instead.`
			);
			error.code = 'ARCHIVE_NEEDS_ELEMENT';
			error.root = root;
			error.elements = elements;
			error.totalBytes = total;
			// Warning, not error: a strict host's throw from record() would replace the typed
			// error below and take the part list with it.
			this.loader._issues?.record(
				ISSUE_CODES.ASSET_ARCHIVE_TOO_LARGE,
				`archive unpacks to ${( total / 1e9 ).toFixed( 1 )} GB; choose one of ${elements.length} parts`,
				{ root, elements: elements.map( e => e.prefix ), totalBytes: total },
				ISSUE_SEVERITY.WARNING
			);
			throw error;

		}

		if ( truncated ) {

			const keep = elementFilter( chosen );
			const missing = listing.filter( e => keep( e.path, e.size ) && ! entries[ e.path ] ).length;
			this.loader._issues?.record(
				ISSUE_CODES.ASSET_ARCHIVE_TOO_LARGE,
				`${missing} files of the chosen parts were left out: they did not fit the ${( ( byteBudget ?? 1.5e9 ) / 1e9 ).toFixed( 1 )} GB in-memory read budget`,
				{ elements: chosen, missing, retainedBytes },
				ISSUE_SEVERITY.WARNING
			);

		}

		if ( chosen.length ) {

			log.info(
				`Archive "${filename}": loaded ${chosen.map( c => `"${c}"` ).join( ', ' )} — ` +
				`${Object.keys( entries ).length} of ${listing.length} files, ${( retainedBytes / 1048576 ).toFixed( 1 )} MB.`
			);

		}

		return entries;

	}

	/**
	 * Loads a pbrt-v4 scene from an unzipped archive. Parses the entry .pbrt
	 * (following Include/Import), builds a THREE.Group, sets the infinite light
	 * as the scene environment, and runs the standard onModelLoad pipeline.
	 * @param {Object<string, Uint8Array>} zip - unzipped entries (path → bytes); consumed, entry by entry
	 * @param {string} filename - original archive name (for display/events)
	 */
	async loadPBRTFromZip( zip, filename, entryPath = null, options = {}, source = null ) {

		updateLoading( { isLoading: true, status: 'Parsing PBRT scene...', progress: 5 } );

		// Geometry decoder: binary meshes read directly, anything else by the cached PLYLoader (pbrt leans on .ply meshes).
		if ( ! this.loader.loaderCache.ply ) {

			const { PLYLoader } = await import( 'three/examples/jsm/loaders/PLYLoader.js' );
			this.loader.loaderCache.ply = new PLYLoader();

		}

		const { parseBinaryPLY } = await import( '../../loaders/BinaryPLY.js' );
		const plyParser = ( buf ) => parseBinaryPLY( buf ) ?? this.loader.loaderCache.ply.parse( buf );
		// Read again only from an archive's own file: an unpacked .tar.gz's storage can be evicted once the load lets go of
		// it, and an archive held in memory would be kept whole for the scene's life.
		const rereads = !! source?.slice && ! source.transient;
		const imageFromBytes = ( bytes, fname, reread ) => this._archiveImage( bytes, fname, rereads ? reread : null );
		const envFromBytes = ( bytes, fname ) => this._archiveEnvironment( bytes, fname, { pbrt: true } );

		const pbrtStart = performance.now();
		const shape = {
			animation: options.animation, maxTriangles: options.maxTriangles, maxPlacements: options.maxPlacements,
			mergeShapesAbove: options.mergeShapesAbove, curveSteps: options.curveSteps, curveSides: options.curveSides,
			curveTolerance: options.curveTolerance, instanceIncludes: options.instanceIncludes,
			ptexMemory: options.ptexMemory, displacementTriangles: options.displacementTriangles,
		};
		const graphKey = source?.archiveId
			? this.loader._keyed( `pbrt:${SCENE_GRAPH_FORMAT}.${PBRT_BUILD_REVISION}:${VERSION}`, `${source.archiveId}|${entryPath ?? ''}|${[ ...( source.elements ?? [] ) ].sort().join( ',' )}|${JSON.stringify( shape )}` )
			: null;

		const failures = this._imageFailures = [];
		const stored = graphKey ? await this._loadStoredGraph( graphKey, source, { imageFromBytes, envFromBytes } ) : null;
		this._replayImageFailures( stored );
		const built = stored ?? await loadPBRTScene( { vfs: zip, source, entryPath, plyParser, imageFromBytes, envFromBytes, ...shape, pause: this._buildPause( timeSlicer() ) } );
		if ( ! stored ) built.imageFailures = failures;
		this.loader._throwDeferred();

		const { group, environment, animations, report, warnings, meshCount, entryPath: loadedEntry, candidates,
			frames, parseMs, buildMs, triangleCount, placementCount, mergedShapes, skippedForBudget,
			droppedNoTemplate, parameters, ptex } = built;
		if ( stored ) log.info( `PBRT scene "${loadedEntry}" opened from storage in ${( buildMs / 1000 ).toFixed( 1 )} s, skipping the parse` );

		// Phase breakdown for scaling work; the engine's own build timings live in
		// SceneProcessor.performanceMetrics.
		this.lastPBRTStats = {
			parseMs, buildMs, loaderMs: performance.now() - pbrtStart,
			triangleCount, placementCount, mergedShapes, skippedForBudget, droppedNoTemplate, meshCount,
			frames: frames?.length ?? 1, ptex: ptex ?? null
		};

		// An archive can hold several independent scenes (bistro ships three views). Only one is
		// loaded, so name it and the alternatives rather than leave the user comparing against a
		// reference of a different scene. A frame sequence loads whole, as its animation.
		const loaded = new Set( frames ?? [ loadedEntry ] );
		const others = candidates.filter( p => ! loaded.has( p ) );
		if ( others.length > 0 ) {

			log.warn( `PBRT archive holds ${candidates.length} scenes; loaded "${loadedEntry}". Others: ${others.join( ', ' )}` );
			this.loader._issues?.record(
				ISSUE_CODES.ASSET_AMBIGUOUS_ENTRY,
				`archive holds ${candidates.length} pbrt scenes; loaded "${loadedEntry}"`,
				{ loaded: loadedEntry, alternatives: others },
				ISSUE_SEVERITY.WARNING
			);

		}

		if ( parameters ) this._reportParameters( parameters, loadedEntry );

		// Diagnostics — what each mesh resolved to (helps debug black/wrong materials), at debug.
		if ( report?.length && log.isEnabled( 'debug' ) ) {

			const shown = report.length < meshCount ? ` (first ${report.length} of ${meshCount})` : '';
			log.debug( `PBRT loader: ${meshCount} mesh(es) from "${loadedEntry}"${shown}`, report );

		}

		if ( warnings && warnings.length ) {

			log.warn( `PBRT loader: ${warnings.length} warning(s) parsing "${loadedEntry}"` );
			warnings.forEach( w => log.warn( '  •', w ) );

		}

		// Infinite light → scene environment (CDF is built later in loadSceneData).
		if ( environment?.texture ) {

			environment.texture.generateMipmaps = true;
			this.loader.applyEnvironmentToScene( environment.texture );

		}

		group.name = loadedEntry || filename;
		this.loader.releaseTargetModel();
		this.loader._sourceKey = graphKey;
		// Before onModelLoad and the build touch the new group; a task after the build's last step.
		if ( graphKey && ! stored ) {

			await nextTask();
			this._storeGraph( graphKey, built, filename );

		}

		this.loader.targetModel = group;
		this.loader.animations = animations ?? [];

		// The light's own orientation and `scale` are already baked into the texture, so the
		// scene is only correct at rotation 0 / intensity 1 — pinned, whatever the host's defaults.
		// Without an infinite light pbrt has no environment at all.
		this.loader.sceneMetadata = {
			environment: environment?.texture ? { rotation: 0, intensity: 1 } : { enabled: false },
			...( built.render ? { render: { ...built.render } } : {} ),
		};

		updateLoading( { isLoading: true, status: 'Processing PBRT geometry...', progress: 10 } );
		await this.loader.onModelLoad( this.loader.targetModel );

		this.loader.dispatchEvent( { type: 'load', model: group, filename: `${loadedEntry} (from ${filename})` } );
		return group;

	}

	/**
	 * Every parameter the scene sets that the loader ignored or approximated, once, each with the number of directives
	 * that set it: one warning and one console list, never cut short.
	 * @private
	 */
	_reportParameters( { unused, approximated }, entry ) {

		const ignored = Object.keys( unused ).length, approx = Object.keys( approximated ).length;
		if ( ignored + approx === 0 ) return;
		const message = `${ignored} pbrt parameter(s) ignored and ${approx} approximated in "${entry}"`;
		const lines = [
			...Object.entries( unused ).map( ( [ key, count ] ) => `  ignored       ${key} ×${count}` ),
			...Object.entries( approximated ).map( ( [ key, count ] ) => `  approximated  ${key} ×${count}` )
		];
		log.warn( `PBRT loader: ${message} (× directives that set it)\n${lines.join( '\n' )}` );
		this.loader._issues?.warn( ISSUE_CODES.ASSET_PARAMETERS_IGNORED, message, { entry, unused, approximated } );

	}

	/**
	 * A texture map from an archive (`entry`: its bytes or Blob), tagged with its path so a stored scene can read it back.
	 * Its pixels are decoded from the archive only while the texture arrays are packed: through `reread()` when given,
	 * which keeps nothing of `entry`, else from what it keeps of `entry`. Kept as bytes, never a Blob (Chrome caps live
	 * Blobs). @private
	 */
	async _archiveImage( entry, fname, reread = null ) {

		const kept = reread ? null : ownBytes( entry );
		const read = async () => {

			const bytes = await bytesOf( kept ?? await reread() );
			if ( ! bytes ) throw new Error( `${fname} can no longer be read from its archive` );
			return ( await this._pbrtTextureFromBytes( bytes, fname ) ).image;

		};

		let texture;
		try {

			const size = imageKind( fname ) === 'drawable' && ( getPlatform().decodeImage || typeof createImageBitmap === 'function' )
				? imageHeaderSize( entry instanceof Blob ? new Uint8Array( await entry.slice( 0, IMAGE_HEADER_BYTES ).arrayBuffer() ) : entry.subarray( 0, IMAGE_HEADER_BYTES ) )
				: null;
			if ( size ) {

				texture = drawableTexture( getPlatform().decodeImage ? platformImagePlaceholder( size.width, size.height ) : new Texture( { ...size, data: null } ) );
				setImageReader( texture, read, { resident: false } );

			} else {

				texture = await this._pbrtTextureFromBytes( await bytesOf( entry ), fname );
				setImageReader( texture, read );

			}

		} catch ( error ) {

			// As a glTF's image: its surfaces render untextured, and a strict host hears of it at the end of the load.
			if ( error instanceof EngineIssueError ) throw error;
			this.loader._reportImageFailure( fname, error );
			this._imageFailures?.push( { where: fname, message: error?.message ?? String( error ) } );
			return null;

		}

		if ( texture ) texture.userData[ ARCHIVE_PATH ] = fname;
		return texture;

	}

	/**
	 * An environment image of an archive. `pbrt`: an EXR naming one of pbrt's colour spaces in its `chromaticities` is
	 * converted to linear Rec.709, as pbrt reads it.
	 * @private
	 */
	async _archiveEnvironment( bytes, fname, { pbrt = false } = {} ) {

		const ext = fname.split( '.' ).pop().toLowerCase();
		const blob = new Blob( [ bytes ] );
		const url = ext === 'pfm' ? null : URL.createObjectURL( blob );
		try {

			const loader = ext === 'exr' ? await this._exrLoader() : ext === 'hdr' ? this.loader.hdrLoader?.() ?? null : null;
			const texture = url ? await this.loader.loadEnvironmentByExtension( url, ext, { loader, quiet: true, convertColor: ! pbrt } ) : ( await import( '../../loaders/PFM.js' ) ).pfmTexture( bytes );
			texture.mapping = EquirectangularReflectionMapping;
			const space = pbrt && ext === 'exr' ? exrColorSpace( bytes ) : 'sRGB';
			// pbrt reads it so too, with a warning: no degradation to record.
			if ( space === null ) log.warn( `${fname}: its chromaticities name no colour space pbrt knows; read as sRGB, as pbrt does` );
			else if ( space !== 'sRGB' ) await convertLinearPixels( texture, rec709From( space ) );
			const converted = space && space !== 'sRGB' ? space : texture.userData.convertedFrom;
			setEnvironmentSource( texture, `bytes:${await sampleHash( blob )}${converted ? `:${converted}` : ''}` );
			texture.userData[ ARCHIVE_PATH ] = fname;
			texture.userData[ ARCHIVE_LOADER ] = 'environment';
			return texture;

		} finally {

			if ( url ) URL.revokeObjectURL( url );

		}

	}

	/**
	 * The materials of the MaterialX documents in a `.mtlx` file, a zip or a folder (`localFolder`), with their textures
	 * from beside them: `{ name, material }` each, in document order. Null where it holds no material, or holds a model
	 * or a USD layer too. The scene is left as it is.
	 * @param {File|Blob|{name: string, files: Array<{path: string, file: Blob}>}} input
	 * @param {string} [filename]
	 * @returns {Promise<Array<{name: string, material: import('three').Material}>|null>}
	 */
	async readMaterials( input, filename = input?.name ?? 'materials.mtlx' ) {

		// Each file read only when the reader asks for it: a model zip dropped here is turned away by its listing alone.
		let paths, entry;
		if ( Array.isArray( input?.files ) ) {

			const files = new Map( input.files.map( ( { path, file } ) => [ path, file ] ) );
			paths = [ ...files.keys() ];
			entry = async path => files.get( path ) ?? null;

		} else if ( MATERIALX.test( filename ) ) {

			paths = [ filename ];
			entry = async path => ( path === filename ? input : null );

		} else if ( detectArchiveKind( await this._readHead( input ) ) === 'zip' ) {

			const source = await openZip( input );
			paths = source.listing.filter( e => e.offset !== undefined ).map( e => e.path );
			const listed = new Set( paths );
			entry = async path => ( listed.has( path ) ? source.entries?.[ path ] ?? await source.slice( path ) : null );

		} else return null;

		const model = p => USD_LAYER.test( p ) || ( ! MATERIALX.test( p ) && this.loader.getFileFormat( p )?.type === 'model' );
		if ( ! paths.some( p => MATERIALX.test( p ) ) || paths.some( model ) ) return null;
		const written = new Map();
		const read = async path => written.get( path ) ?? await entry( path );
		const bytes = async path => {

			const found = await read( path );
			return found ? bytesOf( found ) : null;

		};

		const preview = await materialXPreview( paths, bytes, message => log.warn( message ) );
		if ( ! preview ) return null;
		written.set( preview.path, new TextEncoder().encode( preview.text ) );
		const files = new USDFiles( [ ...paths, preview.path ], bytes );
		this._imageFailures = [];
		const { group, warnings } = await loadUSDScene( {
			files, entryPath: preview.path, keepMaterialX: true,
			resolveImage: async path => {

				const found = await read( path );
				return found ? this._archiveImage( found instanceof Blob ? found : await bytesOf( found ), path, null ) : null;

			},
			resolveEnvironment: async () => null,
		} );
		warnings.forEach( w => log.warn( `${filename}: ${w}` ) );
		const out = [];
		group.traverse( mesh => {

			if ( ! mesh.isMesh ) return;
			if ( ! out.some( m => m.material === mesh.material ) ) out.push( { name: mesh.material.name, material: mesh.material } );
			mesh.geometry.dispose();

		} );
		return out;

	}

	/** @see materialXSettings (usd/index.js) */
	materialXSettings( material ) {

		return materialXSettings( material );

	}

	/** @see setMaterialXSetting (usd/index.js) */
	setMaterialXSetting( material, key, value, options ) {

		return setMaterialXSetting( material, key, value, options );

	}

	/**
	 * A USD scene from a folder's or archive's files (path → bytes or Blob), each layer read as composition reaches it.
	 * @param {object} [options] - `element`, `promptBytes`, `listing` (every file, loaded or not), `transient` (entries
	 *   that cannot be read after the load), and loadArchiveFromFile's budgets
	 */
	async loadUSDScene( entries, filename, options = {} ) {

		updateLoading( { isLoading: true, status: 'Reading USD scene...', progress: 5 } );
		let candidates = listUSDRootLayers( Object.keys( entries ) );
		// MaterialX documents alone: each material shown on a sphere.
		const preview = candidates.length === 0 ? await materialXPreview( Object.keys( entries ), path => bytesOf( entries[ path ] ), message => log.warn( message ) ) : null;
		if ( preview ) {

			entries = { ...entries, [ preview.path ]: new TextEncoder().encode( preview.text ) };
			candidates = [ preview.path ];
			log.info( `${filename}: ${preview.materials} MaterialX material(s) from ${preview.documents.join( ', ' )}, each on a sphere` );

		}

		const paths = Object.keys( entries );
		const omitted = ( options.listing ?? [] ).filter( e => ! ( e.path in entries ) ).map( e => e.path );
		const files = new USDFiles( paths, async path => ( entries[ path ] ? bytesOf( entries[ path ] ) : null ), { omitted } );
		if ( candidates.length === 0 ) throw new Error( `No USD layer or MaterialX material found in ${filename}` );
		const entryPath = candidates[ 0 ];
		if ( candidates.length > 1 ) {

			log.warn( `${filename} holds ${candidates.length} top-level USD layers; loaded "${entryPath}". Others: ${candidates.slice( 1 ).join( ', ' )}` );
			this.loader._issues?.record(
				ISSUE_CODES.ASSET_AMBIGUOUS_ENTRY,
				`${filename} holds ${candidates.length} top-level USD layers; loaded "${entryPath}"`,
				{ loaded: entryPath, alternatives: candidates.slice( 1 ) },
				ISSUE_SEVERITY.WARNING
			);

		}

		const chosen = ( Array.isArray( options.element ) ? options.element : [ options.element ] ).filter( Boolean );
		if ( chosen.length === 0 ) await this._requireUSDPartChoice( filename, files, entryPath, options.listing ?? paths.map( path => ( { path, size: entries[ path ]?.size ?? entries[ path ]?.byteLength ?? 0 } ) ), options.promptBytes );

		const start = performance.now();
		const slice = timeSlicer();
		const source = options.source ?? null;
		const rereads = !! source?.slice && ! source.transient;
		const shape = {
			maxTriangles: options.maxTriangles, maxPlacements: options.maxPlacements, mergeShapesAbove: options.mergeShapesAbove,
			curveSteps: options.curveSteps, curveSides: options.curveSides, curveTolerance: options.curveTolerance, ptexMemory: options.ptexMemory,
			vertexColors: options.vertexColors, animation: options.animation,
		};
		const graphKey = source?.archiveId
			? this.loader._keyed( `usd:${SCENE_GRAPH_FORMAT}.${PBRT_BUILD_REVISION}.${USD_BUILD_REVISION}:${VERSION}`, `${source.archiveId}|${entryPath}|${[ ...chosen ].sort().join( ',' )}|${JSON.stringify( shape )}` )
			: null;
		const failures = this._imageFailures = [];
		// Documents on their own are read afresh: their materials keep their MaterialX settings editable.
		const stored = graphKey && ! preview ? await this._loadStoredGraph( graphKey, source, {
			imageFromBytes: ( bytes, fname, reread ) => this._archiveImage( bytes, fname, rereads ? reread : null ),
			envFromBytes: ( bytes, fname ) => this._archiveEnvironment( bytes, fname ),
		} ) : null;
		this._replayImageFailures( stored );
		const built = stored ?? await loadUSDScene( {
			files, entryPath, keepMaterialX: !! preview,
			pauseRead: ( prims, counting ) => {

				const turn = slice();
				if ( turn ) updateLoading( { status: `${counting ? 'Counting' : 'Reading'} USD scene... ${prims.toLocaleString()} prims`, progress: counting ? 5 : 6 } );
				return turn;

			},
			pauseBuild: this._buildPause( slice ),
			resolveImage: async path => {

				const packed = entries[ path ] instanceof PackedEntry ? entries[ path ] : null;
				const entry = entries[ path ] instanceof Blob && ! options.transient ? entries[ path ] : await files.read( path );
				return entry ? this._archiveImage( entry, path, packed && ! options.transient ? packed.read : null ) : null;

			},
			resolveEnvironment: async path => {

				const bytes = await files.read( path );
				return bytes ? this._archiveEnvironment( bytes, path ) : null;

			},
			maxTriangles: options.maxTriangles, maxPlacements: options.maxPlacements, mergeShapesAbove: options.mergeShapesAbove,
			vertexColors: options.vertexColors,
			resolvePtex: async path => {

				// Read by range for the scene's life; a compressed one as bytes, not a Blob (Chrome caps live Blobs).
				const entry = entries[ path ];
				if ( entry instanceof Blob ) return { read: async ( start, end ) => new Uint8Array( await entry.slice( start, end ).arrayBuffer() ) };
				const bytes = entry instanceof PackedEntry ? await entry.read() : await files.read( path );
				return bytes && { read: async ( start, end ) => bytes.subarray( start, end ) };

			},
			curveSteps: options.curveSteps, curveSides: options.curveSides, curveTolerance: options.curveTolerance,
			ptexMemory: options.ptexMemory, animation: options.animation,
		} );
		if ( ! stored ) built.imageFailures = failures;
		this.loader._throwDeferred();

		const { group, environment, render, warnings, triangleCount, placementCount, skippedForBudget, meshCount, parseMs, buildMs, fitNote } = built;
		// A preview's spheres go by their materials' names.
		if ( preview ) group.traverse( o => {

			if ( o.isMesh && o.material?.name ) o.name = o.material.name;

		} );
		this.lastUSDStats = { parseMs, ...built.readTimings, buildMs, loaderMs: performance.now() - start, triangleCount, placementCount, skippedForBudget, meshCount, fitNote, ptex: built.ptex ?? null, fromStorage: !! stored };
		if ( stored ) log.info( `USD scene "${entryPath}" opened from storage in ${( buildMs / 1000 ).toFixed( 1 )} s, skipping the read` );
		if ( fitNote || skippedForBudget > 0 ) this.loader._issues?.record(
			ISSUE_CODES.SCENE_MEMORY_BUDGET,
			fitNote ?? `${skippedForBudget.toLocaleString()} placements past the scene budgets left out`,
			{ triangleCount, placementCount, skippedForBudget },
			ISSUE_SEVERITY.WARNING
		);
		if ( warnings.length ) {

			log.warn( `USD loader: ${warnings.length} warning(s) loading "${entryPath}"` );
			warnings.forEach( w => log.warn( '  •', w ) );

		}

		if ( environment?.texture ) {

			environment.texture.generateMipmaps = true;
			this.loader.applyEnvironmentToScene( environment.texture );

		}

		group.name = ( preview ? preview.documents[ 0 ] : entryPath ).split( '/' ).pop();
		this.loader.releaseTargetModel();
		// Before onModelLoad and the build touch the new group; a task after the build's last step.
		if ( graphKey && ! stored && ! preview ) {

			await nextTask();
			this._storeGraph( graphKey, built, filename );

		}

		this.loader.targetModel = group;
		this.loader.animations = built.animations ?? [];
		if ( this.loader.animations.length && options.animation !== true && this._tooLargeToPlay( group, built ) ) {

			this.loader.animations = [];
			this.loader._issues?.record( ISSUE_CODES.SCENE_MEMORY_BUDGET, 'the USD scene is too large to play: it opens still at its first frame', { triangleCount, placementCount }, ISSUE_SEVERITY.WARNING );

		}

		// Without a dome light the current environment stays: USD assets are usually lit by whatever views them.
		this.loader.sceneMetadata = environment?.texture || render ? {
			...( environment?.texture ? { environment: { rotation: environment.rotation, intensity: environment.intensity } } : {} ),
			...( render ? { render } : {} ),
		} : null;

		updateLoading( { isLoading: true, status: 'Processing USD geometry...', progress: 10 } );
		await this.loader.onModelLoad( group );
		this.loader.dispatchEvent( { type: 'load', model: group, filename: `${entryPath} (from ${filename})` } );
		return group;

	}

	/** The scene builder's pause: a turn for the page whenever `slice` gives one, with how far the build is. @private */
	_buildPause( slice ) {

		return ( done, total ) => {

			const turn = slice();
			if ( turn ) updateLoading( { status: `Building scene... ${done.toLocaleString()} of ${total.toLocaleString()} shapes`, progress: 8 } );
			return turn;

		};

	}

	/** Asks which parts of a large USD scene to load. @private */
	async _requireUSDPartChoice( filename, files, entryPath, listing, promptBytes = USD_ELEMENT_PROMPT_BYTES ) {

		const layerBytes = listing.reduce( ( n, e ) => n + ( USD_LAYER.test( e.path ) ? e.size : 0 ), 0 );
		if ( layerBytes < promptBytes ) return;

		const stage = new USDStage( files );
		await stage.open( entryPath );
		const elements = await listUSDParts( stage, listing );
		if ( elements.length < 2 ) return;

		const totalBytes = listing.reduce( ( n, e ) => n + e.size, 0 );
		const error = new Error(
			`"${filename}" holds ${( layerBytes / 1e9 ).toFixed( 1 )} GB of USD across ${elements.length} parts. ` +
			'Choose which to load — loading all of them at once may exhaust memory.'
		);
		error.code = 'ARCHIVE_NEEDS_ELEMENT';
		error.root = entryPath.includes( '/' ) ? entryPath.slice( 0, entryPath.lastIndexOf( '/' ) ) : '';
		error.elements = elements;
		error.totalBytes = totalBytes;
		this.loader._issues?.record(
			ISSUE_CODES.ASSET_ARCHIVE_TOO_LARGE,
			`USD scene holds ${( layerBytes / 1e9 ).toFixed( 1 )} GB of layers across ${elements.length} parts; choose which to load`,
			{ root: error.root, elements: elements.map( e => e.prefix ), totalBytes },
			ISSUE_SEVERITY.WARNING
		);
		throw error;

	}

	/**
	 * Decodes a pbrt texture map from raw bytes, picking a decoder by extension.
	 * ImageBitmap can't handle EXR/HDR/TGA, which pbrt scenes use freely.
	 * @param {Uint8Array} bytes
	 * @param {string} fname
	 * @returns {Promise<import('three').Texture>}
	 */
	// pbrt scenes carry EXR maps whether or not the host registered the EXR format.
	async _exrLoader() {

		if ( this.loader.loaderCache.exr ) return this.loader.loaderCache.exr;
		const { WorkerEXRLoader } = await import( '../../loaders/EXRDecode.js' );
		return this.loader.loaderCache.exr ??= new WorkerEXRLoader().setDataType( FloatType );

	}

	async _pbrtTextureFromBytes( bytes, fname ) {

		const ext = fname.split( '.' ).pop().toLowerCase();
		let tex;

		if ( imageKind( fname ) === 'drawable' ) {

			// png / jpg / webp / gif / bmp: the host's decoder where it has one (Node), else the browser's.
			if ( getPlatform().decodeImage ) tex = await platformImageFromBytes( bytes, fname );
			else if ( typeof createImageBitmap === 'function' ) tex = new Texture( straightBitmap( await createImageBitmap( new Blob( [ bytes ] ), { premultiplyAlpha: 'none' } ) ) );
			else throw new Error( 'no image decoder in this runtime: configurePlatform( nodePlatform( { decodeImage } ) ) — see "Running in Node"' );
			return drawableTexture( tex );

		}

		if ( ext === 'exr' || ext === 'hdr' ) {

			const loader = ext === 'hdr'
				? ( this.loader.hdrLoader?.() ?? ( this.loader.loaderCache.hdr ??= new HDRLoader().setDataType( FloatType ) ) )
				: await this._exrLoader();
			tex = await this._loadViaObjectURL( loader, bytes );
			// HDR/EXR maps are linear — leave colorSpace as the loader set it.

		} else if ( ext === 'pfm' ) {

			tex = ( await import( '../../loaders/PFM.js' ) ).pfmTexture( bytes );

		} else if ( ext === 'tga' ) {

			if ( ! this.loader.loaderCache.tga ) {

				const { TGALoader } = await import( 'three/examples/jsm/loaders/TGALoader.js' );
				this.loader.loaderCache.tga = new TGALoader();

			}

			tex = await this._loadViaObjectURL( this.loader.loaderCache.tga, bytes );
			tex.colorSpace = SRGBColorSpace;

		}

		tex.wrapS = tex.wrapT = RepeatWrapping;
		tex.needsUpdate = true;
		return tex;

	}

	/** Decode bytes through a three loader's loadAsync via a transient object URL. */
	async _loadViaObjectURL( loader, bytes ) {

		const url = URL.createObjectURL( new Blob( [ bytes ] ) );
		try {

			return await loader.loadAsync( url );

		} finally {

			URL.revokeObjectURL( url );

		}

	}

	async processObjMtlPairsInZip( zip, filename ) {

		const objFiles = [];
		const mtlFiles = [];

		for ( const path in zip ) {

			const lowerPath = path.toLowerCase();
			if ( lowerPath.endsWith( '.obj' ) ) objFiles.push( { path, content: zip[ path ] } );
			else if ( lowerPath.endsWith( '.mtl' ) ) mtlFiles.push( { path, content: zip[ path ] } );

		}

		if ( objFiles.length > 0 && mtlFiles.length > 0 ) {

			log.debug( `Found ${objFiles.length} OBJ files and ${mtlFiles.length} MTL files in ZIP` );
			const matches = this.findMatchingObjMtlPairs( objFiles, mtlFiles );

			if ( matches.length > 0 ) {

				log.debug( `Found ${matches.length} matching OBJ+MTL pairs` );
				return await this.loadOBJMTLPairFromZip( matches[ 0 ].obj, matches[ 0 ].mtl, zip, filename );

			}

			if ( matches.length === 0 ) {

				log.info( 'No matching pairs by name, using first OBJ and MTL files' );
				return await this.loadOBJMTLPairFromZip( objFiles[ 0 ], mtlFiles[ 0 ], zip, filename );

			}

		}

		return null;

	}

	findMatchingObjMtlPairs( objFiles, mtlFiles ) {

		const matches = [];
		for ( const objFile of objFiles ) {

			const objBaseName = objFile.path.split( '/' ).pop().replace( /\.obj$/i, '' ).toLowerCase();

			for ( const mtlFile of mtlFiles ) {

				const mtlBaseName = mtlFile.path.split( '/' ).pop().replace( /\.mtl$/i, '' ).toLowerCase();
				if ( objBaseName === mtlBaseName || objBaseName.includes( mtlBaseName ) || mtlBaseName.includes( objBaseName ) ) {

					matches.push( { obj: objFile, mtl: mtlFile } );
					break;

				}

			}

		}

		return matches;

	}

	/**
	 * When an archive's models are one numbered run of a format that reads sequences (`parseSequence`), that run as one
	 * model changing over time, each file read when the timeline reaches it; else null. @private
	 */
	async _loadSequence( paths, read, filename ) {

		const sequence = this._sequenceRun( paths );
		if ( ! sequence ) return null;
		const { run, format } = sequence;
		log.info( `${filename} is a sequence of ${run.paths.length} ${format.label} frames` );
		// Loose frames are named for their first file: the run's own name reads better.
		const name = run.paths.some( p => p.split( '/' ).pop() === filename ) ? run.name : filename.replace( /\.(zip|tar|tgz|tar\.gz)$/i, '' );
		return await this.loader.loadModelSequence( format, run.paths.map( path => () => read( path ) ), name );

	}

	/** The numbered run that is every model among `paths`, of a format reading sequences, with that format; or null. @private */
	_sequenceRun( paths ) {

		const models = paths.filter( p => this.loader.getFileFormat( p )?.type === 'model' && ! MATERIALX.test( p ) );
		const [ run ] = frameRuns( models );
		const format = run && this.loader.getFileFormat( run.paths[ 0 ] );
		return format?.parseSequence && run.paths.length === models.length ? { run, format } : null;

	}

	/** The model an archive or folder loads as: a conventional main file, else the shallowest, glTF first. @private */
	_mainModelPath( paths ) {

		const top = paths[ 0 ]?.split( '/' )[ 0 ];
		const root = top !== undefined && paths.every( p => p.startsWith( top + '/' ) ) ? top + '/' : '';
		const models = paths.filter( p => p.split( '.' ).pop().toLowerCase() === 'obj' || this.loader.getFileFormat( p )?.type === 'model' );
		if ( models.length === 0 ) return null;
		// A MaterialX document is a scene only where nothing else is: beside a model it is that model's materials. So is a
		// volume beside a USD layer, which names its files.
		const usd = paths.some( p => USD_LAYER.test( p ) );
		const rank = p => p.split( '/' ).length * 2 + ( /\.(gltf|glb)$/i.test( p ) ? 0 : 1 ) + ( MATERIALX.test( p ) ? 1e6 : usd && /\.n?vdb$/i.test( p ) ? 1e5 : 0 );
		const have = new Set( paths );
		const main = MAIN_MODEL_FILES.map( name => root + name ).find( p => have.has( p ) );
		const path = main ?? models.reduce( ( best, p ) => ( rank( p ) < rank( best ) ? p : best ) );
		return { path, models: models.filter( p => p === path || ! MATERIALX.test( p ) ), main: !! main, usd: ! main && ( USD_LAYER.test( path ) || MATERIALX.test( path ) ) };

	}

	async findAndLoadModelFromZip( zip, filename = 'the ZIP archive' ) {

		const sequence = await this._loadSequence( Object.keys( zip ), ( path ) => bufferOf( zip[ path ] ), filename );
		if ( sequence ) return sequence;
		const found = this._mainModelPath( Object.keys( zip ) );
		if ( ! found ) throw new Error( `No supported model files found in ${filename}` );
		if ( found.usd ) return await this.loadUSDScene( zip, filename );

		const { path, models } = found;
		const kit = found.main ? null : kitPaths( models );
		if ( kit ) {

			log.info( `${filename} is a kit of ${kit.length} models, loaded side by side; ${models.length - kit.length} lower-detail or duplicate files left out` );
			updateLoading( { isLoading: true, status: `Processing ${kit.length} models from ${filename}...`, progress: 5 } );
			const model = await this._loadZipModels( zip, kit, filename );
			this.loader.dispatchEvent( { type: 'load', model, filename } );
			return model;

		}

		const others = models.filter( p => p !== path && ! USD_LAYER.test( p ) );
		if ( others.length > 0 ) {

			log.warn( `${filename} holds ${others.length + 1} models; loaded "${path}". Others: ${others.join( ', ' )}` );
			this.loader._issues?.record(
				ISSUE_CODES.ASSET_AMBIGUOUS_ENTRY,
				`${filename} holds ${others.length + 1} models; loaded "${path}"`,
				{ loaded: path, alternatives: others.slice( 0, 50 ) },
				ISSUE_SEVERITY.WARNING
			);

		}

		log.info( `Loading model file from ${filename}: ${path}` );
		return await this.loadModelFromZipEntry( zip[ path ], path, path.split( '.' ).pop().toLowerCase(), zip, filename );

	}

	async loadModelFromZipEntry( fileContent, filePath, extension, zipContents, from = 'ZIP' ) {

		try {

			updateLoading( { isLoading: true, status: `Processing ${extension.toUpperCase()} from ${from}...`, progress: 5 } );
			let result;

			switch ( extension ) {

				case 'glb':
				case 'gltf':
					result = await this.handleGltfFromZip( extension, fileContent, filePath, zipContents );
					break;
				case 'obj':
					result = await this.handleObjFromZip( fileContent, filePath, zipContents );
					break;
				default:
					result = await this._loadZipModels( zipContents ?? { [ filePath ]: fileContent }, [ filePath ] );

			}

			this.loader.dispatchEvent( {
				type: 'load',
				model: this.loader.targetModel,
				filename: `${filePath} (from ${from})`
			} );
			return result;

		} catch ( error ) {

			log.error( `Error loading ${extension} from ${from}:`, error );
			this.loader.dispatchEvent( { type: 'error', message: error.message, filename: filePath } );
			throw error;

		}

	}

	async handleGltfFromZip( extension, fileContent, filePath, zipContents ) {

		if ( extension !== 'gltf' ) return await this.loader.loadGLBFromArrayBuffer( await bufferOf( fileContent ), filePath );

		const gltf = await this._parseGltfFromZip( extension, fileContent, filePath, zipContents );
		this.loader.releaseTargetModel();
		this.loader.targetModel = gltf.scene;
		this.loader.sceneMetadata = extractSceneMetadata( gltf );
		await this.loader.onModelLoad( this.loader.targetModel );
		return gltf;

	}

	/** A glTF or GLB from an archive, its other files read out of it; nothing handed to the engine. @private */
	async _parseGltfFromZip( extension, fileContent, filePath, zipContents ) {

		const manager = new LoadingManager();
		const gltfDir = filePath.split( '/' ).slice( 0, - 1 ).join( '/' );
		manager.setURLModifier( url => this.resolveZipResource( url, gltfDir, zipContents ) );
		const loader = await this.loader.createGLTFLoader();
		loader.manager = manager;

		try {

			const data = extension === 'gltf' ? await textOf( fileContent ) : await bufferOf( fileContent );
			const gltf = await withHostWorker( () => new Promise( ( resolve, reject ) => loader.parse( data, '', resolve, reject ) ) );
			this.loader._throwDeferred();
			this.loader._reportGLTFExtensions?.( gltf, filePath );
			return gltf;

		} finally {

			this.loader._disposeGLTFLoader( loader );

		}

	}

	async handleObjFromZip( fileContent, filePath, zipContents ) {

		const object = await this._parseObjFromZip( fileContent, filePath, zipContents );
		this.loader.releaseTargetModel();
		this.loader.targetModel = object;
		await this.loader.onModelLoad( this.loader.targetModel );
		return object;

	}

	/** An OBJ from an archive with the MTL it names; nothing handed to the engine. @private */
	async _parseObjFromZip( fileContent, filePath, zipContents ) {

		const objContent = await textOf( fileContent );
		const mtlMatch = objContent.match( /mtllib\s+([^\s]+)/ );
		let materials = null;

		if ( mtlMatch && mtlMatch[ 1 ] ) {

			materials = await this.loadMtlFromZip( mtlMatch[ 1 ], filePath, zipContents );

		}

		const { OBJLoader } = await import( 'three/examples/jsm/loaders/OBJLoader.js' );
		const objLoader = new OBJLoader();
		if ( materials ) objLoader.setMaterials( materials );

		const object = objLoader.parse( objContent );
		object.name = filePath;
		return object;

	}

	/**
	 * Models from an archive as one scene, each given the textures beside it when it names none; more than one are set
	 * out side by side on the ground.
	 * @private
	 */
	async _loadZipModels( zip, paths, name ) {

		const files = Object.keys( zip );
		const cache = { textures: new Map(), materials: new Map() };
		const models = [];
		for ( const path of paths ) {

			const model = await this._parseZipModel( path, zip );
			if ( paths.length > 1 ) model.name = stemOf( path ).replace( LOD_SUFFIX, '' );
			await this._textureFromFolder( model, path, files, zip, cache );
			models.push( model );

		}

		let model = models[ 0 ];
		if ( models.length > 1 ) {

			model = new Group();
			model.name = name;
			model.add( ...layOut( models ) );

		}

		this.loader.releaseTargetModel();
		this.loader.targetModel = model;
		await this.loader.onModelLoad( model );
		return model;

	}

	/** @private */
	async _parseZipModel( path, zip ) {

		const extension = path.split( '.' ).pop().toLowerCase();
		if ( extension === 'gltf' || extension === 'glb' ) return ( await this._parseGltfFromZip( extension, zip[ path ], path, zip ) ).scene;
		if ( extension === 'obj' ) return await this._parseObjFromZip( zip[ path ], path, zip );
		const format = this.loader.getFileFormat( path );
		if ( format?.type !== 'model' ) throw this.loader.formatError( path );
		return ( await format.parse( new File( [ zip[ path ] ], path ), { filename: path, cache: this.loader.loaderCache } ) ).model;

	}

	/** Gives a model's untextured materials the texture set in its folder (Megascans and most asset kits). @private */
	async _textureFromFolder( model, path, files, zip, cache ) {

		const set = textureSet( path, files );
		if ( ! set ) return;

		const meshes = [];
		model.traverse( ( o ) => o.isMesh && meshes.push( o ) );
		const swaps = new Map();
		for ( const mesh of meshes ) {

			const slots = Array.isArray( mesh.material ) ? mesh.material : [ mesh.material ];
			for ( const [ i, material ] of slots.entries() ) {

				if ( ! material || OWN_MAPS.some( ( key ) => material[ key ]?.image ) ) continue;
				if ( ! swaps.has( material ) ) swaps.set( material, await this._folderMaterial( material, set, zip, cache ) );
				slots[ i ] = swaps.get( material );

			}

			if ( ! Array.isArray( mesh.material ) ) mesh.material = slots[ 0 ];

		}

	}

	/** @private */
	async _folderMaterial( original, set, zip, cache ) {

		const key = `${original.side}|${Object.entries( set ).join( '|' )}`;
		if ( cache.materials.has( key ) ) return cache.materials.get( key );

		const texture = async ( path, srgb ) => {

			if ( ! path ) return null;
			if ( ! cache.textures.has( path ) ) cache.textures.set( path, this._archiveImage( zip[ path ], path ).then( ( t ) => {

				if ( t && ! srgb ) t.colorSpace = NoColorSpace;
				return t;

			} ) );
			return await cache.textures.get( path );

		};

		const material = new MeshPhysicalMaterial( { name: original.name, side: original.side, roughness: 1, metalness: 0 } );
		if ( ! set.map ) material.color.copy( original.color ?? material.color );
		material.map = set.opacity ? await this._withOpacity( set.map, set.opacity, zip ) : await texture( set.map, true );
		if ( set.opacity ) {

			material.alphaTest = 0.5;
			material.side = DoubleSide;

		}

		material.normalMap = await texture( set.normalMap ?? set.normalDX, false );
		if ( ! set.normalMap && set.normalDX ) material.normalScale.set( 1, - 1 );
		material.roughnessMap = await texture( set.roughnessMap, false );
		material.metalnessMap = await texture( set.metalnessMap, false );
		if ( material.metalnessMap ) material.metalness = 1;
		if ( set.translucency ) {

			// Leaves pass about as much light as they reflect.
			material.diffuseTransmission = 0.5;
			material.diffuseTransmissionColorMap = await texture( set.translucency, true );

		}

		cache.materials.set( key, material );
		return material;

	}

	/** A colour map (white when none) with an opacity map in its alpha, or the colour map alone when either cannot be read. @private */
	async _withOpacity( colorPath, opacityPath, zip ) {

		const decode = async ( path ) => {

			try {

				return path ? await this._pbrtTextureFromBytes( await bytesOf( zip[ path ] ), path ) : null;

			} catch ( error ) {

				if ( error instanceof EngineIssueError ) throw error;
				this.loader._reportImageFailure( path, error );
				this._imageFailures?.push( { where: path, message: error?.message ?? String( error ) } );
				return null;

			}

		};

		const [ color, opacity ] = await Promise.all( [ decode( colorPath ), decode( opacityPath ) ] );
		const c = texturePixels( color ), a = texturePixels( opacity );
		color?.image?.close?.();
		opacity?.image?.close?.();
		if ( ( colorPath && ! c ) || ! a || c?.float || a.float ) return colorPath ? this._archiveImage( zip[ colorPath ], colorPath ) : null;

		const width = c?.width ?? a.width, height = c?.height ?? a.height;
		const row = ( p, y ) => ( p.topDown ? y : p.height - 1 - y );
		const out = new Uint8Array( width * height * 4 ).fill( 255 );
		for ( let y = 0; y < height; y ++ ) {

			const ay = row( a, Math.floor( y * a.height / height ) ) * a.width;
			const cy = c && row( c, y ) * width;
			for ( let x = 0; x < width; x ++ ) {

				const o = ( y * width + x ) * 4;
				if ( c ) out.set( c.data.subarray( ( cy + x ) * 4, ( cy + x ) * 4 + 3 ), o );
				out[ o + 3 ] = a.data[ ( ay + Math.floor( x * a.width / width ) ) * 4 ];

			}

		}

		const texture = new DataTexture( out, width, height );
		texture.flipY = true;
		texture.colorSpace = SRGBColorSpace;
		texture.wrapS = texture.wrapT = RepeatWrapping;
		texture.needsUpdate = true;
		return texture;

	}

	// MTLLoader returns Texture objects whose `.image` only lands on a later tick, and
	// SceneProcessor._bucketTextures drops any texture without one — so handing the model
	// over before the maps decode renders the whole scene untextured. Replaces preload().
	async preloadMtlTextures( materials ) {

		const pending = [];
		const loadTexture = materials.loadTexture.bind( materials );

		materials.loadTexture = ( url, mapping, onLoad, onProgress, onError ) => {

			let settle;
			pending.push( new Promise( resolve => ( settle = resolve ) ) );
			return loadTexture( url, mapping,
				texture => {

					settle();
					onLoad?.( texture );

				},
				onProgress,
				error => {

					settle();
					onError?.( error );

				}
			);

		};

		materials.preload();
		if ( pending.length === 0 ) return materials;

		let timer;
		const decoded = await Promise.race( [
			Promise.all( pending ).then( () => true ),
			new Promise( resolve => ( timer = setTimeout( () => resolve( false ), MTL_TEXTURE_TIMEOUT_MS ) ) )
		] );
		clearTimeout( timer );

		if ( ! decoded ) this.loader._issues?.record(
			ISSUE_CODES.TEXTURE_BUILD_FAILED,
			`MTL textures did not decode within ${MTL_TEXTURE_TIMEOUT_MS}ms; affected materials render untextured`,
			{ pending: pending.length }
		);

		return materials;

	}

	async loadMtlFromZip( mtlFilename, objPath, zipContents ) {

		const objDir = objPath.split( '/' ).slice( 0, - 1 ).join( '/' );
		const possibleMtlPaths = [
			mtlFilename,
			joinPath( objDir, mtlFilename ),
			mtlFilename.split( '/' ).pop()
		];

		for ( const path of possibleMtlPaths ) {

			if ( zipContents[ path ] ) {

				const { MTLLoader } = await import( 'three/examples/jsm/loaders/MTLLoader.js' );
				const mtlContent = await textOf( zipContents[ path ] );
				const manager = new LoadingManager();
				const mtlDir = path.split( '/' ).slice( 0, - 1 ).join( '/' );
				manager.setURLModifier( url => this.resolveZipResource( url, mtlDir, zipContents ) );
				const materials = new MTLLoader( manager ).parse( mtlContent, '' );
				await this.preloadMtlTextures( materials );
				return materials;

			}

		}

		return null;

	}

	resolveZipResource( url, baseDir, zipContents ) {

		if ( /^(data|blob|https?):/i.test( url ) ) return url;

		const raw = url.replace( /\\/g, '/' ).replace( /^\.\/|^\//, '' );
		let decoded = raw;
		try {

			decoded = decodeURIComponent( raw );

		} catch {

			// a literal '%'

		}

		for ( const ref of new Set( [ raw, decoded ] ) ) {

			const name = ref.split( '/' ).pop();
			const path = [ joinPath( baseDir, ref ), ref, name ].find( p => zipContents[ p ] )
				?? ( name ? Object.keys( zipContents ).find( p => p.endsWith( `/${name}` ) ) : undefined );
			if ( path ) return URL.createObjectURL( asBlob( zipContents[ path ] ) );

		}

		log.warn( `Resource not found in the archive: ${url}` );
		return url;

	}

	async loadOBJMTLPairFromZip( objFile, mtlFile, zip, filename ) {

		const { MTLLoader } = await import( 'three/examples/jsm/loaders/MTLLoader.js' );
		const { OBJLoader } = await import( 'three/examples/jsm/loaders/OBJLoader.js' );
		const createdUrls = [];
		const manager = new LoadingManager();
		const objDir = objFile.path.split( '/' ).slice( 0, - 1 ).join( '/' );
		const mtlDir = mtlFile.path.split( '/' ).slice( 0, - 1 ).join( '/' );

		manager.setURLModifier( url => this.resolveTextureInZip( url, objDir, mtlDir, mtlFile, zip, createdUrls ) );
		const mtlContent = await this.prepareFixedMtlContent( mtlFile );
		const materials = new MTLLoader( manager ).parse( mtlContent, '' );
		await this.preloadMtlTextures( materials );

		const objLoader = new OBJLoader( manager );
		objLoader.setMaterials( materials );
		const objContent = await textOf( objFile.content );
		const object = objLoader.parse( objContent );

		this.loader.releaseTargetModel();
		this.loader.targetModel = object;
		await this.loader.onModelLoad( this.loader.targetModel );

		createdUrls.forEach( url => URL.revokeObjectURL( url ) );
		this.loader.dispatchEvent( {
			type: 'load',
			model: object,
			filename: `${objFile.path} (from ${filename})`
		} );

		return object;

	}

	async prepareFixedMtlContent( mtlFile ) {

		const mtlContent = await textOf( mtlFile.content );
		return mtlContent
			.replace( new RegExp( `${mtlFile.path.split( '/' ).pop()}\\s+`, 'g' ), ' ' )
			.replace( /^(\s*[a-zA-Z_]+)([\\/])/gm, '$1 $2' );

	}

	resolveTextureInZip( url, objDir, mtlDir, mtlFile, zip, createdUrls ) {

		let ref = url.split( '?' )[ 0 ].split( '#' )[ 0 ].replace( /\\/g, '/' ).replace( /^\.\/|^\//, '' );

		const mtlFilename = mtlFile.path.split( '/' ).pop();
		if ( ref.startsWith( mtlFilename ) ) ref = ref.substring( mtlFilename.length ).replace( /^\.\/|^\/|^\./, '' );

		const name = ref.split( '/' ).pop();
		const path = [ ref, joinPath( objDir, ref ), joinPath( mtlDir, ref ), `textures/${ref}`, `texture/${ref}`, `materials/${ref}`, name ]
			.find( p => zip[ p ] )
			// A whole file name only: part of one names another texture.
			?? ( name ? Object.keys( zip ).find( p => p.endsWith( `/${name}` ) ) : undefined );
		if ( ! path ) return url;

		const blobUrl = URL.createObjectURL( asBlob( zip[ path ] ) );
		createdUrls.push( blobUrl );
		return blobUrl;

	}

}
