# PR-E0: Mol* 5.14 Graphics Capability Audit & Surface Coloring Decision Record

- **Issue**: `Refs #22` (Phase 0 — Technical spike / capability audit)
- **Pinned Mol\* version**: `5.14.0` (`node_modules/molstar`)
- **Baseline commit at spike run**: `094f72ad9a05807c649b35c6c556b6555e06e07b`
- **Raw evidence**: [`docs/graphics/effect-pixel-spike.json`](./graphics/effect-pixel-spike.json) (`schemaVersion: 1`, generated `2026-12-28T19:50:07.033Z` / 2026-12-29 03:50 local)
- **Reproducible spike script**: `scripts/spike-graphics-effects.mjs` (standalone Playwright + Vite script, **not** run in CI)
- **Headless proof tests**: `src/tests/unit/graphics-surface-theme-spike.test.ts` (8 tests, Node environment, real `Structure` + `Mesh` + `createColors` + `ThemeRegistry`)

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
| `renderer.interiorDarkening` | `unsupported-in-molstar-5.14` | `interiorDarkening-draft-0` and `interiorDarkening-partial-0.8` both `diffFractionGt2 = 0`. Key absent from `Canvas3DProps.renderer`. | **MUST NOT appear in E1 UI.** Legacy `src/engine/molstarAdapter.ts` `applyViewSettings` currently writes `draft.renderer.interiorDarkening = ...` in `'flat'`/`'publication'`/`else` branches — that write is a no-op on Mol* 5.14 and E1 must remove it during settings migration. |
| `renderer.backgroundColor` | `native` (indirect when postprocessing background variant is active) | Used as canvas clear color and `uFogColor` source; visible directly when `postprocessing.background.variant.name === 'off'` or `postprocessing.enabled === false`. See §2.5 for the background-variant interaction. | When a `postprocessing.background.variant` other than `'off'` is active, `DrawPass.isTransparentBackground` returns true and the background pass paints over the clear color. Keep `renderer.backgroundColor` equal to the solid/custom viewport hex so fallback clears, AO/shadow fog blends and captures stay consistent. |

`src/graphics/lightDirection.ts` documents and tests Mol*'s exact spherical convention (`mol-gl/renderer.js` `getLight` → `Vec3.directionFromSpherical(degToRad(inclination), degToRad(azimuth), 1)`):
- `x = sin(inclination) * cos(azimuth)`, `y = sin(inclination) * sin(azimuth)`, `z = cos(inclination)`.
- Direction points **from the shaded point toward the light source** in view space. Default Mol* key light `{ inclination: 150, azimuth: 320 }` points down/front (`cos 150° = -0.866` z). Verify sign when importing external (e.g. ChimeraX) direction vectors.

### 2.2 Postprocessing Effects (`Canvas3DProps.postprocessing.*`)

All sub-effects below live under `postprocessing` and are gated by `postprocessing.enabled` (baseline `true`). Param shapes are `PD.Mapped` `{ name, params }` — when `name` changes, **always assign the full `params` object** (`{ name: 'on', params: { ... } }` or `{ name: 'off', params: {} }`).

