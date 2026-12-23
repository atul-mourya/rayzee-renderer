/**
 * ShadeKernel.js — wavefront material eval + bounce generation. 256×1 workgroup, 1D dispatch.
 * 8 storage-buffer bindings: bvh, triGeo, triShade, scene data (materials, then lights), ray, hit (+ RNG state and the
 * G-buffer), counters, activeIndices; envCDF is a texture. The device allows 10: the other two are for the BVH and
 * triangle stores' parts past one buffer's limit (PathTracerStage._assertBindings).
 */

import {
	Fn, float, vec2, vec3, vec4, int, uint,
	bool as tslBool,
	If, Loop, normalize, max, min, mix, exp, log, clamp, dot, length, select, smoothstep, acos, abs, cross,
	instanceIndex,
	sampler,
	atomicLoad, atomicStore,
	Return,
} from 'three/tsl';

import { sampleEnvironment, groundProjectedEnvDir, sampleEnvironmentExact, environmentPdfExact } from '../Environment.js';
import { getMaterial, powerHeuristic, balanceHeuristic, classifyMaterial, REC709_LUMINANCE_COEFFICIENTS, PI_INV, EPSILON, diffuseGroundMaterial, offsetRayOrigin, SHADOW_END, triangleRow, MIN_ROUGHNESS, MIN_PDF, passesLight, transmissionTint, regularizeRoughness } from '../Common.js';
import { cosineWeightedSample } from '../MaterialSampling.js';
import { sampleAllMaterialTextures, processAnisotropyMap, applyExtensionMaps, mapUV, triangleUVTangent, triangleUVAxes, NO_UV_AXES, perturbNormal } from '../TextureSampling.js';
import { evaluateMaterialResponse } from '../MaterialEvaluation.js';
import {
	calculateDirectLightingUnified, calculateDirectLightingThroughSurfaces, calculateMaterialPDF,
	calculateDirectLightingPicked,
	sampleDirectionalLight, sampleRectAreaLight, samplePointLightWithAttenuation, sampleSpotLightWithRadius,
	areaLightRadiance, areaLightSpreadAttenuation,
} from '../LightsSampling.js';
import { traceShadowRay, traceShadowRayRefractiveOpaque, estimateLightImportance } from '../LightsDirect.js';
import { shadowTerminatorOrigin } from '../ShadowTerminator.js';
import { hitFacet, unpackHitFacet, windingNormal } from '../HitFacet.js';
import { triangleSide, emitterSide, sideAccepts } from '../BVHTraversal.js';
import { visibilityCell } from '../LightVisibility.js';
import { handleMaterialTransparency, MaterialInteractionResult } from '../MaterialTransmission.js';
import { sampleChromaticCollision, sampleHenyeyGreenstein, subsurfaceCoefficients, CollisionSample, MediumCoeffs } from '../Subsurface.js';
import { ALL_MATERIAL_LAYERS, usesClearcoatNormals, usesBumpMaps, usesRelativeIOR, usesMetalEdgeTint, usesRegularization } from '../SceneResources.js';
import { calculateIndirectLighting } from '../LightsIndirect.js';
import {
	IndirectLightingResult, sampleCone, LightSample, DirectionalLight, AreaLight, PointLight, SpotLight,
	getDirectionalLight, getAreaLight, getPointLight, getSpotLight, intersectAreaLight, getDistanceAttenuation, sampleDirectionalGoboMask,
	LIGHT_TYPE_DIRECTIONAL, LIGHT_TYPE_AREA, LIGHT_TYPE_POINT, LIGHT_TYPE_SPOT,
} from '../LightsCore.js';
import { sunRadianceToward, sampleSunDisc } from '../Sun.js';
import { usesVertexColors, applyVertexColor, packVertexColor } from '../VertexColor.js';
import { regularizePathContribution, generateSampledDirection, computeNDCDepth, handleRussianRoulette, DELTA_PDF } from '../PathTracerCore.js';
import { evaluateSpecularDFG, baseFresnelParams, edgeTintOfMetal } from '../MaterialProperties.js';
import { fresnelDielectric, fresnelSchlick, fresnelMetal } from '../Fresnel.js';
import { sampleClearcoat, ClearcoatResult } from '../Clearcoat.js';
import { refineDisplacedIntersection, DisplacementResult } from '../Displacement.js';
import {
	calculateEmissiveTriangleContribution, calculateEmissiveLightPdf, EmissiveSample, EmissiveSampleIndexed,
	sampleEmissiveTriangle, sampleEmissiveTriangleIndexed, fetchTriangleData, TriangleData, emissionVaries,
} from '../EmissiveSampling.js';
import { sampleLightBVHTriangle, sampleLightBVHTriangleIndexed, calculateLightBVHPdf } from '../LightBVHSampling.js';
import { fogSpan, fogFreeFlight, henyeyGreenstein, fogSegmentLight, fogScatterLight, pointScatterLight, traceFogLight, FOG_DIM } from '../Fog.js';
import { volumeFreeFlight, volumeTransmittance, volumeEmission, volumeMedium } from '../Volume.js';
import {
	Ray,
	HitInfo,
	RayTracingMaterial,
	MaterialSamples,
	ExtMapResult,
	DirectionSample,
	MaterialClassification,
	BRDFWeights,
	MaterialCache,
	DirectLightingDual,
	DFGResult,
	BaseFresnel,
} from '../Struct.js';
import { getRandomSample, getRandomSample1D, getRandomSample2D, SAMPLER_DIMS_PER_BOUNCE, SAMPLER_DIM_AUX_BASE } from '../Random.js';
import { RAY_FLAG, COUNTER } from '../../pathtracer/QueueManager.js';
import {
	readRayOrigin, readRayDirection, readRayBounceFlags, readRayThroughput, readRayPdf,
	readMediumStack, writeMediumStack, readMediumSigmaA, writeMediumSigmaA,
	readPathBounces, readSssSteps, readSSSMedium, writeSSSMedium,
	readTransparentCount,
	readMisRayT,
	readHitDistance, readHitBarycentrics, readHitNormal,
	readHitMaterialIndex, readHitTriangleIndex, readHitInstanceLeaf, readHitFacet,
	writeRayOriginMeta, writeRayDirFlags, writeRayThroughputPdf, writeRayRadiance,
	writeGBuffer, writeGBufferHitDist, readGBuffer, gbDecodeNormalDepth,
	readRayRadiance,
	readFeatureThroughput, writeFeatureThroughput,
	readRngState, writeRngState, writeRngStateOnly, addPathEmission,
	readMisState, writeRngMis, pendingVertex, cachedVertex, writeVertexRecord, writeLightPathLength, readLightOrigin,
} from '../../pathtracer/PackedRayBuffer.js';

const WG_SIZE = 256;
const MISS_DIST = 1e19;

// Shadow-catcher thresholds (named so the two distinct 1e-4 uses don't read as one value)
const CATCHER_T_MIN = 1e-4; // min ray-t for the analytic plane hit (skip behind/at the camera)
const CATCHER_LUMA_FLOOR = 1e-4; // denominator floor for the shadow ratio
const CATCHER_COVERAGE_MIN = 1e-3; // below this incident luma there is no shadow to catch

