# PR-E0: Mol* 5.14 Graphics Capability Audit & Surface Coloring Decision Record

- **Issue**: `Refs #22` (Phase 0 — Technical spike / capability audit)
- **Pinned Mol\* version**: `5.14.0` (`node_modules/molstar`)
- **Baseline commit at spike run**: `094f72ad9a05807c649b35c6c556b6555e06e07b`
- **Raw evidence**: [`docs/graphics/effect-pixel-spike.json`](./graphics/effect-pixel-spike.json) (`schemaVersion: 1`, generated `2026-12-28T19:50:07.033Z` / 2026-12-29 03:50 local)
- **Reproducible spike script**: `scripts/spike-graphics-effects.mjs` (standalone Playwright + Vite script, **not** run in CI)
- **Headless proof tests**: `src/tests/unit/graphics-surface-theme-spike.test.ts` (8 tests, Node environment, real `Structure` + `Mesh` + `createColors` + `ThemeRegistry`)

> **Implementation status (post-E0)**: pixel measurements and Mol* mechanism findings below are the original PR-E0 spike evidence and remain valid. Product choices sketched in E0 have since been finalized as: (a) the **six** upstream ChimeraX `lighting.py` keywords (`Default`, `Simple`, `Full`, `Soft`, `Gentle`, `Flat`, in `src/graphics/presets.ts` — see `docs/graphics/chimerax-mapping.md`); (b) domain-owned `DomainState.surfaceColoring` rendered on a **dedicated** `.../surface-coloring/rep` with **`granularity: 'vertex'`** `ColorTheme` providers for electrostatics (`ms-electrostatics`), MLP (`ms-hydrophobicity-mlp`) and KD (`ms-hydrophobicity-kd`); and (c) one unified ASCII `ElectrostaticGridV1` parser/sampler path (`src/domain/electrostatics` + `src/graphics/electrostatics/sampling.ts`). Sections 4 (Q5), 5 and 6–8 below describe that current implementation (or explicitly label superseded E0 proposals as historical).

---

## 1. GPU / Browser Environment & Pixel Methodology

### Environment (from `gpuAndWebGL` and `runtime` in the JSON)

| Property | Value |
| --- | --- |
| Browser | Google Chrome for Testing `151.0.7922.34` via Playwright (dedicated E2E port `5404`) |
| Node / OS | Node `v22.22.0`, macOS (`darwin`, `arm64`) |
| WebGL | WebGL 2.0 (`WebGL 2.0 (OpenGL ES 3.0 Chromium)`), GLSL `3.00` |
| Renderer | `ANGLE (Apple, ANGLE Metal Renderer: Apple M4, Unspecified Version)` |
| Extensions checked | `textureFloat: true`, `colorBufferFloat: true`, `depthTexture: true`, `drawBuffers: true` |
| `preserveDrawingBuffer` | `true` (enables deterministic `canvas.toDataURL('image/png')` readback) |
| Canvas size | CSS and drawing buffer both `798 × 598` px (`pixelCount = 477,204`, viewport configured `800 × 600`, DPR 1) |
| Illumination pass | `IlluminationPass.isSupported(webgl) === true`; `IlluminationPass.isEnabled(webgl, defaultProps) === false` |
| `propsRendererHasInteriorDarkeningKeyInitially` | **`false`** (`rendererParamsKeys` listed in §2.1) |
| Unexpected page errors | **`[]`** (`unexpectedPageErrors` empty — every uncaught error was the expected occlusion crash case) |

### Methodology & non-inert criterion

- **Structure / camera**: `tests/e2e/fixtures/1hsg.pdb` rendered as a standard `cartoon` representation with a fixed camera reset and no selection marks. Structure mask = pixels whose baseline Rec.709 luma differs from the corner background luma by `> 25` (**20,411** structure pixels = 4.28% of the frame).
- **Baseline** (reset via an immer-draft `setProps` before every case): `multiSample.mode = 'off'`; `postprocessing.enabled = true` with `occlusion`, `shadow`, `outline`, `dof`, `antialiasing`, `sharpening`, `bloom` all `{ name: 'off', params: {} }`; `postprocessing.background.variant = horizontalGradient` with equal `topColor = bottomColor = 0x808080`; `renderer` `ambientIntensity = 0.4`, `ambientColor = white`, `light = [{ inclination: 150, azimuth: 320, color: white, intensity: 0.6 }]`, `exposure = 1`, `backgroundColor = 0x808080`; `cameraFog` off; `illumination.enabled = false`.
- **Pixel capture**: `canvas.toDataURL('image/png')` after `>= 4` rendered frames (`extraFrames` where specified), decoded in the browser via `Image` + 2D canvas `getImageData`.
- **Diff metric**: `diffFractionGt2` = fraction of pixels where `max(|dR|, |dG|, |dB|) > 2` (8-bit 0–255 channels). `meanAbsDelta` = per-pixel mean of `(|dR|, |dG|, |dB|)`. Clip metrics: `structureWhiteClipFractionB` = fraction of structure-mask pixels in the case image with all RGB `>= 250`; `structureBlackCrushFractionB` = fraction of structure-mask pixels with all RGB `<= 5`. Baseline structure luma = `78.6829`, baseline structure white-clip = `0`, baseline structure black-crush = `0`.
- **Noise floor**: repeated baseline captures (`noiseFloorBaselineRepeat`) gave `diffFractionGt0 = 0`, `diffFractionGt2 = 0`, `meanAbsDelta = 0`, `maxAbsDelta = 0` (bit-identical, deterministic rendering on ANGLE Metal). `selfBaselineCheck` also gave all zeros.
- **Non-inert criterion**: `diffFractionGt2 > max(0.001, 3 * noiseFloor.diffFractionGt2)` = **`0.001`** (0.1% of pixels).
- **Result counts**: 42 cases total (excluding the separate progressive illumination run): **34 non-inert cases**, **7 `inertLikeCasesVsBaseline`**, and **1 expected render-crash case** (`partial-setProps-occlusion-incomplete-params`). Plus `illuminationCase` (progressive path tracing) verified separately.

---

## 2. Parameter Capability & Non-Inertness Matrix

Verdict legend:
- `native` — public Mol* 5.14 prop exists and produced a non-inert pixel change in the matrix.
- `conditional` — works only under specific modes, material/representation flags, hardware support, or (for fog) sufficiently high intensity; minimum verified setting stated explicitly.
- `unsupported-in-molstar-5.14` — key does not exist in Mol* 5.14 (or does not do what the name implies); **must not appear in E1 UI**.

### 2.1 Renderer & Lighting (`Canvas3DProps.renderer.*`)

`Object.keys(plugin.canvas3d.props.renderer)` on Mol* 5.14.0 (`rendererParamsKeys`) is exactly:
`backgroundColor`, `pickingAlphaThreshold`, `colorMarker`, `highlightColor`, `selectColor`, `dimColor`, `highlightStrength`, `selectStrength`, `dimStrength`, `markerPriority`, `xrayEdgeFalloff`, `celSteps`, `exposure`, `light`, `ambientColor`, `ambientIntensity`, `enableAnimation`. **There is NO `interiorDarkening` key.**

| Prop path | Verdict | Minimum verified visible setting / step (case ID, `diffFractionGt2`, `meanAbsDelta`) | Clip / merge notes |
| --- | --- | --- | --- |
| `renderer.ambientIntensity` | `native` | Baseline `0.4`; `0.45` (`ambientIntensity-0.45-small-step`, gt2 `0.062068`, mean `0.3175`) and `0.05` (`0.062068`, mean `2.2202`). UI step `0.05` (or `0.01` param step) is well above noise floor. | 0 white clip / 0 black crush at `0.05` and `1.2` on baseline. |
| `renderer.ambientColor` | `native` | `0xff0000` (`ambientColor-red`, gt2 `0.062068`, mean `1.7602`) vs white baseline. | No clipping. |
| `renderer.light[i].inclination` | `native` | Baseline `150` → `60` (`key-light-inclination-60`, gt2 `0.055731`, mean `1.9606`). Angle bounds `[0, 180]` deg. | Use `src/graphics/lightDirection.ts` for vector ↔ angle conversion. Always write complete light objects. |
| `renderer.light[i].azimuth` | `native` | Baseline `320` → `40` (`key-light-azimuth-40`, gt2 `0.057541`, mean `1.0015`). Bounds `[0, 360]` deg. | Same. |
| `renderer.light[i].intensity` | `native` | Baseline `0.6` → `0.7` (`key-light-intensity-0.7-small-step`, gt2 `0.052963`, mean `0.356`); `0` gives gt2 `0.055884`. Param range `[0, 5]` step `0.01`. | Partial light element `setProps` destroys color/intensity (see §2.6). |
| `renderer.light[i].color` | `native` | `0x2266ff` (`key-light-color-blue`, gt2 `0.05563`, mean `1.1378`). | Same. |
| `renderer.exposure` | `native` | Baseline `1` → `1.05` (`exposure-1.05-small-step`, gt2 `0.063204`, mean `0.2352`) and `1.8` (`0.063204`, mean `3.3632`). Param bounds `[0, 3]`. | `1.8` still gave 0 white-clip and 0 black-crush on grey cartoon (`structureMeanLuminanceB` unchanged beyond exposure curve on baseline). |
| `renderer.celSteps` | `conditional` | **Inert (`diffFractionGt2 = 0`)** on standard cartoon (`celSteps-2-non-cel-cartoon`). Only affects shaders compiled with `dCelShaded` (`apply-light-color.glsl`), driven by geometry prop `celShaded` (default `false` on `mesh`/`cylinders`/`spheres`, not a standard cartoon `typeParams` prop). | **Do not expose in E1 Graphics UI.** If a custom toon/cel mode is ever added, it must set representation/geometry `celShaded: true` first. |
| `renderer.interiorDarkening` | `unsupported-in-molstar-5.14` | `interiorDarkening-draft-0` and `interiorDarkening-partial-0.8` both `diffFractionGt2 = 0`. Key absent from `Canvas3DProps.renderer`. | **MUST NOT appear in E1 UI.** Legacy `src/engine/molstarAdapter.ts` `applyViewSettings` used to write `draft.renderer.interiorDarkening = ...` — removed in PR-E1 (`interiorDarkening` no longer appears in `src/engine/molstarAdapter.ts`). |
| `renderer.backgroundColor` | `native` (indirect when postprocessing background variant is active) | Used as canvas clear color and `uFogColor` source; visible directly when `postprocessing.background.variant.name === 'off'` or `postprocessing.enabled === false`. See §2.5 for the background-variant interaction. | When a `postprocessing.background.variant` other than `'off'` is active, `DrawPass.isTransparentBackground` returns true and the background pass paints over the clear color. Keep `renderer.backgroundColor` equal to the solid/custom viewport hex so fallback clears, AO/shadow fog blends and captures stay consistent. |

`src/graphics/lightDirection.ts` documents and tests Mol*'s exact spherical convention (`mol-gl/renderer.js` `getLight` → `Vec3.directionFromSpherical(degToRad(inclination), degToRad(azimuth), 1)`):
- `x = sin(inclination) * cos(azimuth)`, `y = sin(inclination) * sin(azimuth)`, `z = cos(inclination)`.
- Direction points **from the shaded point toward the light source** in view space. Default Mol* key light `{ inclination: 150, azimuth: 320 }` points down/front (`cos 150° = -0.866` z). Verify sign when importing external (e.g. ChimeraX) direction vectors.

### 2.2 Postprocessing Effects (`Canvas3DProps.postprocessing.*`)

All sub-effects below live under `postprocessing` and are gated by `postprocessing.enabled` (baseline `true`). Param shapes are `PD.Mapped` `{ name, params }` — when `name` changes, **always assign the full `params` object** (`{ name: 'on', params: { ... } }` or `{ name: 'off', params: {} }`).