| Prop path | Verdict | Minimum verified visible setting / step (case ID, `diffFractionGt2`, `meanAbsDelta`) | Clipping / crush / caveat notes |
| --- | --- | --- | --- |
| `postprocessing.occlusion` (SSAO) | `native` | On with `{ samples: 32, multiScale: { name: 'off', params: {} }, radius: 5, bias: 0.8, blurKernelSize: 15, blurDepthBias: 0.5, resolutionScale: 1, color: 0x000000, transparentThreshold: 0.4 }` (`occlusion-on`, gt2 `0.041982`, mean `0.3921`). Radius `5 → 6` step (`occlusion-radius-6-only` vs `occlusion-on`: gt2 `0.024891`, mean `0.1101`) is clearly non-inert. | 0 white-clip, 0 black-crush at default and `radius: 10, bias: 1.4` (gt2 `0.005027` vs baseline, mean `0.0281` — high bias weakens contrast). **Incomplete partial `params` crashes render** (§2.6). |
| `postprocessing.shadow` | `native` | On with `{ steps: 1, maxDistance: 3, tolerance: 1 }` (`shadow-on-default`, gt2 `0.008326`, mean `0.3505`). Stronger `{ steps: 32, maxDistance: 20, tolerance: 0.8 }` gives gt2 `0.051739` (vs `shadow-on-default` gt2 `0.043422`). | 0 white-clip, 0 black-crush on tested settings. `steps: 1` is a valid minimal shadow for `Single Shadow`; higher `steps` softens. |
| `postprocessing.outline` (silhouette) | `native` | On with `{ scale: 1, threshold: 0.33, color: 0x000000, includeTransparent: false }` (`outline-on`, gt2 `0.019656`, mean `2.3711`). Color `0xff0000` non-inert (`outline-color-red` vs `outline-on` gt2 `0.019656`). | **Clipping/crush boundary**: `scale: 3, threshold: 0.6` (`outline-scale-3-threshold-0.6`) produced **53.285% structure black-crush** (`structureBlackCrushFractionB = 0.53285`) vs `5.198%` at `scale: 1, threshold: 0.33` — wide/thick dark outlines obscure molecular features. Keep `scale` ~`1` and moderate `threshold` for default presets. |
| `postprocessing.dof` | `native` (keep independently toggleable; validate on ortho/perspective before presets) | On with `{ blurSize: 16, blurSpread: 2.5, inFocus: 0, PPM: 8, center: 'camera-target', mode: 'sphere' }` (`dof-on-sphere`, gt2 `0.18333`, mean `4.842`). | 0 white-clip, 0 black-crush. Off when `postprocessing.enabled` is false or sub-pass `'off'`. DOF blurs depth cues — off in `Simple`/`Soft` presets by default. |
| `postprocessing.antialiasing` | `native` | SMAA `{ edgeThreshold: 0.1, maxSearchSteps: 16 }` (`antialiasing-smaa`, gt2 `0.019132`, mean `0.2978`); FXAA `{ edgeThresholdMin: 0.0312, edgeThresholdMax: 0.063, iterations: 12, subpixelQuality: 0.3 }` (`antialiasing-fxaa`, gt2 `0.018575`, mean `0.1959`). | Verdict vs baseline (`antialiasing` off in baseline). Safe quality controls. |
| `postprocessing.sharpening` | `native` | `{ sharpness: 0.5, denoise: true }` (`sharpening-on`, gt2 `0.030413`, mean `0.7144`); `sharpness: 0.8` vs `0.5` (`sharpening-sharpness-0.8-vs-0.5` ref diff gt2 `0.011917`, mean `0.3399`). | Non-inert even with background variant `off` (`sharpening-only-background-off` gt2 `0.031475`). Off in `Flat`/`Simple` defaults. |
| `postprocessing.bloom` | `conditional` | **Mode-dependent**: `mode: 'emissive'`, `strength: 1, radius: 0, threshold: 0` gave **`diffFractionGt2 = 0`** (`bloom-on-default-emissive`) because the cartoon has no emissive material (`emissive` shader attribute defaults to 0). `mode: 'luminosity'` with `{ strength: 1, radius: 0, threshold: 0, transparency: true }` IS non-inert (`bloom-on-luminosity`, gt2 `0.171694`, mean `2.945`); `{ strength: 1.5, radius: 0.5, threshold: 0.2, mode: 'luminosity' }` gives gt2 `0.130489`. | Visible on ordinary non-emissive cartoon **only in `mode: 'luminosity'`** (or with emissive representation material in `'emissive'` mode). Default `off` in MolStudio (`molstarAdapter.ts` keeps bloom off to avoid extra transparent depth pass and glow halos). Not part of E1 core effects. |
| `postprocessing.background.variant` | `native` | `horizontalGradient` `{ topColor: 0x1a202c, bottomColor: 0x1a202c, ratio: 0.5, coverage: 'viewport' }` (`background-horizontalGradient-solid-blue`, gt2 `0.937932`, mean `88.1045`); `radialGradient` (`background-radialGradient`, gt2 `0.937932`, mean `83.6118`). Custom hex solid background works natively via equal `topColor`/`bottomColor` (or `variant: off` + `renderer.backgroundColor` hex). | `variant: off` is **inert vs equal-color `#808080` gradient baseline** (test-oracle equivalence — see §3). |
| `postprocessing.enabled` | `native` master switch | Toggling master `enabled` to `false` alone in baseline was inert (`diffFractionGt2 = 0`, `maxAbsDelta = 1`) **because all sub-effects were already off and background was solid `#808080`**. With any sub-effect on, `PostprocessingPass.isEnabled` gates the postprocessing path. | Expected master-switch semantics; never expose a bare "Enable postprocessing" toggle as an "effect" control in E1. |

`Canvas3DProps.multiSample` (`MultiSampleParams`: `mode: 'off' | 'on' | 'temporal'`, `sampleLevel` 0–5 giving `level²` samples, `reduceFlicker`, `reuseOcclusion`) exists in the public schema, but non-`off` MSAA cases were **not** included in the 42-case pixel matrix (baseline pinned `multiSample.mode = 'off'` to isolate postprocessing effects). If E1 exposes MSAA, prefer the pixel-verified `postprocessing.antialiasing` (`smaa`/`fxaa`) or add a dedicated pixel assertion for `multiSample.mode = 'on'`.

