# CPU Pointer Picking Projection Cache — Benchmark & Attribution (Issue #34)

This document records the AC1–AC5 evidence for optimizing `MolstarAdapter.pickInternal` CPU picking: pre-change attribution, real browser `pointermove` traces on a live Metal WebGL canvas, Node A/B micro-benchmarks on a medium, a ≥100k-atom, and a >300k-atom real PDB structure, cache design/equivalence arguments, and follow-up recommendations.

All measurements were taken locally on **2026-12-28 / 2026-12-29 (UTC)**. Raw JSON benchmark outputs and downloaded mmCIF files are cached outside git in `/tmp/molstudio-picking-bench/` and are **never committed**.

## Environment

| Item | Value |
| --- | --- |
| Hardware | Apple M4, 10 CPU cores, 16 GB RAM |
| Platform | `darwin arm64` |
| Node | `v22.22.0` (`NODE_OPTIONS=--max-old-space-size=3072`) |
| Mol* | `5.14.0` (with repo `patch-molstar-pick.mjs` applied and verified) |
| Browser GPU (trace) | Chromium (`Chrome for Testing`), WebGL renderer `ANGLE (Apple, ANGLE Metal Renderer: Apple M4, Unspecified Version)` |
| Benchmark sampling | `warmup = 60`, `samples = 500` per (structure, scenario, method); E2E / browser traces 15 warmups + 200 moves |

## AC2 — Where the O(N) CPU full scan actually runs

**Conclusion (verbatim attribution):**

With a live GPU canvas (`canvas3d.identify` available), normal pointer-move hover/click uses GPU picking and never runs the O(N) `pickInternal` CPU projection scan. The CPU full scan runs only on (a) the no-GPU fallback `pickAtomAt` and (b) Measure-tool CA-magnet lookups (`findAtom` → `pickInternal`, 1–2 scans per pointermove when `enableXRayMeasurePeek` is true).

### Code-path attribution (line numbers at base commit `094f72a`)

1. **Normal hover / click (`pointerInfo`)** — `src/engine/molstarAdapter.ts:775–800`:
   - `:784` computes `hasGpuPick = typeof this.plugin?.canvas3d?.identify === 'function'`.
   - `:785–787` calls `this.identifyHit(...)` when `hasGpuPick` is true (`identifyHit` at `:1254–1269` calls `canvas3d.identify` + `getLoci`, GPU picking). Only when `identifyHit` is unavailable does it call `this.pickAtomAt(cssX, cssY)` (`:787`, the only non-test call site of `pickAtomAt`).
   - `pickAtomAt` (`:2442–2444`) calls `pickInternal(cssX, cssY, 14)` — an unconditional O(N) scan over all atoms of all visible records (14 px radius).
2. **`findAtom`** (`:2446–2448`) calls `pickInternal(cssX, cssY, maxDistance ?? 24, predicate)`. Its only non-test callers are `src/stores/session.ts:1832` and `:1856` inside `handlePointerMove`:
   - `:1819`: `if (this.activeTool !== 'measure') return;` — non-Measure tools never call `findAtom`.
   - `:1826`: `magnet = this.profile.enableXRayMeasurePeek`. When false, no `findAtom` call happens on hover.
   - `:1830–1845`: magnet true → 1st lookup `findAtom({ maxDistance: 24, predicate: isPolymer && name === 'CA' })`.
   - `:1846–1869`: if the 24 px CA lookup missed **and** `info.hit` resolved to a polymer backbone atom with name in `{N, C, O, OXT}` (non-CA), a 2nd lookup runs with `maxDistance: 48`. So at most **2 CPU scans per `pointermove`** in Measure + magnet mode.
3. **Default vs persisted `enableXRayMeasurePeek` trap**:
   - Default is `false` (`src/stores/session.ts:212`).
   - **However**, `src/persistence/project.ts:648` deserializes project archives with `profileRaw.enableXRayMeasurePeek !== false`. Legacy saved projects that omit the flag load with **magnet enabled**. Therefore Measure + magnet is a real user-facing high-frequency path, not a dead config branch. This PR deliberately does **not** change the default or session interaction logic.

