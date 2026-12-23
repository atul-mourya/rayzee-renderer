# Animation and transforms

Animation playback (glTF, pbrt and USD), the transform gizmo, video export, the timeline, and how each of them moves
geometry. Lives in `rayzee/src/viewer/animation/` and `viewer/overlays/`; CLAUDE.md keeps the rules.

glTF / pbrt animation playback and interactive object transforms:
- **`AnimationManager.js`**: Owns Three.js `AnimationMixer`. Key methods: `play()`, `stop()`, `seekTo(time)`, `setSpeed()`, `setLoop()`. Two modes, picked at `init()`: **deforming** (any SkinnedMesh or morph track) — posed on the CPU (`scene/MeshPose.js`), returned as a per-mesh reader for `refitBVH` that reads only skinned and morphed meshes (`isDeformable`, the extractor's rule), while every other mesh the clip moved is on the reader (`reader.placed`) and goes to `applyPoseCallback` as in a rigid clip through `applyPlaced( reader )` once the refit has landed (the render loop's `.finally`, VideoRenderManager after its await): placed sooner, a prop on a bone ran a pose ahead of the hand holding it; **rigid** (everything else) — `update()`/`seekTo()` update only the subtrees the clip's tracks name (or the whole model in one pass when those cover most of it), return null and hand only the meshes whose world matrix or visibility changed to `applyPoseCallback` → `PathTracerApp._applyAnimationPose` (placement matrices + TLAS refit, visibility flags, followed camera). `stop()` re-applies the restored pose. `dispose()` stops every action (each binding restores its node as it is let go)
and drops the mixer whole: three's `uncacheRoot` recounts the remaining bindings at each removal, 1.7 s of stall when a
model replaced Zero-Day's 6,177 animated meshes. ⚠️ Never refit a mesh that only moves: triangles are shared between placements of one geometry, so baking a pose moves every copy. Until 2026-11-13 a deforming clip baked them, and a moved mesh whose geometry another used dragged every copy along (each kept its old box, so rays missed the parts that left it), or did not move at all when it was not the first to use it.
- **`scene/MeshPose.js`**: `poseVertices( mesh, P, N )` skins and morphs a mesh's vertices and normals; three.js's
  `getVertexPosition` results, with each bone's matrix multiplied out once a pose instead of once a vertex (30,803
  vertices: 3.06 → 1.08 ms, normals included). The extractor poses a skinned or morphed mesh with it at load, so a model
  opens as its file stands and not as it was modelled; the reader carries the normals (`reader.normals`), so smooth
  shading survives a refit. Framing (`visibleBounds`) takes a skin's posed box too, projected uvs stay where it was
  modelled, and a bending mesh of several materials is split by `splitBySurface`, each part on the same skeleton:
  three.js's own split makes plain meshes, which stood still while the rest of the character moved. ⚠️ Normals go through the cofactors of the blended 3×3, not its inverse: a bone scaled flat
  has none.
- **pbrt animation** (`addons/archives/pbrt/PBRTAnimation.js`): a frame sequence (`frame25.pbrt`, `frame35.pbrt`, … in one directory, three or more, the number no decimal's fraction: `hair-eumel-2` and `-8` are two scenes) loads as ONE clip, keyed at frame number / 30 fps. Each frame's shapes are aligned with the previous frame's (LCS over geometry+material+emission keys), so a moved shape keeps one mesh; shapes that come and go get a visibility track switching halfway between keys (float32 key times made an exact-key seek show the previous frame); moving placements become `placement_N` Groups; a template redefined by a frame becomes a variant `name @frame`. `ActiveTransform`/`TransformTimes` become two keys. Moving shapes are never merged. `loadFile( file, { animation: false } )` or a `pbrtEntry` loads one frame. An animated embedded camera is followed while selected (`userData.__rayzeeSourceUuid` links the switcher's copy to the animated original).
- **USD animation** (`addons/archives/usd/USDMotion.js`): a stage's time samples load as one rigid clip, first to last
  time code: moving prims are Groups with their transform and `visible` tracks, a camera adds `fov`, a light `intensity` and
  `color`. Skeletons and blend shapes (`USDSkel.js`) add skinned and morphed meshes, animated points morphed
  ones with a target a sample, and the clip is a deforming one. An instancer's own copies are not played.
  SCENE_IMPORT.md, "Time", "Skeletons" and "Animated points".
