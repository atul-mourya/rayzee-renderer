import { struct as _struct } from 'three/tsl';
import './ThreePatches.js';

// TSL struct proxy — enables GLSL-style dot-notation field access.
// TSL structs require `.get('fieldName')` for member access, but GLSL-style
// dot notation (`.fieldName`) is more natural and matches ported code.
//
// This wraps TSL's `struct()` so that:
//  - Direct construction: `MyStruct({...}).toVar('x')` → `.fieldName` works
//  - Fn return values:    `MyStruct.wrap(someFn(...))` → `.fieldName` works
//
// Property access for known struct member names is redirected to `.get('name')`.
// Swizzle properties (x, y, z, w, etc.), Node methods (.add, .assign, etc.), and
// other standard properties pass through to the underlying node unmodified.

function createStructProxy( node, memberSet ) {

	return new Proxy( node, {

		get( target, prop, receiver ) {

			// Intercept known struct member names
			if ( typeof prop === 'string' && memberSet.has( prop ) ) {

				return target.get( prop );

			}

			const val = Reflect.get( target, prop, receiver );

			// Intercept .toVar() to proxy-wrap the result
			if ( prop === 'toVar' && typeof val === 'function' ) {

				return ( ...args ) => createStructProxy( val.apply( target, args ), memberSet );

			}

			return val;

		}

	} );

}

/**
 * Drop-in replacement for TSL's `struct()` that returns a proxy-enhanced factory.
 *
 * The returned factory:
 *  - Creates struct nodes where `.toVar()` results support dot-notation field access
 *  - Has `.wrap(node)` method to proxy-wrap Fn return values for field access
 *  - Has `.layout` and `.isStruct` matching the original TSL struct API
 *
 * @param {Object} members - Struct member layout (e.g., { didHit: 'bool', dst: 'float' })
 * @param {string|null} name - Optional struct name
 * @returns {Function} Enhanced struct factory
 */
export function struct( members, name = null ) {

	const factory = _struct( members, name );
	const memberSet = new Set( Object.keys( members ) );

	const wrappedFactory = ( ...args ) => {

		const node = factory( ...args );
		return createStructProxy( node, memberSet );

	};

	wrappedFactory.layout = factory.layout;
	wrappedFactory.isStruct = true;

	/**
	 * Wrap an existing node (e.g., Fn return value) with struct field access proxy.
	 * Usage: `const hit = HitInfo.wrap(traverseBVH(...).toVar('hit'));`
	 */
	wrappedFactory.wrap = ( node ) => createStructProxy( node, memberSet );

	return wrappedFactory;

}

export const Ray = struct( {
	origin: 'vec3',
	direction: 'vec3'
} );

export const RayTracingMaterial = struct( {
	color: 'vec4',
	emissive: 'vec3',
	emissiveIntensity: 'float',
	roughness: 'float',
	metalness: 'float',
	ior: 'float', // Index of refraction
	transmission: 'float', // 0 = opaque, 1 = fully transparent
	thickness: 'float',
	clearcoat: 'float',
	clearcoatRoughness: 'float',
	clearcoatNormalMapIndex: 'int',
	clearcoatNormalScale: 'float',
	clearcoatNormal: 'vec3', // the coat's own normal, set by Shade; zero = the base normal (coatNormal in Common.js)
	opacity: 'float',
	transparent: 'bool',
	attenuationColor: 'vec3',
	attenuationDistance: 'float',
	dispersion: 'float',
	sheen: 'float',
	sheenRoughness: 'float',
	sheenColor: 'vec3',
	specularIntensity: 'float',
	specularColor: 'vec3',
	alphaTest: 'float',
	alphaMode: 'int', // 0: OPAQUE, 1: MASK, 2: BLEND
	side: 'int',
	depthWrite: 'int',
	albedoMapIndex: 'int',
	emissiveMapIndex: 'int',
	normalMapIndex: 'int',
	bumpMapIndex: 'int',
	bumpScale: 'float',
	bumpDistance: 'float',
	bumpMapSize: 'vec2', // as authored; 0 when unknown
	relativeIOR: 'float', // 1: ior is the ratio across the surface (pbrt), 0: absolute, tracked through nesting (glTF)
	displacementScale: 'float',
	displacementBias: 'float',
	metalnessMapIndex: 'int',
	roughnessMapIndex: 'int',
	displacementMapIndex: 'int',
	normalScale: 'vec2',
	albedoTransform: 'mat3',
	emissiveTransform: 'mat3',
	normalTransform: 'mat3',
	bumpTransform: 'mat3',
	metalnessTransform: 'mat3',
	roughnessTransform: 'mat3',
	displacementTransform: 'mat3',
	iridescence: 'float',
	iridescenceIOR: 'float',
	iridescenceThicknessRange: 'vec2',
	subsurface: 'float', // 0 = off, blends opaque BRDF → random-walk SSS
	subsurfaceColor: 'vec3', // single-scatter albedo (tint light picks up inside)
	subsurfaceRadius: 'vec3', // per-channel mean free path
	subsurfaceRadiusScale: 'float', // scalar multiplier on radius
	subsurfaceAnisotropy: 'float', // Henyey-Greenstein g (-1..1)
	anisotropy: 'float', // surface specular anisotropy strength (0..1)
	anisotropyRotation: 'float', // anisotropy tangent rotation (radians)
	anisotropyMapIndex: 'int', // packed linear-bucket index, -1 if none
	// Extension-texture map indices (packed bucket index, -1 if none). Fold applied in ShadeKernel.
	transmissionMapIndex: 'int',
	clearcoatMapIndex: 'int',
	clearcoatRoughnessMapIndex: 'int',
	sheenColorMapIndex: 'int',
	sheenRoughnessMapIndex: 'int',
	iridescenceMapIndex: 'int',
	iridescenceThicknessMapIndex: 'int',
	specularIntensityMapIndex: 'int',
	specularColorMapIndex: 'int',
	// KHR_materials_diffuse_transmission: the diffuse lobe's share sent through to the other side, and its tint.
	diffuseTransmission: 'float',
	diffuseTransmissionColor: 'vec3',
	diffuseTransmissionMapIndex: 'int',
	diffuseTransmissionColorMapIndex: 'int',
	diffuseRoughness: 'float', // 0 = Lambert, above it EON (MaterialProperties.diffuseEON)
	diffuseRoughnessMapIndex: 'int', // R × diffuseRoughness
} );