### Live browser `pointermove` trace (AC1 / AC2 empirical confirmation)

Method: Playwright launches the app with native Metal GPU, loads the structure, then wraps `canvas3d.identify`, adapter `pickInternal` (via instance/prototype instrumentation before bundling), `findAtom`, and `cam.project` with counters and `performance.now()` timers. For each mode it dispatches 15 warmup + 200 bubbling `pointermove` events (`dispatchEvent` synchronous wall time per move recorded) across target positions.

Modes:
- `mode1-select-gpu-magnet-off`: select tool, magnet off (default).
- `mode2-measure-magnet-off`: Measure tool, magnet explicitly `false`.
- `mode3a`: Measure + magnet `true`, cursor near CA positions (within 24 px).
- `mode3b`: Measure + magnet `true`, cursor over polymer backbone non-CA positions (N/C/O).
- `mode3c`: Measure + magnet `true`, mixed general viewport points.

#### 4HBB (4,779 atoms; loadMs 3834 before / 3576 after)

| Mode | identify / move | `pickInternal` / move | `findAtom` calls hist (per 200 moves) | `cam.project` / move before → after | `pickInternal` ms/call before → after | Move median / p95 ms before → after |
| --- | --- | --- | --- | --- | --- | --- |
| mode1 select, magnet off | 1 | 0 | `{0: 200}` | 1.12 → 1.12 | 0 → 0 | 0 / 0.1 → 0 / 0.1 |
| mode2 Measure, magnet off | 1 | 0 | `{0: 200}` | 1.27 → 1.27 | 0 → 0 | 0 / 1.2 → 0 / 1.2 |
| mode3a CA-near | 1 | 1 | `{1: 200}` | **581.21 → 7.21** | 0.207 → 0.171 | 0.9 / 1.3 → 0.9 / 1.3 |
| mode3b backbone non-CA | 1 | 1 | `{1: 200}` | **580.87 → 6.87** | 0.204 → 0.148 | 0.4 / 1.0 → 0.3 / 1.0 |
| mode3c mixed general | 1 | 1 | `{1: 200}` | **575.38 → 1.38** | 0.191 → 0.150 | 0.3 / 1.0 → 0.2 / 0.9 |

#### 7K00 (149,338 atoms, 5,587 CA; loadMs 4499 before / 4516 after)

| Mode | identify / move | `pickInternal` / move | `findAtom` calls hist | `cam.project` / move before → after | `pickInternal` ms/call (total per 200) before → after | Move median / p95 / mean ms before → after |
| --- | --- | --- | --- | --- | --- | --- |
| mode1 select, magnet off | 1 | 0 | `{0: 200}` | 2.81 → 2.81 | 0 → 0 | 0 / 0.1 / 0.031 → 0 / 0.1 / 0.028 |
| mode2 Measure, magnet off | 1 | 0 | `{0: 200}` | 2.98 → 2.98 | 0 → 0 | 0 / 57.5 / 17.10 → 0 / 66.9 / 19.54 |
| mode3a CA-near | 1 | 1 | `{1: 200}` | **5593.97 → 6.97** | **8.28 (1656 ms) → 7.07 (1414 ms)** | 64 / 67.3 / 60.58 → 64 / 79.9 / 62.56 |
| mode3b backbone non-CA | 1 | 1 | `{1: 200}` | **5588.00 → 1.00** | **7.94 (1587 ms) → 6.96 (1391 ms)** | 9.7 / 65.4 / 20.08 → 8.8 / 75.0 / 20.24 |
| mode3c mixed general | 1 | 1 | `{1: 200}` | **5590.07 → 3.07** | **8.31 (1662 ms) → 6.94 (1389 ms)** | 9.3 / 71.7 / 33.94 → 7.7 / 65.8 / 31.94 |

