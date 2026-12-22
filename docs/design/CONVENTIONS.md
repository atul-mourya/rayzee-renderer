# Conventions

How the code is laid out and kept tidy: the rules the October 2026 cleanup set, how a cleanup is run, what was done
and what was left on purpose, and a log of the checks since. `/maintainer` (`.claude/skills/maintainer/`) audits the
code against this page; `node .claude/skills/maintainer/check.mjs` runs the part a script can check.

A rule changes here and in `check.mjs` together, and only once the maintainer of the repository agrees.

## Why

By October 2026 the engine worked but was hard to find one's way in: `Processor/` held 81 unrelated files,
`managers/` and `utils/` were grab bags, the core/viewer line existed only in an import test, four files passed
3,000 lines (`RayzeeRenderer.js` 4,495, `SceneProcessor.js` 4,523, the app's `store.js` 3,185, `ShadeKernel.js`),
`utils.js` held 29 helpers of which 12 were used only by their own tests, `rayzee/README.md` was 2,075 lines,
`CLAUDE.md` was near its 150k-character limit, and tests sat in folders the source no longer had.

## The rules

Each rule says how it is checked: a **test** fails the build, **check** is `check.mjs`, **review** is a person (or
`/maintainer`) reading the change.

### 1. Three layers

The **renderer core** (`RayzeeRenderer`, `rayzee/core`), the **add-ons** (`rayzee/addons/*`) and the **viewer**
(`PathTracerApp extends RayzeeRenderer`). Each uses only the layers below it. Detail: `CORE_AND_ADDONS.md`.

- The core imports nothing from `viewer/` or `addons/`; whatever only the full entry reaches lives in `viewer/`,
  whatever only an add-on reaches in that add-on's folder. *Test:* `tests/unit/core/coreBoundary.test.js`.
- A core method that needs viewer behaviour gets a hook (the "Hooks" list at the end of `RayzeeRenderer.js`), never a
  `this.denoisingManager?.` call. *Review.*
- An add-on is installed through a setter (`setProceduralSky`, `setArchiveImporter`, `setColorManagement`,
  `setStorageOpener`, `registerIntegrator`, `registerFormat`); asked for without it, the core records
  `capability.missing`. *Review.*
- Pipeline signals name no capability (`pipeline:historyReset`, `pipeline:lightingChanged`); extra path-tracer outputs
  are asked for (`requestOutput`); a new integrator plugs into the integrator hooks, never `if ( bidirectional )` in
  `PathTracer.js`. *Review.*
- Per-renderer shader resources ride in the kernel's build context (`shaders/SceneResources.js`), never module
  variables. *Review;* `bench:node -- --core` catches a leak between renderers.
- Each layer declares its own settings (`settings.define`) and keeps its own defaults beside its code;
  `ENGINE_DEFAULTS` is exactly the core's settings table. *Test:* `engineDefaults.test.js`.

### 2. Folders

- `rayzee/src` is one folder a job, lowercase: `pipeline/ pathtracer/ shaders/ (kernels/) scene/ bvh/ lights/
  materials/ environment/ loaders/ memory/ output/ color/ storage/ node/ addons/ viewer/`. No catch-alls (`utils/`,
  `helpers/`, `managers/`, `misc/`, `common/`). *Check.*
- The root holds only the entries and the public API: `index.js`, `core.js`, `RayzeeRenderer.js`, `RenderSettings.js`,
  `EngineDefaults.js`, `EngineEvents.js`, `EngineIssues.js`, `AssetConfig.js`, `Platform.js`, `HeadlessCanvas.js`,
  `Logger.js`, `Portable.js`, `Version.js`. A new root file is asked about first. *Check.*
- An add-on is one folder, `addons/<name>/`, its entry `index.js` beside its code (`formats.js` is one file). Folder
  names match the published path (`physical-sky`). *Test* (coreBoundary) and *check.*
- `viewer/` has a subfolder a job: `camera/ overlays/ animation/ denoise/ picture/ lights/`.
- A worker sits in the folder of the job that starts it (`bvh/BVHWorker.js`). *Review.*

### 3. Files

- Modules are PascalCase (`SceneLoading.js`); entries and folders lowercase (`index.js`, `core.js`). *Check.*
- **A new file must earn its place.** Code goes into the file that already owns it. A new file is right only when
  several files share it and it cannot live in one of them (it runs in a worker, or must not pull shader code into a
  manager). One file per concern, inside an existing folder. *Review* (`check.mjs --since` lists new files).
- No grab-bag files (`utils.js`, `helpers.js`). A helper lives with the code that uses it. *Check* (folders) and
  *review* (files).
- A generated file is written whole by its generator (`shaders/DFGTable.js` by `npm run bench:lut`), never pasted.
- A case-only rename needs `git rm --cached` of the old name: macOS hides it. *Check.*
- Engine code on the page logs through `createLogger( namespace )`, never `console` itself: the level, the namespace
  filter and a host's `Logger.setSink` see only what goes through it. Workers and the pipeline's explicit print helpers
  (`logStats`, `logInfo`) print directly. *Test:* `logger.test.js` (any `console.` or `console[` outside those).

### 4. Big files

A class that grows past what one person can read is split **by job**, not by size:

- Its methods move to the folder of their job as functions taking the owner first (`app`, `processor`), and every
  public method stays on the class as a one-line call with its documentation, so the API and subclass overrides do
  not change. The examples: `loaders/SceneLoading.js`, `scene/SceneEdits.js`, `output/Pictures.js` (from
  `RayzeeRenderer`); `scene/SceneRefit.js`, `memory/SceneSpill.js`, `storage/BLASCache.js`,
  `materials/TextureCreator.js` (from `SceneProcessor`).
- New code of one of those jobs goes into that file, not back onto the class. *Review.*
- Compute kernels live in `shaders/kernels/`, never inline in `PathTracer.js`. *Review.*
- `check.mjs` lists files over 2,000 lines and their growth since the last audit; a split is decided with the
  maintainer, not done because a number was passed.

### 5. Exports and dead code

- Export only what another file imports. A name used only in its own file is not exported; a name used nowhere is
  deleted. *Check.*
- A helper used only by its own test is dead code: it goes, with its test. *Check* (as a watch item: some test seams
  are deliberate).
- What `index.js`, `core.js`, an add-on entry, `rayzee/node` or `rayzee/encoders` exports is public API: removing it
  is a breaking change.

### 6. Tests

- `tests/unit/` mirrors `rayzee/src`: a test sits in the folder of the module it exercises (`core/` for the root
  files, `addons/<name>/`, `viewer/<job>/`); `app/` and `bench/` hold tests of those. `tests/gpu/` runs on Dawn.
  *Check.*
- Tests import the engine through `@/core/…`, never a relative path into `rayzee/src`. *Check.*

### 7. The app

- `app/src/store/`: one file a store (`ui.js` keeps the general store with its three small siblings), re-exported by
  `index.js`, so every `@/store` import is unchanged. *Check.*
- `lib/` is engine integration and helpers (no `utils/` folder); `services/` the outside catalogues; hooks are
  `useX.js` (`use-toast.js` keeps the UI kit's name); components PascalCase, the UI kit's `components/ui/` its own
  kebab-case. *Check.*
- Controls are few and in plain words; expert knobs stay in the engine API.

### 8. Docs

- `CLAUDE.md` holds rules, traps (⚠️) and short summaries, under 150k characters. Long notes, measurements and history
  go to `docs/design/<TOPIC>.md`, with a one-paragraph summary, every ⚠️ and a link left behind. *Check* (warns past
  135k).
- `docs/guide/` is for people using the engine; a public API change updates it. `docs/design/` is how it works inside.
- `docs/app/` is for people using the app, in the UI's own labels; a control added, renamed or removed updates it.
  `docs/` is a docsify site, shipped with the app at `docs/` (its Help menu): a new page goes in `docs/_sidebar.md`.
  `docs/internal/`, `TODO.md` and `ROADMAP.md` never ship (`siteFiles()`, `scripts/check-docs.mjs`). *Check:*
  `npm run docs:check`.
- `rayzee/README.md` is the npm page: install, a quick start, links. `bench/README.md` is a how-to; its detail is
  `docs/design/BENCH.md`. *Check* (length).
- `.github/copilot-instructions.md` repeats only the easiest rules to break, and where it disagrees `CLAUDE.md` is
  right. A rule changed in `CLAUDE.md` is changed there, in `CONTRIBUTING.md` and in `.claude/agents/` too. *Review.*
- A doc that names a file names one that exists. *Check.*

### 9. Comments

Short, and only where the reason is not obvious: a hidden constraint, a workaround, a trap. Measurements, root-cause
stories and "added for X" go in the commit message. Public API keeps its documentation; a table of values (sampler
dimensions) is fine. *Check* lists added comment blocks of 5+ lines for review.

### 10. Commits and releases

- Conventional commits; `refactor:` changes no behaviour and releases nothing, so a cleanup is typed `refactor:`,
  `docs:`, `test:` or `chore:` — a `fix:` releases a patch. *Check* (types).
- Breaking (`!` or the footer) only for a public API change, never for a look. *Check* lists them for review.
- Nothing is committed or pushed without the maintainer's say: a push to `main` is a release.

## How a cleanup is run

1. **Plan first, as one page:** the full map (every file, old path → new path), built from the import graph, not
   from memory; the open questions listed with a recommendation each; the open branches it will collide with.
2. **One step a commit, moves apart from edits.** A move commit changes paths and import lines only. Moves are
   scripted (the import graph or the syntax tree: acorn and magic-string), never by hand; `this` → `app` is the only
   change a moved method's body gets.
3. **Prove nothing changed:** lint; `build:engine` (every entry) and `build:app`; `npm test`; `bench:node -- --core`
   identical line for line to the run before; every kernel's WGSL byte-identical where kernels moved;
   `bench:examples`; `dist/` within bytes; the app in Chrome (load, render, denoise, export).
4. **Known traps:** a moved file's relative `import( './x' )` must be rewritten too (builds catch it, tests do not); a
   path rewrite can double a segment (`addons/addons/`) — grep after every move; case-only renames on macOS; the dev
   server keeps a deleted module's transform cached — touch its importers; every named import must still be exported
   by its target.
5. **Review the whole branch before merging**, and fold the review's findings into the same series.

## History

| Date | Step | Commits | Release |
|---|---|---|---|
| 2026-10-03/04 | Core, add-ons and viewer split; outputs on request; per-renderer shader resources; formats add-on | `4f796b02`, `6461bc0c`, `66bfad98`, `35bd9564`, `30f91a88`, `c6c726c9` … | 9.5.0 |
| 2026-10-04 | Docs pass: every tracked `.md` audited, copilot-instructions cut to rules and a pointer | `dd507731`..`f1cce4ce` | 9.5.0 |
| 2026-10-05 | Defaults: `ENGINE_DEFAULTS` is the settings table, each piece keeps its own, render profiles gone | `9b6a66d2`, `15333696` | 11.0.0 |
| 2026-10-25 | Round 1: app leftovers out; `rayzee/src` regrouped by job (209 of 229 files); tests moved to match; `RayzeeRenderer`, `SceneProcessor` and the app store split by job; `utils.js` dissolved; review follow-ups | `d47c3990`, `d775d020`, `e3bd1b7c`, `1115c970`, `ee52a3a3`, `887bdca5`, `e0ca675c`, `c8dacc2e` | 11.15.0 |
| 2026-10-26 | Round 2: DFG table generated; 13 dead exports gone, 54 un-exported; `.gitignore` 159 → 55 lines; each add-on in its own folder; README split into `docs/guide/`; one naming rule; `SceneProcessor`'s caches and textures with their owners | `d3b47bcb`, `db5d7afc`, `ec2b8ee1`, `ca114a22` | 11.15.1 |
| 2026-10-26 | Round 3: inline kernels into `shaders/kernels/`; `CLAUDE.md` 140k → 109k; bench README a how-to; remaining tests laid out like the source | `3a02f4a9`, `459931ea`, `25547379`, `afb5616d`, `350f47ac` | 11.15.1 |

### Left on purpose

- `ShadeKernel.js` stays whole: one `Fn` whose parts share locals (passing them between `Fn`s has cost Shade 1–2 %
  where measured).
- The bidirectional branches stay in Shade (about 80 sites: a Shade fork or dozens of hooks), and the spill
  orchestration in `SceneProcessor` (hooks in its three hardest build functions for ~6 KB).
- The app tidy (round 3's step E) was proposed and not done.
- `docs/TODO.md` is tracked (`a274353d`): ignored, a hundred old branches would have overwritten or deleted it.

## Accepted exceptions

Items `check.mjs` would report that were looked at and kept, one a line, exactly as the script prints them.

```accepted
```

## Audit log

The next audit starts at the last row's end commit.

| Date | Range | Result | Fixed in |
|---|---|---|---|
| 2026-10-26 | the cleanup itself | rounds 1–3 | `350f47ac` |
| 2026-11-08 | `350f47ac..1bfc9b42` (118 commits) | Layout, layers and splits held. Drift: `copilot-instructions.md` still called a pixel change breaking; `CLAUDE.md` 109k → 124k, "Materials and shading" doubled; 42 added comment blocks of 5+ lines, 16 of them stories or measurements; `fogDensityAt`, `uvTangentOf` exported for their own file only. Open: 4 dead paths in `docs/TODO.md` (the user's list); "Memory Management" and "Denoising" in `CLAUDE.md` grew ~2k each. Older: 7 exports only tests use; `tests/unit/core/constants.test.js` tests the app | `7f087412`, `6f47328b`, `fea299d6` |
| 2026-11-08 | `1bfc9b42..7881dcac` (18 commits) | Layers, ownership, splits, exports and comments held; new files earn their place. One drift caught before commit: a measurement in a new `CLAUDE.md` ⚠️ (denoiser lean-back), moved to `NRD_DENOISER.md`. Older, still open: the 4 dead paths in `docs/TODO.md` (the user's list), 7 exports only tests use, `constants.test.js` | `7881dcac` |
| 2026-11-08 | `7881dcac..f777a1ae` (2 commits) | Held: no engine code changed; the one new file (`bench/load/page.js`, the browser side of `bench:load`) earns its place, as `processTreeRSS` moving to `bench/runner/browser.js` for its second user does; comments short; `CLAUDE.md` +1 line. `check.mjs` reads neither uncommitted work nor `bench/load` and `bench/runner`, so those were read by hand. Older, still open: the 4 dead paths in `docs/TODO.md` (the user's list), 7 exports only tests use, `constants.test.js` | — |
| 2026-11-10 | `e8559826..e4523768` (1 commit) | Gate for the AI panel cleanup, app only. Held: no engine code; the removed overlay pieces left no users and nothing new is exported; added comments one line each; the store test stays beside its store; `CLAUDE.md` +2 lines (the picture shown is the picture edited). `check.mjs` reads no uncommitted work, so the diff was read by hand. Older, still open: the 4 dead paths in `docs/TODO.md` (the user's list), 7 exports only tests use, `constants.test.js` | — |
| 2026-11-10 | `e4523768..78b9f120` (16 commits) | Gate for the load work (Draco, Gemini, EXR workers, GPU picking, sliced glTF read, Outliner rows, in-place BLAS and .glb read). Drift caught before commit: `permuteRecords` exported for its own file only, un-exported; a measurement in an Outliner comment, moved to the commit message. Held: no viewer names in core files; the new files earn their place (`EXRWorker.js` a worker, `EXRDecode.js` shared by three users, `GPUPick.js` a kernel kept out of `InteractionManager`, `outlinerRows.js` because a component file may export only components); the new 5+ line comments are API documentation; `CLAUDE.md` +6 lines of rules and traps. Older, still open: the 4 dead paths in `docs/TODO.md` (the user's list), 7 exports only tests use, `constants.test.js` | `cc496404`, `78b9f120` |
| 2026-11-10 | `adc0c282..516d88a2` (3 commits) | Gate for the load-smoothness round (animation binding, sliced large-mesh fill, one 30 ms slicer). Held: no viewer names in core files; `nextTask` exported for three files that use it; the one new file (`tests/unit/viewer/animation/animationBinding.test.js`) earns its place, the existing animation test mocking three whole; comments one line each, a measurement in one caught before commit; `CLAUDE.md` +1 line. Older, still open: the 4 dead paths in `docs/TODO.md` (the user's list), 7 exports only tests use, `constants.test.js` | — |
| 2026-11-10 | `f1c22fea..dd78d2bb` (5 commits) | Gate for the Moana crash round (NormalDepth's background compile, kernels built once, live OIDN gated on the kernels, TLAS into the store's chunks, the session thumbnail). Held: no viewer names in core files (`RenderStage.compiling` and `pipeline.compileWait()` are generic, NormalDepth the viewer's user); the one new file (`tests/unit/viewer/denoise/normalDepth.test.js`) sits beside its code; a measurement in the thumbnail comment caught before commit; `CLAUDE.md` +3 lines (a rule and its trap). `check.mjs` reads no uncommitted work, so the diff was read by hand. Older, still open: the 4 dead paths in `docs/TODO.md` (the user's list), 7 exports only tests use, `constants.test.js` | — |
| 2026-11-10 | `652ca535..34d945b6` (2 commits) | Gate for the compact layout port (curve workers; packed corners, 4-wide object trees, 32 B copy records) from feat/island-geometry-and-ptex. Drift caught before commit: `COMPACT_ROTATION_BITS` and `LEAF_SLOT_BITS` exported for their own files only, un-exported; four "POC" labels and a Moana measurement in comments, moved to docs and the commit message. Held: no viewer names in core files (the one viewer change is GPU picking's rebuild key); the new files earn their place (`TriangleClusters.js` and `WideBVH.js` each own one layout, `CurveWorker.js` a worker); the long new comments are API documentation and layout tables; `CLAUDE.md` +7 lines of rules and traps, the measurements in `PATH_TRACER_SHADER_ARCHITECTURE.md`; the guide's `memorySpill` row says what a large scene loses. `unpackCopyRecord` is used only by tests, as the CPU twin of the shader's decode. Older, still open: the 4 dead paths in `docs/TODO.md` (the user's list), 7 exports only tests use, `constants.test.js` | — |
| 2026-11-10 | `a8ad200a..b64ac31c` (1 commit) | Gate for the compact layout's passes across workers. Held: the three new files earn their place (`CompactLayout.js` owns the compact build and its later writes, moved out of `PathTracerStage.js`, 2,707 → 2,078 lines; `CompactWorker.js` a worker beside the code that starts it; `CompactJobs.js` the worker-safe runner both share); the job functions sit with the layouts they build; two comments with measurements reworded before commit; `CLAUDE.md` +3 lines (two traps). `stage.compactJobSize` is a test seam beside `bufferPartBytes`. Older, still open: the 4 dead paths in `docs/TODO.md` (the user's list), 8 exports only tests use (now with `unpackCopyRecord`, the shader decode's CPU twin), `constants.test.js` | — |
| 2026-11-11 | `dd305a54..55bb17bd` (1 commit) | Gate for copy grouping in TLAS workers. Held: no new file (the worker's job sits in `TLASWorker.js` beside its other one; `splitIntoRuns` exported from `InstanceTable.js` for that worker); no viewer names in core files; the one long new comment is API documentation; no `CLAUDE.md` change (the design note took one sentence). Older, still open: the 4 dead paths in `docs/TODO.md` (the user's list), 8 exports only tests use, `constants.test.js` | — |
| 2026-11-11 | `1f605fe7..4c42ef1b` (1 commit) | Gate for the WebAssembly BVH build. Held: no viewer names in core files; the one new module (`bvh/BVHCoreWasm.js`) is generated whole by `npm run build:wasm`, as `DFGTable.js` is; the Rust source sits in `rayzee/wasm/bvh` beside the package's `src/`, outside its published files; the new comments are the record layouts and the NaN/±0 rules the two builds must share; `CLAUDE.md` +4 lines (a command, a rule and its trap). Watch: `BVHBuilder.js` passed 2,000 lines (1,753 → 2,009), the core's glue being the builder's own job. Older, still open: the 4 dead paths in `docs/TODO.md` (the user's list), 8 exports only tests use, `constants.test.js` | — |
| 2026-11-11 | `a8185dbe..04f857f4` (3 commits) | Gate for the plain-array triangle fill, the streamed large-mesh wait and the Ptex port. Drift caught before commit: `DEFAULT_PTEX_MEMORY` exported for its own file only, un-exported; a Moana count in a comment, made general. Held: no viewer names in core files; the new files (`Ptex.js` the format reader, `PtexWorker.js` a worker beside the code that starts it, the test and its fixture) earn their place; `CLAUDE.md` +6 lines (the Ptex rule and its trap). Watch: `PBRTSceneBuilder.js` 3,207 → 3,678 and `USDScene.js` 2,817 → 3,001 lines (Ptex planning and triangulation), `GeometryExtractor.js` past 2,000 (2,051); `decodePtexFaces` used only by tests, the CPU decode they check. Older, still open: the 4 dead paths in `docs/TODO.md` (the user's list), 8 exports only tests use, `constants.test.js` | — |
| 2026-11-11 | `90b223bd..78cab2ff` (1 commit) | Gate for reinsertion off by default. Held: no new file, no new export; the option stays (`setReinsertionConfig`), so no public API change; `CLAUDE.md` changed in place (pitfall 5 and the `BVHWorker` line say reinsertion is off), 0 lines added. Older, still open: the 4 dead paths in `docs/TODO.md` (the user's list), 9 exports only tests use, `constants.test.js` | — |
| 2026-11-11 | `81937a77..a76a4289` (2 commits) | Gate for the compact-load kernel guard and the reinsertion revert. Held: no new file or export; the guard's comment says why (the corners arrive after the triangle buffers), the revert drops the optimizer's wrong figure from its comment and puts the measurement in the commit; `CLAUDE.md` back as before 78cab2ff. Older, still open: the 4 dead paths in `docs/TODO.md` (the user's list), 9 exports only tests use, `constants.test.js` | — |
| 2026-11-11 | `3b063d3c..cdbd4a72` (1 commit) | Gate for the compact-layout job retry. Held: one new file, the unit test beside the pathtracer's others; `mapJobs` exported for it, the retry's only seam; the comments say why (one fewer at once, the last lane waits for the collector). Older, still open: the 4 dead paths in `docs/TODO.md` (the user's list), 9 exports only tests use, `constants.test.js` | — |
| 2026-11-11 | `d0865976..0f74e1a2` (4 commits) | Gate for the lint ignore, the WebAssembly freshness test, the quickselect fix and reinsertion/flatten in the core. Held: no viewer names in core files; the new Rust module (`rayzee/wasm/bvh/src/tree.rs`) and the two tests earn their place (the flat tests need the real `ReinsertionOptimizer`, which `bvhBuilder.test.js` mocks); `crateSourceHash` lives in the generator rather than a file of its own; the 5-line comments are JSDoc; `CLAUDE.md` rule rewritten in place (+1 line). Older, still open: the 4 dead paths in `docs/TODO.md` (the user's list), 9 exports only tests use, `constants.test.js` | — |
| 2026-11-11 | `170f3df6..4384e1ee` (2 commits) | Gate for reading PLY face ids only in Ptex scenes and the run-limited material patch. Held: no new file or export; `PBRT_BUILD_REVISION` kept (same graphs), the tripwire's code hash recorded; `TRIANGLE_UPLOAD_GAP` beside the other upload constant; comments one line each. Older, still open: the 4 dead paths in `docs/TODO.md` (the user's list), 9 exports only tests use, `constants.test.js` | — |
| 2026-11-11 | `14b9c5f5..f2ba93a6` (5 commits) | Gate for the TODO follow-ups, the split BLAS's record move, `bench:ab --model`, its log and the texture hand-over. One RULE found and fixed before the commit: `takeImage` exported for no other file (un-exported). Held: no new file; `moveToPieces`' 5-line comment is its JSDoc; the worker's copy of a handed-over image says why it stays (a few texels moved a level without it); `CLAUDE.md` +1 trap (the copy and the thumbnail stay in the worker) and the `bench:ab --model` line, the bench docs updated with it. Watch: `TextureCreator.js` 2,582 → 2,666 lines. Older, still open: the 4 dead paths in `docs/TODO.md` (the user's list), 9 exports only tests use, `constants.test.js` | — |
| 2026-11-11 | `19230e06..2ca6772d` (2 commits) | Gate for the watercolor TODO notes and releasing the old scene before a replace load parses. Held: the release lives in `loaders/SceneLoading.js` (a function there, no new renderer method), the processor and the stage each drop their own references; one new test file, beside the scene's others; `CLAUDE.md` +5 lines (a trap: a new CPU reference to scene data goes in both releases), `docs/guide/scenes.md` says what the edit calls return during a load. Older, still open: the 4 dead paths in `docs/TODO.md` (the user's list), 9 exports only tests use, `constants.test.js` | — |
| 2026-11-12 | `39bd2070..a384be5a` (12 commits) | Gate for the 11-12 night (island copy phases, sky narrowing, session thumbnail, zipped images and USD past Chrome's Blob limit, pbrt bake workers, USD composition, the compile wait, the display fallback and the bench's denoise read) and the BLAS pool's copies while the build spills and its out-of-memory retry. Drift caught before the commit: `bake()` in `PBRTTextureBake.js` left exported for its test alone (removed; its docs moved to `planBake` / `bakeRows` / `bakeResult`, the test builds its own); `CLAUDE.md` +5 traps the work had only in its report (`startCompile`, pictures read one at a time, the streaming build's copies, the 500 MB Blob limit, bake workers keeping what they are sent). Held: no viewer names in core files; one new source file, `pbrt/BakeWorker.js`, a worker beside the builder that starts it; one new test file, beside the scene's others; every new export imported elsewhere (`isOutOfMemory` now shared with `CompactLayout`); the new 5+-line comments are JSDoc (the worker's protocol, `startCompile()`, the bake functions); `startCompile()` is an optional stage hook documented in `docs/guide/api.md`, not breaking. Checked: lint, unit 3,464 (and at each commit of the series), GPU 323, `bench:node -- --core` 54 of 54 against Chrome and the core byte-identical. Watch: `PBRTSceneBuilder.js` 3,678 → 3,774 lines. Older, still open: 9 exports only tests use, `constants.test.js` | — |
| 2026-11-13 | `a384be5a..632e2bcf` (1 commit besides the last log and the 12.7.0 release) | Gate for the live site's cross-origin isolation (service worker). Drift caught before the commit: `CLAUDE.md` named `public/isolation-sw.js` (no such path from the root; now `app/public/isolation-sw.js`). Held: two new files earn their place — the service worker must be a file of its own served at the site root, and `lib/crossOriginIsolation.js` is one job the entry calls (tested alone; `main.jsx` imports the whole app); its one export is imported by `main.jsx`; the test sits in `tests/unit/app/`; comments say why (no feature test for a COEP value, why not `require-corp`); `CLAUDE.md` +4 lines (129.3k), `docs/guide/getting-started.md` says what isolation buys a host and how; no public API change. Checked: lint, unit 3,472. Older, still open: 9 exports only tests use, `constants.test.js` | — |
| 2026-11-13 | `632e2bcf..1fba158e` (1 commit besides the last log) | Gate for the stats strip's denoise graph. Held: no new file (the panel is a function in `StatsPanel.jsx`); the event's new fields are viewer code (`viewer/denoise/`) and `docs/guide/api.md` names them; additive, not breaking; no RULE from `check.mjs`. | none needed |
| 2026-11-14 | `1fba158e..bd86cd79` (16 commits) | Catch-up: the 11-13 night and the design system went in with no row here. Held: no viewer names in core files; the new files earn their place (`output/ImageMath.js` public through `core.js` / `index.js` and used by `Headless.js`, `lib/keyboardShortcuts.js`, `components/DesignSystem.jsx` the `?design` page, the fonts with their OFL, the docsify site); the eight new 5+ line comments are API documentation; the public API changes (sampler seed, headless requests and error curves, threads a pool, the NaN pixel) are in `docs/guide/`; `_cameraProvenance()` sits beside `getProvenance()`. Watch: `RayzeeRenderer.js` 3,420 → 3,480 lines. Older, still open: 9 exports only tests use, `constants.test.js` | — |
| 2026-11-14 | `bd86cd79..6facbd12` (11 commits, the 11-14 night) | Gate, run before the commits: `check.mjs` reads no uncommitted work for comments and commits, so the diff was read by hand. Drift caught before commit: a rule added to section 3 (logging through `createLogger`) labelled *Check* though a test holds it — kept with the label fixed, the maintainer's to drop; four comments carried a measurement, a history or a scene's name (`Random.js`' Halton note, `PBRTSceneBuilder.js`' mix bake, directionmix and screen window) — trimmed. Held: no viewer names in core files; no export for its own file or for tests alone; one new file (`tests/unit/bvh/bvhSpillInvariants.test.js`, a file of its own for its module-wide mock); the new public API (`Logger.setSink`, the EXR camera matrices in `rayzee/encoders`) in `docs/guide/`; `docs:check` 0 problems; `CLAUDE.md` unchanged. Watch: `PBRTSceneBuilder.js` 3,774 → 3,988 lines. Older, still open: 9 exports only tests use, `constants.test.js` | folded into the commits |
| 2026-11-14 | `6facbd12..e832bc5f` (5 commits) | Gate for Safari and Firefox: WGSL functions' own variables under WebKit's 8 KB (`ThreePatches.js` rewrite, `kernelFunction`), the adapter's colour attachment limit, `bench:load --firefox / --safari`. Drift caught before the commits: a story with numbers in `ThreePatches.js`' section comment and measurements in `CLAUDE.md` pitfall 19, the new GPU test's header and a bench comment, trimmed; `.claude/agents/tsl-reviewer.md` taught the 8 KB rule. Held: no viewer names in core files; no new source file (the pass in `ThreePatches.js`, `kernelFunction` in `shaders/Common.js`); the two new tests beside their code (`tests/unit/shaders/` mirrors `shaders/`), the pass tested through its hook rather than exported; `CLAUDE.md` +5 lines (131.2k); `docs:check` 0 problems; no public API change. `check.mjs` reads no uncommitted work, so the diff was read by hand. Older, still open: 9 exports only tests use, `constants.test.js` | folded into the commits |
| 2026-11-15 | `86213ebf..f7ff0e1c` (4 commits) | Gate for the docs site shipped with the app (Help menu, READMEs, the release's docs check), the top bar regroup, the light-theme stats fix and the status bar. Drift caught before the commits: `CLAUDE.md` still called the export button "the viewport's camera button" and lacked the trap that the live viewport stays mounted under Results (its status bar portals are gated) — both fixed. Held: no engine code changed; the new files earn their place (`lib/help.js` used by the menu and the start-up message, `layout/StatusBar/StatusBar.jsx` a layout area as `TopBar/` is, `tests/unit/app/docsSite.test.js` beside the app tests, the site being what the app's build ships), `ActionBar.jsx` deleted; the new exports are used elsewhere (`siteFiles`, `sendSiteFile`, `DOCS` by `app/vite.config.js` and the test); comments one or two lines, the long ones JSDoc; the new shapes live in `ui/` (`ToggleGroup variant="modes"`, the menus' size), not where used; `CLAUDE.md` 131.8k → 133.4k; `docs:check` 0 problems; no public API change, not breaking. Not covered: `e832bc5f..86213ebf` (21 commits, the 11-15 night) has no row: `check.mjs` found no RULE there, its 39 added comment blocks of 5+ lines and 16 new files wait for a catch-up audit. Older, still open: 9 exports only tests use, `constants.test.js` | folded into the commits |
| 2026-11-16 | `67c4f157..df4edbca` (9 commits, the 11-16 night) | Gate, run on the combined tree before the commits: `check.mjs` found no RULE (`NanoGrid`, exported for its own file, was un-exported during the night); it reads no uncommitted comments nor `bench/pbrt`, so those were read by hand. Drift caught before commit: scene names in `_clipToShapes`' doc and a bench comment, history in two camera comments and a test's, a clock time in the bench's unpack note — trimmed; the night's traps that lived only in its report went into `CLAUDE.md` (NanoVDB's Blosc import on first use, `_alignTarget` and the orbit controls' `up` / three's `_quat`, the light intensity scale and parent visibility, `bench:pbrt`), +1.1k, under the 135k line. Held: no viewer names in core files; nothing added to `RayzeeRenderer`, `SceneProcessor`, `PathTracer` or the shaders; the new files earn their place (`pbrt/NanoVDB.js` a format reader as `Ptex.js` is, `bench/pbrt/` a bench beside `bench/node` and `bench/load` with its scene data, the tests and fixture beside their code); the new exports are imported elsewhere; no public API change, nothing breaking; `docs/guide/` updated for what hosts see (light visibility, sessions, the camera's up). Watch: `PBRTSceneBuilder.js` 4,189 → 4,541 lines (grid media). Not covered: `f7ff0e1c..67c4f157` (10 commits) has no row. Older, still open: 9 exports only tests use, `constants.test.js` | folded into the commits |
| 2026-11-22 | `07638391..1d53ac9c` (1 commit) | Gate for NanoVDB files (`.nvdb`), run on the working tree before the commit: `check.mjs` found no RULE; it reads no uncommitted comments, so those were read by hand. Drift caught before commit: scene names in two code comments (`kelvinPerUnit`, `readNanoVDB`) — trimmed. Held: no viewer names in core files; the moved reader earns its place (`loaders/NanoVDB.js`, a format reader beside `OpenVDB.js` that the formats and archives add-ons both reach, the archives one on first use as coreBoundary requires); its test and fixtures beside it; `bloscReader` gone with its only user; additive (`vdbFormat` takes `nvdb`), not breaking; `docs/guide/` and `docs/app/` updated; `CLAUDE.md` 133.8k. Watch: `PBRTSceneBuilder.js` 4,765 → 4,774. Not covered: `df4edbca..07638391` (18 commits) has no row. Older, still open: 9 exports only tests use, `constants.test.js` | folded into the commit |
| 2026-11-22 | `bd5e09a7..bcff08b2` (1 commit) | Gate for the hardware ray tracing search (the seam in `BVHTraversal.js` / `SceneResources.js`, `SearchCheck.js`, `HardwareSearch.js`, `ThreePatches.js` §4), run on the working tree before the commit: `check.mjs` reads no uncommitted comments, so the diff was read by hand. Drift caught before commit: a measurement in `HardwareSearch.js`' triangle cap comment, trimmed; the strategy doc named a study script and private paths outside the repo, reworded. Held: no viewer names in core files, no module `let` in `shaders/`, no `console`; the new files earn their place (`shaders/kernels/SearchCheck.js` a kernel with its readback as `DepthPass.js` is; `pathtracer/HardwareSearch.js` one concern the path tracer and the three patch both call, not inline in the 2,700-line `PathTracer.js`); its exports are imported elsewhere (`countDisagreements` also by its test, a pure seam); tests beside their code (`tests/unit/pathtracer/`, `tests/gpu/`); the long comments are API documentation or traps; the new public API (`hardwareRayTracing`, `search.disagrees`, `mode.search` / `searchFallback`) in `docs/guide/`; `docs/design/HARDWARE_RAY_TRACING.md` in the sidebar; `docs:check` 0 problems; `CLAUDE.md` 134.4k; `feat:`, not breaking. Watch: `PathTracer.js` 2,586 → 2,694 lines. Not covered: `1d53ac9c..bd5e09a7` has no row. Older, still open: 9 exports only tests use, `constants.test.js` | folded into the commit |
| 2026-11-22 | `c77d0d45..b409c343` (6 commits) | Gate for the hardware search's follow-ups (in-place BLAS input, partial refit rebuilds, NormalDepth / DepthPass / picking and light tracing on the search, `denoPlatform()`, a memory budget), each checked before its commit (lint by exit code, unit suite, `check.mjs --since bcff08b2`, `docs:check`); the GPU suite (58 files) and the WGSL snapshot (81 modules identical to `bd5e09a7` without a search) at the end. Drift caught before the commits: two blank-line lint errors (one in a commit then amended, unpushed); a scope typed `addons` for a change in `pathtracer/` (amended). Held: no new source file (`denoPlatform` beside `nodePlatform`, the edit counters on the stage that uploads the edits); no viewer names in core files (the viewer reads `pathTracer.kernelSearch`); comments are API docs or traps; the public additions (`denoPlatform`, `kernelSearch`, the budget's fallback reason) in `docs/guide/` and the design doc; `feat:` / `perf:`, none breaking. | folded into the commits |
| 2026-11-25 | `2b8eab75..` (1 commit) | Gate for withdrawing the hardware ray tracing search (`bcff08b2..890fd156` reverted), run on the working tree before the commit: `check.mjs` found no RULE. Held: engine source and tests equal 12.11.0's but for `denoPlatform()` (kept, it runs on a stock Deno) and three names kept so hosts that use them still run — the `hardwareRayTracing` setting (stored, does nothing, default false), `search.disagrees` (never recorded) — each documented in `docs/guide/`; `HARDWARE_RAY_TRACING.md` and its sidebar entry removed (in git at v12.12.0); this table's rows and the perf trend line kept as history; `fix:`, not breaking. Watch: `PathTracer.js` 2,701 → 2,586 lines. | folded into the commit |
| 2026-12-10 | `f9796ddc..` (uncommitted, branch `feat/materialx-graphs`) | Gate for MaterialX graphs computed and baked (uv and per mesh, in workers), editable MaterialX settings and the Material tab's panel for them, run on the working tree before the commits: `check.mjs` reads no uncommitted comments, so the diff was read by hand. Drift caught before commit: 8 names exported from `MaterialXGraph.js` for its own file only (un-exported); `knownNode` used by its test alone (gone, the test reads `nodeInputs`); timings in the edit pool's comment in `usd/index.js` (to the commit message); the edit queue's body on `RayzeeRenderer` (moved to `scene/SceneEdits.js`, a one-line method left); `docs/app/scene.md` lacked the Material tab's MaterialX group; `CLAUDE.md`'s USD summary still said MaterialX values only fold (reworded in place, just under 135k). Held: no viewer names in core files, no `console`; the new files earn their place (`MaterialXGraph.js` the evaluator the reader, the bake worker and the tests share; `MaterialXBakeWorker.js` a worker); tests beside their code; the long new comments are API documentation; the new API (`materialXSettings`, `setMaterialXSetting`, its `draft`) in `docs/guide/scenes.md`, additive; `USD_BUILD_REVISION` 5 and the tripwire's code hash recorded; `docs:check` 0 problems. Kept: `MaterialXBakeWorker.js` sits in `usd/` beside the graph code it runs, though `pbrt/PBRTSceneBuilder.js` (which owns every bake pool) starts it. A code review after the audit found 7 bugs and 6 small issues, fixed on the same tree with no new file (`forgetRead`, `mtlxMeshSettle`, `mtlxImageFile` in `USDScene.js`); the add-on's `setMaterialXSetting` now resolves the materials it changed (the renderer's still true or false); the edit's warnings stay in the log, as a load's do. Watch: `USDScene.js` 3,291 → 4,401 lines (MaterialX reading and bakes; no split for now), `PBRTSceneBuilder.js` 4,992 → 5,093, `RayzeeRenderer.js` 3,540 → 3,572. Not covered: the 28 commits after the 11-25 row up to `f9796ddc`. Older, still open: 9 exports only tests use, `constants.test.js` | folded into the commits |
| 2026-12-19 | `53e0e5f9..dc0a574b` (13 commits: the 12-19 night, 12.15.0, 12.16.0) and `dc0a574b..3e19e45c` (the 12-19b night and the four `/code-review` fixes) | Gate for the 12-19b night (large models framed and orbited at their scale, Zoom to Fit, camera angles, studios, emission maps under clear alpha, a link's model opened once, the integration review's follow-ups) and a catch-up for the 12-19 night, which had no row. `check.mjs` found no RULE; it reads no uncommitted work, so the night's diff was read by hand. Drift caught before commit: `tests/unit/app/cameraStore.test.js` did not earn its place (its test moved into `store.test.js`, which already tests the camera store); a measurement in `prepareExactReads`' doc (the 12-19 night's) trimmed; the report's suggested `CLAUDE.md` lines cut to rules (`CLAUDE.md` 135.1k, past the 135k line). Held: no viewer names in core files (the core gains `_sceneLoad`, set by `loaders/SceneLoading.js`); no module `let` in `shaders/`, no `console`; the new files earn their place (`app/src/lib/studio.js` one job the File menu and a drop share; `tests/unit/app/studio.test.js` mocks the colour module whole, which the session tests use as it is); the 15 long new comments are API documentation; the new API (`fitToView`, `getOrbitAngles` / `setOrbitAngles`, `exportStudio` / `importStudio`, `STUDIO_FORMAT`, `frameBounds`' `aspect`) in `docs/guide/`, the new controls in `docs/app/`; `docs:check` 0 problems; none breaking. Kept, the maintainer's to rework: `emissionMapPyramid`, `buildInvDir` and `STUDIO_SETTINGS` exported for their tests (each used in its own file). Watch: `TextureCreator.js` 2,665 → 2,782 lines, `GeometryExtractor.js` 2,152 → 2,192. Older, still open: 9 exports only tests use, `constants.test.js` | folded into the commits |
| 2026-12-23 | `6f57e339..` (1 commit, branch `feat/hide-from-camera`) | Gate for hiding an object from the camera alone (`userData.visibleToCamera`, `setCameraVisibilityByUuid`, the app's menu item and Outliner button), run on the working tree before the commit: `check.mjs` found no RULE; it reads no uncommitted comments, so the diff was read by hand. Drift caught before commit: `docs/app/` lacked the new control. Held: no viewer names in core files (`seenByCamera` sits in `scene/ViewCamera.js`, which the stage and the viewer's picking share); no new source file; one new test file, `tests/gpu/cameraVisibility.test.js`, which needs a room of its own; the edit lives in `scene/SceneEdits.js` behind a one-line method; the long new comments are API documentation and the leaf layout; the new API in `docs/guide/`, additive, not breaking; `CLAUDE.md` pitfall 12 +1 sentence. Older, still open: 9 exports only tests use, `constants.test.js` | folded into the commit |
