/**
 * MaterialDataManager.js
 * Manages material storage buffers, property read/write, texture arrays,
 * and feature scanning for the path tracing pipeline.
 *
 * Storage buffer nodes are created once and never replaced — only .value
 * is mutated to preserve TSL shader graph references after compilation.
 */

import { StorageInstancedBufferAttribute } from 'three/webgpu';
import { storage } from 'three/tsl';
import {
	TRIANGLE_DATA_LAYOUT as T, TRI_MATERIAL_MASK, TRI_SIDE_SHIFT, TRI_BLOCKER_SHIFT, TRI_EMIT_SIDE_SHIFT, shadowBlockerBits,
	MATERIAL_DATA_LAYOUT as M, normalizeAttenuationDistance,
} from '../scene/BufferLayout.js';
import { packMaterial, packIORFlags, UNIT_RANGE_PROPERTIES, clampUnit, WRAP_CODE_OFFSETS } from './MaterialPacking.js';
import { resolveMaterialTextures, MATERIAL_VALUE_SOURCE } from '../scene/GeometryExtractor.js';
import { convertLinearTriple, convertLinearTriples, getWorkingMatrixSpace } from '../color/WorkingMatrix.js';
import { createLogger, fmt } from '../Logger.js';
import { toPortable } from '../Portable.js';
import { MATERIAL_LAYERS } from '../shaders/SceneResources.js';

/** Material buffers already moved into the working space, so a re-init cannot convert twice. */
const convertedBuffers = new WeakSet();

const log = createLogger( 'material' );

// Each map's transform in the material block, by three's slot.
const TRANSFORM_OFFSETS = {
	map: M.ALBEDO_TRANSFORM,
	normalMap: M.NORMAL_TRANSFORM,
	roughnessMap: M.ROUGHNESS_TRANSFORM,
	metalnessMap: M.METALNESS_TRANSFORM,
	emissiveMap: M.EMISSIVE_TRANSFORM,
	bumpMap: M.BUMP_TRANSFORM,
	displacementMap: M.DISPLACEMENT_TRANSFORM,
};
/** The slots whose transform the engine keeps (`updateTextureTransform`'s names). */
const TEXTURE_TRANSFORM_SLOTS = Object.keys( TRANSFORM_OFFSETS );

/**
 * The transform slots that read `texture` on `material`, as a load fills them: an unlit material's map is its emission
 * too, and the coat's normal map takes the normal slot where there is no base one.
 * @param {import('three').Material} material
 * @param {import('three').Texture} texture
 * @returns {string[]} `updateTextureTransform` / `setTextureTransform` names
 */
export function textureTransformSlots( material, texture ) {

	const t = resolveMaterialTextures( material );
	// A colour map carrying the alpha map is placed as the map it was made from.
	const placed = ( x ) => ( x && x === t.map && x !== material.map ? material.map ?? material.alphaMap : x );
	return TEXTURE_TRANSFORM_SLOTS.filter( ( slot ) => placed( slot === 'normalMap' ? t.normalMap ?? t.clearcoatNormalMap : t[ slot ] ) === texture );

}

const PIXELS_PER_MATERIAL = M.SLOTS_PER_MATERIAL;

// A new normal scale keeps the packed one's sign, which says which way the map's green runs (-0 included).
const keepGreen = ( packed, scale ) => ( packed < 0 || Object.is( packed, - 0 ) ? - Math.abs( scale ) : scale );

// Side and the opaque-blocker bit share the material lane, so a patch is a masked write.
const TRI_FLAGS_OFFSET = T.MATERIAL_FLAGS_OFFSET;

// Material properties that affect the shadow-ray opaque-blocker flag.
const BLOCKER_PROPS = new Set( [ 'transmission', 'transparent', 'opacity', 'alphaMode' ] );

/** Material properties whose edit rewrites triangle records (side, shadow blocker, emitters). */
export const TRIANGLE_PATCH_PROPERTIES = new Set( [ 'side', ...BLOCKER_PROPS, 'emissive', 'emissiveIntensity' ] );

// Map slot → sRGB pool (true) or linear pool.
const TEXTURE_POOLS = [
	[ 'map', true ], [ 'emissiveMap', true ], [ 'sheenColorMap', true ], [ 'specularColorMap', true ],
	[ 'normalMap', false ], [ 'bumpMap', false ], [ 'roughnessMap', false ], [ 'metalnessMap', false ],
	[ 'displacementMap', false ], [ 'anisotropyMap', false ], [ 'transmissionMap', false ],
	[ 'clearcoatMap', false ], [ 'clearcoatRoughnessMap', false ], [ 'clearcoatNormalMap', false ], [ 'sheenRoughnessMap', false ],
	[ 'iridescenceMap', false ], [ 'iridescenceThicknessMap', false ], [ 'specularIntensityMap', false ],
	[ 'diffuseTransmissionColorMap', true ], [ 'diffuseTransmissionMap', false ], [ 'diffuseRoughnessMap', false ],
];