// Result of folding the glTF extension textures into their scalar factors (applyExtensionMaps).
// Each field is the material's scalar × the sampled map channel (or the scalar unchanged if no map).
export const ExtMapResult = struct( {
	transmission: 'float',
	clearcoat: 'float',
	clearcoatRoughness: 'float',
	sheenColor: 'vec3',
	sheenRoughness: 'float',
	iridescence: 'float',
	iridescenceThickness: 'float', // resolved thin-film thickness → written into iridescenceThicknessRange.y
	specularIntensity: 'float',
	specularColor: 'vec3',
	diffuseTransmission: 'float',
	diffuseTransmissionColor: 'vec3',
	diffuseRoughness: 'float',
} );

// Lightweight material for shadow ray evaluation — only the fields needed
// by traceShadowRay (alpha, transmission, transparency, attenuation).
export const ShadowMaterial = struct( {
	color: 'vec4',
	ior: 'float',
	transmission: 'float',
	attenuationColor: 'vec3',
	attenuationDistance: 'float',
	albedoMapIndex: 'int',
	opacity: 'float',
	transparent: 'bool',
	alphaTest: 'float',
	alphaMode: 'int',
	albedoTransform: 'mat3',
} );

// Dual direct-lighting result: shadowed (the normal NEE estimate) + unoccluded
// (same estimator with visibility forced to 1). Used by the shadow catcher to
// derive a shadow ratio = luma(shadowed) / luma(unoccluded).
export const DirectLightingDual = struct( {
	shadowed: 'vec3',
	unoccluded: 'vec3',
} );

export const Sphere = struct( {
	position: 'vec3',
	radius: 'float',
	material: RayTracingMaterial,
} );

export const HitInfo = struct( {
	didHit: 'bool',
	dst: 'float',
	hitPoint: 'vec3',
	normal: 'vec3',
	uv: 'vec2',
	materialIndex: 'int',
	meshIndex: 'int',
	// TLAS leaf that owns the hit: triangles are stored per instance in object space, so
	// anything that needs them in world space reads the transform back off this node.
	instanceLeaf: 'int',
	triangleIndex: 'int',
	boxTests: 'int',
	triTests: 'int',
	hiddenFromCamera: 'bool', // traverseBVHReportHidden only
} );

export const Triangle = struct( {
	posA: 'vec3',
	posB: 'vec3',
	posC: 'vec3',
	uvA: 'vec2',
	uvB: 'vec2',
	uvC: 'vec2',
	normalA: 'vec3',
	normalB: 'vec3',
	normalC: 'vec3',
	material: RayTracingMaterial,
	materialIndex: 'int',
	meshIndex: 'int',
} );

export const Pixel = struct( {
	color: 'vec4',
	samples: 'int',
} );