| Prop path | Verdict | Minimum verified visible setting / step (case ID, `diffFractionGt2`, `meanAbsDelta`) | Clipping / crush / caveat notes |
| --- | --- | --- | --- |
| `postprocessing.occlusion` (SSAO) | `native` | On with `{ samples: 32, multiScale: { name: 'off', params: {} }, radius: 5, bias: 0.8, blurKernelSize: 15, blurDepthBias: 0.5, resolutionScale: 1, color: 0x000000, transparentThreshold: 0.4 }` (`occlusion-on`, gt2 `0.041982`, mean `0.3921`). Radius `5 → 6` step (`occlusion-radius-6-only` vs `occlusion-on`: gt2 `0.024891`, mean `0.1101`) is clearly non-inert. | 0 white-clip, 0 black-crush at default and `radius: 10, bias: 1.4` (gt2 `0.005027` vs baseline, mean `0.0281` — high bias weakens contrast). **Incomplete partial `params` crashes render** (§2.6). |
| `postprocessing.shadow` | `native` | On with `{ steps: 1, maxDistance: 3, tolerance: 1 }` (`shadow-on-default`, gt2 `0.008326`, mean `0.3505`). Stronger `{ steps: 32, maxDistance: 20, tolerance: 0.8 }` gives gt2 `0.051739` (vs `shadow-on-default` gt2 `0.043422`). | 0 white-clip, 0 black-crush on tested settings. `steps: 1` is a valid minimal shadow (higher `steps` softens; current ChimeraX `Full` preset uses `steps: 8, maxDistance: 2.5, tolerance: 1.2`). |
| `postprocessing.outline` (silhouette) | `native` | On with `{ scale: 1, threshold: 0.33, color: 0x000000, includeTransparent: false }` (`outline-on`, gt2 `0.019656`, mean `2.3711`). Color `0xff0000` non-inert (`outline-color-red` vs `outline-on` gt2 `0.019656`). | **Clipping/crush boundary**: `scale: 3, threshold: 0.6` (`outline-scale-3-threshold-0.6`) produced **53.285% structure black-crush** (`structureBlackCrushFractionB = 0.53285`) vs `5.198%` at `scale: 1, threshold: 0.33` — wide/thick dark outlines obscure molecular features. Keep `scale` ~`1` and moderate `threshold` for default presets. |
| `postprocessing.dof` | `native` (keep independently toggleable; validate on ortho/perspective before presets) | On with `{ blurSize: 16, blurSpread: 2.5, inFocus: 0, PPM: 8, center: 'camera-target', mode: 'sphere' }` (`dof-on-sphere`, gt2 `0.18333`, mean `4.842`). | 0 white-clip, 0 black-crush. Off when `postprocessing.enabled` is false or sub-pass `'off'`. DOF blurs depth cues — not part of any ChimeraX preset's `ownedFields` (user DOF setting is preserved across preset switches). |
| `postprocessing.antialiasing` | `native` | SMAA `{ edgeThreshold: 0.1, maxSearchSteps: 16 }` (`antialiasing-smaa`, gt2 `0.019132`, mean `0.2978`); FXAA `{ edgeThresholdMin: 0.0312, edgeThresholdMax: 0.063, iterations: 12, subpixelQuality: 0.3 }` (`antialiasing-fxaa`, gt2 `0.018575`, mean `0.1959`). | Verdict vs baseline (`antialiasing` off in baseline). Safe quality controls. |
| `postprocessing.sharpening` | `native` | `{ sharpness: 0.5, denoise: true }` (`sharpening-on`, gt2 `0.030413`, mean `0.7144`); `sharpness: 0.8` vs `0.5` (`sharpening-sharpness-0.8-vs-0.5` ref diff gt2 `0.011917`, mean `0.3399`). | Non-inert even with background variant `off` (`sharpening-only-background-off` gt2 `0.031475`). Off in `Flat`/`Simple` defaults. |
| `postprocessing.bloom` | `conditional` | **Mode-dependent**: `mode: 'emissive'`, `strength: 1, radius: 0, threshold: 0` gave **`diffFractionGt2 = 0`** (`bloom-on-default-emissive`) because the cartoon has no emissive material (`emissive` shader attribute defaults to 0). `mode: 'luminosity'` with `{ strength: 1, radius: 0, threshold: 0, transparency: true }` IS non-inert (`bloom-on-luminosity`, gt2 `0.171694`, mean `2.945`); `{ strength: 1.5, radius: 0.5, threshold: 0.2, mode: 'luminosity' }` gives gt2 `0.130489`. | Visible on ordinary non-emissive cartoon **only in `mode: 'luminosity'`** (or with emissive representation material in `'emissive'` mode). Default `off` in MolStudio (`molstarAdapter.ts` keeps bloom off to avoid extra transparent depth pass and glow halos). Not part of E1 core effects. |
| `postprocessing.background.variant` | `native` | `horizontalGradient` `{ topColor: 0x1a202c, bottomColor: 0x1a202c, ratio: 0.5, coverage: 'viewport' }` (`background-horizontalGradient-solid-blue`, gt2 `0.937932`, mean `88.1045`); `radialGradient` (`background-radialGradient`, gt2 `0.937932`, mean `83.6118`). Custom hex solid background works natively via equal `topColor`/`bottomColor` (or `variant: off` + `renderer.backgroundColor` hex). | `variant: off` is **inert vs equal-color `#808080` gradient baseline** (test-oracle equivalence — see §3). |
| `postprocessing.enabled` | `native` master switch | Toggling master `enabled` to `false` alone in baseline was inert (`diffFractionGt2 = 0`, `maxAbsDelta = 1`) **because all sub-effects were already off and background was solid `#808080`**. With any sub-effect on, `PostprocessingPass.isEnabled` gates the postprocessing path. | Expected master-switch semantics; never expose a bare "Enable postprocessing" toggle as an "effect" control in E1. |

`Canvas3DProps.multiSample` (`MultiSampleParams`: `mode: 'off' | 'on' | 'temporal'`, `sampleLevel` 0–5 giving `level²` samples, `reduceFlicker`, `reuseOcclusion`) exists in the public schema, but non-`off` MSAA cases were **not** included in the 42-case pixel matrix (baseline pinned `multiSample.mode = 'off'` to isolate postprocessing effects). If E1 exposes MSAA, prefer the pixel-verified `postprocessing.antialiasing` (`smaa`/`fxaa`) or add a dedicated pixel assertion for `multiSample.mode = 'on'`.

`Canvas3DProps.illumination` (`IlluminationParams`, progressive ray-traced `IlluminationPass`):
- Top-level `canvas3d.props.illumination` (**not** under `postprocessing`), `enabled: boolean` plus `rendersPerFrame`, `targetFps`, `steps`, `refineSteps`, `bounces`, `shadowEnable`, `denoise`, etc.
- On this GPU `IlluminationPass.isSupported(webgl)` = `true`, disabled at Mol* defaults. Setting `illumination.enabled = true` and rendering **24 frames** produced `diffFractionGt2 = 0.061615` (`diffFractionGt10 = 0.040785`, `meanAbsDelta = 0.6438`, `structureMeanLuminanceB` `78.6829 → 68.6788`, `0` white-clip / black-crush) vs baseline.
- Verdict: **`conditional`** — hardware/capability-gated (`IlluminationPass.isSupported(webgl)` and `isEnabled(webgl, props)`), progressive accumulation (needs many draw frames and resets on camera move), not part of the 6 ChimeraX raster presets (`Default`/`Simple`/`Full`/`Soft`/`Gentle`/`Flat`). Do not ship it as a primary E1 lighting preset toggle.

### 2.3 Fog & Specular — Where They Actually Live

- **Fog / depth cueing = top-level `Canvas3DProps.cameraFog`**, **NOT** `postprocessing.cameraFog`. Schema (`CameraFogParams` in `mol-canvas3d/canvas3d.js`): `{ name: 'on', params: { intensity } }` with `intensity` range `1–100`, default `15`. There is **no `cameraFog.params.color` prop**.
  - `intensity: 15` (`cameraFog-on-default-intensity-15`): `diffFractionGt2 = 0.000054`, `meanAbsDelta = 0.0002`, `maxAbsDelta = 6` — technically non-zero on 26 pixels, but **below** the `0.001` non-inert threshold (`0.000054 < 0.001`).
  - `intensity: 85` (`cameraFog-on-intensity-85`): `diffFractionGt2 = 0.057896`, `meanAbsDelta = 1.2996` — **non-inert** (verdict: `conditional` on intensity).
  - `intensity: 65` (`cameraFog-intensity-65-vs-85`): vs baseline `diffFractionGt2 = 0.03105` (`meanAbsDelta = 0.7397`) — **also non-inert vs baseline**. Fog `intensity` moves `camera.fogNear` inward: at `15`, `fogNear = 111.74 Å` vs `camera.far = 121.85 Å` and `camera.near = 54.40 Å`, so nearly the whole molecule sits in front of `fogNear`. At `65`, `fogNear = 78.01 Å`; at `85`, `fogNear = 64.52 Å`.
  - **Minimum verified non-inert fog setting from tested cases**: `intensity >= 65` (tested points: 15 sub-threshold, 65 non-inert at gt2 `0.03105`, 85 non-inert at gt2 `0.057896`; intermediate 16–64 were not sampled). For an E1 fog slider, default intensity should be `>= 65` when enabled (or map a normalized 0–1 fog slider to `65–100` so its minimum position is guaranteed non-inert).
  - **Fog color behavior (verified in `cameraFog-color-from-renderer-backgroundColor`)**: setting `renderer.backgroundColor = 0x2040c0` while `postprocessing.background.variant` remained grey `horizontalGradient #808080` produced **`0` pixel difference** vs fog-85 alone (`diffFractionGt2 = 0` vs reference). Reason: `DrawPass.isTransparentBackground` is true whenever `postprocessing.background.variant` is active (`backgroundEnabled`), so material shaders apply fog as **pre-multiplied alpha fade over the background pass** (`apply-fog.glsl`), rather than mixing with `uFogColor` (`uFogColor` is used for AO/shadow/illumination compositing and non-transparent clear paths). To get colored depth-cueing, keep `renderer.backgroundColor` and `postprocessing.background` colors matching.
- **Material specular / surface material = per-representation `typeParams.material`**, **NOT** a global `Canvas3DProps` prop. In Mol* 5.14 `material` (`Material.getParam()` in `mol-util/material.d.ts`, exposed in `cartoon.d.ts` etc.) is `{ metalness, roughness, bumpiness }` (all `[0, 1]`), and specular highlights derive from PBR GGX (`metalness`, `roughness`, and `color`) in `apply-light-color.glsl`. Changing it requires `structureRepresentation.setProps` / `updateRepresentation` per representation (and headless surface/material meshes), not `canvas3d.setProps`. **Decision for E1**: do not add a global "Specular" slider in the Graphics effects panel; if a preset needs less gloss, it can adjust renderer `ambientIntensity`/`light` or apply documented per-representation `material` overrides explicitly.

### 2.4 Remaining Inert-Like Case (`background-variant-off`) & Master Switch

Covered with full details in §3 below. (`celSteps`, `bloom` emissive, `cameraFog` 15, `interiorDarkening` ×2 — all seven `inertLikeCasesVsBaseline` cases are explained individually in §3.)

### 2.5 `cameraFog` and `illumination` Paths Cheat-Sheet for E1

```ts
// TOP-LEVEL Canvas3DProps paths (verified against Canvas3DParams and pixel matrix):
draft.cameraFog = { name: 'on', params: { intensity: 75 } }; // NOT draft.postprocessing.cameraFog
draft.illumination.enabled = true;                            // top-level progressive path tracing (conditional)
draft.postprocessing.occlusion = { name: 'on', params: { /* full params */ } };
draft.postprocessing.shadow = { name: 'on', params: { steps: 16, maxDistance: 10, tolerance: 0.8 } };
draft.postprocessing.outline = { name: 'on', params: { scale: 1, threshold: 0.33, color: 0x000000, includeTransparent: false } };
draft.postprocessing.dof = { name: 'off', params: {} };
draft.postprocessing.antialiasing = { name: 'smaa', params: { edgeThreshold: 0.1, maxSearchSteps: 16 } };
draft.postprocessing.sharpening = { name: 'on', params: { sharpness: 0.5, denoise: true } };
draft.postprocessing.bloom = { name: 'off', params: {} };
draft.postprocessing.background.variant = {
  name: 'horizontalGradient',
  params: { topColor: hexColor, bottomColor: hexColor, ratio: 0.5, coverage: 'viewport' },
};
draft.renderer.backgroundColor = hexColor;
```

### 2.6 `setProps` Merging Semantics & Crash/Blackout Findings (CRITICAL for E1 `applyViewSettings`)

We verified Mol* 5.14's implementation in `mol-canvas3d/canvas3d.js` and `mol-gl/renderer.js` and tested plain partial objects empirically:

