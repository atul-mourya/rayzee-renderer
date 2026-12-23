/**
 * The material block is the contract between the parser and the shader. Every value in it has
 * to be something the model said or MATERIAL_DEFAULTS, never a guess, and the scene upload and
 * a runtime edit have to write the same bytes.
 */
import { describe, it, expect, vi } from 'vitest';
import {
	Color, Texture, MeshStandardMaterial, MeshPhysicalMaterial, MeshBasicMaterial, MeshPhongMaterial, MeshLambertMaterial, MeshToonMaterial, MeshNormalMaterial,
	DataTexture, Mesh, PlaneGeometry, Scene, FrontSide, BackSide, DoubleSide, Vector2,
	RepeatWrapping, ClampToEdgeWrapping, MirroredRepeatWrapping, NearestFilter, LinearFilter,
} from 'three';

vi.mock( 'three/webgpu', () => ( {
	StorageInstancedBufferAttribute: class {

		constructor( array ) {

			this.array = array;

		}

	},
} ) );
vi.mock( 'three/tsl', () => ( { storage: () => ( { toReadOnly() {

	return this;

} } ) } ) );

import { MATERIAL_DEFAULTS } from '@/core/EngineDefaults.js';
import { fromPortable } from '@/core/Portable.js';
import {
	TRIANGLE_DATA_LAYOUT as T, TRI_BLOCKER_SHIFT, TRI_SIDE_SHIFT, TRI_EMIT_SIDE_SHIFT, shadowBlockerBits, MATERIAL_DATA_LAYOUT as M,
} from '@/core/scene/BufferLayout.js';
import { packMaterial, wrapCode, withWrapCodes, isNearest, NEAREST_CODE } from '@/core/materials/MaterialPacking.js';
import { GeometryExtractor, MATERIAL_VALUE_SOURCE } from '@/core/scene/GeometryExtractor.js';
import { TextureCreator } from '@/core/materials/TextureCreator.js';
import { MaterialDataManager, textureTransformSlots } from '@/core/materials/MaterialDataManager.js';
import { ChunkedRecords } from '@/core/memory/ChunkedRecords.js';
import { SceneProcessor } from '@/core/scene/SceneProcessor.js';
import { setWorkingMatrix } from '@/core/color/WorkingMatrix.js';
import { TEXTURE_CONSTANTS } from '@/core/materials/TextureBuckets.js';
import { IssueLog, ISSUE_CODES } from '@/core/EngineIssues.js';

const F = M.FLOATS_PER_MATERIAL;

function packed( mat ) {

	const data = new Float32Array( F ).fill( Number.NaN );
	packMaterial( data, 0, mat );
	return data;

}

/** Every input packMaterial reads, each a distinct value driven by `k`. */
function sentinel( k ) {

	let next = k * 1000;
	const v = () => ( next += 1 );
	const u = () => v() / 10000; // stays inside the [0, 1] the packer clamps weights to
	const rgb = () => [ v(), v(), v() ];
	const matrix = () => Array.from( { length: 9 }, v );
	return {
		ior: v(), transmission: u(), thickness: v(), emissiveIntensity: v(),
		attenuationColor: rgb(), attenuationDistance: v(),
		opacity: u(), side: v(), transparent: v(), alphaTest: v(),
		alphaMode: v(), depthWrite: v(), normalScale: { x: v(), y: v() },
		color: rgb(), metalness: u(), emissive: rgb(), roughness: u(),
		map: v(), normalMap: v(), roughnessMap: v(), metalnessMap: v(), emissiveMap: v(), bumpMap: v(),
		clearcoat: u(), clearcoatRoughness: u(),
		dispersion: v(), sheen: u(), sheenRoughness: u(), sheenColor: rgb(),
		specularIntensity: u(), specularColor: rgb(),
		iridescence: u(), iridescenceIOR: v(), iridescenceThicknessRange: [ v(), v() ],
		bumpScale: v(), bumpDistance: v(), relativeIOR: v(), metalEdgeTint: k % 2 === 1, displacementScale: v(), displacementMap: v(), displacementBias: v(),
		mapMatrix: matrix(), normalMapMatrices: matrix(), roughnessMapMatrices: matrix(), metalnessMapMatrices: matrix(),
		emissiveMapMatrices: matrix(), bumpMapMatrices: matrix(), displacementMapMatrices: matrix(), bumpMapSize: [ v(), v() ],
		subsurfaceColor: rgb(), subsurface: u(), subsurfaceRadius: rgb(), subsurfaceRadiusScale: v(),
		subsurfaceAnisotropy: v(), anisotropy: u(), anisotropyRotation: v(), anisotropyMap: v(),
		transmissionMap: v(), clearcoatMap: v(), clearcoatRoughnessMap: v(), sheenColorMap: v(),
		sheenRoughnessMap: v(), iridescenceMap: v(), iridescenceThicknessMap: v(), specularIntensityMap: v(),
		specularColorMap: v(), diffuseTransmission: u(), diffuseTransmissionColor: rgb(),
		diffuseTransmissionMap: v(), diffuseTransmissionColorMap: v(), diffuseRoughness: u(), diffuseRoughnessMap: v(),
		clearcoatNormalMap: v(), clearcoatNormalScale: { x: v(), y: v() },
	};

}

