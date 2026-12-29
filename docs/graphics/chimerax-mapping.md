# ChimeraX lighting presets: mapping and verification (PR-E1 + review follow-up, `Refs #22`)

## Provenance and scope (read first)

- **MolStudio renders, never ChimeraX renders**: all images referenced in this document were rendered by MolStudio using **Mol\* 5.14.0** (WebGL 2 viewport in headless Chrome 151 on macOS arm64, hardware ANGLE Metal on Apple M4). They are **not** screenshots produced by UCSF ChimeraX, and no pixel-parity claim with ChimeraX is made.
- **Contact-sheet vintage (important)**: the `.jpg` contact sheets in `docs/graphics/` were captured during the original PR-E1 milestone, when the catalog had five presets (`Simple`, `Single Shadow`, `Soft`, `Full`, `Flat`) and different ambient/key tuning (ambient 0.36/0.65/1.15/0.95/1.1). They are retained below **as historical artifacts only**. The current catalog has **six** ChimeraX presets matching upstream `lighting.py` (`Default`, `Simple`, `Full`, `Soft`, `Gentle`, `Flat`) with the exact mapping in the tables below; the earlier `Single Shadow` entry is **no longer a preset** in current code. Current preset behavior is verified by unit/DOM tests and Playwright E2E (see §9.9 below), not by re-interpreting those older sheets.
- **ChimeraX reference basis**:
  - Primary command doc: `https://www.rbvi.ucsf.edu/chimerax/docs/user/commands/lighting.html` (plus `https://www.rbvi.ucsf.edu/chimerax/docs/user/commands/graphics.html` for Flat silhouettes).
  - Code reference: `https://github.com/RBVI/ChimeraX/blob/develop/src/bundles/std_commands/src/lighting.py` (and `src/bundles/graphics/src/opengl.py` recorded in `sourceSettings`). Upstream `preset` keyword set is `EnumOf('default', 'full', 'soft', 'gentle', 'simple', 'flat')`, mirrored by `CHIMERAX_LIGHTING_KEYWORDS = ['default', 'simple', 'full', 'soft', 'gentle', 'flat']` in `src/graphics/presets.ts`.
  - `sourceVersion`: `'ChimeraX 1.10+ (RBVI develop lighting.py; docs March 2026)'` (`CHIMERAX_PRESET_SOURCE_VERSION`).
  - Upstream values (key/fill/ambient intensities, directions, shadow map size 2048 / `ms_map_size` 1024 or 128, depth bias, `multishadow` 0 or 64, `depth_jump` 0.03 or 0.01, silhouette flag) are stored verbatim in `sourceSettings`; applied Mol\* values live in `patch`.
- **Direction convention**: ChimeraX stores light **ray propagation** directions (e.g. `[0.577, -0.577, -0.577]`), whereas Mol\* directional light vectors point **toward the light source**. MolStudio negates them: `KEY_SOURCE_DIR_DEFAULT = unitVec(-0.577, 0.577, 0.577)` (`[-0.57735, 0.57735, 0.57735]` rounded to 6 decimals) and `FILL_SOURCE_DIR_CHIMERA = unitVec(0.2, 0.2, 0.959)` (`[0.20056, 0.20056, 0.95936]`). `applyGraphicsToCanvasDraft` converts `lighting.keyLight.direction` (and `fillLight.direction`) to Mol\* spherical `inclination`/`azimuth` via `src/graphics/lightDirection.ts`. Directions and colors are normalized to lowercase `#rrggbb` by `normalizeGraphicsSettings`.
- **Scope boundary**: only the **6 ChimeraX presets** plus the **5 legacy MolStudio IDs** ship here. `GraphicsPresetDefinition.source` reserves `'pymol'` and `'molstar'` for future milestones, but **no PyMOL recipes or cross-engine preset catalog** are included.
- **No inert controls**: `renderer.interiorDarkening` does not exist in Mol\* 5.14 `Canvas3DProps.renderer` (pixel diff `0`) and is never written by `molstarProps.ts` or shown in the UI. Global `material` specular/shininess sliders, `celSteps`, low-intensity `cameraFog` (`<65`, which is pixel-near-inert; presets keep fog `off`), and ChimeraX shadow-map size / depth-bias controls are likewise not exposed (catalogued in `src/graphics/capabilities.ts`).

