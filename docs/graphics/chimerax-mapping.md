# ChimeraX-first lighting presets: mapping and visual verification (PR-E1, `Refs #22`)

## Provenance and scope (read first)

- **Every image in this directory was rendered by MolStudio using Mol\* 5.14.0** (real-time WebGL 2 viewport in headless Chrome 151 on macOS arm64). They are **NOT** screenshots produced by UCSF ChimeraX, and no claim of pixel parity with ChimeraX is made.
- **Graphics backend used for these captures**: hardware GPU via ANGLE Metal — `UNMASKED_RENDERER_WEBGL` = `ANGLE (Apple, ANGLE Metal Renderer: Apple M4, Unspecified Version)`, vendor `Google Inc. (Apple)`, WebGL `2.0 (OpenGL ES 3.0 Chromium)` (recorded at capture time; the same backend and `diffFractionGt2 = 0` baseline determinism are documented in [`docs/graphics-capability-audit.md`](../graphics-capability-audit.md) §1). The capture run used Chromium launch flags `--no-sandbox --disable-dev-shm-usage` (no SwiftShader override), so these are hardware-Metal renders rather than software SwiftShader renders. Re-checking on SwiftShader/Linux CI is still recommended for cross-backend AA/shader differences.
- **ChimeraX reference basis**: official ChimeraX `lighting` and `graphics` command documentation and the ChimeraX Graphics tutorial, plus upstream `lighting.py` parameter semantics. Values are recorded per preset in `src/graphics/presets.ts`:
  - `refURL` for Simple, Soft, Full, Flat: `https://www.rbvi.ucsf.edu/chimerax/docs/user/commands/lighting.html` (code reference `https://github.com/RBVI/ChimeraX/blob/develop/src/bundles/std_commands/src/lighting.py`, plus `graphics.html` for Flat silhouettes).
  - `refURL` for Single Shadow: `https://static-bcrf.biochem.wisc.edu/tutorials/chimerax/Chimera_X_overview_rmarkdown.html` (Graphics tutorial shadow toolbar mode; `lighting simple` + `toggle_shadows` semantics). `Single Shadow` is not a named keyword of `lighting` in current `lighting.py`; its preset label and provenance are stated explicitly in `sourceSettings` and `warnings`.
  - `sourceVersion`: `ChimeraX 1.10+ (RBVI develop lighting.py; docs March 2026)`.
  - Original upstream values (intensities, direction vectors, shadow map sizes, depth bias, multishadow counts, depth-cue ramps, `lighting flat` silhouette flag) are stored verbatim in `sourceSettings`; tuned Mol\* values live in `patch`.
- **Scope boundary (§9.9)**: only the 5 ChimeraX presets plus the 5 legacy MolStudio compatibility IDs ship in this milestone. `GraphicsPresetDefinition.source` reserves `'pymol'` and `'molstar'` for future milestones, but **no PyMOL recipes or cross-engine preset catalog are included**.
- **No inert controls**: `interiorDarkening` does not exist in Mol\* 5.14 `Canvas3DProps.renderer` (E0 pixel diff `0`); it is never written by `molstarProps.ts` and never shown in the UI. Global `material` specular/shininess sliders, `celSteps`, low-intensity fog (`<65`), and unverified silhouette width/threshold sliders are likewise excluded (catalogued with evidence in `src/graphics/capabilities.ts`).

## Per-preset mapping table

All five presets have `compatibility: 'approximate'`. Mol\* properties are applied via an immer draft mutation in `applyGraphicsToCanvasDraft` (`src/graphics/molstarProps.ts`); `SubSchema`/`ObjectList` entries are always written as complete objects.

