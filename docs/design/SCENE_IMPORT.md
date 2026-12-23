# Scene import: folders, archives, pbrt, USD and Blender glTF lights

## Loading a folder
`loadFile( { files } )` loads a folder of files as the same folder zipped would load — `files` a folder picker's FileList
(paths from `webkitRelativePath`) or `{ path, file }` pairs. `localFolder()` (`loaders/ArchiveFormats.js`, core)
normalises it (sorted, hidden files and folders out, `name` the shared top folder, `flat` for loose files);
`ArchiveImporter.loadFolder` opens it with `openFolder()` (`ArchiveReader.js`, the shape of `openTar` / `openZip`) and
goes through the archive path (`_loadSource`), so pbrt scenes, the part prompt (`error.file` is the folder) and glTF /
OBJ resolution all apply. Every non-pbrt archive entry is now a lazy Blob (`slice`), read only when a loader asks
(`asBlob` / `textOf` / `bytesOf` there): a folder's unrelated files are never read. `sceneSource` is `local-folder`
with `folderIdentity()` (path, size, date of every file, no reads). App: `lib/folders.js` reads drops (entries and,
on Chrome, `FileSystemHandle`s), picks folders (`showDirectoryPicker`, else a `webkitdirectory` input) and keeps
handles in IndexedDB (`RayzeeFolders`) under the scene source's key, so a session or a resumed render reopens the
folder itself (`SessionDialog` asks only when access lapsed); `.rayzee` projects embed a folder under `sources/folder/`.

## Tar, OBJ + MTL, FBX and Collada
- **Tar** (`ArchiveReader.js`): ustar, GNU long names, pax `path` / `size`, contiguous files (`7`) and GNU sparse files
  (old `S` with its extension blocks, pax 0.0 / 0.1 / 1.0). A sparse entry lists its full size and `sparse`, its stored
  [ offset, length ] regions; every read fills the gaps with zeros. One whose map cannot be read or does not fit is left
  out. All 1,574 tars on the dev Mac that Python's `tarfile` reads list and read the same, five ways (2026-11-08).
