/**
 * Convert a parsed pbrt IR into a THREE scene graph the engine can ingest.
 *
 * Output: { group, camera, environment, animations, warnings }
 *   - group:       THREE.Group of meshes (fed to PathTracerApp.loadObject3D)
 *   - camera:      Perspective- or OrthographicCamera matching the pbrt Camera/LookAt, parented
 *                  into the group so AssetLoader.extractCamerasFromModel finds it
 *   - environment: { texture } | null — set by the caller as scene.environment
 *   - animations:  [ AnimationClip ] when the IR carries motion (see PBRTAnimation.js), else []
 *
 * Handedness: pbrt scenes import correctly as-is. A `diag(1,1,-1)` mirror is
 * available behind `convertHandedness` (default OFF) — three's `lookAt` builds
 * a correct camera basis regardless of source handedness, so no mirror is
 * needed. Enable only if a scene comes out z-mirrored against a known reference.
 */

import { freeNow, resized } from './ArrayMemory.js';
import {
	Group, Mesh, InstancedMesh, PerspectiveCamera, OrthographicCamera, Matrix4, Vector3, Quaternion,
	BufferGeometry, BufferAttribute, Float32BufferAttribute, Uint32BufferAttribute,
	DataTexture, FloatType, RGBAFormat, LinearFilter, EquirectangularReflectionMapping,
	SRGBColorSpace, NoColorSpace, LinearSRGBColorSpace, AnimationClip, VectorKeyframeTrack, QuaternionKeyframeTrack,
	NumberKeyframeTrack, BooleanKeyframeTrack, DirectionalLight, PointLight, SpotLight, FrontSide, DoubleSide,
	RepeatWrapping, ClampToEdgeWrapping, UnsignedByteType, DataUtils, Color
} from 'three';
import { blackbodyRGB, buildMaterial, illuminantRGB, pBool, pFloat, pString, peakBlackbodyRGB, resolveSpectrum, sampledEmissionRGB } from './PBRTMaterials.js';
import { Volume, VolumeGrid, unifyGrids } from '../../../scene/Volumes.js';
import { makeLayer, sampleLayer, layerMean, planBake, bakeRows, bakeResult, combineOf, namedScalars, productOf, mixOf, srgbToLinear, linearToSRGB, hasAlpha, generateUV, uvKey, dilate, srgbByte } from './PBRTTextureBake.js';
import BakeWorker from './BakeWorker.js?worker&inline';
import MaterialXBakeWorker from '../usd/MaterialXBakeWorker.js?worker&inline';
import { loopSubdivide, refineMesh, displaceRefined } from './LoopSubdivision.js';
import { approximated, param, SOLID_TEXTURES } from './PBRTParser.js';
import { octahedralToEquirect, SRGB_TO_LINEAR } from './EqualAreaOctahedral.js';
import { tessellateCurve, tessellateCurves, tessellateCurvesAcross } from './PBRTCurves.js';
import CurveWorker from './CurveWorker.js?worker&inline';
import RefineWorker from './RefineWorker.js?worker&inline';
import PtexWorker from './PtexWorker.js?worker&inline';
import { readPtexInfo, readPtexBlocks, planPtexPages, writePtexFile, ptexUV, ptexPower, ptexLinear } from './Ptex.js';
import { createWorker, hardwareThreads, hasWorkers, timeSlicer } from '../../../Platform.js';
import * as M from './PBRTMath.js';
import { packUnitAttribute, computeInstanceBoundingBoxes } from '../../../scene/GeometryExtractor.js';
import { holdImages, releaseImages, setImageReader } from '../../../materials/TextureCreator.js';
import { drawablePixels, exactReadsReady } from '../../../materials/UnpremultipliedPixels.js';

// A bake of this many texels or more, its combine named as data, is split across workers by rows.
const BAKE_WORKER_TEXELS = 1 << 20;
const BAKE_COPY_BYTES = 2 << 20;
// A MaterialX graph bake this large runs across workers (MaterialXBakeWorker).
const GRAPH_WORKER_TEXELS = 1 << 16;

function bakeHere( plan, combine, options ) {

	const data = new Uint8Array( plan.width * plan.height * 4 );
	bakeRows( plan, combine, options, 0, plan.height, data );
	return data;

}

const LAMP_TYPES = new Set( [ 'distant', 'point', 'spot' ] );
const LAMP_KELVIN = [ 1000, 12000 ];

// pbrt scales a light's spectrum to luminance 1 unless it is RGB, so a blackbody of any temperature is equally bright.
async function lightRGB( params, name, ctx ) {

	const p = param( params, name );
	if ( p?.type === 'spectrum' && typeof p.value[ 0 ] === 'string' && /^(stdillum|illum)-/.test( p.value[ 0 ] ) ) {

		// pbrt's tables (A, D50, D65, F1–F12, ACES D60), each at luminance 1.
		const rgb = illuminantRGB( p.value[ 0 ] );
		if ( rgb ) return rgb;
		approximated( params, name );
		return [ 1, 1, 1 ];

	}

	if ( p?.type === 'blackbody' ) return blackbodyRGB( p.value[ 0 ] );
	if ( p?.type === 'spectrum' && typeof p.value[ 0 ] === 'number' ) return sampledEmissionRGB( p.value );
	const rgb = ( await resolveSpectrum( params, name, ctx, [ 1, 1, 1 ] ) ).rgb || [ 1, 1, 1 ];
	if ( ! p || p.type === 'rgb' || p.type === 'color' || p.type === 'float' ) return rgb;
	const y = 0.2126 * rgb[ 0 ] + 0.7152 * rgb[ 1 ] + 0.0722 * rgb[ 2 ];
	return y > 0 ? rgb.map( v => v / y ) : rgb;

}

const FLIP_Z = [ 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, - 1, 0, 0, 0, 0, 1 ];
const MAX_SKY_READBACK = 4096;
// Media read as volumes, and the surfaces that only bound a medium (not built round one).
const GRID_MEDIA = new Set( [ 'nanovdb', 'uniformgrid', 'cloud' ] );
// A cloud medium's density sampled at voxel centres: ~24 a unit of its noise's base frequency (its finer octaves ~2 a
// lattice cell), at most 128 an axis (docs/design/VOLUMES.md).
const CLOUD_VOXELS_PER_UNIT = 24;
const CLOUD_MAX_AXIS = 128;
const BOUNDARY_MATERIALS = new Set( [ 'interface', 'none', '' ] );

// pbrt's grid emission from a temperature: Le × its normalised blackbody at ( value − offset ) × scale, none to 100 K.
const blackbodyRamp = ( leScale, offset, scale ) => ( value ) => {

	const kelvin = ( value - offset ) * scale;
	return kelvin > 100 ? peakBlackbodyRGB( kelvin ).map( ( c ) => c * leScale ) : [ 0, 0, 0 ];

};

// pbrt's default Lescale is a 1³ grid read trilinearly against zeros outside it: 1 at the centre, ⅛ at the corners.
function tentField( n ) {

	const tent = ( i, k ) => {

		const p = ( i + 0.5 ) / k;
		return p < 0.5 ? p + 0.5 : 1.5 - p;

	};

	const out = new Float32Array( n[ 0 ] * n[ 1 ] * n[ 2 ] );
	for ( let z = 0, i = 0; z < n[ 2 ]; z ++ ) for ( let y = 0; y < n[ 1 ]; y ++ ) for ( let x = 0; x < n[ 0 ]; x ++ ) out[ i ++ ] = tent( x, n[ 0 ] ) * tent( y, n[ 1 ] ) * tent( z, n[ 2 ] );
	return out;

}

// setIndex() only wraps a plain Array; hand it a typed one and it lands on the geometry
// raw, with no .count, and every consumer downstream reads NaN.
function indexAttribute( indices ) {

	if ( indices instanceof Uint32Array ) return new Uint32BufferAttribute( indices, 1 );
	if ( ArrayBuffer.isView( indices ) && indices.BYTES_PER_ELEMENT === 4 ) {

		return new Uint32BufferAttribute( new Uint32Array( indices.buffer, indices.byteOffset, indices.length ), 1 );

	}

	return new Uint32BufferAttribute( Uint32Array.from( indices ), 1 );

}

function grow( array, needed ) {

	if ( needed <= array.length ) return array;
	let length = array.length || 1;
	while ( length < needed ) length *= 2;
	return resized( array, length );

}

/** Reuse a Float32Array parameter as-is; the IR is discarded once the scene is built. */
function float32( values ) {

	return values instanceof Float32Array ? values : Float32Array.from( values );

}

// A pbrt triangle mesh's per-vertex parameters and their widths.
const MESH_VERTEX_PARAMS = { P: 3, N: 3, S: 3, uv: 2, st: 2 };

// pbrt's `fov` spans screen space's [-1, 1], `half` the window's half-height in those units; three's is vertical.
function verticalFov( fov, half ) {

	return 2 * Math.atan( half * Math.tan( fov * Math.PI / 360 ) ) * 180 / Math.PI;

}

// The per-mesh table is a debug aid; an instanced scene reaches tens of millions of rows.
const MAX_REPORT_ROWS = 1000;
// Triangles are chunked across several arrays now, so the 2 GB V8 cap no longer bounds them at
// 26.8M, and the GPU ceiling is higher still: one storage buffer of 4,096 MB at 80 B a triangle
// is 53.7M. What actually binds is CPU address space, measured on Moana: 40M (7.3 GB) and 45M
// (8.5 GB) load and render, 50M dies at 9.4 GB resident with nothing thrown and nothing logged.
// So the budget sits on the highest rung that survived — past it placements are skipped and the
// scene is reported as truncated, which beats taking the tab down. Raise `maxTriangles` per load
// to go further, on a freshly started browser.
const DEFAULT_TRIANGLE_BUDGET = 45_000_000;
// Placements are their own budget: geometry is shared, but each costs a TLAS leaf and an
// instance record. isCoastline's 5.09M loaded and rendered at 23 fps.
const DEFAULT_PLACEMENT_BUDGET = 6_000_000;
export { SPILL_TRIANGLE_BUDGET, SPILL_PLACEMENT_BUDGET } from '../../../memory/HostMemory.js';
// Non-instanced shapes merge into a few large meshes: isPalmRig declares 173,338 of them,
// and one BufferGeometry + Mesh each measured 3.3 GB — the loader OOM'd before tracing.
const DEFAULT_MERGE_MIN_SHAPES = 256;
const MERGE_VERTEX_LIMIT = 4096;
// A displaced mesh's triangles, at most (`displacementTriangles`): pbrt has none, and kroken's carpet refines to 54M.
const DISPLACE_MAX_TRIANGLES = 1000000;
const MERGE_BATCH_TRIANGLES = 500_000;
// Copies of a template shape textured by position, each stored with its own uv, up to this many triangles in all.
const MAPPED_COPY_TRIANGLES = 1_000_000;
// Curve tessellation defaults. pbrt sweeps a spline analytically; a triangle tracer has to
// pick a resolution, and isMountainB alone declares 5.18M curves — two samples per span and
// a crossed pair of ribbons is 16 triangles a curve.
const DEFAULT_CURVE_STEPS = 2;
const DEFAULT_CURVE_SIDES = { flat: 1, ribbon: 1, cylinder: 2 };
// A strip segment may stray 5 % of the half-width from the curve: 37 % of Moana's curve
// triangles go, at 3 % frame time in a view full of them. 0.1 took 48 % for 6 %.
const DEFAULT_CURVE_TOLERANCE = 0.05;
// A curve set at least this large is tessellated across workers.
const CURVE_SPLIT_CURVES = 20000;

/** Bumped whenever the same scene files build a different graph, so a stored graph is not reused. */
export const PBRT_BUILD_REVISION = 61;

// Ptex pages: all of a scene's Ptex colour maps in this much texture memory at most, on square pages this size.
const DEFAULT_PTEX_MEMORY = 1024 * 2 ** 20;
const DEFAULT_PTEX_PAGE_SIZE = 4096;
// Ptex files read at once while planning, and written ahead of the workers.
const PTEX_READS = 16;

/**
 * `size` workers of `Ctor`, a job each at a time: `run( job )` posts what `message( job )` gives ([ data, transfer ]) and
 * resolves with the reply; null when none start.
 */
function workerPool( Ctor, size, message ) {

	const workers = [], idle = [], waiting = [];
	const send = ( worker, job ) => {

		worker.job = job;
		worker.postMessage( ...message( job ) );

	};

	try {

		for ( let i = 0; i < size; i ++ ) {

			const worker = createWorker( Ctor );
			worker.onmessage = ( e ) => {

				const job = worker.job;
				worker.job = null;
				if ( e.data.error ) job.reject( new Error( e.data.error ) );
				else job.resolve( e.data );
				const queued = waiting.shift();
				if ( queued ) send( worker, queued );
				else idle.push( worker );

			};

			worker.onerror = ( e ) => worker.job?.reject( new Error( e.message ?? 'worker failed' ) );
			workers.push( worker );
			idle.push( worker );

		}

	} catch {

		workers.forEach( ( w ) => w.terminate() );
		return null;

	}

	const run = ( job ) => new Promise( ( resolve, reject ) => {

		Object.assign( job, { resolve, reject } );
		const worker = idle.pop();
		if ( worker ) send( worker, job );
		else waiting.push( job );

	} );

	// Jobs still out fail, so whoever waits on them can carry on another way.
	const close = () => {

		for ( const worker of workers ) {

			worker.terminate();
			worker.job?.reject( new Error( 'workers closed' ) );

		}

		for ( const job of waiting.splice( 0 ) ) job.reject( new Error( 'workers closed' ) );

	};

	return { size, run, close };

}

/**
 * A load's Ptex pages, each written when the texture packer first asks for it (setImageReader) rather than during the
 * build, so pages never sit beside the scene's parse; once packed they let their pixels go, and a later pack writes
 * them again. Files are written across workers into shared memory where there is some, each once into every page it is
 * on: the pages it fills before they are asked for wait in `building`.
 */
class PtexPages {

	constructor( jobs, size, count ) {

		this.jobs = jobs;
		this.size = size;
		this.pool = undefined;
		this.busy = 0;
		this.building = new Map(); // page -> { data, written: Map( job -> promise ) }
		this.textures = Array.from( { length: count }, ( _, i ) => {

			const page = new DataTexture( null, size, size, RGBAFormat, UnsignedByteType );
			page.colorSpace = SRGBColorSpace;
			page.wrapS = page.wrapT = RepeatWrapping;
			page.name = `ptex_page_${i}`;
			setImageReader( page, () => this.write( i ), { resident: false } );
			return page;

		} );

	}

	async write( page ) {

		this.busy ++;
		try {

			const entry = this._building( page );
			const jobs = [];
			this.jobs.forEach( ( job, i ) => job.slots.pages.includes( page ) && jobs.push( i ) );
			const pool = typeof SharedArrayBuffer !== 'undefined' && this.pool !== null ? this._pool() : null;
			await eachLimit( jobs, pool ? pool.size + 2 : 1, ( i ) => entry.written.get( i ) ?? this._writeJob( i, pool ) );
			this.building.delete( page );
			return { data: entry.data, width: this.size, height: this.size };

		} finally {

			this.busy --;
			this._idle();

		}

	}

	_building( page ) {

		let entry = this.building.get( page );
		if ( ! entry ) {

			const bytes = this.size * this.size * 4;
			const data = new Uint8Array( typeof SharedArrayBuffer !== 'undefined' ? new SharedArrayBuffer( bytes ) : bytes );
			this.building.set( page, entry = { data, written: new Map() } );

		}

		return entry;

	}

	_writeJob( i, pool ) {

		const { file, slots } = this.jobs[ i ];
		const pages = [];
		for ( const q of slots.pages ) pages[ q ] = this._building( q ).data;
		const written = ( async () => {

			const blocks = await readPtexBlocks( file.info, file.source.read, slots );
			try {

				if ( pool ) return await pool.run( { info: file.info, blocks, slots, pages, size: this.size, power: file.power } );

			} catch {

				// The blocks went to the worker: read again, and write the rest here.
				this.pool?.close();
				this.pool = null;
				return writePtexFile( file.info, await readPtexBlocks( file.info, file.source.read, slots ), slots, pages, this.size, file.power );

			}

			writePtexFile( file.info, blocks, slots, pages, this.size, file.power );

		} )();
		for ( const q of slots.pages ) this._building( q ).written.set( i, written );
		return written;

	}

	_pool() {

		clearTimeout( this.timer );
		if ( this.pool === undefined ) this.pool = hasWorkers() ? workerPool( PtexWorker, Math.max( 1, hardwareThreads() - 1 ), ( job ) => [
			{ info: job.info, blocks: job.blocks, slots: job.slots, pages: job.pages, size: job.size, power: job.power }, [ job.blocks.data.buffer ]] ) : null;
		return this.pool;

	}

	// Workers go a second after the last page.
	_idle() {

		if ( this.busy > 0 || ! this.pool ) return;
		this.timer = setTimeout( () => {

			if ( this.busy > 0 ) return;
			this.pool?.close();
			this.pool = undefined;

		}, 1000 );
		this.timer.unref?.();

	}

}

/** `task` over `items`, `limit` at a time. */
async function eachLimit( items, limit, task ) {

	let next = 0;
	const lane = async () => {

		while ( next < items.length ) await task( items[ next ++ ] );

	};

	await Promise.all( Array.from( { length: Math.min( limit, items.length ) }, lane ) );

}

function samePlacements( a, b ) {

	if ( a.count !== b.count ) return false;
	for ( let i = 0, n = a.count * 16; i < n; i ++ ) if ( a.matrices[ i ] !== b.matrices[ i ] ) return false;
	return true;

}

/** Pixels out of an HTMLImageElement / ImageBitmap, which expose none of their own. */
function pixelsFromDrawable( image, srgb ) {

	const size = Math.min( image.width, MAX_SKY_READBACK );
	let canvas = null;

	if ( typeof OffscreenCanvas !== 'undefined' ) canvas = new OffscreenCanvas( size, size );
	else if ( typeof document !== 'undefined' ) {

		canvas = document.createElement( 'canvas' );
		canvas.width = canvas.height = size;

	} else return null;

	try {

		const ctx = canvas.getContext( '2d', { willReadFrequently: true } );
		if ( ! ctx ) return null;
		ctx.drawImage( image, 0, 0, size, size );
		const { data } = ctx.getImageData( 0, 0, size, size );
		return { data, width: size, height: size, channels: 4, bottomUp: false, srgb };

	} catch {

		return null;

	}

}

/**
 * A texture's pixels, for baking: `{ data, width, height, channels: 4, topDown, float }`, or null where this runtime
 * cannot read them. A DataTexture's rows run bottom up unless it says flipY; a drawable's top down.
 */
export function texturePixels( texture ) {

	const image = texture?.image;
	if ( ! image ) return null;

	if ( ArrayBuffer.isView( image.data ) ) {

		return { data: image.data, width: image.width, height: image.height, channels: 4, topDown: texture.flipY === true, float: ! ( image.data instanceof Uint8Array || image.data instanceof Uint8ClampedArray ) };

	}

	const { width, height } = image;
	if ( ! width || ! height ) return null;
	const data = drawablePixels( image, width, height );
	return data ? { data, width, height, channels: 4, topDown: true, float: false } : null;

}

// pbrt's `encoding` of an 8-bit image, when not sRGB: a PNG's "linear" or "gamma g". Any other 8-bit image is sRGB
// whatever it says, as Image::Read decodes JPG and TGA through stb_image (util/image.cpp).
function encodingCurve( params ) {

	const encoding = pString( params, 'encoding', 'sRGB' );
	if ( ! /\.png$/i.test( pString( params, 'filename', '' ) ) ) return null;
	if ( encoding === 'linear' ) return ( v ) => v;
	const gamma = /^gamma\s+([\d.]+)$/.exec( encoding );
	return gamma ? ( v ) => v ** Number( gamma[ 1 ] ) : null;

}

const decoderFor = ( params ) => encodingCurve( params ) ?? srgbToLinear;

function uvMapping( params ) {

	return {
		su: pFloat( params, 'uscale', 1 ), sv: pFloat( params, 'vscale', 1 ),
		du: pFloat( params, 'udelta', 0 ), dv: pFloat( params, 'vdelta', 0 )
	};

}

const POSITION_MAPPINGS = new Set( [ 'planar', 'spherical', 'cylindrical' ] );

function pVector( params, name, dflt ) {

	const v = param( params, name )?.value;
	return v && v.length >= 3 ? [ v[ 0 ], v[ 1 ], v[ 2 ] ] : dflt;

}

/**
 * pbrt's TextureMapping2D::Create: `uv` scales and shifts the mesh's uv; a position mapping is a uv set of its own (`uv`),
 * generated per shape and read as it is. It maps from where the texture was declared (`ctm`).
 */
function textureMapping( params, ctm ) {

	const type = pString( params, 'mapping', 'uv' );
	if ( ! POSITION_MAPPINGS.has( type ) ) return { ...uvMapping( params ), uv: null };

	const uv = { type, textureFromWorld: M.invert( ctm ?? M.identity() ) };
	if ( type === 'planar' ) Object.assign( uv, {
		vs: pVector( params, 'v1', [ 1, 0, 0 ] ), vt: pVector( params, 'v2', [ 0, 1, 0 ] ),
		ds: pFloat( params, 'udelta', 0 ), dt: pFloat( params, 'vdelta', 0 )
	} );
	uv.key = JSON.stringify( uv );
	return { su: 1, sv: 1, du: 0, dv: 0, uv };

}

function setMapping( texture, { su, sv, du, dv, uv = null } ) {

	texture.repeat.set( su, sv );
	texture.offset.set( du, dv );
	if ( uv ) texture.userData.pbrtUV = uv;

}

// Material maps in the order that picks a surface's one uv set: its base colour's, else the first it has.
const UV_MAPS = [ 'map', 'roughnessMap', 'clearcoatRoughnessMap', 'normalMap', 'clearcoatNormalMap', 'metalnessMap', 'clearcoatMap', 'specularIntensityMap' ];
// The factor a dropped map leaves its mean in, and the channel the engine reads (three.js's: a mix's surface map holds
// clear coat, roughness and metalness in R, G and B).
const MAP_SCALARS = { roughnessMap: [ 'roughness', 1 ], clearcoatRoughnessMap: [ 'clearcoatRoughness', 1 ], metalnessMap: [ 'metalness', 2 ], clearcoatMap: [ 'clearcoat', 0 ], specularIntensityMap: [ 'specularIntensity', 3 ] };

// One channel's mean of a three-channel layer.
function channelMean( { data }, channel ) {

	let sum = 0;
	for ( let i = channel; i < data.length; i += 3 ) sum += data[ i ];
	return data.length ? sum / ( data.length / 3 ) : 0;

}

/** The position mapping a material's textures are read in, or null for the mesh's own uv. */
function uvSetOf( material ) {

	for ( const slot of UV_MAPS ) if ( material[ slot ] ) return material[ slot ].userData.pbrtUV ?? null;
	return null;

}

// An attribute with `sources`' values appended, one copy each.
function withCopies( attribute, sources ) {

	const { array, itemSize, count } = attribute;
	const out = new array.constructor( ( count + sources.length ) * itemSize );
	out.set( array.subarray( 0, count * itemSize ) );
	for ( let i = 0; i < sources.length; i ++ ) for ( let c = 0; c < itemSize; c ++ ) out[ ( count + i ) * itemSize + c ] = array[ sources[ i ] * itemSize + c ];
	return new BufferAttribute( out, itemSize, attribute.normalized );

}

// An attribute of the vertices `sources` names, in that order.
function gathered( attribute, sources ) {

	const { array, itemSize } = attribute;
	const out = new array.constructor( sources.length * itemSize );
	for ( let i = 0; i < sources.length; i ++ ) for ( let c = 0; c < itemSize; c ++ ) out[ i * itemSize + c ] = array[ sources[ i ] * itemSize + c ];
	return new BufferAttribute( out, itemSize, attribute.normalized );

}

/**
 * A float image (EXR, HDR, PFM) as 8-bit, the only texel a material map takes here: sRGB-encoded for a colour,
 * linear for data. Any other texture comes back as it is.
 */
function eightBit( texture, { srgb } ) {

	const data = texture?.image?.data;
	if ( ! ArrayBuffer.isView( data ) || data instanceof Uint8Array || data instanceof Uint8ClampedArray ) return texture;

	const { width, height } = texture.image;
	const bytes = new Uint8Array( width * height * 4 );
	const channels = data.length / ( width * height );
	for ( let i = 0; i < width * height; i ++ ) for ( let c = 0; c < 4; c ++ ) {

		const v = c < channels ? Math.min( 1, Math.max( 0, data[ i * channels + c ] ) ) : 1;
		bytes[ i * 4 + c ] = Math.round( 255 * ( srgb && c < 3 ? linearToSRGB( v ) : v ) );

	}

	const out = new DataTexture( bytes, width, height, RGBAFormat );
	out.flipY = texture.flipY;
	out.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
	out.wrapS = out.wrapT = RepeatWrapping;
	// No archive path: a stored scene keeps these bytes rather than decoding the float file again.
	out.needsUpdate = true;
	return out;

}

// Values a texel in pixels a channel copy reads: 8-bit or 32-bit float only (half floats are raw bits); else 0.
function channelStride( pixels ) {

	if ( ! pixels || pixels.data instanceof Uint16Array ) return 0;
	const stride = pixels.data.length / ( pixels.width * pixels.height );
	return Number.isInteger( stride ) ? stride : 0;

}

// Voxel i's centre at p0 + ( i + ½ ) / n × ( p1 − p0 ) in the medium's space, as pbrt's SampledGrid, placed by `world`.
function voxelCentres( world, p0, p1, n ) {

	return world.clone().multiply( new Matrix4().makeTranslation( ...p0 ) )
		.multiply( new Matrix4().makeScale( ...n.map( ( k, a ) => ( p1[ a ] - p0[ a ] ) / k ) ) ).multiply( new Matrix4().makeTranslation( 0.5, 0.5, 0.5 ) );

}

// A baked image as a texture: bytes bottom row first, sRGB unless a data map, in the uv mapping it was baked in.
function bakedTexture( { data, width, height, mapping }, { srgb = true } = {} ) {

	const texture = new DataTexture( data, width, height, RGBAFormat );
	texture.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
	texture.wrapS = texture.wrapT = RepeatWrapping;
	setMapping( texture, mapping );
	texture.needsUpdate = true;
	return texture;

}

/**
 * A thin lens of `radius` (scene units) as the camera's own effects (CameraManager applies them when the camera is
 * chosen): the same aperture radius in either DOF mode — `dofBlur` for 'look', a full-frame lens and its f-number for
 * 'physical' at one scene unit a metre — focused by hand at `focusDistance`.
 */
export function lensEffects( camera, radius, focusDistance ) {

	const ortho = camera.isOrthographicCamera === true;
	const tanHalf = ortho ? 1 : Math.tan( camera.fov * Math.PI / 360 );
	const focalLength = ortho ? 50 : 12 / tanHalf;
	return {
		enableDOF: true,
		focusDistance,
		aperture: focalLength * 0.001 / ( 2 * radius ),
		focalLength,
		apertureScale: 1,
		anamorphicRatio: 1,
		dofBlur: radius / ( focusDistance * tanHalf ),
		autoFocusMode: 'manual',
		afScreenPoint: { x: 0.5, y: 0.5 },
		orthoHeight: ortho ? ( camera.top - camera.bottom ) / camera.zoom : null,
	};

}

// pbrt's integrators as the engine's `integrator` setting; sppm's photon gathering is closest to vertex merging.
const PBRT_INTEGRATORS = new Map( [[ 'path', 'path' ], [ 'volpath', 'path' ], [ 'bdpt', 'bidirectional' ], [ 'sppm', 'vcm' ]] );

// pbrt's spherical camera as the engine's panorama: pbrt starts the image at camera +x and turns towards +z (forward),
// row 0 at +y, in the camera's own frame. The engine centres longitude 0 forward and turns right, so the image runs from
// 90° to −270°, the horizon not levelled (posed to face the middle, a pitched camera's tilt would become a roll).
const PBRT_PANORAMA = Object.freeze( { cameraProjection: 'equirectangular', panoramaLonRange: [ 90, - 270 ], panoramaLatRange: [ - 90, 90 ], panoramaLevelHorizon: false } );

// pbrt-v4's filter where a file names none (`PixelFilter "gaussian"`, radius 1.5, σ 0.5).
const PBRT_DEFAULT_FILTER = Object.freeze( { type: 'gaussian', radius: 1.5 } );