`Canvas3DProps.illumination` (`IlluminationParams`, progressive ray-traced `IlluminationPass`):
- Top-level `canvas3d.props.illumination` (**not** under `postprocessing`), `enabled: boolean` plus `rendersPerFrame`, `targetFps`, `steps`, `refineSteps`, `bounces`, `shadowEnable`, `denoise`, etc.
- On this GPU `IlluminationPass.isSupported(webgl)` = `true`, disabled at Mol* defaults. Setting `illumination.enabled = true` and rendering **24 frames** produced `diffFractionGt2 = 0.061615` (`diffFractionGt10 = 0.040785`, `meanAbsDelta = 0.6438`, `structureMeanLuminanceB` `78.6829 → 68.6788`, `0` white-clip / black-crush) vs baseline.
- Verdict: **`conditional`** — hardware/capability-gated (`IlluminationPass.isSupported(webgl)` and `isEnabled(webgl, props)`), progressive accumulation (needs many draw frames and resets on camera move), not part of the 5 ChimeraX raster presets. Do not ship it as a primary E1 lighting preset toggle.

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
| Directional Shadows | `postprocessing.shadow` (`steps`, `maxDistance`, `tolerance`) | `native` (non-inert gt2 `0.008326` at minimal `steps: 1`) | `{ steps: 1, maxDistance: 3, tolerance: 1 }` for `Single Shadow`; `{ steps: 16, maxDistance: 10, tolerance: 0.8 }` for richer presets (16-step values already used in legacy `molstarAdapter`). |
| Silhouette / Outline | `postprocessing.outline` (`scale`, `threshold`, `color`, `includeTransparent`) | `native` (non-inert gt2 `0.019656`) | `{ scale: 1, threshold: 0.33, color: 0x000000, includeTransparent: false }`. Avoid `scale: 3, threshold: 0.6` (53.3% black-crush). |
| Depth of Field | `postprocessing.dof` (`blurSize`, `blurSpread`, `inFocus`, `PPM`, `center`, `mode`) | `native` (non-inert gt2 `0.18333` in `mode: 'sphere'`, `center: 'camera-target'`) | Off by default in 4 of 5 presets; optional independent effect (test `perspective` and `orthographic` modes in E1 integration tests). |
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
- **Optional precomputed `.dx` upload**: supporting user-uploaded OpenDX `.dx` files via our `parseOpenDx` parser is a **welcome optional extra input** for users who ran APBS elsewhere. Requirements: user/manifest supplies units (`kT/e` default only when labeled/confirmed) and structure fingerprint is checked/confirmed against the target object (reject or warn on mismatch). It is an *additional* import path and **never** replaces the real Calculate PDB2PQR+APBS backend workflow required by AC1/DoD.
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
  - **Potential values**: APBS `write pot dx` writes values in **`kT/e`** (thermal voltage units at solver `temperature`, default `298.15 K`, where `1 kT/e = 25.6926 mV` at 298.15 K via `KB_OVER_E_MV_PER_K = 8.617333262e-2 mV/K`) and emits **no machine-readable unit header line** by default (only optional `#` comments or `attribute "units"`). Therefore:
    1. Unit provenance must come from the **solver service manifest/input** (`temperatureK` + `units: 'kT/e'`), not guessed from the `.dx` file; `parseOpenDx` defaults `unit` to `'unknown'` when caller does not pass it (verified in test) and only records comment hints diagnostically.
    2. Legend displays the confirmed `units` (`kT/e` default display unit, with optional mV conversion via `ktPerEToMilliVolts(value, temperatureK)` clearly labeled) and current symmetric range `[-R, +R]` (default e.g. `±5 kT/e` or `±128 mV` equivalent — pick one canonical unit for colormap domain and state it consistently). `0` maps to the neutral color. State the diverging direction explicitly in code, tests and legend text (choose one convention, e.g. blue = negative potential, white = 0, red = positive potential — or red negative / blue positive; whichever E4b adopts must be fixed in legend text and unit tests so colors and labels never disagree).
    3. `openDx.ts` exports `BOHR_TO_ANGSTROM`, `KB_OVER_E_MV_PER_K`, `ktPerEToMilliVolts(ktPerE, temperatureK = 298.15)` to make these conversions exact and tested (`-1 kT/e` at `298.15 K` = `-25.6926 mV`).
- **Provenance & no fake precision**: record PDB2PQR version, forcefield, PROPKA version, pH, `prepParams` (`dropWater`, etc.), APBS version, all `.in` parameters, input PDB byte sha256, `structureFingerprint`, grid sha256/`cacheKey`, timestamp, and software stack. Round legend readouts sensibly (e.g. 2 decimal places) — do not imply sub-voxel 5-decimal physical accuracy. AC5 requires a documented real-solver reference fixture (e.g. `1crn` or `1ubq`) generated on a machine with pinned PDB2PQR 3.8.0 + APBS 3.5.0 and compared numerically within a justified tolerance; never fabricate reference values by hand, and do not mark Electrostatics complete until that real-solver comparison passes.

### Q5 — Embed results in scene files or cache separately?

**Decision: scene files store parameter/provenance summaries and fingerprints ONLY — never multi-megabyte grid blobs.**

- `Electrostatics` scene reference (serialized in scene settings / representation state, JSON-safe):
  ```ts
  interface ElectrostaticSceneRefV1 {
    version: 1;
    enabled: boolean;
    cacheKey: string;                 // sha256 of canonical fingerprint + prepParams + solver name/version/params + formatVersion
    structureFingerprint: string;     // object id + revision + source/coordinate content hash
    gridHash: string;                 // sha256 of canonical grid metadata + values
    gridDimensions: [number, number, number];
    units: 'kT/e' | 'mV';
    temperatureK: number;
    prepParams: { forcefield: 'AMBER' | 'CHARMM' | 'PARSE'; ph: number; titrationStateMethod: 'propka'; dropWater: boolean; [k: string]: unknown };
    solver: { name: 'APBS'; version: string; method: 'mg-auto' | 'mg-manual'; pdie: number; sdie: number; ionicStrength: number; dime: [number, number, number]; [k: string]: unknown };
    pdb2pqrVersion: string;
    surface: { probeRadius: number; type: string; resolution: number };
    colorParams: { domain: [number, number]; paletteId: string }; // e.g. [-5, 5] kT/e
  }
  ```