// Scalar slots readable via getMaterialProperty().
const SCALAR_PROPERTY_OFFSETS = {
	ior: M.IOR,
	transmission: M.TRANSMISSION,
	thickness: M.THICKNESS,
	emissiveIntensity: M.EMISSIVE_INTENSITY,
	attenuationDistance: M.ATTENUATION_DISTANCE,
	opacity: M.OPACITY,
	alphaTest: M.ALPHA_TEST,
	metalness: M.METALNESS,
	roughness: M.ROUGHNESS,
	clearcoat: M.CLEARCOAT,
	clearcoatRoughness: M.CLEARCOAT_ROUGHNESS,
	dispersion: M.DISPERSION,
	sheen: M.SHEEN,
	sheenRoughness: M.SHEEN_ROUGHNESS,
	specularIntensity: M.SPECULAR_INTENSITY,
	iridescence: M.IRIDESCENCE,
	iridescenceIOR: M.IRIDESCENCE_IOR,
	iridescenceThicknessMinimum: M.IRIDESCENCE_THICKNESS_RANGE,
	iridescenceThicknessMaximum: M.IRIDESCENCE_THICKNESS_RANGE + 1,
	subsurface: M.SUBSURFACE,
	subsurfaceRadiusScale: M.SUBSURFACE_RADIUS_SCALE,
	subsurfaceAnisotropy: M.SUBSURFACE_ANISOTROPY,
	anisotropy: M.ANISOTROPY,
	anisotropyRotation: M.ANISOTROPY_ROTATION, // radians, unlike the degrees hosts usually show
	diffuseTransmission: M.DIFFUSE_TRANSMISSION,
	diffuseRoughness: M.DIFFUSE_ROUGHNESS,
	bumpDistance: M.BUMP_DISTANCE,
	relativeIOR: M.RELATIVE_IOR,
	metalEdgeTint: M.RELATIVE_IOR,
};

const hasEdgeTint = ( lane ) => lane % 1 > 0.1;

export class MaterialDataManager {

	/**
	 * @param {Object} sdfs - SceneProcessor instance
	 */
	constructor( sdfs ) {

		this.sdfs = sdfs;

		// Material storage buffer
		this.materialStorageAttr = null;
		this.materialStorageNode = null;
		this.materialCount = 0;

		// Consolidated size-bucketed material texture arrays (see SceneProcessor._bucketTextures):
		//   srgbBuckets[K]  — albedo + emissive  (SRGBColorSpace)
		//   linearBuckets[K] — normal/bump/roughness/metalness/displacement
		// Each entry is a DataArrayTexture | null (null = empty bucket).
		this.srgbBuckets = null;
		this.linearBuckets = null;

		// uuid → packed (bucket,layer) index maps for the current scene, handed over by the
		// SceneProcessor that built the buckets. Let runtime material edits (updateMaterial)
		// re-pack a texture's index against the current bucket layout.
		this._srgbTexPacked = null;
		this._linearTexPacked = null;

		/**
		 * Optional callbacks set by the owning stage.
		 * @type {{ onReset?: Function, getTriangleData?: Function, onTriangleDataChanged?: Function }}
		 */
		this.callbacks = {};

		// Per material index: createMaterialObject's sources, and properties a host set since (name → portable value).
		this._sources = [];
		this._hostSet = [];
		// Per material index: its own emitting side, or undefined where emission follows `side`.
		this._emissiveSides = [];

	}

	// ===== STORAGE BUFFER MANAGEMENT =====

	/**
	 * Every colour slot in the material buffer, in floats from the start of a material.
	 *
	 * Tints only — `attenuationColor` and `subsurfaceColor` included, because they multiply
	 * radiance like any other. Scalars and packed flags are deliberately absent: running a
	 * primaries matrix over roughness would be silent and ruinous.
	 */
	static COLOR_OFFSETS = [
		M.COLOR, M.EMISSIVE, M.ATTENUATION_COLOR, M.SHEEN_COLOR, M.SPECULAR_COLOR, M.SUBSURFACE_COLOR,
		M.DIFFUSE_TRANSMISSION_COLOR,
	].filter( o => Number.isInteger( o ) );

	/**
	 * Move every material tint into the working space.
	 *
	 * glTF authors colours against sRGB primaries. If the render is happening in ACEScg, the same
	 * numbers describe a different colour, so a base colour left unconverted is not a grade away
	 * from right — it is a different material. Inert until a working space is adopted.
	 */
	_convertColorsToWorkingSpace( data ) {

		// The same array is handed in again whenever the stage re-initialises, and converting it
		// twice would apply the primaries matrix twice — a colour shift with no error to show for
		// it. Remembered by identity, so a rebuilt buffer converts normally.
		if ( convertedBuffers.has( data ) ) return;
		convertedBuffers.add( data );

		const n = convertLinearTriples( data, M.FLOATS_PER_MATERIAL, MaterialDataManager.COLOR_OFFSETS );
		if ( n ) log.debug( `converted ${n} material colour(s) into ${getWorkingMatrixSpace()}` );

	}

	/** One tint, converted on its way into the buffer. */
	_writeColor( data, index, r, g, b ) {

		const rgb = [ r, g, b ];
		if ( convertLinearTriple( rgb ) ) {

			[ r, g, b ] = rgb;

		}

		data[ index ] = r;
		data[ index + 1 ] = g;
		data[ index + 2 ] = b;

	}