describe( 'packMaterial', () => {

	it( 'puts each field where the layout says the shader reads it', () => {

		const mat = sentinel( 1 );
		const d = packed( mat );
		const expectAt = ( offset, value ) => expect( d[ offset ] ).toBe( Math.fround( value ) );

		expectAt( M.IOR, mat.ior );
		expectAt( M.EMISSIVE_INTENSITY, mat.emissiveIntensity );
		expectAt( M.ATTENUATION_COLOR + 2, mat.attenuationColor[ 2 ] );
		expectAt( M.ATTENUATION_DISTANCE, mat.attenuationDistance );
		expectAt( M.SIDE, mat.side );
		expectAt( M.NORMAL_SCALE, mat.normalScale.x );
		expectAt( M.DIFFUSE_ROUGHNESS_MAP_INDEX, mat.diffuseRoughnessMap );
		expectAt( M.COLOR, mat.color[ 0 ] );
		expectAt( M.METALNESS, mat.metalness );
		expectAt( M.EMISSIVE + 1, mat.emissive[ 1 ] );
		expectAt( M.ROUGHNESS, mat.roughness );
		expectAt( M.ALBEDO_MAP_INDEX, mat.map );
		expectAt( M.METALNESS_MAP_INDEX, mat.metalnessMap );
		expectAt( M.CLEARCOAT_ROUGHNESS, mat.clearcoatRoughness );
		expectAt( M.SHEEN_ROUGHNESS, mat.sheenRoughness );
		expectAt( M.SHEEN_COLOR + 2, mat.sheenColor[ 2 ] );
		expectAt( M.SPECULAR_INTENSITY, mat.specularIntensity );
		expectAt( M.SPECULAR_COLOR, mat.specularColor[ 0 ] );
		expectAt( M.IRIDESCENCE_THICKNESS_RANGE + 1, mat.iridescenceThicknessRange[ 1 ] );
		expectAt( M.DISPLACEMENT_MAP_INDEX, mat.displacementMap );
		expectAt( M.DISPLACEMENT_BIAS, mat.displacementBias );
		expectAt( M.ALBEDO_TRANSFORM, mat.mapMatrix[ 0 ] );
		expectAt( M.DISPLACEMENT_TRANSFORM + 7, mat.displacementMapMatrices[ 7 ] );
		expectAt( M.BUMP_MAP_WIDTH, mat.bumpMapSize[ 0 ] );
		expectAt( M.BUMP_MAP_HEIGHT, mat.bumpMapSize[ 1 ] );
		expectAt( M.BUMP_DISTANCE, mat.bumpDistance );
		expectAt( M.RELATIVE_IOR, 1.25 ); // both flags
		expectAt( M.SUBSURFACE, mat.subsurface );
		expectAt( M.SUBSURFACE_RADIUS + 2, mat.subsurfaceRadius[ 2 ] );
		expectAt( M.ANISOTROPY_MAP_INDEX, mat.anisotropyMap );
		expectAt( M.SHEEN_COLOR_MAP_INDEX, mat.sheenColorMap );
		expectAt( M.SPECULAR_INTENSITY_MAP_INDEX, mat.specularIntensityMap );
		expectAt( M.SPECULAR_COLOR_MAP_INDEX, mat.specularColorMap );
		expectAt( M.DIFFUSE_TRANSMISSION, mat.diffuseTransmission );
		expectAt( M.DIFFUSE_TRANSMISSION_COLOR + 2, mat.diffuseTransmissionColor[ 2 ] );
		expectAt( M.DIFFUSE_TRANSMISSION_MAP_INDEX, mat.diffuseTransmissionMap );
		expectAt( M.DIFFUSE_TRANSMISSION_COLOR_MAP_INDEX, mat.diffuseTransmissionColorMap );
		expectAt( M.DIFFUSE_ROUGHNESS, mat.diffuseRoughness );
		expectAt( M.CLEARCOAT_NORMAL_MAP_INDEX, mat.clearcoatNormalMap );
		expectAt( M.CLEARCOAT_NORMAL_SCALE, mat.clearcoatNormalScale.x );

	} );

	it( 'writes every float from an input', () => {

		const a = packed( sentinel( 1 ) );
		const b = packed( sentinel( 2 ) );
		for ( let i = 0; i < F; i ++ ) expect( a[ i ], `float ${i} ignores its input` ).not.toBe( b[ i ] );

	} );

	it( 'fills a material that says nothing from MATERIAL_DEFAULTS, with no NaN and identity UV transforms', () => {

		const d = packed( {} );
		expect( d.some( Number.isNaN ) ).toBe( false );

		expect( d[ M.IOR ] ).toBe( MATERIAL_DEFAULTS.ior );
		expect( d[ M.SPECULAR_INTENSITY ] ).toBe( MATERIAL_DEFAULTS.specularIntensity );
		expect( [ ...d.subarray( M.SPECULAR_COLOR, M.SPECULAR_COLOR + 3 ) ] ).toEqual( [ ...MATERIAL_DEFAULTS.specularColor ] );
		expect( d[ M.ROUGHNESS ] ).toBe( MATERIAL_DEFAULTS.roughness );
		expect( d[ M.ATTENUATION_DISTANCE ] ).toBe( 0 );
		expect( d[ M.ALBEDO_MAP_INDEX ] ).toBe( - 1 );
		expect( d[ M.CLEARCOAT_NORMAL_MAP_INDEX ] ).toBe( - 1 );
		expect( d[ M.CLEARCOAT_NORMAL_SCALE ] ).toBe( 1 );
		expect( [ ...d.subarray( M.ALBEDO_TRANSFORM, M.ALBEDO_TRANSFORM + 8 ) ] ).toEqual( [ 1, 0, 0, 0, 1, 0, 0, 0 ] );

	} );

	it( 'clamps weights and roughnesses to [0, 1]', () => {

		// A glTF chrome with clearcoatFactor 4: 1 − clearcoat·E went negative and lit it with negative light.
		const d = packed( { clearcoat: 4, metalness: - 0.5, roughness: 1.5, transmission: 2, opacity: 3, ior: 2.4, emissiveIntensity: 5 } );
		expect( d[ M.CLEARCOAT ] ).toBe( 1 );
		expect( d[ M.METALNESS ] ).toBe( 0 );
		expect( d[ M.ROUGHNESS ] ).toBe( 1 );
		expect( d[ M.TRANSMISSION ] ).toBe( 1 );
		expect( d[ M.OPACITY ] ).toBe( 1 );
		expect( d[ M.IOR ] ).toBe( Math.fround( 2.4 ) );
		expect( d[ M.EMISSIVE_INTENSITY ] ).toBe( 5 );

	} );

	it( 'replaces a non-finite value instead of passing it to the GPU', () => {

		const d = packed( { ior: Number.NaN, roughness: undefined, transparent: true, color: { r: 0.5 } } );
		expect( d[ M.IOR ] ).toBe( MATERIAL_DEFAULTS.ior );
		expect( d[ M.ROUGHNESS ] ).toBe( MATERIAL_DEFAULTS.roughness );
		expect( d[ M.TRANSPARENT ] ).toBe( 1 );
		expect( [ ...d.subarray( M.COLOR, M.COLOR + 3 ) ] ).toEqual( [ 0.5, 1, 1 ] );

	} );

} );

describe( 'MATERIAL_DEFAULTS', () => {

	it( 'matches MeshPhysicalMaterial wherever three.js has the property', () => {

		const physical = new MeshPhysicalMaterial();
		const asArray = v => ( v?.isColor ? [ v.r, v.g, v.b ] : v?.isVector2 ? [ v.x, v.y ] : v );
		const checked = [];

		for ( const [ key, value ] of Object.entries( MATERIAL_DEFAULTS ) ) {

			if ( ! ( key in physical ) || [ 'transparent', 'side', 'depthWrite' ].includes( key ) ) continue;
			expect( asArray( physical[ key ] ), key ).toEqual( Array.isArray( value ) ? [ ...value ] : value );
			checked.push( key );

		}

		expect( checked ).toEqual( expect.arrayContaining( [ 'ior', 'specularIntensity', 'specularColor', 'thickness', 'sheenRoughness' ] ) );

	} );

} );

