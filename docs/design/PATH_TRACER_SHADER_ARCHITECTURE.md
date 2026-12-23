# Path Tracer Shader Architecture

Rayzee Path Tracing Engine – Internal Shader Design (PathTracer Stage Only)

---

## Scope & Exclusions

This document covers the path tracing stage's shader system for the **WebGPU backend (TSL)**. The renderer is a **pure wavefront path tracer**: a sequence of compute kernels, with no fragment-shader megakernel.

TSL (Three Shading Language) is a JavaScript shader authoring system that three.js's WebGPU backend compiles to WGSL at runtime. Shader modules live in `rayzee/src/shaders/` (kernels in `shaders/kernels/`), the stage in `rayzee/src/pathtracer/`.

Explicitly excluded (refer to separate docs):
- Denoisers (NRD, in `NRD_DENOISER.md`; OIDN in `CLAUDE.md`)
- Post-processing (tone mapping, auto exposure)
- Pipeline orchestration, backend, and state management (see `PIPELINE_ARCHITECTURE.md`)
- The renderer core / add-on boundary (see `CORE_AND_ADDONS.md`)

---

## High-Level Overview

The path tracer integrates the rendering equation by Monte Carlo, with multiple importance sampling (MIS) between material lobes and the light sources: an importance-sampled environment map, the physical sky's analytic sun, emissive triangles (light BVH or uniform CDF) and the analytic lamps.

It is a **wavefront**: path state lives in SoA storage buffers and every bounce is a separate set of compute kernels. Paths come from a fixed path budget, and the image streams through it in row bands. Per frame:

```
[integrator light pass]                      bidirectional / vcm only (add-on)
for each row band:
  [freezeMask, band 0] → resetFrameCounters → buildActivePixels → seedEnter → generateList     usePixelFreeze (the default)
  | generate → initActiveIndices                                         otherwise
  per bounce: extend → [global material sort] → shade → compact → compactCopyback
  finalWrite
```

It outputs three Multiple Render Targets (MRT) through write-only StorageTextures:

- `gColor` (rgba): RGB accumulated radiance + A = output alpha (1.0 opaque; coverage with a transparent background).
- `gNormalDepth` (rgba): world-space normal (xyz, 0–1 packed) + NDC depth (a, `computeNDCDepth`).
- `gAlbedo` (rgba): denoiser albedo (RGB) + a hit distance in A, written only while a stage requests it.