	/**
	 * Sets material data from raw Float32Array via storage buffer.
	 * @param {Float32Array} matImageData
	 * @param {Array<Object>} [sources] - createMaterialObject().sources per material index
	 * @param {Array<number|undefined>} [emissiveSides] - createMaterialObject().emissiveSide per material index
	 */
	setMaterialData( matImageData, sources = [], emissiveSides = [] ) {

		if ( ! matImageData ) return;

		this._convertColorsToWorkingSpace( matImageData );

		const vec4Count = matImageData.length / 4;
		this.materialCount = Math.floor( vec4Count / PIXELS_PER_MATERIAL );

		// The owning stage keeps materials at the front of its scene data buffer, the light data behind them: one
		// binding for both, which the shading kernel's ten could not spare.
		const shared = this.callbacks.adoptMaterials?.( matImageData );
		if ( shared ) {

			this.materialStorageAttr = shared.attr;
			this.materialStorageNode = shared.node;

		} else if ( this.materialStorageNode ) {

			this.materialStorageAttr = new StorageInstancedBufferAttribute( matImageData, 4 );
			this.materialStorageNode.value = this.materialStorageAttr;
			this.materialStorageNode.bufferCount = vec4Count;

		} else {

			this.materialStorageAttr = new StorageInstancedBufferAttribute( matImageData, 4 );
			this.materialStorageNode = storage( this.materialStorageAttr, 'vec4', vec4Count ).toReadOnly();

		}

		this._sources = [ ...sources ];
		this._hostSet = [];
		this._emissiveSides = [ ...emissiveSides ];
		this.callbacks.onMaterialFeaturesChanged?.();
		log.debug( `${fmt.n( this.materialCount )} materials (storage buffer)` );

	}

	/** Sends the materials to the GPU: only their region when the buffer carries the light data too. @private */
	_uploadMaterials() {

		const attr = this.materialStorageAttr;
		if ( this.callbacks.adoptMaterials ) attr.addUpdateRange( 0, this.materialCount * PIXELS_PER_MATERIAL * 4 );
		attr.needsUpdate = true;

	}

	/**
	 * Get the material storage attribute (for dependent stages).
	 * @returns {StorageInstancedBufferAttribute|null}
	 */
	getStorageAttr() {

		return this.materialStorageAttr;

	}

	/**
	 * Get the material storage node (for shader graph).
	 * @returns {import('three/tsl').StorageNode|null}
	 */
	getStorageNode() {

		return this.materialStorageNode;

	}

	// ===== TEXTURE ARRAYS =====

	/**
	 * Bulk-assign material texture array references.
	 * @param {Object} textures
	 */
	setMaterialTextures( textures ) {

		if ( textures.srgbBuckets ) this.srgbBuckets = textures.srgbBuckets;
		if ( textures.linearBuckets ) this.linearBuckets = textures.linearBuckets;

	}

	/**
	 * Receive the scene's uuid→packed texture-index maps (from the SceneProcessor that bucketed).
	 * @param {Map|null} srgb
	 * @param {Map|null} linear
	 */
	setTexturePackMaps( srgb, linear ) {

		this._srgbTexPacked = srgb || null;
		this._linearTexPacked = linear || null;

	}

	/**
	 * Packed (bucket, layer) index for a Three.js texture against the current bucket layout,
	 * or -1 if it isn't bucketed (a genuinely new texture → needs rebuildMaterials).
	 * @param {import('three').Texture|null} texture
	 * @param {boolean} isSrgb - true for albedo/emissive pool, false for the linear pool
	 * @returns {number}
	 */
	getPackedTextureIndex( texture, isSrgb ) {

		if ( ! texture ) return - 1;
		const uuid = texture.source?.uuid ?? texture.uuid;
		const map = isSrgb ? this._srgbTexPacked : this._linearTexPacked;
		const packed = map?.get( uuid );
		return packed === undefined ? - 1 : packed;

	}

	/**
	 * Load consolidated bucket arrays + pack maps from the SceneProcessor.
	 */
	loadTexturesFromSdfs() {

		this.srgbBuckets = this.sdfs.srgbBucketTextures;
		this.linearBuckets = this.sdfs.linearBucketTextures;
		this.setTexturePackMaps( this.sdfs._srgbTexPacked, this.sdfs._linearTexPacked );

	}

	/**
	 * Get the consolidated bucket arrays.
	 * @returns {{ srgbBuckets: Array, linearBuckets: Array }}
	 */
	getTextureArrays() {

		return {
			srgbBuckets: this.srgbBuckets,
			linearBuckets: this.linearBuckets,
		};

	}

	// ===== MATERIAL PROPERTY UPDATES =====

	/**
	 * Read back a scalar material property from the storage buffer — the value the shader
	 * actually uses. Hosts need this because the engine resolves defaults the three.js
	 * material never carries (e.g. IOR on a MeshStandardMaterial), so a UI that falls back
	 * to its own default displays a number the renderer is not using.
	 * @param {number} materialIndex
	 * @param {string} property
	 * @returns {number|undefined} undefined if unavailable or not a scalar slot
	 */
	getMaterialProperty( materialIndex, property ) {

		const data = this.materialStorageAttr?.array;
		if ( ! data ) return undefined;

		const offset = SCALAR_PROPERTY_OFFSETS[ property ];
		if ( offset === undefined ) return undefined;

		const index = materialIndex * M.FLOATS_PER_MATERIAL + offset;
		if ( index >= data.length ) return undefined;
		if ( property === 'metalEdgeTint' ) return hasEdgeTint( data[ index ] ) ? 1 : 0;
		return property === 'relativeIOR' ? Math.floor( data[ index ] ) : data[ index ];

	}