describe( 'createMaterialObject', () => {

	it( 'gives a glTF metallic-roughness material IOR 1.5 however metallic its factor', () => {

		const extractor = new GeometryExtractor();
		const mat = extractor.createMaterialObject( new MeshStandardMaterial( { metalness: 1, roughness: 1 } ) );

		expect( mat.ior ).toBe( 1.5 );
		expect( mat.sources.ior ).toBe( MATERIAL_VALUE_SOURCE.DEFAULT );
		expect( mat.sources.metalness ).toBe( MATERIAL_VALUE_SOURCE.MATERIAL );

	} );

	it( 'keeps an IOR the material carries', () => {

		const mat = new GeometryExtractor().createMaterialObject( new MeshPhysicalMaterial( { ior: 2, metalness: 1 } ) );
		expect( mat.ior ).toBe( 2 );
		expect( mat.sources.ior ).toBe( MATERIAL_VALUE_SOURCE.MATERIAL );

	} );

	it( 'shows an unlit texture as emission rather than lit colour plus a flat glow', () => {

		const extractor = new GeometryExtractor();
		const texture = new Texture();
		const tint = new Color( 0.5, 0.25, 1 );
		const mat = extractor.createMaterialObject( new MeshBasicMaterial( { color: tint, map: texture } ) );

		expect( [ mat.color.r, mat.color.g, mat.color.b ] ).toEqual( [ 0, 0, 0 ] );
		expect( mat.emissive.equals( tint ) ).toBe( true );
		expect( extractor.emissiveMaps[ mat.emissiveMap ] ).toBe( texture );
		expect( extractor.maps[ mat.map ] ).toBe( texture );
		expect( mat.specularIntensity ).toBe( 0 );
		expect( mat.sources.color ).toBe( MATERIAL_VALUE_SOURCE.MAPPED );

	} );

	it( 'leaves an untextured unlit material with no emission map', () => {

		const mat = new GeometryExtractor().createMaterialObject( new MeshBasicMaterial( { color: 0xff0000 } ) );
		expect( mat.emissiveMap ).toBe( - 1 );
		expect( mat.emissive.r ).toBe( 1 );

	} );

	it( 'gives the coat its normal map, sharing the base normal map\'s transform or bringing its own', () => {

		const coatOnly = new Texture();
		coatOnly.repeat.set( 4, 4 );
		const extractor = new GeometryExtractor();
		const own = extractor.createMaterialObject( new MeshPhysicalMaterial( {
			clearcoat: 1, clearcoatNormalMap: coatOnly, clearcoatNormalScale: { x: 0.5, y: 0.5 },
		} ) );
		expect( extractor.clearcoatNormalMaps[ own.clearcoatNormalMap ] ).toBe( coatOnly );
		expect( own.clearcoatNormalScale.x ).toBe( 0.5 );
		expect( own.normalMapMatrices[ 0 ] ).toBe( 4 );

		const base = new Texture();
		const shared = extractor.createMaterialObject( new MeshPhysicalMaterial( { normalMap: base, clearcoat: 1, clearcoatNormalMap: coatOnly } ) );
		expect( shared.normalMapMatrices[ 0 ] ).toBe( 1 );

	} );

	it( 'reads a bottom-up normal map\'s green as three.js does, a top-down (glTF) one\'s as before', () => {

		const extractor = new GeometryExtractor();
		const scales = ( params ) => {

			const data = packed( extractor.createMaterialObject( new MeshPhysicalMaterial( params ) ) );
			return [ data[ M.NORMAL_SCALE ], data[ M.CLEARCOAT_NORMAL_SCALE ] ];

		};

		const bottomUp = new Texture();
		const topDown = Object.assign( new Texture(), { flipY: false } );
		const coat = ( map ) => ( { clearcoat: 1, clearcoatNormalMap: map, clearcoatNormalScale: new Vector2( 2, 2 ) } );

		// The shader takes a negative scale as green along +dP/dv.
		expect( scales( { normalMap: bottomUp, normalScale: new Vector2( 0.5, 0.5 ), ...coat( bottomUp ) } ) ).toEqual( [ - 0.5, - 2 ] );
		// three flips that with a negative y.
		expect( scales( { normalMap: bottomUp, normalScale: new Vector2( 0.5, - 0.5 ) } )[ 0 ] ).toBe( 0.5 );
		// GLTFLoader's negative y (no tangents) or positive one (tangents): the scale's x either way.
		expect( scales( { normalMap: topDown, normalScale: new Vector2( 0.5, - 0.5 ), ...coat( topDown ) } ) ).toEqual( [ 0.5, 2 ] );
		expect( scales( { normalMap: topDown, normalScale: new Vector2( 0.5, 0.5 ) } )[ 0 ] ).toBe( 0.5 );

	} );

	it( 'carries Phong specular strength once, not squared through the colour too', () => {

		const extractor = new GeometryExtractor();
		const phong = ( specular ) => extractor.createMaterialObject( new MeshPhongMaterial( { specular } ) );

		const white = phong( new Color( 1, 1, 1 ) );
		expect( white.specularIntensity ).toBe( 1 );
		expect( white.specularColor.toArray() ).toEqual( [ 1, 1, 1 ] );

		const grey = phong( new Color( 0.25, 0.25, 0.25 ) );
		expect( grey.specularIntensity ).toBeCloseTo( 0.5, 6 );
		expect( grey.specularColor.toArray() ).toEqual( [ 1, 1, 1 ] );

		const tinted = phong( new Color( 0.5, 0.25, 0 ) );
		expect( tinted.specularColor.toArray() ).toEqual( [ 1, 0.5, 0 ] );

	} );

	// An MTL's Ns, an FBX's Shininess: 0 is the widest lobe, not unset.
	it( 'turns Phong shininess into roughness, 0 the roughest', () => {

		const extractor = new GeometryExtractor();
		const roughness = ( shininess ) => extractor.createMaterialObject( new MeshPhongMaterial( { shininess } ) ).roughness;
		expect( roughness( 0 ) ).toBe( 1 );
		expect( roughness( 30 ) ).toBeCloseTo( 0.5, 6 );
		expect( extractor.createMaterialObject( new MeshPhongMaterial() ).roughness ).toBeCloseTo( 0.5, 6 );
		expect( roughness( NaN ) ).toBeCloseTo( 0.5, 6 ); // MTLLoader's parseFloat of a broken Ns

	} );

	// Where each highlight falls to half its peak: three's Blinn–Phong (N·H)^n against the GGX lobe of the roughness.
	it( 'gives a Phong material a highlight about as wide as three.js draws it', () => {

		const extractor = new GeometryExtractor();
		const halfMax = ( falloff ) => {

			let lo = 0, hi = Math.PI / 2;
			for ( let i = 0; i < 60; i ++ ) {

				const mid = ( lo + hi ) / 2;
				if ( falloff( mid ) > 0.5 ) lo = mid;
				else hi = mid;

			}

			return lo;

		};

		for ( const shininess of [ 1, 5, 10, 30, 100, 250, 1000 ] ) {

			const a = extractor.createMaterialObject( new MeshPhongMaterial( { shininess } ) ).roughness ** 2;
			const phong = halfMax( t => Math.cos( t ) ** shininess );
			const ggx = halfMax( t => a ** 4 / ( Math.cos( t ) ** 4 * ( a * a + Math.tan( t ) ** 2 ) ** 2 ) );
			expect( ggx / phong, `Ns ${shininess}` ).toBeGreaterThan( 0.74 );
			expect( ggx / phong, `Ns ${shininess}` ).toBeLessThan( 1.1 );

		}

	} );

	it( 'maps Lambert to plain diffuse, Toon to rough, and an unknown kind to the defaults', () => {

		const extractor = new GeometryExtractor();
		const made = ( material ) => {

			const m = extractor.createMaterialObject( material );
			return [ m.roughness, m.metalness, m.specularIntensity ];

		};

		expect( made( new MeshLambertMaterial( { color: 0x336699 } ) ) ).toEqual( [ 1, 0, 0 ] );
		expect( made( new MeshToonMaterial() ) ).toEqual( [ 0.9, 0, MATERIAL_DEFAULTS.specularIntensity ] );
		expect( made( new MeshNormalMaterial() ) ).toEqual( [ MATERIAL_DEFAULTS.roughness, MATERIAL_DEFAULTS.metalness, MATERIAL_DEFAULTS.specularIntensity ] );
		expect( [ new MeshLambertMaterial(), new MeshToonMaterial(), new MeshNormalMaterial() ].map( m => extractor.getMaterialType( m ) ) ).toEqual( [ 'lambert', 'toon', 'unknown' ] );

	} );

	it( 'keeps the first textures of a map type past the limit, drops the rest once, and says so', () => {

		const issues = new IssueLog();
		const extractor = new GeometryExtractor( { issues } );
		const maps = [];
		const texture = ( i ) => Object.assign( new Texture(), { name: `t${i}` } );
		const all = Array.from( { length: TEXTURE_CONSTANTS.MAX_TEXTURES_LIMIT + 3 }, ( _, i ) => texture( i ) );
		const indices = all.map( t => extractor.processTexture( t, maps ) );

		expect( maps ).toHaveLength( TEXTURE_CONSTANTS.MAX_TEXTURES_LIMIT );
		expect( indices.slice( 0, 3 ) ).toEqual( [ 0, 1, 2 ] );
		expect( indices.slice( - 3 ) ).toEqual( [ - 1, - 1, - 1 ] );
		expect( extractor.processTexture( all[ 1 ], maps ) ).toBe( 1 );
		expect( issues.list.filter( i => i.code === ISSUE_CODES.TEXTURE_LIMIT_EXCEEDED ).map( i => i.detail ) )
			.toEqual( [ { limit: TEXTURE_CONSTANTS.MAX_TEXTURES_LIMIT, firstDropped: `t${TEXTURE_CONSTANTS.MAX_TEXTURES_LIMIT}` } ] );

	} );

	it( 'reads the thin-film thickness from its two numbers, never three\'s deprecated range getter', () => {

		const getter = vi.spyOn( MeshPhysicalMaterial.prototype, 'iridescenceThicknessRange', 'get' );
		const material = new MeshPhysicalMaterial( { iridescence: 1, iridescenceThicknessMinimum: 50, iridescenceThicknessMaximum: 600 } );

		expect( new GeometryExtractor().createMaterialObject( material ).iridescenceThicknessRange ).toEqual( [ 50, 600 ] );
		expect( getter ).not.toHaveBeenCalled();
		getter.mockRestore();

	} );

} );