- Grid blobs (original `.dx` bytes or compact binary `Float32Array` values + metadata header) live in an **in-memory LRU cache** backed by **IndexedDB** keyed by `cacheKey`. On scene recall:
  1. Look up `cacheKey` in memory → IndexedDB.
  2. Validate grid (`formatVersion`, dimensions product === `values.length`, finite non-NaN/Infinity values, positive origin/deltas in Å, non-empty `units`, `structureFingerprint` matches the current object revision/hash) and check `gridHash`.
  3. **Cache hit + fingerprint match**: re-apply surface coloring automatically using stored `colorParams` (no solver re-run).
  4. **Cache miss** (e.g. another machine, cleared IndexedDB): show a clear "Cached potential grid not available on this device — Recalculate to restore electrostatic surface" state with a `Recalculate` action; never silently run a background solver job on scene load without user consent (or prompt with a non-`confirm` custom dialog).
  5. **Structure/parameters stale** (object edited, `revision`/content hash changed, or prep/solver params changed): mark result stale, stop presenting old colors as current potential, and show "Structure or parameters changed — Recalculate" (optionally dim/disable the electrostatics theme immediately so stale data cannot be misread).
- **Hydrophobicity** needs no cached artifact at all: scene stores `{ scaleId: 'kyte-doolittle', scaleVersion, domain, unmappedColor }` (tiny JSON), and colors are recomputed deterministically from the current `Structure` on recall.

---

## 5. Surface Scalar-Field Coloring Extension Point Recipe

### Decision: custom `ColorTheme.Provider` via public `ThemeRegistry` — NO custom shaders