- **`TransformManager.js`**: Interactive translate/rotate/scale gizmo via Three.js `TransformControls`. Creates its own `Scene` for gizmo rendering (not SceneHelpers — its `visible` guard blocks gizmo). On drag end, calls `app.updateMeshTransforms( affectedIndices )` — a gizmo only changes a placement's matrix, and triangles are stored in object space, so nothing per-vertex is read or written. The mode changes only from the viewport toolbar: the letter keys belong to walk mode, so the gizmo has no shortcuts.
- **`VideoRenderManager.js`**: Offline frame-by-frame animation video export. Drives seek → BVH refit → SPP accumulation → frame window → OIDN denoise → canvas capture cycle per frame. Saves/restores engine state, stops rAF loop during render, delivers `ImageBitmap` frames via callback for encoding. A `timeline` option seeks `app.timeline` in video time each frame, with or without a clip (without one the video lasts `timeline.duration`). The scene's frame sequences (a volume's) go with the clip where there is one, else with the timeline.
- **`TimelineManager.js`** + **`CameraTrack.js`** — authored animation, meant to grow into the full animation system (more tracks, a scrubber). `TimelineManager` (`app.timeline`) combines the tracks (`duration`, `animates`, `seek( time )`) and owns playback: `play()`/`stop()` on three's `Timer`, advanced from `animate()` before the controls update, controls locked; `configureForMode` stops it. `TIMELINE_CHANGED` fires on key edits (`track`) and playback. Each track owns its keys and how it applies them — a new track gets its own `addKey`/`seek`, and the manager only folds it into those three. `CameraTrack` is the first: keys of `{ time, position, target, fov, orthoHeight }`, sampled through three.js `InterpolateSmooth` keyframe tracks — position and target (lookAt, so a shared subject stays centred), FOV, log orthographic height. ⚠️ three's `ZeroSlopeEnding` flattens only the start (the end tangent is half the last slope), so each end gets a mirrored key instead and time is clamped to the keys. The scene's frame sequences (a VDB volume's; VOLUMES.md → Sequences) count in `duration` and `animates` and are seeked with every `seek`; `settled()` resolves once their frames show, and the video export awaits it each frame. Keys come from `cameraManager.captureView()` and play through `applyPose()`. They are not cameras: `+` in the Camera tab saves cameras, the Anim tab keys the timeline. A replace-load clears them with the saved cameras.