// What the scene asks the renderer for, where it says: the Integrator, its maxdepth (as bounces and the glass budget) and `regularize`, sppm's `radius` as
// vertex merging's (scene units), the Sampler's pixelsamples, the Film's resolution, as `exposure` pbrt's imaging
// ratio, shutter time × ISO / 100, the film's `whiteBalance`, as `sampleClamp` the Film's maxcomponentvalue before that
// ratio (pbrt caps the sensor's XYZ after it; its sppm writes the image itself and never caps), the PixelFilter (box,
// triangle or Gaussian; pbrt's Gaussian where none is named) as `pixelFilter` and `pixelFilterRadius` unless it is the
// engine's own box of 0.5 (not under bdpt or sppm: the engine's bidirectional integrators draw the plain pixel), and a
// spherical camera's panorama — scene metadata's `render`.
function renderRequest( ir ) {

	// Its `equalarea` square (pbrt's default) is the engine's equal-area projection, which has no framing of its own.
	const spherical = ir.camera?.type === 'spherical';
	const lat = spherical && pString( ir.camera.params, 'mapping', 'equalarea' ) === 'equirectangular';
	const render = ! spherical ? {} : lat
		? { ...PBRT_PANORAMA, panoramaLonRange: [ ...PBRT_PANORAMA.panoramaLonRange ], panoramaLatRange: [ ...PBRT_PANORAMA.panoramaLatRange ] }
		: { cameraProjection: 'equalArea' };
	const integrator = PBRT_INTEGRATORS.get( ir.integrator?.type );
	if ( integrator ) render.integrator = integrator;
	if ( ir.integrator?.maxdepth > 0 ) {

		// Held to the most a path counts (RenderSettings).
		render.maxBounces = Math.min( 254, Math.round( ir.integrator.maxdepth ) );
		// pbrt's depth counts glass events too, where the engine's glass budget is apart: past it, glass shades opaque
		// and nested glass goes dark.
		render.transmissiveBounces = Math.min( 255, Math.round( ir.integrator.maxdepth ) );

	}

	if ( ir.integrator?.regularize ) render.pathRegularization = true;
	if ( ir.integrator?.radius > 0 ) render.mergeRadius = ir.integrator.radius;
	if ( ir.sampler?.pixelsamples > 0 ) render.samples = Math.round( ir.sampler.pixelsamples );
	if ( ir.film?.resolutionGiven ) {

		render.width = ir.film.xresolution;
		render.height = ir.film.yresolution;

	}

	const shutter = ir.camera ? pFloat( ir.camera.params, 'shutterclose', 1 ) - pFloat( ir.camera.params, 'shutteropen', 0 ) : 1;
	const exposure = ( shutter > 0 ? shutter : 1 ) * ( ir.film?.iso ?? 100 ) / 100;
	if ( exposure > 0 && exposure !== 1 ) render.exposure = exposure;
	const cap = ir.film?.maxcomponentvalue;
	if ( cap > 0 && cap < Infinity && ir.integrator?.type !== 'sppm' ) render.sampleClamp = cap / ( exposure > 0 ? exposure : 1 );
	// No PixelFilter is pbrt's Gaussian of 1.5; the engine's bidirectional integrators draw the plain pixel (light tracing
	// splats into one).
	const filter = ir.pixelFilter === undefined ? PBRT_DEFAULT_FILTER : ir.pixelFilter;
	const splats = ir.integrator?.type === 'bdpt' || ir.integrator?.type === 'sppm';
	if ( filter && filter.radius > 0 && ! ( filter.type === 'box' && filter.radius === 0.5 ) && ! splats ) Object.assign( render, { pixelFilter: filter.type, pixelFilterRadius: filter.radius } );

	// Under a camera's own sensor curves pbrt balances for 6500 K unless told otherwise (film.cpp, PixelSensor::Create).
	const film = ir.film;
	const whiteBalance = film?.whiteBalance > 0 ? film.whiteBalance : film?.sensor && film.sensor !== 'cie1931' ? 6500 : 0;
	if ( whiteBalance > 0 ) render.whiteBalance = whiteBalance;

	return Object.keys( render ).length ? render : null;

}

const QUADRIC_SEGMENTS = 48; // around a whole turn

// pbrt's quadric parameters, clamped as pbrt clamps them (shapes.h).
function sphereParams( params ) {

	const radius = pFloat( params, 'radius', 1 );
	const z0 = pFloat( params, 'zmin', - radius ), z1 = pFloat( params, 'zmax', radius );
	const clamp = ( z ) => Math.min( radius, Math.max( - radius, z ) );
	return { radius, zMin: clamp( Math.min( z0, z1 ) ), zMax: clamp( Math.max( z0, z1 ) ), phiMax: phiMaxOf( params ) };

}

function cylinderParams( params ) {

	const z0 = pFloat( params, 'zmin', - 1 ), z1 = pFloat( params, 'zmax', 1 );
	return { radius: pFloat( params, 'radius', 1 ), zMin: Math.min( z0, z1 ), zMax: Math.max( z0, z1 ), phiMax: phiMaxOf( params ) };

}

function diskParams( params ) {

	return {
		radius: pFloat( params, 'radius', 1 ), inner: pFloat( params, 'innerradius', 0 ),
		height: pFloat( params, 'height', 0 ), phiMax: phiMaxOf( params )
	};

}

const phiMaxOf = ( params ) => Math.min( 360, Math.max( 0, pFloat( params, 'phimax', 360 ) ) ) * Math.PI / 180;

/**
 * A quadric as pbrt parameterises it: `at( u, v, p, n )` over [0, 1]², u around the z axis to `phiMax`; the uv is
 * pbrt's own. Triangles face ∂p/∂u × ∂p/∂v, pbrt's normal; a cell edge of no length (a pole, a centre) drops its
 * triangle.
 */
function quadric( phiMax, vSegments, at ) {

	const uSegments = Math.max( 3, Math.ceil( QUADRIC_SEGMENTS * phiMax / ( 2 * Math.PI ) ) );
	const row = uSegments + 1;
	const position = new Float32Array( row * ( vSegments + 1 ) * 3 );
	const normal = new Float32Array( position.length );
	const uv = new Float32Array( row * ( vSegments + 1 ) * 2 );
	const p = new Vector3(), n = new Vector3();

	for ( let j = 0; j <= vSegments; j ++ ) for ( let i = 0; i <= uSegments; i ++ ) {

		const k = j * row + i;
		at( i / uSegments, j / vSegments, p, n );
		p.toArray( position, k * 3 );
		n.toArray( normal, k * 3 );
		uv[ k * 2 ] = i / uSegments;
		uv[ k * 2 + 1 ] = j / vSegments;

	}

	let extent = 0;
	for ( let k = 0; k < position.length; k ++ ) extent = Math.max( extent, Math.abs( position[ k ] ) );
	const apart = ( a, b ) => Math.hypot( position[ a * 3 ] - position[ b * 3 ], position[ a * 3 + 1 ] - position[ b * 3 + 1 ], position[ a * 3 + 2 ] - position[ b * 3 + 2 ] ) > extent * 1e-6;
	const index = [];
	for ( let j = 0; j < vSegments; j ++ ) for ( let i = 0; i < uSegments; i ++ ) {

		const a = j * row + i, b = a + 1, c = a + row, d = c + 1;
		if ( apart( a, b ) ) index.push( a, b, d );
		if ( apart( c, d ) ) index.push( a, d, c );

	}

	const geometry = new BufferGeometry();
	geometry.setAttribute( 'position', new Float32BufferAttribute( position, 3 ) );
	geometry.setAttribute( 'normal', new Float32BufferAttribute( normal, 3 ) );
	geometry.setAttribute( 'uv', new Float32BufferAttribute( uv, 2 ) );
	geometry.setIndex( new Uint32BufferAttribute( new Uint32Array( index ), 1 ) );
	return geometry;

}

/**
 * The area pbrt's `power` is spread over: a quadric's whole, a mesh triangle's own (pbrt-v4 makes one light a triangle,
 * each given the whole power), as their mean; `uniform` false when the triangles' areas differ, so one radiance for
 * the mesh is not exact.
 */
function shapeArea( shape, geometry ) {

	const params = shape.params;
	switch ( shape.type ) {

		case 'sphere': {

			const { radius, zMin, zMax, phiMax } = sphereParams( params );
			return { area: phiMax * radius * ( zMax - zMin ), uniform: true };

		}

		case 'cylinder': {

			const { radius, zMin, zMax, phiMax } = cylinderParams( params );
			return { area: phiMax * radius * ( zMax - zMin ), uniform: true };

		}

		case 'disk': {

			const { radius, inner, phiMax } = diskParams( params );
			return { area: phiMax * 0.5 * ( radius * radius - inner * inner ), uniform: true };

		}

	}

	const world = new Matrix4().fromArray( shape.ctm );
	const position = geometry.getAttribute( 'position' );
	const index = geometry.index;
	const count = index ? index.count : position.count;
	const a = new Vector3(), b = new Vector3(), c = new Vector3();
	let area = 0, least = Infinity, most = 0;
	for ( let t = 0; t + 2 < count; t += 3 ) {

		a.fromBufferAttribute( position, index ? index.getX( t ) : t ).applyMatrix4( world );
		b.fromBufferAttribute( position, index ? index.getX( t + 1 ) : t + 1 ).applyMatrix4( world );
		c.fromBufferAttribute( position, index ? index.getX( t + 2 ) : t + 2 ).applyMatrix4( world );
		const one = b.sub( a ).cross( c.sub( a ) ).length() / 2;
		area += one;
		least = Math.min( least, one );
		most = Math.max( most, one );

	}

	const triangles = Math.floor( count / 3 );
	return { area: triangles ? area / triangles : 0, uniform: most <= least * 1.01 };

}

const CHECK_TEXELS = 64; // a baked checkerboard's texels along one check
const BILERP_TEXELS = 64;
// A baked dots texture's texels along one of its cells, and at most along a side: its pattern repeats only every 256 cells.
const DOT_TEXELS = 32;
const DOTS_MAX_TEXELS = 2048;
// A solid texture baked onto a shape: texels along a side at most and at least, rings filled past its uv charts' edges, and
// shapes a texture at most (later ones take its mean).
const SOLID_TEXELS = 1024;
const SOLID_MIN_TEXELS = 64;
const SOLID_PAD = 4;
const SOLID_SHAPES = 32;
// Rows drawn between two looks at the time slice.
const SOLID_ROWS = 16;
// A bake over the shape's own uvs.
const SOLID_MAPPING = { su: 1, sv: 1, du: 0, dv: 0, uv: null };
// Texture classes that read a texture input as its mean.
const MEAN_INPUTS = new Set( [ 'checkerboard', 'bilerp', 'dots' ] );

// `colorAt( s, t )` (linear RGB) over a w × h grid as sRGB bytes, bottom row first, clamped as pbrt clamps an albedo.
function rasterize( width, height, colorAt ) {

	const data = new Uint8Array( width * height * 4 );
	for ( let j = 0; j < height; j ++ ) for ( let i = 0; i < width; i ++ ) {

		const rgb = colorAt( ( i + 0.5 ) / width, ( j + 0.5 ) / height );
		const o = ( j * width + i ) * 4;
		for ( let c = 0; c < 3; c ++ ) data[ o + c ] = Math.round( 255 * linearToSRGB( Math.min( 1, Math.max( 0, rgb[ c ] ) ) ) );
		data[ o + 3 ] = 255;

	}

	return data;

}

/**
 * Rows r0 → r1 of a mesh's size × size bake over its uvs (bottom row first), drawing the triangles `tris` (index offsets):
 * each texel a triangle covers `f` at the point there, `toTexture` × the mesh's own position, with the footprint of one
 * texel along u and v as pbrt's FBm takes it (`len2`, its larger squared length), so a bake keeps the octaves it can hold.
 * `covered` marks a texel 1 drawn on a triangle's edge, 2 inside one.
 * @returns {number} texels drawn again where one of the triangles has them inside: uvs over each other
 */
function bakeSolidRows( f, { P, I, UV }, tris, toTexture, size, channels, r0, r1, values, covered ) {

	const m = toTexture, out = [ 0, 0, 0 ];
	const corner = ( i, k ) => m[ k ] * P[ 3 * i ] + m[ 4 + k ] * P[ 3 * i + 1 ] + m[ 8 + k ] * P[ 3 * i + 2 ] + m[ 12 + k ];
	const pa = [ 0, 0, 0 ], pb = [ 0, 0, 0 ], pc = [ 0, 0, 0 ];
	let overlaps = 0;
	for ( const t of tris ) {

		const a = I[ t ], b = I[ t + 1 ], c = I[ t + 2 ];
		const ua = UV[ 2 * a ], va = UV[ 2 * a + 1 ], ub = UV[ 2 * b ], vb = UV[ 2 * b + 1 ], uc = UV[ 2 * c ], vc = UV[ 2 * c + 1 ];
		const area = ( ub - ua ) * ( vc - va ) - ( uc - ua ) * ( vb - va );
		if ( ! ( Math.abs( area ) > 1e-12 ) ) continue;
		const x0 = Math.max( 0, Math.floor( Math.min( ua, ub, uc ) * size - 0.5 ) ), x1 = Math.min( size - 1, Math.ceil( Math.max( ua, ub, uc ) * size - 0.5 ) );
		const y0 = Math.max( r0, Math.floor( Math.min( va, vb, vc ) * size - 0.5 ) ), y1 = Math.min( r1 - 1, Math.ceil( Math.max( va, vb, vc ) * size - 0.5 ) );
		if ( y0 > y1 ) continue;
		for ( let k = 0; k < 3; k ++ ) {

			pa[ k ] = corner( a, k );
			pb[ k ] = corner( b, k );
			pc[ k ] = corner( c, k );

		}

		// dp/du and dp/dv in the texture's space, a texel's worth.
		const du1 = ub - ua, dv1 = vb - va, du2 = uc - ua, dv2 = vc - va;
		let lu = 0, lv = 0;
		for ( let k = 0; k < 3; k ++ ) {

			const e1 = pb[ k ] - pa[ k ], e2 = pc[ k ] - pa[ k ];
			lu += ( ( e1 * dv2 - e2 * dv1 ) / area ) ** 2;
			lv += ( ( e2 * du1 - e1 * du2 ) / area ) ** 2;

		}

		const len2 = Math.max( lu, lv ) / ( size * size );
		for ( let y = y0; y <= y1; y ++ ) {

			const v = ( y + 0.5 ) / size;
			for ( let x = x0; x <= x1; x ++ ) {

				const u = ( x + 0.5 ) / size;
				const wb = ( ( u - ua ) * ( vc - va ) - ( uc - ua ) * ( v - va ) ) / area;
				const wc = ( ( ub - ua ) * ( v - va ) - ( u - ua ) * ( vb - va ) ) / area;
				const wa = 1 - wb - wc;
				if ( wa < - 1e-6 || wb < - 1e-6 || wc < - 1e-6 ) continue;
				f( wa * pa[ 0 ] + wb * pb[ 0 ] + wc * pc[ 0 ], wa * pa[ 1 ] + wb * pb[ 1 ] + wc * pc[ 1 ], wa * pa[ 2 ] + wb * pb[ 2 ] + wc * pc[ 2 ], len2, out );
				const texel = y * size + x, inside = Math.min( wa, wb, wc ) > 1e-5 ? 2 : 1;
				// Neighbours share the texels on their common edge; one inside another is a second layer.
				if ( covered[ texel ] && ( inside === 2 || covered[ texel ] === 2 ) ) overlaps ++;
				covered[ texel ] = Math.max( covered[ texel ], inside );
				for ( let k = 0; k < channels; k ++ ) values[ channels * texel + k ] = out[ k ];

			}

		}

	}

	return overlaps;

}

// A clone that keeps the engine's own material properties, which three.js's copy() does not know.
export function cloneMaterial( material ) {

	const out = material.clone();
	for ( const key of Object.keys( material ) ) if ( ! ( key in out ) ) out[ key ] = material[ key ];
	return out;

}

// Materials a ray crosses, which can take the medium on a surface's other side by turning it over.
const TURNABLE_MATERIALS = new Set( [ 'dielectric', 'interface', 'none', '' ] );

// The surface facing the other way: normals negated and triangles rewound, on attributes of its own where they change
// (the geometry may be shared).
function turnedOver( geometry ) {

	const out = new BufferGeometry();
	for ( const name in geometry.attributes ) out.setAttribute( name, geometry.getAttribute( name ) );
	const normal = geometry.getAttribute( 'normal' );
	if ( normal ) out.setAttribute( 'normal', new BufferAttribute( normal.array.map( ( v ) => - v ), normal.itemSize, normal.normalized ) );
	const src = geometry.index?.array ?? null;
	const index = new Uint32Array( src ? src.length : geometry.getAttribute( 'position' ).count );
	for ( let t = 0; t + 2 < index.length; t += 3 ) {

		index[ t ] = src ? src[ t ] : t;
		index[ t + 1 ] = src ? src[ t + 2 ] : t + 2;
		index[ t + 2 ] = src ? src[ t + 1 ] : t + 1;

	}

	out.setIndex( new Uint32BufferAttribute( index, 1 ) );
	out.userData = { ...geometry.userData };
	return out;

}

// pbrt's shape alpha as the engine's blend mode: a ray passes with chance 1 − α, shadow rays too.
function translucent( material, alpha ) {

	const out = cloneMaterial( material );
	out.transparent = true;
	out.opacity = material.opacity * alpha;
	return out;

}

const sameMapping = ( texture, { su, sv, du, dv, uv } ) =>
	texture.repeat.x === su && texture.repeat.y === sv && texture.offset.x === du && texture.offset.y === dv &&
	uvKey( texture.userData.pbrtUV ) === uvKey( uv );

// An 8-bit image's colour with its alpha decoded as pbrt reads it; null when its alpha is opaque throughout.
function withDecodedAlpha( pixels, decode ) {

	if ( pixels.float || ! hasAlpha( pixels ) ) return null;
	const { data, width, height } = pixels;
	const lut = new Uint8Array( 256 );
	for ( let v = 0; v < 256; v ++ ) lut[ v ] = Math.round( 255 * Math.min( 1, Math.max( 0, decode( v / 255 ) ) ) );

	const out = new Uint8Array( width * height * 4 );
	const rowBytes = width * 4;
	for ( let y = 0; y < height; y ++ ) {

		const src = ( pixels.topDown ? height - 1 - y : y ) * rowBytes, dst = y * rowBytes;
		for ( let x = 0; x < rowBytes; x += 4 ) {

			out[ dst + x ] = data[ src + x ];
			out[ dst + x + 1 ] = data[ src + x + 1 ];
			out[ dst + x + 2 ] = data[ src + x + 2 ];
			out[ dst + x + 3 ] = lut[ data[ src + x + 3 ] ];

		}

	}

	const texture = new DataTexture( out, width, height, RGBAFormat );
	texture.colorSpace = SRGBColorSpace;
	texture.wrapS = texture.wrapT = RepeatWrapping;
	texture.needsUpdate = true;
	return texture;

}

/**
 * Names an unreadable texture may have been derived from. Moana binds colour as
 * `"texture reflectance" "el:part_Color"` and leaves `MakeNamedMaterial "el:part"` in the
 * shared library, so the colour survives the .ptx files being a separate download.
 */
function materialNameCandidates( texName ) {

	const out = [ texName ];
	let n = texName;
	const strips = [
		v => v.replace( /-renamed-\d+$/, '' ),
		v => v.replace( /\d+$/, '' ),
		v => v.replace( /_Color$/i, '' ),
		v => v.replace( /\d+$/, '' )
	];

	for ( const strip of strips ) {

		const next = strip( n );
		if ( next !== n && next ) out.push( n = next );

	}

	return out;

}

// Alike but for their portal.
function sameSky( a, b ) {

	const names = new Set( [ ...Object.keys( a.params ), ...Object.keys( b.params ) ] );
	names.delete( 'portal' );
	for ( const name of names ) if ( JSON.stringify( a.params[ name ] ) !== JSON.stringify( b.params[ name ] ) ) return false;
	return String( a.ctm ) === String( b.ctm );

}

// An equirectangular sky's linear RGB × `gain`, read bilinearly at (u, v), u wrapping; v = 0 is straight down (row 0),
// as the engine's equirect and its CDF lay it out. Null where its pixels cannot be read here.
function skyReader( texture, gain ) {

	const pixels = texturePixels( texture );
	if ( ! pixels || ! ( pixels.width > 0 ) || ! ( pixels.height > 0 ) ) return null;
	const { data, width, height, topDown, float } = pixels;
	const channels = data.length / ( width * height );
	if ( ! Number.isInteger( channels ) || channels < 3 ) return null;
	let value = ( i ) => data[ i ];
	if ( data instanceof Uint16Array ) value = ( i ) => DataUtils.fromHalfFloat( data[ i ] );
	// An 8-bit sky is sRGB, as pbrt reads a PNG.
	else if ( ! float ) value = ( i ) => SRGB_TO_LINEAR[ data[ i ] ];
	const row = topDown ? ( y ) => height - 1 - y : ( y ) => y;
	const texel = ( x, y, c ) => value( ( row( y ) * width + ( ( x % width ) + width ) % width ) * channels + c ) * gain;

	return {
		width, height,
		read( u, v, out ) {

			const fx = u * width - 0.5, fy = Math.min( height - 1, Math.max( 0, v * height - 0.5 ) );
			const x0 = Math.floor( fx ), y0 = Math.floor( fy ), y1 = Math.min( height - 1, y0 + 1 );
			const tx = fx - x0, ty = fy - y0;
			for ( let c = 0; c < 3; c ++ ) {

				const top = texel( x0, y0, c ) * ( 1 - tx ) + texel( x0 + 1, y0, c ) * tx;
				const bottom = texel( x0, y1, c ) * ( 1 - tx ) + texel( x0 + 1, y1, c ) * tx;
				out[ c ] = top * ( 1 - ty ) + bottom * ty;

			}

		},
	};

}

// pbrt adds every infinite light; the engine has one environment: their sum, at the largest one's size.
function sumEquirects( skies, warn ) {

	const readers = [];
	for ( const { texture, gain, name } of skies ) {

		const reader = skyReader( texture, gain );
		if ( reader ) readers.push( reader );
		else warn( `infinite light ${name}: its pixels cannot be read back here, so it is left out of the environment` );

	}

	if ( readers.length === 0 ) return skies[ 0 ].texture;
	const size = readers.reduce( ( a, r ) => ( r.width * r.height > a.width * a.height ? r : a ), { width: 0, height: 0 } );
	const { width, height } = size;
	const data = new Float32Array( width * height * 4 );
	const rgb = [ 0, 0, 0 ];
	for ( let y = 0; y < height; y ++ ) for ( let x = 0; x < width; x ++ ) {

		const o = ( y * width + x ) * 4;
		for ( const reader of readers ) {

			reader.read( ( x + 0.5 ) / width, ( y + 0.5 ) / height, rgb );
			data[ o ] += rgb[ 0 ];
			data[ o + 1 ] += rgb[ 1 ];
			data[ o + 2 ] += rgb[ 2 ];

		}

		data[ o + 3 ] = 1;

	}

	const out = new DataTexture( data, width, height, RGBAFormat, FloatType );
	out.mapping = EquirectangularReflectionMapping;
	out.minFilter = LinearFilter;
	out.magFilter = LinearFilter;
	out.needsUpdate = true;
	return out;

}

/** `Matrix4.decompose` into `object`, but where an axis is scaled to nothing: three.js takes that for full size, unturned. */
export function placeBy( object, matrix ) {

	const { position, quaternion, scale } = object;
	matrix.decompose( position, quaternion, scale );
	if ( matrix.determinantAffine() !== 0 ) return object;
	const axes = [ 0, 4, 8 ].map( ( o ) => new Vector3().fromArray( matrix.elements, o ) );
	scale.set( ...axes.map( ( axis ) => axis.length() ) );
	// The missing axes, square to the others.
	const first = axes.findIndex( ( axis ) => axis.lengthSq() > 0 );
	if ( first < 0 ) return object;
	const [ u, v, w ] = [ 0, 1, 2 ].map( ( k ) => axes[ ( first + k ) % 3 ].normalize() );
	if ( v.lengthSq() === 0 ) w.lengthSq() > 0 ? v.crossVectors( w, u ) : v.set( u.z, - u.x, u.y ).cross( u ).normalize();
	w.crossVectors( u, v );
	quaternion.setFromRotationMatrix( new Matrix4().makeBasis( ...axes ) );
	return object;

}

/**
 * A skewed transform as two that position, rotation and scale can hold, `[ outer, inner ]`; null where it has no skew.
 * One-sided Jacobi: turning the axes in pairs until all are square to each other.
 */
export function splitSkew( matrix ) {

	const axes = [ 0, 4, 8 ].map( ( o ) => new Vector3().fromArray( matrix.elements, o ) );
	const turned = [ new Vector3( 1, 0, 0 ), new Vector3( 0, 1, 0 ), new Vector3( 0, 0, 1 ) ];
	const pairs = [[ 0, 1 ], [ 0, 2 ], [ 1, 2 ]];
	const off = ( p, q, limit ) => Math.abs( axes[ p ].dot( axes[ q ] ) ) > limit * axes[ p ].length() * axes[ q ].length();
	if ( ! pairs.some( ( [ p, q ] ) => off( p, q, 1e-5 ) ) ) return null;
	for ( let sweep = 0; sweep < 30 && pairs.some( ( [ p, q ] ) => off( p, q, 1e-9 ) ); sweep ++ ) for ( const [ p, q ] of pairs ) {

		if ( ! off( p, q, 1e-12 ) ) continue;
		const zeta = ( axes[ q ].lengthSq() - axes[ p ].lengthSq() ) / ( 2 * axes[ p ].dot( axes[ q ] ) );
		const t = ( zeta < 0 ? - 1 : 1 ) / ( Math.abs( zeta ) + Math.hypot( 1, zeta ) ), c = 1 / Math.hypot( 1, t );
		for ( const v of [ axes, turned ] ) {

			const a = v[ p ].clone();
			v[ p ].multiplyScalar( c ).addScaledVector( v[ q ], - c * t );
			v[ q ].multiplyScalar( c ).addScaledVector( a, c * t );

		}

	}

	return [ new Matrix4().makeBasis( ...axes ).copyPosition( matrix ), new Matrix4().makeBasis( ...turned ).transpose() ];

}

export class PBRTSceneBuilder {

	/**
	 * @param {object} resolvers
	 * @param {(filename:string)=>Promise<BufferGeometry>} [resolvers.resolvePLY]
	 * @param {(filename:string)=>Promise<import('three').Texture>} [resolvers.resolveImage]
	 * @param {(filename:string)=>Promise<import('three').Texture>} [resolvers.resolveEnvironment]
	 * @param {(filename:string)=>Promise<?Uint8Array>} [resolvers.resolveFile] - a file's bytes (a grid medium's .nvdb)
	 * @param {boolean} [resolvers.convertHandedness=false]
	 * @param {(done:number, total:number)=>?Promise} [resolvers.pause] - called as shapes are built; a promise it
	 *   returns is waited on, which lets the host redraw
	 */
	constructor( resolvers = {} ) {

		this.maxTriangles = resolvers.maxTriangles ?? DEFAULT_TRIANGLE_BUDGET;
		this.maxPlacements = resolvers.maxPlacements ?? DEFAULT_PLACEMENT_BUDGET;
		this.mergeShapesAbove = resolvers.mergeShapesAbove ?? DEFAULT_MERGE_MIN_SHAPES;
		this.curveSteps = resolvers.curveSteps ?? DEFAULT_CURVE_STEPS;
		this.curveSides = resolvers.curveSides ?? null;
		this.curveTolerance = resolvers.curveTolerance ?? DEFAULT_CURVE_TOLERANCE;
		this.ptexMemory = resolvers.ptexMemory ?? DEFAULT_PTEX_MEMORY;
		this.displacementTriangles = resolvers.displacementTriangles ?? DISPLACE_MAX_TRIANGLES;
		this.ptexPageSize = resolvers.ptexPageSize ?? DEFAULT_PTEX_PAGE_SIZE;
		this.resolvePtex = resolvers.resolvePtex || ( async () => null );
		this.resolvePLY = resolvers.resolvePLY || ( async () => null );
		this.resolveImage = resolvers.resolveImage || ( async () => null );
		this.resolveEnvironment = resolvers.resolveEnvironment || resolvers.resolveImage || ( async () => null );
		this.resolveFile = resolvers.resolveFile || ( async () => null );
		this.convertHandedness = resolvers.convertHandedness === true;
		// What a mesh without uvs reads (GeometryExtractor's `missingUV`): pbrt's triangle uv, USD's 0, 0.
		this.missingUV = resolvers.missingUV ?? 'triangle';
		this._usage = resolvers.usage ?? null;
		this.pause = resolvers.pause ?? null;
		this._shapesDone = 0;
		this._shapeTotal = 0;

		this.warnings = [];
		this.report = []; // per-mesh diagnostics for debugging imports
		this._materialCache = new Map(); // material obj -> Map(areaLight obj -> MeshPhysicalMaterial)
		this._textureCache = new Map(); // texName -> { texture } | { constant }
		this._geometryCache = new Map(); // shape object -> Promise<BufferGeometry|null>
		this._materialBySignature = new Map(); // visual signature -> shared MeshPhysicalMaterial
		this._noUVMaterials = new Map(); // textured material -> its map-less clone
		this._plyCache = new Map(); // filename -> Promise<BufferGeometry|null>
		this._imageCache = new Map(); // filename -> Promise<Texture|null>, decoded once for every named texture
		this._heldImages = new Map(); // source -> its hold: images a bake read, held until the build ends
		this._failedImages = new WeakSet(); // sources whose image could not be decoded for a bake
		this._termCache = new Map(); // texture name + channels -> Promise<{rgb}|{layer, tint?}|null>
		this._layers = new Map(); // an image map's file, encoding, scale, invert and mapping -> its layer
		this._layerIds = new Map(); // layer -> its number in the keys below
		this._floatMaps = new Map(); // what a float map computes from which layers and values -> Promise<DataTexture|null>
		this._channelCopies = new WeakMap(); // texture -> Map(channel and shape -> Promise<DataTexture|null>, or its mean)
		this._emissionMeans = new WeakMap(); // an area light's image map -> its mean linear value, for `power`
		this._mediumMaterials = new Map(); // material -> Map(medium name -> material with its attenuation)
		this._mediumWarnings = new Set();
		this._alphaMaterials = new Map(); // material -> Map(alpha texture name or #value -> Promise<material>)
		this._mappings = new Map(); // texture name -> its textureMapping()
		this._solidMeans = new Map(); // solid texture def -> its mean rgb
		this._solidValues = new WeakMap(); // a solid texture's map for one shape -> its values, unclamped (bake layers, heights)
		this._solidWarnings = new Set();
		this._oneUVSets = new WeakMap(); // material -> itself, or its maps read in one uv set
		this._uvWarnings = new Set();
		this._faceIndices = new WeakMap(); // geometry -> its triangles' Ptex face ids
		this._ptexCorners = new WeakMap(); // geometry -> each triangle corner's corner of its Ptex face
		this._ptexFiles = new Map(); // filename|encoding -> { info, slots, maps: page -> map }
		this._ptexMaps = new WeakMap(); // map -> { file, page }
		this._ptexGeometries = new WeakMap(); // geometry -> Map( file -> [ { geometry, page } ] )
		this._ptexMaterials = new WeakMap(); // material -> Map( page -> material reading that page )

	}