describe( 'MaterialDataManager', () => {

	function managerWith( extractor, triangleFlags ) {

		const manager = new MaterialDataManager( { geometryExtractor: extractor } );
		manager.setMaterialData( new Float32Array( F ) );
		if ( triangleFlags ) manager.callbacks.getTriangleData = () => ( { array: triangleFlags, count: 1 } );
		return manager;

	}

	it( 'writes the same block on an edit as the scene upload does', () => {

		const extractor = new GeometryExtractor();
		const material = new MeshPhysicalMaterial( {
			color: 0x336699, roughness: 0.4, metalness: 0.3, ior: 1.7, sheen: 0.5, clearcoat: 0.2,
			transmission: 0.1, attenuationDistance: 2, specularIntensity: 0.8,
		} );

		const upload = new TextureCreator().createMaterialRawData( [ extractor.createMaterialObject( material ) ] );
		const manager = managerWith( extractor );
		manager.updateMaterial( 0, material );

		expect( [ ...manager.materialStorageAttr.array ] ).toEqual( [ ...upload ] );

	} );

	it( 'moves an edited material into the working space exactly once, as an upload does', () => {

		setWorkingMatrix( [ 0.6, 0.3, 0.1, 0.05, 0.9, 0.05, 0.02, 0.1, 0.88 ], 'test' );
		try {

			const extractor = new GeometryExtractor();
			const material = new MeshPhysicalMaterial( {
				color: 0x336699, emissive: 0x112233, sheen: 1, sheenColor: 0x445566,
				specularColor: 0xaabbcc, attenuationColor: 0x884422,
			} );

			const loaded = managerWith( extractor );
			loaded.setMaterialData( new TextureCreator().createMaterialRawData( [ extractor.createMaterialObject( material ) ] ) );
			const edited = managerWith( extractor );
			edited.updateMaterial( 0, material );

			expect( [ ...edited.materialStorageAttr.array ] ).toEqual( [ ...loaded.materialStorageAttr.array ] );
			expect( edited.materialStorageAttr.array[ M.COLOR ] ).not.toBeCloseTo( new Color( 0x336699 ).r, 4 );

		} finally {

			setWorkingMatrix( null );

		}

	} );

	it( 'records a bump map\'s own size, through a replaced material and a texture transform edit', () => {

		const extractor = new GeometryExtractor();
		const material = new MeshPhysicalMaterial( { bumpMap: new DataTexture( new Uint8Array( 512 * 256 * 4 ), 512, 256 ) } );
		expect( extractor.createMaterialObject( material ).bumpMapSize ).toEqual( [ 512, 256 ] );
		expect( extractor.createMaterialObject( new MeshPhysicalMaterial() ).bumpMapSize ).toBeNull();

		const manager = managerWith( extractor );
		manager.updateMaterial( 0, material );
		const data = manager.materialStorageAttr.array;
		manager.updateTextureTransform( 0, 'bumpMap', [ 2, 0, 0, 0, 2, 0, 0.5, 0.5 ] );
		expect( [ data[ M.BUMP_MAP_WIDTH ], data[ M.BUMP_MAP_HEIGHT ] ] ).toEqual( [ 512, 256 ] );
		expect( data[ M.BUMP_TRANSFORM ] ).toBe( 2 );

	} );

	it( 'packs each map\'s wrap mode beside its transform, and keeps it through a transform edit', () => {

		const wrapped = ( s, t ) => Object.assign( new DataTexture( new Uint8Array( 64 ), 4, 4 ), { wrapS: s, wrapT: t } );
		const map = wrapped( ClampToEdgeWrapping, MirroredRepeatWrapping );
		const material = new MeshPhysicalMaterial( { map, normalMap: wrapped( RepeatWrapping, RepeatWrapping ) } );
		const extractor = new GeometryExtractor();
		const packed = extractor.createMaterialObject( material );
		expect( [ packed.mapMatrix[ 2 ], packed.mapMatrix[ 5 ] ] ).toEqual( [ 1, 2 ] );
		expect( [ packed.normalMapMatrices[ 2 ], packed.normalMapMatrices[ 5 ] ] ).toEqual( [ 0, 0 ] );
		expect( map.matrix.elements[ 2 ] ).toBe( 0 );

		const manager = managerWith( extractor );
		manager.updateMaterial( 0, material );
		const data = manager.materialStorageAttr.array;
		expect( [ data[ M.ALBEDO_TRANSFORM + 2 ], data[ M.ALBEDO_TRANSFORM + 5 ] ] ).toEqual( [ 1, 2 ] );
		expect( manager.hasWrapModes() ).toBe( true );

		manager.updateTextureTransform( 0, 'map', [ 2, 0, 0, 0, 2, 0, 0.5, 0.5 ] );
		expect( data[ M.ALBEDO_TRANSFORM ] ).toBe( 2 );
		expect( data[ M.ALBEDO_TRANSFORM + 6 ] ).toBe( 0.5 );
		expect( [ data[ M.ALBEDO_TRANSFORM + 2 ], data[ M.ALBEDO_TRANSFORM + 5 ] ] ).toEqual( [ 1, 2 ] );

		manager.updateMaterial( 0, new MeshPhysicalMaterial( { map: wrapped( RepeatWrapping, RepeatWrapping ) } ) );
		expect( manager.hasWrapModes() ).toBe( false );
		manager.updateMaterial( 0, new MeshPhysicalMaterial() );
		expect( manager.hasWrapModes() ).toBe( false );

	} );

	it( 'adds the nearest code to s for a nearest image map, not for a DataTexture\'s default', () => {

		const image = Object.assign( new Texture( { width: 4, height: 4 } ), { magFilter: NearestFilter, wrapS: ClampToEdgeWrapping } );
		expect( isNearest( image ) ).toBe( true );
		expect( withWrapCodes( [ 1, 0, 0, 0, 1, 0, 0, 0, 1 ], image ).slice( 2, 6 ) ).toEqual( [ 1 + NEAREST_CODE, 0, 1, 1 ] );
		expect( isNearest( Object.assign( new Texture(), { magFilter: LinearFilter } ) ) ).toBe( false );

		// three's DataTexture starts nearest: data, not pixel art. A decoded image (Node's decoder) keeps its filter.
		const data = new DataTexture( new Uint8Array( 64 ), 4, 4 );
		expect( data.magFilter ).toBe( NearestFilter );
		expect( isNearest( data ) ).toBe( false );
		data.userData.__rayzeeImage = true;
		expect( isNearest( data ) ).toBe( true );

		const extractor = new GeometryExtractor();
		const packed = extractor.createMaterialObject( new MeshStandardMaterial( { map: image } ) );
		expect( packed.mapMatrix[ 2 ] ).toBe( 1 + NEAREST_CODE );

	} );

	it( 'codes three.js wrap modes as the shaders read them', () => {

		expect( [ RepeatWrapping, ClampToEdgeWrapping, MirroredRepeatWrapping, undefined ].map( wrapCode ) ).toEqual( [ 0, 1, 2, 0 ] );
		const elements = [ 1, 0, 0, 0, 1, 0, 0.25, 0.5, 1 ];
		expect( withWrapCodes( elements, { wrapS: MirroredRepeatWrapping, wrapT: ClampToEdgeWrapping } ) ).toEqual( [ 1, 0, 2, 0, 1, 1, 0.25, 0.5, 1 ] );
		expect( elements[ 2 ] ).toBe( 0 );

	} );

	it( 'clamps a weight edited on its own, as the upload does', () => {

		const manager = managerWith( new GeometryExtractor() );
		manager.updateMaterialProperty( 0, 'clearcoat', 4 );
		manager.updateMaterialProperty( 0, 'sheen', - 1 );
		manager.updateMaterialProperty( 0, 'ior', 3 );

		const data = manager.materialStorageAttr.array;
		expect( data[ M.CLEARCOAT ] ).toBe( 1 );
		expect( data[ M.SHEEN ] ).toBe( 0 );
		expect( data[ M.IOR ] ).toBe( 3 );

	} );

	// A value away from the default for every property an edit takes, in the form a host hands it.
	const editValues = () => ( {
		color: new Color( 0.2, 0.4, 0.6 ), emissive: new Color( 0.3, 0.1, 0.05 ), attenuationColor: new Color( 0.8, 0.5, 0.2 ),
		sheenColor: new Color( 0.4, 0.3, 0.2 ), specularColor: new Color( 0.9, 0.7, 0.5 ),
		diffuseTransmissionColor: new Color( 0.2, 0.6, 0.3 ), subsurfaceColor: new Color( 0.9, 0.4, 0.3 ),
		metalness: 0.3, roughness: 0.4, ior: 1.7, transmission: 0.5, thickness: 0.2, emissiveIntensity: 3,
		attenuationDistance: 2, dispersion: 0.2, sheen: 0.6, sheenRoughness: 0.3, specularIntensity: 0.7, iridescence: 0.5,
		iridescenceIOR: 1.6, iridescenceThicknessRange: [ 120, 380 ], clearcoat: 0.4, clearcoatRoughness: 0.2,
		clearcoatNormalScale: new Vector2( 0.5, 0.5 ), opacity: 0.6, side: DoubleSide, transparent: true, alphaTest: 0.3,
		depthWrite: false, normalScale: new Vector2( 0.5, - 0.5 ), bumpScale: 0.4, bumpDistance: 0.02, relativeIOR: true, metalEdgeTint: true,
		displacementScale: 0.3, displacementBias: 0.1, subsurface: 0.5, subsurfaceRadius: [ 0.5, 0.25, 0.125 ],
		subsurfaceRadiusScale: 0.3, subsurfaceAnisotropy: 0.2, anisotropy: 0.4, anisotropyRotation: 0.7,
		diffuseTransmission: 0.3, diffuseRoughness: 0.4,
	} );

	it( 'keeps a relative IOR and a metal edge tint apart in the lane they share', () => {

		const manager = managerWith( new GeometryExtractor() );
		manager.updateMaterial( 0, Object.assign( new MeshPhysicalMaterial( { transmission: 1 } ), { relativeIOR: true } ) );
		const both = () => [ manager.getMaterialProperty( 0, 'relativeIOR' ), manager.getMaterialProperty( 0, 'metalEdgeTint' ), manager.hasRelativeIOR(), manager.hasMetalEdgeTint() ];
		expect( both() ).toEqual( [ 1, 0, true, false ] );
		manager.updateMaterialProperty( 0, 'metalEdgeTint', true );
		expect( both() ).toEqual( [ 1, 1, true, true ] );
		manager.updateMaterialProperty( 0, 'relativeIOR', false );
		expect( both() ).toEqual( [ 0, 1, false, true ] );
		manager.updateMaterialProperty( 0, 'metalEdgeTint', false );
		expect( both() ).toEqual( [ 0, 0, false, false ] );

	} );

	it( 'writes each property edited on its own as a load of a material with it does', () => {

		const values = editValues();
		const differing = [];
		for ( const [ key, value ] of Object.entries( values ) ) {

			const edited = managerWith( new GeometryExtractor() );
			edited.updateMaterial( 0, new MeshPhysicalMaterial() );
			edited.updateMaterialProperty( 0, key, value );
			const loaded = managerWith( new GeometryExtractor() );
			loaded.updateMaterial( 0, Object.assign( new MeshPhysicalMaterial(), { [ key ]: value } ) );
			const a = edited.materialStorageAttr.array, b = loaded.materialStorageAttr.array;
			const slots = [];
			// A load derives the alpha mode from the alpha inputs; an edit leaves it to the host, which sets it after
			// them (the app's syncAlphaMode).
			const derived = [ 'alphaTest', 'transparent', 'opacity' ].includes( key ) ? M.ALPHA_MODE : - 1;
			for ( let i = 0; i < a.length; i ++ ) if ( i !== derived && ! Object.is( a[ i ], b[ i ] ) ) slots.push( `${i}: ${a[ i ]} ≠ ${b[ i ]}` );
			if ( slots.length ) differing.push( `${key} (${slots.join( ', ' )})` );

		}

		expect( differing ).toEqual( [] );

	} );

	it( 'keeps which way a normal map\'s green runs through scale edits, zero included', () => {

		const manager = managerWith( new GeometryExtractor() );
		manager.updateMaterial( 0, new MeshPhysicalMaterial( { normalMap: new Texture() } ) );
		const scale = ( value ) => {

			manager.updateMaterialProperty( 0, 'normalScale', value );
			return manager.materialStorageAttr.array[ M.NORMAL_SCALE ];

		};

		expect( scale( 0.25 ) ).toBe( - 0.25 );
		expect( scale( new Vector2( 0, 0 ) ) ).toBe( - 0 );
		expect( scale( 2 ) ).toBe( - 2 );

	} );

	it( 'edits the thin-film thickness by three\'s names as well as by the range', () => {

		const manager = managerWith( new GeometryExtractor() );
		manager.updateMaterialProperty( 0, 'iridescenceThicknessRange', [ 100, 400 ] );
		manager.updateMaterialProperty( 0, 'iridescenceThicknessMinimum', 50 );
		manager.updateMaterialProperty( 0, 'iridescenceThicknessMaximum', 600 );

		const data = manager.materialStorageAttr.array;
		expect( [ data[ M.IRIDESCENCE_THICKNESS_RANGE ], data[ M.IRIDESCENCE_THICKNESS_RANGE + 1 ] ] ).toEqual( [ 50, 600 ] );
		expect( manager.getMaterialProperty( 0, 'iridescenceThicknessMaximum' ) ).toBe( 600 );

	} );

	it( 'replays every edit a session saved to the same material bytes', () => {

		const edited = managerWith( new GeometryExtractor() );
		edited.updateMaterial( 0, new MeshPhysicalMaterial() );
		for ( const [ key, value ] of Object.entries( editValues() ) ) edited.updateMaterialProperty( 0, key, value );

		// As SceneState stores them (JSON) and replays them (fromPortable, then the edit).
		const saved = JSON.parse( JSON.stringify( edited.serializeHostEdits() ) );
		expect( saved.map( ( e ) => e.index ) ).toEqual( [ 0 ] );
		expect( Object.keys( saved[ 0 ].props ).sort() ).toEqual( Object.keys( editValues() ).sort() );
		const restored = managerWith( new GeometryExtractor() );
		restored.updateMaterial( 0, new MeshPhysicalMaterial() );
		for ( const [ key, portable ] of Object.entries( saved[ 0 ].props ) ) restored.updateMaterialProperty( 0, key, fromPortable( portable ) );

		const a = edited.materialStorageAttr.array, b = restored.materialStorageAttr.array;
		const slots = [];
		for ( let i = 0; i < a.length; i ++ ) if ( ! Object.is( a[ i ], b[ i ] ) ) slots.push( `${i}: ${a[ i ]} ≠ ${b[ i ]}` );
		expect( slots ).toEqual( [] );

	} );

	it( 'shows a material from both faces once an edit makes it transmit, as a load does', () => {

		const flags = new Uint32Array( T.FLOATS_PER_TRIANGLE );
		const manager = managerWith( new GeometryExtractor(), flags );
		manager.updateMaterial( 0, new MeshPhysicalMaterial() );
		const side = () => [ manager.materialStorageAttr.array[ M.SIDE ], ( flags[ T.MATERIAL_FLAGS_OFFSET ] >>> TRI_SIDE_SHIFT ) & 3 ];
		expect( side() ).toEqual( [ 0, 0 ] );
		manager.updateMaterialProperty( 0, 'transmission', 0.5 );
		expect( side() ).toEqual( [ 2, 2 ] );
		manager.updateMaterialProperty( 0, 'transmission', 0 );
		expect( side() ).toEqual( [ 2, 2 ] );

	} );

	it( 'patches and uploads only the edited material\'s triangles, finding them once', () => {

		// Three materials in runs across chunks of 4 records: 0 0 1 1 1 2 | 2 0 1 …
		const layout = [ 0, 0, 1, 1, 1, 2, 2, 0, 1, 1, 2, 0, 0, 0, 1, 2 ];
		const records = new ChunkedRecords( layout.length, T.FLOATS_PER_TRIANGLE, Uint32Array, 4 * T.FLOATS_PER_TRIANGLE * 4 );
		layout.forEach( ( m, i ) => ( records.chunkFor( i )[ records.baseOf( i ) + T.MATERIAL_FLAGS_OFFSET ] = m ) );
		const manager = managerWith( new GeometryExtractor() );
		manager.setMaterialData( new Float32Array( F * 3 ) );
		manager.callbacks.getTriangleData = () => ( { records, count: layout.length } );
		const uploads = [];
		manager.callbacks.onTriangleDataChanged = ( runs ) => uploads.push( runs );
		const reads = vi.spyOn( records, 'chunkFor' );

		const side = ( i ) => ( records.chunkFor( i )[ records.baseOf( i ) + T.MATERIAL_FLAGS_OFFSET ] >>> TRI_SIDE_SHIFT ) & 3;
		manager.updateMaterialProperty( 1, 'side', DoubleSide );
		expect( layout.map( ( m, i ) => side( i ) ) ).toEqual( layout.map( ( m ) => ( m === 1 ? 2 : 0 ) ) );
		expect( uploads ).toEqual( [[[ 2, 3 ], [ 8, 2 ], [ 14, 1 ]]] );

		reads.mockClear();
		manager.updateMaterialProperty( 2, 'side', DoubleSide );
		expect( reads ).toHaveBeenCalledTimes( 4 );
		expect( uploads[ 1 ] ).toEqual( [[ 5, 2 ], [ 10, 1 ], [ 15, 1 ]] );
		expect( layout.map( ( m, i ) => side( i ) ) ).toEqual( layout.map( ( m ) => ( m === 0 ? 0 : 2 ) ) );

		// The same bits again (an animated opacity sends a value every frame): nothing rewritten, nothing uploaded.
		manager.updateMaterialProperty( 2, 'side', DoubleSide );
		expect( uploads ).toHaveLength( 2 );
		manager.updateMaterialProperty( 2, 'opacity', 0.9 );
		const sent = uploads.length;
		manager.updateMaterialProperty( 2, 'opacity', 0.8 );
		expect( uploads ).toHaveLength( sent );

	} );

	it( 'derives the shadow-blocker bits from the alpha mode it just wrote', () => {

		const flags = new Uint32Array( T.FLOATS_PER_TRIANGLE );
		const manager = managerWith( new GeometryExtractor(), flags );
		manager.updateMaterial( 0, new MeshStandardMaterial( { alphaTest: 0.5 } ) );

		const bits = ( flags[ T.MATERIAL_FLAGS_OFFSET ] >>> TRI_BLOCKER_SHIFT ) & 3;
		expect( bits ).toBe( shadowBlockerBits( { alphaMode: 1, transparent: 0, transmission: 0, opacity: 1 } ) );

	} );

	it( 'moves emission with the side, unless the material emits from a side of its own', () => {

		const flags = new Uint32Array( T.FLOATS_PER_TRIANGLE );
		const manager = managerWith( new GeometryExtractor(), flags );
		const sides = () => [ TRI_SIDE_SHIFT, TRI_EMIT_SIDE_SHIFT ].map( ( shift ) => ( flags[ T.MATERIAL_FLAGS_OFFSET ] >>> shift ) & 3 );

		manager.updateMaterial( 0, new MeshStandardMaterial( { side: FrontSide } ) );
		expect( sides() ).toEqual( [ 0, 0 ] );
		manager.updateMaterialProperty( 0, 'side', DoubleSide );
		expect( sides() ).toEqual( [ 2, 2 ] );

		// A one-sided light that is a surface on both faces (pbrt's).
		manager.updateMaterial( 0, Object.assign( new MeshStandardMaterial( { side: DoubleSide } ), { emissiveSide: FrontSide } ) );
		expect( sides() ).toEqual( [ 2, 0 ] );
		manager.updateMaterialProperty( 0, 'side', BackSide );
		expect( sides() ).toEqual( [ 1, 0 ] );

		// A whole upload hands the materials' own sides over too.
		const extractor = new GeometryExtractor();
		const loaded = [ extractor.createMaterialObject( Object.assign( new MeshStandardMaterial(), { emissiveSide: BackSide } ) ) ];
		manager.setMaterialData( new TextureCreator().createMaterialRawData( loaded ), loaded.map( m => m.sources ), loaded.map( m => m.emissiveSide ) );
		manager.updateMaterialProperty( 0, 'side', DoubleSide );
		expect( sides() ).toEqual( [ 2, 1 ] );

	} );

	it( 'reports where each value came from, and a host edit as host', () => {

		const manager = managerWith( new GeometryExtractor() );
		manager.updateMaterial( 0, new MeshStandardMaterial( { metalness: 1 } ) );

		expect( manager.getMaterialPropertySource( 0, 'ior' ) ).toBe( MATERIAL_VALUE_SOURCE.DEFAULT );
		expect( manager.getMaterialPropertySource( 0, 'metalness' ) ).toBe( MATERIAL_VALUE_SOURCE.MATERIAL );

		// An animation's value is written but is not the host's edit, nor saved as one.
		manager.updateMaterialProperty( 0, 'metalness', 0.5, false );
		expect( manager.getMaterialProperty( 0, 'metalness' ) ).toBe( 0.5 );
		expect( manager.getMaterialPropertySource( 0, 'metalness' ) ).toBe( MATERIAL_VALUE_SOURCE.MATERIAL );
		expect( manager.serializeHostEdits() ).toEqual( [] );

		manager.updateMaterialProperty( 0, 'ior', 1.33 );
		expect( manager.getMaterialPropertySource( 0, 'ior' ) ).toBe( MATERIAL_VALUE_SOURCE.HOST );

		manager.updateMaterial( 0, new MeshStandardMaterial() );
		expect( manager.getMaterialPropertySource( 0, 'ior' ) ).toBe( MATERIAL_VALUE_SOURCE.DEFAULT );
		expect( manager.getMaterialPropertySource( 0, 'noSuchProperty' ) ).toBeUndefined();

		const extractor = new GeometryExtractor();
		const loaded = [ extractor.createMaterialObject( new MeshPhysicalMaterial( { ior: 1.6 } ) ) ];
		manager.setMaterialData( new TextureCreator().createMaterialRawData( loaded ), loaded.map( m => m.sources ) );
		expect( manager.getMaterialPropertySource( 0, 'ior' ) ).toBe( MATERIAL_VALUE_SOURCE.MATERIAL );

	} );

	it( 'knows whether shadow rays have a transmission map to sample', () => {

		const manager = new MaterialDataManager( null );
		const data = new Float32Array( 2 * F );
		packMaterial( data, 0, { transmission: 1 } );
		packMaterial( data, F, {} );
		manager.setMaterialData( data );
		expect( manager.hasTransmissionMaps() ).toBe( false );

		packMaterial( data, F, { transmission: 1, transmissionMap: 0 } );
		manager.setMaterialData( data );
		expect( manager.hasTransmissionMaps() ).toBe( true );

	} );

	it( 'knows whether the kernels have a bump map to read', () => {

		const manager = new MaterialDataManager( null );
		const data = new Float32Array( 2 * F );
		packMaterial( data, 0, { bumpDistance: 0.01 } );
		packMaterial( data, F, {} );
		manager.setMaterialData( data );
		expect( manager.hasBumpMaps() ).toBe( false );

		packMaterial( data, F, { bumpMap: 0 } );
		manager.setMaterialData( data );
		expect( manager.hasBumpMaps() ).toBe( true );

	} );

	it( 'knows whether light sampling has an emission map to read: an emitting material\'s', () => {

		const manager = new MaterialDataManager( null );
		const data = new Float32Array( 2 * F );
		packMaterial( data, 0, { emissive: [ 1, 1, 1 ], emissiveIntensity: 2 } );
		packMaterial( data, F, { emissiveMap: 0, emissiveIntensity: 0 } );
		manager.setMaterialData( data );
		expect( manager.hasEmissionMaps() ).toBe( false );

		packMaterial( data, F, { emissive: [ 1, 1, 1 ], emissiveMap: 0, emissiveIntensity: 3 } );
		manager.setMaterialData( data );
		expect( manager.hasEmissionMaps() ).toBe( true );

	} );

	it( 'knows whether shadow rays cross glass, and says so when an edit makes a material transmit', () => {

		const manager = new MaterialDataManager( null );
		const data = new Float32Array( 2 * F );
		packMaterial( data, 0, { color: [ 0.2, 0.8, 0.3 ] } );
		packMaterial( data, F, {} );
		manager.setMaterialData( data );
		expect( manager.hasTransmission() ).toBe( false );

		let changed = 0;
		manager.callbacks.onMaterialFeaturesChanged = () => changed ++;
		manager.updateMaterialProperty( 1, 'roughness', 0.3 );
		expect( changed ).toBe( 0 );
		manager.updateMaterialProperty( 1, 'transmission', 0.5 );
		expect( changed ).toBe( 1 );
		expect( manager.hasTransmission() ).toBe( true );
		// Always compiled: no rebuild while its slider leaves 0.
		manager.updateMaterialProperty( 1, 'diffuseRoughness', 0.5 );
		expect( changed ).toBe( 1 );
		expect( manager.materialLayers() ).not.toHaveProperty( 'diffuseRoughness' );

	} );

	it( 'knows what shadow rays meet besides blockers, and says so when an edit changes it', () => {

		const manager = new MaterialDataManager( null );
		const data = new Float32Array( 2 * F );
		packMaterial( data, 0, { color: [ 0.2, 0.8, 0.3 ] } );
		packMaterial( data, F, {} );
		manager.setMaterialData( data );
		expect( manager.seeThroughLevel() ).toBe( 0 );

		let changed = 0;
		manager.callbacks.onMaterialFeaturesChanged = () => changed ++;
		// Alpha-tested and otherwise solid: it may block.
		manager.updateMaterialProperty( 1, 'alphaMode', 1 );
		expect( changed ).toBe( 1 );
		expect( manager.seeThroughLevel() ).toBe( 1 );

		// Transparent at full opacity is still solid; under it, light always passes.
		manager.updateMaterialProperty( 0, 'transparent', 1 );
		expect( manager.seeThroughLevel() ).toBe( 1 );
		manager.updateMaterialProperty( 0, 'opacity', 0.4 );
		expect( changed ).toBe( 3 );
		expect( manager.seeThroughLevel() ).toBe( 2 );

		manager.updateMaterialProperty( 0, 'opacity', 1 );
		manager.updateMaterialProperty( 1, 'transmission', 0.5 );
		expect( manager.seeThroughLevel() ).toBe( 2 );

	} );

	it( 'knows whether a coat can lean apart from its base', () => {

		const manager = new MaterialDataManager( null );
		const data = new Float32Array( 2 * F );
		const answer = ( a, b ) => {

			packMaterial( data, 0, a );
			packMaterial( data, F, b );
			manager.setMaterialData( data );
			return manager.hasClearcoatNormals();

		};

		expect( answer( { clearcoat: 1 }, { normalMap: 0 } ) ).toBe( false );
		expect( answer( { clearcoat: 1, normalMap: 0 }, {} ) ).toBe( true );
		expect( answer( { clearcoat: 1, bumpMap: 0 }, {} ) ).toBe( true );
		expect( answer( {}, { clearcoat: 0.5, clearcoatNormalMap: 0 } ) ).toBe( true );

	} );

} );