	/**
	 * Which MATERIAL_LAYERS some material uses (its factor above 0): the kernels compile the others out.
	 * @returns {Object<string, boolean>}
	 */
	materialLayers() {

		const layers = Object.fromEntries( MATERIAL_LAYERS.map( ( layer ) => [ layer, false ] ) );
		const data = this.materialStorageAttr?.array;
		if ( ! data ) return layers;
		for ( let i = 0; i < this.materialCount; i ++ ) {

			const base = i * M.FLOATS_PER_MATERIAL;
			for ( const layer of MATERIAL_LAYERS ) if ( data[ base + SCALAR_PROPERTY_OFFSETS[ layer ] ] > 0 ) layers[ layer ] = true;

		}

		return layers;

	}

	/** Whether some coated material has a normal or bump map: only then can its coat lean apart from its base. */
	hasClearcoatNormals() {

		const data = this.materialStorageAttr?.array;
		if ( ! data ) return false;
		for ( let i = 0; i < this.materialCount; i ++ ) {

			const base = i * M.FLOATS_PER_MATERIAL;
			if ( data[ base + M.CLEARCOAT ] > 0 && ( data[ base + M.CLEARCOAT_NORMAL_MAP_INDEX ] >= 0
				|| data[ base + M.NORMAL_MAP_INDEX ] >= 0 || data[ base + M.BUMP_MAP_INDEX ] >= 0 ) ) return true;

		}

		return false;

	}

	/** Whether some material transmits: only then do shadow rays cross glass. */
	hasTransmission() {

		const data = this.materialStorageAttr?.array;
		if ( ! data ) return false;
		for ( let i = 0; i < this.materialCount; i ++ ) if ( data[ i * M.FLOATS_PER_MATERIAL + M.TRANSMISSION ] > 0 ) return true;
		return false;

	}

	/**
	 * What shadow rays meet besides sure blockers (BufferLayout shadowBlockerBits): 0 nothing; 1 alpha-tested surfaces
	 * only, each of which may block; 2 surfaces light always passes (glass, less than opaque). They resolve no more.
	 * @returns {number}
	 */
	seeThroughLevel() {

		if ( ! this.materialStorageAttr?.array ) return 0;
		let level = 0;
		for ( let i = 0; i < this.materialCount; i ++ ) {

			const bits = this._blockerBits( i );
			if ( bits === 0 ) return 2;
			if ( bits === 2 ) level = 1;

		}

		return level;

	}

	/** Whether some emitting material has an emission map: only then does light sampling read it. */
	hasEmissionMaps() {

		const data = this.materialStorageAttr?.array;
		if ( ! data ) return false;
		for ( let i = 0; i < this.materialCount; i ++ ) {

			const base = i * M.FLOATS_PER_MATERIAL;
			if ( data[ base + M.EMISSIVE_MAP_INDEX ] >= 0 && data[ base + M.EMISSIVE_INTENSITY ] > 0 ) return true;

		}

		return false;

	}

	/** Whether some material has a bump map: only then do the kernels read one. */
	hasBumpMaps() {

		const data = this.materialStorageAttr?.array;
		if ( ! data ) return false;
		for ( let i = 0; i < this.materialCount; i ++ ) if ( data[ i * M.FLOATS_PER_MATERIAL + M.BUMP_MAP_INDEX ] >= 0 ) return true;
		return false;

	}

	/** Whether some map clamps, mirrors or is nearest (a code in its transform): only then do the kernels read the codes. */
	hasWrapModes() {

		const data = this.materialStorageAttr?.array;
		if ( ! data ) return false;
		for ( let i = 0; i < this.materialCount; i ++ ) {

			const at = i * M.FLOATS_PER_MATERIAL;
			for ( const offset of Object.values( TRANSFORM_OFFSETS ) ) for ( const code of WRAP_CODE_OFFSETS ) if ( data[ at + offset + code ] !== 0 ) return true;

		}

		return false;

	}

	/** Whether some transmissive or subsurface material has a relative IOR: only then do the kernels read the flag. */
	hasRelativeIOR() {

		const data = this.materialStorageAttr?.array;
		if ( ! data ) return false;
		for ( let i = 0; i < this.materialCount; i ++ ) {

			const at = i * M.FLOATS_PER_MATERIAL;
			if ( data[ at + M.RELATIVE_IOR ] > 0.5 && ( data[ at + M.TRANSMISSION ] > 0 || data[ at + M.SUBSURFACE ] > 0 ) ) return true;

		}

		return false;

	}