	warn( msg ) {

		this.warnings.push( msg );

	}

	/** @private */
	_tick() {

		return this.pause ? this.pause( this._shapesDone, this._shapeTotal ) : null;

	}

	/**
	 * @param {object} ir - output of PBRTParser
	 * @returns {Promise<{group:Group, camera:PerspectiveCamera|OrthographicCamera|null, environment:object|null, warnings:string[]}>}
	 */
	async build( ir ) {

		try {

			return await this._build( ir );

		} finally {

			this.closePools();

		}

	}

	/** Closes the worker pools a build or a bake started. */
	closePools() {

		this._curvePool?.close();
		this._curvePool = undefined;
		this._refinePool?.close();
		// Null: a refine still running after a failed build refines on the page rather than start a pool nobody closes.
		this._refinePool = null;
		this._bakePool?.close();
		// Null: a bake still running after a failed build bakes on the page rather than start a pool nobody closes.
		this._bakePool = null;
		this._graphPool?.close();
		this._graphPool = null;

	}

	/** Lets go of the shared-memory copies bakes sent to workers. */
	releaseShared() {

		this._sharedArrays = undefined;

	}

	/** Lets the next bakes start the worker pools closePools closed (a MaterialX setting edited after the load); open ones stay. */
	reopenPools() {

		this._bakePool ||= undefined;
		this._graphPool ||= undefined;

	}

	/** @private */
	async _build( ir ) {

		this.ir = ir;
		this._splitDirectionMix( ir );
		this._bakeSolidShapes( ir );
		// Built again for their moving placements, so freed and accounted for only at the end.
		this._keepShapes = new Set();
		const moving = [ ...( ir.animatedInstances ?? [] ).map( ( placed ) => placed.name ), ...( ir.movingInstances ?? [] ).flatMap( ( m ) => [ ...m.instances.keys() ] ) ];
		for ( const name of moving ) for ( const shape of ir.objects.get( name ) ?? [] ) {

			this._keepShapes.add( shape );
			this._usage?.open( shape.params, `Shape ${shape.type}`, 'alpha' );

		}

		// One decoded .ply serves every shape naming it: a merge frees it only as its last direct
		// user, and never while a template or an unmerged shape holds its geometry.
		this._plyUsers = new Map();
		this._plyHeld = new Set();
		for ( const shape of ir.shapes ) if ( shape?.type === 'plymesh' ) {

			const file = pString( shape.params, 'filename', null );
			this._plyUsers.set( file, ( this._plyUsers.get( file ) ?? 0 ) + 1 );

		}

		for ( const template of ir.objects.values() ) for ( const shape of template ) if ( shape.type === 'plymesh' ) this._plyHeld.add( pString( shape.params, 'filename', null ) );
		// Displaced meshes refine in workers: all start now, side by side, not each when the walk below reaches it
		// (kroken's ten took 9.6 s one after another). A failure surfaces where the walk awaits it.
		// Only what the walk builds: top-level shapes (not a medium's boundary) and placed templates.
		const refineEarly = ( shape ) => shape?.type === 'plymesh' && shape.params.displacement && ! shape.interior && ! shape.exterior && this._buildGeometry( shape ).catch( () => {} );
		ir.shapes.forEach( refineEarly );
		for ( const [ name, list ] of ir.instances ) if ( list.count > 0 ) ir.objects.get( name )?.forEach( refineEarly );
		this._recoveredColors = 0;
		this._missingPtex = [];
		this.reportedMeshes = 0;
		this.triangleCount = 0; // stored triangles — a shared geometry counts once
		this.placementCount = 0;
		this.skippedForBudget = 0;
		this._countedGeometries = new WeakSet();
		const group = new Group();
		group.name = 'PBRTScene';

		this._batches = ir.shapes.length >= this.mergeShapesAbove ? new Map() : null;
		this._mergedBatches = 0;
		this.mergedShapes = 0;
		this.droppedNoTemplate = 0;
		this._instancedMeshes = 0;
		this._animated = []; // { node, motion }
		this._shapesDone = 0;
		this._shapeTotal = ir.shapes.length;
		for ( const name of ir.instances.keys() ) this._shapeTotal += ir.objects.get( name )?.length ?? 0;
		await this._preparePtex( ir );
		await this._gridMediumVolumes( ir, group );

		// Shapes (direct + instanced)
		for ( let i = 0; i < ir.shapes.length; i ++ ) {

			if ( this._overBudget() ) {

				this.skippedForBudget += ir.shapes.length - i;
				break;

			}

			this._shapesDone ++;
			await this._tick();
			const shape = ir.shapes[ i ];
			if ( ( this._volumeMedia.has( shape.interior ) || this._volumeMedia.has( shape.exterior ) ) && BOUNDARY_MATERIALS.has( shape.material?.type ?? 'diffuse' ) ) {

				// Built only to clip the volume: one use of its .ply less.
				if ( shape.type === 'plymesh' ) this._lastPlyUse( pString( shape.params, 'filename', null ) );
				continue;

			}

			const [ geometry, surface ] = await Promise.all( [
				this._batches && ! shape.shared && ! shape.solidBake && ! this._geometryCache.has( shape ) ? this._createGeometry( shape ) : this._buildGeometry( shape ),
				this._getMaterial( shape )
			] );
			// Built through the cache only so its solid textures bake on the geometry it is drawn with.
			if ( shape.solidBake ) this._geometryCache.delete( shape );
			if ( ! geometry ) continue;
			const sharedMaterial = shape.areaLight ? this._poweredMaterial( shape, geometry, surface ) : surface;

			// A moving shape needs a node of its own to move; those on one moving node merge there.
			if ( this._batches && ! shape.motion && ! shape.shared && ! shape.mesh && geometry.getAttribute( 'position' ).count <= MERGE_VERTEX_LIMIT ) {

				this._mergeShape( shape, geometry, sharedMaterial, group );
				ir.shapes[ i ] = null; // its parsed arrays are copied out; let them go
				continue;

			}

			if ( shape.type === 'plymesh' ) this._plyHeld.add( pString( shape.params, 'filename', null ) );

			const parts = this._surfaceParts( geometry, sharedMaterial, shape.ctm );
			for ( let k = 0; k < parts.length; k ++ ) {

				const { node = group } = shape;
				const mesh = this._meshFromGeometry( shape, parts[ k ].geometry, parts[ k ].material, shape.node ? shape.relativeCTM : shape.ctm, parts.length > 1 ? `shape_${i}_${k}` : `shape_${i}`, !! shape.node );
				if ( ! mesh ) continue;
				node.add( mesh.parent ?? mesh );
				if ( shape.motion ) this._animate( mesh, shape.motion );

			}

		}

		if ( this._batches ) {

			for ( const [ node, batches ] of this._batches ) for ( const slot of batches.values() ) {

				for ( const batch of slot ) this._flushBatch( batch, node );

			}

			this._batches = null;

		}

		await this._buildInstances( ir, group );
		await this._buildAnimatedPlacements( ir, group );
		// A USD scene's moving nodes, what hangs on them built already.
		for ( const { node, instances } of ir.movingInstances ?? [] ) await this._buildInstances( { ...ir, instances, skippedInstances: 0 }, node, false );
		for ( const node of ir.movingNodes ?? [] ) group.add( node );

		if ( this.skippedForBudget > 0 ) this.warn(
			`stopped at ${this.triangleCount.toLocaleString()} stored triangles ` +
			`(budget ${this.maxTriangles.toLocaleString()}) and ${this.placementCount.toLocaleString()} placements ` +
			`(budget ${this.maxPlacements.toLocaleString()}); ${this.skippedForBudget.toLocaleString()} placement(s) skipped`
		);

		// Camera
		let camera = null;
		if ( ir.camera ) {

			camera = this._buildCamera( ir.camera, ir.film );
			if ( camera ) group.add( camera );

		}

		const animations = ir.animation ? this._buildClip( ir, camera ) : [];

		for ( const light of ir.lights ) this._usage?.open( light.params, `LightSource ${light.type}` );
		// Infinite light → environment
		const environment = await this._buildEnvironment( ir.lights );
		await this._buildLamps( ir.lights, group );

		this._reportUnsupportedLights( ir.lights );

		if ( this._missingPtex.length > 0 ) this.warn(
			`${this._missingPtex.length} Ptex file(s) not found or unreadable (${this._missingPtex.slice( 0, 3 ).join( ', ' )}${this._missingPtex.length > 3 ? ', …' : ''}) — untextured`
		);

		if ( this._recoveredColors > 0 ) this.warn(
			`${this._recoveredColors} unreadable texture(s) fell back to the like-named material's colour`
		);

		group.traverse( ( object ) => {

			if ( object.isMesh && ! object.geometry.getAttribute( 'uv' ) ) object.geometry.userData.missingUV = this.missingUV;

		} );

		return {
			group, camera, environment, animations,
			render: renderRequest( ir ),
			report: this.report,
			meshCount: this.reportedMeshes,
			triangleCount: this.triangleCount,
			placementCount: this.placementCount,
			mergedShapes: this.mergedShapes,
			droppedNoTemplate: this.droppedNoTemplate,
			skippedForBudget: this.skippedForBudget,
			ptex: this.ptexStats ?? null,
			warnings: this.warnings.concat( ir.warnings || [] )
		};

	}

	// ── shapes ─────────────────────────────────────────────────────

	_overBudget() {

		return this.triangleCount >= this.maxTriangles || this.placementCount >= this.maxPlacements;

	}

	/**
	 * Charge a geometry's triangles to the storage budget once, however many placements use
	 * it — or at `each` use, as a mesh that bends has its own. Returns its triangle count either way.
	 * @private
	 */
	_accountGeometry( geometry, each = false ) {

		const tris = geometry.index ? geometry.index.count / 3 : geometry.getAttribute( 'position' ).count / 3;
		if ( each || ! this._countedGeometries.has( geometry ) ) {

			this._countedGeometries.add( geometry );
			this.triangleCount += tris;

		}

		return tris;

	}

	/**
	 * Placements become InstancedMesh batches: one object per template shape, carrying a
	 * matrix per placement. Moana's beach ground cover alone is 21 million placements, and a
	 * Three.js object each would be the whole budget before a triangle is traced.
	 */
	/** @param {boolean} [merge=true] - a template's small shapes into one; not where several calls place it, each merging anew */
	async _buildInstances( ir, group, merge = true ) {

		if ( ir.skippedInstances > 0 ) this.skippedForBudget += ir.skippedInstances;

		const scratch = new Float64Array( 16 );
		const matrix = new Matrix4();
		// A template's shapes at the same relative transform share one matrix attribute, which the
		// engine places as one object: one TLAS entry a copy, not one a shape.
		const sharedMatrices = new Map();

		const place = ( list, geometry, material, rel, shapeType, materialType, tris ) => {

			const relKey = rel ? Array.prototype.join.call( rel, ',' ) : '';
			let byRel = sharedMatrices.get( list );
			if ( ! byRel ) sharedMatrices.set( list, byRel = new Map() );
			const shared = byRel.get( relKey );

			const affordable = Math.max( 0, this.maxPlacements - this.placementCount );
			const count = shared ? shared.count : Math.min( list.count, affordable );
			if ( ! shared && count < list.count ) this.skippedForBudget += list.count - count;
			if ( count === 0 ) return;

			const mesh = new InstancedMesh( geometry, material, count );
			mesh.name = `instance_${this._instancedMeshes ++}`;
			mesh.frustumCulled = false;

			if ( shared ) mesh.instanceMatrix = shared.attribute;
			else {

				for ( let i = 0; i < count; i ++ ) {

					if ( rel ) M.multiplyInto( scratch, list.matrices, i * 16, rel );
					else for ( let e = 0; e < 16; e ++ ) scratch[ e ] = list.matrices[ i * 16 + e ];
					mesh.setMatrixAt( i, matrix.fromArray( this.convertHandedness ? M.multiply( FLIP_Z, scratch ) : scratch ) );

				}

				mesh.instanceMatrix.needsUpdate = true;
				byRel.set( relKey, { attribute: mesh.instanceMatrix, count } );
				this.placementCount += count;

			}

			// While the matrices are still in memory: the scene's framing reads every box.
			computeInstanceBoundingBoxes( mesh );

			group.add( mesh );

			this.reportedMeshes += count;
			if ( this.report.length < MAX_REPORT_ROWS ) this.report.push( {
				mesh: `${mesh.name} ×${count}`,
				shape: shapeType,
				material: materialType,
				color: '#' + material.color.getHexString(),
				map: material.map ? 'yes' : '-',
				uv: geometry.getAttribute( 'uv' ) ? 'yes' : 'NO',
				normals: geometry.getAttribute( 'normal' ) ? 'yes' : 'NO',
				emissive: material.emissiveIntensity > 0 ? `#${material.emissive.getHexString()}×${material.emissiveIntensity}` : '-',
				size: `instanced`,
				tris,
			} );

		};

		const placeBatch = ( list, batch ) => {

			if ( batch && batch.triangles > 0 ) place( list, this._batchGeometry( batch ), batch.material, null, 'merged', '-', batch.triangles );

		};

		for ( const { name, list, template } of this._samePlacementGroups( ir ) ) {

			if ( ! template ) {

				// Counted, not just warned: these are placements that silently leave the scene,
				// and a caller reading skippedForBudget would otherwise be told nothing was lost.
				this.droppedNoTemplate += list.count;
				this.warn( `ObjectInstance "${name}" has no template — ${list.count.toLocaleString()} placement(s) dropped` );
				continue;

			}

			// A template's own small shapes share its placements, so they merge in its space: the
			// eight Pandanus trees in Moana hold 22,965 leaves each. A .ply may be shared with
			// other templates and stays whole.
			let inline = 0;
			for ( const shape of template ) if ( shape.type !== 'plymesh' && ! shape.shared ) inline ++;
			const batches = merge && inline >= 2 ? new Map() : null;

			for ( const shape of template ) {

				this._shapesDone ++;
				if ( this._overBudget() ) {

					this.skippedForBudget += list.count;
					continue;

				}

				await this._tick();
				const [ built, sharedMaterial ] = await Promise.all( [
					this._buildGeometry( shape ),
					this._getMaterial( shape )
				] );
				if ( ! built ) continue;
				let geometry = built;

				const rel = shape.relativeCTM || shape.ctm;
				const ptex = this._ptexSplit( geometry, sharedMaterial );
				if ( ptex ) {

					for ( const part of ptex ) place( list, part.geometry, part.material, rel, shape.type, shape.material?.type || 'diffuse', this._accountGeometry( part.geometry ) );
					continue;

				}

				if ( uvSetOf( sharedMaterial ) ) {

					if ( this._placeMapped( list, shape, geometry, sharedMaterial, rel, group, name ) ) continue;
					geometry = this._mappedGeometry( geometry, sharedMaterial, M.multiplyInto( new Array( 16 ), list.matrices, 0, rel ) );

				} else if ( batches && shape.type !== 'plymesh' && ! shape.shared && geometry.getAttribute( 'position' ).count <= MERGE_VERTEX_LIMIT ) {

					this._geometryCache.delete( shape );
					const full = this._appendToBatch( batches, shape, geometry, sharedMaterial, rel );
					this._releaseMerged( shape, geometry );
					placeBatch( list, full );
					continue;

				}

				const tris = this._accountGeometry( geometry );
				const material = this._materialForGeometry( shape, geometry, sharedMaterial, `instances_${name}` );
				place( list, geometry, material, rel, shape.type, shape.material?.type || 'diffuse', tris );

			}

			if ( batches ) for ( const slot of batches.values() ) {

				for ( const batch of slot ) placeBatch( list, batch );

			}

			// Copied into each InstancedMesh: 576 MB at 9M placements, held to the end otherwise.
			freeNow( list.matrices );
			freeNow( list.matricesEnd );

		}

	}

	/**
	 * pbrt maps each copy of a template where it stands, so a shape textured by position is placed as a mesh a copy, each
	 * with its own uv set. False, placing nothing, past MAPPED_COPY_TRIANGLES: the copies then share the first one's.
	 * @private
	 */
	_placeMapped( list, shape, geometry, material, rel, group, name ) {

		const tris = ( geometry.index ? geometry.index.count : geometry.getAttribute( 'position' ).count ) / 3;
		if ( list.count * tris > MAPPED_COPY_TRIANGLES ) {

			this.warn( `ObjectInstance "${name}": its ${list.count.toLocaleString()} copies share the first one's uv from a position-mapped texture` );
			return false;

		}

		let i = 0;
		for ( ; i < list.count && ! this._overBudget(); i ++ ) {

			const world = M.multiplyInto( new Array( 16 ), list.matrices, i * 16, rel );
			const mesh = this._meshFromGeometry( shape, this._mappedGeometry( geometry, material, world ), material, world, `instances_${name}_${i}` );
			group.add( mesh.parent ?? mesh );

		}

		this.skippedForBudget += list.count - i;
		return true;

	}

	/**
	 * Templates placed at exactly the same transforms, as one template. Each Pandanus tree
	 * includes ten leaf files; kept apart they were ten overlapping instances a ray entered
	 * one after another, and the tree rendered 60 % slower than with its leaves world-baked.
	 * @private
	 */
	_samePlacementGroups( ir ) {

		const groups = [];
		const buckets = new Map();

		for ( const [ name, list ] of ir.instances ) {

			const template = ir.objects.get( name );
			if ( ! template || list.matricesEnd ) {

				groups.push( { name, list, template } );
				continue;

			}

			const key = `${list.count}:${Array.prototype.join.call( list.matrices.subarray( 0, 16 ), ',' )}`;
			let bucket = buckets.get( key );
			if ( ! bucket ) buckets.set( key, bucket = [] );

			const same = bucket.find( g => samePlacements( g.list, list ) );
			if ( same ) {

				if ( same.template === ir.objects.get( same.name ) ) same.template = same.template.slice();
				for ( const shape of template ) same.template.push( shape );
				freeNow( list.matrices );
				continue;

			}

			const group = { name, list, template };
			bucket.push( group );
			groups.push( group );

		}

		return groups;

	}

	/** Moving placements, one Group each: an InstancedMesh cannot move a single instance. */
	async _buildAnimatedPlacements( ir, group ) {

		const placements = ir.animatedInstances ?? [];
		for ( let k = 0; k < placements.length; k ++ ) {

			const { name, motion } = placements[ k ];
			const template = ir.objects.get( name );
			if ( ! template ) {

				this.droppedNoTemplate ++;
				continue;

			}

			if ( this._overBudget() ) {

				this.skippedForBudget += placements.length - k;
				break;

			}

			const node = new Group();
			node.name = `placement_${k}`;
			const start = Array.from( motion.matrices.subarray( 0, 16 ) );
			placeBy( node, new Matrix4().fromArray( this.convertHandedness ? M.multiply( FLIP_Z, start ) : start ) );

			for ( let s = 0; s < template.length; s ++ ) {

				const shape = template[ s ];
				const [ geometry, sharedMaterial ] = await Promise.all( [ this._buildGeometry( shape ), this._getMaterial( shape ) ] );
				if ( ! geometry ) continue;
				const rel = shape.relativeCTM || shape.ctm;
				for ( const part of this._surfaceParts( geometry, sharedMaterial, M.multiply( start, rel ) ) ) {

					const mesh = this._meshFromGeometry( shape, part.geometry, part.material, rel, `${node.name}_${s}`, true );
					if ( mesh ) node.add( mesh.parent ?? mesh );

				}

			}

			if ( node.children.length === 0 ) continue;
			group.add( node );
			this._animate( node, motion );

		}

	}

	/** Remember a node's keyframes and put it in its first-frame visibility. @private */
	_animate( node, motion ) {

		if ( motion.visible ) node.visible = motion.visible[ 0 ] === 1;
		this._animated.push( { node, motion } );

	}

	/** One clip for the scene, with tracks only for what changes. @private */
	_buildClip( ir, camera ) {

		const tracks = [];

		for ( const { node, motion } of this._animated ) {

			this._transformTracks( tracks, node.name, motion, ( m, o ) => {

				const key = Array.from( m.subarray( o, o + 16 ) );
				return this.convertHandedness ? M.multiply( FLIP_Z, key ) : key;

			} );

			this._visibilityTrack( tracks, node.name, motion );

		}

		// A USD scene's cameras and lights, built apart: moved as they stand, with tracks of their own beside.
		for ( const { object, motion, tracks: own } of ir.animatedObjects ?? [] ) {

			tracks.push( ...own );
			if ( ! motion ) continue;
			this._transformTracks( tracks, object.uuid, motion, ( m, o ) => m.subarray( o, o + 16 ) );
			this._visibilityTrack( tracks, object.uuid, motion );
			if ( motion.visible ) object.visible = motion.visible[ 0 ] === 1;

		}

		const camMotion = ir.camera?.motion;
		if ( camera && camMotion ) {

			const pose = new PerspectiveCamera();
			this._transformTracks( tracks, camera.name, camMotion, ( m, o ) => {

				this._poseCamera( pose, m.subarray( o, o + 16 ) );
				pose.updateMatrix();
				return pose.matrix.elements;

			} );

			if ( camMotion.fov && camera.isPerspectiveCamera ) {

				const half = this._fovHalf( ir.camera, camera.aspect );
				const fovs = Array.from( camMotion.fov, f => verticalFov( f, half ) );
				tracks.push( new NumberKeyframeTrack( `${camera.name}.fov`, camMotion.times.slice(), fovs ) );

			}

		}

		// optimize() gives a track arrays of its own: skeletons playing one animation keep sharing its keys.
		const shared = new Map();
		for ( const track of tracks ) {

			const { values } = track, known = shared.get( values );
			if ( known ) Object.assign( track, { times: known.times, values: known.values } );
			else shared.set( values, track.optimize() );

		}

		if ( tracks.length === 0 ) return [];
		return [ new AnimationClip( ir.animation.name, ir.animation.duration, tracks ) ];

	}

	/** Nearest key wins: switching on the key itself lost to float32 rounding of the times. @private */
	_visibilityTrack( tracks, name, { times: t, visible } ) {

		if ( ! visible ) return;
		const times = t.map( ( time, k ) => k === 0 ? 0 : ( t[ k - 1 ] + time ) / 2 );
		tracks.push( new BooleanKeyframeTrack( `${name}.visible`, times, Array.from( visible, v => v === 1 ) ) );

	}

	/** Decompose each key and emit tracks for the components that vary. @private */
	_transformTracks( tracks, name, motion, matrixAt ) {

		const n = motion.times.length;
		const pos = new Float32Array( n * 3 ), rot = new Float32Array( n * 4 ), scl = new Float32Array( n * 3 );
		const m = new Matrix4(), pose = { position: new Vector3(), quaternion: new Quaternion(), scale: new Vector3() };
		const { position: p, quaternion: q, scale: sc } = pose;

		for ( let k = 0; k < n; k ++ ) {

			placeBy( pose, m.fromArray( matrixAt( motion.matrices, k * 16 ) ) );
			// Same hemisphere as the previous key, so the blend takes the short way.
			if ( k > 0 && q.x * rot[ k * 4 - 4 ] + q.y * rot[ k * 4 - 3 ] + q.z * rot[ k * 4 - 2 ] + q.w * rot[ k * 4 - 1 ] < 0 ) {

				q.set( - q.x, - q.y, - q.z, - q.w );

			}

			p.toArray( pos, k * 3 );
			q.toArray( rot, k * 4 );
			sc.toArray( scl, k * 3 );

		}

		const varies = ( values, stride ) => {

			for ( let i = stride; i < values.length; i ++ ) if ( values[ i ] !== values[ i % stride ] ) return true;
			return false;

		};

		if ( varies( pos, 3 ) ) tracks.push( new VectorKeyframeTrack( `${name}.position`, motion.times.slice(), pos ) );
		if ( varies( rot, 4 ) ) tracks.push( new QuaternionKeyframeTrack( `${name}.quaternion`, motion.times.slice(), rot ) );
		if ( varies( scl, 3 ) ) tracks.push( new VectorKeyframeTrack( `${name}.scale`, motion.times.slice(), scl ) );

	}

	/**
	 * @param {boolean} [local=false] - `ctm` is parent-relative; the parent carries the handedness mirror
	 * @returns {Mesh} in a node of its own, to be added in its place, where `ctm` is skewed
	 */
	_meshFromGeometry( shape, geometry, sharedMaterial, ctm, name, local = false ) {

		const hasUV = !! geometry.getAttribute( 'uv' );
		const material = this._materialForGeometry( shape, geometry, sharedMaterial, name );

		// A USD mesh a skeleton or blend shapes bend is made by its reader.
		const mesh = Object.assign( shape.mesh ?? new Mesh( geometry, material ), { geometry, material, name } );
		shape.dress?.( geometry );

		// Apply the world transform via TRS, NOT a direct mesh.matrix assignment:
		// GeometryExtractor calls mesh.updateMatrix(), which recomposes the matrix
		// from position/quaternion/scale. A directly-set matrix gets overwritten
		// with identity there — silently dropping every per-shape Transform.
		// decompose() round-trips the handedness mirror (det<0) via a negative scale axis.
		const world = this.convertHandedness && ! local ? M.multiply( FLIP_Z, ctm ) : ctm;
		const placed = new Matrix4().fromArray( world );
		const skewed = shape.motion ? null : splitSkew( placed );
		if ( skewed ) placeBy( new Group().add( mesh ), skewed[ 0 ] );
		placeBy( mesh, skewed ? skewed[ 1 ] : placed );
		mesh.updateMatrix();

		// World-space dimensions (object bbox transformed by the baked matrix) —
		// surfaces an oversized/under-scaled mesh at a glance.
		if ( ! geometry.boundingBox ) geometry.computeBoundingBox();
		const worldSize = geometry.boundingBox
			? geometry.boundingBox.clone().applyMatrix4( placed ).getSize( new Vector3() )
			: new Vector3();

		const tris = this._accountGeometry( geometry, !! shape.mesh );
		this.placementCount ++;
		this.reportedMeshes ++;
		if ( this.report.length < MAX_REPORT_ROWS ) this.report.push( {
			mesh: name,
			shape: shape.type,
			material: shape.material?.type || 'diffuse',
			color: '#' + material.color.getHexString(),
			map: material.map ? 'yes' : '-',
			uv: hasUV ? 'yes' : 'NO',
			normals: geometry.getAttribute( 'normal' ) ? 'yes' : 'NO',
			emissive: material.emissiveIntensity > 0 ? `#${material.emissive.getHexString()}×${material.emissiveIntensity}` : '-',
			size: `${worldSize.x.toFixed( 2 )}×${worldSize.y.toFixed( 2 )}×${worldSize.z.toFixed( 2 )}`,
			tris
		} );

		return mesh;

	}

	/**
	 * A textured material on geometry with no UVs samples a single texel — the usual cause of
	 * "black"/wrong meshes on import. Drop the map, but on a CLONE: _getMaterial shares one
	 * instance across every shape using the same NamedMaterial, so mutating it would strip
	 * the texture from siblings that DO have UVs.
	 * @private
	 */
	_materialForGeometry( shape, geometry, sharedMaterial, name ) {

		if ( ! ( sharedMaterial.map || sharedMaterial.diffuseTransmissionColorMap ) || geometry.getAttribute( 'uv' ) ) return sharedMaterial;

		// One clone per source material, not per shape — else 173,000 warnings and 173,000
		// materials, defeating every downstream cache that keys on material identity.
		let material = this._noUVMaterials.get( sharedMaterial );
		if ( ! material ) {

			this.warn( `${name} (${shape.type}, "${shape.material?.type || 'diffuse'}") has a texture map but no UVs — dropping map, using base color` );
			material = cloneMaterial( sharedMaterial );
			material.map = null;
			material.diffuseTransmissionColorMap = null;
			// Colours made for a map's brightest texel (diffusetransmission) take the value they have there.
			const flat = sharedMaterial.userData.pbrtFlat;
			if ( flat ) for ( const key in flat ) material[ key ].setRGB( ...flat[ key ] );
			this._noUVMaterials.set( sharedMaterial, material );

		}

		return material;

	}

	/**
	 * Copy one shape's triangles into a world-space batch, keyed by material and which of UVs and colours it has.
	 * Nothing references the source geometry afterwards, so it is collectable on return.
	 * @private
	 */
	_mergeShape( shape, geometry, sharedMaterial, group ) {

		this.reportedMeshes ++;
		const { node = group } = shape;
		let batches = this._batches.get( node );
		if ( ! batches ) this._batches.set( node, batches = new Map() );
		const placed = shape.node ? shape.relativeCTM : this.convertHandedness ? M.multiply( FLIP_Z, shape.ctm ) : shape.ctm;
		for ( const part of this._surfaceParts( geometry, sharedMaterial, shape.ctm ) ) {

			const full = this._appendToBatch( batches, shape, part.geometry, part.material, placed );
			if ( full ) this._flushBatch( full, node );

		}

		this._releaseMerged( shape, geometry );

	}

	/**
	 * A merged shape's arrays are in its batch now and nothing reads it again: freed at once, not at
	 * a GC the build reaches with every one still held — isIronwoodA1's leaves were 3.9 GB twice over.
	 * @private
	 */
	_releaseMerged( shape, geometry ) {

		if ( this._keepShapes?.has( shape ) ) return;
		if ( shape.type === 'plymesh' && ! this._lastPlyUse( pString( shape.params, 'filename', null ) ) ) return;
		for ( const name in geometry.attributes ) freeNow( geometry.attributes[ name ].array );
		freeNow( geometry.index?.array );
		for ( const name in shape.params ) if ( ArrayBuffer.isView( shape.params[ name ]?.value ) ) freeNow( shape.params[ name ].value );

	}