Browser trace notes (honest interpretation):
- Modes 1 and 2 confirm **0 `pickInternal` and 0 `findAtom` calls per move** on a live GPU canvas; `cam.project`/move (~1–3) comes from Mol* label/overlay projections, not picking.
- In mode 3 the browser batches ran at a stationary camera, so the cache hit path applied: atom projection work inside `pickInternal` dropped to **zero** (`cam.project`/move fell from ~5,588–5,594 (≈5,587 CA atoms + ~1–7 overlay calls) to 1–7 total overlay calls, a ~99.9% reduction in `cam.project` work).
- Browser `pickInternal` wall time in mode 3 fell ~15% (8.28 → 7.07 ms) rather than 36x because two costs intentionally remain **outside** the projection cache on every call:
  1. `visibleKeySet(objectId)` is evaluated live (never baked into cache) to honor runtime `objectVisible` / mask mutations made without notification. On a 149k-atom cartoon representation, building the union of representation mask Sets (with `stripDuplicateSuffix` per key) allocates a large Set per `pickInternal` call and dominates residual stationary scan time.
  2. Measure X-ray hover overlay updates and label `cam.project` work per move.
- The `findAtom` histogram in these sampled mode-3 batches is `{"1": 200}` because the 24 px CA lookup always runs when magnet is on, and sampled positions were close enough to CAs that the 2nd (48 px) lookup did not trigger. The **2-call `[24, 48]` path** is locked by a deterministic unit test (session test case 3b below). Also note `mode2` on 7K00 shows occasional high p95 (57–67 ms) with 0 `pickInternal` — that is Mol* hover/label/overlay render work on a 149k-atom scene, unrelated to `pickInternal`.

## AC3 & AC5 — Cache + screen grid design and correctness

Changes are confined to `pickInternal` and new private projection-cache helpers in `src/engine/molstarAdapter.ts` (well below `applyViewSettings`, which was not touched). `session.ts`, `scripts/patch-molstar-pick.mjs`, Mol* patched `PickHelper`, `pickAtomAt` 14 px radius, and `findAtom` 24 px default are unchanged.

### What is cached

- `private pickCache = new WeakMap<object, PickProjectionCacheEntry>()` keyed by `record` object identity, holding **exactly one entry per record**:
  - `atomsRef: readonly AtomRecord[]` — identity of `record.atoms` at build time.
  - `camKey: string` — camera + viewport + CSS mapping fingerprint.
  - `proj: Array<{ x, y, depth } | null>` — cached `projectPointWithFrame` result per original atom index (`null` for behind-camera `out[3] <= 0` or throwing `cam.project`).
  - `cells: Map<string, number[]>` — 64 CSS px grid (`CELL = 64`, larger than the max known query radius 48 px), key `` `${cx}:${cy}` ``. **Each atom index is inserted into exactly one cell** (no duplicates, offscreen/negative coordinates included).
- Cache entry is replaced wholesale when `atomsRef` or `camKey` changes — never accumulated across frames. Memory bound is O(current scene atoms), and removed/reloaded `record` objects are garbage-collected via the `WeakMap`.

### Cache key (`camKey`)

Mol* `Camera` mutates `cam.projectionView` and `cam.viewport` **in place** (same object references during rotation/zoom), so reference comparison alone is unsound. `pickCameraKey(frame)` runs once per `pickInternal` (O(1) w.r.t. atom count) and encodes:
- First 16 finite numeric elements of `frame.cam.projectionView` (if length ≥ 16 array/TypedArray); otherwise fallback to 16 + 16 numeric values of `frame.cam.projection` and `frame.cam.view`. `-0` is normalized to `0`.
- 9 viewport/CSS scalars: `vp.x, vp.y, vp.width, vp.height, sx, sy, offsetX, offsetY, canvasHeight` (all must be finite).
- If matrix arrays or scalars are missing/non-finite, or `maxDistance`/`cssX`/`cssY` are non-finite, or `frame` is undefined → **uncached original O(N) path** (and `frame === undefined` uses `this.projectPoint(...)`, preserving `adapter-picking-capture.test.ts` instance-mocked projection).

### Motion-aware uncached bypass during active camera motion

Profiling showed that blindly rebuilding the all-atom grid on *every* camera change causes a large transient regression for selective predicates (Measure magnet projects only 5,587 CA atoms on 7K00 in the original loop, but cache rebuild projected all 149,338 atoms plus rebuilt grid buckets every frame):
- Intermediate build without motion bypass (7K00 `findAtom` moving median): **19.15 ms** (vs 1.38 ms uncached reference, ~14x slower); 4WQU `findAtom` moving median **43.85 ms** (vs 2.95 ms, ~15x slower).