	/** Whether some material's specularColor tints its metal's edge. */
	hasMetalEdgeTint() {

		const data = this.materialStorageAttr?.array;
		if ( ! data ) return false;
		for ( let i = 0; i < this.materialCount; i ++ ) if ( hasEdgeTint( data[ i * M.FLOATS_PER_MATERIAL + M.RELATIVE_IOR ] ) ) return true;
		return false;

	}

	/** Whether some material has a transmission map: only then do shadow rays sample one. */
	hasTransmissionMaps() {

		const data = this.materialStorageAttr?.array;
		if ( ! data ) return false;
		for ( let i = 0; i < this.materialCount; i ++ ) if ( data[ i * M.FLOATS_PER_MATERIAL + M.TRANSMISSION_MAP_INDEX ] >= 0 ) return true;
		return false;

	}

	/**
	 * Where a material property's value came from, as a MATERIAL_VALUE_SOURCE. `default` means the
	 * model never said and the engine filled it in.
	 * @param {number} materialIndex
	 * @param {string} property
	 * @returns {string|undefined} undefined for an unknown property or material
	 */
	getMaterialPropertySource( materialIndex, property ) {

		if ( this._hostSet[ materialIndex ]?.has( property ) ) return MATERIAL_VALUE_SOURCE.HOST;
		return this._sources[ materialIndex ]?.[ property ];

	}

	/**
	 * Every property a host set, per material, as portable values (see Portable.js).
	 * @returns {Array<{index: number, props: Object<string, *>}>}
	 */
	serializeHostEdits() {

		const out = [];
		this._hostSet.forEach( ( props, index ) => {

			if ( props?.size ) out.push( { index, props: Object.fromEntries( props ) } );

		} );
		return out;

	}

