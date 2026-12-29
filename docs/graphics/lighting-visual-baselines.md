# ChimeraX lighting visual baselines and regression checks

Related: [`chimerax-mapping.md`](./chimerax-mapping.md) (per-parameter mapping and provenance), Issue `#70` (`Refs #70`).

## What is baselined — and what it is not

`tests/e2e/graphics-lighting-visual.spec.ts` captures **MolStudio Mol\*** screenshots for all six upstream ChimeraX `lighting` keywords across three fixed scenes (**18 baselines total**). The committed canonical baselines are the files in `tests/e2e/graphics-lighting-visual.spec.ts-snapshots/` (base names `lighting-<scene>-<keyword>` plus Playwright's `-linux` platform suffix).

**These are MolStudio render baselines, not pixel-parity references against UCSF ChimeraX.** No ChimeraX screenshots were produced or diffed. The JPEG contact sheets in `docs/graphics/*.jpg` are older PR-E1 Mol\* hardware-Metal renders of a superseded five-preset catalog (`Simple / Single Shadow / Soft / Full / Flat`); they are explicitly **not** used as baselines or as ChimeraX ground truth. Our 18 baselines compare MolStudio against itself on a pinned software-GL environment to catch unintended lighting, AO/shadow, outline, background, surface-theme, and legend regressions.

## Pinned render environment and determinism protocol

- **CI OS / browser**: `ubuntu-24.04`, GitHub Actions Node `22`, Playwright `1.66` bundled Chromium revision `1259` (`chromium-1259/chrome-linux64/chrome`). Local `E2E_CHROMIUM_PATH` is never set on CI, so Chromium comes from `npx playwright install --with-deps chromium`.
- **Software WebGL (SwiftShader)**: `graphics-lighting-visual.spec.ts` sets top-level `test.use({ launchOptions })` with `--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader --disable-gpu-sandbox` plus `--no-sandbox --disable-dev-shm-usage`, so runs do not depend on host GPU/Metal/ANGLE-Metal behavior.
- **Viewport & pixel ratio**: `1180×760` CSS px, `deviceScaleFactor: 1`, `reducedMotion: 'reduce'`, CSS zero-duration animations/transitions. Screenshots are taken on the viewport stage element (`[data-testid="viewport"]`, `820×667` px captured PNG in current layout), not the full browser chrome.
- **Fixed background and camera**: every scene sets white background (`bg_color white` or fixed session background). `buildExplicitCamera` disables trackball `autoAdjustMinMaxDistance`, computes an explicit perspective camera (`fov = π/4`; pocket scene centers on the MK1 ligand at distance `44`, surface scenes frame polymer bounds), and each preset re-applies it with `camera.setState(snapshot, 0)`. Trackball auto-fit cannot silently re-frame between presets.
- **Clean overlays and marks**: Mol\* loci highlights/selects are cleared, active element blurred, pointer moved off-scene, tool panel/drawer/sequence hidden, and viewport chrome/tooltips hidden. The left rail is hidden **only after** scene setup completes (the electrostatics scene clicks a rail button during setup).
- **Draw/settle gate (`waitForRenderSettled`)**: before comparing a preset image, the helper polls until:
  1. `session.getView().busy` is false and Mol\* `canvas3d.props` match domain graphics (`ambientIntensity`, `exposure`, `postprocessing.{occlusion,shadow,outline,dof}.name` on/off matching `effects.*.enabled`);
  2. after 3 `requestAnimationFrame` ticks (with 20 ms spacing) and a draw request, **two consecutive stage PNGs are byte-identical** and their Mol\* camera JSON snapshots are identical;
  3. the PNG is non-blank (≥16 quantized color buckets and ≥3% non-background pixels sampled every fourth pixel). Momentarily blank frames during surface/mesh rebuild reset the pair and keep polling until the 45 s deadline instead of failing immediately or accepting a blank frame.
- Each `toHaveScreenshot` assertion also passes `animations: 'disabled'`. Playwright `retries: 0` and `workers: 1` apply.

## Three scenes (6 presets each = 18 baselines)

| Scene key | Structure and representations | Lighting/theme purpose |
| --- | --- | --- |
| `pocket` | `1hsg.pdb`; gray80 polymer cartoon, yellow MK1 ligand sticks, cyan binding-pocket sticks (`byres (polymer within 5 of ligand)`), white background, close-up camera on MK1 | Reveals directional key/fill shading, ambient levels, SSAO and outline silhouettes on sticks and cartoon folds |
| `transparent-surface` | `1hsg.pdb`; gray80 cartoon plus dedicated hydrophobicity surface (`paletteId: 'blue-red'`, `range: [-4, 4]`, `opacity: 0.58`, `showLegend: false`) on `surface-coloring/rep` and `/comp` with `ms-hydrophobicity` theme | Tests translucent surface blending, internal cartoon visibility, ambient-only vs multi-light response and AO/shadow interplay |
| `electrostatics` | `services/electrostatics/fixtures/1crn.pdb` + bundled `pot.dx.gz` uploaded as confirmed external OpenDX grid `1crn-apbs-baseline.dx`; `red-white-blue` palette, `rangeR: 8` (`ms-electrostatics` theme); **`electrostatics-legend` left visible** (`data-source-kind="external-dx"`, `data-range-r="8"`) | Tests colored surface response to ambient/key changes plus DOM legend rendering over WebGL and stability of range labels |

## Preset mapping summary (covered by the baselines)

All six have `id: 'chimerax-<keyword>'`, `source: 'chimerax'`, `compatibility: 'approximate'`. Full details live in `src/graphics/presets.ts` and `chimerax-mapping.md`.

| Keyword | `model` | Key / fill / ambient intensity | SSAO (`radius`, `bias`) | Screen-space shadow | Outline |
| --- | --- | --- | --- | --- | --- |
| `default` | `multi-light` | 1.0 / 0.5 / 0.4 | off | off | `threshold` 0.33 (`enabled` not owned) |
| `simple` | `multi-light` | 1.0 / 0.5 / 0.4 | off | off | `threshold` 0.33 (`enabled` not owned) |
| `full` | `multi-light` | 0.7 / 0.3 / 0.8 | on (5, 1.2) | on (8, 2.5, 1.2) | `threshold` 0.33 (`enabled` not owned) |
| `soft` | `ambient-only` | 0 / 0 / 1.5 | on (6, 1.05) | off | `threshold` 0.33 (`enabled` not owned) |
| `gentle` | `ambient-only` | 0 / 0 / 1.5 | on (8, 1.3) | off | `threshold` 0.33 (`enabled` not owned) |
| `flat` | `ambient-only` | 0 / 0 / 1.45 | off | off | `enabled: true`, `threshold` 0.11 (only preset owning `outline.enabled`) |

## Measured noise floor and calibrated thresholds

Constants in `tests/e2e/lightingVisualHelpers.ts`:

- `SCREENSHOT_THRESHOLD = 0.2` — passed to `toHaveScreenshot({ threshold })` (per-pixel color sensitivity used by Playwright's comparator).
- `MAX_DIFF_PIXEL_RATIO = 0.005` — at most **0.5%** of stage pixels (`≈2,735` of `546,940` pixels for an `820×667` capture) may exceed `threshold`.

Empirical calibration on Linux (`ubuntu-24.04`, Chromium `1259`, SwiftShader):

- Initial bootstrap generation + immediate re-verify run (workflow run `52521586706`) measured **0 changed pixels (`maxChannelDelta = 0`) on all 18 baselines**.
- Consecutive `mode: verify` runs comparing against the committed Linux baselines also measured **0 changed pixels (`changedRatio = 0`, `maxChannelDelta = 0`) across all 18 snapshots** (see the 3-run evidence table in the PR for issue `#70`). Workflow runs append exact per-snapshot ratios to `lighting-evidence/verify-noise.jsonl` (`LIGHTING_NOISE_REPORT=1`, `LIGHTING_NOISE_REPORT_PATH` outside Playwright's wiped output dir).
- Because SwiftShader on a pinned Chromium revision is bit-exact here, `maxDiffPixelRatio` is deliberately small (`0.005`) while still non-zero to tolerate minor driver/compositor/font rasterization jitter on runner image refreshes. A real lighting change is orders of magnitude above it (see perturbation evidence below).
- Chromium patch upgrades or host OS changes **must** go through the manual baseline review procedure below, never a blind auto-commit.

### Observed `Default` vs `Simple` equivalence

In each scene loop, `default` runs first and `simple` second. `simple` preserves `lighting.keyLight.direction`, `lighting.keyLight.color` and `lighting.ambientColor` from the current state (and after `default` those already equal `Simple`'s defaults) and sets the same intensities (`1.0 / 0.5 / 0.4`) and effects off. Consequently the `-default-linux` and `-simple-linux` baseline images are byte-identical (15 unique hashes across 18 files), while `full`, `soft`, `gentle` and `flat` each produce distinct images. That is expected upstream semantics, not a copy-paste error.

## Perturbation proof (intentional failure + green automated proof)

### 1. Always-green automated proof (runs in normal CI)

The fourth test in `graphics-lighting-visual.spec.ts` applies `Simple` on the pocket scene, records the baseline PNG, raises **only** `lighting.keyLight.intensity` to `2.5` via `session.updateGraphicsSettings`, re-settles at the same camera, and asserts that both `significantDiffRatio` (channel delta > 20) and `changedRatio` exceed `MAX_DIFF_PIXEL_RATIO`. It writes and attaches `perturb-expected`, `perturb-actual`, `perturb-diff` PNG files (red heatmap over dimmed grayscale base) and `perturb-stats` JSON file to the test output/attachments.

Measured on Linux: key `1.0 → 2.5` alone changes **124,898 px (22.84%)**, with **67,905 px (12.42%)** significant-diff pixels and max channel delta `167` — ~25× the `0.005` significant-diff gate.

### 2. Real `toHaveScreenshot` failure flag (`LIGHTING_BASELINE_PERTURB=1`, never set in normal CI)

Running the visual spec with `LIGHTING_BASELINE_PERTURB=1` perturbs the `pocket` / `simple` step inside the normal matrix loop (`keyLight.intensity = max(2.5, current*2.5)`, `ambientIntensity = min(2, current*1.5+0.3)`) before calling the real `expect(stage).toHaveScreenshot(...)`.

- Expected result: the pocket test **fails at `lighting-pocket-simple`** with a real `toHaveScreenshot(expected) failed` assertion (measured ~25% of pixels different on Linux), while all other presets are not reached past the failure.
- Normal Playwright output files emitted under the run's output directory (`test-results-perturb/` in the workflow):
  - `lighting-pocket-simple-expected` PNG
  - `lighting-pocket-simple-actual` PNG
  - `lighting-pocket-simple-diff` PNG
  - `test-results/test-failed-1.png`, `error-context.md`, `trace.zip`
- `Lighting Visual Baselines` workflow runs this step with `set +e` and records `rc` in `$GITHUB_OUTPUT`; the next step **requires** exit code `1`, `"1 failed"`, `"toHaveScreenshot(expected) failed"` and non-empty `expected`/`actual`/`diff` PNGs, copying them into `lighting-evidence/perturb-native/`. The job therefore passes **only when the intentional perturbation is genuinely caught**.

Local reproduction (never commit the perturbation output):

```bash
LIGHTING_BASELINE_PERTURB=1 npx playwright test tests/e2e/graphics-lighting-visual.spec.ts -g "pocket scene baselines"
```

## Functional regression assertions (AC functional checks)

`tests/e2e/graphics-lighting-regression.spec.ts` (3 tests, normal CI launch config) explicitly verifies:

1. **Legacy `Flat (legacy)` vs ChimeraX `Flat` never alias**: `id: 'flat', source: 'molstudio'` (`model: 'classic'`, ambient 0.9, key 0.6, outline off with threshold 0.33) vs `id: 'chimerax-flat', source: 'chimerax'` (ambient 1.45, ambient-only, outline on with threshold 0.11). Exercises `lighting flat` command, Legacy UI `[data-lighting-preset="flat"]` button, `style lighting, Flat (legacy)`, and direct `findGraphicsPreset`/`findLegacyGraphicsPreset` lookups.
2. **Custom background and depth-of-field survive preset switching**: sets custom background `#16283d` and enables DOF, then applies all six ChimeraX keywords via session API and `lighting soft`/`lighting full` commands. Asserts domain `lighting.background`/`graphics.background.color`, custom `depthOfField: { enabled: true }` and exact `dofParams` are unchanged, and Mol\* `renderer.backgroundColor`/`topColor`/`bottomColor` equal `0x16283d` with postprocessing `dof.name === 'on'`.
3. **PNG export signature, dimensions, non-uniform pixels, preset change and round-trip**: exports through the real Capture PNG dialog (`scale = 1`, `background = current`) at measured canvas size. Asserts 8-byte PNG signature, IHDR width/height equal canvas backing size, non-trivial byte length, >30 color buckets, custom `#203040` background pixel match, modal close, distinct PNG after switching to `flat`, and round-trip restoration. Note: `Default` does **not** own `outline.enabled`, so returning `flat → default` legitimately preserves Flat's outlines; the test asserts that preserved-outline PNG still differs and then explicitly sets `outline.enabled: false` to verify clean pixel round-trip (`changedRatio` and `significantDiffRatio` ≤ `0.005`).

## Canonical Linux baselines and cross-platform policy

- **Only `tests/e2e/graphics-lighting-visual.spec.ts-snapshots/*-linux.png` baselines are committed** (18 files, 2,400,169 bytes total, ~2.29 MiB — lossless PNGs straight from Playwright, no recompression artifacts). Playwright appends `-<platform>` automatically via its snapshot name template (`snapshotFileName` returns `lighting-<scene>-<keyword>` base names without a platform suffix).
- **macOS local runs**: macOS SwiftShader/ANGLE output is close to Linux but not guaranteed byte-identical (font antialiasing and driver differences). For local-only baseline generation on macOS run with `--update-snapshots` to create untracked darwin-suffixed baseline files — **do not commit darwin-suffixed baselines**. The authoritative gate is Linux (`Lighting Visual Baselines` workflow and PR CI `Browser E2E (Chromium)`).
- **Normal CI coverage**: PR CI (`ci.yml` → `Browser E2E (Chromium)`) runs all `tests/e2e/*.spec.ts`, which includes all three 6-preset matrix tests against committed Linux baselines plus `graphics-lighting-regression.spec.ts`. `test-results` is uploaded by the existing `browser-test-results` artifact (`if: always()`). No `LIGHTING_BASELINE_PERTURB` is set in normal CI.

## Manual baseline update procedure (review-gated)

`.github/workflows/lighting-baselines.yml` is **`workflow_dispatch`-only** (no `push` or `pull_request` trigger). It never commits to git and uses `permissions: contents: read`.

1. Open **Actions → Lighting Visual Baselines → Run workflow** (on the target branch) with:
   - `mode: update`
   - `perturb: true` (default)
2. The job regenerates the Linux baseline PNGs via `--update-snapshots` on `ubuntu-24.04`, immediately re-verifies them in a clean run (measuring repeat noise), runs functional regression + automated perturbation proof, and verifies the intentional `LIGHTING_BASELINE_PERTURB=1` failure.
3. Download the run artifact `lighting-baselines-<run_id>-<attempt>`. Inspect:
   - `lighting-evidence/snapshots/` (all 18 candidate Linux baseline PNGs)
   - `lighting-evidence/perturb-native/` (`lighting-pocket-simple-expected`, `lighting-pocket-simple-actual`, `lighting-pocket-simple-diff` PNGs)
   - `lighting-evidence/perturb-proof/` (`perturb-` prefixed PNGs) and `perturb-stats` JSON file
   - `lighting-evidence/verify-noise.jsonl` (re-verify diff ratios vs new candidates)
   - all `test-results-*/` folders for failure attachments if re-verification failed
4. **Manual review**: a human with repo write access compares old vs candidate PNGs and confirms the visual change is intended. Only then copy `lighting-evidence/snapshots/` (the Linux baseline PNGs) into `tests/e2e/graphics-lighting-visual.spec.ts-snapshots/`, commit them in a normal reviewed PR (or follow-up commit), and verify `mode: verify` runs green.
5. To run a non-mutating check manually, dispatch with `mode: verify` (default). It compares against committed baselines with `LIGHTING_NOISE_REPORT=1` writing to `lighting-evidence/verify-noise.jsonl` and uploads every `test-results-*` folder (baseline, actual, diff images included on mismatch) via `upload-artifact` (`if: always()`, 30-day retention for `lighting-baselines-*`, 7-day for CI `browser-test-results`).

## Verified differences vs ChimeraX and unmappable parameters

All presets are `compatibility: 'approximate'`, and the baselines pin **MolStudio's approximation**, not ChimeraX's renderer:

- **Shadows and multishadows**: upstream `Full` uses 2048² directional shadow maps (`shadow_depth_bias` 0.005) and 64-direction multishadow maps (`ms_map_size` 1024, `ms_depth_bias` 0.01); `Soft` uses 64-direction multishadow (`1024`/`0.01`); `Gentle` uses `ms_map_size` 128 / `ms_depth_bias` 0.05. Mol\* 5.14 has no 64-direction multishadow pass or equivalent shadow-map depth bias controls: `Full` approximates them with screen-space shadow steps (`steps 8`, `maxDistance 2.5`, `tolerance 1.2`) plus SSAO (`radius 5`, `bias 1.2`), while `Soft` and `Gentle` use ambient-only lighting with SSAO radius/bias (`6/1.05` vs `8/1.3`) to suggest soft occlusion contrast. Unmappable `unsupportedFields` explicitly records renderer shadow map size/depthBias and 64-direction multishadow maps.
- **Depth cueing / fog**: upstream `depth_cue` start/end/color ramps are not preset-driven here (`fog` set `off`; `lighting.depthCue start/end/color ramp` listed in `SHARED_UNSUPPORTED`).
- **Silhouette / outline appearance**: `depth_jump` maps heuristically to Mol\* `outline.threshold` (`0.03 → 0.33`, `0.01 → 0.11`). Upstream `silhouette_width` and thickness controls have no exact Mol\* counterpart; outline color and scale are not preset-owned. `default` and the other non-Flat presets set `outline.threshold` without owning `outline.enabled`, matching upstream `sil.enabled` preservation (and explaining why `flat → default` keeps outlines on until toggled off).
- **Direction convention & preserved fields**: ChimeraX light vectors point along ray propagation and are negated for Mol\* source-pointing vectors (`KEY_SOURCE_DIR_DEFAULT = unitVec(-0.577, 0.577, 0.577)`, `FILL_SOURCE_DIR_CHIMERA = unitVec(0.2, 0.2, 0.959)`). Upstream `Simple` keeps current fill direction/color, but MolStudio `Simple` owns `lighting.fillLight` and resets fill direction to `FILL_SOURCE_DIR_CHIMERA` (known documented limitation).
- **Material and tone-mapping differences**: Mol\* global `material.specularIntensity`/`shininess`, cel-shading steps, and ChimeraX's exact OpenGL lighting model/tone curve are not mapped by these presets (Mol\* `exposure` stays `1`; diffuse = albedo × ambient is Mol\*'s shading model). ChimeraX hardware progressive `IlluminationPass` ray tracing is not toggled by presets.
- **Legend and surface theming**: `electrostatics` legend text and palette mapping are MolStudio's domain/component rendering (`red-white-blue`, `rangeR: 8`, `kT/e` label), not a ChimeraX 2D color key.