	/** Whether this merge was the last use of a .ply, which then leaves the cache. @private */
	_lastPlyUse( file ) {

		const left = ( this._plyUsers.get( file ) ?? 1 ) - 1;
		this._plyUsers.set( file, left );
		if ( left > 0 || this._plyHeld.has( file ) ) return false;
		this._plyCache.delete( file );
		return true;

	}

	/**
	 * Copy one shape's triangles, moved by `transform`, into the batch for its material.
	 * @returns {object|null} the batch, taken out of `batches`, once it is full
	 * @private
	 */
	_appendToBatch( batches, shape, geometry, sharedMaterial, transform ) {

		const material = this._materialForGeometry( shape, geometry, sharedMaterial, 'merged shape' );
		const position = geometry.getAttribute( 'position' );
		const normal = geometry.getAttribute( 'normal' );
		const uv = geometry.getAttribute( 'uv' );
		const color = material.vertexColors ? geometry.getAttribute( 'color' ) : null;
		const index = geometry.index;
		const vertices = position.count;

		// Charged directly: a merged shape stores its own copy even when two share one .ply.
		this.triangleCount += ( index ? index.count : vertices ) / 3;
		this.mergedShapes ++;

		let slot = batches.get( material );
		if ( ! slot ) batches.set( material, slot = [ null, null, null, null ] );
		const k = ( uv ? 1 : 0 ) + ( color ? 2 : 0 );
		let batch = slot[ k ];
		if ( ! batch ) slot[ k ] = batch = {
			material,
			positions: new Float32Array( 3072 ),
			normals: new Float32Array( 3072 ),
			uvs: uv ? new Float32Array( 2048 ) : null,
			colors: color ? new Float32Array( 3072 ) : null,
			indices: new Uint32Array( 3072 ),
			vertexCount: 0, indexCount: 0, triangles: 0
		};

		const world = transform;
		const inv = M.invert( world );
		const base = batch.vertexCount;

		batch.positions = grow( batch.positions, ( base + vertices ) * 3 );
		batch.normals = grow( batch.normals, ( base + vertices ) * 3 );
		if ( uv ) batch.uvs = grow( batch.uvs, ( base + vertices ) * 2 );
		if ( color ) batch.colors = grow( batch.colors, ( base + vertices ) * 3 );

		const src = position.array, dst = batch.positions;
		const nsrc = normal ? normal.array : null, ndst = batch.normals;
		for ( let i = 0; i < vertices; i ++ ) {

			const s = i * 3, d = ( base + i ) * 3;
			const x = src[ s ], y = src[ s + 1 ], z = src[ s + 2 ];
			dst[ d ] = world[ 0 ] * x + world[ 4 ] * y + world[ 8 ] * z + world[ 12 ];
			dst[ d + 1 ] = world[ 1 ] * x + world[ 5 ] * y + world[ 9 ] * z + world[ 13 ];
			dst[ d + 2 ] = world[ 2 ] * x + world[ 6 ] * y + world[ 10 ] * z + world[ 14 ];

			if ( ! nsrc ) continue;
			// Inverse transpose, which in column-major order is the inverse read by rows.
			const nx = nsrc[ s ], ny = nsrc[ s + 1 ], nz = nsrc[ s + 2 ];
			let a = inv[ 0 ] * nx + inv[ 1 ] * ny + inv[ 2 ] * nz;
			let b = inv[ 4 ] * nx + inv[ 5 ] * ny + inv[ 6 ] * nz;
			let c = inv[ 8 ] * nx + inv[ 9 ] * ny + inv[ 10 ] * nz;
			const len = Math.hypot( a, b, c );
			if ( len > 0 ) {

				a /= len; b /= len; c /= len;

			}

			ndst[ d ] = a; ndst[ d + 1 ] = b; ndst[ d + 2 ] = c;

		}

		if ( uv ) batch.uvs.set( uv.array.subarray( 0, vertices * 2 ), base * 2 );
		if ( color ) batch.colors.set( color.array.subarray( 0, vertices * 3 ), base * 3 );

		const count = index ? index.count : vertices;
		batch.indices = grow( batch.indices, batch.indexCount + count );
		const idst = batch.indices;
		const isrc = index ? index.array : null;
		for ( let i = 0; i < count; i ++ ) idst[ batch.indexCount + i ] = base + ( isrc ? isrc[ i ] : i );

		batch.vertexCount += vertices;
		batch.indexCount += count;
		batch.triangles += count / 3;

		if ( batch.triangles >= MERGE_BATCH_TRIANGLES ) {

			slot[ k ] = null;
			return batch;

		}

		return null;

	}

	/** A batch's triangles as one geometry; the batch's own arrays are released. @private */
	_batchGeometry( batch ) {

		// The batch's arrays cut to size, not copied: Float32BufferAttribute copies whatever it is given.
		const geometry = new BufferGeometry();
		geometry.setAttribute( 'position', new BufferAttribute( resized( batch.positions, batch.vertexCount * 3 ), 3 ) );
		geometry.setAttribute( 'normal', new BufferAttribute( resized( batch.normals, batch.vertexCount * 3 ), 3 ) );
		if ( batch.uvs ) geometry.setAttribute( 'uv', new BufferAttribute( resized( batch.uvs, batch.vertexCount * 2 ), 2 ) );
		if ( batch.colors ) geometry.setAttribute( 'color', new BufferAttribute( resized( batch.colors, batch.vertexCount * 3 ), 3 ) );
		geometry.setIndex( new BufferAttribute( resized( batch.indices, batch.indexCount ), 1 ) );
		batch.positions = batch.normals = batch.uvs = batch.colors = batch.indices = null;
		return geometry;

	}

	/** Turn one accumulated batch into a single Mesh at the scene origin. @private */
	_flushBatch( batch, group ) {

		if ( ! batch || batch.triangles === 0 ) return;

		const geometry = this._batchGeometry( batch );
		const mesh = new Mesh( geometry, batch.material );
		mesh.name = `merged_${this._mergedBatches ++}`;
		mesh.frustumCulled = false;
		group.add( mesh );

		this.placementCount ++;
		if ( this.report.length < MAX_REPORT_ROWS ) this.report.push( {
			mesh: mesh.name,
			shape: 'merged',
			material: '-',
			color: '#' + batch.material.color.getHexString(),
			map: batch.material.map ? 'yes' : '-',
			uv: batch.uvs ? 'yes' : 'NO',
			normals: 'yes',
			emissive: batch.material.emissiveIntensity > 0 ? `#${batch.material.emissive.getHexString()}×${batch.material.emissiveIntensity}` : '-',
			size: 'merged',
			tris: batch.triangles
		} );

	}

	_buildGeometry( shape ) {

		// An ObjectInstance template is built once per placement, and the Moana palm debris
		// alone places one 208-triangle leaf 2.25 million times. three.js is happy to share
		// one BufferGeometry across meshes; only the per-mesh matrix differs. Shapes of one
		// `geometryKey` (a USD mesh read again elsewhere) share it the same way.
		const key = shape.geometryKey ?? shape;
		let pending = this._geometryCache.get( key );
		if ( ! pending ) this._geometryCache.set( key, pending = this._createGeometry( shape ) );
		return pending;

	}

	async _createGeometry( shape ) {

		// A shape's parameters are all read before the first await; its `alpha`, by its material. A displaced mesh is
		// accounted for at the end: what it approximates is known only once its texture and file are read.
		if ( shape.type === 'plymesh' && shape.params.displacement ) this._usage?.open( shape.params, `Shape ${shape.type}`, 'alpha' );
		const read = () => this._shapeGeometry( shape );
		let geometry = await ( this._usage ? this._usage.translate( shape.params, `Shape ${shape.type}`, read, 'alpha' ) : read() );
		if ( geometry && this._shapeMedium( shape )?.flip ) geometry = turnedOver( geometry );
		return geometry && shape.areaLight && ! pBool( shape.areaLight.params, 'twosided', false ) ? this._facingEmission( shape, geometry ) : geometry;

	}

	/**
	 * A one-sided area light emits on the side pbrt's surface normal faces: towards the vertex normals where the shape
	 * has them, else its winding's side, turned over by ReverseOrientation. The engine emits from a triangle's front,
	 * so a triangle facing the other way is rewound, on an index of its own: the geometry may be shared.
	 * @private
	 */
	_facingEmission( shape, geometry ) {

		const normal = geometry.userData.pbrtNormals ? geometry.getAttribute( 'normal' ) : null;
		if ( ! normal && ! shape.reverseOrientation ) return geometry;

		const p = geometry.getAttribute( 'position' ).array, n = normal?.array;
		const src = geometry.index?.array ?? null;
		const count = src ? src.length : geometry.getAttribute( 'position' ).count;
		const index = new Uint32Array( count );
		let flipped = 0;

		for ( let t = 0; t + 2 < count; t += 3 ) {

			const a = src ? src[ t ] : t, b = src ? src[ t + 1 ] : t + 1, c = src ? src[ t + 2 ] : t + 2;
			let flip = shape.reverseOrientation;
			if ( n ) {

				const ux = p[ b * 3 ] - p[ a * 3 ], uy = p[ b * 3 + 1 ] - p[ a * 3 + 1 ], uz = p[ b * 3 + 2 ] - p[ a * 3 + 2 ];
				const vx = p[ c * 3 ] - p[ a * 3 ], vy = p[ c * 3 + 1 ] - p[ a * 3 + 1 ], vz = p[ c * 3 + 2 ] - p[ a * 3 + 2 ];
				const sx = n[ a * 3 ] + n[ b * 3 ] + n[ c * 3 ], sy = n[ a * 3 + 1 ] + n[ b * 3 + 1 ] + n[ c * 3 + 1 ], sz = n[ a * 3 + 2 ] + n[ b * 3 + 2 ] + n[ c * 3 + 2 ];
				flip = ( uy * vz - uz * vy ) * sx + ( uz * vx - ux * vz ) * sy + ( ux * vy - uy * vx ) * sz < 0;

			}

			index[ t ] = a;
			index[ t + 1 ] = flip ? c : b;
			index[ t + 2 ] = flip ? b : c;
			if ( flip ) flipped ++;

		}

		if ( flipped === 0 ) return geometry;
		const oriented = new BufferGeometry();
		for ( const name in geometry.attributes ) oriented.setAttribute( name, geometry.getAttribute( name ) );
		oriented.setIndex( new Uint32BufferAttribute( index, 1 ) );
		return oriented;

	}

	_shapeGeometry( shape ) {

		switch ( shape.type ) {

			case 'trianglemesh': return this._triangleMesh( shape.params );
			case 'bilinearmesh': return this._bilinearMesh( shape.params );
			case 'loopsubdiv': return this._loopSubdiv( shape.params );
			case 'curve': return shape.batch ? this._curveBatch( shape ) : this._curve( shape.params );
			case 'curves': return this._curves( shape.params );
			case 'plymesh': return this._plyShape( shape );
			case 'sphere': return this._sphere( shape.params );
			case 'disk': return this._disk( shape.params );
			case 'cylinder': return this._cylinder( shape.params );
			default:
				this.warn( `shape "${shape.type}" not supported — skipped` );
				return null;

		}

	}

	_triangleMesh( params ) {

		const P = param( params, 'P' )?.value;
		if ( ! P || P.length < 9 ) {

			this.warn( 'trianglemesh missing P' ); return null;

		}

		const geo = new BufferGeometry();
		geo.setAttribute( 'position', new Float32BufferAttribute( float32( P ), 3 ) );

		const N = param( params, 'N' )?.value;
		if ( N && N.length === P.length ) {

			geo.setAttribute( 'normal', new Float32BufferAttribute( float32( N ), 3 ) );
			geo.userData.pbrtNormals = true;

		}

		const uv = param( params, params.uv ? 'uv' : 'st' )?.value;
		if ( uv && uv.length === ( P.length / 3 ) * 2 ) geo.setAttribute( 'uv', new Float32BufferAttribute( float32( uv ), 2 ) );

		// USD's: a colour a vertex (USDScene materialFor).
		const color = params.vertexColor?.value;
		if ( color?.length === P.length ) geo.setAttribute( 'color', new Float32BufferAttribute( color, 3 ) );

		const indices = param( params, 'indices' )?.value;
		if ( indices && indices.length ) geo.setIndex( indexAttribute( indices ) );
		const faces = param( params, 'faceIndices' )?.value;
		if ( faces?.length ) this._faceIndices.set( geo, faces );
		// USD's Ptex meshes: which corner of its face each triangle corner is (USDScene ptexTriangulate).
		const corners = param( params, 'ptexCorners' )?.value;
		if ( corners?.length ) this._ptexCorners.set( geo, corners );

		if ( ! N ) geo.computeVertexNormals();
		return geo;

	}

	_curve( params ) {

		const P = param( params, 'P' )?.value;
		if ( ! P || P.length < 12 ) {

			this.warn( 'curve needs at least 4 control points' ); return null;

		}

		const degree = Math.round( pFloat( params, 'degree', 3 ) );
		if ( degree !== 3 ) {

			this.warn( `curve degree ${degree} not supported — only cubic` ); return null;

		}

		// pbrt refuses a Bézier curve of other than 3n + 1 points (cubic segments sharing their ends): read as one, the
		// spare points were NaN corners.
		const basis = pString( params, 'basis', 'bezier' );
		if ( basis === 'bezier' && ( P.length / 3 - 1 ) % 3 !== 0 ) {

			this.warn( `a Bézier curve of ${P.length / 3} points: pbrt needs 3n + 1 — skipped` ); return null;

		}

		const type = pString( params, 'type', 'flat' );
		const width = pFloat( params, 'width', 1 );
		const built = tessellateCurve( {
			P,
			basis,
			width0: pFloat( params, 'width0', width ),
			width1: pFloat( params, 'width1', width ),
			N: param( params, 'N' )?.value || null,
			steps: this.curveSteps,
			sides: this.curveSides ?? DEFAULT_CURVE_SIDES[ type ] ?? 1,
			tolerance: this.curveTolerance
		} );

		if ( ! built ) {

			this.warn( 'curve could not be tessellated' ); return null;

		}

		// The tessellation's own arrays, not copies; normals at 16 bits from the start, as extraction would store them.
		const geo = new BufferGeometry();
		geo.setAttribute( 'position', new BufferAttribute( built.positions, 3 ) );
		geo.setIndex( new BufferAttribute( built.indices, 1 ) );
		geo.computeVertexNormals();
		packUnitAttribute( geo, 'normal' );
		return geo;

	}

	/**
	 * A parser's `CurveBatch`: the curves of one kind a run of `curve` directives gave, each tessellated as `_curve` does
	 * one, in one geometry (their vertices unshared, so its normals are each curve's own). @private
	 */
	async _curveBatch( shape ) {

		const { batch, params } = shape;
		const degree = Math.round( pFloat( params, 'degree', 3 ) );
		const basis = pString( params, 'basis', 'bezier' );
		const type = pString( params, 'type', 'flat' );
		if ( degree !== 3 || ( basis === 'bezier' && ( batch.stride / 3 - 1 ) % 3 !== 0 ) || batch.stride < 12 ) {

			this.warn( `${batch.count} curve(s) of degree ${degree} or ${batch.stride / 3} points: pbrt needs cubic, 3n + 1 — skipped` );
			return null;

		}

		let positions = new Float32Array( 3 * 1024 ), indices = new Uint32Array( 3 * 1024 );
		let vertices = 0, corners = 0, failed = 0;
		const grow = ( a, n ) => {

			if ( n <= a.length ) return a;
			const b = new a.constructor( Math.max( n, a.length * 2 ) );
			b.set( a );
			return b;

		};

		for ( let i = 0; i < batch.count; i ++ ) {

			if ( ( i & 8191 ) === 8191 ) await this._tick();
			const built = tessellateCurve( {
				P: batch.P.subarray( i * batch.stride, ( i + 1 ) * batch.stride ), basis,
				width0: batch.width0[ i ], width1: batch.width1[ i ], N: null,
				steps: this.curveSteps, sides: this.curveSides ?? DEFAULT_CURVE_SIDES[ type ] ?? 1, tolerance: this.curveTolerance
			} );
			if ( ! built ) {

				failed ++;
				continue;

			}

			positions = grow( positions, ( vertices * 3 ) + built.positions.length );
			indices = grow( indices, corners + built.indices.length );
			positions.set( built.positions, vertices * 3 );
			for ( let k = 0; k < built.indices.length; k ++ ) indices[ corners + k ] = built.indices[ k ] + vertices;
			vertices += built.positions.length / 3;
			corners += built.indices.length;

		}

		if ( failed ) this.warn( `${failed} curve(s) could not be tessellated` );
		// Built once (a moving placement's template is built again): its arrays go now, not when the build ends.
		if ( ! this._keepShapes?.has( shape ) ) batch.release();
		if ( corners === 0 ) return null;
		const geo = new BufferGeometry();
		geo.setAttribute( 'position', new BufferAttribute( positions.slice( 0, vertices * 3 ), 3 ) );
		geo.setIndex( new BufferAttribute( indices.slice( 0, corners ), 1 ) );
		geo.computeVertexNormals();
		packUnitAttribute( geo, 'normal' );
		return geo;

	}

	/** Many curves on one point array, as USD writes them. */
	async _curves( params ) {

		const spec = {
			P: param( params, 'P' ).value,
			counts: param( params, 'counts' ).value,
			widths: param( params, 'widths' )?.value ?? null,
			widthMode: pString( params, 'widthMode', 'constant' ),
			N: param( params, 'N' )?.value ?? null,
			normalMode: pString( params, 'normalMode', 'vertex' ),
			type: pString( params, 'type', 'cubic' ),
			basis: pString( params, 'basis', 'bspline' ),
			wrap: pString( params, 'wrap', 'nonperiodic' ),
			steps: this.curveSteps,
			sides: this.curveSides ?? 1,
			tolerance: this.curveTolerance,
		};
		const built = await this._tessellateCurves( spec );

		if ( ! built ) {

			this.warn( 'curves could not be tessellated' ); return null;

		}

		if ( built.skipped > 0 ) this.warn( `${built.skipped} curve(s) of an unsupported basis or too few points skipped` );
		// The tessellation's own arrays, not copies; normals at 16 bits from the start, as extraction would store them.
		const geo = new BufferGeometry();
		geo.setAttribute( 'position', new BufferAttribute( built.positions, 3 ) );
		geo.setIndex( new BufferAttribute( built.indices, 1 ) );
		geo.computeVertexNormals();
		packUnitAttribute( geo, 'normal' );
		return geo;

	}

	/**
	 * A curve set of CURVE_SPLIT_CURVES or more split across workers (PBRTCurves tessellateCurvesAcross), the same
	 * arrays as one call; a smaller one, or one where workers fail, here. @private
	 */
	async _tessellateCurves( spec ) {

		const pool = spec.counts.length >= CURVE_SPLIT_CURVES ? this._curveWorkers() : null;
		if ( pool ) {

			try {

				return await tessellateCurvesAcross( spec, pool.run, pool.size * 3, () => this._tick() );

			} catch ( error ) {

				this.warn( `curves tessellated on one thread: ${error.message}` );
				pool.close();
				this._curvePool = null;

			}

		}

		return tessellateCurves( spec, () => this._tick() );

	}

	/** Workers for runs of a curve set (CurveWorker), started the first time one is large enough; null without. @private */
	_curveWorkers() {

		if ( this._curvePool !== undefined ) return this._curvePool;
		this._curvePool = null;
		if ( ! hasWorkers() ) return null;

		// A run's arrays are its own copies (splitCurveSpec), so they move rather than copy.
		const pool = workerPool( CurveWorker, Math.max( 1, hardwareThreads() - 1 ), ( { spec, source } ) => [ { spec },
			[ spec.P, spec.widths, spec.N ].filter( ( a ) => ArrayBuffer.isView( a ) && ! [ source.P, source.widths, source.N ].includes( a ) ).map( ( a ) => a.buffer ) ] );
		if ( pool ) this._curvePool = { size: pool.size, run: ( spec, source ) => pool.run( { spec, source } ).then( ( { built } ) => built ), close: pool.close };
		return this._curvePool;

	}

	// ── Ptex ───────────────────────────────────────────────────────

	/**
	 * Every Ptex colour map of the scene at once: each file's header read and its faces planned onto pages within
	 * `ptexMemory`; the pages are written when they are packed (PtexPages). @private
	 */
	async _preparePtex( ir ) {

		const wanted = new Map();
		for ( const def of ir.namedTextures.values() ) {

			if ( def.class !== 'ptex' || def.dataType !== 'spectrum' ) continue;
			const filename = pString( def.params, 'filename', null );
			const key = filename && this._ptexKey( def );
			if ( key && ! wanted.has( key ) ) wanted.set( key, { key, filename, power: def.power ?? ptexPower( pString( def.params, 'encoding', 'gamma 2.2' ) ) ?? [ 2.2, 2.2, 2.2 ] } );

		}

		// No memory for pages: every Ptex texture is its mean.
		if ( wanted.size === 0 || ! ( this.ptexMemory > 0 ) ) return;
		const started = performance.now();
		const files = [ ...wanted.values() ];
		await eachLimit( files, PTEX_READS, async ( file ) => {

			try {

				file.source = await this.resolvePtex( file.filename );
				file.info = file.source && await readPtexInfo( file.source.read );

			} catch ( error ) {

				this.warn( `Ptex "${file.filename}" could not be read: ${error.message}` );

			}

		} );

		const read = files.filter( ( file ) => file.info );
		if ( read.length === 0 ) return;
		const size = this.ptexPageSize;
		const plan = planPtexPages( read.map( ( file ) => file.info ), { pageSize: size, maxTexels: this.ptexMemory / 4 } );
		read.forEach( ( file, i ) => this._ptexFiles.set( file.key, { info: file.info, slots: plan.files[ i ], maps: new Map() } ) );
		this._ptexPages = new PtexPages( read.map( ( file, i ) => ( { file, slots: plan.files[ i ] } ) ), size, plan.pageCount ).textures;
		this.ptexStats = { files: read.length, pages: plan.pageCount, pageSize: size, reduction: plan.reduction, texels: plan.texels, ms: performance.now() - started };
		if ( plan.reduction > 0 ) this.warn( `Ptex: ${read.length} file(s) on ${plan.pageCount} page(s) of ${size}², each face's sides halved ${plan.reduction} time(s) to fit ${Math.round( this.ptexMemory / 2 ** 20 )} MB` );

	}

	/** A Ptex texture's file and encoding, which decide its pages. @private */
	_ptexKey( def ) {

		const power = def.power ?? ptexPower( pString( def.params, 'encoding', 'gamma 2.2' ) );
		return `${pString( def.params, 'filename', '' )}|${JSON.stringify( power )}`;

	}

	/**
	 * pbrt's `ptex` texture: a colour map of its file on the pages, which a mesh's uvs are moved onto (_ptexSplit); as a
	 * float, or unread, its mean. @private
	 */
	async _ptexTexture( name, def ) {

		const filename = pString( def.params, 'filename', null );
		const encoding = pString( def.params, 'encoding', 'gamma 2.2' );
		const power = def.power ?? ptexPower( encoding );
		const scale = pFloat( def.params, 'scale', 1 );
		if ( ! power ) this.warn( `texture "${name}": encoding "${encoding}" is not read — "gamma 2.2" used` );
		const file = filename && this._ptexFiles.get( this._ptexKey( def ) );
		if ( file && def.dataType === 'spectrum' ) return scale === 1 ? { texture: this._ptexMap( file, file.slots.pages[ 0 ] ) } : { texture: this._ptexMap( file, file.slots.pages[ 0 ] ), constant: [ scale, scale, scale ] };

		let info = file?.info ?? null;
		if ( ! info && filename ) {

			try {

				const source = await this.resolvePtex( filename );
				info = source && await readPtexInfo( source.read );

			} catch {

				info = null;

			}

		}

		if ( ! info ) {

			// A scene may name thousands that ship apart: one summary line, not a warning each.
			this._missingPtex.push( filename );
			const recovered = this._colorFromLikeNamedMaterial( name );
			if ( recovered ) this._recoveredColors ++;
			return recovered ? { constant: recovered.rgb } : null;

		}

		const nc = info.channels;
		const rgb = [ 0, 1, 2 ].map( ( c ) => ptexLinear( info.mean[ nc >= 3 ? c : 0 ], power ?? [ 2.2, 2.2, 2.2 ], c ) * scale );
		if ( def.dataType !== 'float' ) return { constant: rgb };
		const v = ( rgb[ 0 ] + rgb[ 1 ] + rgb[ 2 ] ) / 3;
		return { constant: [ v, v, v ] };

	}

	/** A USD material naming a Ptex texture (USDScene ptexMaterial): its map, or its colour where the file is unread. @private */
	async _ptexOfUSD( material ) {

		const name = material.userData.ptexTexture;
		delete material.userData.ptexTexture;
		const texture = await this._resolveNamedTexture( name );
		if ( texture?.texture ) material.map = texture.texture;
		if ( texture?.constant ) material.color.setRGB( texture.constant[ 0 ], texture.constant[ 1 ], texture.constant[ 2 ] );

	}

	/** The map of a Ptex file on one page: a texture of its own over the page's image, so pages are uploaded once. @private */
	_ptexMap( file, page ) {

		let map = file.maps.get( page );
		if ( ! map ) {

			map = this._ptexPages[ page ].clone();
			file.maps.set( page, map );
			this._ptexMaps.set( map, { file, page } );

		}

		return map;

	}

	/**
	 * A geometry on a Ptex colour map: its uvs moved onto the pages, a part a page its faces are on, each with the
	 * material reading that page; null for any other material. A triangle's face id is pbrt's `faceIndices` (or a PLY's
	 * `face_indices`), 0 without, and its uv the face's own. @private
	 */
	_ptexSplit( geometry, material ) {

		const found = material.map && this._ptexMaps.get( material.map );
		if ( ! found ) return null;
		const { file } = found;
		let byFile = this._ptexGeometries.get( geometry );
		if ( ! byFile ) this._ptexGeometries.set( geometry, byFile = new Map() );
		let parts = byFile.get( file );
		if ( ! parts ) byFile.set( file, parts = this._ptexGeometry( geometry, file ) );
		return parts.map( ( part ) => ( { geometry: part.geometry, material: this._ptexMaterial( material, file, part.page ) } ) );

	}

	/** @private */
	_ptexGeometry( geometry, file ) {

		const corners = this._ptexCorners.get( geometry ) ?? null;
		let source = geometry;
		if ( ! corners && ! source.getAttribute( 'uv' ) ) {

			// pbrt's default triangle uv: ( 0, 0 ), ( 1, 0 ), ( 1, 1 ).
			source = geometry.index ? geometry.toNonIndexed() : geometry.clone();
			const uv = new Float32Array( source.getAttribute( 'position' ).count * 2 );
			for ( let i = 0; i < uv.length; i += 6 ) uv.set( [ 0, 0, 1, 0, 1, 1 ], i );
			source.setAttribute( 'uv', new BufferAttribute( uv, 2 ) );

		}

		const position = source.getAttribute( 'position' );
		const triangles = ( source.index ? source.index.count : position.count ) / 3;
		let faces = this._faceIndices.get( geometry );
		if ( ! faces || faces.length !== triangles ) {

			if ( faces ) this.warn( `a Ptex-textured mesh has ${faces.length} face ids for ${triangles} triangles — face 0 used for all` );
			faces = new Int32Array( triangles );

		}

		const mapped = ptexUV( source.index?.array ?? null, source.getAttribute( 'uv' )?.array ?? null, faces, file.slots, this.ptexPageSize, position.count, corners );
		const attributes = {};
		for ( const name in source.attributes ) {

			if ( name === 'uv' ) continue;
			const attribute = source.getAttribute( name );
			attributes[ name ] = mapped.gather ? gathered( attribute, mapped.gather ) : mapped.copies.length ? withCopies( attribute, mapped.copies ) : attribute;

		}

		attributes.uv = new BufferAttribute( mapped.uv, 2 );
		if ( attributes.normal && attributes.normal !== source.getAttribute( 'normal' ) ) {

			// Copied for each face's own vertices: at 16 bits from the start, as extraction stores them.
			const packed = new BufferGeometry().setAttribute( 'normal', attributes.normal );
			packUnitAttribute( packed, 'normal' );
			attributes.normal = packed.getAttribute( 'normal' );

		}

		const make = ( index ) => {

			const out = new BufferGeometry();
			out.name = geometry.name;
			Object.assign( out.userData, geometry.userData );
			for ( const name in attributes ) out.setAttribute( name, attributes[ name ] );
			out.setIndex( new Uint32BufferAttribute( index, 1 ) );
			return out;

		};

		if ( file.slots.pages.length === 1 ) return [ { geometry: make( mapped.index ), page: file.slots.pages[ 0 ] } ];
		const counts = new Map();
		for ( const page of mapped.pages ) counts.set( page, ( counts.get( page ) ?? 0 ) + 1 );
		return [ ...counts ].map( ( [ page, count ] ) => {

			const index = new Uint32Array( count * 3 );
			for ( let t = 0, n = 0; t < triangles; t ++ ) if ( mapped.pages[ t ] === page ) index.set( mapped.index.subarray( t * 3, t * 3 + 3 ), 3 * n ++ );
			return { geometry: make( index ), page };

		} );

	}

	/** `material` reading `file`'s map on `page` rather than its first. @private */
	_ptexMaterial( material, file, page ) {

		if ( material.map === this._ptexMap( file, page ) ) return material;
		let byPage = this._ptexMaterials.get( material );
		if ( ! byPage ) this._ptexMaterials.set( material, byPage = new Map() );
		let out = byPage.get( page );
		if ( ! out ) {

			out = cloneMaterial( material );
			out.map = this._ptexMap( file, page );
			byPage.set( page, out );

		}

		return out;

	}

	/** A shape's geometry as it is drawn: moved onto Ptex pages (a part a page), else with its position-mapped uvs. @private */
	_surfaceParts( geometry, material, world ) {

		return this._ptexSplit( geometry, material ) ?? [ { geometry: this._mappedGeometry( geometry, material, world ), material } ];

	}