## Per-preset mapping table (current 6 ChimeraX presets)

All six presets have `source: 'chimerax'`, `category: 'lighting'`, and `compatibility: 'approximate'`. `applyGraphicsPreset(current, preset)` writes owned dotted paths from `patch` (deleting owned paths omitted from `patch`), then restores `preserveFields` from `current`, sets `graphics.preset = { id, source: 'chimerax' }`, and normalizes via `normalizeGraphicsSettings`. Mol\* properties are applied by mutating immer drafts in `applyGraphicsToCanvasDraft` (`src/graphics/molstarProps.ts`).

For the five non-`default` presets, `preserveFields = CHIMERA_DIRECTION_COLOR_PRESERVE` = `['lighting.keyLight.direction', 'lighting.keyLight.color', 'lighting.ambientColor']` — this is how "keeps current key direction and colors" is actually guaranteed even though `patch.lighting` also carries default fallback direction/color values.

| Preset (`id`, keyword) | ChimeraX `lighting` upstream values | Mol\* 5.14 mapping (`patch`, after `preserveFields`) | Compatibility | Key differences & approximations |
| --- | --- | --- | --- | --- |
| **Default** (`chimerax-default`, `default`) | `lighting default`: `set_default_parameters` — key **1.0** from ray `[0.577, -0.577, -0.577]`, fill **0.5** from `[-0.2, -0.2, -0.959]`, ambient **0.4**, white colors, `shadows: false`, `multishadow: 0`, `depth_jump: 0.03`; `sil.enabled` **unchanged** (initial default `false`) | `model: 'multi-light'`, `ambientIntensity` **0.4**, `ambientColor` `#ffffff`, `exposure` 1, `keyLight: { intensity: 1, direction: [-0.57735, 0.57735, 0.57735], color: '#ffffff' }`, `fillLight: { intensity: 0.5, direction: [0.20056, 0.20056, 0.95936], color: '#ffffff' }`; `occlusion: off` (`radius 5, bias 0.8`), `shadow: off` (`steps 4, maxDistance 4, tolerance 2`), `fog: off` (`strength 75`), `outline.threshold` **0.33**. No `preserveFields`; `outline.enabled` not owned. | `approximate` | Resets intensities, directions and colors to upstream defaults; sets `outline.threshold` 0.33 (mapped from `depth_jump` 0.03) **without** forcing silhouette on/off. Silhouette color/scale and background untouched. |
| **Simple** (`chimerax-simple`, `simple`) | `lighting simple`: key **1.0**, fill **0.5**, ambient **0.4**, `shadows: false`, `multishadow: 0`, `depth_jump: 0.03`; key direction and key/ambient colors **unchanged** | `model: 'multi-light'`, `ambientIntensity` **0.4**, `keyLight.intensity` **1**, `fillLight: { intensity: 0.5, direction: FILL_SOURCE_DIR_CHIMERA, color: '#ffffff' }`, `exposure` 1; `occlusion: off`, `shadow: off`, `fog: off`, `outline.threshold` **0.33**. Preserves `keyLight.direction`, `keyLight.color`, `ambientColor` from current; `outline.enabled` not owned. | `approximate` | Matches upstream intensities and shadow/multishadow off. Fill light vector is reset to the ChimeraX default fill direction (`lighting simple` upstream keeps current fill direction — recorded limitation of owning `lighting.fillLight`); depth-cue ramp not exposed (`fog` stays off). |
| **Full** (`chimerax-full`, `full`) | `lighting full`: key **0.7**, fill **0.3**, ambient **0.8**, `shadows: true` (2048 map, bias 0.005), `multishadow: 64` (map 1024, bias 0.01), `depth_jump: 0.03` | `model: 'multi-light'`, `ambientIntensity` **0.8**, `keyLight.intensity` **0.7**, `fillLight` intensity **0.3** (direction `FILL_SOURCE_DIR_CHIMERA`), `exposure` 1; `occlusion: { enabled: true, radius: 5, bias: 1.2 }`, `shadow: { enabled: true, steps: 8, maxDistance: 2.5, tolerance: 1.2 }`, `fog: off`, `outline.threshold` **0.33**. Preserves key direction/color and ambient color; `outline.enabled` not owned. | `approximate` | Intensities match upstream 0.7 / 0.3 / 0.8 exactly. Mol\* has no 2048² shadow map or 64-direction multishadow pass, so shadows are approximated by screen-space depth-march (`8 / 2.5 / 1.2`) + SSAO (`radius 5, bias 1.2`, 32 samples). `outline.enabled` untouched. |
| **Soft** (`chimerax-soft`, `soft`) | `lighting soft`: key **0**, fill **0**, ambient **1.5**, `shadows: false`, `multishadow: 64` (map 1024, bias 0.01), `depth_jump: 0.03` | `model: 'ambient-only'`, `ambientIntensity` **1.5**, `keyLight.intensity` **0** (`keyLight` direction/color and `ambientColor` preserved), `exposure` 1; `occlusion: { enabled: true, radius: 6, bias: 1.05 }`, `shadow: off`, `fog: off`, `outline.threshold` **0.33**. `lighting.fillLight` not in `ownedFields` (left in state, unrendered under `ambient-only`); `outline.enabled` not owned. | `approximate` | Upstream ambient **1.5** kept verbatim. 64-direction multishadow (1024 map) is approximated by Mol\* SSAO (`radius 6, bias 1.05`); ambient-only means unshaded regions are flat bright color unless Silhouette is on. |
| **Gentle** (`chimerax-gentle`, `gentle`) | `lighting gentle`: key **0**, fill **0**, ambient **1.5**, `shadows: false`, `multishadow: 64` (map **128**, bias **0.05**), `depth_jump: 0.03` | `model: 'ambient-only'`, `ambientIntensity` **1.5**, `keyLight.intensity` **0** (key direction/color and ambient color preserved), `exposure` 1; `occlusion: { enabled: true, radius: 8, bias: 1.3 }`, `shadow: off`, `fog: off`, `outline.threshold` **0.33**. `lighting.fillLight` not owned; `outline.enabled` not owned. | `approximate` | Differs from Soft by the coarser, softer multishadow map (`ms_map_size` 128 / `ms_depth_bias` 0.05 vs 1024 / 0.01), mapped to broader, lower-contrast SSAO (`radius 8, bias 1.3` vs Soft `6 / 1.05`) at the same ambient 1.5. |
| **Flat** (`chimerax-flat`, `flat`) | `lighting flat`: key **0**, fill **0**, ambient **1.45**, `shadows: false`, `multishadow: 0`, **`silhouettes: true`** (`silhouette_depth_jump: 0.01`) | `model: 'ambient-only'`, `ambientIntensity` **1.45**, `keyLight.intensity` **0** (key direction/color and ambient color preserved), `exposure` 1; `occlusion: off`, `shadow: off`, `fog: off`, **`outline: { enabled: true, threshold: 0.11 }`**. Flat is the **only** ChimeraX preset owning `effects.outline.enabled`. | `approximate` | Ambient matches upstream 1.45 (Mol\* diffuse = albedo × ambient keeps material colors readable). `depth_jump` 0.01 maps to `outline.threshold` **0.11** (0.03 → 0.33 on the other five). Outline `scale` and `color` are not preset-owned; user can still toggle Silhouette off afterwards (marks Flat `Modified`). |