Key features:
- Progressive accumulation with temporal blending (in `FinalWriteKernel`).
- Adaptive sampling: a whole-frame convergence stop and a per-pixel freeze that skips converged pixels.
- Selectable random sequence (PCG / Halton / Sobol, the default).
- Stack-based two-level BVH traversal (TLAS → BLAS), with per-mesh visibility read from the BVH leaf.
- Physically based materials with multi-lobe sampling (diffuse, specular, sheen, clear coat, transmission), iridescence, anisotropy and random-walk subsurface scattering.
- Environment importance sampling from an exact piecewise-constant table (an RGBA32F texture).
- The physical sky's sun as a light of its own: drawn exactly on a miss, sampled by NEE, the two MIS-weighted.
- Light BVH for stochastic emissive-triangle sampling.
- Three camera projections in one kernel (`shaders/CameraRay.js`, switched by the `cameraProjection` uniform): pinhole, orthographic (parallel rays from the camera's image plane) and 360° equirectangular.
- Depth of field (thin lens with a flat focal plane, sized either by the blur asked for or as a physical lens) and per-pixel jitter for anti-aliasing.
- Firefly suppression (`regularizePathContribution`).
- Global material counting sort before Shade for shading coherence.
- Opt-in bidirectional and vertex-merging integrators, an add-on (`rayzee/addons/bidirectional`).

---

## Module Map (`rayzee/src/shaders/`)

Kernels use `Fn()`, `.compute()`, `If()`, `Loop()`, `.toVar()`, `.assign()`, and proxy-enhanced structs. Some leaf helpers use `wgslFn()`.

### Wavefront kernels (one compute node each)

| TSL Module | Key Exports | Role |
|---|---|---|
| `GenerateKernel.js` | `buildGenerateKernel()`, `GENERATE_WG_SIZE` | Primary rays (camera ray, DOF, jitter), the path's RNG seed, the default G-buffer slot. One builder, two kernels: `generate` (2D over the band) and `generateList` (1D over the active-pixel list) |
| `ExtendKernel.js` | `buildExtendKernel()`, `EXTEND_WG_SIZE` | Closest-hit `traverseBVH` per active ray → packed hit record, including the hit's facet normal and shadow-terminator lift (`HitFacet.js`) |
| `ShadeKernel.js` | `buildShadeKernel()`, `SHADE_WG_SIZE` | Misses and surface hits: emission, NEE (lamps, environment, sun, emissive triangles), transparency / transmission / medium stack / subsurface, the next bounce, aux G-buffer commits. Thread 0 zeroes `ACTIVE_RAY_COUNT` and `ACTIVE_ENERGY` for Compact |
| `CompactKernel.js` | `buildCompactKernel()`, `buildCompactSubgroupKernel()`, `COMPACT_WG_SIZE`, `LIST_WG_SIZE` | Stream-compacts surviving rays into the next index list and sums their throughput (`ACTIVE_ENERGY`). The subgroup variant is off (`_useSubgroupCompact`). Also the active list's bookkeeping: `initActiveIndices`, `resetFrameCounters`, `seedEnter`, `enterFull`, `snapshotBounceCount` and the copybacks (`buildCopybackKernel` and `recordSurvivors`, shared with the bidirectional light pass), and `writeListSizes` for GPU-sized dispatch |
| `SortGlobalKernels.js` | `buildResetGlobalHistKernel()`, `buildGlobalHistKernel()`, `buildGlobalPrefixKernel()`, `buildGlobalScatterKernel()`, `SORT_GLOBAL_WG_SIZE`, `SORT_GLOBAL_MAX_BINS` | Global material counting sort (reset → histogram → prefix sum → scatter) into material-pure workgroups; bins = material count, at most 256 |
| `FinalWriteKernel.js` | `buildFinalWriteKernel()`, `FINALWRITE_WG_SIZE`, `buildFreezeMaskKernel()`, `buildActivePixelsKernel()`, `buildCountConvergedKernel()` | Per pixel: temporal blend, MRT stores, the convergence statistics (m2, freeze streak); visMode 11 flags NaN/Inf red. Also the pixel freeze that reads the streak: the frame's frozen mask (dilated), the active list without frozen pixels, and the 3×3-eroded converged count |
| `DebugKernel.js` | `buildDebugKernel()`, `DEBUG_WG_SIZE` | Single-pass primary-ray debug views for visMode 1–10 (delegates to `TraceDebugMode`); mode 9 computed inline |

### Bidirectional add-on kernels

Built and dispatched by `addons/bidirectional/BidirectionalIntegrator.js`, never by `PathTracer` itself (see [Bidirectional integrator](#bidirectional-integrator)).

| TSL Module | Key Exports | Role |
|---|---|---|
| `LightGenerateKernel.js` | `buildLightGenerateKernel()` | Starts one light subpath per pool slot on a source picked from the source table: an emissive triangle, a lamp, the sun or the environment |
| `ConnectKernel.js` | `buildConnectKernel()` | Connects each camera vertex Shade left pending to one cached light vertex |
| `LightSplatKernel.js` | `buildLightSplatKernel()`, `buildSplatResolveKernel()` | Light tracing: every cached light vertex to the pinhole, into a fixed-point splat image; the resolve adds it in before FinalWrite |
| `MergeKernel.js` | `buildMergeClearKernel()`, `buildMergeInsertKernel()`, `buildMergeKernel()` | Vertex merging (`'vcm'` only): files the light vertices in a hash grid, then each pending camera vertex gathers those within its radius |
| `LightGuide.js` | `buildGuideKernel()`, `buildGuideClearKernel()`, `guidedDiscPdf()`, `recordEscape()` | Learns where light from infinity enters the scene from camera-path escapes; lights at infinity start their light paths from it |
| `Bidirectional.js`, `BidirectionalLamps.js` | MIS recursion, source table, lamp pick | Shared by the kernels above; Shade and Generate receive them through the integrator's `uniforms.lib` |

### Shared sampling / shading helpers (imported by the kernels)

| TSL Module | Key Exports | Role |
|---|---|---|
| `PathTracerCore.js` | `generateSampledDirection()`, `regularizePathContribution()`, `computeNDCDepth()`, `handleRussianRoulette()`, `DELTA_PDF` | BSDF direction sampling (one lobe from a cumulative chain), firefly suppression, NDC depth, adaptive Russian roulette |
| `BVHTraversal.js` | `traverseBVH()`, `traverseBVHShadow()`, `traverseBVHShadowCameraCulled()`, `traverseBVHDebug()`, `triangleSide()`, `sideAccepts()` | Two-level BVH closest-hit and any-hit traversal, inline triangle intersection and side culling |
| `CameraRay.js` | `generateRayFromCamera()`, `cameraClipDistance()` | Primary rays for the three projections, thin lens |
| `MaterialSampling.js` | `ImportanceSampleGGX()`, `ImportanceSampleCosine()`, `cosineWeightedSample()`, `sampleGGXVNDF()`, `sampleGGXVNDFAniso()` | Direction-sampling primitives (GGX, VNDF, cosine) |
| `MaterialEvaluation.js` | `evaluateMaterialResponse()`, `evaluateMaterialResponseFromDots()`, `evaluateSpecularDeltaFromDots()` | Combined multi-lobe BSDF evaluation; the delta lobe's reflectance |
| `MaterialProperties.js` | `calculateBRDFWeights()`, `calculateBSDFSamplingPDF()`, `calculateVNDFPDF()`, `evalIridescence()`, `DistributionGGX()`, `baseFresnelParams()` | Lobe weights, the lobe mixture's density, GGX terms, iridescence |
| `MaterialTransmission.js` | `sampleMicrofacetTransmission()`, `handleMaterialTransparency()`, `handleTransmission()`, medium structs | Refraction, dispersion, Beer–Lambert absorption, medium stack |
| `Subsurface.js` | `handleSubsurfaceEntry()`, `sampleChromaticCollision()`, `sampleHenyeyGreenstein()` | Random-walk subsurface scattering (reuses the medium stack) |
| `Clearcoat.js` | `sampleClearcoat()`, `ClearcoatResult` | Clear coat layer |
| `Environment.js` | `sampleEnvironment()`, `sampleEnvironmentExact()`, `environmentPdfExact()`, `equirectDirectionToUv()`, `groundProjectedEnvDir()` | Environment lookup, importance sampling and its density, direction↔UV, ground projection |
| `Sun.js` | `sunRadianceToward()`, `sampleSunDisc()` | The physical sky's sun disc: limb darkening, cut by the sky's horizon, uniform sampling of the cone |
| `EmissiveSampling.js` | `sampleEmissiveTriangle()`, `calculateEmissiveTriangleContribution()`, `calculateEmissiveLightPdf()`, `sampleSphericalTriangle()` | NEE from emissive triangles (uniform CDF path) |
| `LightBVHSampling.js` | `sampleLightBVHTriangle()`, `calculateLightBVHPdf()` | Stochastic light BVH descent, and the same density for a BSDF hit |
| `LightsCore.js` | Light structs and getters, `sampleSpotGoboMask()`, `sampleDirectionalGoboMask()`, `sampleIESProfile()`, `sampleSphQuad()` | Lamp definitions, gobo and IES lookups, spherical-rectangle sampling |
| `LightsDirect.js` | `traceShadowRay()`, `traceShadowRayRefractiveOpaque()`, `traceShadowRayCameraCulled()`, `calculateRayOffset()`, importance estimators | Shadow rays (alpha-cutout shadows included), per-lamp importance |
| `LightsIndirect.js` | `calculateIndirectLighting()` | Turns the sampled direction into the bounce: throughput and the pdf carried to the next vertex's MIS |
| `LightsSampling.js` | `calculateDirectLightingUnified()`, `calculateMaterialPDF()` | Lamp NEE (one lamp by weighted reservoir over the four lists) MIS'd with BSDF hits, then environment and sun NEE |
| `Fresnel.js` | `fresnelDielectric()`, `dielectricFresnelWeight()`, `fresnelSchlick()`, `iorToFresnel0()`, `dielectricF0()` | Exact unpolarised Fresnel at every dielectric interface (base layer, clear coat, glass, SSS boundary, glass shadows), as Cycles uses; Schlick for metals and iridescence; IOR↔F0 |
| `HitFacet.js` | `hitFacet()`, `packHitFacet()`, `unpackHitFacet()`, `windingNormal()` | The hit triangle's facet normal (and the terminator lift), computed in Extend and packed into the hit record's spare lane |
| `ShadowTerminator.js` | `shadowTerminatorLift()`, `shadowTerminatorOrigin()` | Cycles' Shadow Terminator → Geometry Offset: the smooth-surface lift for light and environment shadow rays |
| `Random.js` | `getDecorrelatedSeed()`, `getStratifiedSample()`, `getRandomSample1D()`, `getRandomSample2D()`, `pcgHash()` | PCG, Halton, Sobol |
| `TextureSampling.js` | `sampleAllMaterialTextures()`, `computeUVCache()`, `sampleDisplacementMap()`, `sampleBucket()`, `buildBucketTextureNodes()` | UV transforms; material maps from the sRGB and linear bucket arrays |
| `SceneResources.js` | `withSceneResources()`, `sceneResources()` | A renderer's scene textures and switches, carried in each kernel's build context |
| `Displacement.js` | `refineDisplacedIntersection()`, `DisplacementResult` | Ray-marched displacement refinement |
| `Debugger.js` | `TraceDebugMode()` | Debug visualization modes (reused by `DebugKernel`) |
| `Struct.js` | `struct()`, `Ray`, `HitInfo`, `RayTracingMaterial`, `DirectionSample`, `MaterialCache`, etc. | GPU-side struct definitions; `struct()` wraps TSL's for dot-notation fields |
| `Common.js` | `getDatafromStorageBuffer()`, `getMaterial()`, `triangleRow()`, `offsetRayOrigin()`, `SHADOW_END`, constants | Shared constants, storage-buffer accessors, ray spawn offset |
| `ThreePatches.js` | `gpuOnlyStorageAttribute()`, `StorageParts` | three.js fixes installed on import; storage attributes with no CPU array |

### Scene textures and per-kernel resources

`pathtracer/ShaderBuilder.js` builds the texture nodes the stage shares: the environment texture, the previous-frame MRT nodes (`prevColorTexNode`, `prevAlbedoTexNode`, `prevNormalDepthTexNode`) and the gobo and IES array nodes (1×1 placeholders until a library loads). `updateSceneTextures()`, `updateGoboMaps()` and `updateIESProfiles()` swap their `.value` in place. It builds no compute node and sets no shader state.

Material texture buckets, the albedo maps alpha-cutout shadow rays read, the gobo and IES textures and the alpha-shadow switch ride in each kernel's build context (`SceneResources.js`). A TSL function's body runs when its kernel compiles, often at the first dispatch, so module-level state was read from whichever renderer set it last. `_buildWavefrontKernels()` assembles `{ srgbBuckets, linearBuckets, shadowAlbedoMaps, goboMaps, iesProfiles, alphaShadows }` and roots each kernel that reads them with `withSceneResources( kernelCall, resources )` (its local `own()`): `shade` and `debug`, and the integrator's `lightGenerate`, `connect`, `merge` and `lightSplat`. Function bodies read them with `sceneResources( builder )` (`TextureSampling.js`, `Displacement.js`, `LightsCore.js`, `LightsDirect.js`, `BVHTraversal.js`); a kernel built without the context throws. The `NormalDepth` stage does the same for its own kernel.

---

## Stage Classes (`rayzee/src/pathtracer/`)

- **`PathTracerStage.js`** (`class PathTracerStage`): shared base — engine/scene infrastructure. Owns the 5 sub-managers (`UniformManager`, `MaterialDataManager`, `EnvironmentManager`, `ShaderBuilder`, `StorageTexturePool`), uniforms, camera and lights, BVH and scene buffers, accumulation and completion state, denoiser history resets, lifecycle, mesh visibility, and `setupMaterial()` (builds the shared scene texture nodes through `ShaderBuilder.createSceneTextureNodes`).
- **`PathTracer.js`** (`class PathTracer extends PathTracerStage`): the wavefront renderer. Owns the path pool (`PackedRayBuffer`, `QueueManager`, `KernelManager`), sizes the path budget, builds every core kernel in `_buildWavefrontKernels()` and drives the frame in `render()`. It also holds the integrator hooks (`registerIntegrator()`, `setIntegrator()`, `integrator`, `activeIntegrator`) and `requestOutput()`, through which a later stage asks Shade for an extra output.

### Wavefront resources (`rayzee/src/pathtracer/`)
- **`PackedRayBuffer.js`**: the SoA ray and hit buffers (`RAY`, `HIT` slot tables, `RAY_STRIDE`, `HIT_STRIDE`, `HIT_STRIDE_BIDIRECTIONAL`) with their read/write helpers, and the G-buffer helpers (`writeGBuffer`, `gbDecodeNormalDepth`, …). The G-buffer is the hit buffer's last region (`_gBufferBase`), not a buffer of its own: Shade binds eight storage buffers, and the device's other two are kept for the BVH and triangle stores' parts.
- **`QueueManager.js`**: active-index lists A/B, the sorted-index list, the sort histogram, the atomic counters (`COUNTER`; the light guide's counts follow `COUNTER.GUIDE`), the per-bounce snapshot buffer, and `RAY_FLAG`.
- **`KernelManager.js`**: registers and dispatches the compute nodes (`register()`, `dispatch()`, `has()`, `get()`). `setDispatchForCount()` and `setDispatchForGrid()` size a grid from the workgroup size the node was registered with; a 1D grid past `maxComputeWorkgroupsPerDimension` spills into a second dimension. `setIndirect( names, counts )` sizes kernels from workgroup counts a kernel wrote on the GPU (an `IndirectStorageBufferAttribute`, read by `dispatchWorkgroupsIndirect`) until set back to null.
- **`StorageTexturePool.js`**: 3 write-only MRT StorageTextures + 1 readable MRT RenderTarget, all at the render size and resized in place (the kernels keep the texture objects; three.js rebinds them on the next dispatch — `tests/gpu/storageTextureResize.test.js`); `getWriteTextures()`, `getReadTextures()`, `copyToReadTargets()`, `ensureSize()`.

---

## Render Targets & Output Semantics

MRT layout (written by `FinalWriteKernel` / `DebugKernel` into `StorageTexturePool`'s write textures, then copied to the readable RenderTarget and published as `pathtracer:color`, `pathtracer:normalDepth`, `pathtracer:albedo`):

```
textures[0] = gColor       // RGB accumulated radiance + A = output alpha
textures[1] = gNormalDepth // World-space normal (xyz, 0..1) + NDC depth (a)
textures[2] = gAlbedo      // Albedo (RGB) + hit distance (a) — denoiser input
```

A sample with a NaN or infinite channel is dropped to black before it is averaged in (`dropNonFinite`, read from the
float's bits: WGSL may fold `x != x` away), as pbrt's film drops it; averaged in, one stayed in its pixel for the rest of
the render. FinalWrite counts them in `COUNTER.NON_FINITE_SAMPLES`, a total over the render (zeroed on a restart's first
frame by the counter reset, which `_nonFiniteEpoch` mirrors), read with the other counters on their cadence
(`_noteNonFinite`; a readback issued before that frame 0 is dropped) and once more as `renderFrames`,
`renderUntilComplete` or the loop finishes a render (`readNonFiniteNow`); the first count after a frame 0 records
`render.non_finite_samples`, with the lowest pixel struck (`COUNTER.NON_FINITE_FIRST_PIXEL`: `atomicMax` of
0xFFFFFFFF − index, so a fresh buffer's 0 is none; reset with the count; `bench:node -- --only nonfinite` holds it to the
first pixel that differs from the clean render). A frozen pixel's stale sample is not counted again, and the emission kept apart for NRD
(`requestOutput( 'emission' )`) drops with its sample. Debug mode 11 shows the
sample as it came. Cost: a bit test and a rarely taken atomic; 53 of 54 quality goldens stayed bit-identical.

`gColor.a` is `1.0` for opaque output; with `transparentBackground` it carries the path's coverage alpha (also blended through accumulation).

`gNormalDepth` and `gAlbedo` are the aux outputs. They are written, and copied to the read target, only while a denoiser has them on (`setAuxGBufferEnabled()`, a live uniform, so toggling needs no rebuild). They accumulate on their own epoch (`auxAccumulationAlpha`, `hasPreviousAux`).

The aux data is staged in a **G-buffer** of one half-packed `uvec4` per path slot (`GBUFFER_STRIDE = 1`), the hit buffer's last region, written and read within the same band. Generate seeds each slot with normal +Z, depth 1 and black albedo. Shade writes the primary hit's NDC depth at bounce 0; normal and albedo are committed at the first surface diffuse enough to guide a denoiser, deferring through smooth mirrors and glass, and the path is then flagged `RAY_FLAG.AUX_LOCKED`. FinalWrite decodes the slot (`gbDecodeNormalDepth`, `gbDecodeAlbedo`, `gbDecodeHitDist`).

Behind smooth glass the guide follows the likelier branch only, as NVIDIA's primary surface replacement does: a path that
reflects where glass mostly transmits (or the reverse, by the Fresnel term at the surface normal), or that draws the opaque
base of mostly-clear glass, is flagged `RAY_FLAG.AUX_UNLIKELY`, and its commit carries the mark as the depth's sign
(`writeGBuffer( …, unlikely )`, `gbDecodeUnlikely`). FinalWrite averages the guide over unmarked samples only, counting
them per pixel (`_auxCountAttr`, `guideWeights`): marked samples stand in until the first unmarked one replaces them,
and a pixel never marked keeps the epoch's alpha, so it averages exactly as before. Following the sampled branch instead
speckled the guide behind thick glass (each sample picks a branch at each of its crossings), and OIDN's clean-guide models
kept the speckle in the picture: on the pbrt living room's tumblers at 30 spp the denoised error fell 16 % (0.081 → 0.069, the same
as a 512-spp guide gives), unchanged elsewhere; `glass-transmission`'s 64-spp denoise 0.00253 → 0.00225.

`gAlbedo.a` holds a hit distance only while a stage has asked for it: NRD calls `pathTracer.requestOutput( 'hitDistance', { encode } )`, and Shade then writes `encode( distance, viewZ )` at camera depth 1 — the first bounce's segment plus any alpha-skip run. The request is compiled into Shade (the kernels rebuild before the next frame); Shade holds no NRD code. Otherwise the lane is 0.

---

## Uniform Groups (JS → GPU Data Flow)

Uniforms are owned by `UniformManager` (`rayzee/src/pathtracer/`) and exposed on the stage through getters; `PathTracer` wires them into the kernel builders. Principal categories:

1. **Camera & DOF:** `cameraWorldMatrix`, `cameraProjectionMatrixInverse` (from `projectionInverseOf()`: a far plane past f32, as glTF's zfar 1e10, would round the far plane's w to 0 and turn every ray round), `cameraViewMatrix`, `cameraProjectionMatrix`; `cameraProjection` (`CAMERA_PROJECTION_IDS`), `panoLonRange`, `panoLatRange`, `panoLevelHorizon`; `enableDOF`, `dofMode`, `dofBlur`, `focusDistance`, `focalLength`, `aperture`, `apertureScale`, `anamorphicRatio`, `unitsPerMetre`.
2. **Frame & control:** `frame` (accumulation index), `seedFrame` (the RNG's frame axis), `resolution`, `maxBounces`, `maxSamples`, `transmissiveBounces`, `maxSubsurfaceSteps`, `maxTransparentBounces`, `renderMode`.
3. **Accumulation:** `enableAccumulation`, `accumulationAlpha`, `cameraIsMoving`, `hasPreviousAccumulated`, and for the aux outputs `auxAccumulationAlpha`, `hasPreviousAux` (+ prev-frame MRT texture nodes).
4. **Adaptive sampling:** `useAdaptiveSampling`, `noiseThreshold`, `adaptiveMinSamples`, `adaptiveStopFraction`; per-pixel freeze `usePixelFreeze`, `pixelFreezeThreshold`, `pixelFreezeStability`; `convergenceOverlay`.
5. **Sampling:** `samplingTechnique` (0 = PCG, 1 = Halton, 2 = Sobol, the default) — `samplingTechniqueUniform`, a module-level node in `Random.js` that `UniformManager` registers.
6. **Environment & background:** `enableEnvironment`, `environmentIntensity`, `environmentMatrix`, `envTotalSum` (> 0 while a sampling table is bound), `envResolution`; the physical sky's sun (`hasSun`, `sunDirection`, `sunRadiance`, `sunParams` = cos half-angle, solid angle, 1/sin², horizon dip); `backgroundIntensity`, `backgroundColor`, `backgroundBlurriness`, `backgroundBlurSamples`, `showBackground`, `transparentBackground`; ground projection (`groundProjectionEnabled`, `groundProjectionRadius`, `groundProjectionHeight`, `groundProjectionLevel`); shadow catcher (`enableGroundCatcher`, `groundCatcherHeight`).
7. **Lighting:** `numDirectionalLights`, `numPointLights`, `numSpotLights`, `numAreaLights` and the four light lists, `uniformArray`s of `LIGHT_FLOATS` per light, written in place (`PathTracerStage._writeLightList`): the shader bakes a list's length, and a list that outgrows its capacity rebuilds the kernels. `globalIlluminationIntensity`, `fireflyThreshold`, `shadowTerminatorOffset`, `enableAlphaShadows`.
8. **Emissive / Light BVH:** `enableEmissiveTriangleSampling`, `emissiveTriangleCount`, `lightVec4Offset`, `emissiveVec4Offset`, `emissiveTotalPower`, `emissiveBoost`, `lightBVHNodeCount`, `reverseMapVec4Offset`.
9. **Debug:** `visMode`, `debugVisScale`.

The scene buffers are storage nodes on the stage, not uniforms: `triangleStorageNode` (a `{ geo, shade }` pair, see below), `bvhStorageNode`, and the scene data buffer — `materialData.materialStorageNode`, whose light data sits behind the materials and is read through `lightDataNode` (it adds `lightVec4Offset`). A store past one binding's limit is split into parts (below). The environment's sampling table is a texture (`environment.envCDFTexture`).

Material maps are two lists of `MATERIAL_BUCKET_COUNT` (4) texture-array nodes, `srgbBuckets` and `linearBuckets`, built per kernel build by `buildBucketTextureNodes()` and repointed each frame by `_refreshWfTextureNodes()`. A map's packed index is `bucket * BUCKET_LAYER_STRIDE + layer` (stride 256); `sampleBucket()` picks the bucket with one `If`/`ElseIf` arm per bucket. The sRGB pool holds albedo, emissive, sheen colour and specular colour; the linear pool everything else (normal, bump, roughness, metalness, displacement, anisotropy, transmission, clear coat, clear coat roughness, sheen roughness, iridescence, iridescence thickness, specular intensity).

Wavefront uniforms live on `PathTracer`: `_wfRenderWidth`, `_wfRenderHeight`, `_wfMaxRayCount` (the current band's pixel count), `_wfCurrentBounce`, `_wfChunkRowBase`, `_wfChunkRows`, `_wfIsFirstChunk`; plus `_auxGBufferUniform`, `_cleanAuxNormalUniform` and `_dilateFrozenUniform`.

---

## Data Layouts (GPU storage buffers)

### Triangle data (`triangleStorageNode`)
Compact, vec4-aligned 5-slot layout (20 u32 lanes = 80 B per triangle, `TRIANGLE_DATA_LAYOUT` in `scene/BufferLayout.js`).
The store is bound as `uvec4`; positions and UVs are float bit patterns read with
`uintBitsToFloat`, and each vertex normal is an oct16 pair in its position's spare `.w` lane:
1. posA.xyz, normalA (oct16)
2. posB.xyz, normalB (oct16)
3. posC.xyz, normalC (oct16)
4. uvA.xy, uvB.xy
5. uvC.xy, flags, meshIndex

`flags` packs `materialIndex | side << 24 | shadowBlockerBits << 26`. The two blocker bits say
whether a shadow ray settles on this triangle without fetching its material: bit 26 always, bit
27 only while alpha-cutout shadows are off. While they are on, bit 27 marks a surface that may yet
block, which ends the shadow walk at itself (SHADING.md, "Surfaces light passes").

On the GPU the five rows live in two buffers: rows 1–3 (positions and normals, 48 B) in
`triangleGeoAttr` and rows 4–5 (UVs, flags, mesh index) in `triangleShadeAttr`. When no material
samples a texture (`SceneProcessor.textureCoordinates`), the shade buffer keeps only flags and mesh
index, a `uvec2` a triangle (`withoutUV` on the pair, 24 B a triangle less), and UVs read as zero;
`rebuildMaterials` brings them back when a texture arrives. The CPU records stay whole and
`PathTracerStage._uploadTriangles` splits them on upload. Kernels take the pair as
`triangleStorageNode = { geo, shade }` and read a row only through `triangleRow( tris, triIndex, row )`
(`shaders/Common.js`), which picks the buffer.

**Buffer parts.** Dawn caps one buffer at 4 GiB − 4, so past `maxStorageBufferBindingSize` the BVH,
geo and shade stores are each split into parts of whole records (`StorageParts`, `shaders/ThreePatches.js`)
and read through `splitStorage` (`shaders/Common.js`), which picks the part with an `If` chain. A store
that fits one buffer is a plain node and compiles exactly the old code. Every part is a binding, and
Shade binds five other buffers, so the parts total at most five (`PathTracerStage._assertBindings`).

Rows of one record are read through `storageRows`, one `If` chain for all of them: traversal reads a BVH node's
four vec4 together at the top of a visit (`nodeRows` in `BVHTraversal.js`), a cluster leaf its first and last,
`instanceRows` a TLAS leaf's three transform rows. A copy record is 12 lanes, so it can straddle two parts of
whole nodes and is read element by element. Triangle rows stay per element: geo in two parts costs +3 % frame
time here either way, read per row or in one branch. GPU time per sample against the single buffer (24155522.glb in Node on Dawn, 1024×768,
frames alternated between builds; unfolded, folded and clustered trees, path and bidirectional integrators):

| parts | per vec4 (before) | one branch a node |
|---|---|---|
| 2 | +3–8 % | +3–7 % (Extend 1–2 % faster, Shade the same) |
| 3 | +9–14 % | +4–7 % |

The two-part cost is in the traversal loops' node reads and nothing else: a second part holding a single node
(never read) costs the same, as does a branch-free read (both parts loaded, one selected), while traversal on the
single buffer beside parts every other read uses costs nothing.

### Two-level BVH (`bvhStorageNode`)
Combined buffer `[ TLAS | group trees | empty leaf | BLAS_0 | BLAS_1 | ... | copy records ]`, 16 floats (4 × vec4) per node:
- Inner node: child AABBs + child indices in slots 0–3 (4 reads, no child fetches).
- Leaf tags live in `nodeData0.w` as u32 bit patterns (`floatBitsToUint`), above `BVH_MAX_INDEX`.
- Triangle leaf (`TRIANGLE_LEAF`, 0x40000000): `[triOffset, triCount, _, tag]`.
- BLAS-pointer leaf (`BLAS_POINTER_LEAF`, 0x40000001): `[rootNodeIndex, entry, visibility, tag]`
  with the world-to-object rows in slots 4–15. Slot `[1]` is the TLAS entry (the placement, unless
  placements are grouped); visibility is free-fetched with the leaf; bit 30 of slot `[1]`
  (`TLAS_LEAF_IDENTITY`) marks a baked placement whose ray transform is skipped.

**Grouped placements.** Instanced meshes sharing one matrix list under the same host transform are one
object. So are siblings under a group holding equal lists of two copies or more (glTF's EXT_mesh_gpu_instancing gives
each primitive of a node an InstancedMesh with its own copy of one list): `_sameMatrixList` then makes them share the
first one's attribute, since a group copy is traced through one member's list and an edit must reach them all. It
compares lists only where parent, count and the first and last copies agree, so shared pbrt/USD lists never reach the
compare; two objects added to the scene itself are never matched. Each copy is one TLAS entry whose root is a small
tree over the members' BLAS roots (the group
trees, plain inner nodes in the copies' shared object space), so traversal is unchanged. A hidden
member's child points at the empty leaf. `InstanceTable.entryOf` / `repOf` map placements and entries.

**Copy clusters** (past 1M TLAS entries): the TLAS is built over leaves of up to four neighbouring
copies of any objects (`CLUSTER_LEAF`, 0x40000003; layout in `BufferLayout.js`). The leaf holds each
copy's box in bytes on a power-of-two grid and one word a copy — its root, the identity bit and
`CLUSTER_COPY_HIDDEN` — and each copy's world-to-object rows are a 48 B record after the BLASes
(`copyRecordBase` on the buffer). About 80 B a copy against 128.

**Folded leaves** (scenes past `FOLD_LEAVES_TRIANGLES`, 40M stored triangles): every triangle leaf
of ≤ 15 triangles (`BVH_FOLDED_LEAF_MAX`) is folded into its parent (`bvh/BVHLeafFold.js`).
The parent's child slot then holds `~( first << 4 | count )`, the value traversal pushes, so a
folded reference sits at 2^31 or above and a leaf node is `tag >> 30 === 1`. BLAS nodes roughly
halve (55.7M Moana: 50.1M → 32.0M nodes, 3.1 → 2.0 GB), images bit-identical. The tree buffer
attribute carries `foldedLeaves`, and `BVHTraversal.js` emits the folded code only for such a tree:
it cost 0.5–3.7 % GPU time in every variant tried, so an unfolded tree runs the old code exactly.
Offsets are rebased through `rebaseNodes` and refits go through `BVHRefitter`, which both read
folded children.

⚠️ Triangles of a geometry shared by several placements are in **object space**: the ray is
transformed into that space on entering the leaf and the hit's `instanceLeaf` names the leaf to
transform back through. Single-use and emissive geometry is baked to world space behind an
identity leaf instead, so it needs no transform either way.

### More on the scene buffers

What the sections above leave out: why the stores are split, buffer parts in practice, and the instance table.

On the GPU the five rows are split across two buffers — rows 0–2 (positions + packed normals) in
`triangleGeoAttr`, rows 3–4 (UVs, flags, mesh index) in `triangleShadeAttr` — because one buffer of
80 B a triangle hit the 4 GB storage-buffer limit at 53.6M; geo alone at 48 B reaches 89.5M. The CPU
records stay whole; `PathTracerStage._uploadTriangles` splits them on every upload path.
Kernels take the pair as `triangleBuffer = { geo, shade }` (`stage.triangleStorageNode`). When no material samples a
texture (`usesTextureCoordinates`, `SceneProcessor.textureCoordinates`) the shade store holds only flags and mesh index,
a `uvec2` a triangle (24 B less; `withoutUV` on the pair), and `triangleRow` reads its UVs as zero; `rebuildMaterials`
brings them back when a texture arrives.

**Vertex colours** (`scene/VertexColors.js`, `shaders/VertexColor.js`) are a uvec4 a triangle behind the last shade row, in
the same buffer (no binding of their own), allocated only while some mesh shows one that is not white: three RGB9E5
corners, then three 10-bit alphas with two flags (set; unlit, whose emission they multiply too). A row of zeros is white,
so only coloured meshes are written. They are written in the tree's order, from the geometry, and again when a background
rebuild reorders a mesh or the working space changes. `triangleBuffer.colorBase` is where they start, null without them, and
gates every use, so other scenes' WGSL is unchanged. The hit record holds UVs, not barycentrics: `applyVertexColor`
finds them from the hit point. ⚠️ Light sampling weighs an unlit surface by its flat emission: unbiased, noisier where its
colours vary widely. The compact layout and spilled scenes have none (`geometry.vertex_colors_dropped`).

**Buffer parts.** Dawn caps one buffer at 4 GiB − 4 even where Metal allows 13.3 GB, so past
`maxStorageBufferBindingSize` the BVH, geo and shade stores are each split into parts of whole records
(`StorageParts` in `shaders/ThreePatches.js`; `stage._bvhParts` / `_geoParts` / `_shadeParts`), read through
`splitStorage` (`shaders/Common.js`): `getDatafromStorageBuffer` → `storageElement` picks the part with an
`If` chain; `storageRows` picks it once for several rows of one record — a BVH node's four vec4 and a TLAS
leaf's transform are read in one branch (a 12-lane copy record can straddle two parts and stays per element).
A store that fits one buffer is a plain node and compiles exactly the old code. Every part is a
binding: Shade binds 5 others (rays, hits, counters, active indices, scene data), so parts total ≤ 5 of the
device's 10 — `_assertBindings` refuses before upload. The BVH and geo both in two parts fit (Shade and
two VCM kernels then sit at 10). Measured in Node, forced with `stage.bufferPartBytes` (a test hook):
images byte-identical; a split BVH costs +3–7 % frame time at two parts or three (read per vec4, three
parts cost +9–14 %; the table above), split geo +0–3 %.
`tests/gpu/splitBuffers.test.js` traces folded and unfolded trees over 2–3 parts against single buffers,
`groupedInstances.test.js` instances and copy clusters over three.

⚠️ An empty scene's tree is one empty triangle leaf
(`emptyBVH()` in `RayzeeRenderer.js`): sixteen zeros read as an inner node whose children are itself, and a CPU walk of
the TLAS (the bidirectional integrator's `_visibleSceneBounds`) searched it forever whenever a frame ran between an
unload and the next build.

- Indices and leaf tags in slot `[3]` are **u32 bit patterns**, read with `floatBitsToUint`.
  Stored as float *values* they rounded past 2^24 and sent rays to a neighbouring node, which
  silently erased geometry from large scenes. Every valid index is below `BVH_MAX_INDEX` (2^30)
  and the tags sit above it, so `nodeTag >= BVH_MAX_INDEX` means leaf — in an unfolded BVH.
- **BLAS-pointer leaf** (`BLAS_POINTER_LEAF`, 0x40000001): `[rootNodeIndex, entry, visibility, tag]`,
  and slots 4–15 hold the world-to-object matrix rows. Slot `[1]` carries the **TLAS entry** index
  masked by `TLAS_PLACEMENT_MASK` (the placement, unless placements are grouped); its bit 30 (`TLAS_LEAF_IDENTITY`)
  says the matrix is identity, which is how a baked placement tells traversal to skip the ray transform.
- **Grouped placements** (`InstanceTable.setGroups`): instanced meshes sharing one `instanceMatrix` attribute (siblings
  with equal lists are made to share one, `_sameMatrixList`) under the same host transform (non-emissive, non-deforming — `GeometryExtractor._instanceGroups`) are one object: each copy is
  ONE TLAS entry whose root is a small tree over the members' BLAS roots (plain inner nodes in the copies' shared object
  space, so traversal is unchanged). Members keep their placements, so transforms, visibility and refit stay per mesh;
  `entryOf` / `repOf` map placements and entries. A hidden member's child points at the empty leaf with a far point box
  (`BVH_EMPTY_BOX`; an inverted box is entered everywhere), and the refitter reads that box back as empty. A part moved
  alone takes its siblings along (`SceneProcessor._withGroupSiblings`). The pbrt/USD builder shares one attribute
  between a template's shapes at the same relative transform, and its placement budget counts copies. Whole Moana
  island: 50.99M TLAS entries → 39.92M; a five-part render byte-identical grouped or not, 224k → 154k entries.
  `tests/gpu/groupedInstances.test.js` holds hits, hidden members and refits to the ungrouped tree.
- **Copy clusters** (past `CLUSTER_MIN_ENTRIES`, 1M TLAS entries; `config.clusterCopies`): the TLAS is built over leaves
  of up to `CLUSTER_SIZE` (4) neighbouring copies of any objects — the entries halved at the centre median of their widest
  axis (`InstanceTable.formClusters`), so the count is ⌈entries / 4⌉ before any bounds (the BLAS cache needs `blasBase`
  then). The load groups them in TLAS workers over shared memory (`SceneProcessor._groupCopiesInWorkers`): one splits
  the top into ranges, the rest finish the ranges, the same order as one pass (the island: 30 s on the page; 40M
  copies in Node 13.6 → 3.6 s). Each copy's world-to-object rows are a 48 B record after the BLASes (`recordNodeStart`, `copyRecordBase` on the
  buffer); the leaf (`CLUSTER_LEAF`, layout in `BufferLayout.js`) holds byte boxes of each copy on a power-of-two grid and
  one word a copy: root | identity | `CLUSTER_COPY_HIDDEN`, so visibility and identity are per copy. ~80 B a copy against
  128; Moana's 39.9M entries → 10M leaves. Traversal pushes the copies a ray reaches nearest-first as
  `COPY_ENTRY | leaf << 2 | k` and handles one with `Continue()`: nesting the node visit in an `Else` overflowed the JS
  stack building the island's Shade. `instanceLeaf` is then the record index. Cost +17–20 % frame time on clustered
  scenes (plant set and island). ⚠️ Grouping copies of one object only (Morton order) made loose leaves and 2.2× the
  traversal time — the grouping, not the code (one copy a leaf: +7–11 %).
- **Geometry storage is hybrid.** A geometry used by exactly one placement — or one that emits
  light — is **baked to world space** behind an identity leaf. A geometry shared by several
  placements stays in **object space** and the ray is moved into it on entry. Emissive instanced
  meshes are expanded to per-instance triangles so every copy lights the scene.
- **`InstanceTable`**: per-**placement** metadata (a million instances cost a matrix each, not a
  million Object3Ds). `sourceMesh[placement]` names the template; `placementRunOf(template)`
  gives that template's contiguous run. ⚠️ Never index it with a mesh/template index.
  Transforms are **runs of rows** (`matrixRow( p )` returns the offset into `rowArray`, which it sets): an InstancedMesh
  hosted at the origin is read in its own `instanceMatrix` list, never copied, and the first write to such a run copies
  it into an array of the table's own (`_writeRow`), so a move never rewrites the three.js matrices. The copy into one
  pool was 3 GB beside the lists on the Moana island, and the allocation that failed it in Chrome. `table.world` exists
  only when one own run holds everything (tests).
- **`TLASBuilder`**: SAH BVH over entry AABBs (`writeEntryWorldAABBs`) with cached flatten buffer

### Compact layout (scenes past the in-memory line)

A static scene that the load's survey prices past `SAFE_SCENE_BYTES` goes to the GPU packed (`stage.compactLayout`,
decided in `planSpill` with or without a disk; `memorySpill: false` keeps the plain layout). No geo store is made.

- **Corners in clusters** (`scene/TriangleClusters.js`, `PathTracerStage.buildClusteredCorners`). A cluster is whole BVH
  leaves with at most 256 distinct corners; each corner (position + packed normal, 16 B) is kept once and a triangle
  names its three by bytes. One uvec4 store, in parts like the others: each triangle's `[ corner base, word ]` (8 B, two
  a row) for every reader without a leaf node, then the corners. A leaf node of ≤ 12 triangles also keeps its cluster's
  base in slot [2] and its words in lanes 4–15, so traversal reads no pair first; a folded leaf reads the pairs. The
  corners read back bit for bit.
- **Objects' trees 4-wide** (`bvh/WideBVH.js`, `buildWideBVH`): each object's binary tree collapsed into nodes of up to
  four children, their boxes quantised as a copy cluster's are, leaves folded. The top level (TLAS, group trees) stays
  binary, so visibility and moves keep writing its nodes; what in it names an object — a placement leaf, a copy
  cluster's copies, a group tree's inner nodes — is renamed to the wide root on the way up (`_renameObjectRoots`).
  Traversal takes either kind of node (`WIDE_NODE` sits among the leaf tags). The stack is sized from each wide tree's
  own need (`collapseSteps` returns it) through `traversalStackNeed( …, { count, objectNeed } )`.
- **Copy records 32 B** (`packCopyRecord`: position f32, rotation as its smallest three components × 20 bits, inverse
  scales f32). A copy sheared past `COPY_SHEAR_LIMIT` keeps its 12 lanes in an overflow table behind, its slot naming it.

**The build** (`pathtracer/CompactLayout.js`) runs after the upload, from the binary records where they are, in memory
or spilled. Each pass is cut into jobs of 512K records — triangles at leaf boundaries, objects whole, copy records in
ranges — run in `CompactWorker`s (`CompactJobs.js` on the page where there are none): every job counted, the GPU buffer
sized from the counts, then every job packed at its offset and uploaded, each drained before its lane takes the next.
A worker views a resident chunk's shared memory; a spilled piece the page reads for it, one at a time, 4 MB a step, and
hands over: a worker reading the spill file itself went at 0.48 GB/s for eight together against the page's 3 GB/s, and
eight reads at once on the page at a third of one. The jobs allocate next to nothing (the collapse keeps one frame a
depth): with a few arrays a node, the island's object trees took 90 s of worker time a pass, without them 4.7 s.

Edits write the CPU's binary tree (`stage.cpuTree` or the chunks) as before; `_writeTreeRecords` sends their compact
form (a record sheared only after the load is drawn as its nearest unsheared one, warned once). A refit throws
(`SceneEdits.js`): an object's corners and tree are packed once.

Whole Moana island (USD, 111.6M triangles, 39.9M copies), Chrome, production build, live OIDN, 24 GB Mac, same
session against main:

| | plain | compact |
|---|---|---|
| corners | geo store 5.36 GB | 2.78 GB (117.95M corners, 1.06 a triangle), packed in 14.5 s (one thread: 33.7 s) |
| tree | 5.53 GB | 3.71 GB (top 20.0M nodes kept; objects 36.5M → 17.5M nodes; copy records 1.92 → 1.29 GB, 597,242 sheared), built in 10.1 s (one thread: 39.1 s) |
| GPU process | 13.0 GB settled and peak | 8.6–9.0 GB settled, 9.0 GB peak |
| load / first frame | 270 s / 296 s | 239 s / 243 s (one thread: 287 / 296 s) |
| frame (512 × 214) | 107–125 ms | 115–120 ms |

The first frame waited on macOS wiring the GPU's buffers out of swap: with 4.4 GB less it waits a fifth as long. The
corner pass is bound by reading the spilled records twice (8.9 GB a pass, 213 jobs on 8 workers); its workers compute
1.7 s of each pass.

### Scene data: materials, then lights (`materialStorageNode`)
One buffer, one Shade binding: `[ materials | light BVH nodes | emissive entries | bit-trail map ]`. Light reads go through `lightDataNode`, which adds `lightVec4Offset` (where the light data starts). Material edits upload only the material region.

35 vec4 slots (140 floats) per material, laid out by `MATERIAL_DATA_LAYOUT` (`scene/BufferLayout.js`) and written only by `packMaterial()` (`materials/MaterialPacking.js`): the shadow-path fields first (IOR, transmission, thickness, attenuation, opacity, side, alpha), then base colour / metalness / emissive / roughness, map indices, clear coat, dispersion, sheen, specular, iridescence, bump and displacement, the per-map UV transforms, subsurface, anisotropy, the extension-map indices, and the bump map's distance and size (read only for a bump-mapped material).

### Emissive triangles / Light BVH (the light data)
`[ light BVH nodes | emissive entries | bit-trail map ]` behind the materials (`PathTracerStage._rebuildLightBuffer`). Within the light data, `emissiveVec4Offset` is where the emissive entries start and `reverseMapVec4Offset` where the per-triangle bit trails start. Shade reads the bit trails only while `emissiveTriangleCount > 0`, so with no emitter active the map is a four-float placeholder rather than one float a triangle.

### Environment sampling table (`envCDFTexture`, RGBA32F)
The exact table (`environment/EnvironmentExactTable.js`): `buildExactEnvironmentTable()` builds it (in `CDFWorker` for HDRIs and colour skies) and `packExactTable()` lays it out as a `(w + 1) × h` RGBA float texture. Texel `(x, y)` holds row `y`'s entry `x` — its running sum, the sum below it, and the guides of steps `2x` and `2x + 1`; texel `(w, y)` holds the rows' entry `y` likewise. The table is at most `EXACT_TABLE_MAX_WIDTH` (1024) cells wide; a larger map gives each cell k × k texels. Read with integer `.load()`. It is a texture because Shade has no storage-buffer binding to spare.

### Packed ray buffers (`PackedRayBuffer.js`)
SoA within a buffer: field `slot` of path `id` lives at `id + slot * capacity`.
- **RAY** (`vec4`, `RAY_STRIDE = 7`): `ORIGIN_META`, `DIR_FLAGS`, `THROUGHPUT_PDF`, `RADIANCE_ALPHA`, `MEDIUM_STACK`, `MEDIUM_SIGMA_A`, `SSS_SIGMA_S`.
- **HIT** (`uvec4`, `HIT_STRIDE = 3`): `DIST_TRI_BARY` (distance, triangle, texture UV — not barycentrics; Extend moves the distance onto the triangle's plane), `NORMAL_MAT` (the **interpolated** normal as oct16, material, instance leaf + 1, and in `.w` the facet normal as an 11:11 octahedral pair plus the terminator lift's top 10 half-float bits — `HitFacet.js`), `RNG` (the path's RNG state; the bidirectional integrator keeps its MIS partial sums in `.y` / `.z`). There is no separate RNG buffer: Shade is at the device's 10 storage buffers.
- Under the bidirectional integrator the hit stride is `HIT_STRIDE_BIDIRECTIONAL` (7: four `VERTEX` slots for a camera vertex's pending connection), and the light vertex cache follows the path regions in the same buffer.

**Path budget.** The pool holds a fixed number of paths B, independent of resolution, computed once in `_computePathBudget()`: the RAY buffer (and HIT with any light vertex cache) must fit 0.9 × `maxStorageBufferBindingSize`, the pool at most a quarter of `deviceMemoryGB()` (`navigator.deviceMemory`, or the host's `hostMemoryGB`), clamped to [512², 2048²] paths. `_updateChunkLayout()` cuts the image into bands of `floor( B / width )` rows. A resolution change updates the render-size uniforms and the band layout only — no reallocation, no kernel rebuild. The per-pixel buffers that persist across bands and frames (`m2`, freeze streak, frozen mask) are sized to `MAX_STORAGE_TEXTURE_SIZE²` pixels.

---

## Per-Frame Execution Flow (`PathTracer.render()`)

1. Bail if `!isReady || !_wavefrontReady`. Rebuild the kernels first if the packed light buffer or a light list was reallocated, or an output request changed. Apply a lockstep readback that is due.
2. Stop if the frame is complete: `isComplete`, `frameCount >= completionThreshold`, or the convergence stop (`_isConvergedComplete()`). A pending aux seed frame (denoiser switched on after completion) still runs.
3. `_handleResize()`; camera and accumulation uniforms; `_setWfDispatch()` (sizes `debug`, `countConvergedDilated` and `freezeMask` to the frame); repoint the prev-frame MRT and scene texture nodes (`_refreshWfTextureNodes()`).
4. **Debug shortcut:** if `visMode` is 1–10, dispatch `debug` over the whole frame, copy to the read targets, publish, and return. (Mode 11 runs the normal pipeline; FinalWrite flags NaN/Inf.)
5. `integrator?.beginFrame( loopBound )` — the bidirectional add-on's light pass; plain path tracing has no integrator.
6. **Band loop** — for each band of ≤ `_chunkRows` rows, `_setChunk()` sets the band uniforms and the per-band grids, then:
   - Seed the active list. With `usePixelFreeze` (on by default): `freezeMask` on band 0 (the whole frame's frozen mask, decided before any band's `finalWrite` rewrites the streaks its dilation reads) → `resetFrameCounters` → `buildActivePixels` (scatters the pixels not frozen) → `seedEnter` (records the band's pixel count) → `generateList`. Otherwise, or on an aux seed frame: `generate` → `initActiveIndices` (identity list).
   - Band 0 only, with adaptive sampling on and a readback due this frame: `countConvergedDilated` (the 3×3-eroded converged count).
   - **Bounce loop**, `bounce` from 0 to `loopBound` = `maxBounces + transmissiveBounces + maxSubsurfaceSteps + 1` (a camera path takes one segment past its last bounce, flagged `RAY_FLAG.EMISSION_ONLY`):
     - Size the bounce kernels (`bounceKernels`: the camera loop's, plus the integrator's own). Dynamic dispatch (the default): on the GPU, from the rays entering the bounce — `initActiveIndices` or `seedEnter` write bounce 0's workgroup counts (and size `generateList`), each copyback the next bounce's, into `_bounceSizes[ bounce % 2 ]`; at least one workgroup, so every kernel's thread 0 still runs, spilling into y past `maxComputeWorkgroupsPerDimension`. Without dynamic dispatch, `enterFull` and full grids.
     - `extend`.
     - With the material sort (`wavefrontSortMaterials`, on by default, only above 8 materials): `resetGlobalHist` → `globalHist` → `globalPrefix` → `globalScatter`. Shade then reads the sorted list; Compact still reads the unsorted one.
     - `integrator?.beforeShade()` → `shade` (thread 0 zeroes `ACTIVE_RAY_COUNT` / `ACTIVE_ENERGY`) → `integrator?.afterShade()`.
     - `compact` → `compactCopyback` / `compactCopybackOdd` by bounce parity (thread 0 records the survivor count and energy, seeds `ENTERING_COUNT` and writes the next bounce's sizes); without dynamic dispatch, `snapshotBounceCount`.
     - Early exit when last frame's survivors at this bounce carried less than `_bounceEarlyExitThreshold` (1e-4) of a full band's throughput, from the band's own curve. Energy, not ray count: past Russian roulette a few survivors carry the weight of many.
   - `integrator?.resolve()` → `finalWrite`.
7. `_maybeReadbackCounters()`: every 4 frames, at a settled view, read back the survivor curve and the convergence counters asynchronously, never on a final render's one-bounce first frame (lockstep mode reads at frame 1, applied at 2, then every 4 frames, applied 4 later).
8. `copyToReadTargets()` (aux attachments only while aux is on); publish to context; emit events; `frameCount++` unless in interaction mode.

There is no swap of the active-index lists: kernels are bound to list A at build time, Compact writes B, and `compactCopyback` copies the survivors B→A for the next bounce.

Every band keeps its own survivor curve. `bounceCounts` holds band 0's counts and energy, the bidirectional light pass's, every other band's, then each band's bounce-0 pixel count (`QueueManager.curveOffset` / `pixelCountOffset`), with room for every band a frame within the reserve can need. A curve read in other bands (a resize, a new path budget) is re-cut for the current ones by pixel share (`_fitCurveToBands`) for the early exit. A frozen pixel is not traced, so its pool slot holds an older ray's sample, in bands another pixel's: `finalWrite` keeps its colour, second moment, geometry bit and denoiser aux. Until 2026-10 a frame of more than one band ran full grids every bounce with no early exit. Measured on 24155522.glb (Dawn, Apple M5 Pro, 20 bounces, lockstep, 32 frames): 3840×2160, two bands, 1474 → 1090 ms a frame, within 1 % of tracing it as one band; 1024² forced into four bands 241 → 179 ms, against 147 as one (the rest is encoding four times the passes).

Until 2026-10 the CPU sized each bounce from the curve, `1.5 × survivors + 1024`, and ran full grids wherever it had no curve measured at the settled view: a render's first frames, after a resize, while the camera moved. Sized on the GPU instead, 24155522.glb (production, 30 spp, renderUntilComplete): 4096² 60.8 → 58.8 s, frame 0 1.85 → 1.05 s and frame 1 3.07 → 2.04 s; 1080p 7.63 → 7.42 s; pictures bit for bit the same. Settled frames are unchanged: the grid's spare threads only read `ENTERING_COUNT` and stop.

### Shade kernel (per-ray work)
- Miss: the environment or backdrop (background blur and colour, ground projection, transparent background), MIS-weighted against environment NEE (`environmentPdfExact`), then the sun disc, power-heuristic weighted against sun NEE when the sending vertex could have drawn that direction (`RAY_FLAG.SUN_NEE`). A primary ray can also hit the analytic shadow-catcher plane (`enableGroundCatcher`).
- Hit: an `EMISSION_ONLY` segment ends at once on an opaque surface that does not glow. Otherwise: material textures (`sampleAllMaterialTextures`), aux G-buffer commits, emission (MIS-weighted against emissive NEE), transparency / transmission / medium stack / subsurface (`handleMaterialTransparency`), direct lighting (`calculateDirectLightingUnified`: lamp, environment and sun NEE), emissive-triangle NEE when `enableEmissiveTriangleSampling` is on (light BVH when `lightBVHNodeCount > 0`, else `calculateEmissiveTriangleContribution`), then the bounce (`generateSampledDirection` → `calculateIndirectLighting`), Russian roulette (`handleRussianRoulette`), and the continued ray.

### A function's own variables: under 8 KB
WGSL caps the bytes of a function's own `var`s at 8,192 (`let`s and parameters take none). WebKit enforces it; Dawn and
Firefox do not. TSL declares every `.toVar()` at the top of its function and inlines every `Fn` without a layout into
its caller, so Shade's `main` held ~2,400 variables, 32 KB on a one-plane scene and 50 KB with every feature compiled
in. Safari 26.5 refused the kernel ("The combined byte size of all variables in this function exceeds 8192 bytes"), and
three bidirectional kernels too (Connect 15.8 KB). What Safari counts, measured with test modules: every declared `var`
(unused ones too), a `vec3` as 12 bytes, each function on its own — a callee's variables are not its caller's.

Two things keep every function far under it:
- **`compactFunctionVariables`** (`shaders/ThreePatches.js`, on `createProgram` for compute): before the module is
  created, a `nodeVar` written once and read only after it in its block becomes a typed `let`; a variable never used is
  dropped; the rest share a slot with variables of the same type whose uses do not overlap, a loop-carried value live
  through its whole loop. A variable first written in a branch is zeroed where its uses begin, unless a loop encloses
  them (it could carry a value between iterations); one whose address is taken is left alone. 20–40 ms a Shade build.
- **`kernelFunction`** (`shaders/Common.js`): a helper declared once a kernel instead of inlined at each call. The
  shadow ray (`traceShadowRay`) is one: Shade inlined its BVH walk at 8 call sites, a seventh of Shade's WGSL.

Shade with every feature compiled in, path tracing: 49.8 → 3.7 KB, WGSL 1.32 → 1.10 MB; vcm's largest function
3.3 KB. Renders on Dawn bit for bit the same on 24155522.glb, the one-plane scene and bidirectional/vcm, 11 of 12,288
values one rounding step apart with every feature on. Safari against Dawn on the plane scene: largest difference 1.2e-7.
`tests/gpu/functionVariables.test.js` holds every kernel, every feature on, under 8,192 bytes under both integrators.

### Bidirectional integrator
Opt-in (`settings.set( 'integrator', 'bidirectional' | 'vcm' )`) and an add-on: `rayzee/addons/bidirectional` exports `BidirectionalIntegrator` (`addons/bidirectional/BidirectionalIntegrator.js`), installed with `pathTracer.registerIntegrator( [ 'bidirectional', 'vcm' ], pt => new BidirectionalIntegrator( pt ) )` (`PathTracerApp` does this). `setIntegrator()` picks it and rebuilds the kernels; an unregistered name records `capability.missing`. `'path'` builds exactly the unidirectional kernels.

`PathTracer` calls the integrator at fixed points: at build `beforeKernelBuild()`, `hitStride`, `cacheBytes()` and `lightVertices` (path budget and hit buffer), `allocate()`, `registerKernels()`; per frame `beginFrame()`, `beforeShade()`, `afterShade()`, `resolve()`; at readback `curveKey` and `applyLightCurve()`. The integrator owns its uniforms, buffers and kernels. Generate and Shade receive its `uniforms` as `bidirectional` and take the bidirectional shading functions from `uniforms.lib` (`Bidirectional.js`, `BidirectionalLamps.js`, `guidedDiscPdf`, `recordEscape`), so the core imports none of them. Its controls are on `pathTracer.activeIntegrator`.

Frame: `beginFrame()` updates the source table and the light guide (`guideClear`, `guideBuild`), then traces the light subpaths through the same pool — `lightGenerate`, the bounce loop (`extend` / sort / `shade` / `compact` / `lightCopyback`, sized off the light pass's own survivor curve), `lightSplat`, and for `'vcm'` `mergeClear` → `mergeInsert`. Each camera bounce then adds `connect` (and `merge`) after `shade`, and each band `splatResolve` before `finalWrite`.

A light ray in Shade skips everything camera-only, stores its vertices in the light vertex cache (the hit buffer's tail) and scatters with the adjoint BSDF. Camera vertices leave a pending record that ConnectKernel resolves after Shade. In this mode Shade samples every light itself rather than through `calculateDirectLightingUnified`, and the bidirectional strategies' shadow rays treat glass as opaque (`traceShadowRayRefractiveOpaque`). Full notes in `docs/design/BIDIRECTIONAL.md`.

---

## Light BVH Architecture (`LightBVHSampling.js`)

The light BVH organizes emissive triangles into a power-weighted tree so NEE picks an emitter by its likely contribution rather than from a flat CDF.

### Stochastic Tree Traversal
`sampleLightBVHTriangle()` performs a single-path stochastic descent:
1. Start at the root.
2. At each inner node, weigh each child by its power, its distance² to the shading point and its emission orientation cone (`lbvhNodeImportance`).
3. Pick one child in proportion; track the selection probability.
4. At a leaf, pick a triangle in proportion to its power (under an emission map, times the map's mean over it: see SHADING.md, "Emission maps in light sampling").
5. Sample a point on it — spherical-triangle sampling when the triangle is near or large (`useSphericalSampling`), area sampling otherwise — and return an `EmissiveSample` with its solid-angle pdf.

### Integration
Shade uses it while `lightBVHNodeCount > 0` and falls back to the uniform-CDF path otherwise. When a BSDF ray hits an emitter, `calculateLightBVHPdf()` re-walks the same descent along the triangle's stored bit trail, so the MIS weight uses the density NEE sampled with.

### Builder
`LightBVHBuilder.js` (in `rayzee/src/lights/`, run by `EmissiveTriangleBuilder`): median split on the longest centroid axis (a three-way quickselect around a median of three keys: the two-way one went quadratic on scattered emitters, 1M in 18.8 s, now 1.5 s, and a middle pivot alone on a ring of emitters), at most 8 triangles a leaf, an orientation cone per node, and a root-to-leaf bit trail per triangle. A node's cone is the tighter of its children's union (pbrt's) and a cone about its own mean normal: unions taken two at a time widen up the tree, and cones a hair apart read as parallel (acos of a dot 1 ulp below 1 is 1.5e-8 rad, their cross product 0) and joined into the whole sphere — on a gently curved panel, a fifth to a half of the inner nodes. A scene with no emitters gets one dummy leaf. A change of emission alone (an edit or an animation pose; no emitter gained, lost, moved or hidden) keeps the tree, whose shape comes from positions only: `refitLightPowers` updates the node powers (leaves in the build's order, inner nodes as left + right), the emitter entries and the CDF, and the bit-trail map stays in the light buffer unsent (`_rebuildLightBuffer`). A pose on 11k emitting triangles: 6.1 → 0.6 ms (buster_drone.glb).

---

## Random Sampling Architecture (`Random.js`)

### Techniques
`samplingTechnique` selects the generator:
- `0` — PCG (general-purpose)
- `1` — Halton (per-digit additive scrambling, each digit's offset from an LCG's high bits: its low bit only alternates,
  and taken from there every pixel drew one of two base-2 sequences). Every call draws bases 2, 3 (5, 7), so each
  dimension takes the sequence in an order of its own (the frame Owen-shuffled by the dimension's scramble inside
  `haltonScrambled`, as Sobol's padded dimensions are), which maps the first 2^m frames onto an aligned block of 2^m
  points: each power of two of samples stays evenly spread, a count between two less so in base 3 (as Sobol's nets).
  ⚠️ The shuffle is made per call: one shuffled index held across a sample's calls cost Shade 5 % on the clearcoat
  scenes with Halton off (register pressure at the kernel's peak). A 1D dimension is scrambled apart from the 2D one
  of the same index, and a value never reaches 1. With
  one order, two dimensions differed by a fixed digit offset and moved in lockstep within a pixel: 256 samples of two 1D
  dimensions filled 23 cells of a 16 × 16 grid (168 now), and one dimension 129–193 of its 256 strata (all now). Against a
  2048-spp Sobol render at 64 spp: RMSE cornell-emissive 0.020 → 0.0097, spheres-gradient 0.011 → 0.0041, rough-diffuse
  0.0039 → 0.0027 (Sobol 0.0087 / 0.0040 / 0.0022), and the 0.3 % bright mean gone (`tests/gpu/haltonScramble.test.js`)
- `2` — Sobol (Owen-scrambled), the default

The STBN blue-noise atlases were removed in 9.2.0; no live code path read them.

**The sampler seed** (`samplerSeed`, pbrt's `--seed`) is a compile-time constant in each sampling kernel's build context
(`withSamplerSeed` / `samplerSeed( builder )`, `shaders/SceneResources.js`; Generate, Shade, Debug and the bidirectional
kernels through `own`). `pixelKey` XORs it (× 0x9E3779B9) into the pixel index every Sobol and Halton scramble hashes,
and `seededState` hashes it (× 0x85EBCA6B) into the first random state Generate and LightGenerate draw from, so every
dimension, the PCG ones included, changes with it. At 0 neither emits anything: the kernels are the unseeded ones, bit
for bit (`tests/gpu/samplerSeed.test.js`). A change rebuilds the kernels (`_compiledSamplerSeed`). Measured: two seeds'
16-sample renders of cornell-emissive averaged have 0.701 of one's RMSE against 512 samples (independent: 0.707;
`bench:node -- --only seed`).

### Strategies
- The primary ray's jitter within the pixel is the sequence's own 2D sample (`getStratifiedSample`, sample index 1, so it is independent of the first scatter).
- `getRandomSample1D` / `getRandomSample2D` draw on an explicit dimension: each bounce owns `SAMPLER_DIMS_PER_BOUNCE` (32) dimensions, and per-pixel variable-count draws use the range from `SAMPLER_DIM_AUX_BASE`.
- Fast RNG (`RandomValueFast`) for non-critical samples (the DOF lens disk, `RandomPointInCircle`).

### Seeding
`getDecorrelatedSeed(pixelCoord, rayIndex, frame)` mixes primes + combined hashes (PCG + Wang) to avoid frame-to-frame correlation. Kernels pass `seedFrame` as its frame, not the accumulation index.

### Multi-Dimensional Interface
`getRandomSampleND` returns up to 4D sample vectors with technique-specific mapping.

---

## BVH Traversal (`BVHTraversal.js`)

Highlights:
- Iterative explicit stack, sized for the tree (`bvh/TraversalStack.js`): a push past its end is dropped, and with it
  the nearer child's geometry. `setBVHData` records the deepest the stack can get on any ray (`traversalStackNeed`: an
  inner node max(2, 1 + each child's), a BLAS-pointer leaf its root's, a cluster of k copies k − 1 + its deepest
  root's; children follow parents, so one sweep from the end), rounded up to 8 within [40, 128] (64 for a tree with
  chunks on disk); the kernels build with it, and grow it when a later tree needs more. Scenes within 40 keep the
  kernels they had. Measured 2026-11-08: 24155522 38, San Miguel 40, bistro-night 44, kroken 42, zero-day 43, landscape
  53 — a worst case: bistro-night and landscape rendered identically at 40 and at their size (no pixel differed, 384²,
  16–32 spp), at the same speed. Sweep 6–10 ns a node. Two-level dispatch (TLAS → BLAS).
- Inner nodes store both child AABBs + child indices (4 reads, no separate child fetches).
- Early pruning: compare child-bound min distance against the current closest hit; the far child is pushed first.
- Per-mesh visibility: at a BLAS-pointer leaf the visibility flag (slot `[2]`) is checked before pushing the BLAS root — an entire hidden mesh's BLAS is skipped. There is no separate visibility buffer.
- Copy clusters (only compiled for a clustered tree, `copyRecordBase` on the buffer): a cluster leaf pushes `COPY_ENTRY | leaf << 2 | k` for each copy whose byte box the ray reaches, nearest first; popping one moves the ray into that copy's space from its record and handles it with `Continue()` (nesting the node visit in an `Else` overflowed the JS stack building a large Shade). A copy's hidden bit skips it, and `instanceLeaf` is then the record index.
- Triangle intersection is inline; front/back/double-side culling uses the per-triangle side flag (bits 24–25 of `flags`, row 5, in the shade buffer), for the camera's view only: Extend culls a ray not yet `REDIRECTED` or flagged `UNDER_SURFACE` (it dipped under its own facet). Other bounces hit both sides, as shadow rays always have. Rays inside a medium bypass culling to hit glass/SSS back faces.
- `traverseBVHShadow` is the shadow ray's walk, a plain function built where it is called: it returns whether a blocker was hit (early exit) and, handed a list, keeps the nearest surfaces light passes for `traceShadowRay` to resolve (SHADING.md, "Surfaces light passes"); `traverseBVHShadowCameraCulled` applies the camera's culling (bidirectional light tracing); `traverseBVHDebug` counts box and triangle tests for the debug views.

Mesh visibility is maintained CPU-side by `PathTracerStage._patchTLASLeafVisibility()` (driven by `updateAllMeshVisibility()`, `setMeshVisibilityData()` and `updateMeshVisibility()`), which writes the flag into the combined BVH buffer at the TLAS leaf — or the copy's hidden bit in its cluster leaf; `_flushBVHEdits()` uploads only the touched leaves. World visibility is resolved by walking the parent chain (`_isWorldVisible`).

---

## Material Sampling & Evaluation

### BRDF Weights
`calculateBRDFWeights` computes per-lobe weights from roughness, metalness, IOR, sheen colour and cached derived factors (`MaterialCache`).

### Direction Sampling (`generateSampledDirection`, PathTracerCore.js)
Selects one lobe via a cumulative-probability chain (diffuse → specular → sheen → clear coat → transmission), emitted as a single mutually-exclusive WGSL branch:
- Diffuse: cosine hemisphere.
- Specular: GGX VNDF (anisotropic when `anisotropy > 0`); at roughness 0 an exact mirror, a delta lobe.
- Sheen: GGX at the sheen sampling roughness; draws below the surface are dropped, not redirected.
- Clear coat: VNDF at the clamped clear coat roughness.
- Transmission: `sampleMicrofacetTransmission` (refraction, TIR, dispersion); its density includes the lobe's selection weight.

Every reflection lobe reports one mixture density (`calculateBSDFSamplingPDF`), since any of them could have produced the direction; a delta lobe reports `DELTA_PDF` (1e6) with its value scaled to match. Returns a `DirectionSample { direction, value, pdf, isTransmission, colorWeight }` with `pdf` clamped to `MIN_PDF`. Material classification (`mc`) and cached weights are resolved by the caller and passed in (a TSL `Fn` can't write back to caller variables).

### Evaluation (`evaluateMaterialResponse`)
Combines diffuse, microfacet specular (GGX D/G/F), transmission, sheen, clear coat and iridescence.

### Where spawned rays start
Every ray leaving a surface starts at `offsetRayOrigin( p, n )` (`Common.js`, Cycles' ray_offset: 1e-5 along `n` within one unit of the origin, 32 float ULPs per axis beyond), with `n` the **facet** normal on the side the ray leaves — never the interpolated one, which on foliage cards points away from the card and left pass-through rays inside its plane. A shadow ray towards a sampled light point is re-aimed from that origin and stops `SHADOW_END` (1 − 1e-4) of the way. Light and environment shadow rays from a smooth-shaded triangle are first lifted towards the smooth surface near the terminator (`ShadowTerminator.js`, setting `shadowTerminatorOffset`, default 0.1 as in Blender). Horizon checks still use the interpolated normal.

### Transmission, medium & subsurface
`MaterialTransmission.js` handles refractive events, the medium stack, Beer–Lambert absorption and dispersion. `Subsurface.js` implements random-walk SSS reusing the medium stack (`maxSubsurfaceSteps` caps the walk).

### Indirect lighting (`calculateIndirectLighting`, LightsIndirect.js)
Turns the `generateSampledDirection` draw into the bounce: throughput `f · NoL / pdf`, or the sampler's own tint for refraction, and the draw's pdf, carried as the next vertex's `prevBouncePdf` for MIS against NEE. A non-positive pdf falls back to a cosine bounce. The environment is not an indirect strategy; it is reached through NEE and the miss.

---

## Environment Importance Sampling (`Environment.js`)

### Table-Based Sampling
`sampleEnvironmentExact` inverts the piecewise-constant table in `envCDFTexture` (`environment/EnvironmentExactTable.js`): the row is found from the rows' running sums, then the cell within it. A step's guide names the entry at once in most draws; otherwise a binary search runs between the guides. The draw lands exactly at the density `environmentPdfExact` reads back from the same sums. The table is MIS-compensated (each texel weighs what it has above the mean) and keeps a floor on every cell.

A solid colour's table is the same at any brightness (each weight, the mean subtracted from it and the floor all scale
together), so a new colour of the solid sky keeps the table and only `envTotalSum` changes
(`EnvironmentManager._reuseSolidTable`, `environmentRadianceIntegral` — the full build's own arithmetic) while that
table is still the one bound; from or to black, or once another table was bound (the physical sky's is freed when its
mode is left), it is built again. A colour change took 24 ms in Node and 16 ms in Chrome (36 at worst), now 0.5 ms;
renders after one matched a fresh build bit for bit (a marginal entry may differ in its last bit). Builds are numbered
(`_cdfGeneration`): one that lands after a newer build, a kept table or a sky is dropped, and each async build ends only
its own worker (`EquirectHDRInfo.updateFromAsync`) — ending the shared one left a second build in flight unsettled.

### Direction Conversion
`equirectDirectionToUv` / `equirectUvToDirection` map between spherical and UV space applying `environmentMatrix` (HDRI rotation).

### Sampling & PDF
`sampleEnvironment` evaluates radiance for arbitrary directions; a cell's density is its share of the table over its uv area, divided by 2π² sin θ for solid angle. `envTotalSum` > 0 says a table is bound. `getGroundProjectedDirection` / `groundProjectedEnvDir` bend the primary-ray background lookup onto a virtual ground when ground projection is enabled.

### The physical sky
An add-on (`rayzee/addons/physical-sky`): the core bakes `'procedural'` mode only once `environmentManager.setProceduralSky( PhysicalSky )` has installed the class (`PathTracerApp` does this); without it the mode records `capability.missing`. The sky texture and its table are both written on the GPU (`addons/physical-sky/PhysicalSky.js`, bake kernels in `addons/physical-sky/Atmosphere.js`; the table by `addons/physical-sky/EnvironmentCDF.js`, the GPU twin of `buildExactEnvironmentTable` in the same packed layout), so the samplers above read them exactly as they read an HDRI's. `envTotalSum` arrives a few frames after each bake. The sun is not in the texture: environment NEE's loop runs a second pass for it (`sampleSunDisc`, 2D dimension +9).

---

## Accumulation & Temporal Blending (`FinalWriteKernel`)

- For each pixel, the current radiance is blended with the previous accumulated MRT:
  `final = mix( previous, current, accumulationAlpha )` (colour and alpha; the aux outputs with `auxAccumulationAlpha`).
- The blend runs only when `enableAccumulation && !cameraIsMoving && frame > 0 && hasPreviousAccumulated` and `visMode != 11`.
- A pixel frozen in an earlier frame was not traced, so its accumulated colour passes through unchanged.
- `accumulationAlpha` is computed CPU-side, 1 / ( frame + 1 ), in `_updateAccumulationUniforms`; in interaction mode it is 1 with no history.
- FinalWrite also keeps the convergence statistics: a running mean of luminance² (`m2`) for the whole-frame stop, and a per-pixel streak whose length freezes a pixel (`pixelFreezeStability` frames).

---

## TSL Authoring Patterns

### Compute kernel definition
```js
const computeFn = Fn( () => {
    const tid = instanceIndex; // 1D kernels; 2D ones derive (x, y) from workgroupId and localId
    If( tid.greaterThanEqual( atomicLoad( counters.element( uint( COUNTER.ENTERING_COUNT ) ) ) ), () => {
        Return();
    } );
    // ... read SoA buffers, do work, write SoA buffers / StorageTextures
} );
km.register( 'name', computeFn().compute( [ groups, 1, 1 ], [ WG_SIZE, 1, 1 ] ) );
```

### Key Patterns

| Aspect | TSL (current) |
|---|---|
| Language | JS functions → WGSL |
| Structs | `struct()` from `Struct.js` (Proxy-wrapped) |
| Uniforms | `uniform(1.0, 'float')` node objects |
| Loops | `Loop(count, ({ i }) => { ... })` |
| Branching | `If(x.greaterThan(0), () => { ... })` |
| If/Else chains | `If().ElseIf().Else()` — must chain, not separate `If()` blocks |
| Compute output | `textureStore(writeTex, coord, value).toWriteOnly()` + SoA buffer writes |
| Storage RW / RO | `storage( attr, type )` and `.toReadOnly()` on one attribute share one GPU buffer |
| Scene resources | `withSceneResources()` at the kernel root, `sceneResources( builder )` in a function body |
| Includes | ES module `import` |

> **Critical**: Use chained `If().ElseIf().Else()` for exclusive branches. Separate `If()` blocks generate independent WGSL `if` statements where inactive branches can contaminate results.

### Uniform Management
Uniforms are `uniform()` node objects owned by `UniformManager` and accessed via `stage.uniforms.get(name)` / dynamic getters (e.g. `this.maxBounces`). Uniforms are created once; only `.value` is mutated to preserve the compiled shader graph.

### StorageTexture writes
Kernels write MRT outputs to write-only StorageTextures (`textureStore(...).toWriteOnly()`); `copyToReadTargets` then copies them into a readable RenderTarget for downstream stages and for the next frame's blend (StorageTextures can't be sampled cross-dispatch).

---

## Debug Modes (`visMode`)

Modes 1–10 dispatch a single `DebugKernel` (one primary-ray hit per pixel, no bounce loop or accumulation) which delegates to `TraceDebugMode` (mode 9 computed inline). Mode 11 runs the normal pipeline; `FinalWriteKernel` flags NaN/Inf.

| Mode | Visualization |
|---|---|
| 1 | Surface normals |
| 2 | NDC depth |
| 3 | Albedo |
| 4 | Emissive |
| 5 | Indirect (one-bounce GI) |
| 6 | Environment reflection |
| 7 | Triangle-test count heat map |
| 8 | Box-test count heat map |
| 9 | Stratified jitter pattern (inline in DebugKernel) |
| 10 | Environment luminance heat map |
| 11 | NaN/Inf detector (red where the accumulated color is NaN/Inf) |

---

## Performance Optimization Strategies

| Area | Technique | Benefit |
|---|---|---|
| BVH Traversal | Inner-node child AABBs in-node (4 reads, no child fetches) | Reduced memory bandwidth |
| Mesh Visibility | Visibility flag free-fetched at BLAS-pointer leaf | Entire BLAS skipped for hidden meshes, no extra read |
| Wavefront | Stream compaction + per-bounce dispatch sized on the GPU from the rays entering it | Dead rays dropped; dispatch tracks the survivors |
| Wavefront | Per-bounce early exit on the survivors' throughput | Skips tail bounces that carry no energy |
| Wavefront | Fixed path budget streamed in row bands | Bounded memory; a resize reallocates and recompiles nothing |
| Adaptive sampling | Per-pixel freeze (`freezeMask`, `buildActivePixels`) + whole-frame convergence stop | Converged pixels stop being traced |
| Sorting | Global material counting sort (above 8 materials) | Material-pure workgroups for Shade |
| Light BVH | Power- and orientation-weighted stochastic descent | O(log N) emissive sampling vs O(N) CDF |
| RNG | Fast RNG for non-critical samples | Lower ALU cost |
| Material Sampling | Caller-resolved classification + cached BRDF weights | Avoid recomputation |
| Direction Sampling | Single mutually-exclusive lobe branch (cumulative CDF) | Less divergence |
| Accumulation | Disabled during camera movement | Prevents temporal instability |
| Resolution | Reduced render size while the camera moves (`interactionRenderScale`, 0.5 by default; a viewer setting `PathTracerApp` defines with `settings.define`) | A quarter of the rays per frame at 0.5; bounces kept, so no brightness pop when the camera stops |
| Data Access | Aligned vec4 SoA packing | Coalesced GPU memory reads |

---

## Error & Stability Guards

- Minimum PDF clamps (`MIN_PDF`, 0.001) prevent division by zero in MIS weights; a non-positive bounce pdf falls back to a cosine bounce.
- While aux is on, Generate seeds every G-buffer slot with normal +Z, depth 1 and black albedo, so a pixel that commits nothing still decodes to a valid normal.
- Environment densities return 0 where sin θ is 0 (the poles), and a drawn offset is clamped inside its cell.
- Total internal reflection in `sampleMicrofacetTransmission` reflects about the sampled microfacet and reports that reflection's pdf.
- Firefly suppression via `regularizePathContribution`: soft, path-length aware, indirect contributions only.

---

## Extension Points

1. **Add a new material lobe**: integrate into `calculateBRDFWeights`, the `generateSampledDirection` lobe chain (PathTracerCore.js), the mixture density `calculateBSDFSamplingPDF`, and `evaluateMaterialResponse`.
2. **Change environment sampling**: keep `sampleEnvironmentExact` and `environmentPdfExact` drawing and reporting from the same table, and `addons/physical-sky/EnvironmentCDF.js` in step with `buildExactEnvironmentTable`. An alias table was tried: unbiased, but it broke the samples' stratification and doubled a furnace's noise.
3. **Add a wavefront kernel**: build a new `Fn().compute()`, register it in `_buildWavefrontKernels`, dispatch it in `render()`. A new integrator plugs into the integrator hooks instead (see `BidirectionalIntegrator`); never branch on it inside `PathTracer`.
4. **Per-triangle custom attributes**: expand the triangle layout (`scene/BufferLayout.js`), the geo/shade split in `PathTracerStage._uploadTriangles`, and the interpolation in `traverseBVH`.
5. **Per-pixel ray policies**: `freezeMask` already decides which pixels are traced (the pixel freeze), `buildActivePixels` lists them and `generateList` traces only that list.

---

## Glossary

- **Wavefront**: ray-batch path tracing where each bounce is a separate compute kernel over surviving rays.
- **Path budget / band**: the fixed number of paths in flight, and the rows of the image processed through it at once.
- **MIS**: Multiple Importance Sampling.
- **VNDF**: Visible Normal Distribution Function sampling for GGX.
- **CDF**: Cumulative Distribution Function used to invert distributions for sampling.
- **NEE**: Next Event Estimation (direct light sampling).
- **DOF**: Depth of Field.
- **Firefly**: bright outlier sample from a low PDF / high radiance.
- **SoA**: Structure of Arrays (the packed ray/hit buffer layout).
- **TLAS / BLAS**: top-/bottom-level acceleration structure.
- **SSS**: subsurface scattering (random walk).
- **VCM**: vertex connection and merging (bidirectional path tracing plus photon-style merging).
- **TSL**: Three Shading Language — JS-based shaders compiled to WGSL.

---

## Diff-Friendly Summary For Refactors

| File | Critical Symbols | Purpose |
|---|---|---|
| `pathtracer/PathTracer.js` | `render()`, `_buildWavefrontKernels()`, `_computePathBudget()`, `_setChunk()`, `setIntegrator()`, `requestOutput()` | Per-frame dispatch order, kernel build, path budget, integrator hooks |
| `pathtracer/PathTracerStage.js` | `setupMaterial()`, `updateAllMeshVisibility()`, `_patchTLASLeafVisibility()`, `_uploadTriangles()` | Shared infra, scene texture nodes, mesh visibility |
| `addons/bidirectional/BidirectionalIntegrator.js` | `registerKernels()`, `beginFrame()`, `afterShade()`, `resolve()` | Bidirectional / VCM add-on |
| `shaders/kernels/GenerateKernel.js` | `buildGenerateKernel()` | Primary ray generation |
| `shaders/kernels/ExtendKernel.js` | `buildExtendKernel()` | Closest-hit traversal |
| `shaders/kernels/ShadeKernel.js` | `buildShadeKernel()` | Direct/indirect lighting, transmission, aux G-buffer |
| `shaders/kernels/CompactKernel.js` | `buildCompactKernel()`, `buildCompactSubgroupKernel()` | Survivor stream compaction, and the active list's bookkeeping kernels |
| `shaders/kernels/FinalWriteKernel.js` | `buildFinalWriteKernel()`, the freeze kernels | Accumulation, convergence statistics, MRT writes; pixel freeze and the converged count |
| `shaders/PathTracerCore.js` | `generateSampledDirection()`, `handleRussianRoulette()`, `computeNDCDepth()` | Shared sampling helpers |
| `shaders/BVHTraversal.js` | `traverseBVH()`, `traverseBVHShadow()` | Acceleration traversal, visibility, inline side culling |
| `shaders/Environment.js` | `sampleEnvironment()`, `sampleEnvironmentExact()`, `environmentPdfExact()` | HDR env sampling & PDF |
| `shaders/SceneResources.js` | `withSceneResources()`, `sceneResources()` | Per-kernel scene resources |
| `shaders/LightBVHSampling.js` | `sampleLightBVHTriangle()`, `calculateLightBVHPdf()` | Light BVH stochastic descent |
| `shaders/Random.js` | `getDecorrelatedSeed()`, `getStratifiedSample()` | Sampling quality |
| `pathtracer/PackedRayBuffer.js` | `RAY`/`HIT`, read/write helpers | SoA buffer layout |
| `pathtracer/QueueManager.js` | `COUNTER`, `RAY_FLAG`, active/sorted queues | Ray queues + atomic counters |
| `pathtracer/KernelManager.js` | `register()`, `dispatch()`, `setDispatchForCount()`, `setDispatchForGrid()`, `setIndirect()` | Kernel registry, grid sizing and GPU-written sizes |

Numerical constants to keep consistent:
- `MIN_PDF`, `DELTA_PDF`, `SHADOW_END`, epsilon thresholds in environment & BVH.
- Prime numbers in RNG seeding (altering them affects noise stability).

---

End of document.