	/**
	 * Update a single material property in the storage buffer.
	 * @param {number} materialIndex
	 * @param {string} property
	 * @param {*} value
	 * @param {boolean} [host=true] - record it as the host's edit (an animation's value is not)
	 */
	updateMaterialProperty( materialIndex, property, value, host = true ) {

		if ( ! this.materialStorageAttr ) {

			log.warn( 'material storage buffer not available' );
			return;

		}

		const data = this.materialStorageAttr.array;
		const stride = materialIndex * M.FLOATS_PER_MATERIAL;
		if ( UNIT_RANGE_PROPERTIES.has( property ) && typeof value === 'number' ) value = clampUnit( value );

		switch ( property ) {

			case 'color':
				if ( value.r !== undefined ) {

					this._writeColor( data, stride + M.COLOR, value.r, value.g, value.b );

				} else if ( Array.isArray( value ) ) {

					this._writeColor( data, stride + M.COLOR, value[ 0 ], value[ 1 ], value[ 2 ] );

				}

				break;
			case 'metalness': data[ stride + M.METALNESS ] = value; break;
			case 'emissive':
				if ( value.r !== undefined ) {

					this._writeColor( data, stride + M.EMISSIVE, value.r, value.g, value.b );

				} else if ( Array.isArray( value ) ) {

					this._writeColor( data, stride + M.EMISSIVE, value[ 0 ], value[ 1 ], value[ 2 ] );

				}

				break;
			case 'roughness': data[ stride + M.ROUGHNESS ] = value; break;
			case 'ior': data[ stride + M.IOR ] = value; break;
			case 'transmission': data[ stride + M.TRANSMISSION ] = value;
				// Seen from both faces once it transmits, as a load makes it (GeometryExtractor.getMaterialSide). Back at 0
				// it stays so: the side it was authored with is not kept.
				if ( value > 0 && data[ stride + M.SIDE ] !== 2 ) {

					data[ stride + M.SIDE ] = 2;
					this._patchTriangleSideForMaterial( materialIndex, 2 );

				}

				break;
			case 'thickness': data[ stride + M.THICKNESS ] = value; break;
			case 'emissiveIntensity': data[ stride + M.EMISSIVE_INTENSITY ] = value; break;
			case 'attenuationColor':
				if ( value.r !== undefined ) {

					this._writeColor( data, stride + M.ATTENUATION_COLOR, value.r, value.g, value.b );

				} else if ( Array.isArray( value ) ) {

					this._writeColor( data, stride + M.ATTENUATION_COLOR, value[ 0 ], value[ 1 ], value[ 2 ] );

				}

				break;
			case 'attenuationDistance': data[ stride + M.ATTENUATION_DISTANCE ] = normalizeAttenuationDistance( value ); break;
			case 'dispersion': data[ stride + M.DISPERSION ] = value; break;
			case 'sheen': data[ stride + M.SHEEN ] = value; break;
			case 'sheenRoughness': data[ stride + M.SHEEN_ROUGHNESS ] = value; break;
			case 'sheenColor':
				if ( value.r !== undefined ) {

					this._writeColor( data, stride + M.SHEEN_COLOR, value.r, value.g, value.b );

				} else if ( Array.isArray( value ) ) {

					this._writeColor( data, stride + M.SHEEN_COLOR, value[ 0 ], value[ 1 ], value[ 2 ] );

				}

				break;
			case 'specularIntensity': data[ stride + M.SPECULAR_INTENSITY ] = value; break;
			case 'specularColor':
				if ( value.r !== undefined ) {

					this._writeColor( data, stride + M.SPECULAR_COLOR, value.r, value.g, value.b );

				} else if ( Array.isArray( value ) ) {

					this._writeColor( data, stride + M.SPECULAR_COLOR, value[ 0 ], value[ 1 ], value[ 2 ] );

				}

				break;
			case 'iridescence': data[ stride + M.IRIDESCENCE ] = value; break;
			case 'iridescenceIOR': data[ stride + M.IRIDESCENCE_IOR ] = value; break;
			case 'iridescenceThicknessRange':
				if ( Array.isArray( value ) ) {

					data[ stride + M.IRIDESCENCE_THICKNESS_RANGE ] = value[ 0 ];
					data[ stride + M.IRIDESCENCE_THICKNESS_RANGE + 1 ] = value[ 1 ];

				}

				break;
			case 'iridescenceThicknessMinimum': data[ stride + M.IRIDESCENCE_THICKNESS_RANGE ] = value; break;
			case 'iridescenceThicknessMaximum': data[ stride + M.IRIDESCENCE_THICKNESS_RANGE + 1 ] = value; break;
			case 'clearcoat': data[ stride + M.CLEARCOAT ] = value; break;
			case 'clearcoatRoughness': data[ stride + M.CLEARCOAT_ROUGHNESS ] = value; break;
			case 'clearcoatNormalScale': data[ stride + M.CLEARCOAT_NORMAL_SCALE ] = keepGreen( data[ stride + M.CLEARCOAT_NORMAL_SCALE ], value?.x ?? value ); break;
			case 'opacity': data[ stride + M.OPACITY ] = value; break;
			case 'side': data[ stride + M.SIDE ] = value;
				// Side is also mirrored into per-triangle data (NORMAL_C.w) so BVH
				// traversal can do side culling without reading the material buffer.
				this._patchTriangleSideForMaterial( materialIndex, value );
				break;
			case 'transparent': data[ stride + M.TRANSPARENT ] = value; break;
			case 'alphaTest': data[ stride + M.ALPHA_TEST ] = value; break;
			case 'alphaMode': data[ stride + M.ALPHA_MODE ] = value; break;
			case 'depthWrite': data[ stride + M.DEPTH_WRITE ] = value; break;
			case 'normalScale':
				if ( value.x !== undefined || typeof value === 'number' ) data[ stride + M.NORMAL_SCALE ] = keepGreen( data[ stride + M.NORMAL_SCALE ], value.x ?? value );
				break;
			case 'bumpScale': data[ stride + M.BUMP_SCALE ] = value; break;
			case 'bumpDistance': data[ stride + M.BUMP_DISTANCE ] = value; break;
			case 'relativeIOR': data[ stride + M.RELATIVE_IOR ] = packIORFlags( value, hasEdgeTint( data[ stride + M.RELATIVE_IOR ] ) ); break;
			case 'metalEdgeTint': data[ stride + M.RELATIVE_IOR ] = packIORFlags( Math.floor( data[ stride + M.RELATIVE_IOR ] ), value ); break;
			case 'displacementScale': data[ stride + M.DISPLACEMENT_SCALE ] = value; break;
			case 'displacementBias': data[ stride + M.DISPLACEMENT_BIAS ] = value; break;
			case 'subsurface': data[ stride + M.SUBSURFACE ] = value; break;
			case 'subsurfaceRadiusScale': data[ stride + M.SUBSURFACE_RADIUS_SCALE ] = value; break;
			case 'subsurfaceAnisotropy': data[ stride + M.SUBSURFACE_ANISOTROPY ] = value; break;
			case 'anisotropy': data[ stride + M.ANISOTROPY ] = value; break;
			case 'anisotropyRotation': data[ stride + M.ANISOTROPY_ROTATION ] = value; break;
			case 'diffuseTransmission': data[ stride + M.DIFFUSE_TRANSMISSION ] = value; break;
			case 'diffuseRoughness': data[ stride + M.DIFFUSE_ROUGHNESS ] = value; break;
			case 'diffuseTransmissionColor':
				if ( value.r !== undefined ) {

					this._writeColor( data, stride + M.DIFFUSE_TRANSMISSION_COLOR, value.r, value.g, value.b );

				} else if ( Array.isArray( value ) ) {

					this._writeColor( data, stride + M.DIFFUSE_TRANSMISSION_COLOR, value[ 0 ], value[ 1 ], value[ 2 ] );

				}

				break;
			case 'subsurfaceColor':
				if ( value.r !== undefined ) {

					this._writeColor( data, stride + M.SUBSURFACE_COLOR, value.r, value.g, value.b );

				} else if ( Array.isArray( value ) ) {

					this._writeColor( data, stride + M.SUBSURFACE_COLOR, value[ 0 ], value[ 1 ], value[ 2 ] );

				}

				break;
			case 'subsurfaceRadius':
				if ( Array.isArray( value ) ) {

					data[ stride + M.SUBSURFACE_RADIUS ] = value[ 0 ];
					data[ stride + M.SUBSURFACE_RADIUS + 1 ] = value[ 1 ];
					data[ stride + M.SUBSURFACE_RADIUS + 2 ] = value[ 2 ];

				} else if ( value.x !== undefined ) {

					data[ stride + M.SUBSURFACE_RADIUS ] = value.x;
					data[ stride + M.SUBSURFACE_RADIUS + 1 ] = value.y;
					data[ stride + M.SUBSURFACE_RADIUS + 2 ] = value.z;

				}

				break;
			default:
				log.warn( `unknown material property: ${property}` );
				return;

		}

		this._uploadMaterials();
		if ( host ) ( this._hostSet[ materialIndex ] ??= new Map() ).set( property, toPortable( value ) );

		// Recompute triangle-data opaque-blocker flag when any input to it changes.
		if ( BLOCKER_PROPS.has( property ) ) {

			this._recomputeOpaqueBlockerForMaterial( materialIndex );

		}

		// A material layer, and what shadow rays do at a surface light passes, is compiled in only while some material uses it.
		if ( MATERIAL_LAYERS.includes( property ) || BLOCKER_PROPS.has( property ) || property === 'relativeIOR' || property === 'metalEdgeTint' ) this.callbacks.onMaterialFeaturesChanged?.();

		this._notifyReset();

	}

