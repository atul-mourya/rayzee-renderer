# Scenes

Loading models and environments, and the camera, lights, materials and animation in them.

## Loading Assets

```js
await engine.loadModel(url)                  // Load a GLB/GLTF by URL
await engine.loadFile(fileOrUrl)              // Any supported file: GLB/GLTF/FBX/OBJ/STL/PLY/DAE/3MF/USD/USDZ, MTLX, VDB/NVDB, archives, HDR/EXR/PFM
await engine.loadFile({ files })              // A folder of files — see Loading a folder
await engine.loadObject3D(object3d, name?)    // Load a Three.js Object3D directly (name is optional, defaults to 'object3d')
await engine.loadEnvironment(url)             // Load HDR/EXR/PFM environment map
engine.cancelLoad()                           // Abort an in-flight download (network phase only; no-op once processing starts)
```

On `rayzee/core`, formats other than glTF and `.hdr` need the `rayzee/addons/formats` add-on — see [Add-ons](getting-started.md#add-ons).

A run of numbered `.vdb` or `.nvdb` files loads as one volume that changes over time, played by the timeline or by
`engine.seekSequences( seconds )`: see [Volumes](rendering.md#volumes).

`loadModel` / `loadObject3D` **replace** the current scene. An object's own clips (`object3d.animations`) go to
`engine.animationManager` as a loaded glTF's do, bound by node name to the engine's copy; a track on the object itself
replaces the transform of its parents that the copy carries. A model that carries cameras opens through its first one, orbiting the surface at the centre of its view once the model is on the GPU (else the model's depth along it). One without is seen from wherever the camera was, unless that view cannot show it — it lies wholly outside the view, or the camera stands inside it orbiting a point closer than a hundredth of its size (a fresh camera in a chair modelled in millimetres; a camera inside a room at room scale stays): then it is framed from the camera's own direction, a panorama never: what it shows (hidden parts left out), to fit both the picture and the shape the file asks for (`sceneMetadata.render.aspect`), whichever is narrower. The camera keeps its place, but an orbit target closer than a hundredth of the model's size moves onto the model. `cameraManager.switchCamera(0)` goes back to that view. To add or remove objects from a live scene without a full reload:

```js
const id = await engine.addModel(url, { name })                  // Append a model, rebuild in place
const id = await engine.addModelFromObject3D(object3d, { name })  // Append a copy of a caller-owned Object3D (yours is untouched)
engine.getSceneObject(id)                                         // Resolve an id to the rendered root (the copy)
await engine.removeSceneObject(id)                                // Remove by id — returns false if not found
engine.setSceneObjectVisibility(id, visible)                      // Toggle visibility with an O(1) BVH-leaf patch, no rebuild
```

What the file asks the renderer for is `engine.sceneMetadata?.render`, reported and never applied: the engine renders at
whatever size you give it. `aspect` is the picture's shape, width ÷ height: of the size the file requests (pbrt's Film,
USD's RenderSettings, a glTF's `extras.render` width and height), else of the camera the scene opens on, where the file
gives it one — glTF's `aspectRatio` (or `xmag / ymag`), USD's authored apertures, FBX's `AspectWidth / AspectHeight`,
Collada's `aspect_ratio` (or `xfov` with `yfov`, `xmag / ymag`) — kept on that camera as
`userData.aspect`. A pbrt scene also carries `integrator`, `maxBounces` and `samples` (its `maxdepth` as the glass budget
too, `transmissiveBounces`, at most 255: pbrt's depth counts glass events), `exposure`, the Film's
imaging ratio (the camera's shutter time × the Film's `iso` / 100, which pbrt scales every pixel by), and `whiteBalance`,
the Film's `whitebalance` (6500 under a camera `sensor` that sets none, as pbrt has it); where its file says,
`pathRegularization` (its `regularize`), `sampleClamp` (the Film's `maxcomponentvalue` over that imaging ratio; none under
sppm, which pbrt never caps), `pixelFilter` and `pixelFilterRadius` (its box, triangle or Gaussian PixelFilter at pbrt-v4's
default radius where it gives none: 0.5, 2, 1.5; a file naming none asks for pbrt's Gaussian of 1.5; Mitchell and Lanczos
are reported, and the pixel stays plain; none under bdpt or sppm) and
`mergeRadius` (sppm's `radius`, in scene units:
`pathTracer.activeIntegrator.setMergeRadius( r, { units: 'scene' } )` under `'vcm'`); a spherical camera, as
`cameraProjection`, `panoramaLonRange`, `panoramaLatRange` and `panoramaLevelHorizon` (settings of those names, framed
as pbrt frames it; a panorama renders 2:1, whatever the Film's `aspect`). USD's RenderSettings carry `width`
and `height`. To render as the file frames and exposes it:

```js
const aspect = engine.sceneMetadata?.render?.aspect;
if ( aspect ) engine.setCanvasSize( 1024, Math.round( 1024 / aspect ) );
const exposure = engine.sceneMetadata?.render?.exposure;
if ( exposure ) engine.settings.set( 'exposure', exposure );
const whiteBalance = engine.sceneMetadata?.render?.whiteBalance;
if ( whiteBalance ) engine.settings.set( 'whiteBalance', whiteBalance );
```

Of USD's RenderSettings, the one the stage names (`renderSettingsPrimPath`) is read, else the only one: its camera opens
the scene, its view fitted to the picture's shape as `aspectRatioConformPolicy` says (`expandAperture` by default).

`engine.sceneModel` is the root of what is actually being rendered — for `loadObject3D` that is the engine's copy, and it is the object to mutate before `refitBVH()`.
`engine.getModelBounds()` returns the loaded models' world bounds as a `Box3` (empty when nothing is loaded), leaving
out the built-in ground plane — the box fog fills by default.

`id` is the appended root's `Object3D.uuid`, returned by `addModel`/`addModelFromObject3D`. For `addModelFromObject3D` the engine carries your object's uuid onto its copy, so the id matches the object you passed. The built-in ground plane is permanent and can't be removed.

### Loading a folder

A model that comes as several files — a `.gltf` with its `.bin` and textures, an `.obj` with its `.mtl`, a pbrt
scene — loads from its folder as the same folder zipped would, with nothing unpacked or copied: each file is read
only when the scene asks for it. On `rayzee/core` this needs the `rayzee/addons/archives` add-on.

```js
await engine.loadFile({ files: input.files });    // <input type="file" webkitdirectory>: paths from webkitRelativePath
await engine.loadFile({ name: 'Sponza', files: [  // or path + file pairs: a drop, a directory handle, fs.openAsBlob in Node
  { path: 'Sponza/sponza.gltf', file: gltf },
  { path: 'Sponza/sponza.bin', file: bin },
] });
```

Loose files picked together load the same way. Hidden files and folders (`.DS_Store`, `.git/`) are left out. The model
that loads is a `scene` / `model` / `main` / `asset` glTF when there is one, else the shallowest model, glTF first; the
others are named in an `asset.ambiguous_entry` warning. A large pbrt or USD folder of several parts asks which to load,
as an archive does (below).

An asset kit — no such main file, and its shallowest models in two or more folders, as a Megascans or Fab pack comes —
loads every object, set out in rows on the ground: each once, at its lowest `_LOD<n>`, glTF first where one comes in
several formats. A model whose materials name no texture (Megascans FBX) takes the texture set beside it by name:
base colour / albedo, normal (`_NormalDX` read as DirectX), roughness, metalness, opacity (cut out at half) and
translucency; billboard maps are left out. FBX loads in metres, from the unit the file records.

A USD scene — a folder or archive whose main model is a `.usd` / `.usda` / `.usdc` layer, or a loose layer — loads
through the engine's own USD importer, part of the archives add-on: composition (sublayers, references, payloads,
inherits, specializes, variants; a scene restyles every asset of a class by writing the class), meshes, curves, points (each a small sphere), point instancers, PxrDisneyBsdf / PxrSurface / UsdPreviewSurface
materials, cameras, lights and the dome light as the environment. Each layer is read only when composition reaches it. A
`.usdz` stays with three.js's loader (`usdFormat`). Ptex colour maps (`PxrPtexture`, and pbrt's `ptex` texture) are
read when their `.ptx` files are in the folder or archive, within `ptexMemory` (see the options below); without them a
Ptex input takes the mesh's `displayColor`. A `displayColor` given per point, face or corner is kept as vertex colours
(past 20M triangles a scene's meshes take their mean instead). Textures in UDIM tiles (`skin.<UDIM>.png`, and
MaterialX's `skin.<UVTILE>.png`) are read tile by tile: a mesh over several becomes a mesh a tile, each with a material
of its own. What moves over time becomes one clip, from the stage's `startTimeCode` to its `endTimeCode` at its
`timeCodesPerSecond`: transforms, visibility, a camera's focal length, lights' intensity, exposure and colour, meshes
whose points are animated (cloth, water, anything a modifier bends, as long as the faces stay the same), and characters:
skeletons (`SkelRoot`, up to 4 joints a point) and blend shapes with their in-betweens. What it cannot play yet (meshes
whose faces change, curves and simple shapes that change, a point instancer's own copies, characters inside its
prototypes, materials) stands at the first frame and is named in a warning.
`sceneSource` is `{ kind: 'local-folder', folder: { name, size, lastModified, sample, files }, key }`
— `sample` hashes every file's path, size and date, so any change inside the folder changes it — and
`sceneSourceFolder` hands the files back, as `{ name, files: [{ path, file }] }`.

A MaterialX document (`.mtlx`, versions 1.37 to 1.39) is read as a USD layer, as OpenUSD's usdMtlx reads it: a USD
scene can reference its materials (`@looks.mtlx@</MaterialX/Materials/Wood>`), and a document loaded on its own — a
loose `.mtlx`, or a folder or archive of documents and their textures with no other model — shows each material on a
sphere 1 m across, in a grid, named for the material. Beside a model or a USD layer, a document is left to them. Read:
Standard Surface, OpenPBR, glTF PBR, UsdPreviewSurface and `surface` over BSDF nodes. An input that is a constant or an
image (placed, scaled, a channel picked) is read as it is; any other graph over texture coordinates — noise, patterns,
blends, colour adjustments, conditionals, maths on several images — is computed with MaterialX's standard nodes and
baked into a texture when the material loads, in workers where the page is cross-origin isolated. A graph that reads
the surface's position or normal (solid noise, procedural bumps) is baked into each mesh's own uvs, so a mesh
without uvs keeps the input's default. The load says what it left out. `fileprefix`,
`colorspace` and `[token]` file names as MaterialX resolves them, and `xi:include` (followed from where each include
sits, nested ones too), and nodes a document defines itself (a nodedef implemented by a node graph). Not read: looks
(material assignments).

```js
// A document's materials, textures included, without touching the scene: put one on a mesh, then rebuild.
const materials = await engine.readMaterials( fileOrZipOrFolder ); // [{ name, material }] or null
mesh.material = materials[ 0 ].material;
await engine.rebuildMaterials();
```

`readMaterials` takes a `.mtlx`, a zip, or a folder as `loadFile` does, and returns null where it holds no MaterialX
material or holds a model or USD layer. The app does this when a `.mtlx` or a zip of one is dropped on an object: the
first material goes on it and on every part sharing its material.

A material read this way, or from a document opened on its own, keeps its **MaterialX settings**: the inputs its
document's node graphs declare (with the document's label, folder and range — `uiname`, `uifolder`, `uimin` /
`uimax`, `uisoftmin` / `uisoftmax`), or, where it declares none, its named constants (AMD's library names its tiling,
roughness range, dust and scratch layers so). Setting one reads the material again with the value, bakes what it bakes
again, and puts the result on the same material object, so every mesh wearing it changes; then the scene's materials
are rebuilt. A USD scene's materials have none.

```js
const settings = engine.materialXSettings( material ); // [{ key, label, group, type, value, min, max, softMin, softMax }] or null
await engine.setMaterialXSetting( material, settings[ 0 ].key, 4 ); // resolves true when the material changed
```

Edits run one at a time. An edit that a newer value of the same setting replaces before it starts is skipped (it
resolves false), so a slider can send every step of a drag. Send those steps with `{ draft: true }`: they bake at half
size, a quarter of the work, and the same value sent again without it bakes in full. In Chrome a draft step of
MuTracer's brick wall takes 0.06 s, a full edit 0.16 s.

```js
slider.oninput = () => engine.setMaterialXSetting( material, key, +slider.value, { draft: true } );
slider.onchange = () => engine.setMaterialXSetting( material, key, +slider.value );
```

`type` is `'float'`, `'integer'`, `'boolean'`, `'vector2'`–`'vector4'` or `'color3'` / `'color4'` (linear); a vector or
colour is set as an array. The app shows them at the top of the Material tab, under MaterialX.

### Loading part of a scene archive

On `rayzee/core`, archives and pbrt need the `rayzee/addons/archives` add-on — see [Renderer core](getting-started.md#renderer-core-rayzeecore).

A pbrt-v4 scene archive (`.tar`, `.tar.gz`, `.zip`) is usually a root `.pbrt` file that includes one
subtree per element, and the whole thing rarely fits in a browser tab — Moana is 29 GB unpacked.
The archive can be inspected without retaining any of it, then loaded one element at a time:

```js
const { kind, root, elements, entryCount, totalBytes } = await engine.inspectArchive(file);

await engine.loadFile(file, { element: elements[0].prefix });     // one element
await engine.loadFile(file, { element: [ a.prefix, b.prefix ] }); // several together
```

Everything above a chosen element comes along — the root scene file, the material library, an
ancestor's `textures` folder — and an `Include` pointing at an element you left out only warns,
which is what makes a partial load work. Selecting every element is a valid answer and loads the
whole scene.

An archive or folder holding several views of one scene side by side (Bistro's `bistro_cafe.pbrt`,
`bistro_vespa.pbrt` and `bistro_boulangerie.pbrt`, all including one `geometry/` folder) is picked by
file: `{ element: 'bistro/bistro_vespa.pbrt' }` loads that view and leaves nothing out, as
`{ pbrtEntry: … }` does.

Past 4 GB unpacked (a USD scene: past 1 GB of layers), a multi-element archive or folder **throws**
`ARCHIVE_NEEDS_ELEMENT` rather than taking all of it. The error carries the element list — each
`{ name, prefix, files, bytes, scenes }` — so a host can turn it into a picker:

```js
try {
  await engine.loadFile(file);
} catch (err) {
  if (err.code === 'ARCHIVE_NEEDS_ELEMENT') showPicker(err.elements, err.root, err.totalBytes);
  else throw err;
}
```

Per-load options for pbrt and USD scenes:

| Option | Default | Effect |
|---|---|---|
| `promptBytes` | 4 GB | moves the line past which a multi-element archive asks for elements |
| `maxTriangles` | 45M (120M with storage, unless `memorySpill: false`) | past it, placements are skipped and the build reports itself truncated (a USD scene thins curve sets and point instancers first, and never cuts a mesh short unless meshes alone are over) |
| `maxPlacements` | 6M (60M with storage, unless `memorySpill: false`) | the same, for placements |
| `animation` | by size | whether a USD scene's animation is read as a clip. Unset, a scene too large to hold in memory opens still at its first frame (`scene.memory_budget`); `true` plays it whatever its size, `false` loads any scene still |
| `curveTolerance` | 0.05 | how far a curve segment may stray, × the curve's half-width; curves become strips with adaptive segments. `0` gives the old uniform strips bit for bit |
| `instanceIncludes` | `true` | a file included again under the same material, with no side effects, is placed as an instance of its first reading instead of being read and stored again |
| `displacementTriangles` | 1M | the most triangles one displaced pbrt `plymesh` is refined to (its `displacement` texture and `edgelength`, diced and moved at load as pbrt does): past it the edge length grows until the mesh fits, reported in `asset.parameters_ignored` as approximated. pbrt has no limit (kroken's carpet: 54M) |
| `ptexMemory` | 1 GiB | texture memory for the scene's Ptex colour maps (Disney's per-face textures: pbrt's `ptex` texture, RenderMan's `PxrPtexture`). Every file's faces share 4096 × 4096 pages, each face's sides halved as often as it takes to fit; `0` gives each map its mean colour instead |

45M is the highest rung measured to survive without the spill, which is why the caps rise only where the build can
spill; the preflight still refuses what cannot fit. With the spill, the whole Moana USD island — 111.6M triangles, 51.0M
placed copies — loads and renders in Chrome on a 24 GB Apple M-series in about 4½ minutes. Past
WebGPU's 4 GB buffer limit the triangle and node stores go up in parts, so buffer size no longer caps a
scene. Past 1M placed copies the top-level tree is built over clusters of four neighbouring copies
(about 80 bytes a copy instead of 128), which costs such a scene 17–20 % frame time and nothing below
that size.

## engine.cameraManager

Camera switching, auto-focus, DOF, and direct Three.js access.

```js
engine.cameraManager.active                  // The active camera: a PerspectiveCamera that can turn orthographic
engine.cameraManager.controls                // The OrbitControls instance
engine.cameraManager.switchCamera(index)      // Switch between scene cameras
engine.cameraManager.getNames()              // List available cameras
engine.cameraManager.focusOn(center)         // Focus orbit camera on a world-space point
engine.cameraManager.frameBounds(box, { aspect }) // Frame a Box3 from the camera's own direction (orthographic: its size); aspect: another picture shape it must fit, where narrower
engine.fitToView()                           // Zoom to Fit: what the selection, else every model, shows (locked or a panorama: nothing)
engine.cameraManager.getOrbitAngles()        // { azimuth, elevation, distance }: degrees round the target (level camera: 0 in front, on +z) and above the horizon
engine.cameraManager.setOrbitAngles({ azimuth, elevation, distance }) // Put the camera there, looking at the target; one left out keeps its value; distance within the controls' limits
engine.cameraManager.setAutoFocusMode(mode)  // 'auto' | 'manual'
engine.cameraManager.setAFScreenPoint(x, y)  // Set normalized AF screen point (0-1)
engine.cameraManager.setNavigationMode(mode) // 'orbit' | 'walk'
engine.cameraManager.walkControls.speed      // Walk speed, scene units per second
engine.cameraManager.orthoHeight             // Orthographic view height, scene units, wheel zoom included
engine.cameraManager.setOrthoHeight(height)  // Set it
```

A scene camera is taken whole, its roll included: the view takes the camera's `up` (an imported pbrt camera's own;
+y for most others) and orbits about it, and the default camera gets +y back.

**Walk mode** is first-person navigation: drag to look, W A S D or the arrow keys to walk level, E and Q to
rise and sink, Shift faster, Alt slower. A new model resets `speed` so the walk crosses it in about eight
seconds. Keys are ignored while focus is in a text field, list or menu, and when a focused control has
already used the key. The mode obeys `controls.enabled`, so anything that locks the orbit camera locks walking
too. Switching back to `'orbit'` circles the surface at the centre of the view.

## Camera Projection (Orthographic, 360° Panorama)

Three camera models live behind the `cameraProjection` setting. All are compiled into the same kernel, so switching writes a uniform and resets accumulation — it never recompiles WGSL.

### Orthographic

```js
engine.settings.set('cameraProjection', 'orthographic');
engine.cameraManager.setOrthoHeight(12);   // the view's height in scene units
engine.addEventListener(EngineEvents.ORTHO_HEIGHT_UPDATED, ({ height }) => {}); // the wheel changed it
```

Rays are parallel and start on the camera's image plane, so nothing behind the camera is seen and nothing shrinks with distance. Switching keeps what the view shows at the orbit target: turning orthographic sizes the view from the orbit distance and field of view, and turning back moves the camera to match. The wheel then zooms by changing the view's size rather than moving the camera. A new model is framed the same way.

`engine.cameraManager.active` stays the same object — it switches its own projection and reports `isOrthographicCamera` — so picking, the transform gizmo and the overlays follow without anything being re-pointed. Imported orthographic cameras (glTF, and pbrt's `Camera "orthographic"`) switch the projection to orthographic at their own size, and a camera left orthographic comes back so; any other camera switches it back to perspective. Every denoiser, auto-focus and depth of field keep working. An environment at infinity is seen from a single direction, so the background is one colour.

### 360° Panorama

```js
engine.settings.set('cameraProjection', 'equirectangular');

// Optional: crop the sweep. Degrees, [min, max].
engine.settings.set('panoramaLonRange', [-90, 90]);   // VR180
engine.settings.set('panoramaLatRange', [0, 90]);     // upper hemisphere only
engine.settings.set('panoramaLevelHorizon', true);    // default — orbit pitch won't tilt the panorama (level to the camera's up)
```

The mapping puts camera-forward at the image centre, the zenith at the top row, and yaw-right at increasing u. Full-sphere output is 2:1 — **size the canvas accordingly** (`engine.setCanvasSize(w, w / 2)`); the engine renders whatever aspect you give it and will stretch the sphere otherwise. A cropped range changes the natural aspect to match `lonRange / latRange`.

Depth of field still works: the lens plane is built from each ray's own frame, not the camera's, so bokeh stays round across the whole sweep.

`'equalArea'` is the other panorama: pbrt-v4's equal-area square (its spherical camera's default `mapping`), the whole
sphere in a square image — the camera's up at the centre, its down at the corners — in the camera's own frame, with no
range or horizon settings. A pbrt file with such a camera asks for it (`sceneMetadata.render.cameraProjection`); size
the canvas square. Everything below applies to both.

Two features are incompatible with a non-frustum camera and the engine switches them off for you when panorama is enabled:

- **NRD** hands the view to OIDN — NRD's motion vectors unproject through the projection matrix, which is meaningless when every pixel is its own direction. OIDN keeps working (without its motion history). Asking for `'nrd'` while in a panorama runs `'oidn'` and records `denoiser.unavailable`.
- **Auto-focus** pauses and focus holds its last distance — it raycasts via `Raycaster.setFromCamera`, which only understands a frustum. It resumes when you leave the panorama.

Read the denoiser outcome back rather than duplicating the rule (`engine.denoisingManager.denoiserStrategy`); it is not restored automatically when you leave the panorama.

## engine.lightManager

Light CRUD, visual helpers, and GPU sync.

```js
engine.lightManager.add('PointLight')       // Add a light (PointLight, SpotLight, DirectionalLight, RectAreaLight)
engine.lightManager.remove(uuid)            // Remove by UUID
engine.lightManager.clear()                 // Remove all lights
engine.lightManager.getAll()                // Get all light descriptors
engine.lightManager.setIntensity(uuid, 40)  // Set one light's power and re-upload
engine.lightManager.getLight(uuid)          // The traced three.js light, to edit other properties
engine.lightManager.sync()                  // Re-upload light data to GPU after editing a light
engine.lightManager.showHelpers(true)       // Toggle visual helpers
```

The path tracer traces **copies** of a model's lights, made when the model loads. Changing a light
inside the loaded model does nothing; change the copy — `getLight(uuid)` with a UUID from `getAll()` —
and call `sync()`, or use `setIntensity()`. A model's own clip that moves a light, or its target, moves the copy with
it during playback and in a video export, over any move of the copy (an edit of its size is kept). Its intensity, colour,
visibility, range, falloff and cone tracks reach the copy too, each where the clip changes it: an edit of the copy stays
until the clip next changes that one (stopping puts back the light's loaded values, except for a skinned or morphing
clip, whose pose stays until its next play; a session saved mid-clip keeps the values it showed). A glTF's light tracks
are read from KHR_animation_pointer, as Blender's exporter writes them (intensity, colour, range and the spot cones,
linear, stepped or cubic), and so are a node's visibility (KHR_node_visibility; a node marked not visible loads hidden,
what it holds with it), a camera's field of view, near plane and orthographic height (followed by the view while that
camera is chosen, the near plane as its clip start) and every factor of a material and its extensions: base colour and
alpha, metalness, roughness, emission, alpha cutoff, normal-map strength, transmission, IOR, volume, clear coat, sheen,
specular, iridescence, anisotropy, dispersion and diffuse transmission (each change an edit of the material, the
emitters' light included, restored on stop), and the KHR_texture_transform (offset, rotation, scale) of the base
colour, metallic-roughness, normal and emission maps — the maps whose transform the engine keeps (it reads the
extensions' maps on the base colour's, the coat's normal map on the normal map's). Pointers to anything else — another
map's transform, occlusion strength, a camera's far plane or aspect (an orthographic view's width follows the canvas) —
are left out, with a warning. Intensity keys are read in three.js units (candela, lux, and nits at the light's loaded size), as the light was. A light whose parent is hidden
gives no light, as three.js draws it: at load, while a clip hides the parent, and after `updateAllMeshVisibility()`.

Light `intensity` follows Blender: radiant power in watts for point, spot and area lights, irradiance in W/m² for directional. Dividing power by area only means something in metres, so the engine assumes **one world unit is one metre**; scenes authored in cm or mm must carry that scale in their node transforms, as glTF exporters do. glTF `RectAreaLightPlaceholder` nodes author `intensity` as three.js radiance (their `power` field is `intensity · width · height · π`); the importer converts it to power through the light's world area so the authored radiance is reproduced exactly, then applies the profile's `areaLightIntensityScale`.

A glTF file's area lights are best written as [`EXT_lights_area`](https://github.com/KhronosGroup/glTF/pull/2525) (a draft Babylon.js also reads and writes), whose `rect` and `disk` lights match USD's `RectLight` and `DiskLight`: nits, a size multiplied by the largest component of the node's world scale, light leaving along −Z. They render at the brightness written — `nits · π · area` lumens, 683 to the watt as the file's other lights — at whatever size a clip or an edit gives them (`userData.normalize` is `false`), and `areaLightIntensityScale` does not touch them. `spread` (radians) and `shape: 'ellipse'` are read from the `extras` of the light or, over them, of the node.

## engine.animationManager

Playback of a model's clips (glTF, pbrt frame sequences, animated USD scenes, `loadObject3D`'s `object3d.animations`).

```js
engine.animationManager.play(clipIndex)      // Play an animation clip
engine.animationManager.pause()              // Pause playback
engine.animationManager.resume()             // Resume playback
engine.animationManager.stop()               // Stop and reset
engine.animationManager.setSpeed(2)          // Set playback speed multiplier
engine.animationManager.setLoop(true)        // Enable/disable looping
engine.animationManager.clips                // Get available animation clips
```

A scene's frame sequences (smoke or fire over time) play with the clip, at the clip's own time.

## engine.timeline

Authored animation: keyframed tracks on one time axis, in seconds. The camera's is the first track; the timeline is where lights and objects will join it. A model's own clips stay with `engine.animationManager`, and saved cameras (`engine.addCamera()`) stay cameras — a keyframe is not a camera.

```js
const camera = engine.timeline.camera          // the camera's track
const key = camera.addKey()                    // key the current view, 2 s after the last key
camera.addKey(5)                               // …or at a time
camera.updateKey(key.id)                       // give a key the current view
camera.setTime(key.id, 3.5)                    // retime it; keys stay in time order
camera.remove(key.id)
camera.keys                                    // [{ id, time, position, target, fov, orthoHeight }]

engine.timeline.duration                       // seconds to the last key of any track
engine.timeline.animates                       // a track has two keys or more
engine.timeline.seek(2.5)                      // put the scene where the timeline has it at 2.5 s
await engine.timeline.play()                   // run it in the viewport, controls locked
engine.timeline.stop()                         // or stop early

// Keys changed ({ track: 'camera' }) or playback started or stopped ({ track: undefined })
engine.addEventListener(EngineEvents.TIMELINE_CHANGED, ({ track }) => {})

// A video of the move through a still scene; pass clipIndex too to move the camera during a clip. Each frame is
// denoised with the frames before it (temporalDenoise, default true), so the video does not shimmer.
await new VideoRenderManager(engine).renderAnimation({ timeline: engine.timeline, fps: 30, onFrame });
```

Between keys the camera glides along a smooth curve through their positions while looking along another through their targets, so a subject every key looks at stays in frame. It leaves the first key and reaches the last at rest, runs straight through the keys between, and holds still outside them. FOV, or an orthographic view's height, blends too, in the projection in use. The curves are three.js keyframe tracks (`InterpolateSmooth`). With auto-focus on, focus is measured again on every video frame, and the view is put back when the render ends. A new model clears the keys, as it clears saved cameras.

## Materials

Material property updates and texture transforms — accessed as direct methods on the engine.

```js
engine.setMaterialProperty(index, property, value)  // Update a material property
// A map's transform: three's matrix (texture.updateMatrix() first, unless matrixAutoUpdate is off, as for a
// glTF-rotated map), into every slot reading that texture
for (const slot of textureTransformSlots(material, texture)) engine.setTextureTransform(index, slot, texture.matrix.elements)
engine.reset()                        // Re-upload all material data to GPU
engine.stages.pathTracer.materialData.updateMaterial(index, mat)  // Replace a material
await engine.rebuildMaterials(scene)  // Full rebuild (after texture changes)

// Cap the longest edge of processed material textures (clamped to the hardware max).
// Larger = sharper textures, ~quadratic VRAM. Reprocesses the current scene by default;
// settings.set('maxTextureSize', n) stores it for the next load instead.
await engine.setMaxTextureSize(2048)
await engine.setMaxTextureSize(4096, { reprocess: false })

// Per-mesh visibility — recommended UUID-based API (handles lookup + sync internally)
engine.setMeshVisibilityByUuid(uuid, true)             // explicit set
engine.setMeshVisibilityByUuid(uuid, prev => !prev)    // toggle via updater fn
// Returns the new visibility state, or null if the mesh wasn't found.

// Lower-level — for callers that already have a meshIndex or have mutated object.visible directly
engine.setMeshVisibility(meshIndex, visible)
engine.updateAllMeshVisibility()                  // re-sync after manual object.visible mutations
// With memorySpill, an edit whose top-level tree is on disk lands once it is read back (a moment later).

// Read access to the active scene (returns the mesh-bearing scene)
engine.getScene()

// Where a packed value came from: 'material' | 'mapped' | 'default' | 'host'
engine.getMaterialPropertySource(index, 'ior')
```

A material map read from a model file — a glTF's image (not in Safari, where three.js reads them as `<img>` elements) or
any image in a folder or archive — holds no pixels once the texture arrays are built: its `image` is `{ width, height,
data: null, thumbnail }`, `thumbnail` a 128-pixel `ImageBitmap` in a browser, and a rebuild (`rebuildMaterials`,
`setMaxTextureSize`, a colour space change) decodes it again from the file's bytes, which the engine keeps for that. A
PNG, JPEG or WebP is not decoded before the arrays are packed. To draw or read a map's pixels yourself, use `thumbnail` or keep
your own copy of the image; textures you create are left as they are.

A map keeps its colour, or its data, where its alpha is low, as three.js uploads it: a leaf's colour past its cut-out
edge, a packed mask's channels under a clear alpha. The browser's 2D canvas stores pixels premultiplied, so the engine
reads such a map again through WebGL2 (or WebGPU) when packing it. An `ImageBitmap` you hand it keeps that only if it
was made with `premultiplyAlpha: 'none'` (three.js's `ImageBitmapLoader` default); one made premultiplied lost it when
it was made. Safari decodes every image premultiplied, so there the colour is rounded as the canvas keeps it.

A property a three.js material lacks falls back to `MATERIAL_DEFAULTS` (exported) — MeshPhysicalMaterial's own values, so a glTF metallic material gets IOR 1.5, not a guess derived from its metalness. Weights and roughnesses (metalness, roughness, transmission, opacity, clearcoat, sheen, iridescence, …) are clamped to [0, 1] on upload and on `setMaterialProperty`.

`setMaterialProperty` writes what a load of a material with that value would write, with two exceptions to know.
Raising `transmission` above 0 makes the material double-sided, as a load does, and it stays so if set back to 0
(the side it was authored with is not kept). `alphaMode` is the one alpha field the shader reads, and an edit of
`alphaTest`, `transparent` or `opacity` does not re-derive it: set `alphaMode` too (0 opaque, 1 mask, 2 blend), as
the app does after each of those controls.

A map's `wrapS` / `wrapT` is read as three.js reads it: `RepeatWrapping`, `ClampToEdgeWrapping` (three's default for a
`Texture` made in code) or `MirroredRepeatWrapping`. glTF's samplers and the importers set their own; a texture you make
yourself and mean to tile needs `RepeatWrapping`, as in three.js. A map with `magFilter: NearestFilter` (glTF's
`NEAREST`, pixel art) keeps its texels whole, packed and sampled unblended; a `DataTexture`'s nearest, three's default
for one, is read linear unless it is a decoded image. Changing either needs `rebuildMaterials()`.

An `alphaMap` (OBJ's `map_d`, FBX and Rhino transparency maps) is read as three.js reads it: its green multiplies the
colour map's alpha, shown only on a transparent or alpha-tested material. The engine packs the two as one image, placed
as the colour map (white where there is none). An alpha map placed otherwise is laid on the colour map's placement and
reported as `asset.parameters_ignored`. A new alpha map, like any new map, needs `rebuildMaterials()`.

Vertex colours (glTF's `COLOR_0`, a geometry's `color` attribute) show where the material has `vertexColors`, as in
three.js: they multiply the base colour, and their alpha the opacity (on a transparent or alpha-tested material); an unlit
`MeshBasicMaterial`'s light takes them too. Values past 1 are kept. After changing the attribute (with `needsUpdate`),
the material or its `vertexColors`, call `rebuildMaterials()`. An `InstancedMesh`'s `instanceColor` is not read. A scene
that spills to disk has no room for them: its surfaces show their material's colour and the engine reports
`geometry.vertex_colors_dropped`.

A mesh is textured on one set of texture coordinates (`uv`, `uv1`, …): the one its colour map's `channel` names (glTF's
`texCoord`), else its emission map's, else its first other map's. A map on another set is read on that one, reported as
`asset.parameters_ignored` where the two differ. The set is taken when the scene is built, so give a texture added later
the same `channel`: `rebuildMaterials()` does not change it.

Node materials from `three/webgpu` (`MeshStandardNodeMaterial` and the rest) are read as the material each stands for;
their node graphs (`colorNode` and the like) are not. As in three.js, a `flatShading` material shows each face's own
normal (read when the scene is built), an `alphaHash` one is see-through as a blended one is, a Phong material's
`specularMap` sets its specular strength from its red, and a material with `visible` false hides its mesh (after
changing it, call `updateAllMeshVisibility()`).

A bump map follows three.js's `bumpScale` (negative presses it in) unless the material has a `bumpDistance` (set it on the three.js material,
which three.js's `clone()` does not copy, or with `setMaterialProperty`): then the map is a height, its 0 → 1 spanning
that many scene units (negative presses it in), and the shading follows the bumped surface's own slope whatever the
model's size or the map's repeat — pbrt's displacement and Cycles' Bump Distance. `bumpScale` is then ignored. Either
way the bumps lean along the texture's U and V.

Glass (`transmission`) colours the light that passes through it as Cycles' Principled BSDF does: a closed object takes its base colour (and map) once, each surface the square root of it, and its reflections stay untinted. Light reaching a surface through glass — its shadow — takes the same colour, and a volume's `attenuationColor` per channel.

A glass `ior` is absolute, as in glTF: where volumes overlap (ice in water inside a glass) the renderer works out the
ratio at each surface. A material with `relativeIOR: true` (set it on the three.js material, or with
`setMaterialProperty`) instead gives the ratio across its own surface, inside over outside, as pbrt, Mitsuba and Cycles
do — a glass–water wall is 1.5 / 1.33 ≈ 1.13 — and only one with a volume (`attenuationDistance`) changes what absorbs
the light behind it. The pbrt importer sets it on every material it builds.

A metal ignores `specularColor`, as in glTF, unless its material has `metalEdgeTint: true` (set it on the three.js
material, or with `setMaterialProperty`): then the colour scales the metal's reflection near its edge, at 82° from
facing, as OpenPBR's `specular_color` does. Real metals such as chrome and iron dip there (about 0.75). The pbrt
importer sets it from the metal's measured index, the MaterialX one from the colour its surface gives.

An emissive material glows from the faces its `side` shows unless it has an `emissiveSide` (`FrontSide`, `BackSide` or
`DoubleSide`, set on the three.js material before the model loads): then it glows from those faces only, and the others
are an ordinary surface of its colour. A light panel with `side: DoubleSide, emissiveSide: FrontSide` is dark from
behind instead of see-through, as pbrt's one-sided area lights are; the pbrt importer builds them so.

A mesh without texture coordinates (STL, many scans and CAD exports) reads its maps through a box projection: each
triangle along its main axis, one unit of the map across the mesh's largest extent, nothing mirrored — Blender's
Generated coordinates, unstretched. Its geometry is left as it is. `geometry.userData.missingUV` says otherwise:
`'zero'` reads every corner at 0, 0 (three.js's own; the USD importer sets it), `'triangle'` pbrt's ( 0, 0 ), ( 1, 0 ),
( 1, 1 ) (the pbrt importer sets it).

## engine.environmentManager

Environment maps, sky modes, and procedural generation.

```js
engine.environmentManager.params             // Current environment parameters
engine.environmentManager.texture            // The loaded environment texture
await engine.loadEnvironment(url)            // Load HDR/EXR/PFM environment map (method on engine)
await engine.environmentManager.setEnvironmentMap(tex) // Set a custom environment texture
await engine.environmentManager.setMode(mode)   // 'hdri' | 'procedural' | 'color'
await engine.environmentManager.generateProcedural() // Physical sky: spectral, multiple scattering, analytic sun (core: needs rayzee/addons/physical-sky)
await engine.environmentManager.generateSolid()      // Solid color sky
engine.environmentManager.markDirty()        // Flag environment for GPU re-upload
```

An EXR or `.hdr` sky that records its primaries (an EXR's `chromaticities`, a Radiance `PRIMARIES` line: ACEScg, Display
P3, Rec.2020 …, as `exportImage()` writes them) is converted to linear Rec.709 as it loads, its white carried to D65, light
outside Rec.709 clipped at 0; the texture keeps them as `userData.chromaticities`. A pbrt scene's sky follows pbrt instead
(its four colour spaces, no white adaptation).

The physical sky (mode `'procedural'`) is set through `params`, then baked. It is baked and
importance-sampled entirely on the GPU (~1.6 ms per sun move), so bake on every slider event rather
than debouncing: requests made in one task become one bake, and the promise resolves once the
environment has caught up. The sun is drawn and sampled as a light of its own, not from the texture.

```js
import { sunPosition, dayOfYearForMonth } from 'rayzee';

const p = engine.environmentManager.params;
const { azimuth, elevation } = sunPosition( { hours: 17.5, dayOfYear: dayOfYearForMonth( 6 ), latitude: 40 } );
const az = ( 180 - azimuth ) * Math.PI / 180, el = elevation * Math.PI / 180;   // north along −Z, east along +X
p.skySunDirection.set( Math.cos( el ) * Math.sin( az ), Math.sin( el ), Math.cos( el ) * Math.cos( az ) );
p.skyTurbidity = 3;          // haze, 1–10; also skyOzone (Dobson units), skyAirDensity (× Earth's),
                             // skyGroundAlbedo (Color), skyAltitude (m), skySunSize (°), skySunStrength
await engine.environmentManager.generateProcedural();
```

## engine.interactionManager

Object picking and interaction modes.

```js
engine.interactionManager.select(object)       // Programmatically select an object
engine.interactionManager.deselect()           // Deselect the current object
engine.interactionManager.toggleSelectMode()   // Toggle object selection mode
engine.interactionManager.disableMode()        // Disable selection mode and detach gizmo
engine.interactionManager.toggleFocusMode()    // Toggle click-to-focus DOF
await engine.interactionManager.pickSurfaceAsync(x, y) // Surface under an NDC point, traced on the GPU: { point, distance, object, instanceId }
engine.interactionManager.on(type, handler)    // Subscribe (returns unsubscribe function)
```

## engine.transformManager

Transform gizmo controls.

```js
engine.transformManager.setMode('translate') // 'translate' | 'rotate' | 'scale'
engine.transformManager.setSpace('world')    // 'world' | 'local'
engine.transformManager.controls             // Access the underlying TransformControls
```

## Moving and Deforming Objects

Three calls update a loaded scene without rebuilding it. They differ in how much work they do, and
picking the wrong one is the usual source of trouble.

```js
engine.updateMeshTransforms(meshIndices)            // an object moved, rotated or scaled
engine.refitBLASes(meshIndices, positions)          // specific objects' vertices changed
await engine.refitBVH(positions)                    // the whole scene is posed anew, e.g. animation
```

**`updateMeshTransforms` is the one a gizmo drag wants.** Triangles are stored in each object's own
space, so a rigid move only rewrites a matrix — no vertex pass, no geometry upload — and refits only the
tree nodes above what moved, uploading just those. Using `refitBLASes` for a move instead rewrites
vertices needlessly, and is refused for an object whose geometry another shares. It returns
`{ refitTimeMs, placements }`, or `null` on a `memorySpill` scene whose matrices or tree are on disk:
the move then lands once they are read back.

While a replace load is running (`engine.isLoading`), all three return `null` and change nothing: the load lets go
of the old scene's CPU data before it parses the new file, so the two are never in memory together. The old
scene stays on screen meanwhile.

Instanced meshes sharing one `instanceMatrix` under the same transform are traced as one object, so moving one
moves the others. Instanced siblings in a group whose lists are equal (each part of a glTF node with
`EXT_mesh_gpu_instancing`) count as one too: the engine makes them share the first one's attribute, so a
`setMatrixAt` on any of them reaches all.

All three take **indices into `engine.sceneMeshes`**, which is a depth-first walk of the rendered
scene and includes the engine's own hidden ground disk. Build your index list from that array, never
from your own model root, or the two orders silently disagree.

Positions are **world space**, 9 floats per triangle (`ax,ay,az, bx,by,bz, cx,cy,cz`), triangles in
index order. Two shapes are accepted:

```js
// Preferred: a per-mesh callback, asked for one mesh at a time. You may hand back the same
// scratch buffer on every call.
await engine.refitBVH((meshIndex, triCount) => myPositionsFor(meshIndex));

// Also works: one array for every triangle in the scene, meshes in sceneMeshes order.
// 1,030 MB at 30M triangles, and will not allocate at that size — prefer the callback.
await engine.refitBVH(sceneWideFloat32Array);
```

Pass smooth normals the same way as a second argument, or as the callback's own `normals` property (what
`app.animationManager.seekTo( time )` returns has it, so `refitBVH( reader )` keeps a bent character smooth).
A mesh given none is shaded by its faces.

Both shapes are length-checked and throw on a mismatch. Before that check existed, a short buffer
wrote NaN through every bounding box with no error and the scene simply vanished.

An object that shares its geometry with another, the first to use it included, cannot be deformed:
writing its vertices would move every copy. `refitBLASes` skips such a mesh and records a
`refit.shared_geometry` issue before writing anything, so a strict host's throw leaves the scene as it
was. `refitBVH` passes over it too: a callback may answer for every mesh, still ones included, so
positions returned for one are a `refit.shared_geometry` warning, once a mesh, and a scene-wide array's
slice for one is no request at all. Anything skinned or morphed is given
triangles of its own at load, and the viewer's animation moves every other mesh by its transform, so
this only fires when the wrong mesh was handed over. A skinned or morphed mesh loads in the pose its file
gives: its bones where their nodes stand, its morph weights as set. To deform such an object, give it a geometry of
its own (`mesh.geometry = mesh.geometry.clone()`) before loading.

---