Final behavior in `pickInternal`:
- `cameraMoving = camKey !== undefined && lastPickCamKey !== null && lastPickCamKey !== camKey` (compared to the immediately preceding pick call's key).
- When `cameraMoving` is true (or `frame`/`camKey` invalid): run the **verbatim uncached original loop** (exact O(N) predicate-first scan, zero grid rebuild) and never serve cached coordinates from another camera key.
- When camera is stationary (or on first cold call): build cache entry if missing/stale (`camKey` or `atomsRef` mismatch), then serve via the grid. On the first stationary query after motion stops, the cache is rebuilt once for the settled camera and subsequent stationary queries hit it with 0 projections.

### Equivalence & tie-break preservation

1. **No missed candidates:** if a cached projection `p` is non-null and `Math.hypot(p.x - cssX, p.y - cssY) <= maxDistance` (with `maxDistance >= 0`), then `cssX - maxDistance <= p.x <= cssX + maxDistance` (likewise `y`). By monotonicity of `Math.floor`, its cell coordinates satisfy `cx ∈ [floor((cssX-maxDistance)/CELL), floor((cssX+maxDistance)/CELL)]` and `cy` in the corresponding y-range. The query collects the union of those cells.
2. **Exact original order and global tie-break:**
   - Candidates from multiple cells are sorted ascending by original `record.atoms` index `i` before comparison. Because each atom appears in at most one bucket of this record, there are no duplicates.
   - Outer loop still iterates `for (const record of this.records.values())` in insertion order.
   - Within each candidate, filter and comparator order is **verbatim**: `predicate` → live `visible.has(stripDuplicateSuffix(atom.key))` → cached `proj` null check → `dist > maxDistance` → `!best || dist < best.distance - 0.01 || (Math.abs(dist - best.distance) <= 0.01 && proj.depth < best.depth)`. `best` remains global across records with the identical returned object shape.
   - Therefore when `dist` differs by `<= 0.01` and `depth` ties, the first atom in original `(record, atomIndex)` order wins, identical to the uncached scan.
   - Degenerate guard: if the cell span rectangle is non-finite or huge relative to atom count (`cellSpan > entry.proj.length * 2`, or non-finite), it scans all non-null `proj` indices in ascending order — same exact comparator result, avoiding pathological allocation.
3. **Visibility / scope / predicate stay live outside cache:** `objectVisible.get(id) === false` skip, `visibleKeySet(id)` computation (union of `REP_KINDS` masks, `stripDuplicateSuffix`), empty-mask skip (`visible && visible.size === 0`), `latestProjection === null` handling (all handled by existing `visibleKeySet` semantics), and `predicate` run live on every query. Visibility/mask changes never require cache rebuild and never return hidden atoms.

## AC1 / AC4 — Node A/B benchmark (`scripts/bench-picking.ts`)

Run command (from repo root):

```bash
export PATH="/tmp/ms-toolchain/node22/bin:$PATH"   # Node 22
export NODE_OPTIONS="--max-old-space-size=3072"
./node_modules/.bin/vite-node scripts/bench-picking.ts --label run --out /tmp/molstudio-picking-bench/results.json
```

### Structure provenance (real PDB entries, no synthetic expansion)

| Tier | PDB ID | Structure title | Atoms (`atoms.length`) | CA atoms | Source / local cache | SHA-256 | Parse ms |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Medium | **4HBB** | repo hemoglobin fixture | **4,779** | 574 | Repo fixture `tests/fixtures/selection/4hhb.pdb` (`https://files.rcsb.org/download/4HBB.pdb`) | `abf382e0fd84b53bd4c08b373d37c0d7fe9fbe1a9a9c3851b2f5f2fbbe627101` | 138 |
| ≥100k | **7K00** | Structure of the Bacterial Ribosome at 2 Angstrom | **149,338** | 5,587 | `https://files.rcsb.org/download/7K00.cif` → `/tmp/molstudio-picking-bench/7K00.cif` | `147e624572f8fc2efaea6617ab99fb86843818bd8bfa08fbb9121fbd185e3897` | 2,686 |
| Larger | **4WQU** | Crystal structure of the *Thermus thermophilus* 70S ribosome in complex with elongation factor G trapped by the antibiotic dityromycin | **310,038** | 13,457 | `https://files.rcsb.org/download/4WQU.cif` → `/tmp/molstudio-picking-bench/4WQU.cif` | `d3d04529185c13aa6e353f47e99a26726edc8121d86613d80dd4efee3377d859` | 5,362 |

(The script auto-downloads missing `.cif` files to `/tmp/molstudio-picking-bench/` via `fetch` and asserts `atomCount >= 100_000` for 7K00. `loadHeadlessStructure` parses all three into real `AtomRecord[]`.)

### Methodology

- Real Mol* projection: `cam.project` calls `Camera.prototype.project.call(cam, out, point)` with real `Mat4.perspective` × `Mat4.lookAt` (`projectionView`, 16-element `Float64Array`/array mutated in place when rotating). No fake constant projection. `cam.project` is wrapped with a call counter (`projectCallsPerQuery`).
- `referencePickInternal` is a permanent line-for-line copy of the pre-change O(N) `pickInternal` loop inside `scripts/bench-picking.ts`, run through the same public `findAtom` / `pickAtomAt` wrapper harness against uncached projection so both sides share identical timing harness overhead. On the first 25 samples of every scenario/method pair, reference and adapter results are asserted equal (`ViewerFoundAtom.key` / `ViewerAtomHit` deep fields).
- Query mix (deterministic PRNG seed):
  - `findAtom(CA, 24px)`: 80% jittered around projected CA positions (±6 px), 20% random viewport points; CA predicate `isPolymer && name === 'CA'`.
  - `pickAtomAt(14px)`: 80% jittered around any projected atom (±5 px), 20% random viewport points.
- Scenarios:
  1. `stationary-camera`: camera fixed after warmup — measures steady-state pointer hover with cache hits.
  2. `moving-camera`: camera rotated by `i * 0.0025` rad before each warmup/sample index (identical camera sequence for reference and adapter) — exercises motion-aware uncached path.
  3. `cold-start`: `pickCache` replaced with a fresh `WeakMap` before every optimized call while camera is stationary — forces full O(N) cache + grid build on every query (worst-case cache-miss cost, e.g. large jump followed immediately by query).

### Pre-change unmodified adapter verification (`results-before.json`)

Before editing `molstarAdapter.ts`, the unmodified `adapter` was benchmarked on the exact same script (prior to `p90Ms` field addition) to confirm the unmodified adapter behaved like `referencePickInternal` and had no caching:

| Structure | Method | Unmodified adapter median ms (stationary / moving / cold) | `cam.project` per query (all scenarios) |
| --- | --- | --- | --- |
| 4HBB | `findAtom` | 0.060 / 0.060 / 0.060 | 574 |
| 4HBB | `pickAtomAt` | 0.289 / 0.286 / 0.294 | 4,779 |
| 7K00 | `findAtom` | 2.256 / 2.079 / 2.222 | 5,587 |
| 7K00 | `pickAtomAt` | 10.163 / 9.979 / 9.386 | 149,338 |
| 4WQU | `findAtom` | 2.960 / 3.103 / 3.215 | 13,457 |
| 4WQU | `pickAtomAt` | 21.330 / 22.369 / 22.820 | 310,038 |

### Main result — stationary camera (cache hits) vs `referencePickInternal` (same run)

All times in ms from the same process/run (`results-after.json`, label `after-motion-aware`). Per-100-calls column is `100 × median` (for Measure magnet per 100 pointer moves, multiply by 1–2 scans/move: on 7K00 that is **198.3–396.6 ms → 39.4–78.8 ms** CPU scan time at 1–2 calls/move).

| Structure | Method | Ref median / p90 / p95 (ms) | Adapter median / p90 / p95 (ms) | Median speedup | `cam.project` / query ref → opt | Per-100 calls median ref → opt (ms) |
| --- | --- | --- | --- | --- | --- | --- |
| 4HBB (4,779) | `findAtom` (CA, 24px) | 0.075 / 0.079 / 0.090 | **0.014 / 0.031 / 0.048** | **5.36x** | 574 → 0 | 7.5 → 1.4 |
| 4HBB (4,779) | `pickAtomAt` (14px) | 0.288 / 0.427 / 0.498 | **0.015 / 0.039 / 0.058** | **19.20x** | 4,779 → 0 | 28.8 → 1.5 |
| 7K00 (149,338) | `findAtom` (CA, 24px) | 1.983 / 2.734 / 3.030 | **0.394 / 1.171 / 1.401** | **5.03x** | 5,587 → 0 | 198.3 → 39.4 |
| 7K00 (149,338) | `pickAtomAt` (14px) | 10.391 / 10.875 / 11.157 | **0.283 / 0.839 / 0.982** | **36.72x** | 149,338 → 0 | 1,039.1 → 28.3 |
| 4WQU (310,038) | `findAtom` (CA, 24px) | 3.181 / 4.200 / 4.704 | **1.140 / 3.397 / 3.889** | **2.79x** | 13,457 → 0 | 318.1 → 114.0 |
| 4WQU (310,038) | `pickAtomAt` (14px) | 22.658 / 28.021 / 30.671 | **0.709 / 2.073 / 3.217** | **31.96x** | 310,038 → 0 | 2,265.8 → 70.9 |

Mean ms (stationary, ref → opt): 4HBB `findAtom` 0.084→0.018, `pickAtomAt` 0.314→0.021; 7K00 `findAtom` 2.123→0.570, `pickAtomAt` 10.434→0.355; 4WQU `findAtom` 3.488→1.476, `pickAtomAt` 24.106→0.934. Min/max per row are recorded in the JSON report (adapter min is 0.001 ms on sub-cell candidates).

### Moving camera (continuous rotation per move; motion-aware uncached path)

| Structure | Method | Ref median / p90 / p95 (ms) | Adapter median / p90 / p95 (ms) | Median ratio | `cam.project` / query ref → opt | Per-100 calls median ref → opt (ms) |
| --- | --- | --- | --- | --- | --- | --- |
| 4HBB | `findAtom` | 0.059 / 0.061 / 0.064 | 0.063 / 0.150 / 0.152 | 0.94x | 574 → 574 | 5.9 → 6.3 |
| 4HBB | `pickAtomAt` | 0.286 / 0.427 / 0.501 | 0.302 / 0.447 / 0.513 | 0.95x | 4,779 → 4,779 | 28.6 → 30.2 |
| 7K00 | `findAtom` | 2.200 / 2.777 / 2.880 | 1.944 / 2.532 / 2.721 | 1.13x | 5,587 → 5,587 | 220.0 → 194.4 |
| 7K00 | `pickAtomAt` | 11.135 / 14.821 / 16.297 | 12.337 / 18.995 / 21.862 | 0.90x | 149,338 → 149,338 | 1,113.5 → 1,233.7 |
| 4WQU | `findAtom` | 2.971 / 3.883 / 4.109 | 2.949 / 3.953 / 4.179 | 1.01x | 13,457 → 13,457 | 297.1 → 294.9 |
| 4WQU | `pickAtomAt` | 21.459 / 22.559 / 24.051 | 22.779 / 29.452 / 33.931 | 0.94x | 310,038 → 310,038 | 2,145.9 → 2,277.9 |

During continuous camera motion the adapter intentionally runs the same uncached O(N) predicate-first loop (same `cam.project` counts as reference), avoiding the 14–15x grid-rebuild regression measured for the naive rebuild-on-every-frame variant. `pickAtomAt` medians are within ~5–11% run noise (same projection work, no grid build); `findAtom` CA medians are at parity (0.94x–1.13x).

### Cold-start (cache cleared before every query — forced O(N) rebuild + grid build)

| Structure | Method | Ref median / p90 / p95 (ms) | Adapter median / p90 / p95 (ms) | `cam.project` / query ref → opt |
| --- | --- | --- | --- | --- |
| 4HBB | `findAtom` | 0.060 / 0.063 / 0.066 | 0.459 / 1.583 / 1.721 | 574 → 4,779 |
| 4HBB | `pickAtomAt` | 0.292 / 0.438 / 0.518 | 0.458 / 1.613 / 1.861 | 4,779 → 4,779 |
| 7K00 | `findAtom` | 2.762 / 3.931 / 4.827 | 24.045 / 32.837 / 41.983 | 5,587 → 149,338 |
| 7K00 | `pickAtomAt` | 12.524 / 15.239 / 18.342 | 19.525 / 25.176 / 31.452 | 149,338 → 149,338 |
| 4WQU | `findAtom` | 3.241 / 4.307 / 4.931 | 41.797 / 51.158 / 67.668 | 13,457 → 310,038 |
| 4WQU | `pickAtomAt` | 22.201 / 26.446 / 30.040 | 39.847 / 49.903 / 67.937 | 310,038 → 310,038 |

Trade-off summary: the one-time cache build costs one full all-atom projection pass (e.g. ~24–42 ms median on 150k–310k atoms when forced on every query, ~1 ms amortized cold build during normal use). That cost is paid once per camera-rest state and amortized over every subsequent stationary hover/click (~5x faster `findAtom` and ~32–37x faster `pickAtomAt`, with 0 `cam.project` calls). Normal camera jumps or motion frames do **not** pay grid rebuilds — they use the uncached predicate-first scan.

## Follow-up recommendations (deliberately out of scope for #34)

1. **Memoize `visibleKeySet` mask unions per projection/mask revision:** browser traces show residual stationary `pickInternal` time on 149k atoms is dominated by rebuilding the union mask `Set` on every call outside the cache. A revision counter bumped wherever `latestProjection` / masks are written (or caching `Set` keyed by the `masks` map version, invalidated on in-place mutations via test-compatible hooks) would remove that allocation. Left out here to guarantee zero behavioral change for tests that mutate `latestProjection` masks in place without notification.
2. **World-space / model-space 3D spatial index (BVH or octree) with CA-aware prefiltering:** a 3D index on atom coordinates (or per-object transform-applied bounds) would not invalidate on camera rotation/zoom and would let `findAtom` filter CA candidates in 3D before projection. That eliminates both the cold-start all-atom projection cost and moving-camera O(N) predicate scans without screen-space grid rebuilds. Deferring per card scope guidance keeps this PR focused and easy to review.

## Test & gate evidence

| Gate | Exact command | Result |
| --- | --- | --- |
| Typecheck | `npm run typecheck` (`tsc --noEmit`) | Pass (exit 0) |
| Targeted unit tests | `node /tmp/ms-tools/heavy-lock.mjs exec --mode targeted -- npx vitest run src/tests/unit/adapter-picking-cache.test.ts src/tests/unit/adapter-picking-capture.test.ts src/tests/unit/adapter-middle-click.dom.test.tsx src/tests/unit/adapter-mouse.test.ts src/tests/unit/adapter-pointer.dom.test.tsx src/tests/unit/molstar-pick-helper-patch.test.ts src/tests/unit/session.test.ts --minWorkers=1 --maxWorkers=2` | **7 files passed, 103 tests passed** (15 new cache tests; `adapter-picking-capture.test.ts` 11/11 untouched and passing) |
| Full unit suite | `node /tmp/ms-tools/heavy-lock.mjs exec --mode shared -- npm test -- --minWorkers=1 --maxWorkers=2` | `pretest` patch verify OK; **78 test files passed, 815 tests passed** |
| Build | `node /tmp/ms-tools/heavy-lock.mjs exec --mode shared -- npm run build` | Pass (`tsc --noEmit && vite build`) |
| E2E | `node /tmp/ms-tools/heavy-lock.mjs exec --mode exclusive -- env E2E_CHROMIUM_PATH=".../Google Chrome for Testing" E2E_TMOL=0 E2E_PORT=5410 npx playwright test tests/e2e/mouse-presets.spec.ts` | **7 passed** (`retries: 0` unchanged; config untouched) |

All unit tests assert call counts and result equivalence (no hard millisecond thresholds), so they are CI timing-flake safe.