export function buildShadeKernel( params ) {

	const {
		bvhBuffer, triangleBuffer, materialBuffer,
		envCDFTexture,
		lightBuffer,
		rayBufferRW, hitBufferRW, gBufferRW,
		counters,
		activeIndicesRO,
		envTexture, environmentIntensity, envMatrix,
		enableEnvironmentLight,
		groundProjectionEnabled, groundProjectionRadius, groundProjectionHeight, groundProjectionLevel,
		enableGroundCatcher, groundCatcherHeight,
		envTotalSum, envResolution,
		directionalLightsBuffer, numDirectionalLights,
		areaLightsBuffer, numAreaLights,
		pointLightsBuffer, numPointLights,
		spotLightsBuffer, numSpotLights,
		maxBounceCount, maxSubsurfaceSteps,
		maxTransparentBounces, // guard on alpha-skip depth; counter in ORIGIN_META.w
		currentBounce, // loop iteration = path length (advances on free bounces); drives firefly/giScale
		transparentBackground, backgroundIntensity, backgroundColor, backgroundBlurriness, backgroundBlurSamples, showBackground,
		globalIlluminationIntensity,
		cameraProjectionMatrix, cameraViewMatrix,
		fireflyThreshold, frame, resolution,
		shadowTerminatorOffset, // Cycles' Shadow Terminator → Geometry Offset; 0 disables
		// Accumulation index, NOT the free-running seed counter `frame` rides. The firefly clamp
		// relaxes as sqrt(frame+1) so its bias decays as a render converges; keying that off the
		// seed axis let it grow for the whole session and disabled suppression outright.
		accumFrame,
		chunkRowBase, // chunked path pool: global pixel = chunkRowBase·W + localSlot (rayID). See spec.
		emissiveTriangleCount, emissiveVec4Offset, emissiveTotalPower,
		emissiveBoost, enableEmissiveTriangleSampling,
		lightBVHNodeCount, reverseMapVec4Offset,
		maxRayCount,
		// Aux G-buffer (normal/depth/albedo) feeds only the denoiser/OIDN MRT. Compiled in only when
		// requested (PathTracer.requestOutput( 'gBuffer' )); then a live uniform (1 = denoiser on) skips the writes
		// while nothing consumes them.
		auxGBufferEnabled, gBuffer = true,
		hasSun, sunDirection, sunRadiance, sunParams,
		// Bidirectional: light subpaths shade here too; camera vertices leave connections for ConnectKernel.
		bidirectional: bdpt = null,
		// The hit-distance output, when a stage asked for it (PathTracer.requestOutput).
		hitDistanceEncode = null,
		// The emission the camera sees directly, kept apart per path while this uniform is on (requestOutput( 'emission' )).
		emissionOutput = null,
		// The material layers some material uses (MaterialDataManager.materialLayers); the rest compile out.
		materialLayers: layers = ALL_MATERIAL_LAYERS,
		// Fewer shadow rays a hit, emitters included: null (one per light kind) or a lightPick variant; path tracing only.
		shadowRays = null,
		cameraWorldMatrix = null,
		// The fog's uniforms while it has a density (path tracing only); null compiles it out.
		fog = null,
		// The volumes' resources while some are packed (path tracing only); null compiles them out.
		volumes = null,
	} = params;
	const diffuseTransmission = layers.diffuseTransmission;

	// The bidirectional shading functions come with the integrator's uniforms (BidirectionalIntegrator), only used where bdpt is.
	const {
		mis, misOnHit, misOnSpecular, misOnScatter, misPartial, misWeight, emitterSideProbability, emitterAreaPdf, lightEndCosine, mergeVmAt, cameraMerges, strategyWeight, sunEmissionPdf, STRATEGY, LIGHT_PIXEL_ROW_OFFSET, sourcePick, lampSource, sourceLampType, sourceLampIndex, SOURCE, guidedDiscPdf, recordEscape, LampPick, pickLamp, lampPickPdf, lampCount, spotConeSolidAngle, directionalConeSolidAngle, areaLightDirectPdfW,
	} = bdpt?.lib ?? {};

	const auxOn = gBuffer ? auxGBufferEnabled.greaterThan( uint( 0 ) ) : null;

	const useEmissiveNEE = lightBuffer !== undefined;
	const picksLights = shadowRays && ! bdpt;
	const lamps = {
		directional: directionalLightsBuffer, numDirectional: numDirectionalLights, area: areaLightsBuffer, numArea: numAreaLights,
		point: pointLightsBuffer, numPoint: numPointLights, spot: spotLightsBuffer, numSpot: numSpotLights,
	};

	// Stochastic cone-jitter blur of an env backdrop lookup. Plain JS inliner (NOT a Fn — an rng Fn-param
	// would freeze; see TSL pitfalls) so it mutates the caller's rngState .toVar() directly. Shared by the
	// miss branch and the shadow catcher so their blur stays in lockstep (no horizon seam). normalize() the
	// center direction — ground projection can return a non-unit vector, which would skew sampleCone's basis.
	// Clamp the tap count to ≥1 so a 0 forced via the engine API can't produce a 0/0 NaN backdrop.
	const sampleEnvBlurred = ( centerDir, halfAngle, samples, rng, pixelCoord ) => {

		const axis = normalize( centerDir ).toVar();
		const n = max( samples, int( 1 ) ).toVar();
		const acc = vec3( 0.0 ).toVar();
		Loop( { start: int( 0 ), end: n, type: 'int', condition: '<' }, ( { i } ) => {

			// Tap count varies per pixel, so these cannot sit in a per-bounce block without
			// running over into the next bounce's dimensions — they get the AUX range instead.
			const jXi = getRandomSample2D( pixelCoord, int( 0 ), int( SAMPLER_DIM_AUX_BASE ).add( i ), rng, resolution, frame ).toVar();
			const jDir = sampleCone( axis, halfAngle, jXi ).toVar();
			acc.addAssign( sampleEnvironment( {
				tex: envTexture,
				samp: sampler( envTexture ),
				direction: jDir,
				environmentMatrix: envMatrix,
				environmentIntensity,
				enableEnvironmentLight: float( 1.0 ),
			} ).xyz );

		} );
		return acc.div( float( n ) );

	};

	// Emissive NEE's solid-angle density for a triangle's point, from whichever sampler it runs.
	const emissiveNEEPdf = ( triangle, dist, toLight, from, instanceLeaf ) => {

		// As values: an expression is generated at its first read, inside the light tree's walk, which a one-node tree
		// leaves before reaching it — every later read saw zero.
		dist = float( dist ).toVar();
		toLight = vec3( toLight ).toVar();
		from = vec3( from ).toVar();
		const pdf = float( 0.0 ).toVar();
		If( lightBVHNodeCount.greaterThan( int( 0 ) ), () => {

			pdf.assign( calculateLightBVHPdf(
				triangle, dist, toLight, from,
				lightBuffer, emissiveVec4Offset, reverseMapVec4Offset, triangleBuffer, bvhBuffer,
			) );

		} ).Else( () => {

			pdf.assign( calculateEmissiveLightPdf(
				triangle, dist, toLight, from,
				triangleBuffer, materialBuffer, emissiveTotalPower, bvhBuffer, instanceLeaf,
			) );

		} );
		return pdf;

	};

	const computeFn = Fn( ( builder ) => {

		const threadIdx = instanceIndex;
		const coatNormals = usesClearcoatNormals( builder );
		// Path regularization (pbrt-v4's `regularize`): a path that has scattered off a rough lobe draws every smooth lobe
		// after rougher, so a light it can only reach through them is found by NEE instead of by chance.
		const regularize = usesRegularization( builder );
		const roughPath = ( rough ) => select( rough, uint( RAY_FLAG.ROUGH_PATH ), uint( 0 ) );

		// Folds the former resetActiveCounter 1-thread kernel: thread 0 zeroes the survivor counter
		// before compact re-counts it. Kept ABOVE the ENTERING_COUNT guard so it fires even at bound 0.
		// Safe: shade never touches ACTIVE_RAY_COUNT, and the shade→compact dispatch boundary publishes it.
		if ( counters ) {

			If( threadIdx.equal( uint( 0 ) ), () => {

				atomicStore( counters.element( uint( COUNTER.ACTIVE_RAY_COUNT ) ), uint( 0 ) );
				atomicStore( counters.element( uint( COUNTER.ACTIVE_ENERGY ) ), uint( 0 ) );

			} );

		}

		// bound on ENTERING_COUNT so an over-sized margin dispatch is safe
		const bound = counters ? atomicLoad( counters.element( uint( COUNTER.ENTERING_COUNT ) ) ) : maxRayCount;
		If( threadIdx.greaterThanEqual( bound ), () => {

			Return();

		} );

		const rayID = activeIndicesRO.element( threadIdx );

		const flags = readRayBounceFlags( rayBufferRW, rayID ).toVar();
		// The deferred guide took glass's less likely branch: its commit is marked so FinalWrite leaves it out.
		const guideUnlikely = () => flags.bitAnd( uint( RAY_FLAG.AUX_UNLIKELY ) ).notEqual( uint( 0 ) );

		If( flags.bitAnd( uint( RAY_FLAG.ACTIVE ) ).equal( uint( 0 ) ), () => {

			Return();

		} );

		// A light subpath gathers nothing; camera-only work is gated on it.
		const isLight = bdpt ? flags.bitAnd( uint( RAY_FLAG.LIGHT_PATH ) ).notEqual( uint( 0 ) ).toVar() : null;
		const cameraOnly = ( cond ) => ( bdpt ? cond.and( isLight.not() ) : cond );
		const aux = auxOn ? cameraOnly( auxOn ) : null;

		// Backdrop-view = the ray still travels the original camera direction (only alpha/transparent passthrough
		// since the camera, REDIRECTED still clear). Captured at ARRIVAL (before the opaque/redirect bitOr below)
		// so it stays valid for both the miss branch and the emissive-hit scale. This — not bounceIndex==0 — is
		// the correct "is the env/emitter here a direct view" test, so env/emitters through alpha-cutout holes
		// are treated like the open backdrop, not a GI bounce.
		const isBackdropView = flags.bitAnd( uint( RAY_FLAG.REDIRECTED ) ).equal( uint( 0 ) ).toVar();

		const origin = readRayOrigin( rayBufferRW, rayID ).toVar();
		const direction = readRayDirection( rayBufferRW, rayID ).toVar();
		const throughput = readRayThroughput( rayBufferRW, rayID ).toVar();
		const currentRadiance = readRayRadiance( rayBufferRW, rayID ).toVar();
		// One ray per pixel: rayID is the pixel index.
		const pixelIndex = rayID;
		const rngState = readRngState( hitBufferRW, rayID ).toVar();
		const subpathState = bdpt ? readMisState( hitBufferRW, rayID ) : null;
		const subpath = bdpt ? { dVCM: subpathState.dVCM.toVar(), dVC: subpathState.dVC.toVar(), vm: null } : null;
		const persistRng = () => ( bdpt
			? writeRngMis( hitBufferRW, rayID, rngState, subpath.dVCM, subpath.dVC )
			: ( emissionOutput ? writeRngStateOnly : writeRngState )( hitBufferRW, rayID, rngState ) );

		// Samples key on the GLOBAL pixel. pixelIndex is the LOCAL path slot; the global pixel
		// = chunkRowBase·W + localSlot, so sequences stay aligned across row-band chunks
		// (and match Generate's per-pixel RNG seed). chunkRowBase is 0 in the single-chunk case.
		// Hoisted here rather than at the BSDF draw because the ground catcher runs NEE far earlier.
		const _resX = int( resolution.x ).toVar();
		const _globalPixel = int( pixelIndex ).add( chunkRowBase.mul( _resX ) );
		const _pixelRow = float( _globalPixel.div( _resX ) ).add( 0.5 );
		const _pixelCoord = vec2(
			float( _globalPixel.mod( _resX ) ).add( 0.5 ),
			bdpt ? _pixelRow.add( select( isLight, float( LIGHT_PIXEL_ROW_OFFSET ), float( 0.0 ) ) ) : _pixelRow,
		);
		// This bounce's block of sampler dimensions — see the budget table in Random.js.
		const dimBase = int( currentBounce ).mul( int( SAMPLER_DIMS_PER_BOUNCE ) );

		// DDFA see-through aux tint carried across smooth glass/mirror; committed into the OIDN/NRD
		// albedo guide at the first diffuse-enough surface (or env). Mutated locally, persisted on every
		// deferring continue (a missed persist = stale tint). 1 = untinted (direct hit → today's albedo).
		const featCarry = aux ? readFeatureThroughput( rayBufferRW, rayID ).toVar() : null;

		const hitDist = readHitDistance( hitBufferRW, rayID ).toVar();
		const hitNormal = readHitNormal( hitBufferRW, rayID ).toVar();
		// hitInfo.uv is the interpolated texture UV (not barycentrics)
		const hitUV = readHitBarycentrics( hitBufferRW, rayID ).toVar();
		const hitMatIdx = readHitMaterialIndex( hitBufferRW, rayID ).toVar();
		const hitTriIdx = readHitTriangleIndex( hitBufferRW, rayID ).toVar();
		const hitInstance = readHitInstanceLeaf( hitBufferRW, rayID ).toVar();

		// per-ray camera-bounce depth — advances ONLY on opaque scatter (free bounces don't); drives termination (maxBounces). Megakernel: effectiveBounces.
		const cameraDepth = readPathBounces( rayBufferRW, rayID ).toVar();
		// path length = loop iteration (advances every bounce incl. transmissive/SSS); drives firefly/giScale/MIS. Megakernel: loop counter i.
		const bounceIndex = int( currentBounce ).toVar();
		const sssSteps = readSssSteps( rayBufferRW, rayID ).toVar();
		const transparentCount = readTransparentCount( rayBufferRW, rayID ).toVar();

		// Hit distance: first segment after the primary scatter, plus any alpha-skip run so a cutout hole
		// doesn't shorten it. Unconditional at depth 1, so the post-skip segment wins.
		if ( hitDistanceEncode && aux ) If( aux.and( cameraDepth.equal( 1 ) ), () => {

			const scatterViewZ = cameraViewMatrix.mul( vec4( origin, 1.0 ) ).z.abs();
			const total = readMisRayT( rayBufferRW, rayID ).add( min( hitDist, float( 1e6 ) ) );
			writeGBufferHitDist( gBufferRW, pixelIndex, hitDistanceEncode( total, scatterViewZ ) );

		} );

		// ── Analytic ground-plane shadow catcher (primary ray only, no geometry) ──
		// A horizontal plane at y = groundCatcherHeight. For a bounce-0 ray that crosses it
		// closer than any BVH hit (hitDist is MISS_DIST on sky rays, so the plane wins over the
		// bare environment), shade it as a diffuse Lambertian holdout: output a monochrome shadow
		// ratio in alpha (rgb = 0) so it composites as bg·ratio over a transparent background.
		// Shadows are caught by the EXISTING NEE shadow ray into real geometry — the plane itself
		// never enters the BVH. Secondary bounces ignore it entirely.
		If( cameraOnly( enableGroundCatcher.and( bounceIndex.equal( 0 ) ) ), () => {

			const dirY = direction.y.toVar();
			If( dirY.abs().greaterThan( float( EPSILON ) ), () => {

				const tPlane = groundCatcherHeight.sub( origin.y ).div( dirY ).toVar();
				If( tPlane.greaterThan( float( CATCHER_T_MIN ) ).and( tPlane.lessThan( hitDist ) ), () => {

					const planePoint = origin.add( direction.mul( tPlane ) ).toVar();
					const planeN = vec3( 0.0, 1.0, 0.0 );
					const planeV = direction.negate().toVar();
					const planeMat = RayTracingMaterial.wrap( diffuseGroundMaterial() ).toVar();

					// Cosine-weighted hemisphere BRDF sample about the plane normal (0,1,0); the helper
					// puts cosθ along N, so bDir.y == cosθ.
					const bXi = getRandomSample2D( _pixelCoord, int( 0 ), dimBase.add( int( 7 ) ), rngState, resolution, frame ).toVar();
					const bDir = cosineWeightedSample( planeN, bXi ).toVar();
					const bPdf = bDir.y.mul( PI_INV ).toVar(); // cosθ / π
					const bVal = vec3( PI_INV ); // albedo(1) / π

					// Reuse the full NEE estimator; the diffuse BRDF is constant and cancels in the
					// ratio, so this yields an irradiance-weighted shadow density across all lights + env.
					const dual = DirectLightingDual.wrap( calculateDirectLightingUnified(
						planePoint, planeN, planeN, planeMat, planeV,
						bDir, bPdf, bVal,
						bounceIndex, rngState,
						_pixelCoord, resolution, frame, dimBase,
						directionalLightsBuffer, numDirectionalLights,
						areaLightsBuffer, numAreaLights,
						pointLightsBuffer, numPointLights,
						spotLightsBuffer, numSpotLights,
						bvhBuffer, triangleBuffer, materialBuffer,
						envTexture, environmentIntensity, envMatrix,
						envCDFTexture,
						envTotalSum, envResolution,
						enableEnvironmentLight,
						tslBool( true ), // wantUnoccluded
						vec3( 0.0 ), planeN, float( 0.0 ),
						hasSun, sunDirection, sunRadiance, sunParams,
					) ).toVar();

					const lumShad = max( dot( dual.shadowed, REC709_LUMINANCE_COEFFICIENTS ), float( 0.0 ) );
					const lumLit = max( dot( dual.unoccluded, REC709_LUMINANCE_COEFFICIENTS ), float( 0.0 ) ).toVar();
					const ratio = clamp( lumShad.div( max( lumLit, float( CATCHER_LUMA_FLOOR ) ) ), 0.0, 1.0 ).toVar();
					// Coverage gate: where no light reaches the plane there is no shadow to catch —
					// force ratio=1 (no darkening) so unlit ground reads as plain background, not spurious black.
					If( lumLit.lessThan( float( CATCHER_COVERAGE_MIN ) ), () => {

						ratio.assign( 1.0 );

					} );

					// Adaptive output (matches Arnold's scene_background / Cycles shadow catcher): the catcher
					// respects the current background mode instead of forcing transparency.
					//  • Transparent background → emit a matte (rgb=0, alpha=1−ratio); the shadow rides alpha
					//    and composites as backplate·ratio over an external plate.
					//  • Visible background     → composite the shadow into RGB: show the environment this
					//    camera ray would otherwise see, darkened by the shadow ratio (alpha=1). The HDRI stays
					//    visible; at the horizon ratio→1 so the catcher meets the sky with no seam.
					// Sample the background via the SAME shared helper the miss branch uses, so the
					// catcher seamlessly continues the visible environment (with ground projection on it
					// must bend identically, else a bright horizon seam / mismatched ground appears).
					const catcherEnvDir = groundProjectedEnvDir(
						origin, direction, groundProjectionEnabled, groundProjectionRadius, groundProjectionHeight, groundProjectionLevel,
					).toVar();
					// force-enable the sampler (pass 1.0): the visible backdrop is decoupled from env-lighting,
					// so the catcher continues the HDRI even when the environment isn't used as a light.
					// Only sample the env where it's actually shown as the catcher backdrop (showBackground); in
					// color/transparent mode the catcher composites over backgroundColor / alpha, so the (up to
					// N-tap) env work would be discarded. Blur matches the miss branch via the shared helper.
					const envBehind = vec3( 0.0 ).toVar();
					If( showBackground, () => {

						If( backgroundBlurriness.greaterThan( 0.0 ), () => {

							envBehind.assign( sampleEnvBlurred( catcherEnvDir, backgroundBlurriness.mul( 1.3 ), backgroundBlurSamples, rngState, _pixelCoord ) );

						} ).Else( () => {

							envBehind.assign( sampleEnvironment( {
								tex: envTexture,
								samp: sampler( envTexture ),
								direction: catcherEnvDir,
								environmentMatrix: envMatrix,
								environmentIntensity,
								enableEnvironmentLight: float( 1.0 ),
							} ).xyz );

						} );

					} );
					// Background mode: env image (showBackground) or the solid backgroundColor (color mode).
					const bgColor = select( showBackground, envBehind.mul( backgroundIntensity ), backgroundColor );
					const outRgb = select( transparentBackground, vec3( 0.0 ), bgColor.mul( ratio ) );
					const outAlpha = select( transparentBackground, float( 1.0 ).sub( ratio ), float( 1.0 ) );

					// The catcher is a real ground surface for the denoiser — write the plane's normal/depth
					// + a neutral albedo (black albedo would break OIDN demodulation) and mark the pixel a
					// valid surface, so OIDN/NRD don't smear the caught shadow as a background miss.
					if ( aux ) If( aux, () => {

						const planeDepth = computeNDCDepth( { worldPos: planePoint, cameraProjectionMatrix, cameraViewMatrix } );
						writeGBuffer( gBufferRW, pixelIndex, planeN, planeDepth, vec3( 1.0 ) );

					} );

					writeRayRadiance( rayBufferRW, rayID, vec4( outRgb, outAlpha ) );
					// DDFA: the plane's aux (written above) is a committed surface — lock it (cosmetic; ray dies here).
					writeRayDirFlags( rayBufferRW, rayID, direction, flags.bitOr( uint( RAY_FLAG.AUX_LOCKED ) ).bitAnd( uint( ~ RAY_FLAG.ACTIVE ) ) );
					persistRng();
					Return();

				} );

			} );

		} );

		// Fog and volumes, outside glass and subsurface media. The fog's segment takes the point and spot lights and the
		// emitters; a free flight ending before the hit (or the sky) is a scatter, which takes the other lights — in a
		// volume all of them — and continues along a phase-function draw. Volumes give their light up to it.
		if ( fog || volumes ) If( int( readMediumStack( rayBufferRW, rayID ).stackDepth ).equal( 0 ), () => {

			const sample1D = ( d ) => getRandomSample1D( _pixelCoord, int( 0 ), dimBase.add( int( d ) ), rngState, resolution, frame );
			const sample2D = ( d ) => getRandomSample2D( _pixelCoord, int( 0 ), dimBase.add( int( d ) ), rngState, resolution, frame );
			const stop = () => {

				writeRayRadiance( rayBufferRW, rayID, currentRadiance );
				writeRayDirFlags( rayBufferRW, rayID, direction, flags.bitAnd( uint( ~ RAY_FLAG.ACTIVE ) ) );
				persistRng();
				Return();

			};

			// Where the path scatters (the segment's end if it does not), and in what: 0 nothing, 1 the fog, 2 a volume.
			const scatterT = min( hitDist, float( 1e30 ) ).toVar();
			const medium = int( 0 ).toVar();
			const scatterColor = ( fog ? vec3( fog.color ) : vec3( 1.0 ) ).toVar();
			const scatterG = ( fog ? float( fog.anisotropy ) : float( 0.0 ) ).toVar();
			const fogRange = fog ? fogSpan( origin, direction, scatterT, fog.boxMin, fog.boxMax ).toVar() : null;
			const inFog = fog ? fogRange.y.greaterThan( fogRange.x ).toVar() : null;
			if ( fog ) If( inFog, () => {

				const t = fogFreeFlight( fog, origin, direction, fogRange.x, fogRange.y, log( float( 1.0 ).sub( sample1D( FOG_DIM.DISTANCE ) ) ).negate() ).toVar();
				If( t.lessThan( fogRange.y ), () => {

					scatterT.assign( t );
					medium.assign( 1 );

				} );

			} );

			if ( volumes ) {

				const flight = volumeFreeFlight( volumes, origin, direction, scatterT, sample1D( FOG_DIM.VOLUME_DISTANCE ), rngState );
				If( flight.index.greaterThanEqual( int( 0 ) ), () => {

					scatterT.assign( flight.t );
					medium.assign( 2 );
					const scattering = volumeMedium( volumes, flight.index );
					scatterColor.assign( scattering.color );
					scatterG.assign( scattering.anisotropy );

				} );

			}

			const giScale = select( bounceIndex.greaterThan( 0 ), globalIlluminationIntensity, float( 1.0 ) );
			const regularized = ( radiance ) => regularizePathContribution( throughput.mul( radiance ).mul( giScale ), float( bounceIndex ), fireflyThreshold, int( accumFrame ) );
			if ( volumes?.emission ) currentRadiance.assign( vec4( currentRadiance.xyz.add( regularized( volumeEmission( volumes, origin, direction, scatterT, rngState ) ) ), currentRadiance.w ) );

			const scatters = medium.greaterThan( int( 0 ) ).toVar();
			// Past the bounce budget only emission is wanted: neither a segment's light nor a scatter is seen.
			const emissionOnly = flags.bitAnd( uint( RAY_FLAG.EMISSION_ONLY ) ).notEqual( uint( 0 ) );
			If( emissionOnly.and( scatters ), stop );

			const scatterPoint = origin.add( direction.mul( scatterT ) ).toVar();
			const emitters = useEmissiveNEE ? {
				enabled: enableEmissiveTriangleSampling.equal( int( 1 ) ).and( emissiveTriangleCount.greaterThan( int( 0 ) ) ),
				rngState, samplerArgs: [ _pixelCoord, resolution, frame, dimBase ],
				lightBVHNodeCount, lightBuffer, vec4Offset: emissiveVec4Offset, count: emissiveTriangleCount, totalPower: emissiveTotalPower,
				triangleBuffer, bvhBuffer, boost: emissiveBoost, pdf: emissiveNEEPdf,
			} : null;
			const slots = [];
			if ( fog ) {

				const segment = fogSegmentLight( {
					enabled: emissionOnly.not().and( inFog ), origin, dir: direction, near: fogRange.x, far: fogRange.y, g: fog.anisotropy, fog, lamps, sample1D, sample2D, emitters,
				} );
				// The volumes between the ray's start and the segment's point dim its light on the way back.
				if ( volumes ) If( segment.value.x.add( segment.value.y ).add( segment.value.z ).greaterThan( 0.0 ), () => {

					segment.value.mulAssign( volumeTransmittance( volumes, origin, direction, dot( segment.from.sub( origin ), direction ) ) );

				} );
				slots.push( segment );

			}

			slots.push( ...fogScatterLight( {
				enabled: scatters, p: scatterPoint, dir: direction, g: scatterG, fog: { color: scatterColor }, sample1D, sample2D, lamps,
				env: {
					enabled: enableEnvironmentLight, totalSum: envTotalSum, cdf: envCDFTexture, matrix: envMatrix, resolution: envResolution,
					texture: envTexture, intensity: environmentIntensity,
				},
				sun: { hasSun, direction: sunDirection, radiance: sunRadiance, params: sunParams },
			} ) );
			if ( volumes ) slots.push( pointScatterLight( {
				enabled: medium.equal( int( 2 ) ), p: scatterPoint, dir: direction, g: scatterG, color: scatterColor, lamps, emitters, sample1D, sample2D,
			} ) );
			const light = traceFogLight( slots,
				( from, L, maxDist ) => traceShadowRay( from, L, maxDist, bvhBuffer, triangleBuffer, materialBuffer ),
				picksLights ? shadowRays : null, picksLights ? sample1D( FOG_DIM.SHADOW_PICK ) : null );
			currentRadiance.assign( vec4( currentRadiance.xyz.add( regularized( light.direct ) ).add( regularized( light.emitted ) ), currentRadiance.w ) );

			If( scatters, () => {

				throughput.mulAssign( scatterColor );

				if ( aux ) If( aux.and( flags.bitAnd( uint( RAY_FLAG.AUX_LOCKED ) ).equal( uint( 0 ) ) ), () => {

					const depth = select( bounceIndex.equal( 0 ),
						computeNDCDepth( { worldPos: scatterPoint, cameraProjectionMatrix, cameraViewMatrix } ),
						gbDecodeNormalDepth( readGBuffer( gBufferRW, pixelIndex ) ).w );
					writeGBuffer( gBufferRW, pixelIndex, direction.negate(), depth, clamp( scatterColor.mul( featCarry ), vec3( 0.0 ), vec3( 1.0 ) ), null, guideUnlikely() );
					flags.assign( flags.bitOr( uint( RAY_FLAG.AUX_LOCKED ) ) );

				} );

				const newDir = sampleHenyeyGreenstein( direction, scatterG, sample2D( FOG_DIM.DIRECTION ) ).toVar();
				const phasePdf = henyeyGreenstein( dot( direction, newDir ), scatterG ).toVar();

				If( cameraDepth.greaterThanEqual( int( 3 ) ), () => {

					const survive = clamp( max( max( throughput.x, throughput.y ), throughput.z ), 0.05, 1.0 ).toVar();
					If( sample1D( 3 ).greaterThan( survive ), stop );
					throughput.divAssign( survive );

				} );

				// Like an opaque scatter: the sky past it is light, not the backdrop, and the sun's NEE here draws any direction.
				flags.assign( flags.sub( flags.bitAnd( uint( RAY_FLAG.UNDER_SURFACE ) ) )
					.bitOr( uint( RAY_FLAG.REDIRECTED | RAY_FLAG.HAS_HIT_OPAQUE | RAY_FLAG.SUN_NEE | ( regularize ? RAY_FLAG.ROUGH_PATH : 0 ) ) ) );
				If( cameraDepth.greaterThanEqual( maxBounceCount ), () => {

					flags.assign( flags.bitOr( uint( RAY_FLAG.EMISSION_ONLY | RAY_FLAG.AUX_LOCKED ) ) );

				} );
				writeRayOriginMeta( rayBufferRW, rayID, scatterPoint, cameraDepth.add( 1 ), sssSteps, transparentCount );
				writeRayDirFlags( rayBufferRW, rayID, newDir, flags );
				writeRayThroughputPdf( rayBufferRW, rayID, throughput, phasePdf );
				writeRayRadiance( rayBufferRW, rayID, currentRadiance );
				persistRng();
				Return();

			} );

		} );

		If( hitDist.greaterThan( MISS_DIST ), () => {

			if ( bdpt ) If( isLight, () => {

				writeRayDirFlags( rayBufferRW, rayID, direction, flags.bitAnd( uint( ~ RAY_FLAG.ACTIVE ) ) );
				Return();

			} );

			// Background and environment-lighting are decoupled (independent axes):
			//  • Visible backdrop: a PRIMARY ray draws the env image only when showBackground — regardless
			//    of enableEnvironmentLight (so you can show the HDRI without it lighting the scene).
			//  • Env as a light: SECONDARY bounces add the env (implicit MIS hit) only when enableEnvironmentLight.
			// Backdrop-view = the ray still travels the original camera direction (only alpha/transparent
			// passthrough since the camera). This — NOT bounceIndex==0 — is the correct test for "the env here
			// is the direct backdrop", so env seen through alpha-cutout foliage holes is treated identically to
			// the open sky (blur, intensity, show/hide, color-mode, ground projection all match).
			// isBackdropView was captured at arrival (above) so it survives the REDIRECTED bitOr on opaque hits.
			// A camera path out to the sky: where light from infinity gets in (LightGuide.js).
			if ( bdpt ) If( isBackdropView.not().and( isLight.not() ), () => {

				recordEscape( counters, bdpt, direction, origin );

			} );

			const wantBackdrop = isBackdropView.and( showBackground ); // draw env image as backdrop
			const wantEnvLight = isBackdropView.not().and( enableEnvironmentLight ); // env as light on redirected bounces

			// DDFA: env colour a redirected ray escaping to the environment sees (e.g. smooth glass over
			// sky). Committed (tinted by featCarry) into the aux G-buffer before the miss Return below.
			const escapedAuxAlbedo = aux ? vec3( 0.0 ).toVar() : null;

			If( wantBackdrop.or( wantEnvLight ), () => {

				// Ground projection bends the backdrop-view env lookup onto a projected sphere+disk so the lower
				// env hemisphere reads as a ground plane. Backdrop-view only (incl. through alpha-cutout holes,
				// since they keep the camera direction); redirected bounces see the raw envmap as a light. The
				// shared helper (also used by the shadow catcher) keeps the two in lockstep.
				const envDir = direction.toVar();
				If( isBackdropView, () => {

					envDir.assign( groundProjectedEnvDir(
						origin, direction, groundProjectionEnabled, groundProjectionRadius, groundProjectionHeight, groundProjectionLevel,
					) );

				} );

				// Backdrop-view rays blur the env (cone jitter, shared helper); redirected env-light bounces take
				// the sharp Else. force-enable the sampler (pass 1.0): the wantBackdrop/wantEnvLight gate above
				// already decided visibility, so the backdrop shows the HDRI even when env-lighting is off.
				// Direction-space jitter keeps the blur free of equirect pole/seam artifacts; accumulation
				// converges the noise. Opt-in — blurriness 0 takes the sharp Else (zero cost).
				const envColor = vec3( 0.0 ).toVar();
				If( isBackdropView.and( backgroundBlurriness.greaterThan( 0.0 ) ), () => {

					envColor.assign( sampleEnvBlurred( envDir, backgroundBlurriness.mul( 1.3 ), backgroundBlurSamples, rngState, _pixelCoord ) );

				} ).Else( () => {

					envColor.assign( sampleEnvironment( {
						tex: envTexture,
						samp: sampler( envTexture ),
						direction: envDir,
						environmentMatrix: envMatrix,
						environmentIntensity,
						enableEnvironmentLight: float( 1.0 ),
					} ).xyz );

				} );

				// DDFA: remember the (clamped) env colour this escaped ray sees, for the redirected-escape
				// aux commit below (tinted by the accumulated see-through throughput).
				if ( aux ) escapedAuxAlbedo.assign( clamp( envColor, vec3( 0.0 ), vec3( 1.0 ) ) );

				// MIS weight for implicit env hit — prevents double-counting with NEE
				const envMisWeight = float( 1.0 ).toVar();
				if ( bdpt ) If( isBackdropView.not(), () => {

					// Georgiev (43) for the environment at infinity, from the exact table its NEE and light paths draw from.
					const pdfW = select( bdpt.envTable.greaterThan( uint( 0 ) ), environmentPdfExact( envCDFTexture, envMatrix, envResolution, direction ), float( 0.0 ) ).toVar();
					const directPdfW = select( flags.bitAnd( uint( RAY_FLAG.SUN_NEE ) ).notEqual( uint( 0 ) ), pdfW, float( 0.0 ) );
					const emissionPdfW = select( bdpt.lightPaths.greaterThan( uint( 0 ) ),
						bdpt.envPick.mul( pdfW ).mul( guidedDiscPdf( bdpt, bdpt.guideTexture, direction, origin ) ), float( 0.0 ) );
					envMisWeight.assign( strategyWeight( bdpt.strategyView, STRATEGY.HIT,
						misWeight( float( 0.0 ), mis( directPdfW ).mul( subpath.dVCM ).add( mis( emissionPdfW ).mul( subpath.dVC ) ) ) ) );

				} );
				else If( isBackdropView.not(), () => {

					const prevBouncePdf = readRayPdf( rayBufferRW, rayID );
					If( prevBouncePdf.greaterThan( 0.0 ).and( envTotalSum.greaterThan( 0.0 ) ), () => {

						const envPdf = environmentPdfExact( envCDFTexture, envMatrix, envResolution, direction ).toVar();
						If( envPdf.greaterThan( 0.0 ), () => {

							envMisWeight.assign( balanceHeuristic( { pdf1: prevBouncePdf, pdf2: envPdf } ) ); // megakernel parity (PathTracerCore.js:774): env NEE also uses balance

						} );

					} );

				} );

				const envGiScale = select( isBackdropView.not(), globalIlluminationIntensity, float( 1.0 ) );
				const envScale = select( isBackdropView, backgroundIntensity, envMisWeight.mul( envGiScale ) );

				// Firefly-suppress the env contribution (megakernel parity: PathTracerCore.js:780). Without
				// this, indirect bounces escaping to a bright environment are unsuppressed spikes that OIDN
				// smears into white blobs. The miss branch Return()s before the hit-branch clamp (~line 712),
				// so it must be applied here.
				// Firefly path length: a backdrop view (incl. through alpha-cutout holes) is a DIRECT view of the
				// sky → use 0 (loosest clamp, same as the open-sky bounce-0 backdrop) so a bright HDRI sun doesn't
				// read dimmer behind foliage cutouts than beside them. Only redirected GI bounces get the tighter
				// path-length threshold.
				const fireflyPathLen = select( isBackdropView, float( 0.0 ), float( bounceIndex ) );
				currentRadiance.assign( vec4(
					currentRadiance.xyz.add(
						regularizePathContribution(
							throughput.mul( envColor ).mul( envScale ),
							fireflyPathLen, fireflyThreshold, int( accumFrame ),
						),
					),
					currentRadiance.w
				) );

				// The sun disc; on a redirected ray, the partner of the sending vertex's sun NEE. A blurred
				// backdrop gets a smooth falloff: a hard-edged cone reads as a white coin.
				If( hasSun, () => {

					const sunL = vec3( 0.0 ).toVar();
					If( isBackdropView.and( backgroundBlurriness.greaterThan( 0.0 ) ), () => {

						const blurAngle = backgroundBlurriness.mul( 1.3 ).toVar();
						const angle = acos( clamp( dot( normalize( envDir ), sunDirection ), - 1.0, 1.0 ) );
						If( angle.lessThan( blurAngle ), () => {

							const falloff = float( 1.0 ).sub( angle.div( blurAngle ).pow( 2 ) ).pow( 2 );
							// ∫ falloff dΩ = π θb² / 3 for a small cone.
							sunL.assign( sunRadiance.mul( environmentIntensity ).mul( sunParams.y ).mul( falloff ).mul( 3 / Math.PI ).div( blurAngle.mul( blurAngle ) ) );

						} );

					} ).Else( () => {

						sunL.assign( sunRadianceToward( normalize( envDir ), sunDirection, sunRadiance, sunParams ).mul( environmentIntensity ) );

					} );
					If( sunL.x.add( sunL.y ).add( sunL.z ).greaterThan( 0.0 ), () => {

						const sunW = float( 1.0 ).toVar();
						if ( bdpt ) {

							// Georgiev (43) for a light at infinity: no distance, and NEE's density is solid angle.
							If( isBackdropView.not(), () => {

								const directPdfW = select( flags.bitAnd( uint( RAY_FLAG.SUN_NEE ) ).notEqual( uint( 0 ) ), float( 1.0 ).div( sunParams.y ), float( 0.0 ) );
								const emissionPdfW = select( bdpt.lightPaths.greaterThan( uint( 0 ) ),
									sunEmissionPdf( bdpt, sunParams, guidedDiscPdf( bdpt, bdpt.guideTexture, direction, origin ) ), float( 0.0 ) );
								sunW.assign( strategyWeight( bdpt.strategyView, STRATEGY.HIT,
									misWeight( float( 0.0 ), mis( directPdfW ).mul( subpath.dVCM ).add( mis( emissionPdfW ).mul( subpath.dVC ) ) ) ) );

							} );

						} else {

							If( isBackdropView.not().and( flags.bitAnd( uint( RAY_FLAG.SUN_NEE ) ).notEqual( uint( 0 ) ) ), () => {

								sunW.assign( powerHeuristic( { pdf1: readRayPdf( rayBufferRW, rayID ), pdf2: float( 1.0 ).div( sunParams.y ) } ) );

							} );

						}

						const vertex = max( bounceIndex.sub( 1 ), int( 0 ) );
						const sunScale = select( isBackdropView, backgroundIntensity,
							sunW.mul( select( vertex.greaterThan( int( 0 ) ), globalIlluminationIntensity, float( 1.0 ) ) ) );
						currentRadiance.assign( vec4(
							currentRadiance.xyz.add(
								regularizePathContribution(
									throughput.mul( sunL ).mul( sunScale ),
									select( isBackdropView, float( 0.0 ), float( vertex ) ), fireflyThreshold, int( accumFrame ),
								),
							),
							currentRadiance.w
						) );

					} );

				} );

			} );

			// Solid-color backdrop ('color' mode): a primary ray that doesn't show the env image and isn't
			// transparent fills with backgroundColor (default black). Tinted by throughput so it reads
			// correctly behind colored glass, matching the env-backdrop path.
			If( isBackdropView.and( showBackground.not() ).and( transparentBackground.not() ), () => {

				currentRadiance.assign( vec4(
					currentRadiance.xyz.add( throughput.mul( backgroundColor ) ),
					currentRadiance.w
				) );

			} );

			// Transparent-bg alpha: see-through only if the ray escaped WITHOUT ever hitting opaque
			// geometry (megakernel parity: PathTracerCore.js:784). A secondary bounce off an opaque
			// surface that escapes to env keeps alpha 1 (HAS_HIT_OPAQUE set), so glass-in-front-of-an-
			// object stays opaque while glass-in-front-of-sky exports see-through.
			// Ungated (was transparentBackground-only) so the alpha lane always carries coverage: it is the
			// only hit/miss signal valid at FinalWrite, which accumulates it as is.
			If( flags.bitAnd( uint( RAY_FLAG.HAS_HIT_OPAQUE ) ).equal( uint( 0 ) ), () => {

				currentRadiance.w.assign( 0.0 );

			} );

			// DDFA: a redirected ray (specular chain — glass/mirror) that escaped to the environment without
			// ever committing a surface guide commits the env colour it sees, tinted by the accumulated
			// see-through throughput (red glass over sky → sky×red). Normal = the escaped direction (varies
			// per pixel → OIDN sees structure tracking the refracted view); depth kept at the primary hit.
			// AUX_LOCKED-clear alone means "never committed" — the old black-probe is redundant. A direct
			// backdrop (REDIRECTED clear) keeps Generate's black/far default (regression-safe sky guide).
			if ( aux ) If( aux
				.and( flags.bitAnd( uint( RAY_FLAG.AUX_LOCKED ) ).equal( uint( 0 ) ) )
				.and( flags.bitAnd( uint( RAY_FLAG.REDIRECTED ) ).notEqual( uint( 0 ) ) ), () => {

				const gPrev = readGBuffer( gBufferRW, pixelIndex );
				writeGBuffer( gBufferRW, pixelIndex, normalize( direction ), gbDecodeNormalDepth( gPrev ).w, clamp( escapedAuxAlbedo.mul( featCarry ), vec3( 0.0 ), vec3( 1.0 ) ), null, guideUnlikely() );

			} );

			writeRayRadiance( rayBufferRW, rayID, currentRadiance );
			writeRayDirFlags( rayBufferRW, rayID, direction, flags.bitAnd( uint( ~ RAY_FLAG.ACTIVE ) ) );
			Return();

		} );

		// On the triangle's plane: Extend stores the distance to it (ExtendKernel).
		const hitPoint = origin.add( direction.mul( hitDist ) ).toVar();
		// Vertex merging: a merge here, weighed in every sum this vertex ends or scatters (none where the camera does not merge).
		if ( bdpt?.merging ) subpath.vm = select( isLight.or( cameraMerges( cameraDepth, subpath.dVCM ) ), mergeVmAt( bdpt, hitPoint ), float( 0.0 ) ).toVar();
		const N = normalize( hitNormal ).toVar();
		// The hit record's facet is 11-bit; light tracing's and connections' grazing geometry terms need it exact.
		const exactFacetN = bdpt ? hitFacet( {
			triangleBuffer, bvhBuffer, triIdx: int( hitTriIdx ), instanceLeaf: hitInstance, hitPoint,
			smoothNormal: N, viewDir: direction.negate(), didHit: tslBool( true ), liftEnabled: tslBool( false ),
		} ).faceN : null;

		// Where a lamp's light path first lands: its falloff and a directional gobo apply here.
		const lampLanding = bdpt ? { source: int( - 1 ).toVar(), dist: float( 0.0 ).toVar() } : null;
		const landLampPath = ( dist ) => {

			const start = readLightOrigin( hitBufferRW, rayID );
			const source = int( - 1 ).sub( start.triangle ).toVar();
			If( start.triangle.lessThan( int( 0 ) ).and( source.greaterThanEqual( int( SOURCE.LAMPS ) ) ), () => {

				const type = sourceLampType( bdpt, source ).toVar();
				const index = sourceLampIndex( bdpt, source, type ).toVar();
				If( type.equal( int( LIGHT_TYPE_DIRECTIONAL ) ), () => {

					throughput.mulAssign( sampleDirectionalGoboMask( DirectionalLight.wrap( getDirectionalLight( directionalLightsBuffer, index ) ), hitPoint ) );

				} ).ElseIf( type.equal( int( LIGHT_TYPE_POINT ) ), () => {

					const light = PointLight.wrap( getPointLight( pointLightsBuffer, index ) );
					throughput.mulAssign( getDistanceAttenuation( { lightDistance: dist, cutoffDistance: light.distance, decayExponent: light.decay } ).mul( dist.mul( dist ) ) );

				} ).ElseIf( type.equal( int( LIGHT_TYPE_SPOT ) ), () => {

					const light = SpotLight.wrap( getSpotLight( spotLightsBuffer, index ) );
					throughput.mulAssign( getDistanceAttenuation( { lightDistance: dist, cutoffDistance: light.distance, decayExponent: light.decay } ).mul( dist.mul( dist ) ) );

				} );
				lampLanding.source.assign( source );
				lampLanding.dist.assign( dist );

			} );

		};

		// Georgiev (43) for the rect light a continuation reaches. Lamps are not geometry, so the new ray is tested
		// here, after any scatter, with glass blocking as it does NEE's. `nearPick` gives NEE's pick of it here.
		const bidirectionalAreaHit = ( from, dir, nearPick ) => {

			const nearestT = float( 1e30 ).toVar();
			const nearest = int( - 1 ).toVar();
			Loop( { start: int( 0 ), end: numAreaLights, type: 'int', condition: '<' }, ( { i } ) => {

				const light = AreaLight.wrap( getAreaLight( areaLightsBuffer, i ) );
				If( light.intensity.greaterThan( 0.0 ), () => {

					const t = intersectAreaLight( light, hitPoint, dir ).toVar();
					If( t.greaterThan( 0.0 ).and( t.lessThan( nearestT ) ), () => {

						nearestT.assign( t );
						nearest.assign( i );

					} );

				} );

			} );

			If( nearest.greaterThanEqual( int( 0 ) ), () => {

				const light = AreaLight.wrap( getAreaLight( areaLightsBuffer, nearest ) );
				const cosLight = dot( dir, light.normal ).negate().toVar();
				const toLight = hitPoint.add( dir.mul( nearestT ) ).sub( from ).toVar();
				const len = length( toLight ).toVar();
				const visibility = traceShadowRayRefractiveOpaque(
					from, toLight.div( len ), len.mul( SHADOW_END ), bvhBuffer, triangleBuffer, materialBuffer,
				).toVar();

				If( visibility.greaterThan( 0.0 ).and( cosLight.greaterThan( 0.0 ) ), () => {

					const arrived = { dVCM: subpath.dVCM.toVar(), dVC: subpath.dVC.toVar() };
					misOnHit( arrived, nearestT, cosLight );
					const neePdfA = nearPick
						? nearPick( light ).mul( areaLightDirectPdfW( light, hitPoint, nearestT, cosLight ) ).mul( cosLight ).div( max( nearestT.mul( nearestT ), 1e-30 ) )
						: float( 0.0 );
					const emissionPdf = select( bdpt.lightPaths.greaterThan( uint( 0 ) ),
						sourcePick( bdpt, lampSource( bdpt, int( LIGHT_TYPE_AREA ), nearest ) ).div( max( light.area, 1e-20 ) ).mul( cosLight ).div( Math.PI ), float( 0.0 ) );
					const weight = strategyWeight( bdpt.strategyView, STRATEGY.HIT,
						misWeight( float( 0.0 ), mis( neePdfA ).mul( arrived.dVCM ).add( mis( emissionPdf ).mul( arrived.dVC ) ) ) );

					currentRadiance.assign( vec4(
						currentRadiance.xyz.add(
							regularizePathContribution(
								areaLightRadiance( light ).mul( areaLightSpreadAttenuation( cosLight, light.spread ) ).mul( throughput ).mul( visibility ).mul( weight )
									.mul( select( bounceIndex.greaterThan( 0 ), globalIlluminationIntensity, float( 1.0 ) ) ),
								float( bounceIndex ), fireflyThreshold, int( accumFrame ),
							),
						),
						currentRadiance.w,
					) );

				} );

			} );

		};

		// medium stack read once here; reused by the transparency block below
		const medStack = readMediumStack( rayBufferRW, rayID );
		const mediumStackDepth = int( medStack.stackDepth ).toVar();
		const mediumStack_ior_1 = medStack.ior1.toVar();
		const mediumStack_ior_2 = medStack.ior2.toVar();
		const mediumStack_ior_3 = medStack.ior3.toVar();
		const transTraversals = int( medStack.transTraversals ).toVar();
		// per-ray locked dispersion wavelength (nm; 0 = achromatic), in medium-stack bits 16-31
		const pathWavelength = float( medStack.wavelength ).toVar();

		// in-medium transport: glass (sigmaS==0) absorbs, subsurface (sigmaS>0) random-walk scatters
		If( mediumStackDepth.greaterThan( 0 ), () => {

			const mSigmaA = readMediumSigmaA( rayBufferRW, rayID ).toVar();
			const absorb = () => {

				// glass: Beer-Lambert absorption
				const beer = exp( mSigmaA.mul( hitDist ).negate() ).toVar();
				throughput.mulAssign( beer );
				// DDFA: colored-glass volume tints the deferred aux guide by the same absorption.
				if ( aux ) If( aux.and( flags.bitAnd( uint( RAY_FLAG.AUX_LOCKED ) ).equal( uint( 0 ) ) ), () => {

					featCarry.mulAssign( beer );

				} );

			};

			// Without subsurface materials every medium is glass (scattering 0).
			if ( ! layers.subsurface ) {

				absorb();
				return;

			}

			const sssMed = readSSSMedium( rayBufferRW, rayID );
			const mSigmaS = sssMed.sigmaS.toVar();
			const mG = sssMed.g.toVar();

			If( max( max( mSigmaS.x, mSigmaS.y ), mSigmaS.z ).lessThanEqual( 0.0 ), absorb ).Else( () => {

				// subsurface: chromatic collision-distance sampling
				const mSigmaT = mSigmaA.add( mSigmaS );
				const coll = CollisionSample.wrap( sampleChromaticCollision(
					mSigmaT, mSigmaS, throughput, hitDist, rngState,
					_pixelCoord, resolution, frame, dimBase,
				) ).toVar();
				throughput.mulAssign( coll.weight );

				If( coll.didScatter, () => {

					// scatter via Henyey-Greenstein, continue as a free bounce off the sssSteps budget
					const xi2 = getRandomSample2D( _pixelCoord, int( 0 ), dimBase.add( int( 6 ) ), rngState, resolution, frame );
					const scatterPoint = origin.add( direction.mul( coll.t ) );
					const newDir = sampleHenyeyGreenstein( direction, mG, xi2 ).toVar();
					sssSteps.addAssign( 1 );

					// terminate walk: step cap or Russian roulette
					const rrP = clamp( max( max( throughput.x, throughput.y ), throughput.z ), 0.02, 1.0 ).toVar();
					const terminate = sssSteps.greaterThanEqual( maxSubsurfaceSteps )
						.or( getRandomSample1D( _pixelCoord, int( 0 ), dimBase.add( int( 12 ) ), rngState, resolution, frame ).greaterThan( rrP ) ).toVar();

					If( terminate, () => {

						writeRayRadiance( rayBufferRW, rayID, currentRadiance );
						writeRayDirFlags( rayBufferRW, rayID, direction, flags.bitAnd( uint( ~ RAY_FLAG.ACTIVE ) ) );
						persistRng();
						Return();

					} );

					throughput.divAssign( rrP );

					// free-bounce continuation: ray stays in the same medium, so medium stack + coeffs persist
					// SSS scatter changes direction → no longer the direct backdrop view.
					flags.assign( flags.sub( flags.bitAnd( uint( RAY_FLAG.UNDER_SURFACE ) ) ).bitOr( uint( RAY_FLAG.REDIRECTED | ( regularize ? RAY_FLAG.ROUGH_PATH : 0 ) ) ) );
					writeRayOriginMeta( rayBufferRW, rayID, scatterPoint, cameraDepth, sssSteps, transparentCount );
					writeRayDirFlags( rayBufferRW, rayID, newDir, flags );
					// Free bounce: preserve prevBouncePdf (megakernel leaves it untouched across SSS scatter,
					// PathTracerCore.js:1272 sets it only after an opaque scatter). Writing 1.0 here spuriously
					// fires the next hit's env/emissive MIS, down-weighting SSS-then-env/emitter views.
					writeRayThroughputPdf( rayBufferRW, rayID, throughput, readRayPdf( rayBufferRW, rayID ) );
					writeRayRadiance( rayBufferRW, rayID, currentRadiance );
					persistRng();
					Return();

				} );

				// no scatter: reached boundary, fall through to surface handling

			} );

		} );

		const material = RayTracingMaterial.wrap(
			getMaterial( int( hitMatIdx ), materialBuffer )
		).toVar();
		if ( ! diffuseTransmission ) {

			material.diffuseTransmission.assign( 0.0 );
			material.diffuseTransmissionMapIndex.assign( int( - 1 ) );
			material.diffuseTransmissionColorMapIndex.assign( int( - 1 ) );

		}

		// A layer no material has is 0 in every material; saying so lets the compiler fold what still reads it.
		for ( const layer of [ 'clearcoat', 'sheen', 'iridescence', 'anisotropy', 'subsurface', 'dispersion' ] ) {

			if ( ! layers[ layer ] ) material[ layer ].assign( 0.0 );

		}

		// The segment past the last bounce is traced only for the light it hits: an opaque surface that does not glow
		// ends it before any texture is read (emission is factor × map, so a zero factor is zero).
		If( flags.bitAnd( uint( RAY_FLAG.EMISSION_ONLY ) ).notEqual( uint( 0 ) )
			.and( material.alphaMode.equal( int( 0 ) ) ).and( material.transmission.lessThanEqual( 0.0 ) ).and( material.subsurface.lessThanEqual( 0.0 ) )
			.and( max( max( material.emissive.x, material.emissive.y ), material.emissive.z ).mul( material.emissiveIntensity ).lessThanEqual( 0.0 ) ), () => {

			writeRayRadiance( rayBufferRW, rayID, currentRadiance );
			writeRayDirFlags( rayBufferRW, rayID, direction, flags.bitAnd( uint( ~ RAY_FLAG.ACTIVE ) ) );
			persistRng();
			Return();

		} );

		// displacement: analytical ray-height marching refines hitPoint/UV/normal; no-op without a map
		const samplingUV = hitUV.toVar();
		const displacedNormal = N.toVar();
		const displaced = material.displacementMapIndex.greaterThanEqual( int( 0 ) )
			.and( material.displacementScale.notEqual( 0.0 ) ).toVar();
		If(
			displaced,
			() => {

				const dispRay = Ray( { origin, direction } );
				const dispHit = HitInfo( {
					didHit: true, dst: hitDist, hitPoint, normal: N, uv: hitUV,
					materialIndex: int( hitMatIdx ), meshIndex: int( 0 ),
					triangleIndex: int( hitTriIdx ),
					boxTests: int( 0 ), triTests: int( 0 ),
				} );
				const dispResult = DisplacementResult.wrap( refineDisplacedIntersection(
					dispRay, dispHit, triangleBuffer, material, bounceIndex, bvhBuffer, hitInstance,
				) ).toVar();
				samplingUV.assign( dispResult.uv );
				displacedNormal.assign( dispResult.normal );
				hitPoint.assign( dispResult.hitPoint );

			}
		);

		// Normal-map tangent frame. Only paid for when there is a normal map: the arbitrary
		// cross(up, N) fallback inside processNormal is what runs otherwise.
		const uvTangent = vec4( 0.0 ).toVar();
		const normalMapped = material.normalMapIndex.greaterThanEqual( int( 0 ) );
		If( coatNormals ? normalMapped.or( material.clearcoatNormalMapIndex.greaterThanEqual( int( 0 ) ) ) : normalMapped, () => {

			uvTangent.assign( triangleUVTangent( triangleBuffer, int( hitTriIdx ), N, material.normalTransform, bvhBuffer, hitInstance ) );

		} );

		const bumpAxes = NO_UV_AXES.toVar();
		if ( usesBumpMaps( builder ) ) If( material.bumpMapIndex.greaterThanEqual( int( 0 ) ), () => {

			bumpAxes.assign( triangleUVAxes( triangleBuffer, int( hitTriIdx ), material.bumpTransform, bvhBuffer, hitInstance ) );

		} );

		const matSamples = MaterialSamples.wrap( sampleAllMaterialTextures(
			material, samplingUV, N, uvTangent, bumpAxes,
		) ).toVar();

		const vertexColor = usesVertexColors( triangleBuffer ) && applyVertexColor( {
			tris: triangleBuffer, triIndex: int( hitTriIdx ), hitPoint, bvhBuffer, instanceLeaf: hitInstance,
			albedo: matSamples.albedo, emission: matSamples.emissive,
		} );

		// DDFA: snapshot the UNCLAMPED roughness (before the min-0.05 clamp below) for the specular↔diffuse
		// classification, so a perfect mirror reads 0 (fully specular → defers).
		const rawRough = matSamples.roughness.toVar();

		// BRDF functions read material.color/metalness/roughness, so apply samples here
		material.color.assign( matSamples.albedo );
		material.metalness.assign( matSamples.metalness.clamp( 0.0, 1.0 ) );
		material.roughness.assign( matSamples.roughness.clamp( MIN_ROUGHNESS, 1.0 ) );
		material.sheenRoughness.assign( material.sheenRoughness.clamp( 0.05, 1.0 ) ); // megakernel parity (PathTracerCore.js:1060): sample/PDF mismatch at sheenRoughness~0

		// Anisotropy + extension maps carry no per-slot transform of their own, so reuse the material's
		// albedo UV-transform (KHR_texture_transform). Extension/aniso textures nearly always share the
		// base UV set + transform, so this aligns tiled/offset maps (e.g. SheenCloth's 30× sheen weave)
		// instead of sampling at raw 1× UV. Identity albedo transform → same as raw UV (safe no-op).
		const extUV = mapUV( samplingUV, material.albedoTransform ).toVar();

		// Fold the anisotropy texture (if any) into the scalar anisotropy/rotation used by the BRDF
		if ( layers.anisotropy ) If( material.anisotropyMapIndex.greaterThanEqual( int( 0 ) ), () => {

			const aniso = processAnisotropyMap( material, extUV ).toVar();
			material.anisotropy.assign( aniso.x );
			material.anisotropyRotation.assign( aniso.y );

		} );

		// Fold the glTF extension textures (transmission/clearcoat/sheen/iridescence/specular) into
		// their scalar factors. `material` is the shared mutable struct that flows into BOTH the
		// BRDF-sample path and the NEE evaluator, so modulating here covers every consumer at once.
		const extMaps = ExtMapResult.wrap( applyExtensionMaps( material, extUV ) ).toVar();
		material.transmission.assign( extMaps.transmission );
		material.clearcoat.assign( extMaps.clearcoat );
		material.clearcoatRoughness.assign( extMaps.clearcoatRoughness );
		material.sheenColor.assign( extMaps.sheenColor );
		material.sheenRoughness.assign( extMaps.sheenRoughness );
		material.iridescence.assign( extMaps.iridescence );
		material.iridescenceThicknessRange.assign( vec2( material.iridescenceThicknessRange.x, extMaps.iridescenceThickness ) );
		material.specularIntensity.assign( extMaps.specularIntensity );
		material.specularColor.assign( extMaps.specularColor );
		material.diffuseTransmission.assign( extMaps.diffuseTransmission );
		material.diffuseTransmissionColor.assign( extMaps.diffuseTransmissionColor );
		material.diffuseRoughness.assign( extMaps.diffuseRoughness );

		// The authored roughness too, so a mirror it roughens is no longer the delta lobe below.
		if ( regularize ) If( flags.bitAnd( uint( RAY_FLAG.ROUGH_PATH ) ).notEqual( uint( 0 ) ), () => {

			rawRough.assign( regularizeRoughness( rawRough ) );
			material.roughness.assign( regularizeRoughness( material.roughness ) );
			material.clearcoatRoughness.assign( regularizeRoughness( material.clearcoatRoughness ) );

		} );

		// Below the floor the GGX peak is past f32, so a plain reflector reflects exactly: roughness 0
		// is the delta-lobe marker the sampler and evaluator read. The other lobes keep the floor.
		If( rawRough.lessThan( MIN_ROUGHNESS ).and( material.anisotropy.equal( 0.0 ) ).and( material.clearcoat.equal( 0.0 ) )
			.and( material.transmission.equal( 0.0 ) ).and( material.subsurface.equal( 0.0 ) ), () => {

			material.roughness.assign( 0.0 );

		} );

		const albedo = matSamples.albedo.toVar();
		If(
			displaced,
			() => {

				N.assign( normalize( displacedNormal.add( matSamples.normal.sub( normalize( hitNormal ) ) ) ) );

			}
		).Else( () => {

			N.assign( matSamples.normal );

		} );

		// The coat's own normal, as glTF and three.js have it: the surface's (displaced), never the base's maps, or its own
		// map's, which shares the base map's transform and tangent.
		if ( coatNormals ) If( material.clearcoat.greaterThan( 0.0 ), () => {

			material.clearcoatNormal.assign( displacedNormal );
			If( material.clearcoatNormalMapIndex.greaterThanEqual( int( 0 ) ), () => {

				const smoothN = normalize( hitNormal ).toVar();
				const mapped = perturbNormal( smoothN, material.clearcoatNormalMapIndex, material.clearcoatNormalScale,
					mapUV( samplingUV, material.normalTransform ), uvTangent, material.normalTransform ).toVar();
				material.clearcoatNormal.assign( select( displaced, normalize( displacedNormal.add( mapped.sub( smoothN ) ) ), mapped ) );

			} );

		} );

		// ─── DDFA classification (Cycles smoothstep-by-roughness, not a hard binary) ───
		// nonspec fraction over a 2-pseudo-closure model: a Lambert closure (weight 1-metal, fully diffuse)
		// + a glossy/glass closure (weight metal·(1-trans)+trans, classified by roughness). Commit the aux at
		// the first surface with a meaningful diffuse response (nonspec≥0.25); smooth glass/mirror defers.
		// featPrefix = the tint accumulated BEFORE this surface (read-only for this bounce's commits).
		const metal = material.metalness.toVar();
		const trans = material.transmission.toVar();
		const roughFrac = smoothstep( float( 0.0 ), float( 0.15 ), rawRough ).toVar();
		const auxCommit = aux ? clamp(
			float( 1.0 ).sub( metal ).mul( float( 1.0 ).sub( trans ) )
				.add( roughFrac.mul( metal.mul( float( 1.0 ).sub( trans ) ).add( trans ) ) ),
			0.0, 1.0,
		).greaterThanEqual( float( 0.25 ) ).toVar() : null;
		const featPrefix = aux ? featCarry.toVar() : null;

		// DDFA terminal fallback: a ray dying while still deferring (e.g. a mirror maze) commits its last
		// surface instead of leaving a black guide OIDN would demod-amplify.
		// Plain JS inliner, not an Fn — it closes over albedo/featPrefix/flags .toVar()s.
		const commitDeferredAux = ( normal ) => {

			if ( aux ) If( aux.and( flags.bitAnd( uint( RAY_FLAG.AUX_LOCKED ) ).equal( uint( 0 ) ) ), () => {

				const primaryDepth = gbDecodeNormalDepth( readGBuffer( gBufferRW, pixelIndex ) ).w;
				writeGBuffer( gBufferRW, pixelIndex, normal, primaryDepth, clamp( albedo.mul( featPrefix ), vec3( 0.0 ), vec3( 1.0 ) ), null, guideUnlikely() );

			} );

		};

		// Deactivate the ray, keeping the radiance already gathered at this vertex.
		const terminatePath = () => {

			writeRayRadiance( rayBufferRW, rayID, currentRadiance );
			writeRayDirFlags( rayBufferRW, rayID, direction, flags.bitAnd( uint( ~ RAY_FLAG.ACTIVE ) ) );
			persistRng();

		};

		// first-hit MRT data (bounce 0 only): write the primary DEPTH now with the default normal/albedo.
		// The real normal/albedo are committed by the DDFA decision blocks below (which re-pack this depth);
		// they may defer through smooth glass/mirror and commit at the first diffuse-enough surface or the env.
		if ( aux ) If( bounceIndex.equal( 0 ).and( aux ), () => {

			const linearDepth = computeNDCDepth( {
				worldPos: hitPoint,
				cameraProjectionMatrix,
				cameraViewMatrix,
			} );
			writeGBuffer( gBufferRW, pixelIndex, vec3( 0.0, 0.0, 1.0 ), linearDepth, vec3( 0.0 ) );

		} );

		// transparency / refraction (medium stack + wavelength read at the hit, above)
		const currentMediumIOR = float( 1.0 ).toVar();
		const previousMediumIOR = float( 1.0 ).toVar();
		If( mediumStackDepth.equal( 1 ), () => {

			currentMediumIOR.assign( mediumStack_ior_1 );

		} ).ElseIf( mediumStackDepth.equal( 2 ), () => {

			currentMediumIOR.assign( mediumStack_ior_2 );
			previousMediumIOR.assign( mediumStack_ior_1 );

		} ).ElseIf( mediumStackDepth.equal( 3 ), () => {

			currentMediumIOR.assign( mediumStack_ior_3 );
			previousMediumIOR.assign( mediumStack_ior_2 );

		} );

		// A relative IOR is the surface's own ratio, inside over outside: what is around it does not enter.
		const relativeIOR = usesRelativeIOR( builder ) ? material.relativeIOR.greaterThan( 0.5 ) : null;
		if ( relativeIOR ) If( relativeIOR, () => {

			currentMediumIOR.assign( 1.0 );
			previousMediumIOR.assign( 1.0 );

		} );

		// A displaced normal leans with the relief: the triangle says which side the ray arrives from.
		const entering = dot( direction, N ).lessThan( 0.0 ).toVar();
		If( displaced, () => {

			const winding = windingNormal( triangleBuffer, bvhBuffer, int( hitTriIdx ), hitInstance );
			entering.assign( dot( direction, winding ).mul( dot( winding, hitNormal ) ).lessThan( 0.0 ) );

		} );

		const currentRay = Ray( { origin, direction } );
		const interaction = MaterialInteractionResult.wrap( handleMaterialTransparency(
			currentRay, N, entering, material, rngState,
			_pixelCoord, resolution, frame, dimBase,
			int( transTraversals ),
			currentMediumIOR, previousMediumIOR,
			pathWavelength,
		) ).toVar();

		// persist any wavelength locked on a fresh dispersive transmission; identity write otherwise
		pathWavelength.assign( interaction.pathWavelength );

		// ─── DDFA aux decision at a transmissive / alpha / SSS interaction. Runs for BOTH the continuing and
		// the BLEND fall-through paths, so it sits before If(continueRay). If/ElseIf chaining so BLEND wins
		// over the transmission branch (fixes the BLEND-glass per-frame flicker + the BLEND+transmission case). ───
		if ( aux ) If( aux.and( flags.bitAnd( uint( RAY_FLAG.AUX_LOCKED ) ).equal( uint( 0 ) ) ), () => {

			const primaryDepth = gbDecodeNormalDepth( readGBuffer( gBufferRW, pixelIndex ) ).w;
			// N here is the mapped normal — faceforward it (a ray exiting glass sees a back-facing N).
			const Nff = select( dot( N, direction.negate() ).lessThan( 0.0 ), N.negate(), N ).toVar();
			const auxAlbedo = clamp( albedo.mul( featPrefix ), vec3( 0.0 ), vec3( 1.0 ) ).toVar();

			let auxCases = If( material.alphaMode.equal( int( 2 ) ), () => {

				// BLEND: deterministic own-surface commit on BOTH stochastic skip + shade frames (no flicker).
				writeGBuffer( gBufferRW, pixelIndex, Nff, primaryDepth, auxAlbedo, null, guideUnlikely() );
				flags.assign( flags.bitOr( uint( RAY_FLAG.AUX_LOCKED ) ) );

			} ).ElseIf( interaction.isAlphaSkip, () => {

				// MASK cutout passthrough: keep deferring, tint unchanged (backdrop through the hole commits later).

			} );
			if ( layers.subsurface ) auxCases = auxCases.ElseIf( interaction.isSubsurface, () => {

				// SSS boundary: force-commit the skin surface as diffuse.
				writeGBuffer( gBufferRW, pixelIndex, Nff, primaryDepth, auxAlbedo, null, guideUnlikely() );
				flags.assign( flags.bitOr( uint( RAY_FLAG.AUX_LOCKED ) ) );

			} );
			auxCases.ElseIf( interaction.isTransmissive, () => {

				If( auxCommit.or( material.dispersion.greaterThan( 0.0 ) ), () => {

					// frosted / rough / dispersive glass: commit its own surface (deterministic per frame).
					writeGBuffer( gBufferRW, pixelIndex, Nff, primaryDepth, auxAlbedo, null, guideUnlikely() );
					flags.assign( flags.bitOr( uint( RAY_FLAG.AUX_LOCKED ) ) );

				} ).Else( () => {

					// smooth glass: DEFER — tint by the glass colour where the light went through, as the transmission
					// throughput does (achromatic eta²/Fr excluded).
					If( interaction.didReflect.not(), () => {

						featCarry.mulAssign( transmissionTint( albedo ) );

					} );
					// The guide behind glass follows its likelier branch only (NVIDIA's primary surface replacement): a
					// sample sent the other way is marked, as one random pick of the two speckled the guide.
					const crossN = select( entering, N, N.negate() );
					const reflectsMostly = fresnelDielectric( dot( direction.negate(), crossN ),
						select( entering, material.ior.div( currentMediumIOR ), previousMediumIOR.div( material.ior ) ) ).greaterThan( 0.5 );
					If( interaction.didReflect.notEqual( reflectsMostly ), () => {

						flags.assign( flags.bitOr( uint( RAY_FLAG.AUX_UNLIKELY ) ) );

					} );

				} );

			} );
			// else (opaque non-skip): the opaque decision block below handles it (needs the viewer-facing N).

		} );

		If( interaction.continueRay, () => {

			// update medium stack for transmission (not reflection/TIR)
			If( interaction.isTransmissive.and( interaction.didReflect.not() ), () => {

				If( interaction.entering, () => {

					If( mediumStackDepth.lessThan( 3 ), () => {

						mediumStackDepth.addAssign( 1 );
						If( mediumStackDepth.equal( 1 ), () => {

							mediumStack_ior_1.assign( material.ior );

						} );
						If( mediumStackDepth.equal( 2 ), () => {

							mediumStack_ior_2.assign( material.ior );

						} );
						If( mediumStackDepth.equal( 3 ), () => {

							mediumStack_ior_3.assign( material.ior );

						} );

						const enterMedium = () => {

							// precompute Beer-Lambert sigmaA once at enter
							writeMediumSigmaA( rayBufferRW, rayID, select(
								material.attenuationDistance.greaterThan( 0.0 ),
								log( max( material.attenuationColor, vec3( 0.001 ) ) ).negate().div( material.attenuationDistance ),
								vec3( 0.0 ),
							) );
							// sigmaS==0 marks glass → in-medium block takes the Beer-Lambert path, not SSS walk
							writeSSSMedium( rayBufferRW, rayID, vec3( 0.0 ), float( 0.0 ) );

						};

						// Relative (pbrt): only a surface with a volume changes the medium; clear glass keeps the one around it,
						// none when entered from outside every medium.
						if ( relativeIOR ) If( relativeIOR.not().or( material.attenuationDistance.greaterThan( 0.0 ) ).or( mediumStackDepth.equal( 1 ) ), enterMedium );
						else enterMedium();

					} );

				} ).Else( () => {

					If( mediumStackDepth.greaterThan( 0 ), () => {

						mediumStackDepth.subAssign( 1 );

					} );
					// Relative: leaving a volume puts the ray back outside it, in no medium.
					if ( relativeIOR ) If( relativeIOR.and( material.attenuationDistance.greaterThan( 0.0 ) ), () => {

						writeMediumSigmaA( rayBufferRW, rayID, vec3( 0.0 ) );

					} );

				} );

			} );

			// subsurface boundary: push the scattering medium on enter, pop on exit; free bounce
			if ( layers.subsurface ) If( interaction.isSubsurface.and( interaction.didReflect.not() ), () => {

				If( interaction.entering, () => {

					If( mediumStackDepth.lessThan( 3 ), () => {

						mediumStackDepth.addAssign( 1 );
						If( mediumStackDepth.equal( 1 ), () => {

							mediumStack_ior_1.assign( material.ior );

						} );
						If( mediumStackDepth.equal( 2 ), () => {

							mediumStack_ior_2.assign( material.ior );

						} );
						If( mediumStackDepth.equal( 3 ), () => {

							mediumStack_ior_3.assign( material.ior );

						} );

						const ssCoeffs = MediumCoeffs.wrap( subsurfaceCoefficients(
							material.subsurfaceColor, material.subsurfaceRadius, material.subsurfaceRadiusScale,
						) ).toVar();
						// Store extinction−scattering (un-clamped) so the SSS read reconstructs the true sigmaT=1/r
						// (mSigmaA+mSigmaS); the clamped ssCoeffs.sigmaA loses it when subsurfaceColor>1. Equals sigmaA for color≤1.
						writeMediumSigmaA( rayBufferRW, rayID, ssCoeffs.sigmaT.sub( ssCoeffs.sigmaS ) );
						writeSSSMedium( rayBufferRW, rayID, ssCoeffs.sigmaS, clamp( material.subsurfaceAnisotropy, - 0.99, 0.99 ) );

					} );

				} ).Else( () => {

					If( mediumStackDepth.greaterThan( 0 ), () => {

						mediumStackDepth.subAssign( 1 );

					} );

				} );

			} );

			If( interaction.isTransmissive.and( transTraversals.greaterThan( 0 ) ), () => {

				transTraversals.subAssign( 1 );

			} );

			throughput.mulAssign( interaction.throughput );

			// A rough crossing drawn to the wrong side of the surface carries nothing on.
			If( interaction.isTransmissive.and( max( throughput.x, max( throughput.y, throughput.z ) ).lessThanEqual( 0.0 ) ), () => {

				commitDeferredAux( select( dot( N, direction.negate() ).lessThan( 0.0 ), N.negate(), N ) );
				terminatePath();
				Return();

			} );

			// Importance, unlike radiance, is not rescaled by refraction.
			if ( bdpt ) If( isLight.and( interaction.isTransmissive.or( interaction.isSubsurface ) ).and( interaction.didReflect.not() ), () => {

				const n1 = select( interaction.entering, currentMediumIOR, material.ior );
				const n2 = select( interaction.entering, material.ior, previousMediumIOR );
				throughput.mulAssign( n2.mul( n2 ).div( max( n1.mul( n1 ), EPSILON ) ) );

			} );

			// Off the side of the facet the new ray leaves on: reflection stays, transmission and alpha skip cross.
			const Ng = unpackHitFacet( readHitFacet( hitBufferRW, rayID ) ).faceN;
			const newDir = interaction.direction.toVar();
			const crossesFacet = dot( Ng, newDir ).lessThan( 0.0 ).toVar();
			If( displaced, () => {

				// The relief is not geometry: only what is not reflected may cross the triangle, or the medium stack goes wrong.
				const winding = windingNormal( triangleBuffer, bvhBuffer, int( hitTriIdx ), hitInstance );
				const facing = select( dot( winding, direction ).lessThan( 0.0 ), winding, winding.negate() ).toVar();
				crossesFacet.assign( interaction.didReflect.not() );
				If( dot( facing, newDir ).lessThan( 0.0 ).notEqual( crossesFacet ), () => {

					newDir.assign( newDir.sub( facing.mul( dot( newDir, facing ).mul( 2.0 ) ) ) );

				} );

				// Crossings start on the triangle, reflections on the relief only where it lies on the incoming ray (else past an edge).
				const basePoint = origin.add( direction.mul( hitDist ) ).toVar();
				If( crossesFacet.or( dot( hitPoint.sub( basePoint ), direction ).greaterThanEqual( 0.0 ) ), () => {

					hitPoint.assign( basePoint );

				} );

			} );
			const newOrigin = offsetRayOrigin( hitPoint, select( crossesFacet, Ng.negate(), Ng ) );

			// SSS = free bounce (depth unchanged); transmission advances camera-bounce depth.
			// Transmissive / alpha-skip / SSS-boundary are all FREE bounces — they do NOT advance camera depth (megakernel parity, gap #4). cameraDepth advances only on opaque scatter (below).
			// Backdrop-view survives a pure alpha/transparent passthrough (direction unchanged) but is cleared by
			// any redirection (refraction/reflection/SSS boundary), so env through a leaf hole stays the blurred
			// backdrop while env through glass becomes sharp redirected light.
			If( interaction.isAlphaSkip.not(), () => {

				const underSurface = interaction.didReflect.and( crossesFacet );
				flags.assign( flags.sub( flags.bitAnd( uint( RAY_FLAG.UNDER_SURFACE ) ) ).bitOr( uint( RAY_FLAG.REDIRECTED ) )
					.bitOr( select( underSurface, uint( RAY_FLAG.UNDER_SURFACE ), uint( 0 ) ) ) );
				// Glass and subsurface boundaries draw both sides from one lobe of the material's roughness.
				if ( regularize ) flags.assign( flags.bitOr( roughPath( material.roughness.greaterThan( MIN_ROUGHNESS ) ) ) );

				// Not connectible; an alpha skip is no vertex at all.
				if ( bdpt ) {

					misOnHit( subpath, hitDist.add( readMisRayT( rayBufferRW, rayID ) ), abs( dot( exactFacetN, direction ) ) );
					misOnSpecular( subpath, abs( dot( exactFacetN, newDir ) ) );
					If( flags.bitAnd( uint( RAY_FLAG.LIGHT_EMITTED ) ).notEqual( uint( 0 ) ), () => {

						landLampPath( hitDist.add( readMisRayT( rayBufferRW, rayID ) ) );

					} );
					flags.assign( flags.sub( flags.bitAnd( uint( RAY_FLAG.LIGHT_EMITTED ) ) ) );
					If( isLight.not().and( numAreaLights.greaterThan( int( 0 ) ) ), () => {

						bidirectionalAreaHit( newOrigin, newDir, null );

					} );

				}

			} ).Else( () => {

				// Alpha passthrough: charge the guard. N is faceforwarded for the aux commit (a ray
				// exiting a back-facing skip would otherwise write an inverted normal).
				transparentCount.addAssign( 1 );
				If( transparentCount.greaterThan( maxTransparentBounces ), () => {

					commitDeferredAux( select( dot( N, direction.negate() ).lessThan( 0.0 ), N.negate(), N ) );
					terminatePath();
					Return();

				} );

			} );
			// Alpha skip keeps the direction, so the MIS origin is recoverable: accumulate the segment. So does a refraction
			// for the path integrator, whose emitter NEE crosses glass in a straight line from that origin (a pane leaves the
			// ray parallel). Any other redirection breaks the line — reset.
			const keepsLine = bdpt ? interaction.isAlphaSkip : interaction.isAlphaSkip.or( interaction.isTransmissive.and( interaction.didReflect.not() ) );
			const misRayT = select( keepsLine, readMisRayT( rayBufferRW, rayID ).add( hitDist ), float( 0.0 ) );
			writeRayOriginMeta( rayBufferRW, rayID, newOrigin, cameraDepth, sssSteps, transparentCount, misRayT );
			writeRayDirFlags( rayBufferRW, rayID, newDir, flags );
			// Free bounce: preserve prevBouncePdf (megakernel keeps the last opaque-scatter pdf across
			// transmission/alpha-skip/SSS-boundary). Writing 1.0 corrupts the next bounce's env/emissive MIS,
			// down-weighting environment/emitters seen through glass.
			writeRayThroughputPdf( rayBufferRW, rayID, throughput, readRayPdf( rayBufferRW, rayID ) );
			writeRayRadiance( rayBufferRW, rayID, currentRadiance );
			writeMediumStack( rayBufferRW, rayID, uint( mediumStackDepth ), uint( transTraversals ), mediumStack_ior_1, mediumStack_ior_2, mediumStack_ior_3, uint( pathWavelength.add( 0.5 ) ) );
			// DDFA: persist the (possibly tinted) see-through throughput for the next bounce. MUST run after
			// the writeMediumSigmaA above — both RMW slot 5 (sigmaA.xyz / featTP.w). Gated AUX_LOCKED-clear.
			if ( aux ) If( aux.and( flags.bitAnd( uint( RAY_FLAG.AUX_LOCKED ) ).equal( uint( 0 ) ) ), () => {

				writeFeatureThroughput( rayBufferRW, rayID, featCarry );

			} );
			persistRng();
			Return();

		} );

		// With crossings left, transmission's own lottery chose the opaque base, so that is what shades here; its diffuse
		// share must not lose transmission's part a second time. Out of crossings the opaque path stands in for the
		// whole material, its transmission lobe included.
		If( transTraversals.greaterThan( int( 0 ) ), () => {

			// The guide deferring through mostly-clear glass that drew its opaque base took the less likely branch.
			if ( aux ) If( aux.and( auxCommit.not() ).and( material.transmission.greaterThan( 0.5 ) )
				.and( flags.bitAnd( uint( RAY_FLAG.AUX_LOCKED ) ).equal( uint( 0 ) ) ), () => {

				flags.assign( flags.bitOr( uint( RAY_FLAG.AUX_UNLIKELY ) ) );

			} );
			material.transmission.assign( 0.0 );

		} );

		// Past the transparency block ⇒ the ray hit non-transmissive geometry (megakernel parity:
		// PathTracerCore.js:1042). Flag the chain so a later env-escape keeps alpha 1 (the gate in the
		// miss branch). Alpha itself already defaults to 1 from Generate in transparent-bg mode, so there
		// is nothing to set here — a ray dying inside geometry (SSS walk) stays solid without reaching this.
		// Hit opaque geometry: set HAS_HIT_OPAQUE and mark REDIRECTED (this is a real surface scatter,
		// so any later env-escape is redirected light, not the direct backdrop). Single positive bitOr.
		flags.assign( flags.bitOr( uint( RAY_FLAG.HAS_HIT_OPAQUE | RAY_FLAG.REDIRECTED ) ) );

		if ( bdpt ) {

			const arrivalDist = hitDist.add( readMisRayT( rayBufferRW, rayID ) ).toVar();

			// A light path's NEE density needs its first vertex.
			If( flags.bitAnd( uint( RAY_FLAG.LIGHT_EMITTED ) ).notEqual( uint( 0 ) ), () => {

				const start = readLightOrigin( hitBufferRW, rayID );
				const neePdfA = float( 0.0 ).toVar();
				If( start.triangle.lessThan( int( 0 ) ), () => {

					// A light at infinity has no distance to square. The sun's NEE density is in already; a lamp's
					// depends on this vertex's material, below.
					const source = int( - 1 ).sub( start.triangle );
					neePdfA.assign( select( source.lessThan( int( SOURCE.LAMPS ) ).or( sourceLampType( bdpt, source ).equal( int( LIGHT_TYPE_DIRECTIONAL ) ) ),
						float( 1.0 ).div( max( arrivalDist.mul( arrivalDist ), 1e-30 ) ), float( 1.0 ) ) );
					landLampPath( arrivalDist );

				} ).Else( () => {

					// NEE draws a triangle on every side it emits from, as the light path left it.
					if ( useEmissiveNEE ) If( enableEmissiveTriangleSampling.equal( int( 1 ) )
						.and( emissiveTriangleCount.greaterThan( int( 0 ) ) ), () => {

						neePdfA.assign( emissiveNEEPdf( start.triangle, arrivalDist, direction.negate(), hitPoint, start.instanceLeaf )
							.mul( abs( start.cosLight ) ).div( arrivalDist.mul( arrivalDist ) ) );

					} );

				} );
				subpath.dVCM.mulAssign( mis( neePdfA ) );
				flags.assign( flags.sub( flags.bitAnd( uint( RAY_FLAG.LIGHT_EMITTED ) ) ) );

			} );

			misOnHit( subpath, arrivalDist, abs( dot( exactFacetN, direction ) ) );

		}

		const emissive = matSamples.emissive.toVar();
		// NEE samples only a single-sided emitter's lit side, so from behind (bounce rays) it is a dark occluder. The side
		// is the facet's, as NEE's: the interpolated normal turns away near a coarse mesh's silhouette. A camera ray met
		// only a face Extend's culling accepted by the interpolated normal: it is tested again only where the emitting
		// side is not the culling one (pbrt's one-sided light, a surface on both faces), so smooth emitters keep their rim.
		If( cameraOnly( length( emissive ).greaterThan( 0.0 ) ), () => {

			const flags = triangleRow( triangleBuffer, int( hitTriIdx ), 4 ).z;
			const emits = emitterSide( flags ).toVar();
			If( isBackdropView.not().or( emits.notEqual( triangleSide( flags ) ) ), () => {

				If( sideAccepts( emits, dot( direction, windingNormal( triangleBuffer, bvhBuffer, int( hitTriIdx ), hitInstance ) ) ).not(), () => {

					emissive.assign( vec3( 0.0 ) );

				} );

			} );

		} );
		If( cameraOnly( length( emissive ).greaterThan( 0.0 ) ), () => {

			// Key on backdrop-view (not bounceIndex>0) so an emitter seen DIRECTLY through an alpha-cutout hole
			// renders at full intensity (1.0) like a direct view, consistent with env-through-hole — instead of
			// being GI-scaled as if it were an indirect bounce. (MIS below already self-guards via prevBouncePdf.)
			const emissiveGiScale = select( isBackdropView.not(), globalIlluminationIntensity, float( 1.0 ) );

			// MIS weight vs emissive-triangle NEE (megakernel parity: PathTracerCore.js:1117). On a secondary
			// hit (bounceIndex>0) the prior bounce's NEE also sampled this emitter — power-heuristic balances the
			// two estimators. Without it emissive geometry / area lights double-count (~2x bright + noisier).
			// Primary hits keep weight 1.0 (the wavefront's bounce-0 stored pdf is the Generate init, not a NEE pdf).
			const emissiveMISWeight = float( 1.0 ).toVar();
			if ( bdpt ) {

				// Georgiev (43): NEE from the previous vertex, and every light subpath strategy.
				If( isBackdropView.not(), () => {

					const misT = readMisRayT( rayBufferRW, rayID ).toVar();
					const misDist = hitDist.add( misT ).toVar();
					const tri = TriangleData.wrap( fetchTriangleData( int( hitTriIdx ), triangleBuffer, bvhBuffer, hitInstance ) );
					const cosToward = dot( direction.negate(), normalize( cross( tri.v1.sub( tri.v0 ), tri.v2.sub( tri.v0 ) ) ) ).toVar();
					const areaPdf = emitterAreaPdf( material.emissive.mul( material.emissiveIntensity ), emissiveTotalPower ).toVar();
					const emissionPdf = select( bdpt.lightPaths.greaterThan( uint( 0 ) ),
						areaPdf.mul( float( 1.0 ).sub( bdpt.sunPick ) ).mul( emitterSideProbability( emitterSide( triangleRow( triangleBuffer, int( hitTriIdx ), 4 ).z ), cosToward ) )
							.mul( abs( cosToward ) ).div( Math.PI ),
						float( 0.0 ) );
					const neePdfA = float( 0.0 ).toVar();
					if ( useEmissiveNEE ) If( enableEmissiveTriangleSampling.equal( int( 1 ) ).and( emissiveTriangleCount.greaterThan( int( 0 ) ) )
						.and( areaPdf.greaterThan( 0.0 ) ), () => {

						neePdfA.assign( emissiveNEEPdf( int( hitTriIdx ), misDist, direction, origin.sub( direction.mul( misT ) ), hitInstance )
							.mul( abs( cosToward ) ).div( misDist.mul( misDist ) ) );

					} );
					emissiveMISWeight.assign( strategyWeight( bdpt.strategyView, STRATEGY.HIT,
						misWeight( float( 0.0 ), mis( neePdfA ).mul( subpath.dVCM ).add( mis( emissionPdf ).mul( subpath.dVC ) ) ) ) );

				} );

			} else if ( useEmissiveNEE ) {

				If( enableEmissiveTriangleSampling.equal( int( 1 ) )
					.and( emissiveTriangleCount.greaterThan( int( 0 ) ) )
					.and( bounceIndex.greaterThan( 0 ) ), () => {

					const prevBouncePdf = readRayPdf( rayBufferRW, rayID );
					If( prevBouncePdf.greaterThan( 0.0 ), () => {

						// MIS partner pdf MUST match the actual NEE sampler: re-walk the Light BVH descent
						// when it is active, else use the flat-CDF pdf. Mismatching them breaks MIS
						// partition-of-unity → a real bias (see calculateLightBVHPdf).
						// Evaluate it at the scatter point that produced prevBouncePdf — alpha skips moved
						// the ray origin, and the skip-point pdf under-counts dist² so full-Le BSDF hits
						// pass nearly unweighted (fireflies on emitters inside alpha-blend shades).
						const misT = readMisRayT( rayBufferRW, rayID ).toVar();
						const misOrigin = origin.sub( direction.mul( misT ) ).toVar();
						const misDist = hitDist.add( misT ).toVar();
						const lightPdf = float( 0.0 ).toVar();
						If( lightBVHNodeCount.greaterThan( int( 0 ) ), () => {

							lightPdf.assign( calculateLightBVHPdf(
								int( hitTriIdx ), misDist, direction, misOrigin,
								lightBuffer, emissiveVec4Offset, reverseMapVec4Offset, triangleBuffer, bvhBuffer,
							) );

						} ).Else( () => {

							lightPdf.assign( calculateEmissiveLightPdf(
								int( hitTriIdx ), misDist, direction, misOrigin,
								triangleBuffer, materialBuffer, emissiveTotalPower,
								bvhBuffer, hitInstance,
							) );

						} );
						emissiveMISWeight.assign( powerHeuristic( { pdf1: prevBouncePdf, pdf2: lightPdf } ) );

					} );

				} );

			}

			let emitted = regularizePathContribution(
				emissive.mul( throughput ).mul( emissiveGiScale ).mul( emissiveMISWeight ),
				float( bounceIndex ), fireflyThreshold, int( accumFrame ),
			);
			if ( emissionOutput ) emitted = emitted.toVar();
			currentRadiance.assign( vec4( currentRadiance.xyz.add( emitted ), currentRadiance.w ) );
			if ( emissionOutput ) If( isBackdropView.and( emissionOutput.greaterThan( uint( 0 ) ) ), () => {

				addPathEmission( hitBufferRW, rayID, emitted );

			} );

		} );

		If( flags.bitAnd( uint( RAY_FLAG.EMISSION_ONLY ) ).notEqual( uint( 0 ) ), () => {

			terminatePath();
			Return();

		} );

		// BRDF sample (needed by both direct + indirect)
		const V = direction.negate().toVar();
		// face-forwarded geometric normal: horizon guard for NEE and the bounce continuation
		const Ngeo = normalize( hitNormal );
		const NgeoFF = select( dot( Ngeo, V ).lessThan( 0.0 ), Ngeo.negate(), Ngeo ).toVar();
		// The facet on the viewer's side: every ray spawned from here is offset off it (HitFacet.js).
		const facet = unpackHitFacet( readHitFacet( hitBufferRW, rayID ) );
		const facetN = facet.faceN.toVar();
		const terminatorLift = Ngeo.mul( facet.liftScale );
		const lightShadowOrigin = L => shadowTerminatorOrigin( {
			hitPoint, offsetNormal: facetN, lift: terminatorLift, faceN: facetN, smoothN: NgeoFF, L,
			cutoff: shadowTerminatorOffset,
		} );
		// Light from behind a surface that passes light through diffusely: its rays leave from the other side.
		// Compiled in only with the lobe (see `diffuseTransmission`).
		const transmitting = diffuseTransmission;
		const transmitsDiffusely = transmitting ? material.diffuseTransmission.greaterThan( 0.0 ) : tslBool( false );
		const throughSurface = L => ( transmitting ? transmitsDiffusely.and( dot( N, L ).lessThan( 0.0 ) ).and( dot( L, NgeoFF ).lessThan( 0.0 ) ) : tslBool( false ) );
		const backOrigin = transmitting ? offsetRayOrigin( hitPoint, facetN.negate() ) : null;
		const originFor = ( L, front ) => ( transmitting ? select( throughSurface( L ), backOrigin, front ) : front );
		// Bidirectional NEE: whether light from L reaches the surface, its cosine, and the normal of the frame with L on
		// top, in which the density of drawing V back from L is read.
		const reaches = L => {

			const inFront = dot( N, L ).greaterThan( 0.0 ).and( dot( L, NgeoFF ).greaterThan( 0.0 ) );
			return transmitting ? inFront.or( throughSurface( L ) ) : inFront;

		};

		const cosineTo = L => ( transmitting ? abs( dot( N, L ) ) : max( float( 0.0 ), dot( N, L ) ) );
		const facing = L => ( transmitting ? select( throughSurface( L ), N.negate(), N ) : N );

		// Two-sided shading: opaque path only (transmissive/SSS already continued). Decide the flip on the
		// GEOMETRIC normal — an inward-normal / double-sided mesh (GLB/PBRT) faces away as a whole — so a
		// normal-map overshoot is not mistaken for a back face and folded into the surface.
		If( dot( Ngeo, V ).lessThan( 0.0 ), () => {

			N.assign( N.negate() );

		} );

		// A normal-mapped N may still face away from the viewer at grazing angles. Like Cycles' diffuse
		// closure it is used as is: NEE and the bounce continuation already reject directions below the
		// geometric horizon. (Cycles raises N for glossy closures only — ensure_valid_specular_reflection;
		// with one shared N that would lift the diffuse term on every away-facing flank, measured +17.6 %.)

		// ─── DDFA opaque aux decision: commit at the first diffuse-enough surface, defer through smooth
		// mirror/metal so the guide describes what the mirror reflects, not the mirror itself. N is already
		// viewer-facing (two-sided flip above); depth read back + re-packed (idempotent snorm — no drift). ───
		if ( aux ) If( aux.and( flags.bitAnd( uint( RAY_FLAG.AUX_LOCKED ) ).equal( uint( 0 ) ) ), () => {

			const primaryDepth = gbDecodeNormalDepth( readGBuffer( gBufferRW, pixelIndex ) ).w;
			If( auxCommit, () => {

				// diffuse / glossy / rough-metal: commit the surface guide, tinted by the see-through prefix.
				writeGBuffer( gBufferRW, pixelIndex, N, primaryDepth, clamp( albedo.mul( featPrefix ), vec3( 0.0 ), vec3( 1.0 ) ), null, guideUnlikely() );
				flags.assign( flags.bitOr( uint( RAY_FLAG.AUX_LOCKED ) ) );

			} ).Else( () => {

				// smooth mirror / metal: DEFER — tint by the specular directional albedo (metal colour),
				// matching the opaque throughput (≈ F at the near-delta mirror lobe). Achromatic energy excluded.
				const NoV = max( dot( N, V ), float( 1e-3 ) );
				const bf = BaseFresnel.wrap( baseFresnelParams( material, albedo ) );
				featCarry.mulAssign( DFGResult.wrap( evaluateSpecularDFG(
					bf.f0, bf.f90, bf.eta, bf.F0m, material.metalness, vec3( 0.0 ), float( 0.0 ), bf.F0,
					NoV, max( rawRough, float( 0.02 ) ),
				) ).E_total );
				if ( usesMetalEdgeTint( builder ) ) featCarry.mulAssign( mix( vec3( 1.0 ),
					fresnelMetal( NoV, bf.F0m, edgeTintOfMetal( material ) ).div( max( fresnelSchlick( NoV, bf.F0m ), vec3( 1e-3 ) ) ), material.metalness ) );

			} );

		} );

		const mc = MaterialClassification.wrap( classifyMaterial(
			material.metalness, material.roughness, material.transmission,
			material.clearcoat, material.emissive, material.subsurface,
		) ).toVar();

		const xi = getRandomSample( _pixelCoord, int( 0 ), bounceIndex, rngState, int( - 1 ), resolution, frame ).toVar();
		const lobeXi = getRandomSample1D( _pixelCoord, int( 0 ), dimBase.add( int( 2 ) ), rngState, resolution, frame ).toVar();
		const emptyWeights = BRDFWeights( {
			specular: float( 0.0 ), diffuse: float( 0.0 ), sheen: float( 0.0 ),
			clearcoat: float( 0.0 ), transmission: float( 0.0 ), iridescence: float( 0.0 ),
		} );

		// Unused (weightsComputed / materialCacheCached are false) but must satisfy the signature.
		const emptyCache = MaterialCache( {
			invRoughness: float( 0.0 ), metalFactor: float( 0.5 ),
			iorFactor: float( 0.67 ), maxSheenColor: float( 0.0 ),
		} );

		const brdfDir = vec3( 0.0 ).toVar();
		const brdfValue = vec3( 0.0 ).toVar();
		const brdfPdf = float( 0.0 ).toVar();
		const brdfIsTransmission = tslBool( false ).toVar();
		const brdfColorWeight = vec3( 1.0 ).toVar();
		const brdfIsDiffuseTransmission = tslBool( false ).toVar();
		const brdfSmooth = regularize ? tslBool( false ).toVar() : null;

		const sampleLobes = () => {

			const bs = DirectionSample.wrap( generateSampledDirection(
				V, N, material, xi, lobeXi, rngState,
				_pixelCoord, resolution, frame, dimBase,
				mc,
				false, emptyWeights,
				false, emptyCache,
			) );
			brdfDir.assign( bs.direction );
			brdfValue.assign( bs.value );
			brdfPdf.assign( bs.pdf );
			brdfIsTransmission.assign( bs.isTransmission );
			brdfColorWeight.assign( bs.colorWeight );
			brdfIsDiffuseTransmission.assign( bs.isDiffuseTransmission );
			brdfSmooth?.assign( bs.isSmooth );

		};

		if ( ! layers.clearcoat ) sampleLobes();
		else If( material.clearcoat.greaterThan( 0.0 ), () => {

			const ccRay = Ray( { origin, direction } );
			const ccHit = HitInfo( {
				didHit: true, dst: hitDist, hitPoint, normal: N, uv: hitUV,
				materialIndex: int( hitMatIdx ), meshIndex: int( 0 ),
				triangleIndex: int( 0 ), boxTests: int( 0 ), triTests: int( 0 ),
			} );
			const ccResult = ClearcoatResult.wrap( sampleClearcoat(
				ccRay, ccHit, material, xi, rngState,
				_pixelCoord, resolution, frame, dimBase,
			) );
			brdfDir.assign( ccResult.L );
			brdfValue.assign( ccResult.brdf );
			brdfPdf.assign( ccResult.pdf );
			brdfIsDiffuseTransmission.assign( ccResult.isDiffuseTransmission );
			brdfSmooth?.assign( ccResult.isSmooth );

		} ).Else( sampleLobes );

		const emitterCandidate = () => {

			const value = vec3( 0.0 ).toVar();
			const from = vec3( 0.0 ).toVar();
			const dir = vec3( 0.0, 1.0, 0.0 ).toVar();
			const dist = float( 0.0 ).toVar();
			if ( ! useEmissiveNEE ) return [ value, from, dir, dist ];

			If( enableEmissiveTriangleSampling.equal( int( 1 ) ).and( emissiveTriangleCount.greaterThan( int( 0 ) ) ), () => {

				const position = vec3( 0.0 ).toVar();
				const direction = vec3( 0.0, 1.0, 0.0 ).toVar();
				const emission = vec3( 0.0 ).toVar();
				const pdf = float( 0.0 ).toVar();
				const valid = tslBool( false ).toVar();
				const take = ( sample ) => {

					const e = EmissiveSample.wrap( sample );
					position.assign( e.position );
					direction.assign( e.direction );
					emission.assign( e.emission );
					pdf.assign( e.pdf );
					valid.assign( e.valid );

				};

				If( lightBVHNodeCount.greaterThan( int( 0 ) ), () => {

					take( sampleLightBVHTriangle(
						hitPoint, N, rngState, _pixelCoord, resolution, frame, dimBase,
						lightBuffer, lightBuffer, emissiveVec4Offset, triangleBuffer, bvhBuffer, transmitsDiffusely,
					) );

				} ).Else( () => {

					take( sampleEmissiveTriangle(
						hitPoint, N, rngState, _pixelCoord, resolution, frame, dimBase,
						lightBuffer, emissiveVec4Offset, emissiveTriangleCount, emissiveTotalPower, triangleBuffer, bvhBuffer, transmitsDiffusely,
					) );

				} );

				If( valid.and( pdf.greaterThan( 0.0 ) ), () => {

					const back = throughSurface( direction ).toVar();
					const NoL = transmitting ? abs( dot( N, direction ) ) : max( float( 0.0 ), dot( N, direction ) );
					const inFront = NoL.greaterThan( 0.0 ).and( dot( N, direction ).greaterThan( 0.0 ) )
						.and( dot( direction, NgeoFF ).greaterThan( 0.0 ) );

					If( transmitting ? back.or( inFront ) : inFront, () => {

						from.assign( originFor( direction, lightShadowOrigin( direction ) ) );
						const toSample = position.sub( from ).toVar();
						const span = length( toSample ).toVar();
						dir.assign( toSample.div( span ) );
						dist.assign( span.mul( SHADOW_END ) );

						const bPdf = calculateMaterialPDF( V, direction, N, material );
						const misW = select( bPdf.greaterThan( 0.0 ), powerHeuristic( { pdf1: pdf, pdf2: bPdf } ), float( 1.0 ) );
						value.assign( emission.mul( evaluateMaterialResponse( V, direction, N, material ) ).mul( NoL )
							.div( pdf ).mul( emissiveBoost ).mul( misW ) );

					} );

				} );

			} );

			return [ value, from, dir, dist ];

		};

		const pickArgs = picksLights
			? [ ...emitterCandidate(), counters, visibilityCell( hitPoint, NgeoFF, vec3( cameraWorldMatrix[ 3 ] ) ) ]
			: [];
		const directLightingFn = picksLights
			? calculateDirectLightingPicked( transmitting, shadowRays )
			: ( transmitting ? calculateDirectLightingThroughSurfaces : calculateDirectLightingUnified );
		const directLighting = () => DirectLightingDual.wrap( directLightingFn(
			hitPoint, N, NgeoFF, material, V,
			brdfDir, brdfPdf, brdfValue,
			bounceIndex, rngState,
			_pixelCoord, resolution, frame, dimBase,
			directionalLightsBuffer, numDirectionalLights,
			areaLightsBuffer, numAreaLights,
			pointLightsBuffer, numPointLights,
			spotLightsBuffer, numSpotLights,
			bvhBuffer, triangleBuffer, materialBuffer,
			envTexture, environmentIntensity, envMatrix,
			envCDFTexture,
			envTotalSum, envResolution,
			enableEnvironmentLight,
			tslBool( false ), // wantUnoccluded: false on real surfaces — dead-codes the unoccluded sum
			terminatorLift, facetN, shadowTerminatorOffset,
			hasSun, sunDirection, sunRadiance, sunParams,
			...pickArgs,
		) ).shadowed;
		// Bidirectional mode samples every light itself, below.
		const directLight = bdpt ? null : directLighting().toVar();

		const giScale = select( bounceIndex.greaterThan( 0 ), globalIlluminationIntensity, float( 1.0 ) );
		// Per-term firefly suppression (megakernel parity: PathTracerCore.js:1164) — wrap the direct-light add
		// like every other contribution (env/emissive-hit/emissive-NEE). This replaces the cumulative catch-all
		// that re-suppressed already-wrapped terms + prior-bounce radiance — suppress(a+b) ≠ suppress(a)+suppress(b) (gap #13).
		if ( ! bdpt ) currentRadiance.assign( vec4(
			currentRadiance.xyz.add(
				regularizePathContribution(
					throughput.mul( directLight ).mul( giScale ),
					float( bounceIndex ), fireflyThreshold, int( accumFrame ),
				),
			),
			currentRadiance.w
		) );

		// Georgiev (44)-(45). Glass blocks the shadow ray: light through it arrives on the light subpaths.
		const bidirectionalEmissiveNEE = () => {

			const position = vec3( 0.0 ).toVar();
			const lightDir = vec3( 0.0 ).toVar();
			const emission = vec3( 0.0 ).toVar();
			// The light subpath's start density goes by the emitter's flat emission, not the map's texel.
			const flatEmission = emissionVaries( builder, triangleBuffer ) ? vec3( 0.0 ).toVar() : emission;
			const lightPdf = float( 0.0 ).toVar();
			const valid = tslBool( false ).toVar();
			const lightTriangle = int( 0 ).toVar();
			const windingN = vec3( 0.0 ).toVar();
			const take = ( sample ) => {

				const e = EmissiveSampleIndexed.wrap( sample );
				position.assign( e.position );
				lightDir.assign( e.direction );
				emission.assign( e.emission );
				if ( flatEmission !== emission ) flatEmission.assign( e.flatEmission );
				lightPdf.assign( e.pdf );
				valid.assign( e.valid );
				lightTriangle.assign( e.triangleIndex );
				windingN.assign( e.faceNormal );

			};

			If( lightBVHNodeCount.greaterThan( int( 0 ) ), () => {

				take( sampleLightBVHTriangleIndexed(
					hitPoint, N, rngState, _pixelCoord, resolution, frame, dimBase,
					lightBuffer, lightBuffer, emissiveVec4Offset, triangleBuffer, bvhBuffer, transmitsDiffusely,
				) );

			} ).Else( () => {

				take( sampleEmissiveTriangleIndexed(
					hitPoint, N, rngState, _pixelCoord, resolution, frame, dimBase,
					lightBuffer, emissiveVec4Offset, emissiveTriangleCount, emissiveTotalPower, triangleBuffer, bvhBuffer, transmitsDiffusely,
				) );

			} );

			const NoL = cosineTo( lightDir ).toVar();
			const side = emitterSide( triangleRow( triangleBuffer, lightTriangle, 4 ).z ).toVar();
			If( valid.and( lightPdf.greaterThan( 0.0 ) ).and( reaches( lightDir ) )
				.and( sideAccepts( side, dot( lightDir, windingN ) ) ), () => {

				const rayOrigin = originFor( lightDir, lightShadowOrigin( lightDir ) ).toVar();
				const toSample = position.sub( rayOrigin ).toVar();
				const shadowDist = length( toSample ).toVar();
				const visibility = traceShadowRayRefractiveOpaque(
					rayOrigin, toSample.div( shadowDist ), shadowDist.mul( SHADOW_END ),
					bvhBuffer, triangleBuffer, materialBuffer,
				).toVar();

				If( visibility.greaterThan( 0.0 ), () => {

					const brdfVal = evaluateMaterialResponse( V, lightDir, N, material );
					const forward = calculateMaterialPDF( V, lightDir, N, material );
					const reverse = calculateMaterialPDF( lightDir, V, facing( lightDir ), material );
					// Emission density over NEE's, both seen from here; the light's cosine cancels.
					const emissionOverDirect = select( bdpt.lightPaths.greaterThan( uint( 0 ) ),
						emitterAreaPdf( flatEmission, emissiveTotalPower, float( 1.0 ).sub( bdpt.sunPick ) )
							.mul( emitterSideProbability( side, dot( lightDir.negate(), windingN ) ) )
							.mul( abs( dot( lightDir, exactFacetN ) ) ).div( lightPdf.mul( Math.PI ) ),
						float( 0.0 ) );
					const wLight = mis( forward.div( lightPdf ) );
					const wCamera = misPartial( emissionOverDirect, subpath, reverse );

					currentRadiance.assign( vec4(
						currentRadiance.xyz.add(
							regularizePathContribution(
								emission.mul( brdfVal ).mul( NoL ).div( lightPdf ).mul( visibility ).mul( emissiveBoost )
									.mul( strategyWeight( bdpt.strategyView, STRATEGY.NEE, misWeight( wLight, wCamera ) ) ).mul( throughput ).mul( giScale ),
								float( bounceIndex ), fireflyThreshold, int( accumFrame ),
							),
						),
						currentRadiance.w,
					) );

				} );

			} );

		};

		// Georgiev (44)-(45) for the sun; as for emitters, glass blocks the shadow ray.
		const bidirectionalSunNEE = () => {

			const lightDir = sampleSunDisc( sunDirection, sunParams, getRandomSample2D( _pixelCoord, int( 0 ), dimBase.add( int( 9 ) ), rngState, resolution, frame ) ).toVar();
			const radiance = sunRadianceToward( lightDir, sunDirection, sunRadiance, sunParams ).mul( environmentIntensity ).toVar();
			const NoL = cosineTo( lightDir ).toVar();
			If( radiance.x.add( radiance.y ).add( radiance.z ).greaterThan( 0.0 ).and( reaches( lightDir ) ), () => {

				const visibility = traceShadowRayRefractiveOpaque(
					originFor( lightDir, lightShadowOrigin( lightDir ) ), lightDir, float( 1e20 ),
					bvhBuffer, triangleBuffer, materialBuffer,
				).toVar();

				If( visibility.greaterThan( 0.0 ), () => {

					const brdfVal = evaluateMaterialResponse( V, lightDir, N, material );
					const forward = calculateMaterialPDF( V, lightDir, N, material );
					const reverse = calculateMaterialPDF( lightDir, V, facing( lightDir ), material );
					const emissionOverDirect = select( bdpt.lightPaths.greaterThan( uint( 0 ) ),
						sunEmissionPdf( bdpt, sunParams, guidedDiscPdf( bdpt, bdpt.guideTexture, lightDir, hitPoint ) ).mul( sunParams.y ).mul( abs( dot( lightDir, exactFacetN ) ) ), float( 0.0 ) );
					const weight = misWeight( mis( forward.mul( sunParams.y ) ), misPartial( emissionOverDirect, subpath, reverse ) );

					currentRadiance.assign( vec4(
						currentRadiance.xyz.add(
							regularizePathContribution(
								radiance.mul( brdfVal ).mul( NoL ).mul( sunParams.y ).mul( visibility )
									.mul( strategyWeight( bdpt.strategyView, STRATEGY.NEE, weight ) ).mul( throughput ).mul( giScale ),
								float( bounceIndex ), fireflyThreshold, int( accumFrame ),
							),
						),
						currentRadiance.w,
					) );

				} );

			} );

		};

		if ( bdpt ) If( isLight.not().and( hasSun.greaterThan( int( 0 ) ) ).and( enableEnvironmentLight ), () => {

			bidirectionalSunNEE();

		} );

		// Georgiev (44)-(45) for the environment, drawn exactly (environmentPdfExact); glass blocks it as it does the sun's.
		const bidirectionalEnvironmentNEE = () => {

			const drawn = sampleEnvironmentExact( envCDFTexture, envMatrix, envResolution,
				getRandomSample2D( _pixelCoord, int( 0 ), dimBase.add( int( 1 ) ), rngState, resolution, frame ) );
			const lightDir = drawn.direction.toVar();
			const lightPdf = drawn.pdf.toVar();
			const radiance = sampleEnvironment( {
				tex: envTexture, samp: sampler( envTexture ), direction: lightDir, environmentMatrix: envMatrix, environmentIntensity, enableEnvironmentLight: float( 1.0 ),
			} ).xyz.toVar();
			const NoL = cosineTo( lightDir ).toVar();
			If( lightPdf.greaterThan( 0.0 ).and( radiance.x.add( radiance.y ).add( radiance.z ).greaterThan( 0.0 ) ).and( reaches( lightDir ) ), () => {

				const visibility = traceShadowRayRefractiveOpaque(
					originFor( lightDir, lightShadowOrigin( lightDir ) ), lightDir, float( 1e20 ), bvhBuffer, triangleBuffer, materialBuffer,
				).toVar();

				If( visibility.greaterThan( 0.0 ), () => {

					const brdfVal = evaluateMaterialResponse( V, lightDir, N, material );
					const forward = calculateMaterialPDF( V, lightDir, N, material );
					const reverse = calculateMaterialPDF( lightDir, V, facing( lightDir ), material );
					const lead = select( bdpt.lightPaths.greaterThan( uint( 0 ) ),
						bdpt.envPick.mul( guidedDiscPdf( bdpt, bdpt.guideTexture, lightDir, hitPoint ) ).mul( abs( dot( lightDir, exactFacetN ) ) ), float( 0.0 ) );
					const weight = misWeight( mis( forward.div( lightPdf ) ), misPartial( lead, subpath, reverse ) );

					currentRadiance.assign( vec4(
						currentRadiance.xyz.add(
							regularizePathContribution(
								radiance.mul( brdfVal ).mul( NoL ).div( lightPdf ).mul( visibility )
									.mul( strategyWeight( bdpt.strategyView, STRATEGY.NEE, weight ) ).mul( throughput ).mul( giScale ),
								float( bounceIndex ), fireflyThreshold, int( accumFrame ),
							),
						),
						currentRadiance.w,
					) );

				} );

			} );

		};

		if ( bdpt ) If( isLight.not().and( enableEnvironmentLight ).and( bdpt.envTable.greaterThan( uint( 0 ) ) ), () => {

			bidirectionalEnvironmentNEE();

		} );

		// The lamps' reservoir total here, for the BSDF-hit partner at the continuation.
		const lampTotal = bdpt ? float( 0.0 ).toVar() : null;

		// Georgiev (44)-(45) for a lamp, picked as the path tracer picks it. A point, a spot or a directional light no
		// camera path can hit; a rect light's partner is the continuation's hit (bidirectionalAreaHit).
		const bidirectionalLampNEE = () => {

			const lightRandom = getRandomSample2D( _pixelCoord, int( 0 ), dimBase.add( int( 2 ) ), rngState, resolution, frame ).toVar();
			const pick = LampPick.wrap( pickLamp( lamps, hitPoint, N, material, lightRandom.x,
				( dim ) => getRandomSample1D( _pixelCoord, int( 0 ), dim, rngState, resolution, frame ) ) ).toVar();
			lampTotal.assign( pick.total );

			const valid = tslBool( false ).toVar();
			const lightDir = vec3( 0.0, 1.0, 0.0 ).toVar();
			const emission = vec3( 0.0 ).toVar();
			const dist = float( 0.0 ).toVar();
			const lightPdf = float( 0.0 ).toVar();
			// Emission density over NEE's, but for the cosine here.
			const emissionOverDirect = float( 0.0 ).toVar();
			const take = ( sample ) => {

				const ls = LightSample.wrap( sample );
				valid.assign( ls.valid );
				lightDir.assign( ls.direction );
				emission.assign( ls.emission );
				dist.assign( ls.distance );
				lightPdf.assign( ls.pdf );

			};

			const pE = sourcePick( bdpt, lampSource( bdpt, pick.kind, pick.index ) ).toVar();

			If( pick.kind.equal( int( LIGHT_TYPE_DIRECTIONAL ) ), () => {

				const light = DirectionalLight.wrap( getDirectionalLight( directionalLightsBuffer, pick.index ) );
				take( sampleDirectionalLight( light, hitPoint, pick.pdf, lightRandom.y,
					getRandomSample1D( _pixelCoord, int( 0 ), dimBase.add( int( 14 ) ), rngState, resolution, frame ) ) );
				emissionOverDirect.assign( pE.mul( guidedDiscPdf( bdpt, bdpt.guideTexture, lightDir, hitPoint ) ).div( max( pick.pdf, 1e-30 ) ) );

			} ).ElseIf( pick.kind.equal( int( LIGHT_TYPE_AREA ) ), () => {

				const light = AreaLight.wrap( getAreaLight( areaLightsBuffer, pick.index ) );
				take( sampleRectAreaLight( light, hitPoint,
					vec2( lightRandom.y, getRandomSample1D( _pixelCoord, int( 0 ), dimBase.add( int( 15 ) ), rngState, resolution, frame ) ), pick.pdf ) );
				emissionOverDirect.assign( pE.div( max( light.area.mul( Math.PI ).mul( lightPdf ), 1e-30 ) ) );

			} ).ElseIf( pick.kind.equal( int( LIGHT_TYPE_POINT ) ), () => {

				take( samplePointLightWithAttenuation( PointLight.wrap( getPointLight( pointLightsBuffer, pick.index ) ), hitPoint, pick.pdf ) );
				emissionOverDirect.assign( pE.div( max( float( 4 * Math.PI ).mul( pick.pdf ).mul( dist ).mul( dist ), 1e-30 ) ) );

			} ).Else( () => {

				const light = SpotLight.wrap( getSpotLight( spotLightsBuffer, pick.index ) );
				take( sampleSpotLightWithRadius( light, hitPoint, pick.pdf ) );
				emissionOverDirect.assign( pE.div( max( spotConeSolidAngle( light ).mul( pick.pdf ).mul( dist ).mul( dist ), 1e-30 ) ) );

			} );

			const NoL = cosineTo( lightDir ).toVar();
			If( valid.and( lightPdf.greaterThan( 0.0 ) ).and( reaches( lightDir ) ), () => {

				const atInfinity = pick.kind.equal( int( LIGHT_TYPE_DIRECTIONAL ) );
				const shadowOrigin = originFor( lightDir, lightShadowOrigin( lightDir ) ).toVar();
				const toSample = hitPoint.add( lightDir.mul( dist ) ).sub( shadowOrigin ).toVar();
				const shadowDist = length( toSample ).toVar();
				const visibility = traceShadowRayRefractiveOpaque(
					shadowOrigin, select( atInfinity, lightDir, toSample.div( shadowDist ) ), select( atInfinity, float( 1e20 ), shadowDist.mul( SHADOW_END ) ),
					bvhBuffer, triangleBuffer, materialBuffer,
				).toVar();

				If( visibility.greaterThan( 0.0 ), () => {

					const brdfVal = evaluateMaterialResponse( V, lightDir, N, material );
					const forward = calculateMaterialPDF( V, lightDir, N, material );
					const reverse = calculateMaterialPDF( lightDir, V, facing( lightDir ), material );
					const lead = select( bdpt.lightPaths.greaterThan( uint( 0 ) ), emissionOverDirect.mul( abs( dot( lightDir, exactFacetN ) ) ), float( 0.0 ) );
					const wLight = select( pick.kind.equal( int( LIGHT_TYPE_AREA ) ), mis( forward.div( lightPdf ) ), float( 0.0 ) );

					currentRadiance.assign( vec4(
						currentRadiance.xyz.add(
							regularizePathContribution(
								emission.mul( brdfVal ).mul( NoL ).div( lightPdf ).mul( visibility )
									.mul( strategyWeight( bdpt.strategyView, STRATEGY.NEE, misWeight( wLight, misPartial( lead, subpath, reverse ) ) ) ).mul( throughput ).mul( giScale ),
								float( bounceIndex ), fireflyThreshold, int( accumFrame ),
							),
						),
						currentRadiance.w,
					) );

				} );

			} );

		};

		if ( bdpt ) If( isLight.not().and( lampCount( lamps ).greaterThan( int( 0 ) ) ), () => {

			bidirectionalLampNEE();

		} );

		// NEE's density for a lamp's light path depends on this vertex's material.
		if ( bdpt ) If( isLight.and( lampLanding.source.greaterThanEqual( int( SOURCE.LAMPS ) ) ), () => {

			const type = sourceLampType( bdpt, lampLanding.source ).toVar();
			const index = sourceLampIndex( bdpt, lampLanding.source, type ).toVar();
			const d = lampLanding.dist;
			const direct = lampPickPdf( lamps, type, index, hitPoint, N, material ).toVar();
			If( type.equal( int( LIGHT_TYPE_DIRECTIONAL ) ), () => {

				const light = DirectionalLight.wrap( getDirectionalLight( directionalLightsBuffer, index ) );
				direct.divAssign( select( light.angle.greaterThan( 0.0 ), directionalConeSolidAngle( light ), float( 1.0 ) ) );

			} ).ElseIf( type.equal( int( LIGHT_TYPE_AREA ) ), () => {

				const light = AreaLight.wrap( getAreaLight( areaLightsBuffer, index ) );
				const cosLight = dot( direction, light.normal ).toVar();
				direct.mulAssign( areaLightDirectPdfW( light, hitPoint, d, cosLight ).mul( cosLight ).div( max( d.mul( d ), 1e-30 ) ) );

			} );
			subpath.dVCM.mulAssign( mis( direct ) );

		} );

		// emissive triangle NEE: light-BVH fast path when available, flat-CDF fallback otherwise
		if ( useEmissiveNEE && bdpt ) {

			If( isLight.not().and( enableEmissiveTriangleSampling.equal( int( 1 ) ) ).and( emissiveTriangleCount.greaterThan( int( 0 ) ) ), () => {

				bidirectionalEmissiveNEE();

			} );

		} else if ( useEmissiveNEE && ! picksLights ) {

			If(
				enableEmissiveTriangleSampling.equal( int( 1 ) )
					.and( emissiveTriangleCount.greaterThan( int( 0 ) ) ),
				() => {

					// closes over scene buffers for the inner shadow-trace callback
					const traceShadowRayWrapped = Fn( ( [ origin, dir, maxDist ] ) => {

						return traceShadowRay(
							origin, dir, maxDist,
							bvhBuffer, triangleBuffer, materialBuffer,
						);

					} );

					If( lightBVHNodeCount.greaterThan( int( 0 ) ), () => {

						const emissiveSample = EmissiveSample.wrap( sampleLightBVHTriangle(
							hitPoint, N,
							rngState,
							_pixelCoord, resolution, frame, dimBase,
							lightBuffer,
							lightBuffer,
							emissiveVec4Offset,
							triangleBuffer, bvhBuffer,
							transmitsDiffusely,
						) );

						// No rough-diffuse secondary-bounce skip here: dropping NEE while the emissive-hit
						// MIS still down-weights BSDF hits deletes emitter energy from deep GI.
						If( emissiveSample.valid.and( emissiveSample.pdf.greaterThan( 0.0 ) ), () => {

							const back = throughSurface( emissiveSample.direction ).toVar();
							const NoL = transmitting ? abs( dot( N, emissiveSample.direction ) ) : max( float( 0.0 ), dot( N, emissiveSample.direction ) );
							const inFront = NoL.greaterThan( 0.0 ).and( dot( N, emissiveSample.direction ).greaterThan( 0.0 ) )
								.and( dot( emissiveSample.direction, NgeoFF ).greaterThan( 0.0 ) );

							If( transmitting ? back.or( inFront ) : inFront, () => {

								// Aimed at the sampled point and stopped a relative hair short, as for area lights.
								const rayOrigin = originFor( emissiveSample.direction, lightShadowOrigin( emissiveSample.direction ) ).toVar();
								const toSample = emissiveSample.position.sub( rayOrigin ).toVar();
								const shadowDist = length( toSample ).toVar();
								const visibility = traceShadowRayWrapped(
									rayOrigin, toSample.div( shadowDist ), shadowDist.mul( SHADOW_END ),
								);

								If( passesLight( visibility ), () => {

									const brdfVal = evaluateMaterialResponse( V, emissiveSample.direction, N, material );
									const bPdf = calculateMaterialPDF( V, emissiveSample.direction, N, material );
									const misW = select(
										bPdf.greaterThan( 0.0 ),
										powerHeuristic( { pdf1: emissiveSample.pdf, pdf2: bPdf } ),
										float( 1.0 ),
									);

									const emissiveLight = emissiveSample.emission
										.mul( brdfVal ).mul( NoL )
										.div( emissiveSample.pdf )
										.mul( visibility ).mul( emissiveBoost ).mul( misW );

									currentRadiance.assign( vec4(
										currentRadiance.xyz.add(
											regularizePathContribution(
												emissiveLight.mul( throughput ).mul( giScale ),
												float( bounceIndex ), fireflyThreshold, int( accumFrame ),
											),
										),
										currentRadiance.w,
									) );

								} );

							} );

						} );

					} ).Else( () => {

						const emissiveLight = calculateEmissiveTriangleContribution(
							hitPoint, N, NgeoFF, V, material,
							bounceIndex, rngState,
							_pixelCoord, resolution, frame, dimBase,
							emissiveBoost,
							lightBuffer, emissiveVec4Offset, emissiveTriangleCount, emissiveTotalPower,
							triangleBuffer, bvhBuffer,
							traceShadowRayWrapped,
							Fn( ( [ p, , L ] ) => originFor( L, lightShadowOrigin( L ) ).sub( p ) ),
						);

						currentRadiance.assign( vec4(
							currentRadiance.xyz.add(
								regularizePathContribution(
									emissiveLight.mul( throughput ).mul( giScale ),
									float( bounceIndex ), fireflyThreshold, int( accumFrame ),
								),
							),
							currentRadiance.w,
						) );

					} );

				},
			);

		}

		// (gap #13) No cumulative catch-all here: every radiance contribution above is now firefly-suppressed
		// per-term (env / emissive-hit / direct-light / emissive-NEE), matching the megakernel which never
		// re-suppresses the running radiance.

		if ( bdpt ) {

			const storedColor = vertexColor ? packVertexColor( { color: vertexColor.rgb } ).toVar() : null;

			// Light from below the shading normal: a camera path neither samples it nor lets NEE take it.
			If( isLight.and( dot( V, N ).lessThanEqual( 0.0 ) ), () => {

				terminatePath();
				Return();

			} );

			If( isLight, () => {

				const side = triangleSide( triangleRow( triangleBuffer, int( hitTriIdx ), 4 ).z ).toVar();
				const cosWinding = dot( direction, windingNormal( triangleBuffer, bvhBuffer, int( hitTriIdx ), hitInstance ) ).toVar();
				const nearCulled = select( sideAccepts( side, cosWinding ), uint( 0 ), uint( 1 ) );
				const cullFlags = transmitting ? nearCulled.bitOr( select( sideAccepts( side, cosWinding.negate() ), uint( 0 ), uint( 2 ) ) ) : nearCulled;
				// The path's vertex count rides in its first slot.
				const first = rayID.mul( bdpt.slotsPerPath ).toVar();
				writeVertexRecord( hitBufferRW, cachedVertex( first.add( uint( cameraDepth ) ) ), {
					position: hitPoint, tag: uint( 0 ), throughput: throughput.mul( readLightOrigin( hitBufferRW, rayID ).scale ),
					V, N, facetN: exactFacetN, materialIndex: hitMatIdx, uv: samplingUV, dVCM: subpath.dVCM, dVC: subpath.dVC,
					// Bit 0: a camera on this side would cull the face, so light tracing must not show it; bit 1: one on the
					// far side would, which only light passing through the surface (diffuse transmission) can reach.
					extra: cullFlags, color: storedColor,
				} );
				writeLightPathLength( hitBufferRW, cachedVertex( first ), bdpt.lightTag, uint( cameraDepth ).add( uint( 1 ) ) );

			} ).ElseIf( bdpt.lightPaths.greaterThan( uint( 0 ) ).and( bdpt.merging ? cameraDepth.lessThanEqual( maxBounceCount ) : cameraDepth.lessThan( maxBounceCount ) ), () => {

				// For ConnectKernel (and MergeKernel); a light vertex must still fit in the bounce budget.
				writeVertexRecord( hitBufferRW, pendingVertex( rayID ), {
					position: hitPoint, tag: bdpt.passTag, throughput,
					V, N, facetN: exactFacetN, materialIndex: hitMatIdx, uv: samplingUV, dVCM: subpath.dVCM, dVC: subpath.dVC, extra: uint( cameraDepth ), color: storedColor,
				} );

			} );

		}

		const indirectResult = IndirectLightingResult.wrap( calculateIndirectLighting(
			N, material,
			brdfDir, brdfPdf, brdfValue,
			brdfIsTransmission, brdfColorWeight,
			brdfIsDiffuseTransmission,
			rngState,
			_pixelCoord, resolution, frame, dimBase,
		) ).toVar();

		const bounceDir = indirectResult.direction.toVar();

		// Shading-normal leak guard: a normal-mapped lobe can sample below the geometric surface;
		// tracing that ray tunnels through single-sided shells onto whatever sits behind them. A diffuse
		// transmission draw is the mirror case: it must cross the surface.
		If( select( brdfIsDiffuseTransmission, dot( bounceDir, NgeoFF ).greaterThanEqual( 0.0 ),
			brdfIsTransmission.not().and( dot( bounceDir, NgeoFF ).lessThanEqual( 0.0 ) ) ), () => {

			commitDeferredAux( N );
			terminatePath();
			Return();

		} );
		// combinedPdf is stored as next bounce's prevBouncePdf for NEE↔implicit-env MIS
		const bouncePdf = max( indirectResult.combinedPdf, 0.001 ).toVar();
		const specularScatter = bdpt ? brdfIsTransmission.or( brdfPdf.greaterThanEqual( DELTA_PDF * 0.5 ) ).toVar() : null;
		if ( bdpt ) {

			If( isLight, () => {

				// Light flows V → bounceDir; the BSDF is not reciprocal. Shading-normal correction: Veach 5.3.2.
				const correction = lightEndCosine( V, N, exactFacetN, bounceDir ).div( max( abs( dot( bounceDir, N ) ), 1e-4 ) ).toVar();
				If( specularScatter.or( brdfPdf.greaterThan( 0.0 ).not() ), () => {

					throughput.mulAssign( indirectResult.throughput.mul( correction ) );

				} ).Else( () => {

					// A transmission draw leaves from the far side: read the BSDF in the frame with bounceDir on top.
					const cosOut = transmitting ? select( brdfIsDiffuseTransmission, dot( N, bounceDir ).negate(), max( dot( N, bounceDir ), 0.0 ) ) : max( dot( N, bounceDir ), 0.0 );
					throughput.mulAssign( evaluateMaterialResponse( bounceDir, V, transmitting ? select( brdfIsDiffuseTransmission, N.negate(), N ) : N, material )
						.mul( cosOut ).div( max( brdfPdf, MIN_PDF ) ).mul( correction ) );

				} );

			} ).Else( () => {

				throughput.mulAssign( indirectResult.throughput );

			} );

		} else {

			throughput.mulAssign( indirectResult.throughput );

		}

		// Adaptive Russian roulette (gap #7): survival prob (compensated) or 0 to terminate. Its depth is cameraDepth, so
		// glass, alpha and subsurface crossings are free here as for maxBounces: on path length a wall seen through a
		// bottle (four crossings) met it at its first hit and went black.
		const rrSurvival = handleRussianRoulette(
			cameraDepth, throughput, mc, bounceDir, rngState,
			_pixelCoord, resolution, frame, dimBase,
			enableEnvironmentLight,
		).toVar();
		If( rrSurvival.lessThanEqual( 0.0 ), () => {

			commitDeferredAux( N );
			terminatePath();
			Return();

		} );
		throughput.divAssign( rrSurvival );

		// Terminate on CAMERA depth (opaque scatter count), not path length — glass/SSS free bounces no longer burn the maxBounces budget (gap #4).
		If( cameraDepth.greaterThanEqual( maxBounceCount ), () => {

			commitDeferredAux( N );
			// One segment more, for the light it may hit: light sampled here keeps its BSDF-hit partner (and its MIS
			// weight), and bidirectional strategies all reach the longest paths.
			if ( bdpt ) If( isLight, () => {

				terminatePath();
				Return();

			} );
			flags.assign( flags.bitOr( uint( RAY_FLAG.EMISSION_ONLY | RAY_FLAG.AUX_LOCKED ) ) );

		} );

		if ( bdpt ) {

			const cosOut = abs( dot( bounceDir, exactFacetN ) );
			If( specularScatter, () => {

				misOnSpecular( subpath, cosOut );

			} ).Else( () => {

				misOnScatter( subpath, cosOut, calculateMaterialPDF( V, bounceDir, N, material ),
					calculateMaterialPDF( bounceDir, V, transmitting ? select( brdfIsDiffuseTransmission, N.negate(), N ) : N, material ) );

			} );

		}

		const underFacet = dot( facetN, bounceDir ).lessThan( 0.0 ).toVar();
		const newOrigin = offsetRayOrigin( hitPoint, select( underFacet, facetN.negate(), facetN ) );

		if ( bdpt ) If( isLight.not().and( numAreaLights.greaterThan( int( 0 ) ) ), () => {

			const connectible = specularScatter.not().and( reaches( bounceDir ) );
			bidirectionalAreaHit( newOrigin, bounceDir, ( light ) => select( connectible, select( lampTotal.greaterThan( 0.0 ),
				estimateLightImportance( light, hitPoint, N, material ).div( max( lampTotal, 1e-30 ) ),
				float( 1.0 ).div( max( float( lampCount( lamps ) ), 1.0 ) ) ), float( 0.0 ) ) );

		} );

		// Whether this vertex's sun NEE could have drawn bounceDir, so a sun hit at the miss knows its MIS partner.
		// Through a diffusely transmitting surface it samples the far side too.
		const sunNEE = brdfIsTransmission.not().and( dot( N, bounceDir ).greaterThan( 0.0 ).or( brdfIsDiffuseTransmission ) );
		// Diffuse transmission crosses the surface on purpose; the next hit is an ordinary bounce's.
		const underSurface = brdfIsTransmission.not().and( brdfIsDiffuseTransmission.not() ).and( underFacet );
		flags.assign( flags.sub( flags.bitAnd( uint( RAY_FLAG.SUN_NEE | RAY_FLAG.UNDER_SURFACE ) ) )
			.bitOr( select( sunNEE, uint( RAY_FLAG.SUN_NEE ), uint( 0 ) ) )
			.bitOr( select( underSurface, uint( RAY_FLAG.UNDER_SURFACE ), uint( 0 ) ) ) );
		if ( regularize ) flags.assign( flags.bitOr( roughPath( brdfSmooth.not() ) ) );

		// Opaque scatter: the only bounce that advances camera depth.
		writeRayOriginMeta( rayBufferRW, rayID, newOrigin, cameraDepth.add( 1 ), sssSteps, transparentCount );
		writeRayDirFlags( rayBufferRW, rayID, bounceDir, flags );
		writeRayThroughputPdf( rayBufferRW, rayID, throughput, bouncePdf );
		writeRayRadiance( rayBufferRW, rayID, currentRadiance );
		writeMediumStack( rayBufferRW, rayID, uint( mediumStackDepth ), uint( transTraversals ), mediumStack_ior_1, mediumStack_ior_2, mediumStack_ior_3, uint( pathWavelength.add( 0.5 ) ) );
		// DDFA: persist the (possibly mirror-tinted) see-through throughput for the next bounce.
		if ( aux ) If( aux.and( flags.bitAnd( uint( RAY_FLAG.AUX_LOCKED ) ).equal( uint( 0 ) ) ), () => {

			writeFeatureThroughput( rayBufferRW, rayID, featCarry );

		} );
		persistRng();

	} );

	return computeFn;

}

export { WG_SIZE as SHADE_WG_SIZE };