export const DirectionSample = struct( {
	direction: 'vec3',
	value: 'vec3',
	pdf: 'float',
	// Refraction went below the surface, so `value` (a reflection-only BRDF eval) is not usable
	// and the consumer must take the transmission throughput path instead.
	isTransmission: 'bool',
	// Spectral tint from the transmission sampler; vec3(1) for every reflection lobe.
	colorWeight: 'vec3',
	// Drawn from the diffuse transmission lobe: `value` is its BTDF and the direction is below N.
	isDiffuseTransmission: 'bool',
	// Drawn from a lobe at most MIN_ROUGHNESS rough; reported only while path regularization is compiled in, else false.
	isSmooth: 'bool',
} );

export const BRDFWeights = struct( {
	specular: 'float',
	diffuse: 'float',
	sheen: 'float',
	clearcoat: 'float',
	transmission: 'float',
	iridescence: 'float',
	diffuseTransmission: 'float',
} );

// Anisotropy tangent frame in world space (rotated ONB). Shared by the sampler and
// the eval/PDF so both derive the identical frame — see anisoTangentFrame().
export const AnisoFrame = struct( {
	Ta: 'vec3', // anisotropy tangent
	Ba: 'vec3', // anisotropy bitangent
} );

export const DotProducts = struct( {
	NoL: 'float', // Normal • Light
	NoV: 'float', // Normal • View
	NoH: 'float', // Normal • Half
	VoH: 'float', // View • Half
	LoH: 'float', // Light • Half
	// Anisotropy tangent-frame projections (0 unless computed via computeDotProductsAniso).
	// T = anisotropy tangent, B = anisotropy bitangent.
	ToH: 'float', BoH: 'float',
	ToV: 'float', BoV: 'float',
	ToL: 'float', BoL: 'float',
	// The clear coat's, against its own normal (the base's unless usesClearcoatNormals).
	coatNoL: 'float', coatNoV: 'float', coatNoH: 'float',
} );

// Kulla-Conty DFG approximation outputs (computed once, consumed by both
// the multiscatter compensation factor and the total directional albedo).
export const DFGResult = struct( {
	compensation: 'vec3', // 1 + F0 * (1/Ew - 1)
	E_total: 'vec3', // clamp(E_ss * compensation, 0, 1)
} );

// Base-layer Fresnel inputs (see baseFresnelParams).
export const BaseFresnel = struct( {
	f0: 'vec3', // dielectric reflectance head-on: min(F0(ior) * specularColor, 1) * specularIntensity
	f90: 'float', // dielectric reflectance at grazing: specularIntensity
	eta: 'float', // max(ior, 1)
	F0m: 'vec3', // metal F0: color * specularIntensity
	F0: 'vec3', // the two blended by metalness — the multiscatter tint and the iridescence substrate
} );

export const MaterialSamples = struct( {
	albedo: 'vec4',
	emissive: 'vec3',
	metalness: 'float',
	roughness: 'float',
	normal: 'vec3',
	hasTextures: 'bool',
} );

export const MaterialClassification = struct( {
	isMetallic: 'bool', // metalness > 0.7
	isRough: 'bool', // roughness > 0.8
	isSmooth: 'bool', // roughness < 0.3
	isTransmissive: 'bool', // transmission > 0.5
	hasClearcoat: 'bool', // clearcoat > 0.5
	isEmissive: 'bool', // has emissive contribution
	complexityScore: 'float', // 0-1 score for material complexity
} );

export const UVCache = struct( {
	albedoUV: 'vec2',
	normalUV: 'vec2',
	metalnessUV: 'vec2',
	emissiveUV: 'vec2',
	bumpUV: 'vec2',
	roughnessUV: 'vec2',

	// Redundancy flags
	normalBumpSameUV: 'bool',
	metalRoughSameUV: 'bool',
	albedoEmissiveSameUV: 'bool',
	allSameUV: 'bool',
} );

// Material cache — precomputed BRDF terms for the current surface hit.
// Fields are split into two groups:
//   1. BRDF evaluation: F0, NoV, diffuseColor, isPurelyDiffuse, alpha, k, alpha2
//   2. BRDF weight calc: invRoughness, metalFactor, iorFactor, maxSheenColor
// Shared inputs to calculateBRDFWeights, which is the only reader.
export const MaterialCache = struct( {
	invRoughness: 'float', // 1.0 - roughness
	metalFactor: 'float', // 0.5 + 0.5 * metalness
	iorFactor: 'float', // min(2.0 / ior, 1.0)
	maxSheenColor: 'float', // max component of sheen color
} );