| Preset (`id`) | ChimeraX concept / command & source values | Mol\* 5.14 `canvas3d` mapping (`preset.patch`) | Compatibility | Key differences & approximations |
| --- | --- | --- | --- | --- |
| **Simple** (`chimerax-simple`) | `lighting simple`: key 1.0 from `[1,-1,-1]`, fill 0.5 from `[-0.2,-0.2,-0.959]`, ambient 0.4, shadows/multishadow off, depth cue 0.5–1.0 | `model: 'multi-light'`; key light direction `[1,-1,-1]` normalized → Mol\* spherical `inclination`/`azimuth` (`lightDirection.ts`), key intensity **0.78**, fill intensity **0.2**, `ambientIntensity` **0.36**, `exposure` 1, white colors; `occlusion: off`, `shadow: off`, `cameraFog: off` | `approximate` | Upstream key/fill/ambient 1.0/0.5/0.4 scaled to 0.78/0.2/0.36 so two directional lights + ambient do not clip highlights in Mol\*'s PBR GGX shading. ChimeraX depth-cue near/far ramp not exposed (Mol\* `cameraFog` has only `intensity`; <65 is pixel-near-inert, ≥65 adds heavy haze). No global Canvas3D specular/shininess knob. |
| **Single Shadow** (`chimerax-single-shadow`) | Simple lighting + shadow toolbar toggle (`lighting simple shadows true`; key 1.0, fill 0.5, ambient 0.4, shadow map 2048, depth bias 0.005, multishadow 0) | `multi-light`; key **0.85** from `[1,-1,-1]`, fill **0.2**, `ambientIntensity` **0.65**; `shadow: { enabled: true, steps: 8, maxDistance: 2.5, tolerance: 1.2 }`, `occlusion: off`, `cameraFog: off` | `approximate` | Mol\* `postprocessing.shadow` is a screen-space depth-march pass (`steps`/`maxDistance`/`tolerance`), not a 2048² shadow map with depth bias. Ambient compensated upward to 0.65 and shadow march parameters tuned on 1hsg so shadows stay crevice-local instead of muddying whole ribbons. AO stays off. |
| **Soft** (`chimerax-soft`) | `lighting soft`: key 0, fill 0, ambient 1.5, `multishadow: 64` (ms map 1024, bias 0.01), shadows off; upstream leaves silhouettes unchanged | `model: 'ambient-only'` (key intensity 0, fill omitted), `ambientIntensity` **1.15**; `occlusion: { enabled: true, radius: 6, bias: 1.05 }` (32 samples), `shadow: off`, `cameraFog: off` | `approximate` | ChimeraX 64-direction multishadow maps are approximated by Mol\* SSAO (`postprocessing.occlusion`). Ambient 1.15 (vs upstream 1.5) + softened AO radius 6/bias 1.05 avoids sooty dark crevices that ChimeraX docs themselves warn about for multishadow on sparse cartoons/sticks. Best on surfaces and globular views. |
| **Full** (`chimerax-full`) | `lighting full`: key 0.7 (current key direction; default `[0.577,-0.577,-0.577]`), fill 0.3, ambient 0.8, `shadows: true` (2048 map, bias 0.005), `multishadow: 64`, depth cue 0.5–1.0 | `multi-light`; key **0.85** at default diagonal direction, fill **0.3**, `ambientIntensity` **0.95**; `occlusion: { enabled: true, radius: 5, bias: 1.2 }` and `shadow: { enabled: true, steps: 8, maxDistance: 2.5, tolerance: 1.2 }`, `cameraFog: off` | `approximate` | Combines screen-space shadow + SSAO simultaneously (Mol\* has no 64-map multishadow pass). Intensities slightly lifted from upstream 0.7/0.3/0.8 to offset Mol\* AO/shadow occlusion and preserve color/detail. Depth-cue ramp and shadow-map size/bias unsupported. |
| **Flat** (`chimerax-flat`) | `lighting flat`: key 0, fill 0, ambient 1.45, shadows off, multishadow 0; upstream also turns `silhouettes: true` (`depth_jump: 0.01`) | `model: 'ambient-only'`, `ambientIntensity` **1.1**, key intensity 0 (no fill); `occlusion: off`, `shadow: off`, `cameraFog: off` | `approximate` | In Mol\* diffuse ≈ albedo × ambient, so 1.1 (not 1.45) reproduces unshaded material color without clipping bright colors. Upstream silhouette auto-enable is **deliberately decoupled** per §9.9: toggle Silhouette independently. No directional shading by design. |

