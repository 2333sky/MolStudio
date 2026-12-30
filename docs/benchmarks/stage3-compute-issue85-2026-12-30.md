# Issue #85 stage 3 — SASA / pocket / grid cache / worker scheduler benchmark

Date: 2026-12-30  
Baseline: `baa9be7b0c5f04bbcd920f6de2fb46d2cf163b53` (`baa9be7`, direct base of stage 3)  
Current: working tree measured on branch `qoder/issue85-stage3` on top of HEAD `baa9be7b0c5f04bbcd920f6de2fb46d2cf163b53` (stage-3 changes measured from the working tree before commit)  
Scope: `Refs #85` (stage 3 of deep optimization; issue #85 intentionally stays open).

## Scope, red lines and non-goals

- **Pure CPU / data-path measurements only.** No WebGL/GPU frame-rate certification, no VRAM measurement, no Surface representation benchmark, no 30-minute session SLO certification, and **no 1,000,000-atom WebGL stress test** were run (this sandbox only has SwiftShader software rendering). Real GPU / Surface / 30-min SLO items of #85 remain uncertified.
- **PyMOL numerical and visual semantics unchanged**: Shrake–Rupley sampling remains **92 golden-spiral sphere points**; solvent probe = 1.4 Å and molecular/vdW probe = 0 Å; `targetKeys` restricts *which atoms are computed/reported*, never which atoms occlude (every atom of the owning object still occludes).
- `get_area` still does not push undo/redo history (`markChanged` is not called); `pocket` keeps its existing session/history behaviour. Float64 coordinates and per-atom Double precision areas are unchanged.

## Environment & methodology

- CPU: Intel(R) Xeon(R) Processor (4 logical cores); RAM: 7.76 GB; OS: linux 5.10.134-013.10.2.kangaroo.al8.x86_64 (x64)
- Node: v22.23.2; esbuild: 0.25.12; Mol*: 5.14.0
- Protocol: baseline and current run **sequentially in separate child processes** with `--expose-gc --max-old-space-size=6144` (baseline code bundled from a detached worktree at `baa9be7`, current from the working tree; no overlapping CPU load and no concurrent local test/build jobs).
- Timings: median of 7 measured runs after 2 warmup runs (full-atom SASA capped at 5 runs / 1 warmup on 6FVV); p90 and per-run arrays are in the JSON.
- `cold grid` = shared spatial-grid LRU cleared before every measured run (current rebuilds its full-object SASA grid inside the timed call; pocket builds its tiny reference-only grid fresh on every call regardless). `warm grid` (subset SASA rows) = repeated calls on the same `obj.atoms` array without clearing; baseline has no grid cache so its `warm` runs rebuild the grid every call (and its subset `get_area` path computes **all** atoms then filters to the selection).
- Spatial grid cache (`createSpatialGridCache`) is keyed by `WeakRef(points)` identity + normalized `cellSize`, holds only a weak reference to the caller's atom array (never keeps an edited/unloaded array alive), budgets entries by bytes (default 256 MiB / 32 entries), and never changes `GridLookup3D` query results.

## Fixture provenance

| Fixture | Atoms | Bonds | Ligand instance | Ligand atoms (heavy) | SHA-256 |
|---|---:|---:|---|---:|---|
| 11FB (real PDB) | 1,573 | 1,405 | `GDP` (`A|202`) | 28 (28) | `d2ab746cdf99298c…` |
| 3HYW (real mmCIF) | 22,002 | 21,443 | `FAD` (`A|441`) | 53 (53) | `71edcf35f4cce362…` |
| 6FVV (real mmCIF) | 110,420 | 112,345 | `ATP` (`I|501`) | 31 (31) | `9636a48ee1d93396…` |

Multi-object scene `multi-6fvv-3hyw`: objects `[6FVV (110,420 atoms), 3HYW (22,002 atoms)]` (132,422 atoms total, synthetic co-located 2-object scene to exercise cross-object `all-objects` search and tie-breaks), reference = ATP in 6FVV + FAD in 3HYW; `all-objects` result has 46 rows / 323 pocket atoms (identical on both sides).

Full real-fixture SHA-256 (verified before loading):
- 11FB.pdb: `d2ab746cdf99298cdd596e5367ea754f19d72508d4d7160759794fd164ba8475`
- 3HYW.cif: `71edcf35f4cce362c2523a47031b7ae00b272e7dd0dbd46a6219141c4fcf9f1a`
- 6FVV.cif: `9636a48ee1d933963cf77049ab8dd086ac44956b1a0896e04ce54bbac98cc88a`

## Golden equivalence (bit-exact / structural identity)

All **52** checks passed (20 cross-side baseline-vs-current digests + 32 within-side parity checks). The script exits non-zero if any check fails.

| Check | Type | Result | Digest / detail |
|---|---|---|---|
| `sasa:full:1.4:11fb` | baseline vs current | PASS | `1d01fe657dd399c6…` (1573 keys) |
| `sasa:full:0:11fb` | baseline vs current | PASS | `1b4b536b20aac08e…` (1573 keys) |
| `sasa:subset:1.4:11fb` | baseline vs current | PASS | `16f38054cd937f87…` (28 keys) |
| `sasa:subset:0:11fb` | baseline vs current | PASS | `3dc0f0689b8bf64d…` (28 keys) |
| `sasa:full:1.4:3hyw` | baseline vs current | PASS | `d4872f77f9529553…` (22002 keys) |
| `sasa:full:0:3hyw` | baseline vs current | PASS | `4f5ab01b36df6439…` (22002 keys) |
| `sasa:subset:1.4:3hyw` | baseline vs current | PASS | `e141ad35c62edc71…` (53 keys) |
| `sasa:subset:0:3hyw` | baseline vs current | PASS | `7ad4c90b0acbddfa…` (53 keys) |
| `sasa:full:1.4:6fvv` | baseline vs current | PASS | `071393fed25e5f0e…` (110420 keys) |
| `sasa:full:0:6fvv` | baseline vs current | PASS | `25bf331ac9d16da5…` (110420 keys) |
| `sasa:subset:1.4:6fvv` | baseline vs current | PASS | `f68d528bf9ee8e88…` (31 keys) |
| `sasa:subset:0:6fvv` | baseline vs current | PASS | `52fc804e240c2ccf…` (31 keys) |
| `pocket:reference-objects:11fb` | baseline vs current | PASS | `b639946de781640d…` (19 rows) |
| `pocket:all-objects:11fb` | baseline vs current | PASS | `b639946de781640d…` (19 rows) |
| `pocket:reference-objects:3hyw` | baseline vs current | PASS | `d94a9a800e6a9be4…` (31 rows) |
| `pocket:all-objects:3hyw` | baseline vs current | PASS | `d94a9a800e6a9be4…` (31 rows) |
| `pocket:reference-objects:6fvv` | baseline vs current | PASS | `5f3b80b76d5ef7da…` (15 rows) |
| `pocket:all-objects:6fvv` | baseline vs current | PASS | `5f3b80b76d5ef7da…` (15 rows) |
| `pocket:reference-objects:multi-6fvv-3hyw` | baseline vs current | PASS | `f4db174578b6e367…` (46 rows) |
| `pocket:all-objects:multi-6fvv-3hyw` | baseline vs current | PASS | `5cc4612c5b1c07b3…` (46 rows) |
| `baseline:pocketColdWarmIdentical:reference-objects:11fb` | baseline internal | PASS | identical |
| `baseline:pocketColdWarmIdentical:all-objects:11fb` | baseline internal | PASS | identical |
| `baseline:pocketColdWarmIdentical:reference-objects:3hyw` | baseline internal | PASS | identical |
| `baseline:pocketColdWarmIdentical:all-objects:3hyw` | baseline internal | PASS | identical |
| `baseline:pocketColdWarmIdentical:reference-objects:6fvv` | baseline internal | PASS | identical |
| `baseline:pocketColdWarmIdentical:all-objects:6fvv` | baseline internal | PASS | identical |
| `baseline:pocketColdWarmIdentical:reference-objects:multi-6fvv-3hyw` | baseline internal | PASS | identical |
| `baseline:pocketColdWarmIdentical:all-objects:multi-6fvv-3hyw` | baseline internal | PASS | identical |
| `current:sasaAsyncBitIdentical:1.4:11fb` | current internal | PASS | identical |
| `current:sasaAsyncBitIdentical:1.4:3hyw` | current internal | PASS | identical |
| `current:sasaAsyncBitIdentical:1.4:6fvv` | current internal | PASS | identical |
| `current:pocketColdWarmIdentical:reference-objects:11fb` | current internal | PASS | identical |
| `current:pocketAsyncIdentical:reference-objects:11fb` | current internal | PASS | identical |
| `current:pocketColdWarmIdentical:all-objects:11fb` | current internal | PASS | identical |
| `current:pocketAsyncIdentical:all-objects:11fb` | current internal | PASS | identical |
| `current:pocketColdWarmIdentical:reference-objects:3hyw` | current internal | PASS | identical |
| `current:pocketAsyncIdentical:reference-objects:3hyw` | current internal | PASS | identical |
| `current:pocketColdWarmIdentical:all-objects:3hyw` | current internal | PASS | identical |
| `current:pocketAsyncIdentical:all-objects:3hyw` | current internal | PASS | identical |
| `current:pocketColdWarmIdentical:reference-objects:6fvv` | current internal | PASS | identical |
| `current:pocketAsyncIdentical:reference-objects:6fvv` | current internal | PASS | identical |
| `current:pocketColdWarmIdentical:all-objects:6fvv` | current internal | PASS | identical |
| `current:pocketAsyncIdentical:all-objects:6fvv` | current internal | PASS | identical |
| `current:pocketColdWarmIdentical:reference-objects:multi-6fvv-3hyw` | current internal | PASS | identical |
| `current:pocketAsyncIdentical:reference-objects:multi-6fvv-3hyw` | current internal | PASS | identical |
| `current:pocketColdWarmIdentical:all-objects:multi-6fvv-3hyw` | current internal | PASS | identical |
| `current:pocketAsyncIdentical:all-objects:multi-6fvv-3hyw` | current internal | PASS | identical |
| `current:cooperativeHeartbeatDigestParity:6fvv` | current internal | PASS | identical |
| `current:runnerDedupeAllRepliesMatch` | current internal | PASS | 1 compute call(s) for 16 concurrent requests |
| `current:runnerPriorityOrder` | current internal | PASS | blocker-high > interactive-high-enqueued-last > normal-0 > normal-1 > low-0 > low-1 > low-2 > low-3 > low-4 > low-5 |
| `current:gridQueryParity:3hyw` | current internal | PASS | 200 sampled queries |
| `current:gridQueryParity:6fvv` | current internal | PASS | 200 sampled queries |

## Full-object SASA (all atoms computed; 92 sphere points, probe 1.4 Å solvent and 0 Å molecular)

| Metric | Scene | Baseline median (ms) | Current median (ms) | Speedup | Current min–max (ms) |
|---|---|---:|---:|---:|---:|
| Full SASA, probe 1.4 Å (solvent), all atoms, cold grid | 11FB (1,573 atoms) | 32.8 | 24.8 | 1.32× | 24.5–33.9 |
| Full SASA, probe 0 Å (molecular/vdW), all atoms, cold grid | 11FB (1,573 atoms) | 14.3 | 3.9 | 3.68× | 3.9–29.7 |
| Full SASA, probe 1.4 Å (solvent), all atoms, cold grid | 3HYW (22,002 atoms) | 291.6 | 154.9 | 1.88× | 154.3–179.7 |
| Full SASA, probe 0 Å (molecular/vdW), all atoms, cold grid | 3HYW (22,002 atoms) | 139.2 | 56.2 | 2.48× | 55.9–57.1 |
| Full SASA, probe 1.4 Å (solvent), all atoms, cold grid | 6FVV (110,420 atoms) | 1351.9 | 725.6 | 1.86× | 720.4–734.2 |
| Full SASA, probe 0 Å (molecular/vdW), all atoms, cold grid | 6FVV (110,420 atoms) | 707.8 | 280.1 | 2.53× | 276.7–280.8 |

Both sides compute every atom of the object and build a spatial grid inside the timed call (current also populates its bounded LRU on cold miss). Gains here come from precomputed typed-array sphere coordinates (92 points unchanged), memoized VdW radii, reusable typed-array occluder buffers and stable closest-first insertion sort (replacing per-atom `{d2, sqRadius, dx, dy, dz}` object allocation + array `.sort`).

## Ligand-subset SASA (`get_area ligand` / `targetKeys`, occlusion against ALL atoms of the object)

| Metric | Scene | Baseline median (ms) | Current median (ms) | Speedup | Current min–max (ms) |
|---|---|---:|---:|---:|---:|
| Ligand subset SASA, probe 1.4 Å, cold grid | 11FB (1,573 atoms) | 23.5 | 0.5 | 46.30× | 0.5–0.6 |
| Ligand subset SASA, probe 1.4 Å, warm grid | 11FB (1,573 atoms) | 22.1 | 0.4 | 55.59× | 0.4–0.5 |
| Ligand subset SASA, probe 0 Å, warm grid | 11FB (1,573 atoms) | 10.9 | 0.3 | 43.43× | 0.2–0.3 |
| Ligand subset SASA, probe 1.4 Å, cold grid | 3HYW (22,002 atoms) | 289.9 | 2.9 | 100.26× | 2.8–3.0 |
| Ligand subset SASA, probe 1.4 Å, warm grid | 3HYW (22,002 atoms) | 289.6 | 2.1 | 140.01× | 2.0–2.1 |
| Ligand subset SASA, probe 0 Å, warm grid | 3HYW (22,002 atoms) | 141.9 | 1.8 | 78.83× | 1.8–2.5 |
| Ligand subset SASA, probe 1.4 Å, cold grid | 6FVV (110,420 atoms) | 1388.1 | 12.0 | 115.62× | 11.6–14.4 |
| Ligand subset SASA, probe 1.4 Å, warm grid | 6FVV (110,420 atoms) | 1371.6 | 8.0 | 172.13× | 7.8–8.1 |
| Ligand subset SASA, probe 0 Å, warm grid | 6FVV (110,420 atoms) | 674.4 | 7.9 | 85.50× | 7.7–8.1 |

- Baseline (legacy `get_area`): computes `shrakeRupleyAreas(obj.atoms, probe)` for **all** atoms of the object, then filters to the ligand keys — in both `cold` and `warm` rows.
- Current: `shrakeRupleyAreas(obj.atoms, probe, targetKeys)` computes **only** `targetKeys` (occlusion still against all atoms of the object), using the spatial-grid LRU on cache hit. `cold` still builds the full-object grid from scratch each run and is shown separately from `warm` (repeated command on unchanged structure).

## Pocket neighbourhood (`pocket`, cutoff = 4 Å, `heavyOnly=true`, `byres=true`)

| Metric | Scene | Baseline median (ms) | Current median (ms) | Speedup | Current min–max (ms) |
|---|---|---:|---:|---:|---:|
| Pocket (scope=reference-objects, default) | 11FB (1,573 atoms) | 1.4 | 0.7 | 1.84× | 0.6–0.9 |
| Pocket (scope=all-objects) | 11FB (1,573 atoms) | 0.5 | 0.6 | 0.76× | 0.6–0.7 |
| Pocket (scope=reference-objects, default) | 3HYW (22,002 atoms) | 11.4 | 5.8 | 1.97× | 2.4–6.2 |
| Pocket (scope=all-objects) | 3HYW (22,002 atoms) | 11.3 | 2.5 | 4.58× | 2.4–6.2 |
| Pocket (scope=reference-objects, default) | 6FVV (110,420 atoms) | 30.3 | 12.0 | 2.52× | 12.0–13.8 |
| Pocket (scope=all-objects) | 6FVV (110,420 atoms) | 30.2 | 12.2 | 2.48× | 11.8–12.3 |
| Pocket (scope=reference-objects, default) | 2-object scene (6FVV + 3HYW) | 48.6 | 17.2 | 2.83× | 16.6–21.0 |
| Pocket (scope=all-objects) | 2-object scene (6FVV + 3HYW) | 48.3 | 23.8 | 2.03× | 16.6–37.4 |

- Baseline builds fresh `{objectId, key, x, y, z}` `PointAtom` wrapper objects + a fresh `GridLookup3D` over reference points on every call, and for `byres=true` rescans `obj.atoms` **for every matched residue group** to expand whole-residue members.
- Current builds a compact `Float64Array` `GridLookup3D` over **only the eligible reference coordinates** (`buildSpatialGridFromArrays`, zero `PointAtom` wrapper objects — a ligand reference is ~30–50 points, so the grid itself is tiny and built fresh each call without cache-lookup overhead), pre-filters environment atoms with an exact reference bounding box expanded by `queryRadius` (atoms outside it cannot be within `cutoff` and skip `grid.find` entirely), and builds each object's residue-key index **once per call** instead of once per matched residue. `reference-objects` (default), legacy `all-objects`, and a 2-object cross-object scene are all verified byte-identical in output (rows, member order, `minDistance`, nearest atom pair, warnings, order). On tiny 11FB (1,573 atoms) absolute pocket times are sub-millisecond (~0.5–1.4 ms) where 5–7-run medians are dominated by timer/JIT noise (on a 1-object scene `all-objects` and `reference-objects` execute equivalent work yet their baseline medians differ 0.5 vs 1.4 ms); on 3HYW, 6FVV and the 2-object scene speedups are consistently >1.6×.

## Spatial-grid LRU cache (current-only capability)

| Fixture | Fresh `buildSpatialGrid` median (ms) | Warm `buildCachedSpatialGrid` per call (µs) | Cold/warm ratio | Query parity (count & exact index order) |
|---|---:|---:|---:|---|
| 3HYW | 1.1 | 0.259 | 4154× | PASS (200 probes) |
| 6FVV | 5.3 | 0.133 | 39639× | PASS (200 probes) |

Sample cache stats after warm-hit loop on 6FVV: `entries=1`, `hits=9001`, `misses=1`. Eviction/budget policy is unit-tested in `src/tests/unit/spatial-grid-cache.test.ts`.

## Main-thread event-loop blocking vs cooperative chunking (6FVV, 110,420 atoms)

Measured in-process with a 5 ms `setInterval` heartbeat (median of 3 samples per row; `wallMs` times the operation itself, then one macrotask turn is allowed to flush starved timer callbacks before reading gaps). `maxHeartbeatGapMs` is the median longest observed wall interval between timer callbacks (it includes the 5 ms nominal timer period), so it upper-bounds the longest single uninterrupted block of the event loop during the call. `Ticks` is the median number of 5 ms timer callbacks that fired during the call (+ flush turn).

| Operation | Variant | Wall time median (ms) | Wall min–max (ms) | Max heartbeat gap median (ms) | Ticks (median) |
|---|---|---:|---:|---:|---:|
| Full SASA (probe 1.4 Å) | Baseline sync `shrakeRupleyAreas` | 1330.97 | 1328.01–1337.82 | 1331.24 | 1 |
| Full SASA (probe 1.4 Å) | Current sync `shrakeRupleyAreas` | 717.78 | 717.18–724.18 | 717.94 | 1 |
| Full SASA (probe 1.4 Å) | Current `shrakeRupleyAreasAsync` default (`yieldEvery=256`) | 1194.03 | 1192.18–1194.81 | 7.78 | 217 |
| Full SASA (probe 1.4 Å) | Current `shrakeRupleyAreasAsync` `yieldEvery=1024` | 853.22 | 839.24–860.53 | 24.41 | 108 |
| Pocket (`all-objects`, cutoff 4 Å) | Baseline sync `analyzePocket` | 35.36 | 31.02–37.76 | 35.57 | 1 |
| Pocket (`all-objects`, cutoff 4 Å) | Current sync `analyzePocket` | 11.68 | 11.53–11.77 | 12.61 | 1 |
| Pocket (`all-objects`, cutoff 4 Å) | Current `analyzePocketAsync` default (`yieldEvery=512`) | 248.42 | 245.65–251.27 | 9.29 | 48 |
| Pocket (`all-objects`, cutoff 4 Å) | Current `analyzePocketAsync` `yieldEvery=2048` | 74.06 | 73–76.06 | 7.22 | 14 |

Interpretation: synchronous calls block the event loop for their entire duration (hundreds of ms to seconds on 6FVV). Cooperative async variants cap each uninterrupted slice to roughly one `yieldEvery` chunk and yield via macrotask `setTimeout(0)` so worker `message` events (cancellation / higher-priority requests) and UI events can be delivered. That macrotask timer floor (~1 ms per yield in Node/Chromium) adds wall-time overhead to inline async runs — which is why `get_area`/`pocket` dispatch to the **Web Worker** by default (`headlessComputeClient`) and only fall back to inline cooperative execution when workers are unavailable or fail. Async outputs are verified bit-identical to sync outputs above.

## Worker task scheduler: in-flight dedupe and priority (current-only runner APIs)

### In-flight request dedupe (6FVV, 4,000 polymer heavy target atoms, occlusion against all 110,420 atoms)

| Pattern | Wall time (ms) | Actual `shrakeRupleyAreas` invocations | Replies / correctness |
|---|---:|---:|---|
| 16 identical requests issued **sequentially** (no overlap) | 1504.49 | 16 | 16/16 match expected areas: PASS |
| 16 identical requests issued **concurrently** (in-flight dedupe) | 93.92 | 1 | 16/16 replies, all match expected: PASS |

Concurrent identical callers share one in-flight computation while each subscriber still receives its own response keyed by its own request `id` (wall time ratio sequential/concurrent = 16.02×). Deduplication keys use JSON-encoded object signatures (including object name and whether inline `atoms` were supplied) and target/reference pairs, so keys containing `,`/`;` cannot collide.

### Priority scheduling (`maxConcurrency=1`, real 3HYW SASA tasks)

Tasks submitted in order: `blocker-high` (starts immediately), then 6 `low` tasks, then 2 `normal` tasks, and finally `interactive-high-enqueued-last` (`priority: 'high'`).

Observed completion order: `blocker-high → interactive-high-enqueued-last → normal-0 → normal-1 → low-0 → low-1 → low-2 → low-3 → low-4 → low-5`

Matches expected priority order (`high` < `normal` < `low`, FIFO within same priority): **PASS**. The interactive high-priority SASA enqueued last finished in slot #2 (immediately after the already-running task), ahead of all 8 earlier-queued background tasks. SASA and pocket default to `priority: 'high'` in `headlessComputeClient`.

Additionally, worker compute-object atom arrays are cached in a bounded LRU (default 8 entries / 512 MiB budget, keyed by `objectId` + structure `signature`), so follow-up `get_area`/`pocket` calls omit re-sending `atoms` over `postMessage` (verified by unit tests in `src/tests/unit/headless-stage3-worker.test.ts`).

## Reproduce

```bash
node scripts/bench-stage3-compute.mjs --baseline-ref baa9be7 --runs 7 --warmup 2 --out-prefix docs/benchmarks/stage3-compute-issue85-2026-12-30
```

Fixtures are cached outside the repo (`/tmp/molstudio-headless-bench`) and SHA-256 verified. Script and outputs are intentionally excluded from `npm test` and CI gates.
