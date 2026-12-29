# Side View Two-Plane Clipping and rAF Batch Updates

`Refs #71`

This document defines the coordinate convention, kept-half-space semantics, domain legality rules (`near > far`, `near == far`, negative values), the `requestAnimationFrame` batching / signature-cache / retry / undo contract, performance counters, and measured before/after benchmarks for Side View plane clipping.

Implementation entry points:

- Pure plane math & predicates: `src/domain/clipping.ts` (`buildClipPlaneParam`, `cameraViewForward`, `clipAxialOffset`, `isPointKeptByClipping`, `clipPlaneRotation`).
- Coalescer: `src/engine/clipBatchScheduler.ts` (`ClipBatchScheduler`).
- Viewer batch execution & counters: `src/engine/molstarAdapter.ts` (`previewClipping`, `commitClippingNow`, `cancelClippingPreview`, `retryPendingClip`, `getClippingPerfCounters`, `resetClippingPerfCounters`).
- Domain / history integration: `src/stores/session.ts` (`previewClipping`, `cancelClippingPreview`, `setClipping`, `undo`, `redo`).
- Panel drag integration: `src/graphics/sideView/SideViewPanel.tsx`.

---

## 1. Plane coordinate convention, normals and kept side

Clipping offsets are **angstrom half-depths measured around the camera target**, not absolute eye distances from the camera position.

Let the live Mol* camera snapshot have `position` (`E`) and `target` (`T`):

- Unit viewing direction (eye → target):
  `f = normalize(target - position)` (fallback `[0, 0, -1]` if `position ≈ target`).
- Signed axial coordinate of any world point `p`:
  `s(p) = dot(f, p - target)`.
  - `s = 0` exactly at the target plane.
  - `s < 0` toward the viewer (in front of target).
  - `s > 0` deeper into the scene (behind target).

Mol* `type.params.clip` payload is `{ variant: 'pixel', objects: [...] }`. Mol*'s local plane normal is `unitY = [0, 1, 0]`, rotated to world `f` by `clipPlaneRotation(f)` (axis-angle in degrees; `scale = [1,1,1]`, `transform = identity`):

| Plane | Active condition | Plane point | `invert` | Kept half-space | Equivalent axial inequality |
| --- | --- | --- | --- | --- | --- |
| Near | `clippingNearActive(settings)` (`enabled` and `nearActive`, or legacy `mode` `near`/`slab`) | `p_near = target - f * near` | `true` | Normal `+f`: `dot(f, p - p_near) >= 0` | `s(p) >= -near` (closed boundary) |
| Far | `clippingFarActive(settings)` (`enabled` and `farActive`, or legacy `mode` `far`/`slab`) | `p_far = target + f * far` | `false` | Opposing normal `-f`: `dot(-f, p - p_far) > 0` | `s(p) < far` (open boundary) |

Mol* pixel clipping discards a fragment when **any** active plane object discards it. Multiple plane objects therefore always intersect their kept half-spaces. With both near and far active, the kept slab is:

```
-near <= s(p) < far
```

Because `variant` is `'pixel'`:

- Clipping is a fragment-shader discard (`uClip` / plane SDF test). It **does not** change atom sets, selections, bond graphs or domain coordinates.
- It **does not** remove atoms from Mol* loci picking (`canvas3d.identify` / `pickAtomAt` still find clipped atoms). Visibility tests must therefore use rendered pixels or rep clip parameters — never locus pickability. E2E AC1 projects each marker with `viewer.projectAtom` and reads back rendered screenshot pixels at that pixel.

### Camera rotation, camera reset and view-axis roll

`syncClippingPlanes()` rebuilds plane positions and rotation from the **current** `camera.getSnapshot()` on camera live-state updates (`setLiveCameraState`), `applyCameraProjection`, focus/reset/orient/turn handlers and explicit clip commits:

- Rotating or resetting the camera changes `target` and/or `f`, producing new plane positions and rotation axis-angle; `lastSubmittedClipSig` changes, so all visible representations receive updated `clip` objects in one batch.
- Pure camera roll around the view axis leaves `f` and `target` unchanged; the two planes are rotationally symmetric around `f`, so their geometry is unchanged.

---

## 2. Legality and semantics of `near > far`, `near == far` and negative values

Domain limits (`CLIP_LIMITS`): `near ∈ [0.1, 500]`, `far ∈ [0, 1000]`.

`normalizeClipping` has two input shapes:

1. **Legacy 4-key shape** (`{ enabled, mode, near, far }`, no `nearActive`/`farActive` keys — used by legacy `clip slab, n, f` command parsing and scene checksums): preserves the historical `far >= near` invariant (`far` is clamped to `max(minFar, near)`), keeping the exact 4-key return shape so stored scene checksums stay byte-identical.
2. **6-key shape** (explicit `nearActive` and `farActive` booleans — produced by Side View switches/numeric edits and `previewClipping`): `near` and `far` are clamped independently to their domain ranges, `enabled` is derived as `nearActive || farActive`, and `near > far` is preserved. `clipCommandLine` formats `near > far` (6-key) as `clip planes, n, f`, symmetric/ordered 6-key slabs as `clip slab, n, f`, single-plane modes as `clip near, n` / `clip far, d`, and disabled as `clip off`.

| Case | Legality in domain | Geometry and kept region | Why / consequence |
| --- | --- | --- | --- |
| `near > far` (both planes active) | **Legal** in 6-key settings (e.g. `near=20, far=6`). Not produced by legacy 4-key `clip slab` normalization. | Kept slab `s ∈ [-near, far)` with thickness **`near + far`**; slab center is offset toward the camera by `(near - far) / 2` along `f`. | `near` and `far` are **half-depths**, not ordered eye distances. The near plane's distance from the eye is `D - near` and the far plane's is `D + far` (`D = ‖E - T‖`), so `D - near < D + far` always holds for `near ≥ 0.1, far ≥ 0`. The planes never cross in 3D; `near > far` simply shifts and widens the asymmetric slab (`20, 6` → thickness 26 Å). |
| `near == far` (both active) | **Legal** in 6-key settings (e.g. `near=10, far=10`). | Symmetric non-empty slab `s ∈ [-near, near)` of thickness **`2 * near`** (`near=10` → thickness 20 Å). | Centered exactly on `target`. Non-empty because the near boundary is closed (`>= -near`) and domain `near ≥ 0.1` keeps thickness `≥ 0.2 Å`. |
| Negative `near` / `far` | **Illegal** in domain. `normalizeClipping` clamps `near` to `0.1` and `far` to `0` (4-key also clamps `far ≥ near`); command handlers explicitly error on out-of-range `clip` arguments. | Pure-math predicate for hypothetical raw negative offsets: kept iff `s >= -near` and `s < far` (`s ∈ [-near, far)`), which is **empty iff `near + far <= 0`** (`-near >= far`). | Prevents inverted/empty slabs from invalid UI or command inputs while keeping the pure shader-equivalence predicate well-defined for every numeric tuple. |
| Both planes inactive / `enabled=false` | Legal (`clip off`). | `buildClipPlaneParam` returns `objects: []`; every point kept (`isPointKeptByClipping` returns `true`). | Removes all `type.params.clip` plane objects from visible reps in one batch. |
| Near-only / far-only | Legal (`mode: 'near'` or `mode: 'far'`, or independent active switches). | Near-only keeps `s >= -near` (deep half-space); far-only keeps `s < far` (front half-space). | Supported independently by the two Mol* plane objects. |