Common fixed Mol\* pass parameters in `applyGraphicsToCanvasDraft`:
- `occlusion` on: `samples: 32`, `multiScale: off`, `blurKernelSize: 15`, `blurDepthBias: 0.5`, `resolutionScale: 1`, `color: #000000`, `transparentThreshold: 0.4` (`radius`/`bias` from settings).
- `outline` on (only from independent Silhouette): `scale`, `threshold`, `color`, `includeTransparent: false` (`scale` model range `[1, 2]`).
- `antialiasing`: `'default'` → `smaa { edgeThreshold: 0.1, maxSearchSteps: 16 }`; `'off'` → off; `'high'` → `fxaa` defaults (all E0 pixel-verified). `bloom` is always explicitly `off` (MolStudio uses no emissive materials; avoids Mol\*'s extra transparent-depth pass).
- `postprocessing.background.variant` is `horizontalGradient` with equal `topColor`/`bottomColor` = resolved background hex (solid background), and `renderer.backgroundColor` matches so AO/shadow/fog blending stays consistent. `postprocessing.enabled = true` always.

## Owned fields, independent Silhouette, and legacy migration

### Owned fields (`ownedFields`, locked by unit tests in `src/tests/unit/graphics-settings.test.ts`)

All five ChimeraX presets declare and reset **only** these dotted paths:

- `lighting.model`, `lighting.ambientIntensity`, `lighting.ambientColor`, `lighting.exposure`, `lighting.keyLight`, `lighting.fillLight` (`fillLight` is deleted/omitted for ambient-only `Soft`/`Flat`)
- `effects.ambientOcclusion`, `effects.shadow`, `effects.fog`

They **do not** own or modify:
- `effects.outline` (**Silhouette**), `effects.depthOfField`, `effects.antialiasing`
- `background` (custom hex or white is preserved; `syncGraphicsWithViewSettings` only mirrors `lighting.background` into `graphics.background.color` and `cameraMode` into `camera.projection`)
- `camera`, `output`, `material`

`applyGraphicsPreset(current, preset)` deep-applies only `ownedFields` (deleting owned paths omitted from `patch`), is idempotent, and records `preset: { id, source }` provenance. `isPresetModified(current, preset)` compares only `ownedFields` values — changing Silhouette or background never marks a preset Modified, while tweaking owned ambient/key intensity or AO/shadow does (UI badge + checkmark reflect this).

**Independent Silhouette**: `effects.outline` maps directly to `postprocessing.outline` in `molstarAdapter.applyViewSettings`; the old `preset === 'outline' || preset === 'publication'` special case is gone. `applyViewSettings` caching uses `graphicsViewFingerprint` (`JSON.stringify([backgroundHex, settings])`), so fine parameter changes always re-apply, and `webglcontextrestored` clears `appliedViewKey` and re-applies the full `GraphicsSettingsV1` to Mol\*. Legacy presets (`classic`, `flat`, `outline`, `soft-shadows`, `publication`) still own `effects.outline` for historical compatibility.

**Legacy 5 preset migration**:
- IDs preserved: `classic`, `flat`, `outline`, `soft-shadows`, `publication` (`LIGHTING_PRESETS` / `legacyLightingToGraphicsSettings`). Legacy parameters match the pre-E1 adapter exactly except the removed `renderer.interiorDarkening` write (pixel-identical per E0 diff `0`):
  - `classic`: ambient 0.4, key light `(inclination 150, azimuth 320, intensity 0.6, white)` (Mol\* baseline from E0), outline/shadow/AO off.
  - `flat` (legacy): ambient 0.9, outline/shadow/AO off. Note legacy ID `'flat'` is distinct from ChimeraX `Flat` (`chimerax-flat`).
  - `outline` (legacy): classic + outline on (scale 1, threshold 0.33, `#000000`).
  - `soft-shadows` (legacy): classic + shadow on (`steps: 16, maxDistance: 10, tolerance: 0.8`).
  - `publication` (legacy): ambient 0.55 + outline on + shadow on (16/10/0.8) + AO on (radius 5, bias 1.1).
- Scene/project persistence: `SceneRecord.graphics?: GraphicsSettingsV1` is canonicalized with `lighting.background` and `cameraMode`. Legacy scenes/projects without `graphics` migrate via `legacyLightingToGraphicsSettings(lighting)`; legacy scene-file checksums are verified against the exact pre-migration scene shape before migrating so old exported `.molstudio-scene.json` files still load. `scenes.ts`, `project.ts`, and browser UI capture/recall round-trip full `GraphicsSettingsV1`.
- UI placement: Lighting panel leads with `ChimeraX lighting presets` (each labelled `ChimeraX` + `approximate` badge); legacy five sit inside a separate `Legacy presets` `<details>` group (`data-testid="legacy-preset-section"`, `aria-label="Legacy presets"`) with no ChimeraX items mixed in, and are never recommended defaults. Legacy `setLightingPreset(id)` / `style lighting, <id>` / `set background` / `bg_color` / `set orthoscopic` / `bg_rgb` all stay working (`style lighting` additionally accepts the five `chimerax-*` IDs). `lighting.preset` is maintained for legacy IDs and left untouched by ChimeraX presets (which use `graphics.preset` provenance).

## Contact sheets (4 scene types × 5 presets × light & dark backgrounds)

Every sheet has the same layout: **top row = light background `#ffffff`**, **bottom row = dark custom hex background `#101418`**; columns left→right: **Simple · Single Shadow · Soft · Full · Flat**. Captions give the preset, background hex, and the capture script's structure mean-luminance statistic `L` (a diagnostic readout, not a setting; on small thin stick ligands the ROI-sampled `L` can read 0 on one cell even though the sticks render clearly).

1. **Protein cartoon** (1hsg polymer cartoon, gray70): [`chimerax-protein-cartoon.jpg`](./chimerax-protein-cartoon.jpg)
2. **Molecular surface** (1hsg polymer surface, default chain colors): [`chimerax-molecular-surface.jpg`](./chimerax-molecular-surface.jpg)
3. **Ligand stick** (1hsg `resn MK1` sticks, yellow): [`chimerax-ligand-stick-mk1.jpg`](./chimerax-ligand-stick-mk1.jpg)
4. **Mixed protein–ligand** (1hsg gray70 cartoon + yellow MK1 sticks): [`chimerax-mixed-protein-ligand.jpg`](./chimerax-mixed-protein-ligand.jpg)
5. **Independent Silhouette proof** (Silhouette off vs on, before/after ChimeraX presets on light and dark backgrounds): [`chimerax-independent-silhouette.jpg`](./chimerax-independent-silhouette.jpg)

## §9.9 Visual acceptance criteria checklist

| Criterion | Result | Evidence from contact sheets (Mol\* 5.14.0 renders) |
| --- | --- | --- |
| Simple: clean, readable, low-shadow baseline | Pass | Row 1 & row 2 col 1 across all 4 scenes: clear directional key + soft fill, no shadow/AO darkening, clean ribbon and surface contours on both `#ffffff` and `#101418`. |
| Single Shadow: clear directional form/shadow without muddy AO | Pass | Col 2: darker directional form and local contact shadows vs Simple (e.g. surface structure mean `L` drops 145.5 → 69.5 light / 143.1 → 80.8 dark), AO off so crevices do not take on uniform sooty SSAO haze. |
| Soft: soft ambient shading and readable silhouettes; no excessive dark crevices | Pass | Col 3: ambient-only illumination (no directional key highlights) with gentle SSAO (`radius 6`, `bias 1.05`); surface creases softly shaded, no sooty black pockets. With independent Silhouette off, ribbons are pale high-key on white (expected for unshaded ambient); on `#101418` and with Silhouette on (sheet 5) boundaries stay crisp and readable. |
| Full: richer key/fill/ambient depth with shadows/AO, preserving detail and color | Pass | Col 4: richest key/fill modelling plus AO and local shadows; cartoon ribbon edges and surface bumps retain detail without black-crushed crevices; yellow MK1 sticks remain yellow (not muddied). |
| Flat: even ambient illumination with minimal shading; Silhouette independently configurable | Pass | Col 5: flat unshaded color (no directional gradient on surface), AO/shadow off; Silhouette unchanged by Flat (verified by tests and sheet 5 on/off pairs on both backgrounds). |
| Meaningfully distinguishable at normal viewport size | Pass | Adjacent presets differ strongly in contrast and lighting model, not just numeric values: on light surface `L` spans 197.4 (Flat) / 188.6 (Soft) / 145.5 (Simple) / 134.5–134.9 vs Single Shadow 69.5 and Full 92.4 — distinct unshaded, ambient+AO, directional, and directional+shadow looks. |
| No clipped highlights, crushed blacks, excessive halos, noisy AO, or feature-obscuring outlines | Pass | Sheets show 0 broad blown-out white patches on colored/yellow ligands and 0 large pure-black crushed ribbon/surface masses; outline scale 1 (`threshold 0.33`) keeps thin cartoon edges and thin MK1 sticks visible without halos (Silhouette width >1 and threshold-only tweaks were excluded precisely because pixel tests showed either heavy black fill or non-effect). AO uses 32 samples + blur kernel 15 — smooth, non-noisy gradients on surface and cartoon. |
| Validated on light and dark backgrounds and representative colors | Pass | Every preset rendered and inspected on both `#ffffff` and custom hex `#101418` across gray70 cartoon, default-colored surface, yellow MK1 ligand sticks, and mixed cartoon+ligand. |

## Deferred / known limitations (for future milestones)

- Real-time `IlluminationPass` ray tracing is capability-gated (`IlluminationPass.isSupported`) and modeled only as `output.mode`/`output.rayTracing` export metadata (`getUnsupportedFeatureWarnings`); E1 does not toggle progressive illumination in the viewport.
- ChimeraX `depth_cue` start/end/color ramps, global material specular/shininess/metalness, shadow-map resolution/bias, and 64-direction multishadow have no exact global Mol\* 5.14 Canvas3D counterpart; recorded in each preset's `unsupportedFields`.
- Per §9.9 Scope boundary, PyMOL recipes and a broader cross-engine preset browser remain deferred.