	/**
	 * Bulk-load an entire material object's data into the storage buffer.
	 * @param {number} materialIndex
	 * @param {Object} materialData - a createMaterialObject() result
	 */
	updateMaterialDataFromObject( materialIndex, materialData ) {

		if ( ! this.materialStorageAttr ) {

			log.warn( 'material storage buffer not available' );
			return;

		}

		const data = this.materialStorageAttr.array;
		const base = materialIndex * M.FLOATS_PER_MATERIAL;
		packMaterial( data, base, materialData );

		// packMaterial writes tints as authored; a whole upload is converted in setMaterialData.
		for ( const offset of MaterialDataManager.COLOR_OFFSETS ) {

			this._writeColor( data, base + offset, data[ base + offset ], data[ base + offset + 1 ], data[ base + offset + 2 ] );

		}

		this._sources[ materialIndex ] = materialData.sources;
		this._hostSet[ materialIndex ] = undefined;
		this._emissiveSides[ materialIndex ] = materialData.emissiveSide;

		// Both read back the block, so they must follow the write.
		this._patchTriangleSideForMaterial( materialIndex, data[ base + M.SIDE ] );
		this._recomputeOpaqueBlockerForMaterial( materialIndex );
		this.callbacks.onMaterialFeaturesChanged?.();

		this._uploadMaterials();
		this._notifyReset();

	}

	/**
	 * Convenience wrapper: convert a Three.js Material to data and update storage.
	 * @param {number} materialIndex
	 * @param {import('three').Material} material
	 */
	updateMaterial( materialIndex, material ) {

		const completeMaterialData = this.sdfs.geometryExtractor.createMaterialObject( material );

		// createMaterialObject returns stale per-type indices; re-pack each map to the packed
		// (bucket, layer) index for the CURRENT bucket layout. -1 for a texture not yet bucketed
		// (a genuinely new map → the caller must rebuildMaterials to add it to a bucket array).
		if ( this._srgbTexPacked || this._linearTexPacked ) {

			const textures = resolveMaterialTextures( material );
			for ( const [ key, isSrgb ] of TEXTURE_POOLS ) {

				completeMaterialData[ key ] = this.getPackedTextureIndex( textures[ key ], isSrgb );

			}

		}

		this.updateMaterialDataFromObject( materialIndex, completeMaterialData );

	}

	/**
	 * Update texture transform matrix for a material's texture slot.
	 * @param {number} materialIndex
	 * @param {string} textureName
	 * @param {Array<number>} transformMatrix - 9-element matrix
	 */
	updateTextureTransform( materialIndex, textureName, transformMatrix ) {

		if ( ! this.materialStorageAttr ) {

			log.warn( 'material storage buffer not available' );
			return;

		}

		const data = this.materialStorageAttr.array;
		const stride = materialIndex * M.FLOATS_PER_MATERIAL;

		const offset = TRANSFORM_OFFSETS[ textureName ];
		if ( offset === undefined ) {

			log.warn( `unknown texture name for transform update: ${textureName}` );
			return;

		}

		// 8 floats per slot (matrix elements[0..7]); element[8]=1 is GPU-reconstructed.
		// Writing 9 would clobber the next transform slot's first element. The wrap codes stay.
		for ( let i = 0; i < 8; i ++ ) {

			if ( stride + offset + i < data.length && ! WRAP_CODE_OFFSETS.includes( i ) ) {

				data[ stride + offset + i ] = transformMatrix[ i ];

			}

		}

		this._uploadMaterials();
		this._notifyReset();

	}

	// ===== PRIVATE CALLBACKS =====

	/** @private */
	_notifyReset() {

		if ( this.callbacks.onReset ) {

			this.callbacks.onReset();

		}

	}

	/**
	 * Rewrite the per-triangle `side` flag (NORMAL_C.w) for every triangle whose
	 * materialIndex matches. Linear over triangles because there's no reverse
	 * index — side edits are a rare UI action so the scan cost is acceptable.
	 * @private
	 */
	/**
	 * Re-derive the two shadow-blocker bits for a material from its current buffer
	 * values and patch them on every matching triangle.
	 * @private
	 */
	_recomputeOpaqueBlockerForMaterial( materialIndex ) {

		if ( ! this.materialStorageAttr?.array ) return;
		this._patchTriangleFlagForMaterial( materialIndex, TRI_BLOCKER_SHIFT, 2, this._blockerBits( materialIndex ) );

	}