	_loopSubdiv( params ) {

		const P = param( params, 'P' )?.value;
		const indices = param( params, 'indices' )?.value;
		if ( ! P || P.length < 9 || ! indices || indices.length < 3 ) {

			this.warn( 'loopsubdiv missing P/indices' ); return null;

		}

		// pbrt's default is 3; each level quadruples the face count, so a deep level on
		// a dense cage is worth refusing rather than stalling the import.
		const requested = Math.max( 0, Math.min( 6, Math.round( pFloat( params, 'levels', 3 ) ) ) );
		const { positions, indices: faces, levels } = loopSubdivide( P, indices, requested );

		if ( levels < requested ) this.warn(
			`loopsubdiv refined ${levels}/${requested} levels — the control mesh is too dense for the triangle budget`
		);

		const geo = new BufferGeometry();
		geo.setAttribute( 'position', new Float32BufferAttribute( positions, 3 ) );
		geo.setIndex( new Uint32BufferAttribute( faces, 1 ) );
		geo.computeVertexNormals();
		return geo;

	}

	// Bilinear patch mesh → triangulate each quad (P + indices in quads of 4).
	/**
	 * pbrt's bilinear patches as two triangles each: corners p00, p10, p01, p11 (not a ring), facing ∂p/∂u × ∂p/∂v. One
	 * patch of four points needs no indices. Without uvs a patch takes its own (u, v), so its corners are not shared.
	 */
	_bilinearMesh( params ) {

		const P = param( params, 'P' )?.value;
		const quad = param( params, 'indices' )?.value ?? ( P?.length === 12 ? [ 0, 1, 2, 3 ] : null );
		if ( ! P || ! quad ) {

			this.warn( 'bilinearmesh missing P/indices' ); return null;

		}

		const count = P.length / 3;
		const uv = param( params, 'uv' )?.value?.length === count * 2 ? params.uv.value : null;
		const N = param( params, 'N' )?.value?.length === count * 3 ? params.N.value : null;
		const geo = new BufferGeometry();

		if ( uv ) {

			const index = [];
			for ( let i = 0; i + 3 < quad.length; i += 4 ) {

				const [ a, b, c, d ] = [ quad[ i ], quad[ i + 1 ], quad[ i + 2 ], quad[ i + 3 ] ];
				index.push( a, b, d, a, d, c );

			}

			geo.setAttribute( 'position', new Float32BufferAttribute( Float32Array.from( P ), 3 ) );
			geo.setAttribute( 'uv', new Float32BufferAttribute( Float32Array.from( uv ), 2 ) );
			if ( N ) geo.setAttribute( 'normal', new Float32BufferAttribute( Float32Array.from( N ), 3 ) );
			geo.setIndex( new Uint32BufferAttribute( new Uint32Array( index ), 1 ) );

		} else {

			const patches = Math.floor( quad.length / 4 );
			const position = new Float32Array( patches * 12 ), normal = N ? new Float32Array( patches * 12 ) : null;
			const corners = new Float32Array( patches * 8 ), index = new Uint32Array( patches * 6 );
			for ( let i = 0; i < patches; i ++ ) {

				for ( let k = 0; k < 4; k ++ ) {

					const v = quad[ i * 4 + k ];
					for ( let c = 0; c < 3; c ++ ) {

						position[ i * 12 + k * 3 + c ] = P[ v * 3 + c ];
						if ( normal ) normal[ i * 12 + k * 3 + c ] = N[ v * 3 + c ];

					}

					corners[ i * 8 + k * 2 ] = k & 1;
					corners[ i * 8 + k * 2 + 1 ] = k >> 1;

				}

				index.set( [ 0, 1, 3, 0, 3, 2 ].map( ( k ) => i * 4 + k ), i * 6 );

			}

			geo.setAttribute( 'position', new Float32BufferAttribute( position, 3 ) );
			geo.setAttribute( 'uv', new Float32BufferAttribute( corners, 2 ) );
			if ( normal ) geo.setAttribute( 'normal', new Float32BufferAttribute( normal, 3 ) );
			geo.setIndex( new Uint32BufferAttribute( index, 1 ) );

		}

		if ( N ) geo.userData.pbrtNormals = true;
		else geo.computeVertexNormals();
		return geo;

	}

	_plyMesh( params ) {

		const filename = pString( params, 'filename', null );
		if ( ! filename ) {

			this.warn( 'plymesh missing filename' ); return null;

		}

		// Two shapes can name the same .ply, and decoding it twice costs the full parse.
		let pending = this._plyCache.get( filename );
		if ( ! pending ) this._plyCache.set( filename, pending = this._decodePly( filename ) );
		return pending;

	}

	/** A `plymesh`, displaced where it names a `displacement` texture (pbrt reads it on this shape only). @private */
	_plyShape( shape ) {

		const geometry = this._plyMesh( shape.params );
		const edgeLength = pFloat( shape.params, 'edgelength', 1 );
		const displacement = param( shape.params, 'displacement' );
		if ( displacement?.type !== 'texture' ) return geometry;
		return this._displacedPly( shape, geometry, displacement.value[ 0 ], edgeLength );

	}

	/**
	 * pbrt's displacement at load (`displaceMesh`): the shared decoded mesh refined and moved into a geometry of the
	 * shape's own, its edge length measured in world units through the shape's transform.
	 * @private
	 */
	async _displacedPly( shape, pending, name, edgeLength ) {

		const [ geometry, height ] = await Promise.all( [ pending, this._heightAt( name, () => approximated( shape.params, 'displacement' ) ) ] );
		if ( ! geometry ) return null;
		const uv = geometry.getAttribute( 'uv' );
		if ( height === null || ! uv ) {

			// pbrt stops on a mesh without uvs; here it stays undisplaced.
			this.warn( `plymesh displacement "${name}": ${uv ? 'its texture cannot be read here' : 'the mesh has no uv'} — not displaced` );
			approximated( shape.params, 'displacement' );
			return geometry;

		}

		const normal = geometry.userData.pbrtNormals ? geometry.getAttribute( 'normal' ).array : null;
		const out = displaceRefined( await this._refine( {
			position: geometry.getAttribute( 'position' ).array, normal, uv: uv.array,
			index: geometry.index?.array ?? null, faces: this._faceIndices.get( geometry ) ?? null
		}, { edgeLength, ctm: shape.ctm, maxTriangles: this.displacementTriangles } ), typeof height === 'number' ? () => height : height );

		if ( out.edgeLength > edgeLength ) {

			const grown = Number.isFinite( out.edgeLength ) ? `edge length ${edgeLength} grown to ${out.edgeLength.toPrecision( 3 )}` : 'not diced, its own triangles past the cap';
			this.warn( `plymesh displacement "${name}": ${grown} to stay within ${this.displacementTriangles} triangles (displacementTriangles)` );
			approximated( shape.params, 'edgelength' );

		}

		const displaced = new BufferGeometry();
		displaced.setAttribute( 'position', new Float32BufferAttribute( out.position, 3 ) );
		displaced.setAttribute( 'normal', new Float32BufferAttribute( out.normal, 3 ) );
		displaced.setAttribute( 'uv', new Float32BufferAttribute( out.uv, 2 ) );
		displaced.setIndex( new Uint32BufferAttribute( out.index, 1 ) );
		displaced.userData.pbrtNormals = true;
		if ( out.faces ) this._faceIndices.set( displaced, out.faces );
		return displaced;

	}

	/** refineMesh in a worker (RefineWorker), meshes refined side by side; here where there are none or one fails. @private */
	async _refine( mesh, options ) {

		if ( this._refinePool === undefined ) {

			this._refinePool = hasWorkers() ? workerPool( RefineWorker, Math.max( 1, hardwareThreads() - 1 ), ( { mesh, options } ) => [ { mesh, options } ] ) : null;

		}

		const pool = this._refinePool;
		if ( pool ) {

			try {

				return ( await pool.run( { mesh, options } ) ).refined;

			} catch ( error ) {

				// The others' jobs fail with it and come here too: the first closes the pool, each refines here.
				if ( this._refinePool === pool ) {

					this.warn( `displaced meshes refined on one thread: ${error.message}` );
					pool.close();
					this._refinePool = null;

				}

			}

		}

		return refineMesh( mesh, options );

	}

	/**
	 * A float texture as a function of the mesh's (u, v), as pbrt's displacement evaluates it: images bilinear at
	 * their full size (pbrt's power-of-two resize, point filter and invert after the lookup left out), `scale` and `mix`
	 * of them exact; any other texture through its bake, `approximate()` called. Null when unreadable.
	 * @private
	 */
	async _heightAt( name, approximate ) {

		const def = this._textureDef( name );
		const input = async ( key, dflt ) => {

			const p = param( def.params, key );
			return p?.type === 'texture' ? this._heightAt( p.value[ 0 ], approximate ) : ( p ? pFloat( def.params, key, dflt ) : dflt );

		};

		if ( def?.class === 'imagemap' ) {

			const layer = await this._imageLayer( name, def, 1 );
			let wrap = pString( def.params, 'wrap', 'repeat' );
			if ( wrap !== 'clamp' && wrap !== 'black' ) {

				if ( wrap !== 'repeat' ) approximate();
				wrap = 'repeat';

			}

			return layer && ! layer.uv ? ( u, v ) => sampleLayer( layer, u, v, wrap ) : null;

		}

		if ( def?.class === 'scale' || def?.class === 'mix' ) {

			const mix = def.class === 'mix';
			const [ a, b, amount ] = await Promise.all( mix
				? [ input( 'tex1', 0 ), input( 'tex2', 1 ), input( 'amount', 0.5 ) ]
				: [ input( 'tex', 1 ), input( 'scale', 1 ), 0 ] );
			if ( a === null || b === null || amount === null ) return null;
			const at = ( f, u, v ) => ( typeof f === 'function' ? f( u, v ) : f );
			const blend = ( u, v, t ) => ( 1 - t ) * at( a, u, v ) + t * at( b, u, v );
			return mix ? ( u, v ) => blend( u, v, at( amount, u, v ) ) : ( u, v ) => at( a, u, v ) * at( b, u, v );

		}

		if ( def?.class === 'constant' ) return pFloat( def.params, 'value', 1 );
		// Baked to 8 bits, or for a class nothing here reads a stand-in value: not what pbrt displaces by.
		approximate();
		const term = await this._bakeTerm( name, 1 );
		if ( ! term ) return null;
		if ( ! term.layer ) return term.rgb[ 0 ];
		const tint = term.tint?.[ 0 ] ?? 1;
		return term.layer.uv ? null : ( u, v ) => tint * sampleLayer( term.layer, u, v );

	}

	async _decodePly( filename ) {

		try {

			const geo = await this.resolvePLY( filename );
			if ( ! geo ) {

				this.warn( `plymesh file not found: ${filename}` ); return null;

			}

			if ( geo.getAttribute( 'normal' ) ) geo.userData.pbrtNormals = true;
			else geo.computeVertexNormals();
			if ( geo.userData.faceIndices ) {

				this._faceIndices.set( geo, geo.userData.faceIndices );
				delete geo.userData.faceIndices;

			}

			return geo;

		} catch ( e ) {

			this.warn( `failed to load plymesh ${filename}: ${e.message}` );
			return null;

		}

	}

	_sphere( params ) {

		const { radius, zMin, zMax, phiMax } = sphereParams( params );
		const thetaMin = Math.acos( zMin / radius ), thetaMax = Math.acos( zMax / radius );
		return quadric( phiMax, Math.max( 1, Math.ceil( 32 * ( thetaMin - thetaMax ) / Math.PI ) ), ( u, v, p, n ) => {

			const phi = u * phiMax, theta = thetaMin + v * ( thetaMax - thetaMin );
			n.set( Math.sin( theta ) * Math.cos( phi ), Math.sin( theta ) * Math.sin( phi ), Math.cos( theta ) );
			p.copy( n ).multiplyScalar( radius );

		} );

	}

	_cylinder( params ) {

		const { radius, zMin, zMax, phiMax } = cylinderParams( params );
		return quadric( phiMax, 1, ( u, v, p, n ) => {

			const phi = u * phiMax;
			n.set( Math.cos( phi ), Math.sin( phi ), 0 );
			p.set( radius * n.x, radius * n.y, zMin + v * ( zMax - zMin ) );

		} );

	}

	_disk( params ) {

		const { radius, inner, height, phiMax } = diskParams( params );
		return quadric( phiMax, 1, ( u, v, p, n ) => {

			const phi = u * phiMax, r = radius - v * ( radius - inner );
			p.set( r * Math.cos( phi ), r * Math.sin( phi ), height );
			n.set( 0, 0, 1 );

		} );

	}

	// ── materials (with area-light emission) ───────────────────────

	async _getMaterial( shape ) {

		let material = await this._surfaceMaterial( shape );
		const medium = this._shapeMedium( shape );
		if ( medium ) material = await this._inMedium( material, medium.name, medium.flip );
		if ( shape.params.alpha ) material = await this._withAlpha( material, shape.params.alpha );
		return this._oneUVSet( material );

	}

	/**
	 * The material with every map in its one uv set (`uvSetOf`): the engine reads one a triangle. A map in another
	 * counts as its mean (a roughness) or is dropped, reported once.
	 * @private
	 */
	_oneUVSet( material ) {

		let out = this._oneUVSets.get( material );
		if ( out ) return out;
		const set = uvSetOf( material );
		const other = ( slot ) => material[ slot ] && uvKey( material[ slot ].userData.pbrtUV ) !== uvKey( set );
		out = UV_MAPS.some( other ) ? this._inOneUVSet( material, set ) : material;
		this._oneUVSets.set( material, out );
		return out;

	}

	/** @private */
	async _inOneUVSet( material, set ) {

		let out = material;
		const what = ( uv ) => ( uv ? `a "${uv.type}" mapping` : 'the mesh\'s uv' );

		for ( const slot of UV_MAPS ) {

			const map = material[ slot ];
			if ( ! map || uvKey( map.userData.pbrtUV ) === uvKey( set ) ) continue;
			if ( out === material ) out = cloneMaterial( material );
			out[ slot ] = null;
			const [ scalar, channel ] = MAP_SCALARS[ slot ] ?? [];
			// A mix's surface map: the means it was baked from (PBRTMaterials, `userData.pbrtSurface`).
			const mean = material.userData.pbrtSurface?.[ scalar ];
			const layer = scalar && mean === undefined && channel < 3 && await this._textureLayer( map, 3 );
			if ( mean !== undefined ) out[ scalar ] = mean;
			else if ( layer ) out[ scalar ] *= channelMean( layer, channel );
			const message = `a ${slot} in ${what( map.userData.pbrtUV )} on a surface textured in ${what( set )}: ` +
				`one uv set a surface — ${layer || mean !== undefined ? 'its mean used' : 'dropped'}`;
			if ( ! this._uvWarnings.has( message ) ) {

				this._uvWarnings.add( message );
				this.warn( message );

			}

		}

		this._oneUVSets.set( material, out );
		return out;

	}

	/**
	 * `geometry` with the uv set its material's position mapping gives it at `world` (pbrt's, column-major); as it is
	 * when the material reads the mesh's own uv. Attributes are shared unless a seam copied vertices.
	 * @private
	 */
	_mappedGeometry( geometry, material, world ) {

		const mapping = uvSetOf( material );
		if ( ! mapping ) return geometry;

		const { uv, index, extra } = generateUV(
			geometry.getAttribute( 'position' ).array, geometry.index?.array ?? null, M.multiply( mapping.textureFromWorld, world ), mapping
		);
		const out = new BufferGeometry();
		out.name = geometry.name;
		Object.assign( out.userData, geometry.userData );
		for ( const name in geometry.attributes ) {

			if ( name !== 'uv' ) out.setAttribute( name, extra.length ? withCopies( geometry.getAttribute( name ), extra ) : geometry.getAttribute( name ) );

		}

		out.setAttribute( 'uv', new BufferAttribute( uv, 2 ) );
		if ( index ) out.setIndex( new Uint32BufferAttribute( index, 1 ) );
		else if ( geometry.index ) out.setIndex( geometry.index );
		return out;

	}

	/** The material under a shape's `alpha`, one per material and alpha. @private */
	_withAlpha( material, alpha ) {

		const key = alpha.type === 'texture' ? alpha.value[ 0 ] : `#${alpha.value[ 0 ]}`;
		let byAlpha = this._alphaMaterials.get( material );
		if ( ! byAlpha ) this._alphaMaterials.set( material, byAlpha = new Map() );
		if ( ! byAlpha.has( key ) ) byAlpha.set( key, this._createAlphaMaterial( material, alpha ) );
		return byAlpha.get( key );

	}

	async _createAlphaMaterial( material, alpha ) {

		if ( alpha.type !== 'texture' ) return alpha.value[ 0 ] < 1 ? translucent( material, alpha.value[ 0 ] ) : material;

		const name = alpha.value[ 0 ];
		const map = await this._alphaMap( material.map, name );
		if ( ! map ) {

			this.warn( `shape alpha "${name}" could not be read here — drawn opaque` );
			return material;

		}

		if ( map.constant !== undefined ) return map.constant < 1 ? translucent( material, map.constant ) : material;
		const out = cloneMaterial( material );
		// A transmittance read from the colour map's image (leaves) takes the copy carrying the alpha: one image, not two.
		if ( material.diffuseTransmissionColorMap && material.diffuseTransmissionColorMap === material.map ) out.diffuseTransmissionColorMap = map;
		out.map = map;
		out.transparent = true;
		return out;

	}

	/**
	 * The colour map with the float texture `name` in its alpha channel, `{ constant }` when that texture is one value,
	 * or null when it cannot be read here.
	 * @private
	 */
	async _alphaMap( colorMap, name ) {

		const def = this._textureDef( name );
		const filename = def?.class === 'imagemap' ? pString( def.params, 'filename', null ) : null;
		const mapping = filename && this._textureMapping( name, def );
		// Most often the alpha is the colour map's own image: its colour stays as it is.
		if ( filename && colorMap?.userData.pbrtImage === filename
			&& pFloat( def.params, 'scale', 1 ) === 1 && ! pBool( def.params, 'invert', false ) && sameMapping( colorMap, mapping ) ) {

			const pixels = await this._readPixels( colorMap );
			const own = pixels && withDecodedAlpha( pixels, decoderFor( def.params ) );
			if ( own ) {

				setMapping( own, mapping );
				return own;

			}

		}

		const alpha = await this._bakeTerm( name, 1 );
		if ( ! alpha ) return null;
		if ( ! alpha.layer ) return { constant: alpha.rgb[ 0 ] };
		const color = colorMap ? await this._textureLayer( colorMap, 3 ) : null;
		if ( colorMap && ! color ) return null;
		const baked = await this._bake( `alpha "${name}"`, [ color ? { layer: color } : { rgb: [ 1, 1, 1 ] }, alpha ], { op: 'first' }, { alphaOf: { op: 'channel', term: 1 } } );
		return baked && bakedTexture( baked );

	}

	/**
	 * pbrt's `directionmix` is tex1 where the surface's own (geometric) normal runs along `dir`, tex2 across it, blended
	 * by |n · dir|. A triangle mesh whose material names one is split into its triangles mostly along (tex1) and the rest
	 * (tex2), each under a copy of the material naming that texture: exact on a box, a hard edge where faces turn
	 * (approximated). An object's shapes split as each placement turns them: one split for all, approximated where the
	 * placements disagree. Other shapes keep the old path (not supported). @private
	 */
	_splitDirectionMix( ir ) {

		const mixes = new Map();
		for ( const [ name, def ] of ir.namedTextures ) if ( def.class === 'directionmix' ) mixes.set( name, def );
		if ( mixes.size === 0 ) return;

		const variants = new Map();
		const variantsOf = ( material ) => {

			if ( ! material?.params ) return null;
			if ( variants.has( material ) ) return variants.get( material );
			let found = null;
			for ( const [ key, p ] of Object.entries( material.params ) ) {

				const def = p?.type === 'texture' ? mixes.get( p.value[ 0 ] ) : null;
				if ( ! def ) continue;
				this._usage?.open( def.params, 'Texture directionmix' );
				// pbrt's tex1 defaults to 0, tex2 to 1; dir to (0, 1, 0), in the texture's space.
				const tex = ( k ) => param( def.params, k ) ?? ( def.dataType === 'float' ? { type: 'float', value: [ k === 'tex1' ? 0 : 1 ] } : { type: 'rgb', value: k === 'tex1' ? [ 0, 0, 0 ] : [ 1, 1, 1 ] } );
				const d = param( def.params, 'dir' )?.value ?? [ 0, 1, 0 ], m = def.ctm ?? M.identity();
				const raw = [ 0, 1, 2 ].map( ( r ) => m[ r ] * d[ 0 ] + m[ 4 + r ] * d[ 1 ] + m[ 8 + r ] * d[ 2 ] );
				const length = Math.hypot( ...raw ) || 1;
				const dir = raw.map( ( v ) => v / length );
				// One direction a material: a second mix on another slot follows the first's split, reported where it differs.
				if ( found && dir.some( ( v, i ) => Math.abs( v - found.dir[ i ] ) > 1e-6 ) ) approximated( def.params, 'dir' );
				found ??= { dir, def, along: { ...material.params }, across: { ...material.params } };
				found.along[ key ] = tex( 'tex1' );
				found.across[ key ] = tex( 'tex2' );

			}

			const result = found && {
				dir: found.dir, def: found.def,
				along: { type: material.type, params: found.along },
				across: { type: material.type, params: found.across }
			};
			variants.set( material, result );
			return result;

		};

		// Each placement's matrix of an object, one a distinct turn and stretch (its linear part).
		const placementsOf = ( name ) => {

			const turns = new Map();
			const add = ( m, at = 0 ) => {

				const key = [ 0, 1, 2, 4, 5, 6, 8, 9, 10 ].map( ( k ) => Math.round( m[ at + k ] * 1e6 ) ).join( ',' );
				if ( ! turns.has( key ) ) turns.set( key, Array.from( m.subarray ? m.subarray( at, at + 16 ) : m.slice( at, at + 16 ) ) );

			};

			const list = ir.instances?.get( name );
			for ( let i = 0; i < ( list?.count ?? 0 ); i ++ ) add( list.matrices, i * 16 );
			for ( const placed of ir.animatedInstances ?? [] ) if ( placed.name === name ) add( placed.motion.matrices );
			return turns.size ? [ ...turns.values() ] : [ M.identity() ];

		};

		const split = ( shapes, placements = null ) => {

			let out = null;
			shapes.forEach( ( shape, i ) => {

				const v = shape && variantsOf( shape.material );
				if ( ! v || shape.type !== 'trianglemesh' ) {

					out?.push( shape );
					return;

				}

				const own = placements ? shape.relativeCTM || shape.ctm : shape.ctm;
				const transforms = ( placements ?? [ M.identity() ] ).map( ( m ) => M.multiply( m, own ?? M.identity() ) );
				const parts = this._directionParts( shape, v, transforms );
				out ??= shapes.slice( 0, i );
				out.push( ...parts );

			} );

			return out ?? shapes;

		};

		ir.shapes = split( ir.shapes );
		for ( const [ name, template ] of ir.objects ) ir.objects.set( name, split( template, placementsOf( name ) ) );

	}

	/**
	 * A triangle mesh's faces by |n · dir| ≥ ½, n each face's own normal under each of `transforms` (its placements), each
	 * set a shape of its own under its material copy; split as the first transform has it. @private
	 */
	_directionParts( shape, { dir, def, along, across }, transforms ) {

		const { params } = shape, P = params.P?.value;
		const indices = params.indices?.value ?? ( P?.length === 9 ? [ 0, 1, 2 ] : null );
		if ( ! P || ! indices ) return [ shape ];
		const faces = indices.length / 3;
		let side = null, blended = 0, disagree = false, alongCount = 0;
		for ( const c of transforms ) {

			const world = ( i ) => [ 0, 1, 2 ].map( ( r ) => c[ r ] * P[ i * 3 ] + c[ 4 + r ] * P[ i * 3 + 1 ] + c[ 8 + r ] * P[ i * 3 + 2 ] );
			const sides = new Uint8Array( faces );
			for ( let f = 0; f < faces; f ++ ) {

				const pa = world( indices[ f * 3 ] ), pb = world( indices[ f * 3 + 1 ] ), pd = world( indices[ f * 3 + 2 ] );
				const e1 = [ pb[ 0 ] - pa[ 0 ], pb[ 1 ] - pa[ 1 ], pb[ 2 ] - pa[ 2 ] ], e2 = [ pd[ 0 ] - pa[ 0 ], pd[ 1 ] - pa[ 1 ], pd[ 2 ] - pa[ 2 ] ];
				const n = [ e1[ 1 ] * e2[ 2 ] - e1[ 2 ] * e2[ 1 ], e1[ 2 ] * e2[ 0 ] - e1[ 0 ] * e2[ 2 ], e1[ 0 ] * e2[ 1 ] - e1[ 1 ] * e2[ 0 ] ];
				const amount = Math.abs( n[ 0 ] * dir[ 0 ] + n[ 1 ] * dir[ 1 ] + n[ 2 ] * dir[ 2 ] ) / ( Math.hypot( ...n ) || 1 );
				if ( ! side && amount > 0.01 && amount < 0.99 ) blended ++;
				sides[ f ] = amount >= 0.5 ? 1 : 0;

			}

			if ( ! side ) side = sides;
			else if ( sides.some( ( v, f ) => v !== side[ f ] ) ) disagree = true;

		}

		for ( let f = 0; f < faces; f ++ ) alongCount += side[ f ];
		if ( blended > 0 || disagree ) approximated( def.params, 'dir' );
		if ( alongCount === faces ) return [ { ...shape, material: along } ];
		if ( alongCount === 0 ) return [ { ...shape, material: across } ];
		return [[ 1, along ], [ 0, across ]].map( ( [ want, material ] ) => ( { ...shape, material, params: this._faceSubset( params, side, want ) } ) );

	}

	/** A triangle mesh's parameters for the faces whose `side` is `want`, its vertices renumbered. @private */
	_faceSubset( params, side, want ) {

		const indices = params.indices?.value ?? [ 0, 1, 2 ];
		const remap = new Int32Array( params.P.value.length / 3 ).fill( - 1 );
		const kept = [], order = [];
		for ( let f = 0; f < side.length; f ++ ) if ( side[ f ] === want ) for ( let k = 0; k < 3; k ++ ) {

			const i = indices[ f * 3 + k ];
			if ( remap[ i ] < 0 ) {

				remap[ i ] = order.length;
				order.push( i );

			}

			kept.push( remap[ i ] );

		}

		const out = { ...params, indices: { type: 'integer', ...params.indices, value: Int32Array.from( kept ) } };
		const vertices = params.P.value.length / 3;
		for ( const [ key, stride ] of Object.entries( MESH_VERTEX_PARAMS ) ) {

			const value = params[ key ]?.value;
			if ( ! value ) continue;
			// One not a value a vertex is left out, as the whole mesh would have it.
			if ( key !== 'P' && value.length !== vertices * stride ) {

				delete out[ key ];
				continue;

			}

			const copy = new value.constructor( order.length * stride );
			order.forEach( ( i, j ) => {

				for ( let k = 0; k < stride; k ++ ) copy[ j * stride + k ] = value[ i * stride + k ];

			} );
			out[ key ] = { ...params[ key ], value: copy };

		}

		const faces = params.faceIndices?.value;
		if ( faces?.length === side.length ) out.faceIndices = { ...params.faceIndices, value: faces.filter( ( _, f ) => side[ f ] === want ) };
		else delete out.faceIndices;
		return out;

	}

	/**
	 * pbrt's solid textures (fbm, wrinkled, windy, marble) are functions of the surface's point in space. A shape whose
	 * material reads one, directly or through the textures it names, gets a copy of that material reading copies of
	 * those textures made for it (`solidOf`), each baked into the shape's uvs when it is built (_solidTexture); an
	 * object's shape as its first placement has it. Past SOLID_SHAPES shapes a texture, under a mix material's two, and
	 * on a shape it cannot be baked onto, the texture is its mean. @private
	 */
	_bakeSolidShapes( ir ) {

		const textures = ir.namedTextures;
		if ( ! [ ...textures.values() ].some( ( def ) => SOLID_TEXTURES.has( def.class ) ) ) return;

		// Whether a texture reads a solid one, itself or through the textures it names.
		const solid = new Map();
		const readsSolid = ( name, seen = new Set() ) => {

			if ( solid.has( name ) ) return solid.get( name );
			const def = textures.get( name );
			if ( ! def || seen.has( name ) ) return false;
			seen.add( name );
			// The 2D procedurals read a texture input as its mean: a copy per shape would bake for nothing.
			const result = SOLID_TEXTURES.has( def.class ) || ( ! MEAN_INPUTS.has( def.class ) && Object.values( def.params ).some( ( p ) => p?.type === 'texture' && readsSolid( p.value[ 0 ], seen ) ) );
			solid.set( name, result );
			return result;

		};

		const bakes = new Map();
		let copies = 0;
		const forShape = ( shape, transform ) => {

			const made = new Map();
			const rename = ( name ) => {

				if ( made.has( name ) ) return made.get( name );
				const def = textures.get( name );
				let out = name;
				if ( SOLID_TEXTURES.has( def.class ) ) {

					const count = bakes.get( name ) ?? 0;
					if ( count < SOLID_SHAPES ) {

						bakes.set( name, count + 1 );
						out = `${name}\0solid${copies ++}`;
						textures.set( out, { ...def, solidOf: { shape, transform } } );

					}

				} else {

					const params = renamed( def.params );
					if ( params !== def.params ) {

						out = `${name}\0solid${copies ++}`;
						textures.set( out, { ...def, params } );

					}

				}

				made.set( name, out );
				return out;

			};

			const renamed = ( params ) => {

				let out = params;
				for ( const [ key, p ] of Object.entries( params ) ) {

					if ( p?.type !== 'texture' || ! readsSolid( p.value[ 0 ] ) ) continue;
					const name = rename( p.value[ 0 ] );
					if ( name === p.value[ 0 ] ) continue;
					if ( out === params ) out = { ...params };
					out[ key ] = { ...p, value: [ name ] };

				}

				return out;

			};

			const params = shape.material?.params && renamed( shape.material.params );
			if ( params && params !== shape.material.params ) {

				shape.material = { ...shape.material, params };
				shape.solidBake = true;

			}

			// A shape's own cut-out too; its displacement, read while its geometry is built, keeps the mean.
			const alpha = shape.params?.alpha;
			if ( alpha?.type === 'texture' && readsSolid( alpha.value[ 0 ] ) ) {

				const name = rename( alpha.value[ 0 ] );
				if ( name !== alpha.value[ 0 ] ) {

					shape.params = { ...shape.params, alpha: { ...alpha, value: [ name ] } };
					shape.solidBake = true;

				}

			}

		};

		for ( const shape of ir.shapes ) if ( shape ) forShape( shape, shape.ctm ?? M.identity() );
		for ( const [ name, template ] of ir.objects ) {

			const list = ir.instances?.get( name );
			const moving = ( ir.animatedInstances ?? [] ).find( ( placed ) => placed.name === name );
			const first = list?.count ? Array.from( list.matrices.subarray( 0, 16 ) ) : moving ? Array.from( moving.motion.matrices.subarray( 0, 16 ) ) : null;
			const placements = ( list?.count ?? 0 ) + ( ir.animatedInstances ?? [] ).filter( ( placed ) => placed.name === name ).length;
			if ( placements === 0 ) continue;
			for ( const shape of template ) {

				forShape( shape, M.multiply( first, shape.relativeCTM || shape.ctm || M.identity() ) );
				if ( shape.solidBake && placements > 1 ) this._solidWarn( `object "${name}": its solid textures are baked as its first of ${placements} placements has them` );

			}

		}

	}