**Animation data flow**:
1. `AssetLoader` preserves `data.animations` from GLTFLoader (or the pbrt or USD builder's clip, or `loadObject3D`'s object's)
2. `AnimationManager.init()` creates mixer on the model root (with fallback to scene root for track resolution)
3. Per frame: `mixer.update(delta)` → `mixerRoot.updateMatrixWorld(true)` → deforming: `poseVertices()` per mesh → `refitBVH(reader)` via worker; rigid: `applyPoseCallback` → `updateMeshTransforms` + TLAS range upload. Either way a light under an animated node, or aimed at one, is handed over too (`lights`) and `lightManager.followSources` moves its copy (position, rotation, an area light's size, the target; a full reset, as no motion history follows moved light); intensity, colour, visibility, distance, decay, angle and penumbra follow where the source changed since the last follow (`seen`), so a host's edit of the copy stays until the clip changes that property; intensity tracks are scaled by the light's load conversion (`userData.__intensityScale`, candela/lux/nits → the engine's watts) in a clip of its own per load sharing the other tracks (`inEngineUnits`; Bezier handles too), so playing and stopping agree with the converted rest value; a deforming clip's stop leaves its lights on the last pose with its meshes (both wait for the next play or seek); a clip's end is reported (`onFinished`) once its last pose has reached the lights; a saved session's restored copies are re-linked by type and name. A glTF's light tracks arrive through KHR_animation_pointer
(Blender's exporter writes an animated light so): three.js skips a channel naming no node, and `animationPointerPlugin`
(`loaders/GLTFAnimationPointer.js`) adds them to the clip as three keys its own — the light's (node's) name with
`intensity`, `color`, `distance` (range; none on a directional light), `angle` (outer cone) and `penumbra` ( 1 − inner /
outer over both cones' keys, sampled 8 times between them as it is not linear in the cones, stepped where both step);
a node's visibility (`/nodes/n/extensions/KHR_node_visibility/visible`) becomes three's `visible` track, which the rigid
path already follows, and `nodeVisibilityPlugin` hides a node the file marks not visible (three.js reads neither); a
perspective camera's `yfov` becomes three's `fov` (degrees), a camera's `znear` its `near` and an orthographic one's
`ymag` its `top` and `bottom`, which `_followAnimatedCamera` hands the view (the near plane as the clip start, where the
clip start was the near plane at load; a height the clip changed through `setOrthoHeight`, so the wheel's zoom stays
otherwise); every factor of a material and its extensions (`MATERIAL_PROPERTIES`: base colour, its alpha as `opacity` unless
opaque, metallic, roughness, emission and its strength, `alphaCutoff` on a masked material, normal and clear-coat normal
scale as three's two-axis scale with the green turn three gave the mesh, transmission, IOR, volume, clear coat, sheen,
specular, iridescence, anisotropy, dispersion, diffuse transmission) become `mesh.material.x` tracks on every mesh drawn
with it — `_planClips` keeps them apart from the meshes it moves, each pose sends the ones whose value changed (once a
material, a copy of a colour or vector, compared by its components: `_changedMaterials`; an animated opacity or cutoff
also re-derives the alpha mode the shader reads, as the app's `syncAlphaMode` does after an edit, or a blended material
loaded at alpha 1 stays opaque; a cutoff stays above 1e-4, as the engine reads 0 as unset), and `_applyAnimationPose`
makes them one batch of edits (`setMaterialProperties`: one rebuild of the emitters' list, which a light switched on is
measured into at its placement; `host: false`, so they are not saved as the host's edits). Every clip's materials are
compared, not the active one's: stop (deforming clips too) and a switch to another clip send the restored values. The
first pose of a clip hands over every clip's lights for the same reason (`_lightsFor`), then only its own. A
screen's strength keyed 1 → 9 lit its floor 5.000× at mid-clip in a Node render. A map's KHR_texture_transform
(base colour, metallic-roughness, normal, emission: `TEXTURE_SLOTS`) is keyed on `mesh.material.<slot>_<component>`, a
non-enumerable channel the loader puts on the material: three writes it as a vector (`fromArray`), and it sets the
texture's matrix in glTF's order (T·R·S); the pose step writes that matrix into each slot the texture fills
(`updateTextureTransform`). The map is made that material's own first, as three shares an untransformed texture between
materials. A pointer to anything else is warned and left out, and so is a cubic spline whose values are not three a key (its interpolant's loops
would never end). A cubic spline plays as glTF defines it (the Hermite interpolant three's
GLTFLoader keeps to itself, rewritten there; the spot's penumbra samples the curve), held to the spec's formula in the
tests. A clip-dimmed lamp renders byte for
byte as one set by hand. A copy is shown only while its source and every parent are (`shown`), at load, per frame, and when the outliner hides a group (`followVisibility`, from `updateAllMeshVisibility`).
4. Deforming: `PathTracer.updateTriangleData()` / `updateBVHData()` — fast GPU buffer writes (no reallocation). Moved emitters' light BVH is rebuilt once motion stops (pause/stop/finish/seek), not per playback frame.

**Transform data flow**:
1. User selects object → `TransformManager.attach(object)` + `OutlineHelper` shows outline
2. Drag gizmo → `OrbitControls` disabled, `app.needsReset = true` per frame (real-time outline updates)
3. Drag end → `_recomputeAndRefit()` → `app.updateMeshTransforms(affectedIndices)`
4. Per-placement matrix write + TLAS leaf inverse rewrite + TLAS AABB refit → upload the TLAS range only → accumulation restart

**BVH refit data flow (two-level)**:
- **Full refit** (animation): `SceneProcessor.refitBVH()` → the main thread scatters each mesh's positions into the shared triangle records as it reads them, then the worker refits the combined BVH (TLAS + BLASes) in SharedArrayBuffer. Positions never cross the worker boundary. A reader may return null for a mesh that did not change: it is skipped, and when any owner is skipped the worker refits only the BLASes it was handed positions for, then the TLAS from every BLAS root's stored box (`BVHRefitter.refitPartial`, bit-identical to a full refit), and only those ranges are uploaded. AnimationManager's reader does that for every mesh that is neither skinned nor morphed, and for a morphed one whose world matrix and morph weights match its last read (classroom, 8 skinned of 359 meshes: 42 → 7 ms an update). Triangles another mesh uses too are never written: positions a reader returns for one are passed over with a `refit.shared_geometry` warning, once a mesh (a reader may answer for every mesh, still ones included, so never an error), and a scene-wide array's slice for one is passed over silently.
- **Per-mesh refit** (deformation): `SceneProcessor.refitBLASes(meshIndices)` → main thread updates only affected meshes' triangles, refits their BLAS ranges, rebuilds TLAS from updated AABBs. `app.refitBLASes` then schedules a SAH rebuild of each (`scheduleBackgroundRebuild`), started once its mesh has gone `REBUILD_QUIET_MS` (250 ms) without another refit, at most `hardwareThreads() - 1` at a time, and dropped if its mesh's triangles are written while it runs (`_triangleVersions`, counted in `updateMeshTrianglePositions`, so a `refitBVH` counts too). The swap keeps the store's flags lane over the copy's, so a side or shadow edit made meanwhile stays. Until 2026-11-13 each call started one worker a mesh at once and every call made all earlier ones stale: 40 meshes deformed every frame in Node cost 106 ms of main thread a frame and 4,800 workers in 120 frames, none used; now 8.0 ms, none until the meshes stop, then 40, all swapped in (CPU 142 → 1.05 s while deforming).
- **Rigid move** (transform gizmo): `SceneProcessor.updateMeshTransforms(meshIndices)` → no geometry at all. Writes each placement's world matrix, rewrites its TLAS leaf's world-to-object rows, refits the TLAS top down (`_refitTLAS( leaves )`): a node keeps its children's boxes in its own slots, so only the paths from the moved placements' leaves to the root are visited, and every other box is the one the tree holds. With copy clusters, the moved copy records are uploaded one range a chunk (`takeMovedRecordRanges`), since a spilled scene has only those chunks back. ⚠️ Use this, not `refitBLASes`, for anything that only changed a transform: triangles are shared between placements of the same geometry, so baking world positions into them moves every copy.
- **Positions**: both accept either a per-mesh callback `(meshIndex, triCount) => Float32Array` — asked for one mesh at a time, and free to hand back the same scratch buffer each call — or a scene-wide Float32Array of 9 floats per triangle for **every triangle in the scene**, meshes in `app.sceneMeshes` order (public getter; DFS pre-order over `meshScene`, so it *includes* the engine-owned hidden ground-projection disk and any multi-material split product), triangles in index order, world space. **Prefer the callback**: the scene-wide array is 1,030 MB at 30M triangles and will not allocate at that size. Walking your own model instead of `sceneMeshes` silently misaligns either shape. Both are length-checked and throw; before that a short buffer wrote NaN through every AABB with no error and the scene just vanished.

**Video render data flow**:
1. `VideoRenderManager.renderAnimation()` saves engine state, stops rAF, configures final-render mode
2. Per frame: `AnimationManager.seekTo(time)` → `timeline.seek(videoTime)`, after the clip so it beats a followed model camera, then auto-focus re-measured → `refitBVH(positions)` (deforming; rigid poses are applied inside `seekTo`) → `stopAnimation()` (kill rAF restart from reset)
3. Tight loop: `pipeline.render()` until `pathTracer.isComplete`, yielding every 4 passes
4. If OIDN enabled: with `temporalDenoise` (default on; the Export window's "Steady denoising") `dm.stepFrameWindow()`
   first averages the frame's light with up to 4 past frames (`OIDNFrameWindow`, `viewer/denoise/OIDNTemporalHistory.js`):
   each pixel's own surface found again in each past frame by its depth, normal and TLAS leaf (moved placements through
   their matrices, `notePlacementMoving`), weighted by a tent, by roughness (glossy surfaces fewer) and by how far the view
   of the point turned (`viewTurn`, 0.5°–2°); a lighting change (`noteLightingChanged`) starts it again. Light, not
   colour (each frame over its own albedo), so texture never blurs. Then `_waitForDenoise()` wraps the `DENOISING_END`
   event as a promise (30 s timeout); the final denoise reads the average with the frame's own guides. Measured on
   24155522.glb (512², 8 spp, a 16° turn in 32 frames): pixel flicker −13 %, 8×8 flicker −22 %, error −1 %; a still
   camera −39 % / −53 % / −13 %. Export time unchanged; the ring holds 20 B a pixel a past frame (radius from a 512 MB
   cap). Unweighted by the view's turn, a glossy door seen close lagged its Fresnel and read twice its error. On clips,
   still camera, 24 frames against 256 spp: a plant group sliding 0.3 m and turning 45° in a second on 24155522.glb
   (rigid, followed through its matrix) — error −12 %, flicker −27 %, 8×8 flicker −42 %, and on the moving pixels alone
   −12 % / −26 % / −39 %; buster_drone.glb (deforming, a model camera) −12 % / −13 % / −20 % at 3 s, −7 % / −8 % / −12 %
   at 18 s, −1 % / −1 % / −2 % at 12 s, where 84 % of the pixels change every frame. No smearing on moving parts.
5. `getCanvas()` → `createImageBitmap()` → `onFrame(bitmap)` callback → `VideoEncoderPipeline.addFrame()`
6. On complete: `encoder.finalize()` → `.webm` Blob → browser download. Engine state restored.