Common fixed Mol\* pass parameters in `applyGraphicsToCanvasDraft` (`src/graphics/molstarProps.ts`):
- `occlusion` on: `samples: 32`, `multiScale: { name: 'off', params: {} }`, `blurKernelSize: 15`, `blurDepthBias: 0.5`, `resolutionScale: 1`, `color: Color(0x000000)`, `transparentThreshold: 0.4` (`radius`/`bias` from settings); `occlusion` off: `{ name: 'off', params: {} }`.
- `outline` on: `scale`, `threshold`, `color`, `includeTransparent: false` from `effects.outline`; `outline` off: `{ name: 'off', params: {} }`.
- `shadow` on: `{ name: 'on', params: { steps, maxDistance, tolerance } }` from `effects.shadow`; off: `{ name: 'off', params: {} }`. `cameraFog` is a **top-level** Canvas3D prop driven by `effects.fog` (presets set `fog.enabled = false`).
- `antialiasing` is not owned by presets: `'default'` → `smaa` (`edgeThreshold: 0.1`, `maxSearchSteps: 16`), `'off'` → off, `'high'` → `fxaa`. `bloom` is always `off` (no emissive materials; avoids Mol\*'s extra transparent-depth pass).
- `postprocessing.background.variant` is `horizontalGradient` with equal `topColor`/`bottomColor` = resolved background hex (solid background), and `renderer.backgroundColor` matches so AO/shadow/fog compositing stays consistent. `postprocessing.enabled = true`.

## Owned fields, preserveFields, Modified, Silhouette and legacy presets

### Owned fields (`ownedFields`) and `preserveFields`

All lists are defined in `src/graphics/presets.ts` and locked by `src/tests/unit/graphics-settings.test.ts` and `src/tests/unit/lighting-graphics-panel.dom.test.tsx`:

- `CHIMERA_MULTI_LIGHT_OWNED` (`chimerax-default`, `chimerax-simple`, `chimerax-full`):
  `lighting.model`, `lighting.ambientIntensity`, `lighting.ambientColor`, `lighting.exposure`, `lighting.keyLight`, `lighting.fillLight`, `effects.ambientOcclusion`, `effects.shadow`, `effects.fog`, `effects.outline.threshold`.
- `CHIMERA_AMBIENT_ONLY_OWNED` (`chimerax-soft`, `chimerax-gentle`):
  the same list **minus** `lighting.fillLight`.
- `chimerax-flat` owned:
  `[...CHIMERA_AMBIENT_ONLY_OWNED, 'effects.outline.enabled']`.
- `preserveFields` (`CHIMERA_DIRECTION_COLOR_PRESERVE`, on all five non-`default` ChimeraX presets):
  `lighting.keyLight.direction`, `lighting.keyLight.color`, `lighting.ambientColor`.

**Never owned by any ChimeraX preset**: `background` (custom hex or white is preserved; `syncGraphicsWithViewSettings` only mirrors `lighting.background` into `graphics.background.color` and `cameraMode` into `camera.projection` after preset application), `camera` (`projection`/`fov`), `output`, `material`, `effects.depthOfField`, `effects.antialiasing`, `effects.outline.color`, `effects.outline.scale`, and `effects.outline.enabled` (except on `chimerax-flat`).

### `Modified` detection (`isPresetModified`)

`isPresetModified(current, presetOrId)` computes `applied = applyGraphicsPreset(current, preset)`, deletes every `preserveFields` path from **both** `current` and `applied`, and deep-compares `preset.ownedFields`:

- Idempotent: `applyGraphicsPreset(applyGraphicsPreset(x, p), p)` deep-equals `applyGraphicsPreset(x, p)`, so re-applying the active preset never reports `Modified`.
- Changing `preserveFields` (`keyLight.direction`, `keyLight.color`, `ambientColor` on the five non-default presets) does **not** mark Modified; on `chimerax-default` (no `preserveFields`) changing them **does** mark Modified.
- Changing Silhouette `enabled` marks **only** `chimerax-flat` Modified; on the other five it is preserved and never marks Modified. Changing `effects.outline.threshold` marks **all six** Modified. Changing `outline.color`/`scale` or background never marks Modified.
- UI: each preset button shows its `Modified` badge (`data-testid="graphics-modified-<id>"`) only when that preset is active and `isPresetModified(graphics, preset)` is true; the container also exposes `data-active-preset` and `data-preset-modified`.

### Silhouette controls

`effects.outline` maps to Mol\* `postprocessing.outline` in `applyGraphicsToCanvasDraft`; the old `preset === 'outline' || preset === 'publication'` special case in the adapter is gone. The Silhouette fieldset (`data-testid="silhouette-section"`) provides `silhouette-toggle` (Switch for `effects.outline.enabled`) and `silhouette-color` (`effects.outline.color`). View-settings application caches by `graphicsViewFingerprint` (`JSON.stringify([backgroundHex, settings])`), and `webglcontextrestored` clears the applied-view key and re-applies full `GraphicsSettingsV1` to Mol\*.

### Five legacy MolStudio presets (kept separate)

- IDs (`legacy: true`, `source: 'molstudio'`, `compatibility: 'native'`): `classic` (`Classic`), `flat` (`Flat (legacy)`), `outline` (`Outline`), `soft-shadows` (`Soft shadows`), `publication` (`Publication`).
- Legacy owned fields (`LEGACY_OWNED_FIELDS`): `lighting.model`, `lighting.ambientIntensity`, `lighting.exposure`, `lighting.keyLight`, `lighting.fillLight` (omitted from legacy patch → removed), `effects.ambientOcclusion`, `effects.shadow`, `effects.outline` (full object: `enabled`, `scale`, `threshold`, `color`). So **legacy presets own Silhouette on/off**, unlike five of the six ChimeraX presets. Legacy presets have no `preserveFields` and do not own `effects.fog`.
- Legacy parameters come from `legacyLightingToGraphicsSettings({ preset: id, background: 'white' })` (`baseGraphicsSettings`):
  - Shared base: `model: 'classic'`, `ambientIntensity` **0.4**, `ambientColor` `#ffffff`, `exposure` 1, `keyLight` `(inclination 150°, azimuth 320°, intensity 0.6, #ffffff)` converted to a direction vector, `shadow` defaults `{ steps: 16, maxDistance: 10, tolerance: 0.8 }` (off unless enabled), `outline` defaults `{ scale: 1, threshold: 0.33, color: '#000000' }` (off unless enabled), `occlusion` `{ radius: 5, bias: 0.8 }` (off unless enabled).
  - `classic`: base as-is.
  - `flat` (legacy, named **`Flat (legacy)`**): ambient **0.9**, outline/shadow/AO off. Distinct from ChimeraX `chimerax-flat` (`id` is plain `'flat'`).
  - `outline` (legacy): base + `outline.enabled = true` (`scale 1, threshold 0.33, #000000`).
  - `soft-shadows` (legacy): base + `shadow.enabled = true` (`16 / 10 / 0.8`).
  - `publication` (legacy): ambient **0.55** + `outline.enabled = true` + `shadow.enabled = true` + `ambientOcclusion: { enabled: true, radius: 5, bias: 1.1 }`.
  - Historical no-op `renderer.interiorDarkening` write removed (pixel-identical per PR-E0 diff `0`).

### Resolution, session methods and commands

- **`findGraphicsPreset(idOrName)` lookup priority**:
  1. ChimeraX `sourceSettings.preset` keyword, case-insensitive (`'default'`, `'simple'`, `'full'`, `'soft'`, `'gentle'`, `'flat'` → `chimerax-*`; so **`'flat'` resolves to `chimerax-flat`**).
  2. Exact preset `id` for `chimerax-*` IDs and legacy IDs **other than** `'flat'` (plus `'flat'` already matched in step 1).
  3. ChimeraX display `name` (`'Default'`, `'Simple'`, `'Full'`, `'Soft'`, `'Gentle'`, `'Flat'`).
  4. Legacy non-`flat` `id` fallback (`legacy` `'flat'` is never returned by `findGraphicsPreset` — use `findLegacyGraphicsPreset('flat')` or `applyLegacyGraphicsPreset`).
- **`StudioSession.applyGraphicsPreset(id)`**: `findGraphicsPreset(id)` → `applyGraphicsPreset(work.graphics, def)` → `syncGraphicsWithViewSettings(..., work.lighting.background, work.cameraMode)`. Sets `work.lighting.preset = def.id` **only if `def.id` is a legacy ID** (`isLegacyLightingPresetId`); ChimeraX presets leave `lighting.preset` unchanged and record provenance in `graphics.preset`.
- **`StudioSession.applyLegacyGraphicsPreset(id)`**: resolves via `findLegacyGraphicsPreset(id)` directly (so `'flat'` is legacy flat here), applies its patch and **always** sets `work.lighting.preset = legacyId`. The Legacy UI buttons call this method (falling back to `applyGraphicsPreset` only on test mocks without it).
- **Commands** (`src/commands/handlers/display.ts`):
  - `lighting` (no args) prints current preset id, modified flag, model, ambient, key, fill and silhouette state. `lighting <default|simple|full|soft|gentle|flat>` applies that exact ChimeraX keyword (`lighting flat` → `chimerax-flat`, never legacy flat).
  - `style lighting, <value>`: `resolveStyleLightingPreset` checks `CHIMERAX_LIGHTING_KEYWORDS` first (so `style lighting, flat` → **`chimerax-flat`**; legacy flat requires `style lighting, Flat (legacy)` or `applyLegacyGraphicsPreset('flat')`), then `chimerax-*` IDs, then legacy `id` (`classic`, `outline`, `soft-shadows`, `publication`, plus `flat` only if reached — keywords short-circuit it), then legacy `name` (e.g. `Flat (legacy)`), then ChimeraX display `name`. Legacy resolutions update `state.lighting.preset`; ChimeraX resolutions leave it unchanged and update `graphics.preset`. No-op when preset is already active and unmodified.
  - `session.setLightingPreset(preset)` delegates to `style lighting, <preset>`, so the same keyword rules apply. `set background` / `bg_color` / `set orthoscopic` / `bg_rgb` remain working.

### UI placement and touch targets

- Lighting panel (`ToolPanel` `title="Graphics"`) leads with `ChimeraX lighting presets`: `<div class="ms-lighting-list" role="radiogroup" aria-labelledby="graphics-chimerax-label" data-testid="chimerax-preset-list">` holding six buttons in `CHIMERAX_PRESETS` order (`Default`, `Simple`, `Full`, `Soft`, `Gentle`, `Flat`), each with:
  - `role="radio"`, `aria-checked={active}`, `data-testid="graphics-preset-<id>"` (e.g. `graphics-preset-chimerax-default`), `data-chimerax-preset` and `data-graphics-preset` = `<id>`;
  - visible text `<Name> ChimeraX (approximate)` and `aria-label="<Name> ChimeraX approximate"`, `title` = preset `description`;
  - `.ms-gfx-preset-btn` with CSS **`min-height: 40px`** (`src/components/panels/panels.css`) so touch target height is ≥40 px (E2E measures `boundingBox()` after the `ms-pop-in` scale animation settles, ~300 ms).
- Legacy five live in a separate Astryx `Collapsible` (`trigger="Legacy presets"`, `defaultIsOpen`, `data-testid="legacy-preset-section"` on the outer wrapper, inner toggle `button` with `aria-expanded="true"` while open). Its content is `<div role="radiogroup" aria-label="Legacy presets">` containing five `<Button role="radio" aria-checked=... data-lighting-preset="<legacyId>" label=<name>>` controls. No ChimeraX IDs appear inside the Legacy radiogroup.

### Scene / project persistence of graphics settings

`SceneRecord.graphics?: GraphicsSettingsV1` is canonicalized with `lighting.background` and `cameraMode`. Legacy scenes/projects without `graphics` migrate via `legacyLightingToGraphicsSettings(lighting)`; legacy scene-file checksums are verified against the exact pre-migration scene shape before migrating so older exported `.molstudio-scene.json` files still load. `scenes.ts`, `project.ts`, and browser capture/recall round-trip full `GraphicsSettingsV1` (verified in E2E `Scene capture and recall round-trip GraphicsSettingsV1 in the browser`).

## Automated visual regression baselines (current 6-preset catalog)

For reproducible software-WebGL (SwiftShader) visual baselines covering all six current keywords (`default`, `simple`, `full`, `soft`, `gentle`, `flat`) across three scenes (pocket, transparent surface, electrostatics surface with legend), calibrated thresholds, perturbation self-test, manual baseline-update workflow and CI artifact locations, see [`lighting-visual-baselines.md`](./lighting-visual-baselines.md). Those baselines are MolStudio-vs-MolStudio regression checks on `ubuntu-24.04` Chromium, **not** ChimeraX reference images.

## Historical contact sheets (archived PR-E1 milestone — not current 6-preset renders)

The five JPEGs below are the original PR-E1 hardware-Metal Mol\* 5.14.0 captures. Their layout is **top row = light background `#ffffff`, bottom row = dark custom hex background `#101418`**, with **five columns left→right: Simple · Single Shadow · Soft · Full · Flat**, and the historical ambient/key intensities of that milestone (ambient 0.36 / 0.65 / 1.15 / 0.95 / 1.1, Flat outline not enabled by preset).

**Do not read them as evidence for the current catalog**: `Single Shadow` was removed when presets were aligned to the six upstream `lighting.py` keywords (`Default`, `Simple`, `Full`, `Soft`, `Gentle`, `Flat`), `Default`/`Gentle` are not in these sheets, and current `Soft`/`Full`/`Flat` use ambient 1.5 / 0.8 / 1.45 and current `Flat` enables outlines at threshold 0.11. They are kept only to document prior visual work.

1. Protein cartoon (1hsg polymer cartoon, gray70): [`chimerax-protein-cartoon.jpg`](./chimerax-protein-cartoon.jpg) — historical 5-preset sheet.
2. Molecular surface (1hsg polymer surface, default chain colors): [`chimerax-molecular-surface.jpg`](./chimerax-molecular-surface.jpg) — historical 5-preset sheet.
3. Ligand stick (1hsg `resn MK1` sticks, yellow): [`chimerax-ligand-stick-mk1.jpg`](./chimerax-ligand-stick-mk1.jpg) — historical 5-preset sheet.
4. Mixed protein–ligand (1hsg gray70 cartoon + yellow MK1 sticks): [`chimerax-mixed-protein-ligand.jpg`](./chimerax-mixed-protein-ligand.jpg) — historical 5-preset sheet.
5. Historical independent-Silhouette proof (Silhouette off vs on around old presets on light/dark backgrounds): [`chimerax-independent-silhouette.jpg`](./chimerax-independent-silhouette.jpg) — demonstrates outline on/off pairs on dark/light backgrounds, **not** current Flat ownership (current Flat turns Silhouette on by itself).

## §9.9 Acceptance criteria status (current 6-preset catalog)

| Criterion | Current status | Evidence |
| --- | --- | --- |
| Six upstream `lighting` keywords (`default`, `simple`, `full`, `soft`, `gentle`, `flat`) are the primary presets, with exact upstream intensity values (1.0/0.5/0.4; 0.7/0.3/0.8; 1.5 soft/gentle; 1.45 flat) | Implemented & unit-tested | `CHIMERAX_LIGHTING_KEYWORDS`, `CHIMERAX_PRESETS` in `src/graphics/presets.ts`; `src/tests/unit/graphics-settings.test.ts`; `src/tests/unit/lighting-graphics-panel.dom.test.tsx`. |
| `default` resets directions/colors; `simple`/`full`/`soft`/`gentle`/`flat` preserve key direction, key color and ambient color | Pass (unit + E2E) | `preserveFields` in `presets.ts`; `graphics-settings.test.ts` (`applyGraphicsPreset & isPresetModified`); `graphics-presets.spec.ts`. |
| Silhouette ownership matches upstream: only Flat enables silhouettes (`enabled: true`, threshold 0.11); other five preserve `outline.enabled` while mapping `depth_jump` 0.03 → threshold 0.33 | Pass (unit + E2E) | `ownedFields` lists; `tests/e2e/graphics-presets.spec.ts` test `Silhouette ownership follows ChimeraX rules (Flat owns it, others preserve it) and legacy IDs still work`. |
| Custom background hex and orthographic camera survive preset switches | Pass (E2E) | `tests/e2e/graphics-presets.spec.ts` (`Custom background hex and orthoscopic camera survive preset switches`). |
| Legacy 5 presets separated from ChimeraX presets, distinct legacy `flat` label (`Flat (legacy)`), legacy IDs and `style lighting` work | Pass (unit + E2E) | `LightingPanel.tsx` Legacy `Collapsible` (`legacy-preset-section`); `display.ts` `style lighting` and `lighting` handlers; `graphics-presets.spec.ts` tests 1 and 3. |
| Light and dark custom hex backgrounds both supported | Supported (renderer + archived visual check; current 6 presets not re-sheeted) | `backgroundToHex` / `horizontalGradient` + `renderer.backgroundColor` in `molstarProps.ts`; dark hex `#101418` in archived sheets. A fresh 6-column contact sheet for the current six presets remains an open documentation-only follow-up. |
| Meaningfully distinguishable presets with no inert parameters | Parameter-effect tests pass; fresh 6-preset luminance table not claimed | All presets write real `model`/`ambientIntensity`/`keyLight`/`fillLight`/`occlusion`/`shadow`/`outline` parameters consumed by Mol\*; every exposed panel slider is covered by `src/graphics/capabilities.ts` verification. No fresh 6-preset `L` numbers are invented here. |
| Touch targets ≥ 40×40 CSS px and zero `immer` / console errors on apply | Pass (E2E) | `tests/e2e/graphics-presets.spec.ts` tests 1–2 (measures `.ms-gfx-preset-btn` heights after `ms-pop-in` settles and collects non-favicon `console.error` messages). |

## Deferred / known limitations

- Real-time `IlluminationPass` ray tracing is capability-gated (`IlluminationPass.isSupported`) and modeled only as `output.mode`/`output.rayTracing` export metadata (`getUnsupportedFeatureWarnings`); presets do not toggle progressive illumination in the viewport.
- ChimeraX `depth_cue` start/end/color ramps, global material specular/shininess/metalness, shadow-map resolution/depth bias, 64-direction multishadow and upstream silhouette thickness (`silhouette_width`) have no exact global Mol\* 5.14 Canvas3D counterpart; recorded per preset in `unsupportedFields` (`SHARED_UNSUPPORTED` plus Flat's silhouette thickness note).
- Fill light direction/color are owned by multi-light presets (`Default`/`Simple`/`Full`), so `Simple` resets `fillLight.direction` to `FILL_SOURCE_DIR_CHIMERA` rather than preserving a customized fill direction (upstream `lighting simple` keeps it). Key direction, key color and ambient color are preserved via `preserveFields`.
- PyMOL recipes and a broader cross-engine preset browser remain deferred.