	/** A warning once. @private */
	_solidWarn( message ) {

		if ( this._solidWarnings.has( message ) ) return;
		this._solidWarnings.add( message );
		this.warn( message );

	}

	/** A solid texture as a function of a point in its space and the footprint there (FBm's `len2`), into `out`. @private */
	_solidFunction( def ) {

		const p = def.params;
		if ( def.class === 'windy' ) return ( x, y, z, len2, out ) => {

			out[ 0 ] = out[ 1 ] = out[ 2 ] = M.windy( x, y, z, len2 );

		};

		const octaves = Math.max( 0, Math.round( pFloat( p, 'octaves', 8 ) ) ), omega = pFloat( p, 'roughness', 0.5 );
		switch ( def.class ) {

			case 'fbm': return ( x, y, z, len2, out ) => {

				out[ 0 ] = out[ 1 ] = out[ 2 ] = M.fbm( x, y, z, len2, omega, octaves );

			};

			case 'wrinkled': return ( x, y, z, len2, out ) => {

				out[ 0 ] = out[ 1 ] = out[ 2 ] = M.turbulence( x, y, z, len2, omega, octaves );

			};

			default: {

				const options = { octaves, omega, scale: pFloat( p, 'scale', 1 ), variation: pFloat( p, 'variation', 0.2 ) };
				return ( x, y, z, len2, out ) => M.marble( x, y, z, len2, options, out );

			}

		}

	}

	/** A solid texture's mean, over 4,096 points of a 16-unit cube of its space at full detail. @private */
	_solidMean( def ) {

		let mean = this._solidMeans.get( def );
		if ( mean ) return mean;
		const f = this._solidFunction( def ), out = [ 0, 0, 0 ], sum = [ 0, 0, 0 ];
		const n = 4096;
		for ( let i = 0; i < n; i ++ ) {

			// Points of the R3 sequence (Roberts): even over the cube, the same every build.
			f( 16 * ( ( 0.5 + 0.8191725134 * i ) % 1 ), 16 * ( ( 0.5 + 0.6710436067 * i ) % 1 ), 16 * ( ( 0.5 + 0.5497004779 * i ) % 1 ), 0, out );
			for ( let c = 0; c < 3; c ++ ) sum[ c ] += out[ c ];

		}

		mean = sum.map( ( v ) => v / n );
		this._solidMeans.set( def, mean );
		return mean;

	}

	/**
	 * A solid texture made for one shape (`solidOf`) baked into the shape's uvs: each texel its point's value, the octaves
	 * those texels resolve, texels no triangle covers its mean. Null, reported, for a shape without uvs or whose uvs leave
	 * the unit square or lie over each other (_solidMean then). @private
	 */
	async _solidTexture( name, def ) {

		const { shape, transform } = def.solidOf;
		const label = `texture "${name.slice( 0, name.indexOf( '\0' ) )}": ${def.class}`;
		const geometry = await this._buildGeometry( shape );
		const P = geometry?.getAttribute( 'position' )?.array, UV = geometry?.getAttribute( 'uv' )?.array;
		if ( ! P || ! UV ) {

			this._solidWarn( `${label} on a shape without uvs is its mean` );
			return null;

		}

		const I = geometry.index?.array ?? Uint32Array.from( { length: P.length / 3 }, ( _, i ) => i );
		const toTexture = M.multiply( M.invert( def.ctm ?? M.identity() ), transform );
		// A uv takes one point of the surface only inside the unit square, and only where no other triangle has it.
		for ( let i = 0; i < UV.length; i ++ ) if ( ! ( UV[ i ] >= - 1e-4 && UV[ i ] <= 1 + 1e-4 ) ) {

			this._solidWarn( `${label} on a shape whose uvs leave the unit square is its mean` );
			return null;

		}

		// The uv area, and the area in the texture's space.
		let layers = 0, area = 0;
		const e1 = [ 0, 0, 0 ], e2 = [ 0, 0, 0 ];
		for ( let t = 0; t < I.length; t += 3 ) {

			const a = I[ t ], b = I[ t + 1 ], c = I[ t + 2 ];
			layers += Math.abs( ( UV[ 2 * b ] - UV[ 2 * a ] ) * ( UV[ 2 * c + 1 ] - UV[ 2 * a + 1 ] ) - ( UV[ 2 * c ] - UV[ 2 * a ] ) * ( UV[ 2 * b + 1 ] - UV[ 2 * a + 1 ] ) ) / 2;
			for ( let k = 0; k < 3; k ++ ) {

				const along = ( i, j ) => toTexture[ k ] * ( P[ 3 * j ] - P[ 3 * i ] ) + toTexture[ 4 + k ] * ( P[ 3 * j + 1 ] - P[ 3 * i + 1 ] ) + toTexture[ 8 + k ] * ( P[ 3 * j + 2 ] - P[ 3 * i + 2 ] );
				e1[ k ] = along( a, b );
				e2[ k ] = along( a, c );

			}

			area += Math.hypot( e1[ 1 ] * e2[ 2 ] - e1[ 2 ] * e2[ 1 ], e1[ 2 ] * e2[ 0 ] - e1[ 0 ] * e2[ 2 ], e1[ 0 ] * e2[ 1 ] - e1[ 1 ] * e2[ 0 ] ) / 2;

		}

		const overlapped = () => {

			this._solidWarn( `${label} on a shape whose uvs lie over each other is its mean` );
			return null;

		};

		if ( ! ( layers > 0 ) ) return overlapped();
		if ( layers > 1.001 ) return overlapped();

		// Two texels a cycle of the finest octave, its frequency 1.99 ^ ( octaves − 1 ) (marble's × its scale), across the
		// texture's length a uv unit spans.
		const p = def.params;
		const octaves = def.class === 'windy' ? 6 : Math.max( 1, Math.round( pFloat( p, 'octaves', 8 ) ) );
		const finest = 1.99 ** ( octaves - 1 ) * ( def.class === 'marble' ? Math.abs( pFloat( p, 'scale', 1 ) ) : 1 );
		const want = 2 * finest * Math.sqrt( area / layers );
		const size = Math.min( SOLID_TEXELS, Math.max( SOLID_MIN_TEXELS, 2 ** Math.ceil( Math.log2( want || 1 ) ) ) );
		const f = this._solidFunction( def ), channels = def.class === 'marble' ? 3 : 1;
		const values = new Float32Array( size * size * channels ), covered = new Uint8Array( size * size );

		// Each triangle in the bands of rows it reaches, so a band looks at its own.
		const bands = Array.from( { length: Math.ceil( size / SOLID_ROWS ) }, () => [] );
		for ( let t = 0; t < I.length; t += 3 ) {

			const v0 = Math.min( UV[ 2 * I[ t ] + 1 ], UV[ 2 * I[ t + 1 ] + 1 ], UV[ 2 * I[ t + 2 ] + 1 ] );
			const v1 = Math.max( UV[ 2 * I[ t ] + 1 ], UV[ 2 * I[ t + 1 ] + 1 ], UV[ 2 * I[ t + 2 ] + 1 ] );
			const b0 = Math.max( 0, Math.floor( ( v0 * size - 0.5 ) / SOLID_ROWS ) ), b1 = Math.min( bands.length - 1, Math.floor( ( v1 * size - 0.5 ) / SOLID_ROWS ) );
			for ( let b = b0; b <= b1; b ++ ) bands[ b ].push( t );

		}

		const slice = timeSlicer();
		let overlaps = 0;
		for ( let b = 0; b < bands.length; b ++ ) {

			const wait = slice();
			if ( wait ) await wait;
			overlaps += bakeSolidRows( f, { P, I, UV }, bands[ b ], toTexture, size, channels, b * SOLID_ROWS, Math.min( size, ( b + 1 ) * SOLID_ROWS ), values, covered );

		}

		let count = 0;
		for ( let t = 0; t < covered.length; t ++ ) if ( covered[ t ] ) count ++;
		// A few at corners where rounding puts a texel inside two triangles; more, and uvs lie over each other (mirrored).
		if ( count === 0 || overlaps > 0.01 * count ) return overlapped();
		dilate( values, covered, size, channels, SOLID_PAD );
		// The rest its mean, so a mean or range read from the map is the surface's.
		const mean = [ 0, 0, 0 ];
		count = 0;
		for ( let t = 0; t < covered.length; t ++ ) if ( covered[ t ] ) {

			for ( let c = 0; c < channels; c ++ ) mean[ c ] += values[ channels * t + c ];
			count ++;

		}

		for ( let t = 0; t < covered.length; t ++ ) if ( ! covered[ t ] ) for ( let c = 0; c < channels; c ++ ) values[ channels * t + c ] = mean[ c ] / count;
		const data = new Uint8Array( size * size * 4 );
		for ( let t = 0; t < size * size; t ++ ) {

			for ( let c = 0; c < 3; c ++ ) data[ 4 * t + c ] = srgbByte( values[ channels * t + ( channels === 3 ? c : 0 ) ] );
			data[ 4 * t + 3 ] = 255;

		}

		const texture = bakedTexture( { data, width: size, height: size, mapping: SOLID_MAPPING } );
		this._solidValues.set( texture, { values, size, channels } );
		return { texture };

	}

	/**
	 * A solid texture baked for a shape read as a bump's height, unclamped: `{ map, distance }`, the map stretched over its
	 * values' range, which `distance` (scene units, `scale` folded in) spans. Null when it was not baked. @private
	 */
	async _solidHeight( name, distance ) {

		const texture = ( await this._resolveNamedTexture( name ) )?.texture;
		const baked = texture && this._solidValues.get( texture );
		if ( ! baked ) return null;
		const { values, size, channels } = baked;
		let low = Infinity, high = - Infinity;
		for ( let t = 0; t < values.length; t += channels ) {

			low = Math.min( low, values[ t ] );
			high = Math.max( high, values[ t ] );

		}

		if ( ! ( high > low ) ) return null;
		const data = new Uint8Array( size * size * 4 );
		for ( let t = 0; t < size * size; t ++ ) {

			data[ 4 * t ] = data[ 4 * t + 1 ] = data[ 4 * t + 2 ] = Math.round( 255 * ( values[ channels * t ] - low ) / ( high - low ) );
			data[ 4 * t + 3 ] = 255;

		}

		const map = bakedTexture( { data, width: size, height: size, mapping: SOLID_MAPPING }, { srgb: false } );
		return { map, distance: distance * ( high - low ) };

	}

	async _surfaceMaterial( shape ) {

		// Cache by (material, areaLight) object identity — many shapes share a
		// NamedMaterial, so this dedupes the build + texture-decode work. Nested
		// Map keys on the object refs directly (null is a valid key).
		let byLight = this._materialCache.get( shape.material );
		if ( ! byLight ) {

			byLight = new Map();
			this._materialCache.set( shape.material, byLight );

		}

		if ( byLight.has( shape.areaLight ) ) return byLight.get( shape.areaLight );

		const ctx = this._materialContext();
		const material = await buildMaterial( shape.material, ctx );
		if ( material.userData.ptexTexture ) await this._ptexOfUSD( material );

		if ( shape.areaLight ) await this._applyAreaLight( material, shape.areaLight, ctx );

		const shared = this._dedupeMaterial( material );
		byLight.set( shape.areaLight, shared );
		return shared;

	}

	_materialContext() {

		return this._ctx ??= {
			resolveNamedTexture: ( n ) => this._resolveNamedTexture( n ),
			readFile: ( n ) => this.resolveFile( n ),
			namedMaterials: this.ir.namedMaterials,
			trackParams: ( params, label, consumed ) => this._usage?.open( params, label, consumed ),
			warn: ( m ) => this.warn( m ),
			floatTextureMean: async ( n ) => {

				const term = await this._bakeTerm( n, 1 );
				return term ? ( term.layer ? layerMean( term.layer ) : term.rgb[ 0 ] ) : null;

			},
			bakeMaterialMix: ( a, b, amountName ) => this._bakeMaterialMix( a, b, amountName ),
			bakeFloatMap: ( params, keys, combine, id ) => this._floatMap( params, keys, combine, id ),
			heightMap: ( params, key ) => this._heightMap( params, key ),
			textureMeanRGB: async ( n ) => {

				const term = await this._bakeTerm( n, 3 );
				if ( ! term?.layer ) return term?.rgb ?? null;
				const { data } = term.layer;
				const sum = [ 0, 0, 0 ];
				for ( let i = 0; i < data.length; i ++ ) sum[ i % 3 ] += data[ i ];
				return sum.map( ( v, c ) => v / ( data.length / 3 ) * ( term.tint?.[ c ] ?? 1 ) );

			},
			// The brightest texel of the map a named texture binds, per channel, linear and at most 1 as the engine
			// reads it (a bake is stored clamped); null when it cannot be read here. Scans the bytes: no bake layer.
			textureMaxRGB: async ( n ) => {

				const texture = ( await this._resolveNamedTexture( n ) )?.texture;
				const pixels = texture && await this._readPixels( texture );
				if ( ! pixels ) return null;
				const { data } = pixels;
				const most = [ 0, 0, 0 ];
				for ( let i = 0; i < data.length; i += 4 ) for ( let c = 0; c < 3; c ++ ) if ( data[ i + c ] > most[ c ] ) most[ c ] = data[ i + c ];
				const srgb = ! pixels.float && texture.colorSpace === SRGBColorSpace;
				return most.map( ( v ) => Math.min( 1, pixels.float ? v : srgb ? srgbToLinear( v / 255 ) : v / 255 ) );

			},
			resolveNormalMap: async ( filename ) => {

				const image = await this._image( filename );
				if ( ! image ) return null;
				const texture = eightBit( image, { srgb: false } );
				const normalMap = texture === image ? image.clone() : texture;
				normalMap.colorSpace = NoColorSpace;
				return normalMap;

			}
		};

	}

	/**
	 * The medium a shape's surface puts on its inside, where the engine keeps a volume. pbrt names one for each side and
	 * the ray takes the medium of the side it goes into. A surface with its medium outside only (glass round a liquid:
	 * "" "Tea") turns over — normals and winding (`turnedOver`), and eta inverted — so the medium is inside and every
	 * crossing bends as before. Null where the surface changes no medium.
	 * @returns {{ name: string, flip: boolean }|null}
	 * @private
	 */
	_shapeMedium( shape ) {

		const { interior, exterior } = shape;
		if ( ! interior && ! exterior ) return null;
		const once = ( msg ) => {

			if ( this._mediumWarnings.has( msg ) ) return;
			this._mediumWarnings.add( msg );
			this.warn( msg );

		};

		if ( interior === exterior ) {

			once( `medium "${interior}" on both sides of a surface: a medium filling space is not supported` );
			return null;

		}

		if ( interior ) {

			if ( exterior ) once( `medium "${exterior}" outside a surface with "${interior}" inside: only the inside is kept` );
			return { name: interior, flip: false };

		}

		if ( ! TURNABLE_MATERIALS.has( shape.material?.type ?? 'diffuse' ) ) {

			once( `medium "${exterior}" outside a ${shape.material?.type ?? 'diffuse'} surface is not supported` );
			return null;

		}

		return { name: exterior, flip: true };

	}

	/**
	 * pbrt's grid media (`nanovdb`, `uniformgrid`, and `cloud`, its noise baked to a grid) inside a shape, as volumes in its group: extinction σa + σs, the
	 * albedo σs over it, Henyey–Greenstein `g`, and emission σa × Le as pbrt's media emit. A shape that only bounds one
	 * (an `interface`) is then not built.
	 * @private
	 */
	async _gridMediumVolumes( ir, group ) {

		this._volumeMedia = new Set();
		const bounds = new Map(); // medium -> the shapes it is inside or outside of
		for ( const shape of ir.shapes ) {

			if ( ! shape || shape.interior === shape.exterior ) continue;
			for ( const name of [ shape.interior, shape.exterior ] ) {

				if ( ! name ) continue;
				if ( ! bounds.has( name ) ) bounds.set( name, [] );
				bounds.get( name ).push( shape );

			}

		}

		for ( const [ name, shapes ] of bounds ) {

			const params = ir.media?.get( name );
			if ( ! params || ! GRID_MEDIA.has( params.type?.value?.[ 0 ] ) ) continue;
			// Volumes are traced outside glass and solids only: a medium a surface holds stays that surface's (left clear).
			if ( ! shapes.every( ( shape ) => BOUNDARY_MATERIALS.has( shape.material?.type ?? 'diffuse' ) ) ) continue;
			const type = pString( params, 'type', '' );
			this._usage?.open( params, `MakeNamedMedium ${type}`, 'type' );
			let volume = null;
			try {

				volume = await this._gridVolume( name, type, params, ir.mediumTransforms?.get( name ) ?? M.identity() );

			} catch ( e ) {

				this.warn( `medium "${name}" (${type}): ${e.message}` );

			}

			if ( ! volume ) continue;
			await this._clipToShapes( volume, shapes, name );
			group.add( volume );
			this._volumeMedia.add( name );

		}

	}

	/**
	 * Clears a grid medium's voxels outside the shapes it is inside of (pbrt's medium is there only), or inside them
	 * where it is only ever outside. Each column of voxels is inside between alternate crossings of the shapes'
	 * triangles; a shape that leaves columns an odd count (not closed) clips nothing.
	 * @private
	 */
	async _clipToShapes( volume, shapes, name ) {

		const grid = volume.grid;
		const { width, height, depth, data } = grid;
		const toIndex = grid.transform.clone().invert();
		const columns = new Map(); // column -> z of each crossing, in index space
		const a = new Vector3(), b = new Vector3(), c = new Vector3();
		let whole = true;
		for ( const shape of shapes ) {

			await this._tick();
			const geometry = await this._createGeometry( shape );
			const position = geometry?.getAttribute( 'position' );
			if ( ! position ) {

				whole = false;
				continue;

			}

			const m = new Matrix4().fromArray( this.convertHandedness ? M.multiply( FLIP_Z, shape.ctm ) : shape.ctm ).premultiply( toIndex );
			const index = geometry.getIndex();
			const count = index ? index.count : position.count;
			const corner = ( v, k ) => v.fromBufferAttribute( position, index ? index.getX( k ) : k ).applyMatrix4( m );
			for ( let k = 0; k < count; k += 3 ) {

				corner( a, k ); corner( b, k + 1 ); corner( c, k + 2 );
				const area = ( b.x - a.x ) * ( c.y - a.y ) - ( c.x - a.x ) * ( b.y - a.y );
				if ( area === 0 ) continue;
				const x0 = Math.max( 0, Math.ceil( Math.min( a.x, b.x, c.x ) ) ), x1 = Math.min( width - 1, Math.floor( Math.max( a.x, b.x, c.x ) ) );
				const y0 = Math.max( 0, Math.ceil( Math.min( a.y, b.y, c.y ) ) ), y1 = Math.min( height - 1, Math.floor( Math.max( a.y, b.y, c.y ) ) );
				for ( let y = y0; y <= y1; y ++ ) for ( let x = x0; x <= x1; x ++ ) {

					// Off the voxel centre by a hair, so a column never runs down an edge or through a corner.
					const px = x + 1.3e-6, py = y + 2.9e-6;
					const u = ( ( b.x - px ) * ( c.y - py ) - ( c.x - px ) * ( b.y - py ) ) / area;
					const v = ( ( c.x - px ) * ( a.y - py ) - ( a.x - px ) * ( c.y - py ) ) / area;
					if ( u < 0 || v < 0 || u + v > 1 ) continue;
					const key = x + width * y;
					let list = columns.get( key );
					if ( ! list ) columns.set( key, list = [] );
					list.push( u * a.z + v * b.z + ( 1 - u - v ) * c.z );

				}

			}

		}

		if ( ! whole ) {

			this.warn( `medium "${name}": a shape bounding it builds no surface; the grid is not clipped to its shapes` );
			return;

		}

		let odd = 0;
		for ( const list of columns.values() ) if ( list.length % 2 ) odd ++;
		// A crack in a closed mesh leaves a few columns undecided. More, and it is not closed.
		if ( odd > 0.01 * columns.size ) {

			this.warn( `medium "${name}": its shapes are not closed (${odd} of ${columns.size} columns cross them an odd number of times); the grid is not clipped to them` );
			return;

		}

		if ( odd > 0 ) this.warn( `medium "${name}": ${odd} of ${columns.size} columns cross its shapes an odd number of times; each is clipped as a neighbour is` );
		for ( const list of columns.values() ) list.sort( ( p, q ) => p - q );
		const none = [];
		const decided = ( x, y ) => {

			const list = x >= 0 && y >= 0 && x < width && y < height ? columns.get( x + width * y ) ?? none : null;
			return list && list.length % 2 === 0 ? list : null;

		};

		// Outside every shape that bounds it (a camera in the smoke), the medium is everywhere but in them.
		const everywhere = shapes.every( ( shape ) => shape.interior !== name );
		// An undecided column takes the nearest decided one within two columns; with none it keeps its voxels.
		const near = [[ 1, 0 ], [ - 1, 0 ], [ 0, 1 ], [ 0, - 1 ], [ 1, 1 ], [ - 1, 1 ], [ 1, - 1 ], [ - 1, - 1 ], [ 2, 0 ], [ - 2, 0 ], [ 0, 2 ], [ 0, - 2 ]];
		let cleared = 0;
		for ( let y = 0; y < height; y ++ ) for ( let x = 0; x < width; x ++ ) {

			if ( x === 0 && ( y & 63 ) === 0 ) await this._tick();
			let list = decided( x, y );
			for ( let k = 0; ! list && k < near.length; k ++ ) list = decided( x + near[ k ][ 0 ], y + near[ k ][ 1 ] );
			if ( ! list ) continue;
			for ( let z = 0, n = 0; z < depth; z ++ ) {

				while ( n < list.length && list[ n ] <= z ) n ++;
				const at = x + width * ( y + height * z );
				if ( ( n % 2 === 0 ) !== everywhere && data[ at ] !== 0 ) {

					data[ at ] = 0;
					cleared ++;

				}

			}

		}

		if ( cleared > 0 ) volume.grid = new VolumeGrid( grid );

	}

	/** @private */
	async _gridVolume( name, type, params, ctm ) {

		const world = new Matrix4().fromArray( this.convertHandedness ? M.multiply( FLIP_Z, ctm ) : ctm );
		const ctx = this._materialContext();
		// A cloud has no scale or temperature (CloudMedium::Create): read, they would hide from the ignored-parameter report.
		const cloud = type === 'cloud';
		const scale = cloud ? 1 : pFloat( params, 'scale', 1 );
		const absorb = ( await resolveSpectrum( params, 'sigma_a', ctx, [ 1, 1, 1 ], { bounded: false } ) ).rgb.map( ( v ) => v * scale );
		const scatter = ( await resolveSpectrum( params, 'sigma_s', ctx, [ 1, 1, 1 ], { bounded: false } ) ).rgb.map( ( v ) => v * scale );
		const offset = cloud ? 0 : pFloat( params, 'temperatureoffset', pFloat( params, 'temperaturecutoff', 0 ) );
		const temperatureScale = cloud ? 1 : pFloat( params, 'temperaturescale', 1 );
		let density, emission = null, ramp = null;
		if ( type === 'nanovdb' ) {

			const file = pString( params, 'filename', '' );
			const bytes = file ? await this.resolveFile( file ) : null;
			if ( ! bytes ) {

				this.warn( `medium "${name}": nanovdb file ${file ? `"${file}" not found` : 'not named'}` );
				return null;

			}

			// A core loader, imported on first use: an add-on may not import one statically.
			const { readVDB } = await import( '../../../loaders/OpenVDB.js' );
			const { grids } = readVDB( bytes );
			const gridName = pString( params, 'gridname', 'density' ), temperatureName = pString( params, 'temperaturename', 'temperature' );
			// As pbrt's readGrid: a fog volume or a grid of no class.
			const named = ( n ) => {

				const grid = grids.find( ( g ) => g.name === n );
				if ( grid && grid.gridClass !== 'fog volume' && grid.gridClass !== 'unknown' ) throw new Error( `"${file}": "${n}" is a ${grid.gridClass} grid, not a fog volume` );
				return grid;

			};

			const densityGrid = named( gridName );
			if ( ! densityGrid ) throw new Error( `"${file}" has no "${gridName}" grid (its grids: ${grids.map( ( g ) => g.name ).join( ', ' )})` );
			// A grid read in its own world space, placed where the medium was made.
			const placed = ( grid ) => {

				grid?.transform.premultiply( world );
				return grid;

			};

			density = placed( densityGrid.toVolumeGrid() );
			if ( ! density ) throw new Error( `"${file}": "${gridName}" holds no voxel` );
			await this._tick();
			const temperatureGrid = named( temperatureName );
			const leScale = pFloat( params, 'Lescale', 1 );
			// A temperature grid holding no voxel gives no light, the density kept (pbrt's Le is then 0).
			emission = leScale > 0 ? placed( temperatureGrid?.toVolumeGrid() ) ?? null : null;
			if ( emission ) {

				ramp = blackbodyRamp( leScale, offset, temperatureScale );
				await this._tick();

			}

		} else if ( cloud ) {

			const p0 = param( params, 'p0' )?.value ?? [ 0, 0, 0 ], p1 = param( params, 'p1' )?.value ?? [ 1, 1, 1 ];
			const cloud = { density: pFloat( params, 'density', 1 ), wispiness: pFloat( params, 'wispiness', 1 ), frequency: pFloat( params, 'frequency', 5 ) };
			const wanted = p0.map( ( a, i ) => Math.abs( p1[ i ] - a ) * Math.abs( cloud.frequency ) * CLOUD_VOXELS_PER_UNIT );
			// Past the cap every axis shrinks alike, voxels kept cubic; the finest noise is then lost (reported).
			const fit = Math.min( 1, CLOUD_MAX_AXIS / Math.max( ...wanted ) );
			if ( fit < 1 ) approximated( params, 'frequency' );
			const n = wanted.map( ( k ) => Math.min( CLOUD_MAX_AXIS, Math.max( 8, Math.round( k * fit ) ) ) );
			const data = new Float32Array( n[ 0 ] * n[ 1 ] * n[ 2 ] );
			const at = ( a, i ) => p0[ a ] + ( i + 0.5 ) / n[ a ] * ( p1[ a ] - p0[ a ] );
			for ( let k = 0, v = 0; k < n[ 2 ]; k ++ ) {

				await this._tick();
				for ( let j = 0; j < n[ 1 ]; j ++ ) for ( let i = 0; i < n[ 0 ]; i ++ ) data[ v ++ ] = M.cloudDensity( at( 0, i ), at( 1, j ), at( 2, k ), cloud );

			}

			density = new VolumeGrid( { width: n[ 0 ], height: n[ 1 ], depth: n[ 2 ], data, transform: voxelCentres( world, p0, p1, n ), name: 'density' } );

		} else {

			const n = [ 'nx', 'ny', 'nz' ].map( ( k ) => pFloat( params, k, 1 ) );
			const values = param( params, 'density' )?.value;
			if ( ! values || values.length !== n[ 0 ] * n[ 1 ] * n[ 2 ] ) throw new Error( `${values?.length ?? 0} density values for ${n.join( ' × ' )}` );
			const p0 = param( params, 'p0' )?.value ?? [ 0, 0, 0 ], p1 = param( params, 'p1' )?.value ?? [ 1, 1, 1 ];
			const transform = voxelCentres( world, p0, p1, n );
			const grid = ( data, gridName ) => new VolumeGrid( { width: n[ 0 ], height: n[ 1 ], depth: n[ 2 ], data: Float32Array.from( data ), transform: transform.clone(), name: gridName } );
			density = grid( values, 'density' );
			const temperature = param( params, 'temperature' )?.value;
			const scales = param( params, 'Lescale' )?.value ?? null;
			// pbrt stops on either of a size other than the density's.
			if ( temperature && temperature.length !== values.length ) throw new Error( `${temperature.length} temperature values for ${values.length} density values` );
			if ( scales && scales.length !== values.length ) throw new Error( `${scales.length} Lescale values for ${values.length} density values` );
			if ( temperature ) {

				// Le is Lescale's grid (a tent by default) × the blackbody: one grid carries the temperature, so Lescale is left out.
				emission = grid( temperature, 'temperature' );
				ramp = blackbodyRamp( 1, offset, temperatureScale );
				approximated( params, 'temperature' );
				if ( scales ) approximated( params, 'Lescale' );

			} else if ( param( params, 'Le' ) ) {

				const rgb = await lightRGB( params, 'Le', ctx );
				if ( Math.max( ...rgb ) > 0 ) {

					emission = grid( scales ?? tentField( n ), 'Lescale' );
					ramp = ( value ) => rgb.map( ( c ) => c * value );

				}

			}

		}

		// The engine's extinction is one number a point: σt's luminance, each channel's albedo against it.
		const extinction = absorb.map( ( v, c ) => v + scatter[ c ] );
		const sigma = 0.2126 * extinction[ 0 ] + 0.7152 * extinction[ 1 ] + 0.0722 * extinction[ 2 ];
		if ( Math.max( ...extinction ) - Math.min( ...extinction ) > 0.01 * sigma ) {

			approximated( params, 'sigma_a' );
			approximated( params, 'sigma_s' );

		}

		// Emission is σa × Le: none where there is no density, so the density's box holds all of it.
		const unified = unifyGrids( density, emission, { grow: false } );
		const volume = new Volume( unified.grid, {
			density: sigma,
			color: new Color( ...scatter.map( ( v ) => ( sigma > 0 ? Math.min( 1, v / sigma ) : 0 ) ) ),
			anisotropy: pFloat( params, 'g', 0 )
		} );
		if ( Math.abs( volume.anisotropy ) > 0.95 ) approximated( params, 'g' );
		volume.name = name;
		if ( unified.emission ) {

			volume.emissionGrid = unified.emission;
			volume.emissionFromAbsorption = true;
			volume.emissionRamp = ramp;

		}

		return volume;

	}