Verified in `src/tests/unit/graphics-surface-theme-spike.test.ts` against real Mol* 5.14 APIs (`PluginContext`, real `1hsg` `Structure`, real `Mesh`, Mol*'s own `createColors` color-texture packing, `ThemeRegistry`, `createStructureRepresentationParams`):

- Uses **public, supported Mol* extension APIs**: `plugin.representation.structure.themes.colorThemeRegistry.add(provider)` / `.remove(provider)`, `PD` param definitions (all params JSON-serializable — `Color` is a number, `fieldKey` a string, `domain` an array), and `createStructureRepresentationParams` (`colorTheme.name` + `colorTheme.params` persisted in normal representation state, so scene serialization works out of the box).
- Mol* packs `theme.color(location, isSecondary)` into `tColor` textures via `createColors` (`dColorType = 'vertex'`, `'vertexInstance'`, or `'group'`) and binds them with the standard representation shaders. No custom GLSL programs, no forked shader chunks, no custom `GraphicsRenderObject` lifecycle, and color updates reuse Mol*'s `ValueCell` invalidation.
- Custom shaders would require maintaining geometry-specific material/renderable overrides per representation (surface mesh vs texture mesh), manual instance/uniform management, and shader recompiles — unjustified given that `ColorTheme` already passes exact RGB byte assertions on real `Mesh` + `createColors`.

### 5.1 Electrostatics: vertex-level field coloring (`granularity: 'vertex'`, or `'vertexInstance'` for symmetry)

**Key mechanics proven by the tests**:
- For `granularity: 'vertex'`, Mol*'s `createVertexColor` calls `locationIt.voidInstances()`, so `isPositionLocation(location)` is true and `location.position` is the **local mesh vertex coordinate** (instance matrix is *not* applied — test 1 confirmed identical colors across instances even with a non-identity `aTransform` of `(100, 200, 300)`).
- For `granularity: 'vertexInstance'`, Mol* iterates instances and applies `aTransform`, so `location.position` is in **model/world space** (test 2 verified: translating instance 1 by `+5 Å` in `x` moved its sample out of the grid box and produced the out-of-bounds fallback color).
- **Which to use**: use `granularity: 'vertex'` for a single non-symmetric biological assembly (and it avoids multiplying the color texture by `instanceCount`). If the structure carries symmetry/assembly instances whose model-space potentials differ from one another, either use `granularity: 'vertexInstance'` (samples the world-space grid per instance) or restrict electrostatics to the asymmetric/base unit and disable instance coloring — never silently sample local coordinates for asymmetric instances.

Ready-to-register provider pattern (from verified test; import from Mol* paths shown in the test file):

```ts
import { ColorTheme } from 'molstar/lib/mol-theme/color.js';
import type { ThemeDataContext, ThemeProvider, ThemeRegistry } from 'molstar/lib/mol-theme/theme.js';
import type { Location } from 'molstar/lib/mol-model/location.js';
import { isPositionLocation } from 'molstar/lib/mol-geo/util/location-iterator.js';
import { createStructureRepresentationParams } from 'molstar/lib/mol-plugin-state/helpers/structure-representation-params.js';
import { ParamDefinition as PD } from 'molstar/lib/mol-util/param-definition.js';
import { Color } from 'molstar/lib/mol-util/color/index.js';

import { sampleOpenDxGrid, type OpenDxGrid } from './openDx'; // src/graphics/openDx.ts

// External grid registry keyed by content hash (fieldKey). Keep big Float64Array data OUT of theme props.
const grids = new Map<string, OpenDxGrid>();

export const ELECTROSTATICS_THEME_NAME = 'ms-electrostatics';
export const ELECTROSTATICS_THEME_PARAMS = {
  fieldKey: PD.Text(''),                                    // sha256/cacheKey of grid in `grids`
  domain: PD.Interval([-5, 5] as [number, number]),         // [-R, +R] in theme units (e.g. kT/e)
  fallbackColor: PD.Color(Color(0x7f7f7f)),                 // deterministic out-of-bounds color
};

export function divergingColor(value: number | undefined, min: number, max: number, fallback = Color(0x808080)): Color {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const clamped = Math.max(min, Math.min(max, value));
  if (clamped < 0) {
    const t = (clamped - min) / (0 - min); // 0 at min -> 1 at 0
    const r = Math.round(255 * t);
    const g = Math.round(255 * t);
    return Color.fromNormalizedRgb(r / 255, g / 255, 1); // blue at negative extreme -> white at 0
  }
  const t = max > 0 ? clamped / max : 0;
  const gb = Math.round(255 * (1 - t));
  return Color.fromNormalizedRgb(1, gb / 255, gb / 255); // white at 0 -> red at positive extreme
}

export function registerElectrostaticsColorTheme(
  registry: ThemeRegistry<ColorTheme<any>>, // pass plugin.representation.structure.themes.colorThemeRegistry
): void {
  const factory = (ctx: ThemeDataContext, props: any): ColorTheme<any> => ({
    factory,
    props,
    granularity: 'vertex',          // use 'vertexInstance' if world-space symmetry instances are enabled
    preferSmoothing: false,
    legend: undefined,              // provide Mol* Legend entries in E4b for the color legend UI
    color: (loc: Location) => {
      if (!isPositionLocation(loc)) return props.fallbackColor;
      const g = grids.get(props.fieldKey);
      const v = g ? sampleOpenDxGrid(g, loc.position) : undefined;
      return divergingColor(v, props.domain[0], props.domain[1], props.fallbackColor);
    },
  });
  const provider: ThemeProvider<ColorTheme<any>, typeof ELECTROSTATICS_THEME_PARAMS> = {
    name: ELECTROSTATICS_THEME_NAME,
    label: 'Electrostatic Potential',
    category: ColorTheme.Category.Misc,
    factory,
    getParams: () => ELECTROSTATICS_THEME_PARAMS,
    defaultValues: PD.getDefaultValues(ELECTROSTATICS_THEME_PARAMS),
    isApplicable: (ctx) => !!ctx.structure && grids.size > 0,
  };
  if (registry.has(provider)) registry.remove(provider);
  registry.add(provider);
}

// Representation params (verified to serialize as JSON and set smoothColors off):
const colorParams = { fieldKey: gridCacheKey, domain: [-5, 5] as [number, number], fallbackColor: Color(0x7f7f7f) };
const repParams = createStructureRepresentationParams(plugin, structure, {
  type: 'molecular-surface',
  color: ELECTROSTATICS_THEME_NAME,
  colorParams,
  typeParams: { smoothColors: { name: 'off', params: {} }, resolution: 1.5, probeRadius: 1.4 },
} as any);
```
*(MolStudio renders its own DOM legend per E4b spec (`legend` shows units and `[-R, +R]` range); `theme.legend` can also be populated via Mol* `Legend` helpers if Mol* built-in legend rendering is desired.)*

**Cache keys & invalidation (must be exact)**:
- Mol* re-runs `theme.color` (and rebuilds `tColor`) when `colorParams` (`fieldKey`, `domain`, `fallbackColor`) or the mesh/geometry change. It does **not** re-run per animation frame (`createColors` is called during color update passes).
- **Grid sample cache key must include surface geometry parameters**: vertex positions on a molecular surface change when `probeRadius`, surface type (`molecular-surface` vs `gaussian-surface`/` solvent-accessible`), `resolution`, `floodfill`, or structure coordinates change. Therefore key any precomputed per-vertex scalar/color buffer by:
  `sampleCacheKey = hash(fieldKey + structureFingerprint + surfaceType + probeRadius + resolution + smoothMeshParams)`.
  - Keep trilinear **scalar values** cached separately from the color-mapping `domain`/`palette` so moving the range slider only remaps cached scalars → RGB without re-running trilinear interpolation over hundreds of thousands of vertices.
  - For `vertexInstance`, include the instance transform set or rely on `vertex` with non-symmetric assemblies.
- **Main-thread budget**: in the naive snippet above, `sampleOpenDxGrid` is called per vertex during `createColors` on the main thread, and without `invBasisCache` it also inverts the 3×3 basis matrix on **every call**. On large surfaces (hundreds of thousands of vertices) that is avoidable main-thread work:
  1. Compute scalar samples **once per `sampleCacheKey`** in a chunked/idle callback or Web Worker (send grid `Float32Array` copy or pre-transfer grid values to a worker and return a packed `Float32Array` of sampled values aligned with the surface vertex buffer, or precompute a `Uint8Array` RGBA/RGB buffer).
  2. Pass `invBasisCache` (computed once per grid — note `openDx.ts` keys its cache by `invBasisCache.basis === grid.deltas`, so precompute and pass a persistent cache object per grid) and hoist per-grid constants.
  3. Inside `theme.color`, serve from a precomputed `Color`/`Uint8Array` lookup (or sample directly only for small surface vertex counts after measuring frame/update budget — handoff §7 requires a performance budget check). Never recompute trilinear interpolation inside Mol*'s per-frame render loop.

### 5.2 Why `smoothColors: { name: 'off', params: {} }` and `preferSmoothing: false`?

Exact mechanism from `mol-geo/geometry/base.js` (`getColorSmoothingProps`) and `mol-geo/geometry/mesh/color-smoothing.js` (`applyMeshColorSmoothing`):

- Mol*'s surface visual defaults `smoothColors` to `'auto'`. With `'auto'`, smoothing runs when `theme.color.preferSmoothing` is truthy and `resolution < 3`, multiplying `resolution` by a smoothing factor and `stride` (`2` or `3`). With `'on'` it always runs (when `resolution < 3`) with `resolutionFactor`/`sampleStride`.
- `applyMeshColorSmoothing` is a **GPU spatial color-averaging pass** that samples vertex neighborhoods (`colorData` + positions + group buffer) and writes a smoothed `tColor` (or `tColorGrid` volume texture). It explicitly checks `isSupportedColorType(x)` = `x === 'group' || x === 'groupInstance'` — so for `'vertex'`/`'vertexInstance'` themes it returns immediately (no-op).
- For **`granularity: 'group'` (hydrophobicity)**, smoothing **would run** under `smoothColors: 'auto'` if `preferSmoothing` were `true` (or `smoothColors: 'on'`) — spatially averaging residue colors across neighboring vertices from different residues. That blurs sharp residue-level hydrophobicity boundaries and contaminates standard-residue colors with unmapped fallback colors. Setting both `preferSmoothing: false` and `typeParams.smoothColors = { name: 'off', params: {} }` guarantees exact per-residue colors with zero cross-residue blending and no GPU smoothing pass overhead. For `vertex` themes we also set both so behavior never depends on Mol*'s internal `isSupportedColorType` guard.

### 5.3 Hydrophobicity: per-residue `granularity: 'group'` theme (E3)

Verified on `1hsg` in test 8 (checked `> 100` standard residues, exact packed RGB bytes per group, `ILE` vs `ASP` and `ILE` (4.5) vs `VAL` (4.2) distinct colors, `dColorType = 'group'`):

- Use `granularity: 'group'` (colors shared per residue group across the whole surface — far smaller color texture and exact per-residue assignment, no need to map surface vertices back to residues yourself!). Mol*'s surface mesh already maps each triangle's group to the residue `groupIndex` via `ElementIterator.fromStructure` (note: surface group mapping on molecular surfaces follows Mol*'s residue/group assignment — verified by test 8's `createColors(locationIt, locationIt, theme)` group packing; E3 integration tests should verify the surface representation itself picks up residue-level groups, or use `granularity: 'group'` directly on `molecular-surface` which Mol* maps by `StructureElement` group). For surface representations where group IDs are per-atom/residue, confirm visually with `1hsg` + MSE fixture in E3.
- Inside `color(loc)`: `if (StructureElement.Location.is(loc))` → `const compId = StructureProperties.residue.label_comp_id(loc)` → look up in Kyte–Doolittle scale table → map domain `[-4.5, +4.5]` to diverging palette → else deterministic `fallbackColor` (e.g. `0xb0b0b0`). Non-standard residues (`MSE`, `SEP`), nucleic acids (`DA`), ligands (`MK1`), waters (`HOH`) all deterministically receive `fallbackColor` (document rule in legend and unit tests — handoff E3 AC3).
- `color` cache key = **`structureFingerprint + scaleId + scaleVersion` (+ unmapped color / palette mapping params)** — hydrophobicity values depend only on residue identity and structure composition, not surface vertex positions. Recompute colors when structure content changes; cache lookup is cheap per residue (20 standard values).

```ts
const theme: ColorTheme<any> = {
  factory: () => theme,
  props: {},
  granularity: 'group',
  preferSmoothing: false,
  color: (loc: Location) => {
    if (StructureElement.Location.is(loc)) {
      const compId = StructureProperties.residue.label_comp_id(loc);
      const v = kdScale[compId]; // full 20-aa Kyte-Doolittle table in E3 domain module
      if (v !== undefined) { /* map [-4.5, +4.5] to diverging palette */ }
    }
    return FALLBACK_COLOR; // deterministic for non-standard/hetero/water
  },
};
// Register via same ThemeProvider shape as 5.1, with isApplicable: (ctx) => !!ctx.structure,
// and apply on molecular-surface with typeParams.smoothColors = { name: 'off', params: {} }.
```

---

## 6. Helper & Parser Summary for Downstream PRs

### `src/graphics/lightDirection.ts` (pure, no Mol* runtime dependency)

Exported constants, types and signatures:
- `MOLSTAR_LIGHT_ANGLE_LIMITS`: `{ inclination: { min: 0, max: 180 }, azimuth: { min: 0, max: 360 } } as const`
- `interface LightAngles { inclination: number; azimuth: number }`
- `type Vec3Tuple = [number, number, number]`
- `molstarLightAnglesToDirection({ inclination, azimuth }: LightAngles): Vec3Tuple`
- `directionToMolstarLightAngles(direction: ArrayLike<number>): LightAngles` — returns `inclination` in `[0, 180]`, `azimuth` in `[0, 360)`; throws `Error('Light direction vector must be finite and non-zero.')` on zero/non-finite vector.

### `src/graphics/openDx.ts` (pure `.dx` parser + trilinear sampler)

- Constants: `BOHR_TO_ANGSTROM = 0.529177210903`, `KB_OVER_E_MV_PER_K = 8.617333262e-2`, `DEFAULT_DX_VOXEL_CAP = 8_000_000` (default parse-time guard; service/backend cap is separately `<= 64M` — pass `voxelCap` explicitly if larger solver grids are intentionally allowed).
- Types: `PotentialUnit` (`'kT/e' | 'mV' | 'V' | 'Hartree/e' | 'unknown'`), `Vec3Tuple`, `DeltaMatrix`, `OpenDxGrid` (`{ nx, ny, nz, origin, deltas, values: Float64Array /* z-fastest: i*(ny*nz) + j*nz + k */, axisAligned, unit, temperatureK?, commentUnitHint }`), `ParseOpenDxOptions` (`unit?`, `temperatureK?`, `voxelCap?`, `requireAxisAligned?` default `true`, `diagonalTolerance?` default `1e-6`), `SampleOpenDxOptions` (`clampToBounds?` default `false`).
- `ktPerEToMilliVolts(ktPerE: number, temperatureK = 298.15): number`
- `parseOpenDx(input: string | Uint8Array, options: ParseOpenDxOptions = {}): OpenDxGrid`
  - Handles ASCII float (`type float` / `double` in ASCII text), binary `float32` and `float64` in both `little endian` and `big endian` (OpenDX default when unspecified is big-endian), CRLF line endings, `data follows` boundary, trailing `object` section cutoff, and rejects `NaN`/`Infinity` values, count mismatches (`items !== nx*ny*nz`), `nx/ny/nz < 2`, and voxel counts over `voxelCap`.
  - Note difference vs Mol* `mol-io/reader/dx/parser.js` (`parseDx`): Mol* builds its `Volume` transform with diagonal scaling from `header.h` + `header.min`, dropping off-diagonal `delta` basis vectors, and Mol* binary float64 path only reads little-endian — our parser handles the full 3×3 basis (`invert3x3` affine mapping) and both endiannesses, and is cross-checked against Mol* `parseDx` for axis-aligned z-fastest layout in the unit tests.
  - Default `requireAxisAligned: true` rejects sheared/rotated grids; pass `requireAxisAligned: false` to sample general affine delta bases (trilinear sampling in lattice fractional coordinates is exact for linear fields on sheared bases — tested).
- `sampleOpenDxGrid(grid: OpenDxGrid, position: ArrayLike<number>, options: SampleOpenDxOptions = {}, invBasisCache?: { basis: DeltaMatrix; inv: number[][] }): number | undefined`
  - Trilinear interpolation in fractional basis coords. Returns `undefined` outside `[0, n-1]` (with `1e-7` epsilon boundary tolerance) unless `clampToBounds: true` is passed. Pass a persistent `invBasisCache` object per grid (`{ basis: grid.deltas, inv: [] }`) in hot loops to avoid re-inverting the basis matrix per vertex.

*Note to orchestrator/E4a*: `src/graphics/openDx.ts` now provides a tested TypeScript `.dx` parser + trilinear sampler. E4a is implementing Python `dxgrid.py` for the service backend (with `ElectrostaticGridV1` JSON/binary serialization); frontend E4b can either reuse `parseOpenDx` directly on raw `.dx` bytes (passing `unit`/`temperatureK` from the service manifest) or sample E4a's pre-parsed `ElectrostaticGridV1` values — deduplicate grid sampling logic deliberately so only one frontend sampler is used at runtime.

---

## 7. Owner Product Decisions (Pre-Approved by Orchestrator, User Pre-Authorized)

The following product decisions are **resolved** for #22 and must not be re-litigated in E1–E4b:

1. **Custom hex viewport background vs light-only chrome**: MolStudio chrome stays **light-only** (`src/domain/lighting.ts` normalizes named `'dark'` theme background to `'white'`), **but a custom hex viewport background** (e.g. `#101418` or `#1a202c`) **is allowed and required** for dark-background preset validation checks. Apply via `postprocessing.background.variant = { name: 'horizontalGradient', params: { topColor: hex, bottomColor: hex, ratio: 0.5, coverage: 'viewport' } }` **plus** `draft.renderer.backgroundColor = hex` (so clear color, fallback background and fog/AO compositing all match — see §2.3). Validate the 5 ChimeraX presets (`Simple`, `Single Shadow`, `Soft`, `Full`, `Flat`) on both light and custom dark hex backgrounds.
2. **Scene files store reference/fingerprint summary, not new multi-MB field data**: electrostatic scene state stores only `ElectrostaticSceneRefV1` (parameter summary, solver/prep provenance, `cacheKey`, `gridHash`, `structureFingerprint`, `colorParams`); grid blobs live in memory LRU / IndexedDB and are restored by cache lookup or explicit user-triggered `Recalculate` (never multi-MB arrays embedded in scene JSON; missing cache or stale fingerprint shows a Recalculate prompt).
3. **Optional self-hosted solver URL configuration**: the frontend supports configuring an optional self-hosted electrostatics solver service URL (settings/panel config persisted in local preferences, not hardcoded). When unset or unreachable (including the GitHub Pages static demo), Electrostatics displays the explicit AC6 prerequisite state and never fabricates values. User-uploaded `.dx` is supported as an optional additional input, never replacing the real Calculate backend workflow.

---

## 8. Handoff Notes by Next-Phase PR

- **PR-E1 (Graphics foundation)**:
  - Props that **must NOT** appear in E1 UI: `interiorDarkening` (remove legacy `draft.renderer.interiorDarkening` writes in `src/engine/molstarAdapter.ts` `applyViewSettings`), `celSteps` (standalone control), a global specular slider (`material` is per-representation), a standalone `cameraFog.params.color` prop (does not exist), and a bare `postprocessing.enabled` toggle marketed as an effect.
  - Verified non-inert controls & minimum steps: `ambientIntensity` step `0.05` (0.4→0.45 verified); key light `inclination`/`azimuth` (use `lightDirection.ts`), `intensity` step `0.05`/`0.1` (`0.6→0.7` verified), `color`; `exposure` step `0.05` (`1→1.05` verified); `postprocessing.occlusion` (radius step `1` Å: `5→6` verified; always full params object); `postprocessing.shadow` (`steps: 1` minimum already non-inert); `postprocessing.outline` (keep `scale` ≈ 1 to avoid >50% black-crush at `scale: 3`); `postprocessing.dof` (`sphere` mode verified); `postprocessing.antialiasing` `smaa`/`fxaa`; `postprocessing.sharpening`; `cameraFog` **at `intensity >= 65`** (top-level `cameraFog`, not under `postprocessing`).
  - Always apply via `setProps(draft => { ... })` mutating draft in place (never returning an object) and assigning **complete** `{ name, params }` groups and complete `light` objects (§2.6).
  - Custom hex background sets both `postprocessing.background` and `renderer.backgroundColor` (§7.1). `illumination.enabled` is top-level progressive path tracing, `conditional` on `IlluminationPass.isSupported`, not in the 5 raster presets.
- **PR-E2 (Side View)**: SVG/Canvas2D proxy only (no second WebGL context or canvas element); pure `projectCameraToSideView(cameraState, clipping, sceneBounds)` domain module; reuse `CameraSnapshot`, `getCameraSnapshot`/`setCameraSnapshot`, `src/domain/clipping.ts` and Mol* `camera.state` (`near`, `far`, `radius`, `radiusMax`, `clipFar`, `fog`). Assert canvas count unchanged and main viewport rect/camera unchanged on open/close.
- **PR-E3 (Hydrophobicity)**: `granularity: 'group'` `ColorTheme.Provider` on `StructureElement.Location` + `label_comp_id` + Kyte–Doolittle scale, deterministic unmapped fallback (`MSE`/`SEP`/`DA`/`MK1`/`HOH` tested explicitly), `smoothColors: 'off'` and `preferSmoothing: false` so group colors are never spatially averaged across residue boundaries, legend with scale name (`'Kyte–Doolittle'`), numeric range, direction interpretation and unmapped rule.
- **PR-E4a / PR-E4b (Electrostatics)**: standalone self-hosted `services/electrostatics/` (no MolBridge), PDB2PQR `3.8.0` + APBS `3.5.0` pinned (conda-forge), default `--ff AMBER` (uppercase CLI token) with `CHARMM`/`PARSE` options, `--titration-state-method propka --with-ph 7.0` (both required for pH to take effect), units from solver manifest (`kT/e` + `temperatureK` and `origin`/`delta` in Å), cancellable jobs (`AbortController` + backend process kill + stale `requestId`/`jobId` drop), voxel cap ≤64M, AC6 prerequisite state on GitHub Pages when solver unconfigured, reference numerical fixture from real solver required before marking Electrostatics complete. Reuse `src/graphics/openDx.ts` (`parseOpenDx`, `sampleOpenDxGrid`, `ktPerEToMilliVolts`) or E4a's grid format with a single non-duplicated frontend sampling path; use vertex-level `ColorTheme` (§5.1) with surface-param-aware sample cache key and main-thread budget guard.