- **OBJ + MTL textures** resolve as written, beside the OBJ and the MTL (`..` and `\` included), in `textures/`,
  `texture/`, `materials/`, then by **whole** file name anywhere — never part of one: a missing map is no texture, not
  a neighbour's. MTLLoader's base path is `''`: it joins without a slash.
- **Phong materials** (MTL, FBX) take roughness ( 2 / ( shininess + 2 ) )^¼ (`mapLegacyMaterialToPhysical`): the
  exponent's lobe α is √( 2 / ( n + 2 ) ) (Walter et al. 2007) and α is roughness², so the highlight is about as wide
  as three.js's Phong draws it (0.76–1.1× at the half-peak angle, Ns 1–1000). Until 2026-11-13 the α itself was the
  roughness, 3–20× narrower (Ns 30: 0.25, a 2.3° highlight for Phong's 12.3°). `Ns 0` is roughness 1; before
  2026-11-13 a 0 read as unset (30): 14 materials in the 28 `.mtl` files in `~/Downloads` have `Ns 0`, and the six with
  a highlight (`Ks 0.8`, trigger-rally's Blender cars) shone sharply.
- **Camera shape**: FBXLoader gives a camera naming no `AspectWidth` / `AspectHeight` the window's (and crashes in Node);
  `fbxFormat` lends it FBX's default 320 × 200, a hair off, during the synchronous parse, so only a named shape becomes
  `userData.aspect`. `colladaFormat` wraps `ColladaComposer.buildCamera` for its parse (clones carry `userData`):
  `aspect_ratio`, else `xfov` / `yfov` or `xmag` / `ymag`; with `xfov` and no `yfov` (Blender) it sets the view three
  leaves at 50°.
- **Collada repairs** (`repairCollada`, for the parse only): ColladaLoader threw on an `<image>` with no `<init_from>`
  and on an empty `<effect>` (SketchUp-style exports; `~/Downloads/Burj Khalifa.dae` is a Livspace room), and on a
  `<transparent>` holding a `<float>` (three's own old ColladaExporter, beside `<transparency>` the opacity); and it
  painted magenta (its fallback) a primitive whose material symbol the `<bind_material>` names otherwise ("default"
  against "mat0"). Now: no image (a texture naming it is none), a plain Lambert, the colour (f, f, f, f) — three's
  export comes back at its opacity — and the one material bound, when there is one (with more, the fallback stays).
  4 of the 12 local `.dae` files failed; all load (2026-11-08). In Node, Collada and 3MF read their XML through the platform's `DOMParser` (`nodePlatform()` gives `XMLDOMParser`).

## Asset kits
`findAndLoadModelFromZip` takes an archive with no main file whose shallowest models sit in two or more folders as a
kit (`kitPaths`): each object once (`_LOD<n>` stripped, the lowest kept; glTF first across formats), all parsed
without the engine (`_parseZipModel`), set out by `layOut` (rows, largest first, a quarter of the median width apart,
on y = 0) and handed over as one group. A single non-glTF, non-OBJ model goes through the same `_loadZipModels`.
Untextured materials take their folder's texture set (`textureSet`, by the name's last words, the set sharing most of
the model's name); an opacity map is baked into the colour map's alpha (`_withOpacity`), as the engine reads alpha
there only. Megascans normal maps are OpenGL's (measured against their height maps: +0.67–0.74 correlation).
FBXLoader records `unitScaleFactor` (centimetres a unit) without applying it; `fbxFormat` scales the root to metres.

## Loading part of a scene archive
Archives and pbrt are an add-on (`rayzee/addons/archives`): the code lives in `addons/archives/ArchiveImporter.js`, which
the loader reaches only through `assetLoader.setArchiveImporter( new ArchiveImporter( assetLoader ) )`, or
`setArchiveImporterLoader( load, ARCHIVE_FORMATS )` (`ARCHIVE_FORMATS` is exported from `rayzee/core` for that), which loads it for the first archive read — `PathTracerApp` does
that, so archive reading and pbrt are a chunk of their own. The formats come from `loaders/ArchiveFormats.js`, so the
loader recognises an archive before the code that reads it exists. Without it a `.zip`/`.tar`/`.tgz` is not a supported format, and the error names the
add-on. The importer reads the loader's members through `this.loader`.
A pbrt scene archive (.tar / .tar.gz / .zip) is usually a root `.pbrt` that `Include`s one
subtree per element, and the whole thing rarely fits: Moana is 29 GB unpacked.
- `assetLoader.inspectArchive( file )` lists the elements without retaining any of them.
- `loadFile( file, { element } )` takes one element path or **an array of them** to load
  together. Everything above them — the root scene file, the material library, an ancestor's
  `textures` folder — comes along, and an `Include` pointing at an element that was left out
  only warns, which is what makes a partial load work.
- Past `ARCHIVE_ELEMENT_PROMPT_BYTES` (4 GB unpacked) a multi-element archive throws
  `ARCHIVE_NEEDS_ELEMENT` carrying `elements`, rather than taking all of it. The app turns that
  into a multi-select dialog. ⚠️ This applies to the **seekable .tar** path too, where indexing
  is free but *parsing* everything is what runs the tab out of memory. Selecting every element
  is a valid answer and loads the whole scene; `promptBytes` overrides the line.
- `maxTriangles` defaults to 45M and `maxPlacements` to 6M. Past either, placements are skipped
  and the build reports itself truncated. 45M is the highest rung measured to survive without
  the memory spill. Unless `memorySpill` is false (and with storage), `loadFile` defaults them to 120M / 60M
  (`SPILL_TRIANGLE_BUDGET`), and the preflight prices a streamed build by its larger phase (`spillingPeakBytes`:
  extraction holds geometry + matrix lists + resident records, the TLAS phase lists + table + tree): the whole USD
  island, 111.6M / 51.0M, estimates 8.6 GB (2026-10-09; the hard line is 9.2 GB) and loads (see USD scenes below). 89M ran out of memory in the pbrt parse,
  measured before the parse-memory work and not since.
- **Fewer stored triangles.** Curves are strips with adaptive segments (`curveTolerance`: how far
  a segment may stray, × the half-width; default 0.05, 0 = the old uniform strip bit for bit). A
  file included again under the same material, with no side effects, is placed as an instance of
  its first reading (`instanceIncludes`). Templates placed at identical transforms become one, and
  a template's small non-.ply shapes merge in its own space. ⚠️ Keep that grouping: without it each
  Moana Pandanus tree was ten overlapping instances and rendered 60 % slower. Anything that changes
  what the same files build bumps `PBRT_BUILD_REVISION`, or a stored graph of the old build is reused.
  A USD scene opened from a folder or an archive, translated into the same builder, is stored and reopened the same way
  (a lone `.usd` file is not: it has no archive identity). Its key adds the root layer and `USD_BUILD_REVISION`, bumped
  when USD's translation alone changes; the dome light's rotation and intensity ride in the graph's stats, a MaterialX
  UV transform in its texture's matrix. `tests/unit/addons/archives/pbrt/buildRevision.test.js` hashes every `.js` under
  `pbrt/` and `usd/` and `SceneGraphCodec.js` (comment lines, blank lines and spacing aside; a comment at the end of a
  code line counts) and fails until the recorded `{ revision, usd, format, code }` matches, so a bump of either
  revision or of `SCENE_GRAPH_FORMAT` is decided rather than remembered. Releases change the key anyway (the package
  version is in it); this guards graphs stored between them. `npm test` runs in the release workflow, so an
  unrecorded change stops a release.
- **Parse memory.** The entry is picked from each `.pbrt`'s first 4 MB (`listEntryPathsFrom`:
  WorldBegin may only follow the scene-wide options); reading every file whole was 15 GB and 40 s
  for a 17-part Moana archive. Heads naming no scene, or several, fall back to full reads. A dropped
  ArrayBuffer is freed only at a major GC, which a parse reaches late, so scene text, grown arrays
  (`addons/archives/pbrt/ArrayMemory.js`) and merged shapes' arrays are let go explicitly with
  `ArrayBuffer.prototype.transfer`; placement lists are trimmed after the parse and freed once placed.
  First-time 80M, like for like: parse 96 → 62 s, page after the build 11.0 → 8.2 GB, output
  identical. ⚠️ A template with moving placements keeps its shapes (`_keepShapes`): those
  placements build them again after the static ones. ⚠️ A `.ply` is decoded once per file name and
  shared by every shape naming it, so a merged shape frees it only as its last direct user
  (`_lastPlyUse`), never while a template or an unmerged shape holds it: Zero-Day names one file from
  up to 320 shapes, and freeing on the first merge failed the load with a detached ArrayBuffer.
  Binary `.ply` files of the shape pbrt exporters write (vertex x y z, optional normal and uv, float or double; face
  `vertex_indices`, other face properties skipped) are read by `loaders/BinaryPLY.js` (a standalone binary `.ply` too) straight into typed arrays — the same
  attributes, classes, index and bounds as three's PLYLoader, byte for byte on every mesh of six local scenes — and
  anything else (ASCII, colours, texcoord lists, other elements, the `__MACOSX` copies) by PLYLoader. Watercolor's
  803 meshes: 8.2 s of PLYLoader, its load 80 → 72 s.
- **Lights.** `infinite` becomes the environment — pbrt-v4's equal-area octahedral square resampled once into the
  engine's lat-long map (`EqualAreaOctahedral.js`, 4 or 16 reads a pixel, each read's angles tabulated per row and
  column: a 4096-wide sky 2.6 → 2.0 s, the same floats). Several add up, as pbrt adds them: the sum at the largest one's
  size, a constant adding to every texel (`sumEquirects`); one whose pixels cannot be read here (a PNG in Node) is left
  out with a warning. Portal lights alike in all but their portal (watercolor's two, one a window: same image, scale and
  transform) count once, as the engine has no portals; portal lights that differ are summed, each window then showing
  both. A lat-long (non-square) image's `scale` goes into a float copy, since the importer pins the environment's
  intensity at 1. A square `.hdr` is read top-down (three's HDR loader fills it so, flipY); it came out mirrored. An
  EXR sky is in the colour space its `chromaticities` name, as pbrt's `RGBColorSpace::Lookup` matches them (ACES2065-1,
  DCI-P3, Rec.2020, sRGB, each value within 0.1 %; any other read as sRGB with a warning), converted to linear Rec.709
  through XYZ with no chromatic adaptation (`_archiveEnvironment`, `rec709From`), the file's negatives clamped first (as
  pbrt's ClampZero) and light outside Rec.709 clipped at 0. Area-light images and material maps are still read as
  Rec.709 (pbrt reads theirs too: lights as the sky, maps as albedo, where an ACES white stays white).
  The explosion's ACES sky read as Rec.709 was purple: against pbrt its corner read 1.50 / 1.06 / 1.04, now 1.02 / 1.02
  / 1.01.
  A scene without one renders with the environment off
  (`sceneMetadata.environment.enabled === false`, applied at the replace-load seam, and what it replaced comes back with
  the next model unless someone changed it). `distant`, `point` and `spot` become three.js lamps in the engine's units
  (pbrt's L / I × `scale`, `power` and `illuminance` honoured; flagged as converted so the photometric conversion skips
  them; stored in the scene cache). A non-RGB light spectrum (blackbody, named, sampled) is brought to luminance 1 as
  pbrt does, in pbrt's colour: a blackbody (Planck's law) or sampled spectrum summed every 1 nm against CIE 1931
  (`emissionRGB`; blackbodies within 0.002 of pbrt-v4's own render from 1000 to 40000 K, a negative channel clipped to 0
  as the engine cannot emit one); the named illuminants (`stdillum-A`, `-D50`, `-F1` … `-F12`, `illum-acesD60`) from
  pbrt-v4's own tables (`ILLUMINANTS`, PBRTMaterials.js), `stdillum-D65` exactly white (pbrt's sRGB is built on it).
  Against a reference from pbrt's 1 nm CIE tables: within 0.003; illuminant A within 0.0005 of pbrt's render. Kept as
  their RGB (`ILLUMINANT_RGB`), only D65's table in the bundle. A reflectance given as ( λ, value ) samples (0 outside
  them, as pbrt's PiecewiseLinearSpectrum), or a blackbody read as a surface colour (the curve peaking at 1, Wien's λ),
  is what it reflects under a white light as an RGB film shows it: XYZ( r · D65 ) / Y( D65 ) (`reflectanceRGB`), each
  wavelength clamped to [0, 1] as pbrt's materials clamp it; coefficients (σa, σs, mfp, a constant texture) unclamped.
  A conductor's sampled η and k go through the normal-incidence Fresnel a wavelength at a time, and again at 82° for its
  edge tint (`metalEdgeTint`, SHADING.md); rgb ones a channel at a time, a named metal's tint from a table made the same
  way, a plain `reflectance` as pbrt's η 1 and k 2√( r / ( 1 − r ) ). A textured reflectance keeps Schlick's curve. A
  MaterialX metal has its own: OpenPBR's `specular_color` as it stands, Standard Surface's and `artistic_ior`'s through
  their complex index (a Standard Surface whose metalness or edge colour varies keeps Schlick's curve). A spectrum string that
  is not one of pbrt's exact names (`NAMED_SPECTRUM`) is a file of ( λ, value ) pairs (`#` comments), found from the
  main scene file's folder (pbrt's search directory, not an include's): the parser lists those parameters
  (`ir.spectrumFiles`), the loader reads each file once a load, frames included, and writes its samples into the
  parameter's value array (an `Attribute` keeps a copy sharing it), and every reader takes them as written inline. One
  missing, holding a word that is not a number, odd or not increasing in λ is warned about once and left as before.
  Against pbrt-v4 (a spectral area light on a spectral sphere), Rayzee ÷ pbrt mean R / G / B: 0.985 / 1.001 / 0.953,
  the same as the samples written inline; before, it read white on grey (0.71 / 1.14 / 4.48). `.pfm` images load
  (`loaders/PFM.js`; a `.pfm` sky opens on its own too, `pfmFormat`). An area light is
  one-sided unless `"bool twosided"`: a surface on both faces (`DoubleSide`) emitting from its front (`emissiveSide:
  FrontSide`), so from behind it is dark, never a hole, as in pbrt; its triangles rewound to face the vertex normals, or
  turned over by ReverseOrientation where it has none (`_facingEmission`). An area light's `power` scales its radiance
  to that power over the shape's area: a quadric's whole, in its own space; a mesh triangle's own, in the scene's
  (pbrt-v4 makes one light a triangle, each given the whole power; unequal triangles take their mean, reported
  approximated); and over its image's mean when it has one. An area light's `filename` image is its emission (an
  `emissiveMap` on a white emission; `L` beside it is not read, as pbrt refuses both), a float image stored over its
  brightest channel with that peak in the intensity (a map holds 0–1). Against pbrt-v4 (a 4-colour image seen head-on,
  the floor it lights, with `power`): 0.99–1.01 a quarter and channel; a float image's bright channels 0.99–1.03. A
  shape of `"float alpha" 0` is dropped: pbrt never hits it and an area light on it emits nothing (kroken's 90-unit
  "sun" sphere). Any other `alpha` is the engine's blend mode — a ray passes with chance 1 − α, shadow rays too — on a
  material per material and alpha (`_withAlpha`): a constant becomes `opacity`, a texture the colour map's alpha channel
  (the map's own image when it is the same file, its alpha decoded as pbrt decodes every 8-bit channel; baked
  otherwise). Bistro's leaves and curtains had drawn as solid cards.
- **Shapes and cameras.** `sphere`, `disk` and `cylinder` are pbrt's quadrics (`quadric()`): partial by `zmin`/`zmax`/
  `phimax`, in pbrt's uv, facing ∂p/∂u × ∂p/∂v. A `bilinearmesh` patch's corners are p00, p10, p01, p11 (not a ring),
  one patch of four points needs no indices, and without uvs a patch takes its own — watercolor's floor spots had been
  dropped. A camera's `lensradius`/`focaldistance` become its own effects (`userData.__rayzeeEffects`, applied when it is
  chosen): the same aperture radius in both DOF modes, focused by hand. A perspective or orthographic camera is framed
  by its screen window (`screenwindow`, else the default from `frameaspectratio`, else the film's aspect): `fov` spans
  screen space's [-1, 1], which is the window's shorter side only by default — the island's [-1, 1] × [-0.42, 0.42]
  puts its 69.5° across, 32.4° tall (read as tall, the view was 2.4× too wide). A window off centre, flipped, or
  stretched onto the film by over 0.1 % keeps its height, centred, and is reported approximated. The `Integrator`
  (as the engine's `integrator`: bdpt → bidirectional, sppm → vcm), its maxdepth and `regularize`
  (`pathRegularization`; path, volpath, bdpt and mlt take it), sppm's `radius` (`mergeRadius`, scene units), the Film's `maxcomponentvalue` (`sampleClamp`, over the imaging
  ratio: pbrt caps sensor XYZ after it; none under sppm, which writes its image without the film's cap), a box or triangle
  `PixelFilter` (`pixelFilter`, `pixelFilterRadius`: box, triangle or Gaussian; none named is pbrt's Gaussian of 1.5; one
  radius, a different `yradius` reported approximated, a Gaussian's σ other than radius / 3 too; none under bdpt or sppm), `Sampler`
  pixelsamples, the Film's resolution and its
  `whitebalance` (`whiteBalance`; 6500 K under a camera `sensor` that sets none, as `PixelSensor::Create` does — the
  sensor's own response curves are reported approximated) are
  `sceneMetadata.render` (glTF extras may carry it too), with `aspect` the picture's shape (`withSceneAspect`). A
  `spherical` camera asks for the engine's panorama (`cameraProjection`, `panoramaLonRange` [90, −270],
  `panoramaLevelHorizon` false): pbrt's image starts at camera +x and turns towards +z, row 0 up, in the camera's own
  frame; against pbrt-v4's own render of a box of six coloured lights (level, tilted, mirrored by `Scale -1 1 1`) 41–55
  of 8,192 pixels see another face, all on edges, where a 3° turn gives 187 (`tests/gpu/panoramaFraming.test.js` holds
  the mapping to pbrt's formula). Its default `equalarea` square asks for the engine's equal-area projection
  (`cameraProjection: 'equalArea'`, `tests/gpu/equalAreaPanorama.test.js`; against pbrt's render of the same box 90 of
  9,216 pixels differ, on the map's long curved edges). Posing the
  camera to face the image's middle would keep the full −180…180 range, but a pitched camera's tilt becomes a roll there,
  which the orbit controls drop. The engine applies none of it; the app opens the scene at that shape with that
  integrator, path regularization, sample clamp, exposure, white balance and panorama, and shows the bounces and
  samples in Final Render. It leaves sppm's radius: see BIDIRECTIONAL.md, vertex merging's radius.
- **Defaults are pbrt-v4's** (`pbrt/defaults.test.js`): each material, light, shape, camera and baked texture read bare
  must build as with every parameter written at the default its pbrt-v4 `Create()` gives (materials.cpp, lights.cpp,
  shapes.cpp, cameras.cpp, textures.cpp). Found 2026-11-08: a `constant` texture with no `value` was dropped (pbrt: 1 —
  a bare constant roughness rendered a mirror), and one given as a named, sampled or blackbody spectrum read as NaN.
  The coat `eta` of coateddiffuse / coatedconductor is approximated, so it cannot show there.
- **Named transforms** are pbrt-v4's: `ConcatTransform` post-multiplies, `TransformBegin`/`TransformEnd` are read as
  `AttributeBegin`/`AttributeEnd` (pbrt-v4's parser does; the transform alone was pbrt-v3's — the classroom, the one
  local scene with them, parses the same), `CoordinateSystem` names the CTM (both ends), and pbrt's own "camera" (world
  from camera, at `Camera`) and "world" (at `WorldBegin`) are named too; an unknown `CoordSysTransform` warns once and
  leaves the CTM (both were silently ignored before 2026-11-08). `Import` reads as `Include` (pbrt keeps an imported
  file's named systems and transform to itself). A gzip-compressed scene file (`.pbrt.gz`: the hair scenes' geometry)
  is read as its text (`sceneText`: `DecompressionStream` into one buffer of the size gzip's trailer gives, else
  fflate; a damaged one fails naming the file); before 2026-11-20 it stopped the parse.
- **Curve batches**: hair writes a strand a `Shape "curve"`, and each shape object held 1.2–1.4 KB of the parse: pbrt's
  curly-hair (3.3M of them) ran Node out of heap. A run of one-segment curves of one kind (type, basis, degree, point
  count; no other parameter) under one state (CTM, material, orientation, media; no area light, no motion) is one IR
  shape with a `CurveBatch` (`PBRTParser.js`: P, width0 and width1 as arrays, pbrt's width defaults applied; 66 bytes a
  curve), at most 65,536 curves, never across an Include (a repeated include keeps its own shapes). The builder
  tessellates each curve as `_curve` does one (`_curveBatch`), triangles identical; frame sequences key a batch by its
  arrays' hash. curly-hair: 26.3M triangles, against pbrt (hair colour above) blonde 0.92/0.84/0.70, FLIP 0.29;
  eumelanin 0.3 0.64/0.71/0.68, 0.38.
- **Attribute** is pbrt-v4's: `Attribute "shape"` (or `light`, `material`, `medium`, `texture`) sets defaults for the
  directives of that kind that follow in its attribute block (`AttributeEnd` takes them away); a directive's own
  parameter wins, then the latest `Attribute`, as pbrt's ParameterDictionary orders them; attributes set before
  `WorldBegin` carry in, as pbrt's do. A directive that leaves one unread is not faulted (pbrt's `mayBeUnused`); one no
  directive reads is reported once, as `Attribute <target>: name`. Each directive gets its own copy of an array (the
  builder frees a merged shape's arrays), and an include read under other attributes is read again, not reused
  (2026-11-09; attributes were dropped and reported unused before). Known gap: parameters are keyed by name, so an
  attribute of one type is shadowed by a directive's parameter of another (`texture alpha` by `float alpha`), where
  pbrt's typed lookups would take the attribute.
- **Templates.** A shape inside `ObjectBegin` keeps its whole transform and a placement's goes on top, as pbrt does —
  never relative to the transform at ObjectBegin. kroken defines its cushions, blanket and rug under a `Transform` and
  places them at `Identity`; the relative reading put all of them at the world origin.
- **Materials.** `coatedconductor` is a metal under a clear coat (pbrt's roughnesses default to 0); a textured
  roughness becomes a roughness map with pbrt's remap baked in (`applyRoughness`; the clear coat's too); `subsurface` is
  the engine's random walk (`applySubsurface`: albedo σs / σt, mean free path 1 / σt; pbrt's named media, `sigma_a`/
  `sigma_s`, or a `reflectance` inverted through the dipole at `mfp`); a sampled spectral `eta` (dielectric, subsurface)
  is read at 550 nm between its samples (`pEta`; pbrt traces it per wavelength; read as its first wavelength it gave
  crown's gems an IOR of 200); `normalmap` loads linear, a float image converted to 8 bits (`eightBit`: a material
  map takes only 8-bit texels). Every pbrt material has a relative IOR (`relativeIOR`, docs/design/SHADING.md), as pbrt
  reads eta. Glass whose `MediumInterface` interior is a homogeneous medium gets Beer–Lambert attenuation from σa + σs
  (no scattering inside). Glass with its medium outside only (Teapot (full)'s glass–tea wall, `"" "Tea"`) is turned
  over — normals negated, triangles rewound (`turnedOver`), eta inverted — so the medium is its inside and every
  crossing bends as before (`_shapeMedium`). A medium on both sides keeps the inside one; the same medium on both sides
  (a medium filling space) is not supported, reported once. A grid medium (`nanovdb`, `uniformgrid`, `cloud`) inside a shape is
  a volume (docs/design/VOLUMES.md → pbrt's grid media); its `interface` shape is not built. `hair` (`applyHair`) is a
  dielectric surface (`eta`, roughness ( 2v )^¼ from βm's longitudinal variance v) of the colour a deep layer of the
  fibres shows: pbrt's c = exp( −√σa · f( βn ) ), the inverse of its SigmaAFromReflectance, σa from `sigma_a`, else
  `reflectance` (c itself), else the melanins (none: eumelanin 1.3; a textured one its mean, βm and βn clamped to
  [0.01, 1] as pbrt's GetBxDF does), each fibre's albedo Kubelka–Munk's for c,
  2c / ( 1 + c² ) (the fibres' own bounces darken it again; as c alone, light hair read 0.57–0.68 of pbrt). Against pbrt
  on its straight-hair scenes (engine ÷ pbrt, FLIP): eumelanin 8 0.97/0.98/0.94, 0.22; 2 0.93/0.96/0.95, 0.25; βm 0.1
  and 0.25 0.88–0.99, 0.28–0.31; light hair too dark and red, eumelanin 0.3 0.68/0.75/0.73, 0.36, βm 0.7 0.66–0.84,
  0.52 (pbrt's light through the fibres, its TT and TRT lobes, is not there; half of the albedo as diffuse transmission
  read worse, eumelanin 0.3 0.62/0.70/0.67, FLIP 0.45). As a grey diffuse before, every one read
  1.6–2.0× in red and green and 3.8–4.2× in blue, FLIP 0.45–0.55. `measured` (an RGL tensor file, pbrt's MeasuredBxDF)
  becomes one lobe (`measuredBSDF`, PBRTMaterials.js): its colour the head-on directional albedo — pbrt weighs a sample
  spectra( u ) / pdf( u ), so that is the spectral table's mean over its unit square, by the trapezoid rule as its
  bilinear interpolant integrates — and its roughness the GGX of least squared log error against the measured NDF up
  to 70°. The bathroom's satin-white tub, a grey 0.5 diffuse before: (0.75, 0.77, 0.73), α 0.49; a sphere of it against
  pbrt 0.86 → 0.98 (its cells 0.55–0.67 → 0.86–1.04), FLIP 0.164 → 0.047. Its NDF is two-scale (a glossy core within 10°
  on a wide sheen): the fit keeps the sheen, so pbrt's highlight and brighter rim are missing (reported approximated).
  `diffusetransmission` is the engine's diffuse transmission lobe,
  split at T's peak (brightest texel × tint × scale; `ctx.textureMaxRGB` scans the map's bytes, no bake layer). Each
  colour is its lobe's peak over its share × its map's brightest texel, so R and T are exact at every texel pbrt does
  not clamp while max R + max T ≤ 1; a mapped colour may pass 1, colour × map never does. A textured T is the
  diffuse transmission colour map only on the reflectance map's transform (the extension maps share it), else flat at
  its peak and reported approximated; flat too where the mesh has no uv, and in a `mix` (both read
  `userData.pbrtFlat`, the colours at their peaks). Under a shape's alpha it reads the colour map's copy carrying the
  alpha (one image, not two).
  `displacement` (pbrt-v4's bump map, a height in scene units) becomes a bump map with a `bumpDistance` (`_heightMap`):
  `scale` textures with a constant factor fold into the distance, sign included (contemporary-bathroom's floor is
  −0.05), and the image's range is stretched over the map's 8 bits, the distance taking it (a bump reads only height
  differences). Anything else is baked whole at distance 1. Bitterli's scenes carry their bump images unscaled:
  heights of up to one scene unit, as their files say.
  A `plymesh` naming a `displacement` texture (pbrt reads it on that shape only, with `edgelength`, default 1) is diced
  and moved at load as pbrt-v4's `TriQuadMesh::Displace` does (`refineMesh` / `displaceRefined`, `LoopSubdivision.js`):
  each triangle's longest edge halved, recursively, until every edge measured through the shape's transform is under
  the edge length, a split edge's midpoint shared by both triangles (normal and uv averaged, positions rounded as
  pbrt's floats, a double-precision .ply's too), each vertex moved along its normal by the texture at its uv (images
  bilinear at full size, past the edge as their `wrap`; `scale` and `mix` of them exact; anything else baked and
  reported approximated; pbrt's power-of-two resize, point filter and invert after the lookup left out), the normals
  rebuilt from the moved surface (pbrt's: each triangle's unit normal once). The
  triangle counts are pbrt's: the bench plane's 16,384 exactly, kroken's meshes within 3e-6 (an edge at the length
  rounds either way; in pbrt it moves with the camera's position, render space). pbrt has no limit: kroken's carpet
  refines to 54M, its chaise longue's nine pieces to 4–11M each. Past `displacementTriangles` (1M, a per-load option)
  the edge length grows until the mesh fits, near the cap (counts of a sample of the triangles first, as 1 / length²),
  reported approximated; a mesh already past it is moved undiced. The refinement runs in `RefineWorker`s, every
  displaced mesh the walk will build started when the build starts (top-level shapes, placed templates): one after
  another, kroken's ten took 9.6 s; its camera-6 load is 31 s against 27 s undisplaced (40.2M → 43.9M triangles). A
  failed worker closes the pool and the rest refine on the page. A mesh without uv is left as it is (pbrt stops), reported. `bench/pbrt/scenes/displacement-bumps` holds
  it against pbrt: engine ÷ pbrt 1.001, FLIP 0.009 (undisplaced, the engine read 0.084 there).
  Textures the engine has no node for are baked on the CPU (`PBRTTextureBake.js`) into 8-bit sRGB DataTextures in
  their image's uv mapping: `mix`, `scale` by a texture, an imagemap's `scale` above 1 or `invert`, and a `mix`
  material with a textured amount (its colours baked, and its clear coat, roughness and metalness into one linear map,
  R, G, B as three.js reads them, set as `clearcoatMap` / `roughnessMap` / `metalnessMap` with factors 1, where neither
  material has such a map of its own and the two differ, with specular intensity in alpha (pbrt's diffuse has none; a
  mix had MeshPhysicalMaterial's full lobe even of two diffuse sides); IOR, transmission and the rest weighed by the
  amount's mean:
  crown's gold inlays on red or white enamel had been 94 % and 69 % metal everywhere). The coat map is set only where
  it shares the colour map's transform (the engine reads it through that one); the coat's roughness is weighed by the
  coat each side brings; a mix of a mix reads the inner one's own values (`userData.pbrtSurface`), not the 1s under its
  map; and a surface on another uv set is left at each channel's mean (`_inOneUVSet`). Each colour
  input is clamped to [0, 1] before mixing, as pbrt clamps an albedo. A float texture reads an image's alpha where it has
  one, else the mean of its colour, as pbrt does. 2D `checkerboard`, `bilerp` and `dots` are baked too (`_proceduralTexture`; dots over
  the uv tile [0, 1]², 32 texels a cell, `inside` and `outside` as pbrt-v4 draws them: its Create swaps the two).
  The baker is half the pbrt build on texture-heavy scenes, so its loops avoid per-texel work that changes nothing: at
  its own size the driving image is read at its texels (no bilinear blend, no wrap), sRGB bytes come from a table exact
  to `Math.round( 255 · linearToSRGB( v ) )` (`srgbByte`), layers read bytes through their table in plain loops, and
  float maps reuse their arrays. Every bake and layer of zero-day, crown, the bathroom, kitchen and veach-ajar hashed the
  same before and after; zero-day's `pbrtBuild` 8.54 → 4.08 s in Node, 7.18 → 3.24 s in Chrome (`bench:load --ab`).
  A one-channel map's bytes are worked out once a value and copied (`TexelMemo`, keyed by the float's bits: an 8-bit
  grey map holds at most 256 values, a colour image read as a float tens of thousands). Exporters define a texture per
  material even for one image: definitions reading a file the same way (encoding, scale, invert, uv mapping) share one
  layer (`_imageLayer`), and materials whose roughness reads the same layers and values share one bake and one texture,
  which the engine packs once (`_floatMap`'s `id`). zero-day: 23 roughness maps → 13, material textures on the GPU
  414 → 249 MB, `pbrtBuild` 3.99 → 1.84 s in Node and 2.94 → 1.72 s in Chrome; renders byte-identical.
  A bake of 1M texels or more whose combine is named as data (`combineOf`) runs in row bands across `BakeWorker`s
  (`_bakeInWorkers`), to the same bytes. A worker keeps what it is sent until it collects garbage, which these seldom
  do: layers made for one bake (an alpha map, a mix's colours) held 625 MB on watercolor, so the pool closes after a
  bake that sent one. watercolor `pbrtBuild` 11.78 → 8.77 s in Chrome, 17.42 → 15.55 s in Node, peak memory as before.
  An imagemap's `uscale`/`vscale`/`udelta`/`vdelta` become the texture's repeat/offset. A `planar`/`spherical`/
  `cylindrical` mapping (pbrt-v4 `textures.h`; planar reads `v1`/`v2`/`udelta`/`vdelta`, the others nothing) is a uv set
  generated per shape from its world positions, taken into the space the texture was declared in (`generateUV`): a
  triangle across the seam gets copies of its vertices a turn on, a vertex on the axis its triangle's mean angle. The
  engine reads one uv set a triangle, so a surface takes its base colour's (else its first map's); a map in another set
  becomes its mean (a roughness) or is dropped, a bake input in another set its mean, each reported. A .ply shared by shapes mapped
  apart is stored once each, and pbrt maps each copy of a template where it stands, so those copies are meshes of their
  own up to 1M triangles in all (past it they share the first copy's uv, reported); a moving shape is mapped at its start.
  `directionmix` splits a triangle mesh whose material names one into its faces along `dir` (|n · dir| ≥ ½, n the face's
  own normal, as pbrt's texture context carries the geometric one: tex1, default 0) and the rest (tex2, default 1), each
  under a copy of the material (`_splitDirectionMix`): exact on kroken's magazines (cover on top, printed spines on the
  sides; they were plain grey), a hard edge where faces turn (reported approximated). An object's shapes split as its
  placements turn them, one split for all (placements that disagree, or a second directionmix of another direction on
  the same material, are reported approximated); other shapes keep the old warning.
  The solid textures `fbm`, `wrinkled`, `windy` and `marble` (pbrt-v4 FBm, Turbulence and the textures over them, in
  `PBRTMath.js`: equal to pbrt's float code within 2e-6 at 3,000 points) are functions of a point in the space the
  Texture was declared in. A shape whose material reads one, itself or through `scale` / `mix` textures, gets a copy of
  the material reading copies of those textures made for it (`_bakeSolidShapes`), each baked into the shape's uvs when it
  is built (`_solidTexture`): a texel the texture at its point, at the octaves its own footprint resolves (pbrt's
  antialiasing, so a coarse bake keeps what it can hold), two texels a cycle of the finest octave, 64² to 1024². The
  bake keeps its values unclamped for what reads it (`_solidValues`): fbm goes below 0 and a mix's amount follows it past
  its first colour, as pbrt's does; a bump stretches them over the map's 8 bits. Texels no triangle covers take the
  drawn ones' mean, so a mean or range read from the map is the surface's. A uv holds one point only inside the unit
  square and under one triangle: a shape whose uvs leave the square, or lie over each other (more than 1 % of its
  texels inside two triangles: mirrored halves), is not baked. An object's shape is baked as its first placement has it
  (reported where there are more; an object never placed takes no bake), and a shape's own `alpha` is baked with it.
  The texture's mean, reported: such shapes, a shape without uvs, a mix material's two, a shape's `displacement` (read
  while its geometry is built, before a bake could see it), a 2D procedural's input, and shapes past the first 32 a
  texture. `bench:pbrt -- --scenes
  bench/pbrt/materials.json`: marble-floor 1.000 of pbrt, FLIP 0.005; wrinkled-bump 1.004, FLIP 0.030; fbm-mix-floor
  0.99–1.01 by region (red 1.08: a mix below its first colour goes negative, and pbrt clamps it a wavelength at a time),
  FLIP 0.11. ⚠️ `material.clone()` drops the engine's own
  properties (diffuse transmission, subsurface): use `cloneMaterial`. Bump `PBRT_BUILD_REVISION` with any of this, or a
  stored graph of the old build comes back.
- **Ptex** (`pbrt/Ptex.js`, `PtexWorker.js`): Disney's per-face textures — every face of a mesh has its own texels, found
  by its face id and its own (u, v). The reader follows the reference library (wdas/ptex `PtexIO.h`, `PtexReader.cpp`):
  header, face table with adjacency, each face's mean (the constant block), level table; blocks zipped a channel at a
  time, uint8/uint16 as running differences, half and float as stored; tiled and large faces. The engine reads one
  texture a map, so `_preparePtex` lays every spectrum `ptex` texture of the scene (pbrt's, and USD's `PxrPtexture` /
  `HwPtexTexture_1` as named ones) onto shared square pages (`ptexMemory`, default 1 GiB, of 4096² RGBA8 pages, sRGB),
  planned at build start (headers and face tables only) and written when the texture packer first asks for each
  (`PtexPages`, a `setImageReader` per page), so they never sit beside the parse; once packed they let their pixels go
  and a later pack (a material rebuild) writes them again, each file once into all its pages:
  each face a rectangle inside a one-texel border copied from the neighbour across each edge (resampled to its length;
  at a mesh's edge its own texels, black or the opposite edge as the file's border mode says; corners the mean of the
  two beside them), so bilinear filtering crosses face edges much as Ptex's filters do. To fit, every face's sides are
  halved `reduction` times (a constant face kept at 2 × 2 or less), each read from the stored reduction level that matches
  and box-filtered only for what is left, in runs of the file read once (`readPtexBlocks`), so the island's 39 G-texel
  dunes are never inflated at full size. Files share pages, a texture each over the page's one `Source` (the extractor and
  the stored graph count it once); a file larger than a page takes pages of its own and its meshes are split, one a page.
  Workers (`PtexWorker`, cores − 1, gone a second after the last page) write files straight into SharedArrayBuffer
  pages; without them, the main thread. ⚠️ `ImageData` refuses shared memory: `_rawPixelsToBitmap` copies such pixels.
  A triangle's face id is pbrt's `faceIndices`, or a PLY's `face_indices` (`plyFaceIndices`: three's PLYLoader drops
  it), its uv the face's own (pbrt's triangle default without one); `ptexUV` moves each corner into its face's rectangle,
  copying a vertex two faces share; a USD mesh comes with shared points and a byte a triangle corner saying which corner
  of its face it is, and gets each face's own four vertices only as the builder builds it (`quadsUV`), normals then at
  16 bits. Read at once for all meshes, those vertices took the island's USD read from 8.0 to 10.7 GB and lost Chrome's
  tab; now its peak is 8.2 GB against 8.0 without Ptex (Node, cones, all parts), the built geometry 4.4 GB against
  3.4. Colour: pbrt's `encoding` (`gamma 2.2` by default, as pbrt-v4: value^2.2), stored
  sRGB-encoded; `scale` is the material's tint. A `float` ptex, a file not found and `ptexMemory: 0` give the mean
  (missing files are one warning). Triangle meshes are approximate: a cell is the mean of its two triangles' texels and
  takes no neighbours. Whole USD island (colour: 3,621 files, 2.58M faces, 44 G texels): 16 pages at reduction 4,
  213M texels; every face's texels on the page within 4/255 of the file's own mean; in Node (45M-triangle budget) the
  island loads in 61 s with them (its pages written and packed in 14 s beside a 23 s BVH build). The whole island in Chrome on a 24 GB Mac did not load with or without Ptex on
  2026-11-01 (12 GB already swapped); lava rocks and a mountain did, 12.8 s, pages written and packed in 5.8 s. A stored
  pbrt or USD graph is not kept for a scene with Ptex: its pages have no pixels when the graph is encoded. No reference
  library was built for checks: tests write files laid out as `PtexWriter.cpp` writes them (`tests/unit/addons/archives/pbrt/ptexFixture.js`),
  and real files are held to their stored face means. pbrt-v4's island names its Ptex (`../textures/...`) but ships
  without it: put the USD package's `textures/` beside `pbrt-v4/`.
- **Parameters it does not honour.** As pbrt's `ReportUnused`: a parameter is used when it is looked up through
  `param()` (`PBRTParser.js`; the `p*` helpers and `resolveSpectrum` go through it), and `ParamUsage` counts, for each
  directive translated, the parameters nothing looked up and those a translator marks `approximated()` — a texture's
  mean where the engine takes one value, a spectrum as RGB, a default for a type it cannot read (a texture or spectrum
  `eta` through `pFloat`) — per `directive type: name`, with how many directives set it. Params stay plain objects, so
  the parse is unchanged. Shapes are accounted once their geometry is read; materials, textures, lights and media, read
  across the build, at its end; a directive never translated (an unreferenced material or texture) reports nothing, and
  each frame of a sequence counts its own Film. `loadPBRTScene` returns it as `parameters`; the importer records one
  `asset.parameters_ignored` warning (`detail.unused`, `detail.approximated`) and one console list, and keeps it with a
  stored scene, so a cached open reports it too. `Option "type name" value` is one parameter (its value had been read as
  a directive). An unknown directive warns once and is skipped up to its parameters: its type name and bare values
  first (a one-word string is a type name, a declarator has two), then the list, counted unused. Before 2026-11-13 the
  type name was read as a declarator: pbrt-v2's `SurfaceIntegrator "path" "integer maxdepth" 5` threw, and
  `Renderer "sampler"` took the next directive as its value.
- **Formats.** `.tar` is indexed by seeking between headers (`indexTarHeaders`, 1 MB windows) and
  read in place. `.tar.gz` / `.tgz` is unpacked once into `archives/` while it is indexed
  (`unpackTarGz`: DecompressionStream → OPFS, 0 GB held; 1.3 GB gz in 6.4 s) and reopened from
  there in 0.15 s. With parts chosen only they are written (`filter`/`part`; a whole unpack still serves any part):
  Moana unpacks to 31 GB, a profile's quota was 11 GB, and the in-memory fallback's 1.5 GB budget silently dropped
  4,573 of isCoral's files — `objects.pbrt` among them, so every placement lost its template and nothing drew. `.zip` is read through its central directory (`openZip` / `readZipDirectory`,
  ZIP64 and UTF-8/latin1 names) — never unzipped whole; `slice( path )` of a stored entry is a
  zero-copy Blob. A `.zip` that is really a gzip (island-pbrtV4) is detected by magic. Archive
  URLs load through the download cache (`loadFile( url )`).
  ⚠️ Chrome in a fresh profile holds 500 MB of live Blobs and fails reads past it (NotReadableError; `bench:load
  --chrome` lost 80 of watercolor's images on a second load): a zipped pbrt image is read again from the archive
  (`_archiveImage`'s `reread`), and a zipped USD keeps its deflated entries packed (`PackedEntry`) until a reader asks.
  A deflated entry a pbrt scene reads comes back as bytes (`VirtualFS._sliceable`, `openZip`'s `readHead`), and an image
  kept for a download is kept as bytes (`_archiveImage`): as Blobs, watercolor's 166 images made 1.8 GB a load, freed only
  when collected, and a third load in one page failed some. The browser's decode still wraps each image in a Blob once
  (`createImageBitmap` takes no bytes).
  A download loads `transient` (the cache may evict its file), so nothing is read again from it.

- **Extending it.** Take each meaning and default from pbrt-v4's source, never from the scenes at hand: all eleven
  bugs of the kroken pass (2026-10-04) were guessed meanings, and a default read off one file misleads (`textures.cpp`
  calls a non-PNG image `linear`, but `Image::Read` decodes JPG and TGA as sRGB). Read every parameter through `param()`,
  so what is not honoured is reported. Check a scene against pbrt-v4-scenes' reference for its camera, with the
  reference's own post (kroken's `makepngs.sh`: OptiX denoise, 6200 K, ACES), per 16² block. Data the engine cannot take
  becomes a placeholder and an issue, never a failed load.

## USD scenes (`addons/archives/usd/`)
A folder or archive whose main model is a USD layer (`ArchiveImporter._mainModelPath`), and a loose `.usd`/`.usda`/`.usdc`
(`AssetLoader.loadModelFromFile`), load through the USD importer in the archives add-on; a `.usdz` stays with three's
USDLoader. Each layer is read only when composition reaches it (`USDFiles` over the folder's or archive's entries).
- **Layers** (`USDLayer.js`): one in-memory shape for both formats. Text through `USDText.js`; crate through `Crate`, our own
  reader of OpenUSD's format (0.4.0 on). ⚠️ three's USDCParser was not usable: it decodes paths with the wrong count from 0.8.0
  (every name after the root shifted), misreads arrays before 0.5.0 (a rank precedes the size), and drops payloads, list
  ops' lists and dictionaries; its USDAParser misreads `prepend payload` and nested `over` prims. Crate values decode on
  first read (`PropSpec.value`): Moana's 3.1 GB of crate files decode whole in 2.8 s, most never read at all.
- **Composition** (`USDStage.js`): sublayers, references, payloads, inherits, specializes and variant sets, per prim on
  demand, as a tree of nodes in strength order (a prim index). Variants are evaluated after the other arcs, so a stronger
  site selects a set a referenced layer defines (Moana's `over "geometry" ( variants = … )` per copy). Each node maps the
  paths its layer authors into the stage's namespace, so bindings and connections land on composed prims.
  A class an asset inherits or specializes is followed where the asset is brought in too, level by level (`imply`), so a
  scene restyles every asset of a class by writing the class; what the asset itself says is not counted again there
  (`dropKnown`). Whatever is specialized is weaker than all the rest of the prim, the scene's before the assets'
  (`strength`). An arc whose target is, holds or lies in a prim it is composed for is dropped with a warning
  (`Node.cycles`, OpenUSD's rule): followed, it never ended; and one prim follows `MAX_ARCS` arcs at most, as files full of
  loops, or assets seven or more deep that each keep a class inside themselves, multiply them. Checked on 1,499 random
  three-layer scenes against OpenUSD, values and which prims are drawn: 1,490 compose alike, 8 of the other 9 with loops
  (1,376 before classes went up), and 929 of 978 with variants too. ⚠️ Layer stacks are compared by `id`: `release()`
  drops them, and the same file read again is another object. ⚠️ A class kept inside each asset costs: 160,000 parts, three
  levels deep, compose in 3.8 s (0.6 s without following classes; 0.8 s where the class is a global one).
  `instanceKey()` leaves out the sites that only hold a copy's own opinions — with them every Moana tree was its own
  prototype. `release()` drops composed prims and non-root layers after each child of a top prim (one Moana element).
- **Time** (`USDMotion.js`): `prim.timeline( name )` is the strongest layer's samples in the stage's own time codes: a
  layer offset (`[ offset, scale ]`) is composed down sublayers and arcs, and where a layer's `timeCodesPerSecond`
  differs its seconds are kept, counted from the layer that brings it in. `value()` is the value at the stage's start;
  within one layer samples beat a default. Numbers and matrices blend element by element, `orient` along the arc, tokens
  and integers hold (`typeBlend`); a blocked sample leaves the attribute as if unauthored. Samples decode when read (`LazySamples`): a film shot (270 MB, 8,120 meshes) went 3.1 → 2.3 s to read.
  A prim whose transform or visibility changes is a real node (`Pose` → a Group), its shapes, cameras, lights and copies
  hung below it, so a rig plays as the file nests it and copies under a moving object stay one InstancedMesh. Small
  shapes merge per moving node. An instanceable asset with something moving inside is read copy by copy; `original()`
  maps a copy's paths onto the first one's, so its geometry and materials are still built and stored once.
  Keys are the samples plus what the player's own blend (position and scale straight, rotation along the arc) needs
  to stay within `TOLERANCE` of USD's at the points between (`subdivide`, never finer than `FINEST_STEP`). A visibility
  change keys the value before it `BLINK` of a frame early. Track values are capped at 2^26 numbers; objects past it stand
  still, with a warning, and a scene too large to hold in memory opens still (`_tooLargeToPlay`; `animation: true` plays
  it anyway): only a still one is built through disk. Against OpenUSD: the film shot's 343,577 points within 1e-5 at 6 times, a Blender robot 1.2e-6
  on and between frames, 17 times of a fixture holding every case (`usdAnimation.test.js`).
  A skew that changes over time (a turn below an uneven scale) is dropped, with a warning: the player holds none.
  ⚠️ An object flattened to a point at the first frame is kept in object space (`hasNoArea`, GeometryExtractor): baked,
  it could never grow back. One flattened to a plane is still baked, and stays flat.
  ⚠️ World-space tracks per mesh, tried first, bent arcs into chords and lost a parent's shear.
- **Skeletons** (`USDSkel.js`): bindings (`skel:skeleton`, `skel:animationSource`, joint lists, influences) are gathered
  on the way down from the SkelRoot (`skelBindings`). A Skeleton becomes `Bone`s hung where the file has it
  (`Motions.hang`), at its rest pose or the animation's first; a SkelAnimation's three lists become a track a joint and
  channel that changes, skeletons playing the same one sharing the arrays. A bound mesh is a `SkinnedMesh`, or a `Mesh`
  where only blend shapes move it, made by the reader and handed to the builder (`shape.mesh`, `shape.dress( geometry )`
  adds the influences and morph targets, each vertex's from the USD point it came from). Each in-between is a morph
  target of its own: the two either side of a weight share it, with keys where the weight passes one. Blend shapes
  without `normalOffsets` bend the normals only where the mesh authors none, as those are computed ones. Points that
  follow more than 4 joints keep the 4 strongest; shares are scaled to add up to 1; dual quaternions play as linear blending.
  A skeleton in an instanced asset is read copy by copy, geometry shared. Such scenes are not stored as a graph.
  Against OpenUSD: every point within 1.1e-6 for a Blender export and a scene of 9 meshes at 7 times (`usdSkel.test.js`
  holds a smaller one). ⚠️ Between two frames a Blender export differs by up to 7e-4: `scales` are half floats, and
  OpenUSD rounds the value between them to one too.
  ⚠️ three's `Matrix4.decompose` says scale 1 for a matrix of determinant 0, so an object scaled to nothing showed full
  size: place through `placeBy` (`PBRTSceneBuilder.js`). A sheared matrix is split in two nodes (`splitSkew`).
- **Animated points** (`movingTriangles`, `USDScene.js`): a mesh whose `points` change while its faces do not is a `Mesh`
  with a morph target a sample, the samples the in-betweens of one shape whose weight is the sample's number: the
  skeleton reader's code plays both. Authored normals over time become normal targets (their samples join the points',
  indices expanded at each), and a file gives them a corner (Blender does), four vertices a quad, so corners alike in
  every sample are welded first: a 62-face-wide flag, 9,024 → 2,257 vertices. Without authored normals, or where their
  count changes, each target's are computed. The normals blend between samples: exact on each, up to 20° off halfway
  between two far apart. Shapes past 2^27 floats (512 MB) are not built and their mesh stands still, all its parts,
  with a warning; meshes with the same sample times share one list of weights (samples²: 1,000 frames are 4 MB).
  `Skeletons.reach` sets the bounding box from what the shapes reach (three.js adds every target up: 300 frames of a
  4 m sheet read 230 m), and `OutlineHelper` draws a mesh of over 64 targets from a posed copy (three.js puts targets
  in a texture array, 2,048 layers at most). A crate file writes equal values once, and `timeSamples` (`USDLayer.js`)
  decodes them once: faces sampled every frame, never changing, went 22.4 → 2.4 s (50k points, 200 frames, 10 copies).
  Against OpenUSD: every point within 9e-7 for a Blender flag and jelly cube, and ten hand-made sheets (few samples off
  the frames, left-handed, two materials, a layer offset and scale, instances, under a turning parent) at 7 times.
- **Translation** (`USDScene.js`) writes the pbrt builder's IR, so USD gets its instancing, budgets, merging and curves:
  meshes (fan triangulation, `leftHanded` reversed, faceVarying primvars per corner, GeomSubset materials), BasisCurves
  (`curves` shape → `tessellateCurves`, per-vertex widths, ribbons oriented by normals), gprims (a Plane's `axis` is its
  normal; OpenUSD 24.05's `Cylinder_1` is a frustum, `Capsule_1` with unequal radii GeomUtil's shape: the side runs the
  spine from one radius to the other and each end is a sphere tangent to it, so it reaches past the end radius), instanceable prims and point instancers as templates (nested ones multiplied out; placements stop at the
  budget), and Points prims as a small sphere a point, `widths` across (1 without any, as OpenUSD draws them), placed
  and thinned as an instancer's copies are; points with a colour each keep it up to 256 of them,
  else take the mean of those near it (`pointPalette`), as each colour is a material, an object and a sphere stored. Material bindings resolve as UsdShade's for the full purpose: a `material:binding:full` above beats a
  `material:binding` below, `bindMaterialAs = "strongerThanDescendants"` keeps a binding below it, and a point
  instancer's prototype takes its own parents' bindings, not the instancer's (collection bindings are not read; a
  binding with several targets is taken by its first, where OpenUSD ignores it). Transforms, primvars per corner, point instancers, gprim bounds and bindings are held to
  OpenUSD's own answers (`usdOpenUSDParity.test.js`, from Blender's `pxr`). ⚠️ The builder frees a shape's
  arrays after merging it, so an array is handed over once (`own()`). Materials: PxrDisneyBsdf (Burley 2015 as pbrt-v3
  reads it: clear coat ×0.25, thin diffTrans ÷2), PxrSurface's main lobes, UsdPreviewSurface with UsdUVTexture; connections
  followed through PxrColorCorrect's gamma, PxrBlend (bottom input), primvar readers and node graphs, and a
  UsdUVTexture's coordinates through UsdTransform2d, a UV matrix (scaled, turned, moved, in that order). UDIM names (`<UDIM>`,
  MaterialX's `<UVTILE>`) are read a tile at a time, so the engine needs no tile lookup: a mesh is split by the tile the
  middle of each face lies on, its uvs start from that tile's corner, and its material is the prim read again by a view
  of the reader that knows the tile (`forTile`), bakes included (over the tile's own square of uv). A tile's image ends at
  its edges (clamped). A tile without a file takes the texture's fallback. An image placed by a transform keeps the tile of
  the mesh's own uvs, as MaterialX defines it; OpenUSD's Storm looks the tile up after a UsdTransform2d (warned). MaterialX
  (`outputs:mtlx:surface`, read ahead of a preview surface beside it): OpenPBR (Blender's Principled BSDF), Standard
  Surface, glTF PBR and UsdPreviewSurface map parameter to parameter; a `surface` over a BSDF graph (Blender's other
  shaders) is read as its lobes say — diffuse, conductor (colour from `artistic_ior`'s reflectivity), dielectric (T or RT
  is glass), sheen, subsurface, translucent; mix, add, layer and multiply weight them; a plain diffuse gets no specular.
  Values fold to a constant, a texture with its gain (`multiply` by a constant), channel (`extract`) and placement (a
  3×3 UV matrix from `place2d`, `tiledimage`, and multiply / add / z-rotate chains, which is how Blender writes its
  Mapping node; the map is a copy, so materials sharing an image keep their own placement), or a normal / height map
  (`heighttonormal`, `bump`: MaterialX's slope, per whole UV unit over 16, times the normal map after it — Blender's
  Strength × Distance, negative when inverted — taken to `bumpScale` per texel by the map's size; not `bumpDistance`,
  whose heights are scene units);
  under a coat, its own normal map (`geometry_coat_normal`, `coat_normal`, `clearcoat_normal`; a coat height map is dropped).
  A float graph of one texture channel and constants (`max`, `min`, `add`, `subtract`, `multiply`, `divide`, `clamp`,
  `invert`) folds into that channel's shape, clamp( gain · v + offset, low, high ), exactly. **Any other graph is run**:
  `MaterialXGraph.js` evaluates MaterialX 1.39's standard nodes point by point (maths, `mix` and the compositing
  blends, `remap` / `range` / `smoothstep`, HSV and luminance, conditionals and `switch`, channels, `place2d` /
  rotations, ramps, splits, checkerboard, Perlin / fractal / cell / Worley noise as `mx_noise.glsl` computes them —
  `tests/gpu/materialxNoise.test.js` holds them to three's TSL port on the GPU — images bilinear with their address
  modes, and the surface's position, normal, tangent and bitangent). Checked 2026-12-22 against MaterialX 1.39's own
  library as Blender ships it: each node it defines by a nodegraph (147 type forms) run both ways over random inputs
  agrees within 1e-5, every input default matches its nodedef (a form's own defaults by its nodedef id, `ids`), and
  the nodes it writes in GLSL are held to those lines by tests. Two were wrong: a conversion to boolean kept 3 for
  true, and the boolean `ifequal` forms started equal. The input is baked (`mtlxRead` decides;
  `mtlxKind` is what the readers fold exactly, and a graph that is that as written stays theirs). First
  `simplifyGraph` takes out what constants switch off (a mix by 0 or 1, constant tests, × 1, + 0): AMD's library
  carries scratch and dust layers at 0, and what is left may be a branch the readers fold, read as they would.
  **Over texture coordinates** (`mtlxBake`): one period of the placement they share where the graph repeats with it
  (an image graph: the images' size, the map placed as they were, its bytes the old copies'), else the unit uv square
  (a procedural 1024²; images their size × the placement's stretch), at most 2048² (`MTLX_BAKE_MAX`; a 4096² map is
  64 MB on the GPU — two AMD materials, Brass_Brushed and Granite, hit it). **Over the surface's position or frame**
  (`mtlxMeshMaterial`, `mtlxBakeMesh`): per geometry, into its first uv set, 1024² (a height 512²): each triangle
  drawn in uv, each texel the graph at the surface point there (the mesh's own space; `transform*` between spaces are
  read as that space and said once), texels past a chart's edge filled from inside it (4 rings); a copy of the material
  a geometry, at most 64 a material. A normal the graph computes (MuTracer's procedural bumps: `normalize` of a
  perturbed `normal`) is written in that texel's tangent frame as a normal map. Stored as sRGB for a colour, a
  scalar in all four channels (the engine reads roughness from G, metalness B, coat R, sheen roughness and specular
  intensity A), a normal map's graph as its texels, a height spread over the bytes (the spread goes into
  `bumpScale`); rows top first, `flipY` true. Bakes of 64k texels or more run in bands across a worker pool
  (`MaterialXBakeWorker`, `PBRTSceneBuilder.bakeGraphInWorkers`, images and meshes in shared memory, closed with the
  build); without shared memory they run on the page, a few rows between turns. Base colour, roughness, metalness,
  emission, normal, coat weight and roughness, sheen (fuzz) colour and specular colour take maps; a scalar the engine
  holds as one number (transmission, sheen weight…) takes the graph's mean over the unit square. Coverage
  (`geometry_opacity`, `opacity`, glTF's `alpha`) from a graph over texture coordinates is baked with the base colour
  into one map, colour in RGB and coverage in A (`mtlxCutout`): a cut-out (alphaTest ½) where 97 % of texels are 0 or
  1, else blended; per mesh not yet. A graph nothing takes is said once. Not baked: an image that cannot be read here, and nodes the evaluator does
  not run (`geompropvalue`, `hextiledimage`, `triplanarprojection`, `unifiednoise`, matrices); those fold as before and
  say what they drop. **Settings** (`USDScene.mtlxSettings`, `MaterialXEditor` in `usd/index.js`): a load asked to
  keep them (`keepMaterialX`: `readMaterials`, a document opened on its own) keeps its stage and reader, the read's
  scene and caches let go (`forgetRead`), with a builder of its own for the bakes, for as long as one of its materials
  lives (WeakMaps by material: a document's other materials are freed). A setting is a node graph's own input that the surface
  reaches (MaterialX.js carries `uiname` / `uifolder` / ranges as `displayName` / `displayGroup` / `customData`; an
  image's input bound to one is written in place, marked `customData.interface`, and set with it), else a named
  `constant` node (never a string or file). Setting one puts the value over the stage (`USDStage.override`, a session
  layer's opinion), reads the Material prim again (`buildSurface`), bakes for the geometry each material was first
  placed on (each per-mesh copy for its own geometry, so a setting can switch on a graph over the surface), and copies
  the result onto the same material object (`adoptMaterial`: uuid, name and the host's `userData` kept, the engine's own properties carried); a
  failed read puts the value back. Between edits the editor keeps its bake workers, the image pixels its bakes read and
  their shared copies, and lets them go 10 s after the last (`EDIT_KEEP_MS`; started again each time, the workers were
  0.13–0.3 s of a brick edit's 0.25–0.4, decoding the images again 70 ms of an AMD resin floor's 485). A `draft` edit
  bakes at half a side (`reader.mtlxDraft`), and the same value without it bakes in full. Materials are held weakly, a
  load that keeps settings does not merge alike materials (`builder.keepMaterials`), documents on their own are neither
  read from nor written to the scene-graph store, and `RayzeeRenderer.setMaterialXSetting` runs one edit and its
  material rebuild at a time, skipping one a newer value of its setting replaced before it started, then brings the
  light list's entries for the materials it changed up to date (`updateMaterialsEmissive`: the rebuild leaves that list
  alone). A colour baked per mesh leaves the surface's own material at the input's default under its weight
  (`mtlxMeshSettle`): what a mesh no copy is baked for takes (past 64, without uvs, curves). A cut-out's bake is named
  for both its graphs and reads its coverage images as data. An edit in Chrome,
  workers running: MuTracer's brick 0.16 s, a draft 0.06 s (a drag updates ~15 times a second); AMD's brass 0.05–0.1 s,
  most of it the material rebuild packing its three 1024² maps. Cost, in Chrome
  with the workers: AMD materials 0.12–0.5 s a material (Granite, two tilings,
  0.5 s); six of MuTracer's procedurals on spheres 3.0 s together. A
  roughness or metalness from another channel than the engine reads (green, blue) — an `extract` of a packed map, a
  UsdUVTexture's `outputs:r` — or with a shape is that channel copied into all three, shaped, texel for texel
  (`bakeChannel`); kept as a constant only where the pixels cannot be read. Against each AMD library material's graph
  evaluated texel by texel, roughness and metalness are off by 0.001 on average (were 0.15): 4 of 908 by more than
  0.05, two textures at different tilings or a file missing from the package. A `mix` of two surfaces is pbrt's mix material (`mixMaterials`): factors lerped, sheen,
  iridescence, anisotropy and subsurface from the side bringing more; driven by a texture, the colours and finish are
  baked by it (`bakeMaterialMix`) and the rest weighed by its mean. Blender (5.1) writes its Mix Shader as a `mix_bsdf`
  under a `surface`: a constant one weighs the lobes; one a texture drives at the top makes each side a material and
  mixes them so (`bsdfSurface`), deeper ones split evenly. A lobe's `roughness` is GGX α (`roughness_anisotropy`, which
  Blender writes under each lobe, gives r²): the engine's roughness is √α. `hsvadjust` on a constant is MaterialX's, in HSV, saturation
  kept within [0, 1] (it was three's HSL: (1, 0.5, 0.5) at half saturation is (1, 0.75, 0.75), not (0.875, 0.625, 0.625));
  on a texture it is baked, as MaterialX's graph computes it (a channel below 0 stored as 0). three's MaterialXLoader is not used: it reads `.mtlx` documents, translates only
  standard_surface / gltf_pbr / open_pbr (not Blender's BSDF graphs), and builds TSL materials the path tracer cannot run.
  **MaterialX documents** (`.mtlx`, `MaterialX.js`) are USD layers: `USDStage` turns one into USDA text laid out as
  OpenUSD's usdMtlx lays it out (`/MaterialX/Materials/<name>`, the surface shader beneath it, each node graph it reads
  beneath it too, document-level nodes in a `NodeGraphs` graph, every node a Shader of `ND_*` id) and parses that, so the
  reader above takes it unchanged and a USD scene can reference it. Its own XML reader (no DOMParser in Node or a
  worker). 1.37's shaderref / bindinput / parameter and 1.38's `channels` and swizzle are rewritten as MaterialX's
  upgrade rewrites them (extract, convert, combine); `fileprefix`, `colorspace` and tokens come from the nearest element
  that sets them. Includes (`xi:include`) are read by `USDStage.materialXIncludes` before the translation (nested, each
  file once, 8 deep at most) and their elements join the document's, an element it names itself kept, each with its
  include's folder before its file prefix. A node the document defines itself (a `nodedef` implemented by a node graph,
  through its `nodedef` or an `<implementation>`) is written as that graph's nodes in its own scope, named after it, the
  graph's inputs bound to the node's own or the definition's defaults (`expand`; a definition reached through itself is
  left out) — usdMtlx writes such a node as a Shader of its own id, which no reader here knows. As usdMtlx, the material's shader takes its values from the Material's own inputs (a USD scene
  overrides them there). An image's file and placement given through its graph's inputs are written as values: the
  reader reads those as values, not connections. ⚠️ A document-level `colorspace` is written onto each file input: usdMtlx keeps it only as layer data,
  which left a colour map in a `lin_rec709` document read as sRGB. Held to usdMtlx (OpenUSD 25.08, Blender 5.1's `pxr`,
  MaterialX 1.39.4) by `materialX.test.js`: six documents, every property of every material equal. usdMtlx crashes on
  a surface built inside a node graph; this reads it. A document on its own loads as `materialXPreview`'s root layer
  (`usd/index.js`): each material on a sphere, in a grid; `_mainModelPath` ranks a document below any model, so a
  model's MaterialX looks beside it never become the scene. `readMaterials` builds the same root layer and keeps only
  the spheres' materials, the scene untouched. USD materials are named for their Material prim. Ptex
  (`PxrPtexture`, `HwPtexTexture_1`; a `UsdUVTexture` naming a `.ptx`) becomes a named pbrt `ptex` texture with the
  exponent of the `PxrColorCorrect` it passes through (Moana: gamma 0.4545, so value^2.2), laid onto the pages as pbrt's
  are; a mesh bound to it is triangulated a Ptex face at a time (`ptexTriangulate`: a quad one face, any other polygon
  one a corner — its corner, the midpoints beside it and its centre, OpenSubdiv's sub-faces — numbered over every face,
  holes included), its normals the mesh's own or smooth over its shared points as before. Curves and points bound to it
  take their mean displayColor, where Moana bakes its Ptex, on an 8-bit grid so meshes share materials. A mesh whose Ptex
  file is not in the folder, or with no material or one reading a colour primvar, keeps the primvar's colours per vertex
  (`materialFor` → `colors`, `vertexColor` in the builder; one white material under them) when it has more than one and
  the scene counts at most `VERTEX_COLOR_TRIANGLES` (20M: a scene that spills drops vertex colours), else its mean. Cameras from apertures (vertical FOV; authored ones are the camera's `userData.aspect`:
  Blender writes the render size's shape there, Moana its 2.39:1), the RenderSettings the stage names (else the only one)
  as `sceneMetadata.render` (size, shape with `pixelAspectRatio`; its camera first, conformed by
  `aspectRatioConformPolicy`; renderer namespaces such as `ri:` are not read), an authored `clippingRange` as the clip start
  (camera rays begin that far in front, as in Cycles), an authored `fStop` and `focusDistance` as the camera's own depth
  of field (pbrt's `lensEffects`: radius focalLength / 2N; Moana's cameras author no f-stop and stay sharp),
  Rect/Disk/Sphere/Distant lights in the engine's
  units, and the first dome light that lights the scene as the environment: USD's lat-long centre faces +Z (OpenEXR), the
  engine's +X, so `environmentRotation` = 90° − the dome's yaw. A `DomeLight_1` stands on its `poleAxis` (by default the
  stage's up axis; `Z` turns DomeLight's +Y onto +Z). Light linking is ignored. Light units follow UsdLux: the
  radiance is intensity × 2^exposure, divided by the light's size when `normalize` is on (surface area; a distant light's
  π·sin²(angle / 2)), so a normalized distant light's intensity is the irradiance on a surface facing it. No 683: USD's
  nits are render units. Spots and distant lights aim down their prim's −Z. A sphere light's `radius` becomes the point
  light's radius (unless `treatAsPoint`; see Light radius in `CLAUDE.md`) and a distant light's `angle` (default 0.53°)
  its sun's width. With `enableColorTemperature` the light's `colorTemperature` (1000–10000 K, default 6500) becomes the
  engine's light temperature (`userData.temperature`, editable apart from the colour), UsdLux's blackbody of luminance 1
  times the colour: the engine's curve is within 0.005 of OpenUSD's `BlackbodyTemperatureAsRgb` from 2300 to 10000 K.
  Not on a dome light (its hue is not applied either). `Volume` prims become the engine's volumes
  ([VOLUMES.md](VOLUMES.md), "USD volumes").
- **Fallbacks are OpenUSD's** (`usdFallbacks.test.js`): every UsdLux light, the camera, each gprim, UsdPreviewSurface,
  UsdUVTexture and the MaterialX OpenPBR, Standard Surface and glTF PBR surfaces read bare must translate as with every
  input written at OpenUSD 25.08's fallback (UsdLux / UsdGeom schemas, the Sdr registry with MaterialX's library), also
  with each zero-fallback weight turned on (glass, subsurface, coat, sheen, thin film, the specular workflow). Found
  2026-11-08: a bare Capsule took a Cylinder's radius 1 and height 2 (OpenUSD: 0.5 and 1); UsdPreviewSurface's
  clearcoatRoughness was 0 (0.01) and, under useSpecularWorkflow, its specularColor three's white (0: no specular head
  on; Blender reads it so too); OpenPBR and Standard Surface glass with no transmission_color took the base colour's tint
  (their fallback is white, clear), a subsurface with no colour the base colour (0.8 / 1 of their own), and OpenPBR's
  subsurface_radius_scale was (1, 1, 1) (1, 0.5, 0.25). Glass tinted through its depth no longer also takes the base
  colour at its surface: under OpenPBR the base colour is the opaque substrate's (`mtlxTransmissionColor`). Kept on
  purpose: an unauthored clippingRange or aperture is no clip start or picture shape (the file asked for none); a
  texture whose file is missing leaves the surface its own input (0.18 grey) where OpenUSD would use the texture node's
  fallback (black); `wrapS`/`wrapT` `useMetadata` reads as repeat (Storm: black past the edge without file metadata);
  an authored specularColor is a tint on the IOR's reflectance, as Blender and three read it (the spec: the reflectance
  itself).
- **Parts** (`listUSDParts`): past `USD_ELEMENT_PROMPT_BYTES` (1 GB of layers) the importer throws `ARCHIVE_NEEDS_ELEMENT` with
  the prims under the root's top prims that bring in sibling directories (Moana's 20 `elements/<name>`). `elementFilter`
  leaves out only the unchosen siblings, so `usd/materials/` comes along; references into them are counted, not warned.
- **Budgets** (`USDSceneReader.fit`): a counting pass first (no positions decoded) prices meshes, curves and placements —
  a copy costs one placement per distinct relative transform among its template's shapes, as the builder places the
  shapes at one transform by one shared matrix list (one TLAS entry a copy, see Grouped placements in `CLAUDE.md`). Past the budgets, curve
  sets and point instancers are thinned by `fill()`: small sets kept whole, the rest sharing what is left (fronds stay,
  grass and ground cover thin), each pick a fixed hash under a quota, so loads repeat and never overshoot. Meshes are never
  thinned: past the triangle budget on their own, what is read last is cut. The note lands in `ISSUE_CODES.SCENE_MEMORY_BUDGET`
  and the app's "Loaded" toast. A mesh read again under another prim of one part (same specs) shares its geometry
  (`geometryKey`, kept whole by the builder); curves without normals are one ribbon. ⚠️ Before the counting pass the
  budget went first come, first served, and selecting every part dropped all after the first four whole.
- **Measured** (Moana USD v2.1, whole island): 61.6M mesh triangles, 49M of curves, 39.9M copies (50.99M placements and
  TLAS entries before grouping; the counts below are from then, when a copy cost one placement per shape). 45M / 6M: a
  quarter of the meshes cut, no curves. 60M / 8M: 1.1M of mesh cut. 80M / 8M: everything, 36 % of curves,
  13 % of scattered copies — in Chrome with memory spill, 2 min 50 s to the first frame, 10.8 GB, renders the hero shot.
  **All of it** (2026-10-08, 120M / 60M, memory spill): 111.6M triangles, 51.0M placements → 39.9M entries → 10M copy
  clusters; Chrome on a 24 GB M-series loads it in 304 s (tab peak ~13 GB, GPU buffers 13.1 GB, GPU process ~16 GB) and
  renders the hero shot, swapping ~25 GB beside the other apps open. Node with a disk-backed storage: same, ~5 min.
  With the after-load spill, paced uploads and the bit-trail placeholder (same day): 265–270 s, tab peak ~12 GB and
  3.6 GB at rest, GPU buffers 12.7 GB, GPU process ~14 GB (13.5 GB at rest).
  With no flag (`memorySpill: 'auto'`, 2026-10-09) it spills on its own: 279 s on a production build, sky 7154 wide.
  Through the app (File → Open Folder, all parts): ~5 fps at 512² afterwards. ⚠️ The outliner drew a row per shape
  (1.36M DOM nodes, ~1 fps): it now mounts children 200 at a time. Chrome's `usedJSHeapSize` (5.4 GB here) counts the
  engine's ArrayBuffers too — matrix lists, table, TLAS, order maps, sky — not only JS objects.
- **Subdivision surfaces are drawn as their cages**, as usdview shows them at its default complexity: `subdivisionScheme`
  is not read. Moana authors `catmullClark` on every mesh (all quads; 13,667 meshes and 8.7M faces in isCoral alone), and
  one level is 4× the triangles of a scene already at 111.6M. pbrt's `LoopSubdivision.js` does Loop only; Catmull–Clark
  would also need face-varying uvs, Ptex faces and creases carried through.

## Lights from Blender's glTF exporter
glTF lights are photometric: point and spot in candela, sun in lux. Blender's exporter multiplies its watts by 683
(lumens per watt), and the loader takes that out again (`AssetLoader.processModelObjects`), as Blender's own importer
does. A small point, spot or sun then matches Cycles to render noise (Blender 5.1.1, 2026-10-12: floor under the lamp
within 0.25 %). What the export loses before the engine sees it:
- **Area lamps** are dropped: `__filter_lights_punctual` rejects `AREA` and `HEMI`, since glTF has no area light, and
  the node arrives as an empty. Use an emissive mesh, which exports, or export USD: Blender writes them as `RectLight` /
  `DiskLight`, and their brightness matches Cycles (2026-10-12: 0.9999, 1.0001; before Blender 5.2 their colour has the
  6500 K tint below). Blender's USD has quirks of its own: a sun is written
  at a quarter of its strength (`energy / 4`, "approximately matches Karma" in its source, so it renders at a quarter)
  and half its angle (both still so in Blender 5.3 and `main`), and before 5.2 every light is flagged as using a 6500 K
  colour temperature, which the reader applies as UsdLux says: against Cycles, red +4 %, green −2 %, blue +4 %.
- **Sun strength**: Blender 5.1.1 writes every sun at 683 lux whatever its energy (a sun of 3 W/m² renders at a third).
  The exporter's sun branch reads the light's Emission node Strength (1.0) and ignores `light.energy`. Fixed upstream in
  glTF-Blender-IO `850fb92e` (2026-07-05), which multiplies the two; it ships in Blender 5.3 (5.2.2 LTS still has the
  bug), and also multiplies a point, spot or area light's Light Falloff strength by its energy. Before 5.3: set the energy to 1
  and put the value in the Emission Strength — Cycles renders it the same, and Rayzee then matches Cycles exactly. The
  file cannot show the bug: 683 lux is also what an honest 1 W/m² sun exports as.
- **Light radius and sun angle**: glTF point and spot lights are points and its sun has no angle, so soft shadows are
  lost. A light's extras carry only custom properties, never `shadow_soft_size` or `angle`. Brightness moves too: Cycles
  lights from a disc of the light's radius facing the shaded point, so on its axis it is d² / (d² + r²) of a point —
  0.94 for a 0.5 m light 2 m away, which Rayzee renders 6 % brighter. Blender's USD export carries both, and they are read.
- **COMPAT / RAW lighting modes** write Blender's watts instead of candela and lux (COMPAT divides a point's by 4π, RAW
  writes the energy as it is), and nothing else in the file differs from SPEC. The loader assumes SPEC, Blender's
  default and what its own importer assumes.

## Blender scenes made for Cycles
Measured on Blender's Barbershop interior (2026-10-12): its own USD export, opened back in Blender, renders almost black
in Cycles, so these losses happen before the engine reads the file.
- **Lamps set by nodes**: ten of its fifteen lamps take their strength from a Light Falloff node (150–500) and their
  colour from the Emission node, with the lamp's own power left at 1 or 0.79 W. The USD exporter writes the lamp's power
  only, so they arrive 100–500× dim and white; the glTF exporter reads a Light Falloff strength and the Emission colour,
  but drops area lamps. Linear falloff and the node's Smooth have no equivalent anywhere.
- **Materials without Principled BSDF**: by default both exporters convert Principled BSDF only. Its 263 materials are
  Diffuse, Glossy and Mix Shader networks and node groups: 124 arrive with no surface (shaded grey), the rest with a
  colour and roughness, no metal, glass, emission or alpha. The USD exporter's **MaterialX Network** option (off by
  default) writes 245 of 246, but lossily: Glossy becomes a conductor, a Mix Shader driven by a Fresnel / Layer Weight
  chain gets a constant (0.5–1) in place of it, Transparent becomes a diffuse with the surface's opacity 0, and colour
  networks of ramps, noise and Pointiness are dropped or become nodes not read here. Read literally (as the engine does)
  the chairs come out half metal; reading "diffuse + uncoloured conductor" as a dielectric gloss was tried and barely
  helped, since the colours are what is lost. Converting such materials to Principled BSDF before export (OpenPBR then
  maps one to one) is the route: a Principled test scene through MaterialX matches Cycles, Mapping rotation included.
  Why, in Blender's MaterialX writer (`node_shader_*.cc`, unchanged in 5.2, 5.3 and `main` as of 2026-10-12): a Mix
  node's blend type is ignored (`TODO: Apply data->blend_type`, so Overlay / Multiply / Add are a plain mix), a Color
  Ramp writes nothing (`TODO: Implement`), an Attribute node (colour attributes) writes its default, Geometry has no
  Pointiness, Fresnel writes its IOR as the factor and Layer Weight its Blend input. The Barbershop's red chairs and
  orange sofa (a ramp over Pointiness) and green walls (colour attribute `Col`) are lost that way.
- **Volume-only objects**: a fog box (`ENV-Fog`, volume shader, no surface) arrives as a solid box around the room.
- **Curve objects**: the USD exporter writes a Curve or Text object as BasisCurves of width 2 × the point radius (2.0),
  whatever its bevel: a 6 mm wire and a ceiling rim swept with a bevel object became 2 m ribbons across the ceiling, as
  USD says (Blender's own re-import shows nothing, since a curve without bevel does not render). Turning Curves off in
  the export drops them. Convert them to meshes before export (Object → Convert → Mesh): the shapes then match Blender's
  to the millimetre.
- **Clip start**: its camera stands behind the back wall with a clip start of 1.1 m. The engine honours it (see USD
  above, and glTF `znear`); before 2026-10-12 it ignored it and rendered the wall.