	/**
	 * Glass filled with a homogeneous medium: what passes straight through it (σt = σa + σs) becomes Beer–Lambert
	 * attenuation, since the engine traces no scattering inside a solid. A medium in an opaque shape changes nothing.
	 * `flip`: the surface was turned over, so its eta is inverted.
	 * @private
	 */
	async _inMedium( material, name, flip ) {

		if ( ! ( material.transmission > 0 ) ) return material;
		let byName = this._mediumMaterials.get( material );
		if ( ! byName ) this._mediumMaterials.set( material, byName = new Map() );
		const key = `${flip ? 1 : 0}${name}`;
		if ( ! byName.has( key ) ) byName.set( key, this._attenuated( material, name, flip ) );
		return byName.get( key );

	}

	async _attenuated( material, name, flip ) {

		const turned = flip ? cloneMaterial( material ) : null;
		if ( turned ) turned.ior = 1 / material.ior;
		const params = this.ir.media?.get( name );
		const type = params && pString( params, 'type', '' );
		this._usage?.open( params, `MakeNamedMedium ${type}`, 'type' );
		if ( type !== 'homogeneous' ) {

			this.warn( params ? `medium "${name}" (${type}) is not supported — "${name}" glass left clear` : `medium "${name}" not defined` );
			return turned ? this._dedupeMaterial( turned ) : material;

		}

		if ( params.preset ) {

			this.warn( `medium preset "${pString( params, 'preset', '' )}" is not supported — using sigma_a / sigma_s` );
			approximated( params, 'preset' );

		}

		const ctx = this._materialContext();
		const a = ( await resolveSpectrum( params, 'sigma_a', ctx, [ 1, 1, 1 ], { bounded: false } ) ).rgb;
		const s = ( await resolveSpectrum( params, 'sigma_s', ctx, [ 1, 1, 1 ], { bounded: false } ) ).rgb;
		const scale = pFloat( params, 'scale', 1 );
		const sigma = [ 0, 1, 2 ].map( ( c ) => ( a[ c ] + s[ c ] ) * scale );
		const max = Math.max( ...sigma );
		if ( ! ( max > 0 ) ) return turned ? this._dedupeMaterial( turned ) : material;

		const variant = turned ?? cloneMaterial( material );
		variant.attenuationDistance = 1 / max;
		variant.attenuationColor.setRGB( ...sigma.map( ( v ) => Math.exp( - v / max ) ) );
		return this._dedupeMaterial( variant );

	}

	/**
	 * Collapse materials that render identically onto one instance — an inline `Material` per
	 * shape is a distinct object every time, so every batch would hold exactly one shape.
	 * @private
	 */
	_dedupeMaterial( material ) {

		// Materials whose MaterialX settings are kept stay apart: an edit of one must not reach another's meshes.
		if ( this.keepMaterials ) return material;

		const c = material.color, e = material.emissive;
		const key = `${c.r},${c.g},${c.b}|${e.r},${e.g},${e.b}|${material.emissiveIntensity}|${material.emissiveMap?.uuid ?? '-'}|` +
			`${material.map ? material.map.uuid : '-'}|${material.roughness}|${material.roughnessMap?.uuid ?? '-'}|${material.metalness}|` +
			`${material.metalnessMap?.uuid ?? '-'}|` +
			`${material.transmission}|${material.ior}|${material.thickness}|` +
			`${material.clearcoat}|${material.clearcoatRoughness}|${material.clearcoatRoughnessMap?.uuid ?? '-'}|${material.opacity}|${material.side}|${material.emissiveSide ?? '-'}|` +
			`${material.normalMap ? material.normalMap.uuid : '-'}|${material.bumpMap?.uuid ?? '-'}|${material.attenuationDistance}|${material.attenuationColor.toArray()}|` +
			`${material.specularIntensity}|${material.metalEdgeTint ? material.specularColor.toArray() : '-'}|${material.diffuseTransmission ?? 0}|${material.diffuseTransmissionColor?.toArray() ?? '-'}|` +
			`${material.diffuseTransmissionColorMap?.uuid ?? '-'}|` +
			`${material.subsurface ?? 0}|${material.subsurfaceColor?.toArray() ?? '-'}|${material.subsurfaceRadius ?? '-'}|${material.subsurfaceAnisotropy ?? 0}|` +
			`${material.diffuseRoughness ?? 0}|${material.vertexColors}`;

		const existing = this._materialBySignature.get( key );
		if ( existing ) return existing;
		this._materialBySignature.set( key, material );
		return material;

	}

	/**
	 * An area light given as `power`: pbrt scales its radiance to that power over this shape's area (both sides of a
	 * twosided one); an image's mean is not in it, as an emitting image is not supported.
	 * @private
	 */
	_poweredMaterial( shape, geometry, material ) {

		const power = pFloat( shape.areaLight.params, 'power', - 1 );
		if ( ! ( power > 0 ) ) return material;
		const lit = shapeArea( shape, geometry );
		if ( ! lit.uniform ) approximated( shape.areaLight.params, 'power' );
		const area = lit.area * ( pBool( shape.areaLight.params, 'twosided', false ) ? 2 : 1 );
		if ( ! ( area > 0 ) ) return material;
		// pbrt divides by an image's mean, as by L's luminance (1 here).
		const mean = material.emissiveMap ? this._emissionMeans.get( material.emissiveMap ) : 1;
		if ( ! ( mean > 0 ) ) {

			approximated( shape.areaLight.params, 'power' );
			return material;

		}

		const out = cloneMaterial( material );
		out.emissiveIntensity = material.emissiveIntensity * power / ( Math.PI * area * mean );
		return out;

	}

	async _applyAreaLight( material, areaLight, ctx ) {

		this._usage?.open( areaLight.params, `AreaLightSource ${areaLight.type}` );
		const scale = pFloat( areaLight.params, 'scale', 1 );
		const image = await this._emissionImage( pString( areaLight.params, 'filename', null ), pFloat( areaLight.params, 'power', - 1 ) > 0 );
		if ( image ) {

			// pbrt-v4's DiffuseAreaLight: the image's RGB at the surface's uv is the radiance (it refuses `L` beside one).
			material.emissive.setRGB( 1, 1, 1 );
			material.emissiveMap = image.texture;
			material.emissiveIntensity = scale * image.peak;

		} else {

			const rgb = await lightRGB( areaLight.params, 'L', ctx );
			material.emissive.setRGB( rgb[ 0 ], rgb[ 1 ], rgb[ 2 ] );
			material.emissiveIntensity = scale;

		}

		// pbrt's diffuse area light emits on one side unless "twosided" (_facingEmission turns the triangles); its back
		// is still a surface, which camera rays meet.
		material.side = DoubleSide;
		material.emissiveSide = pBool( areaLight.params, 'twosided', false ) ? DoubleSide : FrontSide;

	}

	/** A named texture's definition, its parameters accounted from here to the end of the build. @private */
	_textureDef( name ) {

		const def = this.ir.namedTextures.get( name );
		if ( def ) this._usage?.open( def.params, `Texture ${def.class}` );
		return def;

	}

	async _resolveNamedTexture( name ) {

		if ( this._textureCache.has( name ) ) return this._textureCache.get( name );

		const def = this._textureDef( name );
		let result = null;

		if ( ! def ) {

			this.warn( `named texture "${name}" not defined` );

		} else if ( def.class === 'imagemap' ) {

			result = await this._imageMapTexture( name, def );

		} else if ( def.class === 'mix' ) {

			result = await this._mixTexture( name, def );

		} else if ( def.class === 'ptex' ) {

			result = await this._ptexTexture( name, def );

		} else if ( def.class === 'constant' ) {

			// pbrt-v4's value is 1 when none is given (FloatConstantTexture / SpectrumConstantTexture::Create).
			// Unclamped: a constant may feed σa, σs, η or k as well as a colour.
			result = { constant: ( await resolveSpectrum( def.params, 'value', this._materialContext(), [ 1, 1, 1 ], { bounded: false } ) ).rgb ?? [ 1, 1, 1 ] };

		} else if ( def.class === 'checkerboard' || def.class === 'bilerp' || def.class === 'dots' ) {

			result = await this._proceduralTexture( name, def );

		} else if ( SOLID_TEXTURES.has( def.class ) ) {

			result = def.solidOf ? await this._solidTexture( name, def ) : null;
			if ( ! result ) {

				if ( ! def.solidOf ) this._solidWarn( `texture "${name}": ${def.class} is its mean where it is not baked onto a shape (past ${SOLID_SHAPES} shapes, a mix material's two, a shape's displacement, a 2D texture's input)` );
				result = { constant: this._solidMean( def ) };

			}

		} else if ( def.class === 'scale' ) {

			// Scale = inner_texture * scale_factor. Resolve the inner (recursively if
			// it's a named ref) and the scale factor (rgb/float/spectrum), then propagate
			// both: the inner texture passes through as the `map`, and the scale becomes
			// the material's color tint (three.js multiplies map.rgb × color.rgb).
			result = await this._resolveScaleTexture( name, def );

		} else {

			const recovered = this._colorFromLikeNamedMaterial( name );
			if ( recovered ) {

				result = { constant: recovered.rgb };
				this._recoveredColors ++;

			} else {

				this.warn( `texture class "${def.class}" not supported (texture "${name}")` );

			}

		}

		this._textureCache.set( name, result );
		return result;

	}

	/**
	 * pbrt's 2D `checkerboard`, `bilerp` and `dots`, baked: one period of the checks (two each way), the bilerp over the
	 * unit square in the texture's uv mapping, or the dots over the uv tile [0, 1]² mapped (they repeat past it). A
	 * textured input counts as its mean.
	 * @private
	 */
	async _proceduralTexture( name, def ) {

		const params = def.params;
		const ctx = this._materialContext();
		const value = async ( key, dflt ) => {

			const p = param( params, key );
			if ( p?.type === 'texture' ) {

				approximated( params, key );
				return ( await ctx.textureMeanRGB( p.value[ 0 ] ) ) ?? dflt;

			}

			return ( await resolveSpectrum( params, key, ctx, dflt ) ).rgb ?? dflt;

		};

		const { su, sv, du, dv, uv } = this._textureMapping( name, def );

		if ( def.class === 'checkerboard' ) {

			if ( pFloat( params, 'dimension', 2 ) !== 2 ) {

				this.warn( `texture "${name}": a 3D checkerboard is not supported` );
				return null;

			}

			const [ a, b ] = await Promise.all( [ value( 'tex1', [ 1, 1, 1 ] ), value( 'tex2', [ 0, 0, 0 ] ) ] );
			const n = 2 * CHECK_TEXELS;
			const data = rasterize( n, n, ( s, t ) => ( ( Math.floor( 2 * s ) + Math.floor( 2 * t ) ) % 2 ? b : a ) );
			return { texture: bakedTexture( { data, width: n, height: n, mapping: { su: su / 2, sv: sv / 2, du: du / 2, dv: dv / 2, uv } } ) };

		}

		if ( def.class === 'dots' ) {

			const [ inside, outside ] = await Promise.all( [ value( 'inside', [ 1, 1, 1 ] ), value( 'outside', [ 0, 0, 0 ] ) ] );
			const side = ( scale ) => Math.min( DOTS_MAX_TEXELS, Math.max( DOT_TEXELS, Math.ceil( Math.abs( scale ) ) * DOT_TEXELS ) );
			const w = side( su ), h = side( sv );
			if ( uv ) this.warn( `texture "${name}": dots in a ${uv.type} mapping are baked over one uv tile` );
			// pbrt-v4's Create hands `inside` to the constructor's outsideDot and `outside` to its insideDot: its dots take
			// `outside`, and files are set by what pbrt draws.
			const data = rasterize( w, h, ( u, v ) => ( M.insidePolkaDot( su * u + du, sv * v + dv ) ? outside : inside ) );
			return { texture: bakedTexture( { data, width: w, height: h, mapping: { su: 1, sv: 1, du: 0, dv: 0, uv } } ) };

		}

		const [ v00, v01, v10, v11 ] = await Promise.all( [
			value( 'v00', [ 0, 0, 0 ] ), value( 'v01', [ 1, 1, 1 ] ), value( 'v10', [ 0, 0, 0 ] ), value( 'v11', [ 1, 1, 1 ] )
		] );
		const data = rasterize( BILERP_TEXELS, BILERP_TEXELS, ( s, t ) => [ 0, 1, 2 ].map( ( c ) =>
			( 1 - s ) * ( 1 - t ) * v00[ c ] + s * ( 1 - t ) * v10[ c ] + ( 1 - s ) * t * v01[ c ] + s * t * v11[ c ] ) );
		return { texture: bakedTexture( { data, width: BILERP_TEXELS, height: BILERP_TEXELS, mapping: { su, sv, du, dv, uv } } ) };

	}

	/** A named texture's textureMapping(), once; a mapping pbrt does not know is reported and read as `uv`. @private */
	_textureMapping( name, def ) {

		let mapping = this._mappings.get( name );
		if ( ! mapping ) {

			const type = pString( def.params, 'mapping', 'uv' );
			if ( type !== 'uv' && ! POSITION_MAPPINGS.has( type ) ) this.warn( `texture "${name}": unknown mapping "${type}" — using the mesh's uv` );
			this._mappings.set( name, mapping = textureMapping( def.params, def.ctm ) );

		}

		return mapping;

	}

	/**
	 * A bake (PBRTTextureBake), reporting the inputs it had to read as their mean. `combine` and `alphaOf` are functions, or named as data
	 * (combineOf): named, a large bake runs across workers. @private
	 */
	async _bake( label, terms, combine, { alphaOf = null, linear = false, perChannel = false } = {} ) {

		const plan = planBake( terms );
		if ( ! plan ) return null;
		const named = typeof combine !== 'function' && typeof alphaOf !== 'function';
		const data = ( named && plan.width * plan.height >= BAKE_WORKER_TEXELS && await this._bakeInWorkers( plan, combine, { alphaOf, linear, perChannel } ) )
			|| bakeHere( plan, named ? combineOf( combine ) : combine, { alphaOf: alphaOf && ( named ? combineOf( alphaOf ) : alphaOf ), linear, perChannel } );
		const baked = bakeResult( plan, data );
		if ( baked.averaged ) this.warn( `${label}: ${baked.averaged} input(s) in another uv set than the first image — read as their mean` );
		return baked;

	}

	/** A plan's rows in bands across the bake workers, into shared memory; null to bake on this thread instead. @private */
	async _bakeInWorkers( plan, combine, { alphaOf, linear, perChannel } ) {

		const pool = this._bakeWorkers();
		// A layer not in shared memory is copied to every worker: only a small one.
		if ( ! pool || ! plan.terms.every( ( term ) => ! term.layer || term.layer.data.buffer instanceof SharedArrayBuffer || term.layer.data.byteLength <= BAKE_COPY_BYTES ) ) return null;

		// A worker keeps what it is sent until it collects garbage, which these seldom do: a layer made for this bake
		// alone (an alpha map, a mix's colours) would outlive it there (watercolor: 625 MB at peak). Closing the pool
		// after such a bake frees it; layers the build keeps anyway cost nothing.
		const cached = new Set( this._layers.values() );
		const fresh = [ plan.driver, ...plan.terms.map( ( term ) => term.layer ) ].some( ( l ) => l && l.data.buffer instanceof SharedArrayBuffer && ! cached.has( l ) );

		// Only what bakeRows reads, a layer once however many terms name it.
		const slim = new Map();
		const slimOf = ( l ) => slim.get( l ) ?? slim.set( l, { width: l.width, height: l.height, channels: l.channels, data: l.data, su: l.su, sv: l.sv, du: l.du, dv: l.dv } ).get( l );
		const message = {
			plan: { terms: plan.terms.map( ( term ) => ( term.layer ? { ...term, layer: slimOf( term.layer ) } : term ) ), driver: slimOf( plan.driver ), width: plan.width, height: plan.height },
			combine, alpha: alphaOf, linear, perChannel,
		};

		try {

			// Each band comes back in a buffer of its own, so no output is left shared with the workers.
			const out = new Uint8Array( plan.width * plan.height * 4 );
			const rows = Math.ceil( plan.height / pool.size );
			const bands = [];
			for ( let j0 = 0; j0 < plan.height; j0 += rows ) {

				const j1 = Math.min( plan.height, j0 + rows );
				bands.push( pool.run( { message: { ...message, j0, j1 } } ).then( ( { band } ) => out.set( band, j0 * plan.width * 4 ) ) );

			}

			await Promise.all( bands );
			return out;

		} catch {

			// A worker that failed or a pool closed under it: the page bakes it, to the same bytes. A failed worker is
			// never idle again, so the pool goes and later bakes stay on the page.
			pool.close();
			if ( this._bakePool === pool ) this._bakePool = null;
			return null;

		} finally {

			// The next large bake starts a new pool (not once the build has ended: then it is null).
			if ( fresh && this._bakePool === pool ) {

				pool.close();
				this._bakePool = undefined;

			}

		}

	}

	/**
	 * A MaterialX graph bake's rows in bands across workers (MaterialXBakeWorker): `message` its graph, images, bake and
	 * mesh as the worker takes them (their large arrays put in shared memory here), `rows` its rows, `texels` its size.
	 * Each band's result with its rows `{ j0, j1, … }`; null to bake on the page.
	 */
	async bakeGraphInWorkers( message, rows, texels ) {

		if ( texels < GRAPH_WORKER_TEXELS ) return null;
		if ( this._graphPool === undefined ) {

			this._graphPool = null;
			if ( hasWorkers() && typeof SharedArrayBuffer !== 'undefined' && globalThis.crossOriginIsolated !== false ) {

				this._graphPool = workerPool( MaterialXBakeWorker, Math.max( 1, hardwareThreads() - 1 ), ( job ) => [ job.message ] );

			}

		}

		const pool = this._graphPool;
		if ( ! pool ) return null;
		// Each array once in shared memory, read in place by every worker; kept for the build's later bakes.
		this._sharedArrays ??= new WeakMap();
		const shared = ( data ) => {

			if ( ! data || data.buffer instanceof SharedArrayBuffer ) return data;
			let copy = this._sharedArrays.get( data );
			if ( ! copy ) {

				copy = new data.constructor( new SharedArrayBuffer( data.byteLength ) );
				copy.set( data );
				this._sharedArrays.set( data, copy );

			}

			return copy;

		};

		const { mesh } = message;
		// More bands than workers: a band's cost follows the graph and the mesh, which vary across the map.
		const step = Math.max( 1, Math.ceil( rows / ( 4 * pool.size ) ) );
		try {

			// Inside: shared memory that cannot be had bakes on the page.
			const sent = {
				...message,
				images: message.images.map( ( image ) => ( { ...image, pixels: { ...image.pixels, data: shared( image.pixels.data ) } } ) ),
				mesh: mesh && { P: shared( mesh.P ), I: shared( mesh.I ), UV: shared( mesh.UV ), N: shared( mesh.N ) },
			};
			const bands = [];
			for ( let j0 = 0; j0 < rows; j0 += step ) {

				const j1 = Math.min( rows, j0 + step );
				bands.push( pool.run( { message: { ...sent, j0, j1 } } ).then( ( result ) => ( { ...result, j0, j1 } ) ) );

			}

			return await Promise.all( bands );

		} catch {

			// A failed worker is never idle again: the pool goes, and this bake and later ones run on the page.
			pool.close();
			if ( this._graphPool === pool ) this._graphPool = null;
			return null;

		}

	}

	/** Workers for large bakes (BakeWorker), started the first time one comes; null without. @private */
	_bakeWorkers() {

		if ( this._bakePool !== undefined ) return this._bakePool;
		this._bakePool = null;
		if ( ! hasWorkers() || typeof SharedArrayBuffer === 'undefined' || globalThis.crossOriginIsolated === false ) return null;
		this._bakePool = workerPool( BakeWorker, Math.max( 1, hardwareThreads() - 1 ), ( job ) => [ job.message ] );
		return this._bakePool;

	}

	/** A file's image, decoded once however many named textures read it. @private */
	_image( filename ) {

		let pending = this._imageCache.get( filename );
		if ( ! pending ) {

			pending = Promise.resolve().then( () => this.resolveImage( filename ) ).catch( ( e ) => {

				this.warn( `failed to load image ${filename}: ${e.message}` );
				return null;

			} );
			this._imageCache.set( filename, pending );

		}

		return pending;

	}

	/**
	 * An area light's image as an sRGB map over its brightest channel (`peak`, past 1 only for a float image: a map holds
	 * 0–1); its mean linear value kept for `power` (`withMean`: an 8-bit image is decoded for it). Null without one. Its
	 * edges wrap where pbrt clamps them (texture arrays repeat): half a texel at the border.
	 * @private
	 */
	async _emissionImage( filename, withMean ) {

		if ( ! filename ) return null;
		const image = await this._image( filename );
		if ( ! image ) {

			this.warn( `area light image not found: ${filename}` );
			return null;

		}

		const pixels = withMean || ArrayBuffer.isView( image.image?.data ) ? await this._readPixels( image ) : null;
		// pbrt-v4 divides `power` by the image's mean luminance (its colour space's; Rec.709 here).
		const LUMINANCE = [ 0.2126, 0.7152, 0.0722 ];
		let peak = 1, sum = 0, count = 0, channels = 4;
		if ( pixels ) {

			const { data, width, height, float } = pixels;
			channels = data.length / ( width * height );
			const linear = float ? ( v ) => v : image.colorSpace === SRGBColorSpace ? ( v ) => srgbToLinear( v / 255 ) : ( v ) => v / 255;
			for ( let i = 0; i < width * height; i ++ ) {

				for ( let c = 0; c < 3; c ++ ) {

					// A grey image's one channel stands for all three.
					const v = Math.max( 0, linear( data[ i * channels + Math.min( c, channels - 1 ) ] ) );
					if ( v > peak ) peak = v;
					sum += v * LUMINANCE[ c ];

				}

				count ++;

			}

		}

		let source = image;
		if ( peak > 1 ) {

			const scaled = image.clone();
			scaled.image = { ...image.image, data: image.image.data.map( ( v, i ) => ( i % channels === 3 ? v : v / peak ) ) };
			source = scaled;

		}

		const color = eightBit( source, { srgb: true } );
		const texture = color === image ? image.clone() : color;
		texture.userData.pbrtImage = filename;
		texture.needsUpdate = true;
		this._emissionMeans.set( texture, count ? sum / count : null );
		return { texture, peak };

	}

	/**
	 * An image texture with pbrt's uv mapping; its `scale` becomes the material's tint, except that a scale above 1 or
	 * `invert` is baked (pbrt clamps an albedo per texel, which a tint cannot).
	 * @private
	 */
	async _imageMapTexture( name, def ) {

		const filename = pString( def.params, 'filename', null );
		if ( ! filename ) return null;
		const image = await this._image( filename );
		if ( ! image ) {

			this.warn( `image not found for texture "${name}": ${filename}` );
			return null;

		}

		const mapping = this._textureMapping( name, def );
		const scale = pFloat( def.params, 'scale', 1 );
		// A colour map is sampled as sRGB: one encoded otherwise is decoded and baked to it.
		if ( scale > 1 || pBool( def.params, 'invert', false ) || encodingCurve( def.params ) ) {

			const term = await this._bakeTerm( name, 3 );
			const baked = term?.layer && await this._bake( `texture "${name}"`, [ { ...term, clamp: true } ], { op: 'first' }, { perChannel: true } );
			if ( baked ) return { texture: bakedTexture( baked ) };
			this.warn( `texture "${name}": its scale, invert or encoding could not be baked here — ignored` );

		}

		const color = eightBit( image, { srgb: true } );
		const texture = color === image ? image.clone() : color;
		texture.userData.pbrtImage = filename;
		setMapping( texture, mapping );
		// pbrt's clamp is three's; black (0 outside) and octahedralsphere have none.
		const wrap = pString( def.params, 'wrap', 'repeat' );
		if ( wrap === 'clamp' ) texture.wrapS = texture.wrapT = ClampToEdgeWrapping;
		else if ( wrap !== 'repeat' ) approximated( def.params, 'wrap' );
		texture.needsUpdate = true;
		return scale < 1 ? { texture, constant: [ scale, scale, scale ] } : { texture };

	}

	/**
	 * A data map (linear, in every channel) of `combine` over float parameters `keys`, constants or textures; null when
	 * one cannot be read here or all are constants. Given `id`, naming what `combine` computes, materials reading the
	 * same images and values share one bake and one image.
	 * @private
	 */
	async _floatMap( params, keys, combine, id = null ) {

		const terms = await Promise.all( keys.map( ( key ) => this._paramTerm( params, key, 1, [ 0, 0, 0 ] ) ) );
		if ( terms.some( ( term ) => ! term ) ) return null;
		if ( id === null ) return this._bakeFloatMap( keys, terms, combine, id );
		const key = [ id, ...terms.map( ( term ) => ( term.layer ? `${this._layerId( term.layer )} ${term.tint ?? ''}` : `${term.rgb}` ) ) ].join( '\0' );
		// The bake's promise is kept, so materials built at once (a mix's two) wait for one bake.
		const pending = this._floatMaps.get( key );
		if ( ! pending ) {

			const baked = this._bakeFloatMap( keys, terms, combine, id );
			this._floatMaps.set( key, baked );
			return baked;

		}

		// A clone per material over one image: packed once (images are keyed by source), and materials stay distinct
		// (_dedupeMaterial compares maps by texture).
		return ( await pending )?.clone() ?? null;

	}

	/** `id` names what `combine` computes; a name pbrt knows lets a worker bake it (PBRTTextureBake SCALARS). @private */
	async _bakeFloatMap( keys, terms, combine, id ) {

		// One pair of arrays for every texel: bake reads the result before the next.
		const scalars = new Array( keys.length ), rgb = [ 0, 0, 0 ];
		const baked = await this._bake( `"${keys.join( '", "' )}"`, terms, namedScalars( id ) ? { op: 'scalars', fn: id, count: keys.length } : ( values ) => {

			for ( let k = 0; k < scalars.length; k ++ ) scalars[ k ] = values[ k ][ 0 ];
			rgb[ 0 ] = rgb[ 1 ] = rgb[ 2 ] = combine( scalars );
			return rgb;

		}, { linear: true } );
		return baked && bakedTexture( baked, { srgb: false } );

	}

	/** A number for each layer, naming it in a cache key. @private */
	_layerId( layer ) {

		if ( ! this._layerIds.has( layer ) ) this._layerIds.set( layer, this._layerIds.size );
		return this._layerIds.get( layer );

	}

	/**
	 * A float texture parameter read as a height: `{ map, distance }`, the map spanning 0 → 1 over `distance` scene
	 * units. `scale` textures with a constant factor fold into the distance, and an image's values are stretched over
	 * the map's whole 8 bits — a bump takes only height differences, so the offset is free. Anything else is baked
	 * whole, clamped to 0 → 1. Null when it cannot be read here or is flat.
	 * @private
	 */
	async _heightMap( params, key ) {

		let name = param( params, key ).value[ 0 ], distance = 1;
		let def = this._textureDef( name );
		while ( def?.class === 'scale' && param( def.params, 'tex' )?.type === 'texture' && param( def.params, 'scale' )?.type !== 'texture' ) {

			distance *= pFloat( def.params, 'scale', 1 );
			name = param( def.params, 'tex' ).value[ 0 ];
			def = this._textureDef( name );

		}

		if ( def?.solidOf ) {

			const bump = await this._solidHeight( name, distance );
			if ( bump ) return bump;

		}

		if ( def?.class !== 'imagemap' ) {

			const map = await this._floatMap( params, [ key ], ( [ height ] ) => height, 'height' );
			return map && { map, distance: 1 };

		}

		const layer = await this._imageLayer( name, def, 1 );
		if ( ! layer ) return null;
		let low = Infinity, high = - Infinity;
		for ( const v of layer.data ) {

			if ( v < low ) low = v;
			if ( v > high ) high = v;

		}

		if ( ! ( high > low ) ) return null;
		const baked = await this._bake( `"${key}"`, [ { layer } ], { op: 'stretch', low, high }, { linear: true } );
		return baked && { map: bakedTexture( baked, { srgb: false } ), distance: distance * ( high - low ) };

	}