	/** A material's shadow-blocker bits, from its packed values. @private */
	_blockerBits( materialIndex ) {

		const data = this.materialStorageAttr.array;
		const base = materialIndex * M.FLOATS_PER_MATERIAL;
		return shadowBlockerBits( {
			alphaMode: data[ base + M.ALPHA_MODE ],
			transparent: data[ base + M.TRANSPARENT ],
			transmission: data[ base + M.TRANSMISSION ],
			opacity: data[ base + M.OPACITY ],
		} );

	}

	/**
	 * Generic helper: rewrite `width` bits at `shift` in the flags lane of every triangle
	 * whose materialIndex matches, then fire onTriangleDataChanged.
	 * @private
	 */
	_patchTriangleFlagForMaterial( materialIndex, shift, width, value ) {

		const mask = ( ( ( 1 << width ) - 1 ) << shift ) >>> 0;
		this._patchTriangleBitsForMaterial( materialIndex, mask, ( ( value << shift ) & mask ) >>> 0 );

	}

	/** Sets the `mask` bits of the material's triangles' flags to `bits`, and uploads only their records. @private */
	_patchTriangleBitsForMaterial( materialIndex, mask, bits ) {

		const triInfo = this.callbacks.getTriangleData?.();
		// Chunked past the ~2 GB array cap; a flat array is the single-chunk case.
		const records = triInfo?.records;
		const flat = records ? null : triInfo?.array;
		const triCount = triInfo?.count | 0;
		if ( ( ! flat && ! records ) || triCount === 0 ) return;

		const runs = this._materialRuns( records, flat, triCount ).of( materialIndex );
		const stride = T.FLOATS_PER_TRIANGLE;
		// Only runs whose bits change are uploaded: an animated fade sends its opacity every frame, the bits seldom.
		const changed = [];
		for ( const run of runs ) {

			let moved = false;
			for ( let i = run[ 0 ], end = run[ 0 ] + run[ 1 ]; i < end; i ++ ) {

				const triData = records ? records.chunkFor( i ) : flat;
				const at = ( records ? records.baseOf( i ) : i * stride ) + TRI_FLAGS_OFFSET;
				const next = ( ( triData[ at ] & ~ mask ) | bits ) >>> 0;
				if ( triData[ at ] === next ) continue;
				triData[ at ] = next;
				moved = true;

			}

			if ( moved ) changed.push( run );

		}

		if ( changed.length > 0 ) this.callbacks.onTriangleDataChanged?.( changed );

	}

	/**
	 * Where each material's triangles sit, as runs of records: read once from the flags lane, again only for other
	 * triangle data (an edit rewrites side and shadow bits, never the material index).
	 * @private
	 */
	/** Lets go of the run index, which holds the triangle records it was taken from. */
	releaseRuns() {

		this._runs = null;

	}

	_materialRuns( records, flat, count ) {

		const cached = this._runs;
		if ( cached && cached.records === records && cached.flat === flat && cached.count === count ) return cached;

		const starts = [], counts = [], materials = [];
		const stride = T.FLOATS_PER_TRIANGLE;
		let material = - 1;
		for ( let i = 0; i < count; i ++ ) {

			const triData = records ? records.chunkFor( i ) : flat;
			const m = triData[ ( records ? records.baseOf( i ) : i * stride ) + TRI_FLAGS_OFFSET ] & TRI_MATERIAL_MASK;
			if ( m === material ) {

				counts[ counts.length - 1 ] ++;
				continue;

			}

			material = m;
			starts.push( i );
			counts.push( 1 );
			materials.push( m );

		}

		const byMaterial = new Map();
		for ( let r = 0; r < starts.length; r ++ ) {

			let list = byMaterial.get( materials[ r ] );
			if ( ! list ) byMaterial.set( materials[ r ], list = [] );
			list.push( [ starts[ r ], counts[ r ] ] );

		}

		this._runs = { records, flat, count, of: ( m ) => byMaterial.get( m ) ?? [] };
		return this._runs;

	}

	_patchTriangleSideForMaterial( materialIndex, sideValue ) {

		// Emission follows the surface's side unless the material has its own.
		const emits = this._emissiveSides[ materialIndex ] ?? sideValue;
		this._patchTriangleBitsForMaterial( materialIndex, ( ( 3 << TRI_SIDE_SHIFT ) | ( 3 << TRI_EMIT_SIDE_SHIFT ) ) >>> 0,
			( ( sideValue << TRI_SIDE_SHIFT ) | ( emits << TRI_EMIT_SIDE_SHIFT ) ) >>> 0 );

	}

	// ===== DISPOSAL =====

	dispose() {

		this.materialStorageAttr = null;
		this.materialStorageNode = null;
		this.materialCount = 0;
		this.srgbBuckets = null;
		this.linearBuckets = null;
		this._srgbTexPacked = null;
		this._linearTexPacked = null;
		this._sources = [];
		this._hostSet = [];
		this._emissiveSides = [];

	}

}
