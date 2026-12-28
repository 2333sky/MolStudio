# Headless compute Web Worker decision record (Issue #20 subitem ⑤ / PR-D4)

- **Date**: 2026-12-29
- **Baseline commit**: `1e7e216` (`origin/main` including PR #45 and PR #46)
- **Raw measurements**: `docs/benchmarks/headless-structure-2026-12-29.json`
- **Readable benchmark report**: `docs/benchmarks/headless-structure-2026-12-29.md`
- **Script**: `scripts/bench-headless-structure.mjs` (explicit invocation only; **not** part of `npm test` or CI gates)

## 1. Decision

**Migrate session's headless scientific compute (`loadHeadlessStructure` work chain and `computeHeadlessInteractions`) to a module Web Worker using Route B (worker-resident Mol* `Structure` cache, structured-clone-safe outputs only), with automatic inline main-thread fallback and unchanged synchronous `loadHeadlessStructure` exports.**

## 2. Threshold & measured evidence

Handoff decision criterion: migrate heavy CPU pure-data work when large-tier DSSP+valence **or** headless load+NCI total on the browser main thread exceeds **~50–100 ms** or produces clear longtask / rAF frame drops.

Measured on production `vite build` + `vite preview` (no Vite dev/HMR overhead), Chromium 151, Apple M4 (10 cores, 16 GB RAM), Node v22.22.0, 1 warm-up + 6 measured runs, fixed NCI cutoff 5 Å and one fixed ligand instance per tier:

| Tier (real RCSB fixture) | Atoms | Residues | Pure DSSP + valence median (ms) | `loadHeadlessStructure` median / p90 (ms) | NCI median / p90 (ms) | Continuous load+NCI wall median (ms) | Longtasks in 6 continuous runs (max single ms) | Max rAF gap (ms) | Est. dropped frames / run (load+NCI) |
|---|---:|---:|---:|---:|---:|---:|---|---:|---:|
| Small `11FB.pdb` | 1,573 | 365 | 2.1 | 23.3 / 28.4 | 13.7 / 18.0 | 43.8 | 0 (0) | 28.5 (load-only) | 1.0 (0 longtask; < 50 ms rAF gap) |
| Medium `3HYW.cif` | 22,002 | 3,767 | 15.2 | 148.0 / 149.4 | 112.4 / 116.1 | 261.5 | 6/6 (271 ms on load+NCI) | 271.3 | 14.2 |
| Large `6FVV.cif` | 110,420 | 14,025 | 56.1 | 657.2 / 680.0 | 370.8 / 372.8 | 1,029.6 | 6/6 (max 1,053 ms; 6/6 >200 ms) | 1,053.0 | 60.5 |

All heavy stages use `SyncRuntimeContext` inside async wrappers, so `await` only yields to **microtasks**, not to the browser event loop. Consequently Chromium records the entire continuous load+NCI chain as **one single long task** (mean longtask ms/run = 1,033.8 ms vs wall median 1,029.6 ms). At the large tier:

- Every continuous run exceeds 1 second of uninterrupted main-thread work (~60 dropped 60 Hz frames per run).
- `extractStructureData` (342.0 ms) + `finalizeAtoms`/index maps (193.7 ms) = **535.7 ms (81% of load)**; NCI adds another **370.8 ms**. Even pure Kabsch–Sander DSSP + valence combined is **56.1 ms median** (p90 58.8 ms) — above 50 ms on its own.
- Even the medium tier (22k atoms) produces a 148 ms load longtask and a 271 ms load+NCI longtask (~14 dropped frames).

This is decisive evidence of main-thread UI freezing on realistic large macromolecular structures.

## 3. Downstream consumer & reference-sharing audit

Searched `src/stores/session.ts`, `src/tmol/`, `src/engine/molstarAdapter.ts`, and `src/tests/unit/molstar-scientific-reuse.test.ts`:

1. **`record.structure` is not shared with the interactive viewer structure.**
   - `MolstarAdapter` loads its own plugin `Structure` through `v.loadObject(...)` and its own `ViewerPort` compute paths.
   - `StudioSession` builds headless records independently from `sourceText` (`core.loadHeadlessStructure`) in the **no-viewer fallback branches** of `computeInteractions`, `computeValenceHints`, and `parseStructureFor` (`!canUseViewer`).
   - `src/tmol/` never imports `loadHeadlessStructure` or consumes `HeadlessLoadedStructure`.
   - `molstar-scientific-reuse.test.ts` calls `loadHeadlessStructure` directly to verify Mol* valence/SS/bond extraction and NCI on returned records — it requires the **synchronous exported signature and return type** to stay intact, which we preserve.
2. **What session's headless fallbacks actually consume**:
   - `computeValenceHints` fallback: only `record.valenceHints` (`Map<string, AtomValenceHint>`, plain data — structured-cloneable).
   - `computeInteractions` fallback: passes `loaded` (`Map<string, HeadlessLoadedStructure>`) to `core.computeHeadlessInteractions`, which dereferences `record.structure` (Mol* `Structure`, class with prototype methods/cycles — **not** structured-cloneable), `record.structure.units`, `record.atomsByUnit` (`Map<Unit, string[]>`, **Mol* `Unit` keys are not structured-cloneable**), and `record.posByKey`.
   - `parseStructureFor` non-viewer mmCIF branch: consumes `headless.table` (`AtomTable`: plain `AtomRecord[]`, `Map<string, AtomRecord> byKey`, `AtomBond[]`, strings/numbers — structured-cloneable, verified via `postMessage` round-trip).

Because `computeInteractions` needs the live Mol* `Structure` on whichever thread runs `computeHeadlessInteractions`, moving only NCI while keeping `Structure` on the main thread is impossible.

## 4. Route A vs Route B trade-off

### Route A — Main thread keeps `Structure`; Worker rebuilds `Structure` for DSSP/valence only
- Worker receives `sourceText`, re-parses mmCIF/PDB and rebuilds `Structure` internally, computes DSSP + valence hints, returns `{ ss, valenceHints }`; main thread patches `table.atoms` and `structure` SS annotations.
- **Pros**: main thread retains `HeadlessLoadedStructure.structure` for `computeHeadlessInteractions`.
- **Cons (disqualifying at measured costs)**:
  - Repeats parse + trajectory + `Structure` build **twice** (once main, once worker) and doubles input string serialization.
  - Leaves the dominant costs on the main thread: `extractStructureData` (342.0 ms) + `finalizeAtoms`/maps (193.7 ms) + `loadHeadlessStructure` overhead ≈ **>530 ms of main-thread blocking remains**.
  - NCI (370.8 ms median) stays on the main thread because main thread still owns `Structure` for it.
  - Patching `ss` into `table.atoms` does not cleanly restore `SecondaryStructureProvider` internal property maps on main-thread `structure`, risking subtle divergence for any future consumer.

### Route B — Whole headless pipeline + NCI in a persistent Worker; worker holds `Structure` cache (chosen)
- **Load request** `{ type: 'headless-load', id, source: { objectId, format, sourceText, signature }, includeTable }`: worker runs the exact existing `core.loadHeadlessStructure` chain in the worker global scope, stores `HeadlessLoadedStructure` in a **worker-side bounded LRU cache** (default 6 entries, keyed by `objectId` with `signature` match check), and returns only cloneable data: `{ objectId, table (when includeTable), valenceHints: Map<string, AtomValenceHint> }`. Mol* `Structure`/`Unit` never cross `postMessage`.
- **NCI request** `{ type: 'headless-interactions', id, sources: [{ objectId, format, sourceText, signature }], ligand: [[objectId, string[]]], cutoff }`: worker loads-or-reuses cached `HeadlessLoadedStructure` per object and calls the exact existing `core.computeHeadlessInteractions` batch function, returning `ViewerNativeInteraction[]` (plain objects). Calling the identical batch function guarantees identical dedupe and global sort order vs the sync path.
- **Cache control**: worker cache keyed by `(objectId, signature)` with bounded size (LRU eviction, max 6) plus `headless-invalidate` messages (`{ type: 'headless-invalidate', id, objectId? }`) sent by session whenever an object is removed, reloaded, superseded, or pruned. Signature is session `viewerSignature` (revision + sourceHash + structureSignature + superpose transform), so edits/transforms/undo never read stale worker data.
- **Main-thread residual cost**: structured-clone serialization of returned `AtomTable` only for the non-viewer `parseStructureFor` table load (`includeTable: true`); `computeInteractions`/`computeValenceHints` never transfer `AtomTable`. NCI results are small (`26`–`38` contacts in benchmark tiers, even complex ligands typically tens/hundreds of rows).
- **Downside accepted**: worker retains its own Mol* `Structure` copies (memory in worker heap instead of main thread; bounded LRU size). Worker cannot be shared with `MolstarAdapter`'s viewer structure — which was already separate, so nothing is lost.

## 5. Client protocol, fallback, cancellation & scheduling safeguards

Following Vite's `new Worker(new URL('./headlessCompute.worker.ts', import.meta.url), { type: 'module' })` pattern (as in `src/tmol/analysisClient.ts`):

- **Request-id pairing**: monotonically increasing numeric `id`; replies `{ type: 'headless-response', id, ok: true, kind, result }` or `{ type: 'headless-response', id, ok: false, error: { message, name, stack } }` matched against a `pending` map; unknown/duplicate/stale/malformed-type ids ignored (mismatched `kind` on a live id is treated as an infrastructure failure).
- **Stale result guard**: per-object signature checks in session headless cache — a late reply for an invalidated/superseded signature never overwrites a newer cache entry; cached promises are removed on rejection only if they are still the active cache entry. Non-viewer cache entries store whether they came from worker or inline so an inline NCI fallback never mistakes a worker-only cache entry for a live `Structure`.
- **Cancellation**: `AbortSignal` support removes the pending entry immediately and sends `{ type: 'headless-cancel', id, targetId }` so the worker skips posting results for cancelled ids (bounded cancelled-id set of 256 ids, ids never reused); replies for cancelled requests are ignored on the main thread.
- **Error serialization & propagation**: worker wraps thrown `Error` as `{ message, name, stack }`; client rehydrates `Error` with original `name`/`message`/`stack` and rejects **compute errors** (`ok: false`) directly — deterministic input errors are not silently retried on main thread and do not disable the worker.
- **Graceful fallback for infrastructure failures**: `Worker` undefined (Node unit tests), constructor throw, `postMessage` throw, worker `onerror`/`onmessageerror` crash, malformed/mismatched reply, or response timeout (120 s) → client terminates and disables that worker, and executes every currently pending request inline on main thread (`loadHeadlessStructure` / `computeHeadlessInteractions`), preserving behavior. Unit tests cover both policies explicitly.
- **Public sync API untouched**: `loadHeadlessStructure`, `computeHeadlessInteractions`, and `computeStructureValenceHints` in `src/engine/molstarCore.ts` keep their exact signatures and synchronous-on-main-thread behavior for all direct callers and unit tests (`src/engine/molstarCore.ts` and `src/engine/molstarAdapter.ts` are unmodified in this branch).

## 6. Equivalence & production verification (post-worker, 2026-12-29)

Raw JSON: [`headless-worker-preview-2026-12-29.json`](./headless-worker-preview-2026-12-29.json).

### Production build & `vite preview` (Chromium 151.0.7922.34, port 15427, no HMR)

- `npm run build` (`tsc --noEmit && vite build`) emitted self-contained module worker chunk `dist/assets/headlessCompute.worker-BddETZ_g.js` (1,011,380 bytes ≈ 1,011.38 kB) **without any `vite.config.ts` change**; served HTTP `200` by `vite preview` and observed executing in Playwright `page.on('worker')`.
- Real-worker deep equality vs sync (`1hsg.pdb` with deposited `HELIX`/`SHEET` records stripped so Kabsch–Sander DSSP runs):
  - `ss` arrays identical across all 1,686 atoms (computed helix `'H'` = 70, sheet `'S'` = 759 — proving real DSSP, not deposited-record reuse).
  - Full `AtomTable` deep-equal (`atoms`, `bonds`, `chains`, `residueCount`), all 1,686 `valenceHints` entries (`implicitH`, `charge`, `idealGeometry`) deep-equal, and NCI at cutoff 5 deep-equal (30 contacts).
  - `inlineRecord` undefined on worker responses (proving the worker answered, not inline fallback); `pendingCount()` 0 and worker still healthy after completion.
- Dev-server Playwright spec `tests/e2e/headless-worker.spec.ts` additionally verifies `StudioSession` headless scheduling end-to-end: `interactions resn MK1, 5` rows and `h_add` atom coordinates from a worker-backed session deep-equal a forced-inline session (`2 passed`).

### Main-thread blocking before vs after (production build, 1 warm-up + 6 measured cold-cache runs, cutoff 5)

Worker blocking runs call `client.invalidate(objectId)` before each measured run so worker `Structure` compute is cold, and use the same rAF + `PerformanceObserver('longtask')` monitor as D4a. Worker NCI runs here select all atoms with `resn === ligandResn` (318 FAD keys / 124 ATP keys, producing 201 / 95 contacts — a superset of D4a's single-ligand-instance NCI selection).

| Tier | Metric | Before (main thread, D4a) | After (worker, main thread measured) |
| --- | --- | --- | --- |
| Medium `3HYW` (22,002 atoms) | Load+NCI wall median [p90] | 261.5 ms (continuous run) | 238.9 ms [268.1 ms] (load 132.1 ms + NCI 104.4 ms) |
| Medium `3HYW` | Runs with any longtask / >200 ms | 6/6 / 6/6 | **0/6 / 0/6** (max longtask 0 ms; worst single run max 0 ms) |
| Medium `3HYW` | Max rAF gap per run, median (worst) | 261.7 ms (271.3 ms) | **19.5 ms (24.6 ms)** |
| Medium `3HYW` | Estimated dropped frames per run (D4a mean / worker median) | 14.2 | **0.0** |
| Large `6FVV` (110,420 atoms) | Load+NCI wall median [p90] | 1,029.6 ms [1,052.9 ms] | 1,022.8 ms [1,125.4 ms] (load 662.6 ms [771.2] + NCI 353.1 ms [373.4]) |
| Large `6FVV` | Runs with any longtask / >200 ms | 6/6 / 6/6 (max 1,053 ms) | **0/6 / 0/6** (max longtask median 0 ms, worst single run 0 ms) |
| Large `6FVV` | Max rAF gap per run, median (worst) | 1,030.6 ms (1,053.0 ms) | **53.7 ms (57.2 ms)** |
| Large `6FVV` | Estimated dropped frames per run (D4a mean / worker median) | 60.5 | **2.0** |

Worker compute wall time is comparable to (not slower than) main-thread compute (load 662.6 ms vs 657.2 ms on `6FVV`), while the ~1.05 s single browser longtask and ~60 dropped frames per large-structure headless compute are eliminated from the main thread.