	/** pbrt's `mix` texture, ( 1 − amount ) · tex1 + amount · tex2, baked when any of the three is an image. @private */
	async _mixTexture( name, def ) {

		const [ a, b, amount ] = await Promise.all( [
			this._paramTerm( def.params, 'tex1', 3, [ 0, 0, 0 ] ),
			this._paramTerm( def.params, 'tex2', 3, [ 1, 1, 1 ] ),
			this._paramTerm( def.params, 'amount', 1, [ 0.5, 0.5, 0.5 ] )
		] );
		if ( ! a || ! b || ! amount ) {

			this.warn( `texture "${name}": a "mix" input could not be read here` );
			return null;

		}

		const unit = ( rgb ) => rgb.map( ( v ) => Math.min( 1, Math.max( 0, v ) ) );
		const baked = await this._bake( `texture "${name}"`, [ { ...a, clamp: true }, { ...b, clamp: true }, amount ], { op: 'mix' }, { perChannel: ! amount.layer } );
		return baked ? { texture: bakedTexture( baked ) } : { constant: mixOf( [ unit( a.rgb ), unit( b.rgb ), amount.rgb ] ) };

	}

	/** A texture parameter as a bake term: a constant, or the texture it names. @private */
	async _paramTerm( params, key, channels, dflt ) {

		const p = param( params, key );
		if ( ! p ) return { rgb: dflt };
		if ( p.type === 'texture' ) return this._bakeTerm( p.value[ 0 ], channels );
		const rgb = ( await resolveSpectrum( params, key, this._materialContext(), dflt ) ).rgb;
		return rgb ? { rgb } : null;

	}

	/**
	 * A named texture as pbrt evaluates it, for baking: `{ rgb }` for a constant, `{ layer, tint? }` for an image;
	 * null when it cannot be read in this runtime.
	 * @param {string} name
	 * @param {number} channels - 1 where it is read as a float texture, 3 as a spectrum
	 * @private
	 */
	_bakeTerm( name, channels ) {

		const key = `${name}\0${channels}`;
		let pending = this._termCache.get( key );
		if ( ! pending ) this._termCache.set( key, pending = this._createBakeTerm( name, channels ) );
		return pending;

	}

	async _createBakeTerm( name, channels ) {

		const def = this._textureDef( name );
		if ( def?.class === 'imagemap' ) {

			const layer = await this._imageLayer( name, def, channels );
			return layer && { layer };

		}

		const resolved = await this._resolveNamedTexture( name );
		if ( ! resolved ) return null;
		if ( ! resolved.texture ) return resolved.constant ? { rgb: resolved.constant } : null;
		const layer = await this._textureLayer( resolved.texture, channels );
		return layer ? { layer, tint: resolved.constant ?? null } : null;

	}

	/** An `imagemap` texture's image as a bake layer, scaled and inverted as pbrt reads it; null when unreadable. @private */
	async _imageLayer( name, def, channels ) {

		const filename = pString( def.params, 'filename', null );
		const pixels = await this._readPixels( filename && await this._image( filename ) );
		if ( ! pixels ) return null;
		const decode = pixels.float ? null : decoderFor( def.params );
		const scale = pFloat( def.params, 'scale', 1 ), invert = pBool( def.params, 'invert', false );
		const mapping = this._textureMapping( name, def );
		// Exporters name a texture per material: one file read the same way is one layer.
		const { su, sv, du, dv, uv } = mapping;
		const key = [ filename, channels, decode ? pString( def.params, 'encoding', 'sRGB' ) : '', scale, invert, su, sv, du, dv, uvKey( uv ) ].join( '\0' );
		if ( ! this._layers.has( key ) ) this._layers.set( key, makeLayer( pixels, { channels, decode, scale, invert, mapping } ) );
		return this._layers.get( key );

	}

	/** texturePixels, the image held (decoded once) until the build ends; null where it could not be decoded. @private */
	async _readPixels( texture ) {

		if ( ! texture ) return null;
		if ( ! this._heldImages.has( texture.source ) ) this._heldImages.set( texture.source, holdImages( [ texture ], () => this._failedImages.add( texture.source ) ) );
		await this._heldImages.get( texture.source );
		await exactReadsReady();
		return this._failedImages.has( texture.source ) ? null : texturePixels( texture );

	}

	/** A texture's pixels (texturePixels), its image held until the build ends; null where it cannot be decoded here. */
	pixels( texture ) {

		return this._readPixels( texture );

	}

	/** Whether a bake found `texture`'s image undecodable: its source then holds a 1 × 1 white stand-in. */
	imageFailed( texture ) {

		return this._failedImages.has( texture?.source );

	}

	/** Lets go of the images the bakes read; the texture arrays decode them again when packed. */
	releaseImages() {

		releaseImages( [ ...this._heldImages.keys() ].map( ( source ) => ( { source } ) ) );
		this._heldImages.clear();

	}

	// A texture already built for a material (an image or a bake) as a layer, in the mapping it carries; null for one
	// turned or sheared by its own matrix.
	async _textureLayer( texture, channels ) {

		// A solid texture's own values, not its map's: fbm and windy go below 0, which a mix's amount or a scale follows.
		const solid = this._solidValues.get( texture );
		if ( solid ) {

			// Kept with the build's layers: a bake reading one does not count it as made for that bake alone.
			const key = `solid\0${texture.uuid}\0${channels}`;
			if ( ! this._layers.has( key ) ) this._layers.set( key, makeLayer( { data: solid.values, width: solid.size, height: solid.size, channels: solid.channels, topDown: false }, { channels, mapping: SOLID_MAPPING } ) );
			return this._layers.get( key );

		}

		const m = texture.matrixAutoUpdate === false ? texture.matrix.elements : null;
		if ( m && ( m[ 1 ] !== 0 || m[ 3 ] !== 0 ) ) return null;
		const pixels = await this._readPixels( texture );
		if ( ! pixels ) return null;
		const srgb = ! pixels.float && texture.colorSpace === SRGBColorSpace;
		const mapping = m ? { su: m[ 0 ], sv: m[ 4 ], du: m[ 6 ], dv: m[ 7 ] } : { su: texture.repeat.x, sv: texture.repeat.y, du: texture.offset.x, dv: texture.offset.y };
		return makeLayer( pixels, {
			channels, decode: pixels.float ? null : ( srgb ? srgbToLinear : ( v ) => v ), mapping: { ...mapping, uv: texture.userData.pbrtUV ?? null }
		} );

	}

	// A colour or mask for a bake: `{ texture, tint? }` read through _textureLayer, else `{ rgb }` as it is.
	async _partTerm( part, channels ) {

		if ( ! part?.texture ) return part?.rgb ? { rgb: part.rgb } : null;
		const layer = await this._textureLayer( part.texture, channels );
		return layer && { layer, tint: part.tint ?? null };

	}

	/**
	 * ( 1 − amount ) · a + amount · b, as one sRGB map (MaterialX's `mix` of a texture): each part `{ texture, tint? }`
	 * or `{ rgb }`, `amount` read as one channel. Null where a part cannot be read here.
	 */
	async bakeTextureMix( a, b, amount, label = 'texture mix' ) {

		const terms = await Promise.all( [ this._partTerm( a, 3 ), this._partTerm( b, 3 ), this._partTerm( amount, 1 ) ] );
		if ( terms.some( ( t ) => ! t ) || ! terms.some( ( t ) => t.layer ) ) return null;
		const baked = await this._bake( label, [ { ...terms[ 0 ], clamp: true }, { ...terms[ 1 ], clamp: true }, terms[ 2 ] ], { op: 'mix' }, { perChannel: ! terms[ 2 ].layer } );
		return baked && bakedTexture( baked );

	}

	/**
	 * One channel of a data map ('r', 'g', 'b' or 'a') copied into R, G and B, texel for texel, at the map's size, rows,
	 * wrap and placement: a roughness or metalness packed where the engine does not read it. `shape` maps each value v
	 * (0–1) to clamp( gain · v + offset, low, high ) first. Null where it cannot be read here.
	 * @param {{gain: number, offset: number, low: number, high: number}} [shape]
	 */
	bakeChannel( texture, channel, shape = null ) {

		const key = shape ? `${channel} ${shape.gain} ${shape.offset} ${shape.low} ${shape.high}` : channel;
		const copies = this._channelWork( texture );
		if ( ! copies.has( key ) ) copies.set( key, this._copyChannel( texture, 'rgba'.indexOf( channel ), shape ) );
		return copies.get( key );

	}

	/** A data map's mean in one channel, 0–1, each value shaped first (bakeChannel); null where it cannot be read here. */
	channelMean( texture, channel, shape = null ) {

		const work = this._channelWork( texture );
		const key = shape ? `mean ${channel} ${shape.gain} ${shape.offset} ${shape.low} ${shape.high}` : `mean ${channel}`;
		if ( ! work.has( key ) ) work.set( key, this._readPixels( texture ).then( ( pixels ) => {

			const c = 'rgba'.indexOf( channel );
			const stride = channelStride( pixels );
			if ( ! stride || c < 0 || c >= stride ) return null;
			const { data, width, height, float } = pixels;
			const unit = float ? 1 : 1 / 255;
			let sum = 0;
			for ( let i = c; i < data.length; i += stride ) sum += shape ? Math.min( shape.high, Math.max( shape.low, shape.gain * data[ i ] * unit + shape.offset ) ) : data[ i ] * unit;
			return sum / ( width * height );

		} ) );
		return work.get( key );

	}

	/** @private */
	_channelWork( texture ) {

		let work = this._channelCopies.get( texture );
		if ( ! work ) this._channelCopies.set( texture, work = new Map() );
		return work;

	}

	/** @private */
	async _copyChannel( texture, c, shape ) {

		const pixels = c < 0 ? null : await this._readPixels( texture );
		const stride = channelStride( pixels );
		if ( ! stride || c >= stride ) return null;
		const { data, width, height, float } = pixels;
		const unit = float ? 1 : 1 / 255;
		const out = new Uint8Array( width * height * 4 );
		for ( let i = 0, from = c, to = 0; i < width * height; i ++, from += stride, to += 4 ) {

			let v = data[ from ];
			if ( shape || float ) {

				v *= unit;
				if ( shape ) v = Math.min( shape.high, Math.max( shape.low, shape.gain * v + shape.offset ) );
				v = Math.round( 255 * Math.min( 1, Math.max( 0, v ) ) );

			}

			out[ to ] = out[ to + 1 ] = out[ to + 2 ] = v;
			out[ to + 3 ] = 255;

		}

		// Rows in the order read, so the source's flip reads them alike; no archive path: the bytes are the image.
		const copy = new DataTexture( out, width, height, RGBAFormat );
		copy.name = texture.name;
		// Linear said outright: a colour map's pool is sRGB, and an untagged map would be decoded as if it were.
		copy.colorSpace = LinearSRGBColorSpace;
		copy.flipY = texture.flipY;
		copy.wrapS = texture.wrapS;
		copy.wrapT = texture.wrapT;
		copy.repeat.copy( texture.repeat );
		copy.offset.copy( texture.offset );
		copy.center.copy( texture.center );
		copy.rotation = texture.rotation;
		copy.matrixAutoUpdate = texture.matrixAutoUpdate;
		copy.matrix.copy( texture.matrix );
		copy.channel = texture.channel;
		copy.needsUpdate = true;
		return copy;

	}

	/** _bakeMaterialMix with its amount a texture (MaterialX's mix of two surfaces); null where it cannot be read here. */
	async bakeMaterialMix( matA, matB, amount, label = 'material mix' ) {

		const term = await this._partTerm( { texture: amount }, 1 );
		return term && this._bakeMaterialMixBy( matA, matB, term, label );

	}

	/**
	 * A mix material whose amount is a texture: its two materials' colours (map × colour) baked by that texture, their
	 * clear coat, roughness and metalness too (`surface`: R, G, B, as three.js reads them) where both are plain values,
	 * and the texture's mean to weigh everything else. Null when nothing here can read it.
	 * @private
	 */
	async _bakeMaterialMix( matA, matB, amountName ) {

		const amount = await this._bakeTerm( amountName, 1 );
		return amount && this._bakeMaterialMixBy( matA, matB, amount, `mix amount "${amountName}"` );

	}

	/** @private */
	async _bakeMaterialMixBy( matA, matB, amount, label ) {

		if ( ! amount.layer ) return { mean: amount.rgb[ 0 ], texture: null };

		const mean = layerMean( amount.layer );
		// Coat, roughness, metalness and specular intensity follow the mask texel by texel (R, G, B, A); pbrt's diffuse
		// has no specular lobe.
		const surfaceOf = ( m ) => [ m.clearcoat ?? 0, m.roughness, m.metalness, m.specularIntensity ?? 1 ];
		const own = ( m ) => m.clearcoatMap || m.roughnessMap || m.metalnessMap || m.specularIntensityMap;
		const sa = surfaceOf( matA ), sb = surfaceOf( matB );
		let surface = null;
		if ( ! own( matA ) && ! own( matB ) && sa.some( ( v, i ) => Math.abs( v - sb[ i ] ) > 1e-4 ) ) {

			const alphaOf = { op: 'lerp', a: sa[ 3 ], b: sb[ 3 ], term: 2 };
			const baked = await this._bake( `${label} (surface)`, [ { rgb: sa.slice( 0, 3 ) }, { rgb: sb.slice( 0, 3 ) }, amount ], { op: 'mix' }, { linear: true, alphaOf } );
			surface = baked ? bakedTexture( baked, { srgb: false } ) : null;

		}

		const term = async ( m ) => {

			if ( ! m.map ) return { rgb: m.color.toArray(), clamp: true };
			const layer = await this._textureLayer( m.map, 3 );
			return layer && { layer, tint: m.color.toArray(), clamp: true };

		};

		const a = await term( matA ), b = await term( matB );
		if ( ! a || ! b ) return { mean, texture: null, surface };
		const baked = await this._bake( label, [ a, b, amount ], { op: 'mix' }, { perChannel: ! amount.layer } );
		return { mean, texture: baked ? bakedTexture( baked ) : null, surface };

	}

	_colorFromLikeNamedMaterial( texName ) {

		for ( const candidate of materialNameCandidates( texName ) ) {

			const mat = this.ir?.namedMaterials?.get( candidate );
			const p = mat?.params?.reflectance;
			if ( p && ( p.type === 'rgb' || p.type === 'color' ) ) {

				return { name: candidate, rgb: [ p.value[ 0 ], p.value[ 1 ], p.value[ 2 ] ] };

			}

		}

		return null;

	}

	async _resolveScaleTexture( name, def ) {

		// pbrt-v4 uses "tex" (the inner texture or constant) and "scale" (the multiplier).
		if ( def.params.scale?.type === 'texture' ) {

			// A texture multiplier (kroken's bricks: colour × dirt) is baked.
			const [ inner, factor ] = await Promise.all( [
				this._paramTerm( def.params, 'tex', 3, [ 1, 1, 1 ] ),
				this._paramTerm( def.params, 'scale', 1, [ 1, 1, 1 ] )
			] );
			if ( inner && factor ) {

				const baked = await this._bake( `texture "${name}"`, [ { ...inner, clamp: true }, factor ], { op: 'product' }, { perChannel: ! factor.layer } );
				return baked ? { texture: bakedTexture( baked ) } : { constant: productOf( [ inner.rgb, factor.rgb ] ) };

			}

			this.warn( `texture "${name}": its "scale" texture could not be read here — ignored` );

		}

		const innerP = param( def.params, 'tex' );
		let inner = null;

		if ( innerP?.type === 'texture' && typeof innerP.value[ 0 ] === 'string' ) {

			inner = await this._resolveNamedTexture( innerP.value[ 0 ] );

		} else if ( innerP?.type === 'rgb' || innerP?.type === 'color' ) {

			inner = { constant: [ innerP.value[ 0 ], innerP.value[ 1 ], innerP.value[ 2 ] ] };

		} else if ( innerP?.type === 'float' ) {

			const v = innerP.value[ 0 ];
			inner = { constant: [ v, v, v ] };

		}

		const sP = param( def.params, 'scale' );
		let scale = [ 1, 1, 1 ];
		if ( sP?.type === 'rgb' || sP?.type === 'color' ) scale = [ sP.value[ 0 ], sP.value[ 1 ], sP.value[ 2 ] ];
		else if ( sP?.type === 'float' ) {

			const v = sP.value[ 0 ]; scale = [ v, v, v ];

		}

		if ( inner?.texture ) {

			const c = inner.constant || [ 1, 1, 1 ];
			return {
				texture: inner.texture,
				constant: [ c[ 0 ] * scale[ 0 ], c[ 1 ] * scale[ 1 ], c[ 2 ] * scale[ 2 ] ]
			};

		}

		const c = inner?.constant || [ 1, 1, 1 ];
		return { constant: [ c[ 0 ] * scale[ 0 ], c[ 1 ] * scale[ 1 ], c[ 2 ] * scale[ 2 ] ] };

	}

	// ── camera ─────────────────────────────────────────────────────

	_buildCamera( cam, film ) {

		const aspect = film && film.yresolution ? film.xresolution / film.yresolution : 16 / 9;
		this._usage?.open( cam.params, `Camera ${cam.type}` );

		let camera;
		if ( cam.type === 'orthographic' ) {

			const half = this._screenHalf( cam.params, aspect );
			camera = new OrthographicCamera( - half * aspect, half * aspect, half, - half, 0.01, 10000 );

		} else {

			camera = new PerspectiveCamera( verticalFov( pFloat( cam.params, 'fov', 90 ), this._fovHalf( cam, aspect ) ), aspect, 0.01, 10000 );

		}

		// A spherical camera's panorama is asked of the renderer (renderRequest), its mapping read there.
		if ( cam.type === 'spherical' ) pString( cam.params, 'mapping', 'equalarea' );

		camera.name = 'PBRT Camera';
		camera.userData.aspect = aspect;
		this._poseCamera( camera, cam.cameraToWorld );
		camera.updateMatrixWorld( true );
		const lensRadius = pFloat( cam.params, 'lensradius', 0 );
		if ( lensRadius > 0 ) camera.userData.__rayzeeEffects = lensEffects( camera, lensRadius, pFloat( cam.params, 'focaldistance', 1e6 ) );
		return camera;

	}

	/** Place a camera at a pbrt camera-to-world transform. @private */
	_poseCamera( camera, cameraToWorld ) {

		const e = cameraToWorld;

		// Columns of cameraToWorld: right(0), up(1), dir(2), eye(3).
		const eye = new Vector3( e[ 12 ], e[ 13 ], e[ 14 ] );
		const dir = new Vector3( e[ 8 ], e[ 9 ], e[ 10 ] );
		const up = new Vector3( e[ 4 ], e[ 5 ], e[ 6 ] );

		if ( this.convertHandedness ) {

			eye.z *= - 1; dir.z *= - 1; up.z *= - 1;

		}

		camera.up.copy( up.normalize() );
		camera.position.copy( eye );
		camera.scale.set( 1, 1, 1 );
		camera.lookAt( eye.clone().add( dir ) );

		// pbrt's camera space is left-handed: image-right is cameraToWorld's first column,
		// = cross(up, dir). three's lookAt() builds cross(up, -dir) — the opposite — so a
		// plain pbrt scene imports left-right flipped against pbrt's own render. An
		// exported scene's `Scale -1 1 1` already negates that column (det < 0), and then
		// lookAt() happens to agree and no correction is wanted. Hence: mirror exactly when
		// the scene does NOT. Verified against the reference images for contemporary-bathroom
		// (has the Scale) and killeroos/killeroo-simple (does not).
		if ( ( M.determinant3( cameraToWorld ) > 0 ) !== this.convertHandedness ) camera.scale.x = - 1;

	}

	/**
	 * The screen window's half-height a camera's fov is drawn over: its own for a perspective camera, the shorter side's
	 * for the cameras pbrt gives none (spherical, realistic). @private
	 */
	_fovHalf( cam, aspect ) {

		return cam.type === 'perspective' ? this._screenHalf( cam.params, aspect ) : Math.max( 1, 1 / aspect );

	}

	/**
	 * Half the height of pbrt's screen window: in tan( fov / 2 ) for a perspective camera, scene units for an
	 * orthographic one. [-frame, frame] × [-1, 1] for a wide frame, else [-1, 1] × [-1/frame, 1/frame]; `screenwindow`
	 * overrides it (and may put the fov across the frame). The engine draws a window centred on the view at the film's
	 * aspect: one off centre, stretched by over 0.1 % or flipped is approximated. @private
	 */
	_screenHalf( params, aspect ) {

		const frame = pFloat( params, 'frameaspectratio', aspect );
		const window = param( params, 'screenwindow' )?.value;
		const [ x0, x1, y0, y1 ] = window?.length === 4 ? window : frame > 1 ? [ - frame, frame, - 1, 1 ] : [ - 1, 1, - 1 / frame, 1 / frame ];
		const w = x1 - x0, h = y1 - y0;
		if ( ! ( w > 0 && h > 0 ) || Math.abs( x0 + x1 ) > 1e-3 * w || Math.abs( y0 + y1 ) > 1e-3 * h || Math.abs( w / h / aspect - 1 ) > 1e-3 ) {

			approximated( params, window?.length === 4 ? 'screenwindow' : 'frameaspectratio' );

		}

		return Math.abs( h ) / 2 || 1;

	}

	// ── lights / environment ───────────────────────────────────────

	/**
	 * A square infinite-light image is pbrt's equal-area octahedral layout, not a
	 * lat-long panorama — resample it, folding in the light's transform and `scale`.
	 * Returns null when the image is not square (nothing to convert) or its pixels are
	 * not readable, leaving the caller's equirectangular path in place.
	 */
	_equirectFromInfiniteLight( tex, inf, scale, filename ) {

		const image = tex.image;
		if ( ! image?.width || image.width !== image.height ) {

			if ( image?.width !== image?.height ) this.warn(
				`infinite-light image "${filename}" is ${image?.width}x${image?.height}, not square — ` +
				'read as equirectangular, but pbrt would read it as equal-area octahedral'
			);
			return null;

		}

		let src = null;

		if ( image.data ) {

			const channels = image.data.length / ( image.width * image.height );
			if ( ! Number.isInteger( channels ) || channels < 3 ) return null;
			// three's EXR loader fills rows bottom-up, its HDR loader top-down for a flip on upload; pbrt reads the square
			// top-down. An 8-bit sky is sRGB.
			const bytes = image.data instanceof Uint8Array || image.data instanceof Uint8ClampedArray;
			src = { data: image.data, width: image.width, height: image.height, channels, bottomUp: tex.flipY !== true, srgb: bytes };

		} else {

			// A PNG sky has no readable pixels of its own; without these the octahedral map
			// used to fall through and be sampled as a lat-long panorama.
			src = pixelsFromDrawable( image, tex.colorSpace === SRGBColorSpace );
			if ( ! src ) {

				this.warn( `infinite-light image "${filename}" could not be read back for octahedral conversion` );
				return null;

			}

		}

		const { data: pixels, width, height } = octahedralToEquirect( src, inf.ctm, scale );

		const out = new DataTexture( pixels, width, height, RGBAFormat, FloatType );
		out.mapping = EquirectangularReflectionMapping;
		out.minFilter = LinearFilter;
		out.magFilter = LinearFilter;
		out.needsUpdate = true;
		return out;

	}

	async _buildEnvironment( lights ) {

		const infinite = lights.filter( l => l.type === 'infinite' );
		// Portal lights alike but for their portal count once: the engine has no portals.
		const kept = [];
		for ( const l of infinite ) {

			if ( ! l.params.portal || ! kept.some( o => o.params.portal && sameSky( o, l ) ) ) kept.push( l );
			else for ( const name of [ 'filename', 'scale', 'L' ] ) param( l.params, name );

		}

		const skies = [];
		for ( const inf of kept ) skies.push( await this._infiniteLightTexture( inf ) );
		if ( skies.length === 0 ) return null;
		if ( skies.length === 1 && skies[ 0 ].gain === 1 ) return { texture: skies[ 0 ].texture };
		return { texture: sumEquirects( skies, ( m ) => this.warn( m ) ) };

	}

	// `{ texture, gain, name }`: `gain` the `scale` still to apply, where the texture is the loader's own (a lat-long).
	async _infiniteLightTexture( inf ) {

		const scale = pFloat( inf.params, 'scale', 1 );
		const filename = pString( inf.params, 'filename', null );

		if ( filename ) {

			try {

				const tex = await this.resolveEnvironment( filename );
				if ( tex ) {

					const converted = this._equirectFromInfiniteLight( tex, inf, scale, filename );
					if ( converted ) return { texture: converted, gain: 1, name: `"${filename}"` };

					tex.mapping = EquirectangularReflectionMapping;
					return { texture: tex, gain: scale, name: `"${filename}"` };

				}

				this.warn( `infinite-light image not found: ${filename}` );

			} catch ( e ) {

				this.warn( `failed to load infinite-light image ${filename}: ${e.message}` );

			}

		}

		// Constant-radiance infinite light → tiny float texture (CDF-buildable).
		const ctx = { resolveNamedTexture: async () => null, warn: ( m ) => this.warn( m ) };
		const rgb = ( await lightRGB( inf.params, 'L', ctx ) ).map( v => v * scale );

		const w = 2, h = 1;
		const data = new Float32Array( w * h * 4 );
		for ( let i = 0; i < w * h; i ++ ) {

			data[ i * 4 + 0 ] = rgb[ 0 ];
			data[ i * 4 + 1 ] = rgb[ 1 ];
			data[ i * 4 + 2 ] = rgb[ 2 ];
			data[ i * 4 + 3 ] = 1;

		}

		const tex = new DataTexture( data, w, h, RGBAFormat, FloatType );
		tex.mapping = EquirectangularReflectionMapping;
		tex.minFilter = LinearFilter;
		tex.magFilter = LinearFilter;
		tex.needsUpdate = true;
		return { texture: tex, gain: 1, name: 'L' };

	}

	/**
	 * `distant`, `point` and `spot` lights as three.js lamps, in the engine's units: a directional lamp's
	 * intensity is the irradiance it gives (pbrt's L), a point or spot lamp's is 4π × its radiant intensity.
	 */
	async _buildLamps( lights, group ) {

		const ctx = { resolveNamedTexture: async () => null, warn: ( m ) => this.warn( m ) };
		for ( const l of lights ) {

			if ( ! LAMP_TYPES.has( l.type ) ) continue;

			const world = new Matrix4().fromArray( this.convertHandedness ? M.multiply( FLIP_Z, l.ctm ) : l.ctm );
			const point = ( name, dflt ) => {

				const v = param( l.params, name )?.value;
				return new Vector3().fromArray( v?.length >= 3 ? v : dflt ).applyMatrix4( world );

			};

			const key = l.type === 'distant' ? 'L' : 'I';
			// A blackbody in the app's range stays an editable temperature (LightSerializer's tint, luminance 1 as pbrt's).
			const blackbody = param( l.params, key );
			const kelvin = blackbody?.type === 'blackbody' && blackbody.value[ 0 ] >= LAMP_KELVIN[ 0 ] && blackbody.value[ 0 ] <= LAMP_KELVIN[ 1 ] ? blackbody.value[ 0 ] : 0;
			const rgb = kelvin ? [ 1, 1, 1 ] : await lightRGB( l.params, key, ctx );
			let scale = pFloat( l.params, 'scale', 1 );
			const from = point( 'from', [ 0, 0, 0 ] );
			const to = point( 'to', [ 0, 0, 1 ] );
			let light;
			if ( l.type === 'distant' ) {

				const illuminance = pFloat( l.params, 'illuminance', - 1 );
				if ( illuminance > 0 ) scale *= illuminance;
				light = new DirectionalLight();
				light.userData.__luxConverted = true;

			} else if ( l.type === 'point' ) {

				// `power` sets the radiant intensity to power / 4π.
				const power = pFloat( l.params, 'power', - 1 );
				scale *= power > 0 ? power : 4 * Math.PI;
				light = new PointLight();
				light.userData.__candelaConverted = true;

			} else {

				// pbrt's falloff is smoothstep( cos cone, cos( cone − delta ), cos θ ); the engine's blend is that width over 1 − cos cone.
				const cone = Math.min( Math.max( pFloat( l.params, 'coneangle', 30 ), 0 ), 90 ) * Math.PI / 180;
				const delta = Math.min( Math.max( pFloat( l.params, 'conedeltaangle', 5 ) * Math.PI / 180, 0 ), cone );
				const cosEnd = Math.cos( cone ), cosStart = Math.cos( cone - delta );
				const power = pFloat( l.params, 'power', - 1 );
				if ( power > 0 ) scale *= power / ( 2 * Math.PI * ( ( 1 - cosStart ) + ( cosStart - cosEnd ) / 2 ) );
				scale *= 4 * Math.PI;
				light = new SpotLight();
				light.angle = cone;
				light.penumbra = cosEnd < 1 ? Math.min( ( cosStart - cosEnd ) / ( 1 - cosEnd ), 1 ) : 0;
				light.userData.__candelaConverted = true;

			}

			const peak = Math.max( rgb[ 0 ], rgb[ 1 ], rgb[ 2 ] );
			if ( ! ( peak > 0 ) || ! ( scale > 0 ) ) continue;
			light.color.setRGB( rgb[ 0 ] / peak, rgb[ 1 ] / peak, rgb[ 2 ] / peak );
			light.intensity = peak * scale;
			if ( kelvin ) Object.assign( light.userData, { useTemperature: true, temperature: kelvin } );
			light.name = `pbrt ${l.type}`;
			light.position.copy( from );
			light.decay = 2;
			light.distance = 0;
			if ( light.target ) {

				light.target.position.subVectors( to, from );
				light.add( light.target );

			}

			group.add( light );

		}

	}

	_reportUnsupportedLights( lights ) {

		for ( const l of lights ) {

			if ( l.type !== 'infinite' && ! LAMP_TYPES.has( l.type ) ) {

				this.warn( `light "${l.type}" not supported (only infinite, distant, point and spot lights and emissive area lights are mapped)` );

			}

		}

	}

}