1. **`setProps(fn)` uses immer `produce(getProps(), fn)`**: mutating the draft preserves all unassigned siblings. **Never return a new object from the recipe** — returning a fresh object while also mutating (or triggering immer's return-vs-draft rule) causes immer warnings and drops unmodified props. Mutate `draft` in place and return `void`.
2. **Plain object `setProps(obj)` does SHALLOW group merging, NOT deep merging**:
   - `canvas3d.js` runs `Object.assign(p.postprocessing, props.postprocessing)` — top-level keys of `postprocessing` (`occlusion`, `shadow`, etc.) **replace the entire sub-effect object**. A partial `params` object drops every sibling key (`samples`, `multiScale`, `bias`, `blurKernelSize`, etc.).
   - `renderer.setProps` replaces `light` arrays wholesale (`p.light = props.light`) with **zero per-element merging**.
3. **Empirical failure 1 — render crash**: `partial-setProps-occlusion-incomplete-params` (`setProps({ postprocessing: { occlusion: { name: 'on', params: { radius: 10 } } } })`):
   - Readback confirmed `occlusionParamsKeys: ["radius"]` (`multiScale`, `samples`, etc. all gone).
   - `renderErrorCount = 4` (one per render frame), error sample: **`TypeError: Cannot read properties of undefined (reading 'name')`** (pass reading `params.multiScale.name`).
   - Structure rendered black (`structureMeanLuminanceB = 3.6097`, `structureBlackCrushFractionB = 0.992798` — **99.28%** of structure pixels crushed to `<= 5` RGB). The large `diffFractionGt2 = 0.062068` for this case is a **corrupted black image**, not a working AO effect. Recovery to baseline was achieved by a subsequent full immer-draft `setProps` reset (hence `unexpectedPageErrors: []` and clean later cases).
4. **Empirical failure 2 — silent light blackout (no exception)**:
   - `partial-setProps-light-partial-element` (`setProps({ renderer: { light: [{ inclination: 60 }] } })`): readback `light0 = { "inclination": 60 }` (no `azimuth`, `color`, `intensity`), `renderErrorCount = 0`.
   - `getLight` computed `NaN` spherical direction (`azimuth = undefined`) and `NaN` scaled color (`color`/`intensity` undefined) → `uLightColor` NaN → structure rendered black (`structureMeanLuminanceB = 3.6097`, `structureBlackCrushFractionB = 0.992798`, `diffFractionGt2 = 0.062068`).
   - **Rule**: never pass partial light elements; map over existing lights or construct complete `{ inclination, azimuth, color, intensity }` objects.

**Exact safe pattern for E1 `applyViewSettings`** — mutate via immer draft, always assign **complete** nested param groups (either from complete literals or `PD.getDefaultValues(...)` spread) and never return a value:

```ts
plugin.canvas3d.setProps((draft: any) => {
  // Full occlusion param object: explicit complete 'on' params (verified in JSON) so
  // multiScale/bias/blur/etc. are never dropped.
  draft.postprocessing.occlusion = settings.ao.enabled
    ? {
        name: 'on',
        params: {
          samples: settings.ao.samples ?? 32,
          multiScale: { name: 'off', params: {} },
          radius: settings.ao.radius ?? 5,
          bias: settings.ao.bias ?? 0.8,
          blurKernelSize: 15,
          blurDepthBias: 0.5,
          resolutionScale: 1,
          color: 0x000000,
          transparentThreshold: 0.4,
        },
      }
    : { name: 'off', params: {} };

  draft.postprocessing.shadow = settings.shadow.enabled
    ? { name: 'on', params: { steps: settings.shadow.steps, maxDistance: settings.shadow.maxDistance, tolerance: 0.8 } }
    : { name: 'off', params: {} };

  draft.postprocessing.outline = settings.silhouette.enabled
    ? { name: 'on', params: { scale: 1, threshold: settings.silhouette.threshold ?? 0.33, color: settings.silhouette.color, includeTransparent: false } }
    : { name: 'off', params: {} };

  // Complete light elements only — map and spread existing entries:
  draft.renderer.light = draft.renderer.light.map((l: any, i: number) =>
    i === 0
      ? { inclination: settings.keyLight.inclination, azimuth: settings.keyLight.azimuth, color: l.color ?? 0xffffff, intensity: settings.keyLight.intensity }
      : l,
  );
  // Never touch `draft.renderer.interiorDarkening` — omit that non-existent key entirely.
});
```

Also add a unit test (handoff §5 already requires this) asserting that applying every `GraphicsSettings` preset via `applyViewSettings` mutating a mock draft produces **complete** `occlusion`/`shadow`/`outline`/`light` params with zero missing keys and zero `canvas3d` render errors.

---

## 3. Scientific Interpretation of the 7 `inertLikeCasesVsBaseline` Cases

Do **not** mislabel working Mol* features as broken. Each of the 7 cases has a concrete cause:

| Case ID | `diffFractionGt2` / `meanAbsDelta` / `maxAbsDelta` | Scientific explanation | Consequence for E1–E4 |
| --- | --- | --- | --- |
| `interiorDarkening-draft-0` | `0` / `0` / `0` | `renderer.interiorDarkening` is **not a Mol* 5.14 prop** (`propsRendererHasInteriorDarkeningKeyInitially: false`; absent from `RendererParams`). Setting it in a draft writes an unknown property onto the props snapshot which `Renderer.setProps` ignores. | Genuinely unsupported key → exclude from E1 UI and presets (`unsupportedFields` if mapped from ChimeraX/PyMOL source recipes), remove legacy no-op writes. |
| `interiorDarkening-partial-0.8` | `0` / `0` / `0` | Same non-existent key applied via plain partial `setProps` (`Object.assign` onto `p.renderer` — `Renderer.setProps` only checks known keys). | Same as above. |
| `celSteps-2-non-cel-cartoon` | `0` / `0` / `0` | `celSteps` is a real uniform (`uCelSteps`) but is only read inside `#if defined(dCelShaded)` in `apply-light-color.glsl` (`celIntensity = ceil(celIntensity * uCelSteps) / uCelSteps`). `dCelShaded` comes from geometry prop `celShaded` (default `false` in `mesh.js`/`cylinders.js`/`spheres.js`), which standard `cartoon` representation `typeParams` does not expose. | Real Mol* uniform, but inert for default cartoon → do not expose a standalone "cel steps" control in Graphics effects; only meaningful alongside an explicit cel/toon material mode. |
| `background-variant-off` | `0` / `0.4633` / `1` | Baseline already used an **equal-color** `horizontalGradient` (`topColor = bottomColor = #808080`). Switching `variant` to `'off'` makes Mol* clear with `renderer.backgroundColor` (`#808080`) instead of drawing the gradient pass. `structureMeanLuminanceB` is unchanged (`78.6829`); only background pixels shifted by at most **1/255 LSB** due to 8-bit gradient-pass rounding (`diffFractionGt0 = 0.81575`, `diffFractionGt2 = 0`). | Test-oracle equivalence, **not a broken control**. Changing to a *different* background color (`background-horizontalGradient-solid-blue`, gt2 `0.937932`) is strongly non-inert. Custom hex solid backgrounds are verified working. |
| `bloom-on-default-emissive` | `0` / `0` / `0` | Bloom in `mode: 'emissive'` extracts the material's **emissive** buffer. Standard cartoon has `emissive = 0` everywhere, so even `threshold: 0` has nothing to blur/glow. | Bloom is not broken — it is mode/emission-dependent (`conditional`). With `mode: 'luminosity'`, bloom is strongly non-inert (`bloom-on-luminosity` gt2 `0.171694`; `bloom-luminosity-strength-1.5` gt2 `0.130489` and vs `bloom-on-luminosity` ref diff gt2 `0.154611`). Keep bloom `off` by default for clean molecular rendering. |
| `cameraFog-on-default-intensity-15` | `0.000054` / `0.0002` / `6` | Fog is on and working, but intensity `15` pushes `fogNear` to `111.74 Å` (camera far `121.85 Å`, near `54.40 Å`) so only ~26 far-edge pixels exceed diff 2 — below the `0.001` non-inert threshold. `cameraFog-on-intensity-85` and `cameraFog-intensity-65-vs-85` (vs baseline gt2 `0.03105`) **are non-inert**. | `cameraFog` is `conditional` on intensity: when E1's Fog toggle is enabled, start at intensity `>= 65` (or map slider range to `65–100`) so enabling Fog always visibly affects the viewport (§1 AC: "All exposed controls visibly affect the Mol* viewport"). |
| `postprocessing-enabled-false` | `0` / `0.4633` / `1` | Baseline already had `occlusion`, `shadow`, `outline`, `dof`, `antialiasing`, `sharpening`, `bloom` all `'off'`, and equal-color `horizontalGradient` background. Disabling master `postprocessing.enabled` skips the postprocessing composite and falls back to `renderer.backgroundColor` `#808080` — same 1-LSB rounding equivalence (`maxAbsDelta = 1`, 0 structure pixels changed). | Expected master-switch semantics. E1 should not expose a redundant global "Postprocessing" switch as a preset knob; toggling individual effect groups works with `postprocessing.enabled` kept `true`. |

---

## 4. Answers to Issue #22 §8 Open Technical Decisions (Q1–Q5)

### Q1 — Which exact Mol* public API is available for SSAO, shadows, outline, fog and depth-of-field?

All four requested effects have **native public `Canvas3DProps` APIs** in Mol* 5.14 and are pixel-verified:

| Feature | Public API path | Status | Verified baseline-safe parameter set |
| --- | --- | --- | --- |
| SSAO / Ambient Occlusion | `canvas3d.setProps` draft `postprocessing.occlusion` (`name: 'on'/'off'`, `params`: `samples`, `multiScale`, `radius`, `bias`, `blurKernelSize`, `blurDepthBias`, `resolutionScale`, `color`, `transparentThreshold`) | `native` (non-inert gt2 `0.041982` at defaults) | `{ name: 'on', params: { samples: 32, multiScale: { name: 'off', params: {} }, radius: 5, bias: 0.8, blurKernelSize: 15, blurDepthBias: 0.5, resolutionScale: 1, color: 0x000000, transparentThreshold: 0.4 } }` — or lower `bias` (`1.1` used by legacy `publication` preset) with care. |
| Directional Shadows | `postprocessing.shadow` (`steps`, `maxDistance`, `tolerance`) | `native` (non-inert gt2 `0.008326` at minimal `steps: 1`) | `{ steps: 8, maxDistance: 2.5, tolerance: 1.2 }` in current ChimeraX `Full` preset (`steps: 1` verified minimal); `{ steps: 16, maxDistance: 10, tolerance: 0.8 }` in legacy presets (legacy base shadow params in `graphicsSettings.ts`). |
| Silhouette / Outline | `postprocessing.outline` (`scale`, `threshold`, `color`, `includeTransparent`) | `native` (non-inert gt2 `0.019656`) | `{ scale: 1, threshold: 0.33, color: 0x000000, includeTransparent: false }` (`threshold: 0.33` in current presets; Flat enables `outline.enabled` at `threshold: 0.11`). Avoid `scale: 3, threshold: 0.6` (53.3% black-crush). |
| Depth of Field | `postprocessing.dof` (`blurSize`, `blurSpread`, `inFocus`, `PPM`, `center`, `mode`) | `native` (non-inert gt2 `0.18333` in `mode: 'sphere'`, `center: 'camera-target'`) | Not modified by any of the 6 ChimeraX presets (`ownedFields` excludes DOF); optional independent effect (test `perspective` and `orthographic` modes in E1 integration tests). |
| Fog / Depth Cueing | **Top-level `cameraFog`** (`{ name: 'on', params: { intensity } }`), **not** `postprocessing` | `conditional` — non-inert for intensity `>= 65` (`65` → gt2 `0.03105`, `85` → gt2 `0.057896`); Mol* default `15` is below non-inert threshold | Default enabled intensity `65–75` (never `15`); pair background color with `renderer.backgroundColor` for matching fade. |
| Antialiasing | `postprocessing.antialiasing` (`smaa` / `fxaa`) — pixel-verified; `multiSample.mode` exists (`off`/`on`/`temporal`) but MSAA cases were not in the 42-case matrix | `native` for `antialiasing` (SMAA gt2 `0.019132`, FXAA gt2 `0.018575`) | SMAA `{ edgeThreshold: 0.1, maxSearchSteps: 16 }` or FXAA defaults above. |

Also verified: `renderer.ambientIntensity`, `renderer.ambientColor`, `renderer.light` (`inclination`/`azimuth`/`color`/`intensity`), `renderer.exposure`, `postprocessing.sharpening`, and custom hex `postprocessing.background.variant` are all non-inert. **Not available / not for E1 UI**: `renderer.interiorDarkening` (does not exist), `renderer.celSteps` (inert without cel-shaded geometry), global specular slider (material specular is per-representation `material` `{ metalness, roughness, bumpiness }`, not global), and `bloom` in `'emissive'` mode on non-emissive structures (inert).

### Q2 — Should Side View use proxy geometry or a second low-resolution Mol* canvas?

**Decision: SVG (or Canvas2D) 2D proxy — NO second WebGL context and no second Mol* canvas.**

- Render a vector cross-section / side-elevation schematic on `<svg>`: a simple molecule proxy outline (e.g. projected 2D bounding box / convex hull of the visible scene bounding sphere or precomputed projected atom envelope points, not full-resolution molecular surface meshes), camera eye position, viewing direction vector, perspective frustum triangle (or orthographic parallel slab rectangle), near/far clipping lines and slab window, plus current `fogNear`/`fogFar` band if fog is active.
- Use existing public state, no private Mol* internals:
  - Camera snapshot (`src/domain/scenes.ts` `CameraSnapshot`, already read via `molstarAdapter.getCameraSnapshot()` and `canvas3d.camera.state`): `mode` (`'perspective' | 'orthographic'`), `position`, `target`, `up`, `fov` (deg), `radius`, `radiusMax`, `clipFar`, `minNear`, `minFar`, `fog`.
  - Existing clipping model `src/domain/clipping.ts` (`ClippingSettings`, `normalizeClipping`, `DEFAULT_CLIPPING`) and Mol* camera planes (`camera.near`, `camera.far` — in MolStudio `applyCameraProjection` maps near/far slab distances to `radius`/`radiusMax`).
- Pure domain function `projectCameraToSideView(cameraState, clipping, sceneBounds)` (per handoff PR-E2 AC2) computes eye, forward/right/up basis (`normalize(target - position)`), perspective half-angle (`fov/2`), near/far plane positions along view axis, slab intersections, and orthographic half-width — fully unit-testable without WebGL.
- Bidirectional sync: dragging handles or editing accessible numeric inputs (`<input type="number">` / range controls with accessible labels) calls adapter-level camera/clipping setters (extending `src/engine/molstarAdapter.ts` near `setCameraSnapshot` / `applyCameraProjection`, which already update `radius`/`radiusMax`/`mode` and notify store). Throttle pointer-move updates (`requestAnimationFrame` or ~30 Hz) and commit final value on pointer-up; guard feedback loops by comparing normalized camera/clipping keys before applying (same `appliedCameraKey` pattern already in `applyCameraProjection`).
- Preserves §2 ACs: opening/closing Side View adds **no `<canvas>` element** (assert `document.querySelectorAll('canvas').length` unchanged — handoff §7), zero main-viewport layout/camera disturbance, works in both `perspective` and `orthographic` (label orthographic frustum lines as parallel projection bounds so no false perspective convergence is drawn).

### Q3 — Where should APBS/PDB2PQR run?

**Decision: standalone self-hosted HTTP electrostatics solver service (`services/electrostatics/`) under MolStudio's own backend boundary, configured by an optional self-hosted solver URL in the frontend. NO MolBridge runtime dependency, package, service, or submodule (MolBridge remains source reference only; preserve `LICENSE.MolBridge` attributions if any code is studied).**

- **Execution model**: Python 3 service (FastAPI, matching MolStudio's existing `services/tmol` Python service conventions, but **independent** so machines without `torch` never import TMol/torch code — and E4a is placing it in its own `services/electrostatics/` directory). Runs `pdb2pqr` and `apbs` binaries as child processes via `subprocess.run([...], shell=False, ...)` with argv arrays (never shell strings), isolated temp dirs with random filenames, request body / atom-count / voxel-count caps (`<= 64,000,000` voxels hard cap), wall-clock timeout that kills child processes, and structured JSON errors.
- **Service contract**:
  - `GET /health` and `GET /capabilities`: report `{ available: boolean, pdb2pqrVersion, apbsVersion, missingDependencies: string[], supportedForcefields: [...], maxGridVoxels }`. Missing `pdb2pqr` or `apbs` binary → `available: false` with explicit missing-dependency details.
  - `POST /v1/electrostatics` (or job-based `POST` + `GET /jobs/:id` + `POST /jobs/:id/cancel`): accepts input PDB/mmCIF text + validated prep/solver params, returns `.dx` (ASCII float) + JSON manifest (`formatVersion`, `units: 'kT/e'`, `temperatureK`, `lengthUnits: 'angstrom'`, `origin`, `spacing`, `dimensions`, `pdb2pqrVersion`, `apbsVersion`, `prepParams`, `solverParams`, `structureFingerprint`, `cacheKey`).
  - **Cancellation & stale protection**: frontend `Calculate / Recalculate / Cancel` uses `AbortController` to abort the HTTP fetch (or calls job cancel endpoint) **and** backend terminates child processes / marks job cancelled. Frontend also tracks a monotonically increasing `requestId`/`jobId` + expected `structureFingerprint`; late responses whose id or fingerprint no longer match the current selection are dropped and never overwrite current state.
- **Optional precomputed `.dx` upload**: supporting user-uploaded OpenDX `.dx` files via `parseDxGrid` (`src/domain/electrostatics/dx.ts`) is an implemented additional input (`Import .dx` in the Electrostatics panel, gated by a review modal — see `docs/graphics/electrostatics.md` §5) for users who ran APBS elsewhere. Requirements: user/manifest supplies units (`kT/e` default only when labeled/confirmed) and structure fingerprint is checked/confirmed against the target object (reject or warn on mismatch). It is an *additional* import path and **never** replaces the real Calculate PDB2PQR+APBS backend workflow required by AC1/DoD.
- **GitHub Pages static demo & AC6 prerequisite state**: GitHub Pages hosts only static frontend assets — it cannot run Python/APBS. Therefore the solver URL is **optional and unconfigured (or pointed at user-configured localhost/self-hosted URL) by default** on the static demo. When unconfigured, unreachable, or `capabilities.available === false`, the Electrostatics UI must enter the explicit AC6 prerequisite state: show a clear inline prerequisite message ("Electrostatics requires a self-hosted PDB2PQR + APBS service; configure a solver service URL or use local deployment docs"), disable or guard `Calculate` with an explicit prerequisite error (custom UI notice, never `window.alert`), and **never** compute fake potentials, random grids, Coulomb approximations, or per-atom charge colors masquerading as electrostatics. Unit/UI tests must assert that in AC6 state surface colors are not switched to an electrostatics colormap.

### Q4 — Electrostatic preparation defaults and force-field/charge model

Verified directly against **PDB2PQR `3.8.0`** source (`/tmp/pdb2pqr-src`, `_version.py = 3.8.0`, `config.py` `FORCE_FIELDS = ["amber", "charmm", "parse", "tyl06", "peoepb", "swanson"]`, `main.py` options) and **APBS `3.5.0`** source (`/tmp/apbs-src`, `VERSION = 3_5_0`), and cross-checked with the in-progress E4a service parameter model (`services/electrostatics/params.py` in the E4a worktree):

- **Pinned versions**: `pdb2pqr = 3.8.0` and `apbs = 3.5.0`, installed via conda-forge/micromamba (`conda install -c conda-forge pdb2pqr=3.8.0 apbs=3.5.0` — note APBS is a C binary on conda-forge, not a pip wheel; PDB2PQR can be pinned via pip `pdb2pqr==3.8.0` only in a non-conda env, otherwise prefer conda-forge pins so pip does not overwrite numpy/pdb2pqr). Record both exact versions plus PROPKA version in every result manifest.
- **Force field default: `AMBER`** (`DEFAULT_FORCEFIELD = 'AMBER'`), with `CHARMM` and `PARSE` also supported options for the first milestone (all three are supported by PDB2PQR 3.8.0 `--ff` and are the three E4a exposes; upstream `FORCE_FIELDS` also lists `tyl06`, `peoepb`, `swanson` which we do not need to expose initially).
  - CLI detail: pass **`--ff AMBER`** (argv array element `'AMBER'`, uppercase). In PDB2PQR 3.8.0 `main.py`, `--ff` `choices` are `[ff.upper() for ff in FORCE_FIELDS]` (`AMBER`, `CHARMM`, `PARSE`, …), so lowercase `amber` at the raw argv level would fail argparse choice validation before `args.ff` is lowercased internally. PDB2PQR's own upstream `--ff` default is `PARSE`, so MolStudio's `AMBER` default must always be passed explicitly and recorded in `prepParams.forcefield` (never rely on PDB2PQR's implicit default).
- **pH default: `7.0` — supported and effective only with PROPKA enabled**:
  - PDB2PQR 3.8.0 `--with-ph` defaults to `7.0` (validated range `[0, 14]`), but `--titration-state-method` defaults to **`None`** (`choices=['propka']`). When `--titration-state-method` is omitted, `--with-ph` is **not applied** to titratable residue charge states.
  - Therefore MolStudio always passes **both** `--titration-state-method propka` and `--with-ph 7.0` explicitly (E4a's `params.py` already defaults `titration_state_method: Literal['propka'] = 'propka'` and `ph = 7.0`, and `solver.py` wires all three flags). Record `propka` version and `pH` in provenance.
  - Expose `pH` in UI because it genuinely changes prep charges via PROPKA; do **not** pass `pH` into the APBS `.in` file (standard `mg-auto`/`mg-manual` Poisson-Boltzmann input has no `pH` directive).
  - Document clearly (handoff E4a note): PDB2PQR recomputes hydrogens and protonation states from its own parameters — frontend `h_add` state is not assumed to carry through prep unless explicitly exported and preserved; the exported structure serves as input coordinates/covalent topology and `prepParams` is the source of truth for protonation assumptions.
- **APBS `.in` defaults** (aligned with E4a `params.py`): `method: 'mg-auto'` (`mg-manual` optional with explicit `fglen`/`cglen` or `glen`/`spacing` per mode — never mix `mg-auto` and `mg-manual` grid-length keys), `dime = (65, 65, 65)` (default cubic grid; dimension components within `[9, 513]`, total voxels `<= 64M`), `pdie = 2.0` (protein dielectric), `sdie = 78.54` (solvent dielectric), `ionic_strength = 0.150` M (also passed as `ion 0.150` or equivalent APBS monoivalent ion spec — verify exact `.in` line generated by E4a `solver.py` and test that changing ionic strength changes `.in` bytes and result), `temperature = 298.15` K, `bcfl = 'sdh'`, `srad = 1.4` Å, `srfm = 'smol'` (or E4a's explicit default — record it). Every exposed UI parameter must be wired into argv or `.in` and covered by a test proving a parameter change alters solver input/result (and is included in `cacheKey`).
- **Grid coordinate and potential units (explicit decision, no guessing)**:
  - **Coordinates (`origin`, `delta`)**: APBS 3.5.0 writes OpenDX `origin`/`delta` in **ångströms (Å)** (`docs/using/units.rst` preferred length unit is Å; `src/mg/vgrid.c` writes `thee->hx`/`thee->xmin` directly, and APBS `Vgrid` stores Å). This resolves the handoff's cautionary note about Bohr: **generic OpenDX / other solvers (e.g. DelPhi or manually converted grids) can use Bohr**, so our parser/sampler keeps file coordinates as-is and converts via `BOHR_TO_ANGSTROM = 0.529177210903` only when the solver manifest or explicit option says `lengthUnits: 'bohr'` (E4a's `dxgrid.py` implements this exact rule). Before rendering, convert all `origin` and `delta` vectors to Å and store `origin`/`spacing` in Å in `ElectrostaticGridV1`.
  - **Potential values**: APBS `write pot dx` writes values in **`kT/e`** (thermal voltage units at solver `temperature`, default `298.15 K`, where `1 kT/e ≈ 25.6926 mV` at 298.15 K) and emits **no machine-readable `attribute "units"` header** by default (only optional `#` comments). Therefore:
    1. Unit provenance comes from the **solver service manifest/grid metadata** (`solver.temperature` + canonical `units: 'kT/e'`) and the parser rule: `parseDxGrid` defaults `units` to `DEFAULT_DX_UNITS = 'kT/e'` when `attribute "units"` (and `options.units` override) is absent, and only accepts `kT/e` / `kBT/e` / `e/kT` (case/whitespace-insensitive) which all canonicalize to `'kT/e'`; other labels (mV, kcal/mol, etc.) throw `ElectrostaticGridError('INVALID_GRID', ...)` instead of defaulting to `'unknown'` or converting silently.
    2. Legend displays the confirmed `units` (`kT/e` — the single canonical display unit in MolStudio's UI and `SurfaceColorKey`) and the current symmetric range `[-R, +R]` (`domain` `[-R, R]` in theme params). `0` maps to the exact neutral midpoint white (`rgb(255,255,255)`). Diverging direction is fixed in code, unit tests and legend text via `palettePolarityText`: default `red-white-blue` = **red negative / white 0 / blue positive**; alternative `blue-white-red` = blue negative / white 0 / red positive.
    3. `BOHR_TO_ANGSTROM = 0.529177210903` and `DEFAULT_DX_UNITS = 'kT/e'` are exported from `src/domain/electrostatics/dx.ts` (and re-exported from `src/domain/electrostatics/index.ts`); `mV` is never displayed in the UI, and the frontend exports **no** mV conversion helper (physical relation `1 kT/e ≈ 25.6926 mV` at `298.15 K` is for documentation only).
- **Provenance & no fake precision**: record PDB2PQR version, forcefield, PROPKA version, pH, `prepParams` (`dropWater`, etc.), APBS version, all `.in` parameters, input PDB byte sha256, `structureFingerprint`, grid sha256/`cacheKey`, timestamp, and software stack. Round legend readouts sensibly (e.g. 2 decimal places) — do not imply sub-voxel 5-decimal physical accuracy. AC5 requires a documented real-solver reference fixture (e.g. `1crn` or `1ubq`) generated on a machine with pinned PDB2PQR 3.8.0 + APBS 3.5.0 and compared numerically within a justified tolerance; never fabricate reference values by hand, and do not mark Electrostatics complete until that real-solver comparison passes.

### Q5 — Embed results in scene files or cache separately?

**Decision: scene files and project files store the lightweight domain `surfaceColoring` record (`SurfaceColoringState`) ONLY — never multi-megabyte grid blobs or solver tokens.**

- **Serialized state** (`DomainState.surfaceColoring` in `src/domain/surfaceColoring.ts`, cloned/normalized by `cloneSurfaceColoring` / `normalizeSurfaceColoring`; persisted on `SceneRecord.surfaceColoring` in `src/domain/scenes.ts` and on project scenes/root in `src/persistence/project.ts`, omitted when `{ kind: 'none' }`):
  - Electrostatics (`ElectrostaticsSurfaceColoring`): `{ kind: 'electrostatics', fieldKey, objectIds, targetObjectId, paletteId, domain, offset, surfaceType, probeRadius, opacity, structureFingerprint, sourceKind, jobId?, solverUrl?, showLegend? }` (defaults when normalized: `paletteId: 'red-white-blue'`, `domain: [-10, 10]`, `offset: 1.4`, `surfaceType: 'molecular-surface'`, `probeRadius: 1.4`, `opacity: 1`, `sourceKind: 'solver'`).
  - Hydrophobicity (`HydrophobicitySurfaceColoring`): `{ kind: 'hydrophobicity', scaleId, paletteId, domain, objectIds, target: 'all' | 'selection', targetKeys, fieldKey?, surfaceType, probeRadius, opacity, showLegend? }` (`fieldKey` present for MLP grids; `scaleId` `'kyte-doolittle-1982'` for KD).
  - Neither branch stores `values`, raw `.dx` text, or a solver bearer token.
- **Where grid payloads actually live**:
  - **Memory**: `electrostaticGridStore` (`src/graphics/electrostatics/sampling.ts`) holds `PreparedGridSampler` instances in a bounded LRU (`MAX_ELECTROSTATIC_GRIDS = 4` unpinned entries plus pinned entries, keyed by `gridStorageKey(grid)` = `'esg:' + sha256Hex(canonicalJson({ cacheKey, dimensions, origin, spacing, structureFingerprint }))`). `electrostaticRequestCache` (max 4) maps `electrostaticRequestCacheKey(...)` → `{ fieldKey, gridCacheKey }` without storing values.
  - **IndexedDB**: database `molstudio-surface-grids` (version 1, `src/persistence/surfaceGrids.ts`), object store `es-grids` keyed by `fieldKey`, storing `StoredEsGrid { key, savedAt, meta?: { jobId?, solverUrl? }, grid: { ...meta, values: Float32Array } }` via `saveEsGridToCache` / `loadEsGridFromCache` (soft-fail when IndexedDB is unavailable). MLP fields use store `mlp-grids` (`StoredMlpGrid { key, savedAt, origin, spacing, dimensions, values: Float32Array }`).
  - **`localStorage`**: only `molstudio.electrostatics.solverUrl` (plus theme/general UI prefs); solver token is memory-only.
- **Electrostatics scene recall (`handleElectrostaticsSceneRecall` → `rehydrateGridForDomain` in `src/graphics/electrostatics/controller.ts`)** — never calls `runtime.applyTheme` and never submits `POST /jobs`:
  1. **Memory**: `electrostaticGridStore.peek(domainEs.fieldKey)` → `pin(fieldKey)` and reuse immediately.
  2. **IndexedDB**: `loadEsGridFromCache(fieldKey)` → `isCurrent()` check → `validateElectrostaticGrid(stored.grid)` and require `!domainEs.structureFingerprint || grid.structureFingerprint === domainEs.structureFingerprint` → re-`put` + `pin` in memory, returning `{ grid, storageKey }`. (Independently, the adapter's `planSurfaceColoring` calls `requestEsGridReload(fieldKey)` and returns `{ status: 'waiting' }` whenever `peek(fieldKey)` misses; that async reload reads IndexedDB and calls `electrostaticGridStore.putAs(fieldKey, grid)` + `pin(fieldKey)` under the exact persisted `fieldKey` before `scheduleProjectionSync()`.)
  3. **Solver already-computed result**: if `solverUrl` (domain or store) and `jobId` exist, `client.getJob(jobId)` → `isCurrent()` → if `status === 'succeeded' && snap.grid`, `client.fetchJobValuesF32(jobId)` (`GET` only, downloads binary values) → `isCurrent()` → `validateElectrostaticGrid({ ...snap.grid, values }, domainEs.structureFingerprint || undefined)` → `put` + `pin` and returns `{ grid, storageKey }`. No new solve is ever queued on scene load. `rehydrateGridForDomain` itself never rebinds `fieldKey` and returns `null` immediately if `isCurrent()` is false at any checkpoint — so a superseded recall never writes the memory grid store, pins keys, mutates domain or touches controller state.
  4. **Recall generation & fieldKey/targetObjectId/structureFingerprint guards**: `handleElectrostaticsSceneRecall` increments module-level `sceneRecallGeneration` (`generation = ++sceneRecallGeneration`), captures `requestedFieldKey`, `requestedTargetObjectId` and `requestedStructureFingerprint`, and builds `isRequestCurrent()` = `generation === sceneRecallGeneration && useStudio.getState().surfaceColoring` matches `kind === 'electrostatics'` and all three captured fields. After `await rehydrateGridForDomain(...)` it re-checks `isRequestCurrent()` before doing anything; if `rehydrated.storageKey !== latestDomain.fieldKey`, it calls `session.rebindElectrostaticsSurfaceFieldKey(latestDomain.fieldKey, rehydrated.storageKey)` and then re-checks `generation`, `kind === 'electrostatics'`, `fieldKey === rehydrated.storageKey`, `targetObjectId` and `structureFingerprint` before proceeding. Overlapping recalls or recalls superseded by a scene switch / Clear / new surfaceColoring therefore discard the old result wholesale — no `applied`/`paletteId`/`staleInfo` overwrite, no `recolorTheme`.
  5. **Cache miss / structure mismatch (only when still current)**: sets `themeAttached: false` and `staleInfo = STALE_CACHE_MESSAGE` (`'Cached potential grid not available or structure changed — Recalculate'`, `src/graphics/electrostatics/controller.ts`). The panel surfaces this with a user-initiated `Recalculate` path; nothing runs in the background on scene load.
  6. **Live structure / parameter staleness after apply**: `watchElectrostaticsStructureChanges` compares `runtime.getFingerprint(targetObjectId)` against `applied.structureFingerprint` (and tracks `objectId:revision:atomCount` signature); mismatch clears the theme (`clearTheme({ hideAutoShownSurface: false })`), sets `themeAttached: false` and `STALE_PARAMS_MESSAGE`. Separately, parameter edits vs `requestedPrep` / `requestedSolver` raise the stale-parameters banner in the panel. Full rules and messages: `docs/graphics/electrostatics.md`.
- **Hydrophobicity on recall** (`docs/graphics-hydrophobicity.md`):
  - **KD (`scaleId !== 'mlp'`)**: no grid blob is needed — `planSurfaceColoring` calls `ensureHydrophobicityKdAtoms(objectId, record.atoms, coloring.scaleId)` which deterministically rebuilds the 4 Å spatial hash from current structure atoms when its signature is absent/changed, so colors restore without any cached artifact.
  - **MLP (`scaleId === 'mlp'`)**: `fieldKey` is serialized in `surfaceColoring`; `!coloring.fieldKey` returns `{ status: 'invalid' }` (no reload); if `getMlpGrid(fieldKey)` misses in memory, `planSurfaceColoring` triggers `requestMlpGridReload(fieldKey)` and returns `{ status: 'waiting' }`. The reload loads `mlp-grids` from IndexedDB via `loadMlpGridFromCache(fieldKey)`, re-registers the field under the **same** `fieldKey` via `putMlpGrid({ origin, spacing, dimensions, values }, fieldKey)`, calls `pinMlpGrid(fieldKey)` and `scheduleProjectionSync()`. While `'waiting'` or `'invalid'`, that object is not in `keep`, so `syncSurfaceColoring` removes its old `surface-coloring` rep/comp (and releases its KD spatial index if inactive) until the reload or corrected state produces a `'ready'` plan. If IndexedDB was also cleared, the user re-enables MLP from the Hydrophobicity panel to recompute locally.

---

## 5. Surface Scalar-Field Coloring Extension Point Recipe

### Decision: custom `ColorTheme.Provider` via public `ThemeRegistry` — NO custom shaders

Verified in `src/tests/unit/graphics-surface-theme-spike.test.ts` against real Mol* 5.14 APIs (`PluginContext`, real `1hsg` `Structure`, real `Mesh`, Mol*'s own `createColors` color-texture packing, `ThemeRegistry`, `createStructureRepresentationParams`):

- Uses **public, supported Mol* extension APIs**: `plugin.representation.structure.themes.colorThemeRegistry.add(provider)` / `.remove(provider)`, `PD` param definitions (all params JSON-serializable — `Color` is a number, `fieldKey` a string, `domain` an array), and `createStructureRepresentationParams` (`colorTheme.name` + `colorTheme.params` persisted in normal representation state, so scene serialization works out of the box).
- Mol* packs `theme.color(location, isSecondary)` into `tColor` textures via `createColors` (`dColorType = 'vertex'`, `'vertexInstance'`, or `'group'`) and binds them with the standard representation shaders. No custom GLSL programs, no forked shader chunks, no custom `GraphicsRenderObject` lifecycle, and color updates reuse Mol*'s `ValueCell` invalidation.
- Custom shaders would require maintaining geometry-specific material/renderable overrides per representation (surface mesh vs texture mesh), manual instance/uniform management, and shader recompiles — unjustified given that `ColorTheme` already passes exact RGB byte assertions on real `Mesh` + `createColors`.

### 5.1 Electrostatics: vertex-level field coloring (`granularity: 'vertex'` on a dedicated surface representation)

**Key mechanics proven by the tests** (`src/tests/unit/graphics-surface-theme-spike.test.ts`, `src/tests/unit/electrostatics-surface-theme.test.ts`):
- For `granularity: 'vertex'`, Mol*'s `createVertexColor` calls `locationIt.voidInstances()`, so `isPositionLocation(location)` is true and `location.position` is the **local mesh vertex coordinate** (instance matrix is *not* applied — test 1 confirmed identical colors across instances even with a non-identity `aTransform` of `(100, 200, 300)`). `location.normal` is likewise the local mesh vertex normal.
- For `granularity: 'vertexInstance'`, Mol* iterates instances and applies `aTransform`, so `location.position` is in **model/world space** (test 2 verified: translating instance 1 by `+5 Å` in `x` moved its sample out of the grid box and produced the out-of-bounds fallback color).
- **Which to use (current implementation)**: MolStudio uses `granularity: 'vertex'` exclusively and **never** uses `'vertexInstance'`. Because local mesh coordinates match PDB Å coordinates only for identity operators, `molstarAdapter.ts` `syncSurfaceColoring` (`:4394-4402`) explicitly skips electrostatics coloring for any object where `record.structure.units.some(u => u?.conformation?.operator?.isIdentity !== true)` — asymmetric symmetry instances are not colored with wrong local-frame values.

**Current implementation — `src/graphics/electrostatics/theme.ts`** (registered via `registerElectrostaticsColorTheme(plugin)`):

- Constants & params: `ELECTROSTATICS_THEME_NAME = 'ms-electrostatics'`; `PARAMS` is **not** exported as a named const (`ElectrostaticsThemeParams = typeof PARAMS`, `ElectrostaticsColorThemeProps = PD.Values<ElectrostaticsThemeParams>` are exported):
  - `fieldKey: PD.Text('')` — key into `electrostaticGridStore` (only the string key appears in theme `colorParams` and `domain.surfaceColoring.fieldKey`; grid values never enter theme params).
  - `paletteId: PD.Select(DEFAULT_ELECTROSTATICS_PALETTE, [['red-white-blue', 'Red – White – Blue'], ['blue-white-red', 'Blue – White – Red']])` — default `DEFAULT_ELECTROSTATICS_PALETTE = 'red-white-blue'`.
  - `domain: PD.Interval([-10, 10])`.
  - `offset: PD.Value(1.4)` — distance along `loc.normal` in Å (ChimeraX default 1.4 Å).
  - `fallbackColor: PD.Color(FALLBACK_POTENTIAL_COLOR)` — `FALLBACK_POTENTIAL_COLOR = Color(0x9ca3af)` (`#9ca3af`, from `./palette`).
- Exports: `ElectrostaticsThemeCoverage { total, outOfGrid, lastFieldKey }`, `getElectrostaticsThemeCoverage(fieldKey?)`, `resetElectrostaticsThemeCoverage()`, `electrostaticsColorThemeProvider` (`label: 'Electrostatic potential (kT/e)'`, `category: ColorTheme.Category.Misc`, `isApplicable: (ctx) => !!ctx.structure`), `registerElectrostaticsColorTheme(target: RegistryLike | { representation: any })` and `unregisterElectrostaticsColorTheme(target)` (idempotent via `registry.has(...)` before `add`/`remove`; `resolveRegistry` accepts a registry or resolves `plugin.representation.structure.themes.colorThemeRegistry`).

Core factory logic (verbatim behavior from `src/graphics/electrostatics/theme.ts`):

```ts
const factory: ColorTheme.Factory<ElectrostaticsThemeParams, 'vertex'> = (_ctx, props) => {
  // Hoist lookups out of the per-vertex color callback. `peek` avoids mutating
  // LRU order during theme construction; grids are immutable once stored.
  const entry = props.fieldKey ? electrostaticGridStore.peek(props.fieldKey) : undefined;
  const sample = entry ? entry.sample : null;
  const paletteColor = createPaletteColorFn(normalizePaletteId(props.paletteId), props.domain);
  const fallback = props.fallbackColor ?? FALLBACK_POTENTIAL_COLOR;
  const offset = Number.isFinite(props.offset) ? props.offset : 1.4;
  const fieldKey = props.fieldKey || null;

  return {
    factory,
    props,
    granularity: 'vertex',
    preferSmoothing: false,
    legend: undefined,
    color: (loc: Location): Color => {
      if (!sample || !isPositionLocation(loc)) {
        coverageState.lastFieldKey = fieldKey;
        coverageState.total += 1;
        coverageState.outOfGrid += 1;
        return fallback;
      }
      const p = loc.position;
      let x = p[0], y = p[1], z = p[2];
      if (offset !== 0 && loc.normal) {
        const n = loc.normal;
        x += n[0] * offset;
        y += n[1] * offset;
        z += n[2] * offset;
      }
      const value = sample(x, y, z);
      coverageState.lastFieldKey = fieldKey;
      coverageState.total += 1;
      if (!Number.isFinite(value)) {
        coverageState.outOfGrid += 1;
        return fallback;
      }
      return paletteColor(value);
    },
  };
};
```

*(MolStudio renders its own DOM legend via `SurfaceColorKey` — see `docs/graphics/electrostatics.md`; `coverageState.outOfGrid / total` feeds `electrostatics-legend-coverage` when `outOfGrid > 0` and `total > 0`. `theme.legend` is `undefined`.)*

**Representation & attachment (`molstarAdapter.ts` `planSurfaceColoring` / `syncSurfaceColoring` `:4504-4649`)**:
- Coloring lives on a **dedicated representation** per object: component `ms/proj/<objectId>/surface-coloring/comp` (a `StructureComponent` with `type: { name: 'bundle', params: bundle }` and `label: \`${record.name} surface coloring\``) and representation `ms/proj/<objectId>/surface-coloring/rep` (`StateTransforms.Representation.StructureRepresentation3D`). Domain `surface/rep` and its `colorTheme`, `masks.surface`, atom colors and overpaint layers are never touched.
- `repParams = createStructureRepresentationParams(plugin, structure, { type: surfaceType, typeParams, color: themeName, colorParams })` where:
  - `surfaceType` is `'molecular-surface'` (default; `typeParams.probeRadius = coloring.probeRadius`, default `1.4`) or `'gaussian-surface'` (`typeParams.radiusOffset = Math.max(0, coloring.probeRadius - 1.4)`).
  - Common `typeParams`: `{ alpha: coloring.opacity, solidInterior: false, smoothColors: { name: 'off', params: {} }, clip: currentClipParam() }`.
  - ES `colorParams = { fieldKey: coloring.fieldKey, paletteId: normalizePaletteId(coloring.paletteId), domain: [domain0, domain1], offset: coloring.offset }`.
  - Bundle `keys` for ES come from `polymerKeysForRecord(record)` (`molstarAdapter.ts:4497-4502`): non-solvent atoms with `isPolymer !== false` preferred, falling back to all non-solvent atoms only when that set is empty, mapped through `stripDuplicateSuffix` and deduplicated.

**Cache keys & invalidation (current behavior)**:
- Mol* re-runs `theme.color` (and rebuilds `tColor`) when `colorTheme` params or mesh geometry change. It does **not** re-run per animation frame (`createColors` runs during color update passes).
- Adapter memoization splits two signatures (`planSurfaceColoring` `:4590-4603`):
  - `geometrySig = JSON.stringify([coloring.kind, objectId, surfaceType, probeRadius, keys.length, hashKeyList(keys)])` — when unchanged, the existing surface mesh is **kept** (no surface rebuild, no component/rep rebuild).
  - `colorSig = JSON.stringify([themeName, colorParams, coloring.opacity, extraSig])` — when only `colorSig` changes (e.g. palette, `domain` range slider, `offset`, opacity, or KD index `extraSig` version), `syncSurfaceColoring` calls `updateColoringRepInPlace(repRef, plan)` (`:4618-4649`), which updates `colorTheme.params` and `type.params` (`alpha`, `smoothColors: off`, `solidInterior: false`, `clip`) in place on `repRef`. Mol*'s color pass re-evaluates `theme.color` (O(1) trilinear + palette per vertex) with **zero** network and **zero** solver requests (verified by E2E `electrostatics-surface.spec.ts` test b).

**Main-thread budget (implemented in `src/graphics/electrostatics/sampling.ts`)**:
- `theme.color` calls `entry.sample(x, y, z)` from `createPreparedGridSampler(grid)`:
  - **Hoisted per grid (once in `createPreparedGridSampler`)**: `strideX = ny*nz`, `strideY = nz`, `nx1/ny1/nz1 = n-1`, `nx2/ny2/nz2 = max(0, n-2)`, `maxExtentX/Y/Z = origin + (n-1)*spacing`, `min`/`max`/`absmax` (single linear pass over values), and `TOL = 1e-3` Å. Grid basis is axis-aligned diagonal `spacing` (enforced by `parseDxGrid` / `validateElectrostaticGrid`), so **no 3×3 matrix inversion exists at all** (no `invBasisCache` — the early standalone `.dx` helper module was deleted).
  - **Per sample**: O(1) index arithmetic (`values[(i*ny + j)*nz + k]`) and eight scalar corner reads + lerp, **zero heap allocations** in the inner loop. `sample(x, y, z)` returns `NaN` for non-finite coordinates or coordinates outside node extents by more than `1e-3` Å (theme maps `NaN` to `#9ca3af` rather than clamping); `sampleClamped(x, y, z)` always clamps fractional indices to `[0, n-1]` and uses the exact arithmetic order of domain `sampleTrilinear(..., { outside: 'clamp' })` so reference probes match bit-for-bit.
  - **`factory` hoist**: `electrostaticGridStore.peek(props.fieldKey)` is called **once per `factory` invocation** (`peek` is non-mutating so theme construction never perturbs LRU order) and `sample`/`paletteColor` are closed over. `createPreparedGridSampler` returns `{ grid, min, max, absmax, sampleClamped, sample }`.
  - **Storage bound**: `electrostaticGridStore` (`MAX_ELECTROSTATIC_GRIDS = 4` unpinned entries; pinned keys in `readonly pinned: Set<string>` are exempt from eviction; `evict()` only removes the oldest unpinned key and stops when all remaining entries are pinned, allowing size above `maxSize` in that case). Scene recall pins active grids so the active grid is not evicted.
  - Never recompute trilinear interpolation inside Mol*'s per-frame render loop; `createColors` only runs in color update passes. The unit budget is asserted in `src/tests/unit/electrostatics-surface.test.ts` (`100_000` `theme.color` calls after a 10k JIT warmup: `nonBlack === 100_000` and `elapsedMs < 300`).

### 5.2 Why `smoothColors: { name: 'off', params: {} }` and `preferSmoothing: false`?

Exact mechanism from `mol-geo/geometry/base.js` (`getColorSmoothingProps`) and `mol-geo/geometry/mesh/color-smoothing.js` (`applyMeshColorSmoothing`):

- Mol*'s surface visual defaults `smoothColors` to `'auto'`. With `'auto'`, smoothing runs when `theme.color.preferSmoothing` is truthy and `resolution < 3`, multiplying `resolution` by a smoothing factor and `stride` (`2` or `3`). With `'on'` it always runs (when `resolution < 3`) with `resolutionFactor`/`sampleStride`.
- `applyMeshColorSmoothing` is a **GPU spatial color-averaging pass** that samples vertex neighborhoods (`colorData` + positions + group buffer) and writes a smoothed `tColor` (or `tColorGrid` volume texture). It explicitly checks `isSupportedColorType(x)` = `x === 'group' || x === 'groupInstance'` — so for `'vertex'` themes it returns immediately (a Mol* internal guard).
- **Current implementation (all three surface coloring modes)**: electrostatics (`ms-electrostatics`), hydrophobicity MLP (`ms-hydrophobicity-mlp`) and hydrophobicity KD (`ms-hydrophobicity-kd`) **all** use `granularity: 'vertex'` on the dedicated `surface-coloring` representation, with `preferSmoothing: false` in each theme factory **and** `typeParams.smoothColors = { name: 'off', params: {} }` in both initial `createStructureRepresentationParams` and `updateColoringRepInPlace`. Even though Mol*'s `isSupportedColorType` guard makes GPU smoothing a no-op for `'vertex'`, MolStudio sets both explicitly so behavior never depends on that internal guard, `resolution` is never multiplied by a smoothing factor, and exact per-vertex scalar→palette mapping is preserved. The earlier `'group'` overpaint/mask design (and the old `domain surface/rep` overpaint path) has been superseded by the dedicated `surface-coloring` representation.

### 5.3 Hydrophobicity: vertex-level MLP and KD `ColorTheme`s on the dedicated coloring surface

Module: `src/graphics/surfaceProperties/hydrophobicity/colorThemes.ts` (registered via `registerHydrophobicityColorThemes(plugin)` in `syncSurfaceColoring`; unregistered via `unregisterHydrophobicityColorThemes`). Both themes use `granularity: 'vertex'`, `preferSmoothing: false`, `legend: undefined` (`SurfaceColorKey` DOM legend is used instead), `category: ColorTheme.Category.Misc`, `isApplicable: (ctx) => !!ctx.structure`, and share `HYDROPHOBICITY_FALLBACK_COLOR = Color(0xb8b8b8)` (`UNMAPPED_HYDROPHOBICITY_COLOR` = `'#b8b8b8'`). Neither theme touches domain `masks.surface`, atom colors or overpaint. Full spec, palettes and panel testids: `docs/graphics-hydrophobicity.md`.

1. **MLP theme — `HYDROPHOBICITY_MLP_THEME_NAME = 'ms-hydrophobicity-mlp'`** (`label: 'MLP lipophilicity potential'`, exported provider `hydrophobicityMlpColorThemeProvider`):
   - `MLP_PARAMS` (module-private): `fieldKey: PD.Text('')`, `paletteId: PD.Select<HydrophobicityPaletteId>('lipophilicity', PALETTE_OPTIONS)`, `domain: PD.Interval([-20, 20])`, `fallbackColor: PD.Color(HYDROPHOBICITY_FALLBACK_COLOR)`. `PALETTE_OPTIONS` = `['lipophilicity', 'Lipophilicity (teal – white – gold)']`, `['blue-red', 'Blue – White – Red']`, `['gold-teal', 'Teal – Ivory – Gold']` (`normalizeHydrophobPaletteId` defaults unknown ids to `'lipophilicity'`).
   - `mlpFactory` hoists `field = props.fieldKey ? getMlpGrid(props.fieldKey) : undefined` (from `@/domain/mlpField`) and `colorForValue = createHydrophobicityColorFn(props.paletteId, props.domain)` once per factory call.
   - `color(loc)`: `!field || !isPositionLocation(loc)` → `fallback`; otherwise samples `sampleMlpField(field, loc.position[0], loc.position[1], loc.position[2])` at the **bare vertex position with NO normal offset** (matching ChimeraX `mlp`, which calls `color_sample` on surface vertices — `sampleMlpField` itself returns `NaN` outside grid node extents beyond `1e-4` Å); non-finite value → `fallback`; else `colorForValue(value)`.
   - Adapter params (`planSurfaceColoring` when `coloring.kind === 'hydrophobicity' && coloring.scaleId === 'mlp'`): `colorParams = { fieldKey, paletteId: coloring.paletteId, domain }`. If `fieldKey` is missing, `planSurfaceColoring` returns `{ status: 'invalid' }` (no reload). If `fieldKey` is missing from in-memory MLP store, adapter triggers `requestMlpGridReload(fieldKey)` (IndexedDB `mlp-grids` → `putMlpGrid(..., fieldKey)` + `pinMlpGrid`) and returns `{ status: 'waiting' }` until available.

2. **KD theme — `HYDROPHOBICITY_KD_THEME_NAME = 'ms-hydrophobicity-kd'`** (`label: 'Kyte–Doolittle hydropathy'`, exported provider `hydrophobicityKdColorThemeProvider`):
   - `KD_PARAMS` (module-private): `objectId: PD.Text('')`, `scaleId: PD.Text(KYTE_DOOLITTLE_SCALE_ID)` (`'kyte-doolittle-1982'`), `paletteId: PD.Select<HydrophobicityPaletteId>('blue-red', PALETTE_OPTIONS)` (default `'blue-red'`), `domain: PD.Interval([-4.5, 4.5])`, `fallbackColor: PD.Color(HYDROPHOBICITY_FALLBACK_COLOR)`.
   - **Per-object spatial hash index** built by the adapter before planning (`planSurfaceColoring` calls `ensureHydrophobicityKdAtoms(objectId, record.atoms, coloring.scaleId)`):
     - Indexed atoms (`prepareHydrophobicityKdAtoms`): skip `a.isPolymer === false || a.isSolvent || a.isHydrogen` and non-finite `x/y/z`; store `{ x, y, z, value: hydrophobicityValueForResidue(a.resn, scaleId), mapped: isMappedHydrophobicityResidue(a.resn, scaleId) }` into bucket `"${Math.floor(x/4)},${Math.floor(y/4)},${Math.floor(z/4)}"` (`KD_CELL_SIZE = 4`, `KD_CUTOFF = 4` Å). Each build assigns `version = ++kdVersionCounter` and records `count`.
     - Signature reuse (`ensureHydrophobicityKdAtoms`): `sig = \`${scaleId}|${count}|${coordHash}\`` where `coordHash` is a 32-bit integer hash (`Math.imul(hash, 31) ^ Math.round(x*100)*73856093 ^ Math.round(y*100)*19349663 ^ Math.round(z*100)*83492791`) over indexed atoms; if signature matches existing index, returns `{ version: existing.version, rebuilt: false }` without rebuilding, else rebuilds (`rebuilt: true`).
     - `sampleKdValue(objectId, x, y, z)`: looks up the 3×3×3 neighboring buckets around the query bucket, searches atoms with squared distance `<= cutoff^2` (`bestD2` initialized to `r2`), and returns `best.value` only if a best atom was found **and** `best.mapped` is true; otherwise returns `null`. (So an unmapped residue like `MSE` under KD — which is not among the 20 standard amino acids in the KD scale even though `MLP_FI_TABLE.MSE` assigns fragment parameter `0.6601` to atom `SE` — returns `null` → `#b8b8b8`, never `palette(0)`. `MISSING_HYDROPHOBICITY_VALUE = 0` exists in domain scales only as a scalar placeholder and is never colored as `0`.)
     - `kdFactory.color(loc)`: `!isPositionLocation(loc)` → `fallback`; else `sampleKdValue(props.objectId, p[0], p[1], p[2])` — **no normal offset** — `null` → `fallback`, else `colorForValue(value)`.
     - Adapter params: `colorParams = { objectId, scaleId: coloring.scaleId, paletteId: coloring.paletteId, domain }` and `extraSig = kd.version`. Because `extraSig` is inside `colorSig`, a rebuilt KD index (structure coordinate change or scale change) changes `colorSig` and triggers `updateColoringRepInPlace` even when `themeName`/`colorParams` strings did not change. Objects no longer actively using KD have their spatial hash released via `clearHydrophobicityKdAtoms(objectId)` in `syncSurfaceColoring` (`kdActiveIds` vs `kdIndexedObjects`).

3. **Bundle target keys & shared palette mapping**:
   - For both hydrophobicity branches, `planSurfaceColoring` uses non-empty `coloring.targetKeys[objectId]` mapped through `stripDuplicateSuffix` and deduplicated (`new Set`), falling back to `polymerKeysForRecord(record)` only when `targetKeys[objectId]` is empty. Objects in `coloring.objectIds` that are missing or hidden (`obj.visible === false` or `objectVisible.get(objectId) === false`), duplicated within `objectIds` (deduplicated via a `seen` set), or whose `planSurfaceColoring` result is not `'ready'` (`{ status: 'waiting' | 'invalid' }` — grid still rehydrating in memory, missing `fieldKey`, non-identity ES unit operator, `keys.length === 0`, `createStructureRepresentationParams` threw, or `bundleForStructure` returned `null`) **never enter `keep`**. Consequently `syncSurfaceColoring`'s cleanup pass deletes their `coloringNodes` `rep`/`comp` refs (`deleteRefs([node.repRef, node.compRef])`) so an old grid's coloring rep is never left on screen over a scene switch or unresolved reload; once reload completes (`scheduleProjectionSync()`) or state becomes valid, a `'ready'` plan re-attaches and enters `keep`. Domain `surface/rep`, `masks.surface`, atom colors and `surface/overpaint` are never touched.
   - `createHydrophobicityColorFn(paletteId, domain)` (exported) pre-extracts `[r,g,b]` channel triples of `palette.negativeColor` / `midpointColor` / `positiveColor` via `getHydrophobicityPalette(normalizeHydrophobPaletteId(paletteId))` and clamps `value` to `[min, max]` (`min = finite(domain[0]) ? domain[0] : -4.5`, `max = finite(domain[1]) && domain[1] > min ? domain[1] : 4.5`): `v <= 0` lerps `negative → midpoint` by `(v - min) / (0 - min)` (or `1` if `min === 0`); `v > 0` lerps `midpoint → positive` by `v / max` (or `0` if `max === 0`); `lerp` clamps `t` to `[0, 1]` and rounds each channel with `Math.round` into `Color.fromRgb`. Non-finite input to `colorForValue` returns `HYDROPHOBICITY_FALLBACK_COLOR`.
   - Other exports from `colorThemes.ts`: `HydrophobicityAtomLike`, `HydrophobicityMlpThemeParams` / `HydrophobicityMlpThemeProps`, `HydrophobicityKdThemeParams` / `HydrophobicityKdThemeProps`, `getHydrophobicityKdIndexInfo(objectId): { count, version }`, `prepareHydrophobicityKdAtoms(objectId, atoms, scaleId?): number`.

---

## 6. Helper & Parser Summary for Downstream PRs

### `src/graphics/lightDirection.ts` (pure, no Mol* runtime dependency)

Exported constants, types and signatures:
- `MOLSTAR_LIGHT_ANGLE_LIMITS`: `{ inclination: { min: 0, max: 180 }, azimuth: { min: 0, max: 360 } } as const`
- `interface LightAngles { inclination: number; azimuth: number }`
- `type Vec3Tuple = [number, number, number]`
- `molstarLightAnglesToDirection({ inclination, azimuth }: LightAngles): Vec3Tuple`
- `directionToMolstarLightAngles(direction: ArrayLike<number>): LightAngles` — returns `inclination` in `[0, 180]`, `azimuth` in `[0, 360)`; throws `Error('Light direction vector must be finite and non-zero.')` on zero/non-finite vector.

### Electrostatic `.dx` parsing, validation and sampling — one unified frontend path

The earlier standalone `.dx` helper module under `src/graphics/` has been **deleted**. Frontend code has a **single** ASCII `.dx` parser, `ElectrostaticGridV1` type, validator and trilinear sampler, aligned with the Python backend parser `services/electrostatics/dxgrid.py`.

#### `src/domain/electrostatics/dx.ts` (re-exported from `@/domain/electrostatics` / `src/domain/electrostatics/index.ts`)

- **Constants**: `BOHR_TO_ANGSTROM = 0.529177210903`, `DEFAULT_DX_UNITS = 'kT/e'`.
- **`ParseDxGridOptions`** (`src/domain/electrostatics/dx.ts`, type re-exported from `index.ts`):
  - `lengthUnits?: 'angstrom' | 'bohr'` (default `'angstrom'`; anything else throws `INVALID_GRID`).
  - `units?: string` (explicit canonical unit override; otherwise `attribute "units"` header, else `'kT/e'`).
  - `structureFingerprint?: string` (default `'unassigned'`).
  - `prepParams?: Record<string, string | number | boolean>` (default `{}`).
  - `solverName?: 'APBS'` (default `'APBS'`), `solverVersion?: string` (default `'unknown'`), `solverParameters?: Record<string, unknown>` (default `{}`).
  - `createdAt?: string` (default current `new Date().toISOString()`), `cacheKey?: string` (default `computeElectrostaticCacheKey({ structureFingerprint, prepParams, solverName, solverVersion, solverParameters })`).
  - `provenance?: ElectrostaticGridV1['provenance']` (shallow-merged into `provenance` after the defaults `dxLengthUnits: lengthUnits`, `dxUnitsHeader: options.units !== undefined ? null : headerUnits`, `valuesOrder: 'z-fastest (idx = (i*ny + j)*nz + k)'`, `bohrToAngstrom: BOHR_TO_ANGSTROM`; `deltaVectors` in Å is then assigned onto `grid.provenance`).
- **`parseDxGrid(text: string, options: ParseDxGridOptions = {}): ElectrostaticGridV1`** — ASCII OpenDX text only (non-string or whitespace-only input throws `ElectrostaticGridError('INVALID_GRID', ...)`):
  - Normalizes `\r\n` and `\r` to `\n`; skips blank lines and `#` comments. A pre-pass scans `attribute` lines containing `attribute "units"` (`attribute "units" (string )?"<value>"`, case-insensitive) for `headerUnits` (stops at first match).
  - Header lines: `object \S+ class gridpositions counts nx ny nz` (case-insensitive, positive integer regex `\d+` with `nx, ny, nz > 0` check); `origin x y z` (malformed origin → `INVALID_GRID`); exactly 3 `delta a b c` lines (`> 3` delta lines → `INVALID_GRID`, `!== 3` at end → `INVALID_GRID`).
  - Data section starts at either `object \S+ class array ...` (must contain `data follows` case-insensitively, otherwise `INVALID_GRID` immediately; if `items <n>` is present and `dimensions` already known and `n !== nx*ny*nz`, the loop `continue`s to look for a later matching array — e.g. skipping a positions array; `rank` if present must be `0` or `1`; `type` if present must be `float` or `double` case-insensitively, else `INVALID_GRID`) **or** `field = data` line. If `expectedItems` was set it must equal `nx*ny*nz`.
  - Value lines read from the line after the array/`field` header until a line (trimmed, case-insensitive) starting with `attribute`, `object`, `component`, `field`, or `end`, or EOF. Blank/`#` lines skipped. Every whitespace-separated token must match `/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/` and be finite (`parseFloatToken` rejects `NaN`/`Infinity`/garbage/binary via `INVALID_GRID`). Exceeding `nExpected` or ending with fewer than `nExpected` values throws `INVALID_GRID`. Values are stored as `number[]`, `z`-fastest `(i*ny + j)*nz + k`.
  - Units/coordinates: `factor = lengthUnits === 'bohr' ? BOHR_TO_ANGSTROM : 1.0`; `origin` and diagonal `spacing` multiplied by `factor`. Off-diagonal delta components must satisfy `|c| <= 1e-6 * maxRawSpacing` where `maxRawSpacing = max(|all delta components|) || 1.0` (else `INVALID_GRID` non-axis-aligned); diagonal deltas must be finite and `> 0` (else `INVALID_GRID`). `normalizeUnits(options.units ?? headerUnits)` returns `'kT/e'` for `undefined`/`null` or for `trim().replace(/\s+/g,'').toLowerCase()` in `{'kt/e', 'kbt/e', 'e/kt'}`, and throws `INVALID_GRID` for anything else (including `'mV'`).
  - All parse failures throw `new ElectrostaticGridError('INVALID_GRID', message)` (`ElectrostaticGridError` has `code: 'INVALID_GRID' | 'FINGERPRINT_MISMATCH'`). The final line is `return validateElectrostaticGrid(grid, options.structureFingerprint);`.
- **`validateElectrostaticGrid(raw: unknown, expectedFingerprint?: string): ElectrostaticGridV1`** (`src/domain/electrostatics/validate.ts`, re-exported from `index.ts`): validates `formatVersion === 1`, positive integer `dimensions` (safe-integer product), finite `origin`, finite positive `spacing`, non-empty `units`, `values` (`number[]` or TypedArray) of exact length `nx*ny*nz` with all finite entries, non-empty `structureFingerprint` (throws `ElectrostaticGridError('FINGERPRINT_MISMATCH', ...)` if `expectedFingerprint !== undefined` and mismatched), `prepParams` plain object of finite string/number/boolean values, `solver.name`/`solver.version` non-empty strings + `solver.parameters` object, ISO-8601 `createdAt`, non-empty `cacheKey` — returns the typed grid unchanged (no value copying).
- Python counterpart: `services/electrostatics/dxgrid.py` — `BOHR_TO_ANGSTROM = 0.529177210903`, `DEFAULT_DX_UNITS = "kT/e"`, `parse_dx(text: str, *, length_units: str = "angstrom", units_override: str | None = None) -> dict[str, Any]`.

#### `src/domain/electrostatics/interpolate.ts` (re-exported from `@/domain/electrostatics`)

- **`sampleTrilinear(grid: ElectrostaticGridV1, x: number, y: number, z: number, options?: SampleTrilinearOptions): number`**
- `SampleTrilinearOptions` (`src/domain/electrostatics/types.ts`, re-exported): `{ outside?: 'reject' | 'clamp' }` (default `'reject'`).
  - Non-finite `x`/`y`/`z` or `outside` outside `'reject' | 'clamp'` → `RangeError`.
  - `'reject'`: fractional coordinate `(coord - origin) / spacing` outside `[-1e-9, n - 1 + 1e-9]` (`1e-9` is a **fractional-node** tolerance, not Å) throws `RangeError`; afterwards fractional coords are clamped to `[0, n - 1]` to guard exact-boundary float rounding.
  - `'clamp'`: fractional coordinates clamped directly to `[0, n - 1]`.
  - O(1) trilinear interpolation on `values[(i * ny + j) * nz + k]` (`strideY = nz`, `strideX = ny * nz` precomputed per call; handles `n[axis] === 1` with `lo = hi = t = 0`). Call `validateElectrostaticGrid(grid, expectedFingerprint)` once before sampling many vertices — `sampleTrilinear` intentionally does not re-validate the whole grid per point.

#### `src/graphics/electrostatics/sampling.ts` (graphics-layer store & precomputed samplers)

- **`PreparedGridSampler`** / **`createPreparedGridSampler(grid: ElectrostaticGridV1): PreparedGridSampler`**: returns `{ grid, min, max, absmax, sampleClamped(x,y,z), sample(x,y,z) }`. Precomputes strides, `n-1` / `max(0, n-2)` bounds, max node extents in Å, single-pass `min`/`max`/`absmax` (`min = max = 0` if no finite min found). `sample` returns `NaN` for non-finite coords or outside node extents by `> 1e-3` Å (`TOL = 1e-3` Å); inside tolerance it delegates to the same clamped interpolation closure as `sampleClamped`. `sampleClamped` always clamps fractional indices to `[0, n-1]` and matches domain `sampleTrilinear(..., { outside: 'clamp' })` bit-for-bit.
- **`gridStorageKey(grid: ElectrostaticGridV1): string`**: `'esg:' + sha256Hex(canonicalJson({ cacheKey, dimensions: [...], origin: [...], spacing: [...], structureFingerprint }))` (uses `canonicalJson` and `sha256Hex` from `@/domain/electrostatics`, which also exports `computeElectrostaticCacheKey` and `type CacheKeyInput`).
- **`MAX_ELECTROSTATIC_GRIDS = 4`**, **`ElectrostaticGridStore`** (insertion-ordered `Map` LRU for `PreparedGridSampler`):
  - Constructor `constructor(maxSize: number = MAX_ELECTROSTATIC_GRIDS)` (`maxSize` coerced to `Math.max(1, Math.floor(maxSize))`); fields `readonly pinned: Set<string>`, `readonly maxSize: number`; getter `size`.
  - Methods: `pin(fieldKey)` (adds to `pinned` only if currently in store), `unpin(fieldKey)`, `put(grid): string` (computes `gridStorageKey`, deletes old entry if present, appends fresh sampler, runs `evict()`, returns key), `putAs(fieldKey, grid): void` (same re-insertion under caller-supplied key, ignores empty key), `get(fieldKey)` (refreshes LRU order by delete+re-set), `peek(fieldKey)` (non-mutating lookup — used by theme factories), `has(fieldKey)`, `findByGridCacheKey(cacheKey)` (linear search returning `{ fieldKey, entry } | undefined`), `delete(fieldKey)` (also removes from `pinned`), `clear()` (clears entries and `pinned`), `keys()`.
  - Eviction (`evict`): while `entries.size > maxSize`, removes the **oldest unpinned** key in insertion order; if no unpinned entry exists, breaks (so pinned grids are never evicted even if `size > maxSize`).
- **`electrostaticGridStore`** singleton (`new ElectrostaticGridStore(MAX_ELECTROSTATIC_GRIDS)`).
- **Request-level key cache (keys only, never grid values)**: `ElectrostaticRequestCacheInput { structureFingerprint, prepParams, solverParameters, solverVersion }`, `electrostaticRequestCacheKey(input)` → `'esreq:' + sha256Hex(canonicalJson(input))`, `ElectrostaticRequestCache` (`lookup(requestKey, grids)` checks `grids.peek(rec.fieldKey)` (non-mutating on the grid store) and `sampler.grid.cacheKey === rec.gridCacheKey`, refreshing only the request cache's own LRU order on hit; `put(requestKey, fieldKey, gridCacheKey)` evicts oldest entries above `maxSize`; `clear()`), singleton `electrostaticRequestCache` (size 4).
- Bounding-box helpers also exported: `BoundingBox`, `gridBoundingBox(grid)` (node extents in Å), `atomsBoundingBox(atoms)` (`null` for empty list, min/max component scan over input atoms), `gridCoversBoxFraction(gridBox, structureBox)` (fraction of structure bbox volume overlapped by grid bbox, `0` if `!structureBox`, clamped to `[0, 1]`).

---

## 7. Owner Product Decisions (Pre-Approved by Orchestrator, User Pre-Authorized)

The following product decisions are **resolved** for #22 and must not be re-litigated in E1–E4b:

1. **Custom hex viewport background vs light-only chrome**: MolStudio chrome stays **light-only** (`src/domain/lighting.ts` `normalizeBackgroundSetting` maps named `'dark'` (case/whitespace-insensitive) to `DEFAULT_BACKGROUND = 'white'`, and `src/domain/graphicsSettings.ts` applies this normalization to `g.background.color`, while accepting custom `#rgb` / `#rrggbb` hex backgrounds lowercased/trimmed). A **custom hex viewport background** (e.g. `#101418` or `#1a202c`) **is allowed and supported**. `applyGraphicsToCanvasDraft(draft, settings, backgroundHexOverride?)` (`src/graphics/molstarProps.ts:39-168`) computes `bgHex = backgroundToHex(backgroundHexOverride ?? g.background.color)`, `bgInt = hexColorToNumber(bgHex)`, and writes **both** `draft.renderer.backgroundColor = Color(bgInt)` (`:64`, Mol* `Color` number so clear color/fog/AO compositing match) and `draft.postprocessing.background = { ...(prev ?? {}), variant: { name: 'horizontalGradient', params: { topColor: Color(bgInt), bottomColor: Color(bgInt), ratio: 0.5, coverage: 'viewport' } } }` (`:150-163`). Validate the 6 current ChimeraX presets (`Default`, `Simple`, `Full`, `Soft`, `Gentle`, `Flat`) on both light and custom dark hex backgrounds (see `docs/graphics/chimerax-mapping.md` and `tests/e2e/graphics-presets.spec.ts`).
2. **Scene files store reference/fingerprint summary, not new multi-MB field data**: electrostatic and hydrophobicity scene/project state stores only the lightweight `DomainState.surfaceColoring` (`SurfaceColoringState` in `src/domain/surfaceColoring.ts`, cloned via `cloneSurfaceColoring` and validated via `normalizeSurfaceColoring`, serialized as `SceneRecord.surfaceColoring` in `src/domain/scenes.ts` and project scenes in `src/persistence/project.ts`): parameter summary (`paletteId`, `domain`, `offset`, `surfaceType`, `probeRadius`, `opacity`, `showLegend?`), target ids (`objectIds`, `targetObjectId` for ES, or `target`/`targetKeys` for hydro), `structureFingerprint` (ES), `sourceKind` (ES) and optional provenance/locator fields `jobId?`, `solverUrl?` (ES) or `fieldKey?` (ES and hydro-MLP). Grid values (`Float32Array`/`number[]`) are **never** embedded in scene/project JSON, and solver tokens are **never** persisted. Grid blobs live in memory LRU (`electrostaticGridStore`, max 4 unpinned + pinned) and IndexedDB (`molstudio-surface-grids` v1 stores `es-grids` and `mlp-grids`) and are restored by memory → IndexedDB → solver `GET` (`getJob` + `fetchJobValuesF32`) lookup (never a new `POST /jobs` on recall); missing cache or stale fingerprint sets `themeAttached: false` and `staleInfo = STALE_CACHE_MESSAGE` with an explicit user-triggered `Recalculate` path (see Q5 and `docs/graphics/electrostatics.md`).
3. **Optional self-hosted solver URL configuration**: the frontend supports configuring an optional self-hosted electrostatics solver service URL (settings/panel config persisted in local preferences, not hardcoded). When unset or unreachable (including the GitHub Pages static demo), Electrostatics displays the explicit AC6 prerequisite state and never fabricates values. User-uploaded `.dx` is supported as an optional additional input, never replacing the real Calculate backend workflow.

---

## 8. Handoff Notes by Next-Phase PR

- **PR-E1 (Graphics foundation)**:
  - Props that **must NOT** appear in the Graphics UI: `interiorDarkening` (legacy writes in `src/engine/molstarAdapter.ts` `applyViewSettings` have been **removed** — do not reintroduce), `celSteps` (standalone control), a global specular slider (`material` is per-representation), a standalone `cameraFog.params.color` prop (does not exist), and a bare `postprocessing.enabled` toggle marketed as an effect.
  - Verified non-inert controls & minimum steps: `ambientIntensity` step `0.05` (0.4→0.45 verified); key light `inclination`/`azimuth` (use `lightDirection.ts`), `intensity` step `0.05`/`0.1` (`0.6→0.7` verified), `color`; `exposure` step `0.05` (`1→1.05` verified); `postprocessing.occlusion` (radius step `1` Å: `5→6` verified; always full params object); `postprocessing.shadow` (`steps: 1` minimum already non-inert); `postprocessing.outline` (keep `scale` ≈ 1 to avoid >50% black-crush at `scale: 3`); `postprocessing.dof` (`sphere` mode verified); `postprocessing.antialiasing` `smaa`/`fxaa`; `postprocessing.sharpening`; `cameraFog` **at `intensity >= 65`** (top-level `cameraFog`, not under `postprocessing`).
  - Always apply via `setProps(draft => { ... })` mutating draft in place (never returning an object) and assigning **complete** `{ name, params }` groups and complete `light` objects (§2.6).
  - Custom hex background sets both `postprocessing.background` and `renderer.backgroundColor` (§7.1). `illumination.enabled` is top-level progressive path tracing, `conditional` on `IlluminationPass.isSupported`, not in the 6 ChimeraX raster presets.
- **PR-E2 (Side View)**: SVG/Canvas2D proxy only (no second WebGL context or canvas element); pure `projectCameraToSideView(cameraState, clipping, sceneBounds)` domain module; reuse `CameraSnapshot`, `getCameraSnapshot`/`setCameraSnapshot`, `src/domain/clipping.ts` and Mol* `camera.state` (`near`, `far`, `radius`, `radiusMax`, `clipFar`, `fog`). Assert canvas count unchanged and main viewport rect/camera unchanged on open/close.
- **PR-E3 (Hydrophobicity)**: implemented as **vertex-level** `ColorTheme.Provider`s (`granularity: 'vertex'`, `preferSmoothing: false`, `smoothColors: 'off'`, theme names `ms-hydrophobicity-mlp` and `ms-hydrophobicity-kd` in `src/graphics/surfaceProperties/hydrophobicity/colorThemes.ts`) applied on a **dedicated `surface-coloring` representation** (`ms/proj/<id>/surface-coloring/comp` + `.../rep`) driven by domain `DomainState.surfaceColoring` — **not** the old `granularity: 'group'` / overpaint / `domain masks.surface` design. MLP samples the local Fauchère–Pliska grid (`mlpField.ts`) at `loc.position` (no normal offset, matching ChimeraX `mlp`); KD looks up the nearest indexed polymer heavy atom (`isPolymer !== false && !isSolvent && !isHydrogen`) via a per-object 4 Å spatial hash (`KD_CUTOFF = 4` Å) and maps its residue KD value. Unmapped cases always return neutral grey `#b8b8b8` (`HYDROPHOBICITY_FALLBACK_COLOR`) — never `palette(0)`: for **KD**, no indexed atom within 4 Å (`best === null`) or nearest atom's `resn` absent from the 20-aa KD table (`!best.mapped`, e.g. `MSE`, `SEP`, `DA`); for **MLP**, vertex outside MLP grid node extents (beyond `1e-4` Å tolerance, where `sampleMlpField` returns `NaN`) or missing field. `SurfaceColorKey` DOM legend shows scale/palette title, numeric symmetric range, direction labels and the unmapped-grey rule. Domain `masks.surface`, atom colors, domain `surface/rep` `colorTheme` and overpaint are untouched. Full specification: `docs/graphics-hydrophobicity.md`.
- **PR-E4a / PR-E4b (Electrostatics)**: standalone self-hosted `services/electrostatics/` (no MolBridge), PDB2PQR `3.8.0` + APBS `3.5.0` pinned (conda-forge), default `--ff AMBER` (uppercase CLI token) with `CHARMM`/`PARSE` options, `--titration-state-method propka --with-ph 7.0` (both required for pH to take effect), canonical potential unit `kT/e` and `origin`/`spacing` in Å in `ElectrostaticGridV1`, cancellable jobs (`AbortController` + backend process kill + stale `requestId`/`jobId` drop), voxel cap ≤64M, AC6 prerequisite state on GitHub Pages when solver unconfigured, and real-solver reference numerical fixture comparison. Frontend uses the **single unified `ElectrostaticGridV1` path** (the old standalone graphics `.dx` parser module was deleted): `parseDxGrid` / `validateElectrostaticGrid` / `sampleTrilinear` from `@/domain/electrostatics` (§6) plus `createPreparedGridSampler` / `electrostaticGridStore` from `src/graphics/electrostatics/sampling.ts`. Rendering uses vertex-level `ColorTheme` `ms-electrostatics` (`src/graphics/electrostatics/theme.ts`, §5.1) on the **dedicated `surface-coloring` representation** (`DomainState.surfaceColoring.kind === 'electrostatics'`), sampling `loc.position + loc.normal * offset` (`offset` default `1.4` Å), mapping out-of-grid/missing-grid samples to `#9ca3af` (never clamping to grid edge in `sample`), skipping non-identity `Structure` unit operators, and recoloring in place via `colorSig` / `updateColoringRepInPlace` with zero network or solver requests. Full specification: `docs/graphics/electrostatics.md`.