Unit equivalence with the Mol* shader discard rule is exhaustively checked in `src/tests/unit/clipping-planes.test.ts` (rotating `[0,1,0]` by the emitted axis-angle and applying Mol*'s `planeSD = -dot(n, p - position)` / `test = planeSD <= 0` rule).

---

## 3. rAF batching, transactional signatures, failure retry and history

### Per-frame coalescing and target set

During a plane-handle drag, `SideViewPanel.handlePointerMove` updates local SVG preview state and calls `studioApi.previewClipping(next)` (non-history). `MolstarAdapter.previewClipping`:

1. Stores `clipPreview = normalizeClipping(settings)` and updates `#molstudio-viewport` `data-clipping`.
2. Calls `ClipBatchScheduler.schedule(clipPreview)`. At most **one** `requestAnimationFrame` handle is registered at any time; N calls in one animation frame coalesce into one frame callback carrying the latest `pendingValue`.
3. The scheduler serializes batch execution through a promise tail (`tail.then(...)`), so an older commit can never complete and write state after a newer one.
4. `submitClipBatch(clip, sig)` collects update targets among **visible** objects only (`nodes.visible && objectVisible.get(oid) !== false`):
   - Normal representation nodes from `objectNodes` (excluding `/comp`, `/overpaint`, `/transparency` transform cells) → counted as `kind: 'normal'`.
   - Dedicated surface-coloring representations `coloringNodes` (`.../surface-coloring/rep`, including ES and MLP field surfaces) → counted as `kind: 'surface'`.
   - Any target whose `lastSubmittedClipSig` already equals `sig` is skipped; if zero targets remain, no builder transaction is created (`committed: false`).
5. All dirty targets are updated via `b.to(ref).update(...)` inside **one** `plugin.state.data.build()` and **one** `b.commit()`.

### Two-level signature cache (commit-success gating)

- `lastSubmittedClipSig` (per rep ref): records the latest payload handed to a builder batch so same-frame / subsequent syncs do not duplicate work. Cleared for affected refs if builder update or `commit()` fails.
- `appliedClipSignatures` (per rep ref): written **only inside the `b.commit()` fulfillment handler**, and only if the mount generation (`clipGeneration`) and per-ref batch sequence (`lastSubmittedClipBatch.get(ref) === batchId`) still match. An in-flight stale batch resolving after a newer batch — or after `unmount()` — cannot overwrite cache state.

### Failure and retry contract

`submitClipBatch` never rejects:

- On synchronous `build()`/`update()` throw or async `b.commit()` rejection:
  - `clipCommitFailures` is incremented; `appliedClipSignatures` is **not** advanced.
  - Matching `lastSubmittedClipSig` entries are deleted so the next attempt re-selects those refs.
  - Error is reported via `reportError`, and `{ ok: false, committed: false }` is returned.
- `ClipBatchScheduler` leaves `dirty = true` on failure and schedules **one bounded automatic retry** on the next animation frame (`reason: 'retry'`). Each fresh user `schedule()` resets the retry budget; persistent failure stops after that single auto-retry (no infinite retry loop).
- Explicit recovery APIs: `viewer.retryPendingClip()` (flushes a dirty scheduled batch or re-submits current clip immediately), any subsequent `previewClipping()`, or `commitClippingNow()` / `setClipping()` (domain clip is re-projected by the normal viewer sync).

### Drag end, cancel, undo/redo

- **Drag end** (`finishDrag`): calls `studioApi.setClipping(finalClip)` exactly once. `setClipping` performs one domain mutation (`runDomainMutation(..., true)`), records one GUI/script operation (`clipCommandLine(next)`), and calls `await viewer.commitClippingNow(next)` immediately. `commitClippingNow` cancels any pending rAF frame and flushes the exact final value through the serial scheduler before resolving, so a trailing stale frame can never overwrite the release position. The subsequent `scheduleViewerSync()` finds `lastSubmittedClipSig` already equal to the final signature and issues no extra Mol* batch.
- **Cancel / panel unmount mid-drag**: `cancelClippingPreview()` cancels pending frames, clears `clipPreview` and re-submits the committed domain clip to live visible reps without touching domain state or undo history.
- **Undo / redo**: `session.undo()` / `redo()` cancel uncommitted clip previews and re-project the restored domain `clipping` through the viewer sync loop. Because previews never pushed history and the whole drag produced a single `setClipping` mutation, **one undo** restores the exact pre-drag `ClippingSettings` and Mol* plane objects.

---

## 4. Performance counters and commit accounting

`viewer.getClippingPerfCounters()` returns `ClippingPerfCounters` (`src/domain/clipping.ts`); `viewer.resetClippingPerfCounters()` zeroes all counters, sample arrays and the interval baseline. Counters are in-memory per adapter instance (not persisted).

| Field | Meaning |
| --- | --- |
| `clipBatchCommits` | Number of Mol* `b.commit()` executions started for clip batches (includes failed commits). |
| `clipCommitFailures` | Number of clip batch commits that threw synchronously or rejected asynchronously. |
| `normalRepCommits` | Batches that included at least one visible normal representation node. |
| `dedicatedSurfaceCommits` | Batches that included at least one visible dedicated surface-coloring node. |
| `normalRepNodeUpdates` | Total normal representation node `.update()` calls across executed batches. |
| `dedicatedSurfaceNodeUpdates` | Total dedicated surface-coloring node `.update()` calls across executed batches. |
| `geometryRebuilds` | Number of rep nodes whose geometry fingerprint (`repr.geometryVersion` + comma-joined `repr.renderObjects[].id`) changed between just before `b.commit()` and its fulfillment. Clipping param updates should keep this at **0**. |
| `frameDurationsMs` | Wall duration (ms, `performance.now()`) from batch start to `b.commit()` settlement, oldest first, ring-capped at 500 samples (failed commits also sample duration). |
| `summary` | `{ count, mean, p95, max }` over `frameDurationsMs` (nearest-rank p95; all zeros when empty). |
| `frameIntervalsMs` / `intervalSummary` | Start-to-start intervals (ms) between consecutive executed clip batches and their summary (measures frame pacing / batching density). |

Note: `frameDurationsMs` measures the wall time of the Mol* state commit promise (state update scheduling + commit resolution), not GPU frame render time; `frameIntervalsMs` measures spacing between batch executions.

---

## 5. Before / after benchmark (measured)

Reproduce with a local Chromium binary:

```bash
E2E_CHROMIUM_PATH="/path/to/Google Chrome for Testing" node scripts/bench-clipping.mjs
```

Optional env vars: `BENCH_PORT` (default `5361`), `BENCH_INPUTS` (default `120`). Raw machine-readable output is committed at `docs/benchmarks/side-view-clipping-bench.json`.

Measured environment:

- Hardware: **Apple M4** (10 cores), **16 GB RAM**, macOS `darwin arm64 (27.3.0)`.
- Browser: Chromium **151.0.7922.34** (Playwright headless, `--no-sandbox`), Vite dev server.
- Scene: `tests/e2e/fixtures/1hsg.pdb` (1686 atoms), active normal reps `cartoon` and `surface` (2 normal rep nodes updated per batch), plus dedicated Kyte–Doolittle surface-coloring rep (`surface-coloring/rep`, 1 dedicated node updated per batch); 3 `/rep` cells total.
- Input stream: 120 distinct slab positions `near` from 5 → 19.28, `far` from 20 → 12.86.

| Mode | Inputs | `clipBatchCommits` | `normalRepNodeUpdates` | `dedicatedSurfaceNodeUpdates` | Wall time for input calls (ms) | Batch commit duration mean / p95 / max (ms) | `geometryRebuilds` | Script/history lines added |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Legacy: un-coalesced `syncClippingPlanes()` per input | 120 | 120 | 240 | 120 | 88.2 | 0.605 / 1.0 / 6.7 | 0 | 0 |
| Legacy: `setClipping()` per input (domain + full viewer sync) | 120 | 120 | 240 | 120 | 827.5 | 6.052 / 12.8 / 28.5 | 0 | 120 |
| New: rAF batch, 120 same-frame burst + final commit | 120 | **1** | **2** | **1** | 34.1 | 30.3 (n=1 sample) | **0** | **1** |
| New: rAF batch, 4 inputs per frame × 30 frames (240 Hz pointer on 60 Hz display) + final commit | 120 | **30** (-75%) | **60** | **30** | 446.2 | 2.263 / 4.5 / 21.1 | **0** | **1** |
| New: rAF batch, 1 input per frame × 120 frames + final commit | 120 | 120 (≤1 per frame) | 240 | 120 | 1781.9 (paced by 120 rAF ticks) | 1.2 / 1.9 / 25.5 | **0** | **1** |

Key takeaways:

- Same-frame input bursts (trackpad/high-frequency pointer events, scripted bursts) collapse **120 commits into 1** (99.2% fewer commits; node updates drop 240→2 normal and 120→1 dedicated) and leave **1** history record instead of up to 120.
- High-rate streams arriving faster than display refresh (4 inputs/frame) cut commits by **75%** (120 → 30) — at most one batch per animation frame — while keeping every final position.
- Even at 1 input per display frame (where no coalescing is possible), commit duration stays small (mean 1.2 ms, p95 1.9 ms) and produces **1** undo entry instead of 120.
- `geometryRebuilds` is **0 in every mode**: clipping updates only `type.params.clip` state and never rebuilds cartoon or surface geometry. Note that the single burst commit's 30.3 ms duration is a single cold-frame sample (n=1) and not a distribution statistic; full distributions are in `frameDurationsMs` in the JSON/adapter counters.

---

## 6. Verification map

| Requirement | Automated coverage |
| --- | --- |
| Plane position, normal, kept side & shader equivalence | `src/tests/unit/clipping-planes.test.ts` |
| `near > far`, `near == far`, negative clamping/raw intersection, `off`, near-only/far-only | `src/tests/unit/clipping-planes.test.ts`, E2E AC1 |
| rAF coalescing, serial order, bounded auto-retry, explicit retry, transactional signatures | `src/tests/unit/clipBatchScheduler.test.ts`, `src/tests/unit/adapter-clipping-batch.test.ts` |
| Same-frame burst ≤1 commit, real UI drag final position, 0 geometry rebuilds, single undo | E2E AC2 (`tests/e2e/side-view-clipping.spec.ts`), `src/tests/unit/sideViewClipDrag.dom.test.tsx`, `sideViewClipSession.test.ts` |
| Marker visibility under rotation, camera reset, swapped planes (`near > far`), `near == far`, `off` | E2E AC1 (screenshot pixel readback at projected marker positions + Mol* plane object equality) |
| Hide-then-show re-applies clip to normal & dedicated surface reps | `src/tests/unit/adapter-clipping-batch.test.ts`, E2E AC3 |
| ES (external `.dx` import) & MLP dedicated surfaces, scene capture/recall, PNG export | E2E AC3 (`tests/e2e/side-view-clipping.spec.ts`) |
| Before/after benchmark & counters | `scripts/bench-clipping.mjs`, `docs/benchmarks/side-view-clipping-bench.json` |