describe( 'SceneProcessor.rebuildMaterials', () => {

	it( 'keeps the extension maps, not only the base ones', async () => {

		const map = () => new DataTexture( new Uint8Array( 4 * 4 * 4 ).fill( 128 ), 4, 4 );
		const material = new MeshPhysicalMaterial( {
			map: map(), transmission: 1, transmissionMap: map(), clearcoat: 1, clearcoatMap: map(), clearcoatNormalMap: map(),
			sheen: 1, sheenColorMap: map(), diffuseRoughness: 1, diffuseRoughnessMap: map(),
		} );
		const scene = new Scene().add( new Mesh( new PlaneGeometry(), material ) );

		const processor = new SceneProcessor();
		processor.textureCreator.createTexturesToDataTexture = async () => ( { image: { width: 4, height: 4, depth: 1 } } );
		await processor.rebuildMaterials( scene );

		const data = processor.materialData;
		for ( const slot of [ M.ALBEDO_MAP_INDEX, M.TRANSMISSION_MAP_INDEX, M.CLEARCOAT_MAP_INDEX, M.CLEARCOAT_NORMAL_MAP_INDEX, M.SHEEN_COLOR_MAP_INDEX, M.DIFFUSE_ROUGHNESS_MAP_INDEX ] ) {

			expect( data[ slot ] ).toBeGreaterThanOrEqual( 0 );

		}

	} );

} );

describe( 'textureTransformSlots', () => {

	it( 'names every slot a load fills from the texture: shared maps, an unlit map\'s emission, the coat\'s normal map', () => {

		const t = new Texture(), other = new Texture();
		expect( textureTransformSlots( new MeshStandardMaterial( { map: t, emissiveMap: t, roughnessMap: other } ), t ) ).toEqual( [ 'map', 'emissiveMap' ] );
		expect( textureTransformSlots( new MeshStandardMaterial( { roughnessMap: t, metalnessMap: t } ), t ) ).toEqual( [ 'roughnessMap', 'metalnessMap' ] );
		expect( textureTransformSlots( new MeshBasicMaterial( { map: t } ), t ) ).toEqual( [ 'map', 'emissiveMap' ] );
		expect( textureTransformSlots( new MeshPhysicalMaterial( { clearcoatNormalMap: t } ), t ) ).toEqual( [ 'normalMap' ] );
		expect( textureTransformSlots( new MeshPhysicalMaterial( { normalMap: other, clearcoatNormalMap: t } ), t ) ).toEqual( [] );
		expect( textureTransformSlots( new MeshStandardMaterial( { aoMap: t } ), t ) ).toEqual( [] );

	} );

} );
