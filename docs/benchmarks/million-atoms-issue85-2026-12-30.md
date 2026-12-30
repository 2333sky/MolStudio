# Issue #85 — Multi-scale 10K–1M & Stage 2 before/after benchmark

Date: 2026-12-30  
Baseline: `bc124558a31d2bc554f64cb0affb827ebd6e57f2` (ref `bc12455`, Stage 1 merge on `main`)  
Current: working tree on HEAD `bc124558a31d2bc554f64cb0affb827ebd6e57f2` (branch `qoder/general-session-z9tsxm`; includes uncommitted Stage 2 changes measured at run time)  
Scope: `Refs #85` (keeps issue #85 open; Stage 2 multi-PR roadmap). Mol*, Overpaint, Float64 coordinates, geometry resolution, surface sampling, PyMOL color semantics and scientific algorithms are unchanged.

## Environment & methodology

- Hardware: Intel(R) Xeon(R) Processor (4 logical cores), RAM 7.76 GB (no swap), OS linux 5.10.134-013.10.2.kangaroo.al8.x86_64 (x64).
- Runtime versions: Node `v22.23.2`, esbuild `0.25.12`, Mol* `5.14.0`, Chromium `152.0.7977.82` (executable `/usr/bin/chromium`).
- Node protocol: baseline and current executed **sequentially in separate child processes** (`--expose-gc --max-old-space-size=6144`), never overlapping benchmark CPU load (no Vite/test/build running concurrently). Median ms reported alongside min–max and raw per-run arrays in the `.json` file. Default runs = 5, warmups = 1; heavy `loadHeadlessStructure` runs use 3 runs / 1 warmup (≤100K synthetic), 2 runs / 0 warmup (≥250K synthetic); NCI cold uses ≤3 runs / 1 warmup and clears Mol* `features-*` transient caches before each run.
- Retained heap protocol: double `global.gc()` before and after pinning the target graph on `globalThis.__benchPin`, measuring `process.memoryUsage().heapUsed` delta. Loader scopes are isolated so intermediate `rawAtoms` / raw `bonds` / `unitRanges` / source strings that are not reachable from the retained graph are collected before the `after` reading — measuring what the cache/structure **actually retains**, not transient parse peak.
- Browser protocol (present only when `--browser` was passed): production `vite build` + `vite preview` serving a **blank page without creating a WebGL viewer**, harness bundled with esbuild `minify: true` (same convention as `scripts/bench-headless-structure.mjs`). Fresh navigation per tier, `--js-flags=--expose-gc,max-old-space-size=4096` and `--enable-precise-memory-info`, Chromium `PerformanceObserver("longtask")` and rAF timestamps around 2 consecutive `loadHeadlessStructure` calls. Headless Chromium here uses SwiftShader only for compositing the blank page — no molecular WebGL geometry is rendered.

### Scope limits (what this report does and does not claim)

- **Synthetic tiers** use a deterministic NeRF L-Ala α-helix template (N, CA, C, O, CB = 5 atoms/residue, ≤1000 residues/chain, chains packed on a 14 Å XY grid, exact atom counts 10K/50K/100K/250K/500K/1M in mmCIF format). They measure **CPU data-model and headless-load scaling** only, not biological correctness, and do not create WebGL geometry or surfaces.
- **No GPU frame-rate, GPU VRAM, Surface-mesh, or 30-minute stability SLO is certified here.** The sandbox has no physical GPU (Chromium uses SwiftShader software WebGL), so a 1M-atom WebGL render benchmark on SwiftShader would not measure target hardware GPU performance. GPU/visual regression and undo/selection/persistence behavior are instead covered by the unit suite and real-viewer Playwright E2E suites run on this PR.
- **No universal 100× claim.** Several metrics are deliberately unchanged controls (`loadHeadlessStructure` end-to-end wall time, `cloneDomain` retained snapshot size, `deriveView` cold template construction): gains are reported per metric where they exist, and flat/regression metrics are stated as such.
- Node vs browser machine baselines are never mixed: all baseline/current comparisons below come from the same run on this Xeon sandbox.

## Fixture provenance

| Tier | Kind | Atoms | Bonds | Chains | Residues | SHA-256 / source |
|---|---|---:|---:|---:|---:|---|
| 11FB (real PDB) | real | 1,573 | 1,405 | 1 | 365 | `d2ab746cdf99298cdd59…` (file `11FB.pdb`) |
| 3HYW (real mmCIF) | real | 22,002 | 21,443 | 6 | 3,767 | `71edcf35f4cce362c252…` (file `3HYW.cif`) |
| 6FVV (real mmCIF) | real | 110,420 | 112,345 | 47 | 14,025 | `9636a48ee1d933963cf7…` (file `6FVV.cif`) |
| 10K synthetic mmCIF (20 chains × 100 res) | synthetic | 10,000 | 9,980 | 20 | 2,000 | `95ed6d29c374f70e78a5…` (generated mmCIF, 0.77 MB) |
| 50K synthetic mmCIF (50 chains × 200 res) | synthetic | 50,000 | 49,950 | 50 | 10,000 | `d449ecf62c3b84b3b825…` (generated mmCIF, 3.96 MB) |
| 100K synthetic mmCIF (50 chains × 400 res) | synthetic | 100,000 | 99,950 | 50 | 20,000 | `4258a4307626dc35462e…` (generated mmCIF, 8.00 MB) |
| 250K synthetic mmCIF (50 chains × 1000 res) | synthetic | 250,000 | 249,950 | 50 | 50,000 | `9c263cc02a24be6d4ebb…` (generated mmCIF, 20.33 MB) |
| 500K synthetic mmCIF (100 chains × 1000 res) | synthetic | 500,000 | 499,900 | 100 | 100,000 | `c9867406de25379de04e…` (generated mmCIF, 40.99 MB) |
| 1M synthetic mmCIF (200 chains × 1000 res) | synthetic | 1,000,000 | 999,800 | 200 | 200,000 | `f1d689f3e79e4964c060…` (generated mmCIF, 82.55 MB) |

Full real-fixture SHA-256 digests (verified before every run):
- `11FB.pdb` — [`https://files.rcsb.org/download/11FB.pdb`](https://files.rcsb.org/download/11FB.pdb): `d2ab746cdf99298cdd596e5367ea754f19d72508d4d7160759794fd164ba8475`
- `3HYW.cif` — [`https://files.rcsb.org/download/3HYW.cif`](https://files.rcsb.org/download/3HYW.cif): `71edcf35f4cce362c2523a47031b7ae00b272e7dd0dbd46a6219141c4fcf9f1a`
- `6FVV.cif` — [`https://files.rcsb.org/download/6FVV.cif`](https://files.rcsb.org/download/6FVV.cif): `9636a48ee1d933963cf77049ab8dd086ac44956b1a0896e04ce54bbac98cc88a`
Full generated synthetic mmCIF SHA-256 digests are stored in `node.current.meta["syn-*"].cifSha256` in the JSON.

## Golden equivalence (baseline vs current outputs)

**All 43 golden equivalence checks matched exactly** (computed independently inside baseline and current processes, and cross-checked against Chromium AtomTable digests).

| Check | What is compared | Result | Digest (prefix) |
|---|---|---|---|
| `table:11fb` | Canonical AtomTable + bond table SHA-256 (keys, coords, altloc, ss, flags, bond kinds/orders) | PASS | `0d68cc6d23ea52d4ec…` |
| `nci:11fb` | Full `computeHeadlessInteractions` JSON SHA-256 (5 Å fixed single-ligand NCI) | PASS | `7ef928cb734371d939…` |
| `nciNarrowedCache:11fb` | NCI JSON SHA-256 computed from the narrowed worker-cache structure graph | PASS | `7ef928cb734371d939…` |
| `colorLayersSticks:11fb` | Overpaint `colorLayers` (sticks, 1024-colour palette + rep overrides + object color) bundle/colour layer digest | PASS | `db2d0544cede724e70…` |
| `colorLayersCartoon:11fb` | Overpaint `colorLayers` (cartoon trace anchors) bundle/colour layer digest | PASS | `8a1cab69fd7e78c52d…` |
| `colorLayersRestrict:11fb` | Overpaint `colorLayers` with 50% `restrictKeys` (including `#2` suffix strings) | PASS | `62b90583b4122440ec…` |
| `table:3hyw` | Canonical AtomTable + bond table SHA-256 (keys, coords, altloc, ss, flags, bond kinds/orders) | PASS | `adeb1ec50a7f688ad3…` |
| `nci:3hyw` | Full `computeHeadlessInteractions` JSON SHA-256 (5 Å fixed single-ligand NCI) | PASS | `7b787f3cadbfdbe52d…` |
| `nciNarrowedCache:3hyw` | NCI JSON SHA-256 computed from the narrowed worker-cache structure graph | PASS | `7b787f3cadbfdbe52d…` |
| `colorLayersSticks:3hyw` | Overpaint `colorLayers` (sticks, 1024-colour palette + rep overrides + object color) bundle/colour layer digest | PASS | `b05ba61b55caa8f917…` |
| `colorLayersCartoon:3hyw` | Overpaint `colorLayers` (cartoon trace anchors) bundle/colour layer digest | PASS | `64f230b86ac870e51e…` |
| `colorLayersRestrict:3hyw` | Overpaint `colorLayers` with 50% `restrictKeys` (including `#2` suffix strings) | PASS | `a20f29f307447dd0dc…` |
| `table:6fvv` | Canonical AtomTable + bond table SHA-256 (keys, coords, altloc, ss, flags, bond kinds/orders) | PASS | `b32773aebe0ac2bc73…` |
| `nci:6fvv` | Full `computeHeadlessInteractions` JSON SHA-256 (5 Å fixed single-ligand NCI) | PASS | `5fb7556358d3cb8275…` |
| `nciNarrowedCache:6fvv` | NCI JSON SHA-256 computed from the narrowed worker-cache structure graph | PASS | `5fb7556358d3cb8275…` |
| `colorLayersSticks:6fvv` | Overpaint `colorLayers` (sticks, 1024-colour palette + rep overrides + object color) bundle/colour layer digest | PASS | `cc2c2dbb33ff385404…` |
| `colorLayersCartoon:6fvv` | Overpaint `colorLayers` (cartoon trace anchors) bundle/colour layer digest | PASS | `828b5cb56f266a3e6d…` |
| `colorLayersRestrict:6fvv` | Overpaint `colorLayers` with 50% `restrictKeys` (including `#2` suffix strings) | PASS | `f3b5d91d0184e317d1…` |
| `table:syn-10k` | Canonical AtomTable + bond table SHA-256 (keys, coords, altloc, ss, flags, bond kinds/orders) | PASS | `6a113bc90f4b9edf15…` |
| `view:syn-10k` | `deriveView` StudioViewState JSON SHA-256 (sparse selection + hover=null) | PASS | `94a649ae69cdb1447d…` |
| `sel:syn-10k` | Sparse `countSelectionResidues` value + sorted `filterSelectionToObjects` keys SHA-256 (with stale keys) | PASS | `7f041b0ce9fc7eb556…` |
| `table:syn-50k` | Canonical AtomTable + bond table SHA-256 (keys, coords, altloc, ss, flags, bond kinds/orders) | PASS | `fbd3b0af5276bccfc8…` |
| `view:syn-50k` | `deriveView` StudioViewState JSON SHA-256 (sparse selection + hover=null) | PASS | `b9b02a414475b5f908…` |
| `sel:syn-50k` | Sparse `countSelectionResidues` value + sorted `filterSelectionToObjects` keys SHA-256 (with stale keys) | PASS | `fa6db5ec3ef153ac34…` |
| `table:syn-100k` | Canonical AtomTable + bond table SHA-256 (keys, coords, altloc, ss, flags, bond kinds/orders) | PASS | `5d9dd6361afb681278…` |
| `view:syn-100k` | `deriveView` StudioViewState JSON SHA-256 (sparse selection + hover=null) | PASS | `9f5c192e8a67845ea2…` |
| `sel:syn-100k` | Sparse `countSelectionResidues` value + sorted `filterSelectionToObjects` keys SHA-256 (with stale keys) | PASS | `b6c10ea06d8e7f7ab8…` |
| `historyHeadUndoRedo:syn-100k` | Head-of-stack `currentSelection` SHA-256 after 3 `undo()` + 2 `redo()` following 60 byte-budgeted pushes | PASS | `5272f08de8dacd335c…` |
| `table:syn-250k` | Canonical AtomTable + bond table SHA-256 (keys, coords, altloc, ss, flags, bond kinds/orders) | PASS | `d80feb4506a3aa70ca…` |
| `view:syn-250k` | `deriveView` StudioViewState JSON SHA-256 (sparse selection + hover=null) | PASS | `4a629a3b936f8fbd1a…` |
| `sel:syn-250k` | Sparse `countSelectionResidues` value + sorted `filterSelectionToObjects` keys SHA-256 (with stale keys) | PASS | `57e8de841592688797…` |
| `table:syn-500k` | Canonical AtomTable + bond table SHA-256 (keys, coords, altloc, ss, flags, bond kinds/orders) | PASS | `8dabec2cb78ea72f6c…` |
| `view:syn-500k` | `deriveView` StudioViewState JSON SHA-256 (sparse selection + hover=null) | PASS | `4279d337b7aefe2d50…` |
| `sel:syn-500k` | Sparse `countSelectionResidues` value + sorted `filterSelectionToObjects` keys SHA-256 (with stale keys) | PASS | `fea50b9dedccb37ad1…` |
| `table:syn-1m` | Canonical AtomTable + bond table SHA-256 (keys, coords, altloc, ss, flags, bond kinds/orders) | PASS | `e9985daaf15dfb6ca9…` |
| `view:syn-1m` | `deriveView` StudioViewState JSON SHA-256 (sparse selection + hover=null) | PASS | `93163b18eea7ae4ff2…` |
| `sel:syn-1m` | Sparse `countSelectionResidues` value + sorted `filterSelectionToObjects` keys SHA-256 (with stale keys) | PASS | `d2fc5c6ec8f29b6623…` |
| `browserTableNodeMatch:syn-10k` | Browser (production build) AtomTable SHA-256 matches Node `table:` digest (baseline=match, current=match) | PASS | `6a113bc90f4b9edf15…` |
| `browserTableNodeMatch:syn-50k` | Browser (production build) AtomTable SHA-256 matches Node `table:` digest (baseline=match, current=match) | PASS | `fbd3b0af5276bccfc8…` |
| `browserTableNodeMatch:syn-100k` | Browser (production build) AtomTable SHA-256 matches Node `table:` digest (baseline=match, current=match) | PASS | `5d9dd6361afb681278…` |
| `browserTableNodeMatch:syn-250k` | Browser (production build) AtomTable SHA-256 matches Node `table:` digest (baseline=match, current=match) | PASS | `d80feb4506a3aa70ca…` |
| `browserTableNodeMatch:syn-500k` | Browser (production build) AtomTable SHA-256 matches Node `table:` digest (baseline=match, current=match) | PASS | `8dabec2cb78ea72f6c…` |
| `browserTableNodeMatch:syn-1m` | Browser (production build) AtomTable SHA-256 matches Node `table:` digest (baseline=match, current=match) | PASS | `e9985daaf15dfb6ca9…` |

## Multi-scale synthetic scaling — load & memory (baseline vs current)

Synthetic mmCIF loaded via `loadHeadlessStructure` (Mol* mmCIF parse + trajectory + Structure.ofModel + SS attach + extract + finalize + lazy/eager `posByKey` + valence). Worker cached graph is what the worker LRU retains after load (baseline: full `HeadlessLoadedStructure`; current: `HeadlessCachedStructure`).

| Tier | Atoms | Load median baseline → current (ms) | Speedup | Full loaded graph retained MiB (base → curr) | Worker cached graph retained MiB (base → curr) | Worker cache memory change | Current worker bytes/atom |
|---|---:|---|---:|---|---|---:|---:|
| 10K synthetic mmCIF (20 chains × 100 res) | 10,000 | 87.48 → 84.60 | 1.03× | 11.86 → 10.50 | 11.00 → 6.06 | -44.9% | 635 |
| 50K synthetic mmCIF (50 chains × 200 res) | 50,000 | 414.72 → 408.67 | 1.01× | 55.63 → 49.80 | 52.94 → 28.67 | -45.8% | 601 |
| 100K synthetic mmCIF (50 chains × 400 res) | 100,000 | 850.01 → 837.80 | 1.01× | 112.21 → 99.01 | 107.69 → 58.93 | -45.3% | 618 |
| 250K synthetic mmCIF (50 chains × 1000 res) | 250,000 | 2489.33 → 2355.27 | 1.06× | 271.76 → 243.94 | 266.31 → 143.97 | -45.9% | 604 |
| 500K synthetic mmCIF (100 chains × 1000 res) | 500,000 | 6402.58 → 5663.90 | 1.13× | 549.13 → 489.55 | 532.57 → 292.94 | -45.0% | 614 |
| 1M synthetic mmCIF (200 chains × 1000 res) | 1,000,000 | 16748.70 → 15942.84 | 1.05× | 1101.79 → 982.19 | 1069.09 → 587.71 | -45.0% | 616 |

Current worker-cache formula (`atoms * 800 + bonds * 64 + 768 KiB`, source text excluded) vs measured worker-cached retained heap:

| Tier | Measured worker cached (MiB) | Formula estimate (MiB) | Estimate / measured ratio |
|---|---:|---:|---:|
| 11FB (real PDB) | 1.20 | 2.04 | 1.700× |
| 3HYW (real mmCIF) | 13.08 | 18.84 | 1.440× |
| 6FVV (real mmCIF) | 63.41 | 91.85 | 1.449× |
| 10K synthetic mmCIF (20 chains × 100 res) | 6.06 | 8.99 | 1.483× |
| 50K synthetic mmCIF (50 chains × 200 res) | 28.67 | 41.95 | 1.463× |
| 100K synthetic mmCIF (50 chains × 400 res) | 58.93 | 83.14 | 1.411× |
| 250K synthetic mmCIF (50 chains × 1000 res) | 143.97 | 206.74 | 1.436× |
| 500K synthetic mmCIF (100 chains × 1000 res) | 292.94 | 412.73 | 1.409× |
| 1M synthetic mmCIF (200 chains × 1000 res) | 587.71 | 824.71 | 1.403× |

## Multi-scale synthetic scaling — domain, selection, derive & clone CPU (median ms)

### deriveView (warm sequence templates, sparse selection)

| Synthetic tier | Atoms | Baseline median ms | Current median ms | Speedup | Current min–max ms | Baseline runs | Current runs |
|---|---:|---:|---:|---:|---|---:|---:|
| syn-10k | 10,000 | 2.93 | 2.01 | 1.46× | 1.65–2.50 | 5 | 5 |
| syn-50k | 50,000 | 10.90 | 8.65 | 1.26× | 8.34–9.38 | 5 | 5 |
| syn-100k | 100,000 | 23.10 | 21.21 | 1.09× | 20.59–22.44 | 5 | 5 |
| syn-250k | 250,000 | 90.80 | 75.29 | 1.21× | 74.27–85.23 | 5 | 5 |
| syn-500k | 500,000 | 211.95 | 162.37 | 1.31× | 160.10–184.98 | 5 | 5 |
| syn-1m | 1,000,000 | 498.47 | 407.81 | 1.22× | 396.52–430.00 | 5 | 5 |

### deriveView (cold: fresh `atoms.slice()` array per run)

| Synthetic tier | Atoms | Baseline median ms | Current median ms | Speedup | Current min–max ms | Baseline runs | Current runs |
|---|---:|---:|---:|---:|---|---:|---:|
| syn-10k | 10,000 | 3.88 | 3.98 | 0.98× | 3.50–5.27 | 3 | 3 |
| syn-50k | 50,000 | 20.82 | 23.49 | 0.89× | 15.11–24.31 | 3 | 3 |
| syn-100k | 100,000 | 49.54 | 51.31 | 0.97× | 38.41–71.73 | 3 | 3 |
| syn-250k | 250,000 | 170.34 | 140.27 | 1.21× | 139.17–141.47 | 3 | 3 |
| syn-500k | 500,000 | 370.99 | 296.17 | 1.25× | 290.91–343.68 | 3 | 3 |
| syn-1m | 1,000,000 | 782.42 | 654.28 | 1.20× | 644.56–664.34 | 3 | 3 |

### countSelectionResidues (warm sparse path, +stale keys)

| Synthetic tier | Atoms | Baseline median ms | Current median ms | Speedup | Current min–max ms | Baseline runs | Current runs |
|---|---:|---:|---:|---:|---|---:|---:|
| syn-10k | 10,000 | 0.63 | 0.01 | 126.80× | 0.01–0.01 | 7 | 7 |
| syn-50k | 50,000 | 1.47 | 0.01 | 162.78× | 0.01–0.01 | 7 | 7 |
| syn-100k | 100,000 | 3.26 | 0.02 | 155.38× | 0.02–0.03 | 7 | 7 |
| syn-250k | 250,000 | 7.47 | 0.05 | 143.69× | 0.05–0.09 | 7 | 7 |
| syn-500k | 500,000 | 19.64 | 0.23 | 83.60× | 0.14–0.28 | 7 | 7 |
| syn-1m | 1,000,000 | 52.48 | 0.81 | 65.11× | 0.77–0.88 | 7 | 7 |

### countSelectionResidues (cold: fresh `atoms.slice()`, includes one-time O(N) `byKey` 1:1 check)

| Synthetic tier | Atoms | Baseline median ms | Current median ms | Speedup | Current min–max ms | Baseline runs | Current runs |
|---|---:|---:|---:|---:|---|---:|---:|
| syn-10k | 10,000 | 0.27 | 0.40 | 0.69× | 0.35–1.05 | 5 | 5 |
| syn-50k | 50,000 | 1.42 | 2.20 | 0.65× | 2.05–2.26 | 5 | 5 |
| syn-100k | 100,000 | 3.28 | 5.05 | 0.65× | 4.97–5.13 | 5 | 5 |
| syn-250k | 250,000 | 6.92 | 24.51 | 0.28× | 23.59–24.81 | 5 | 5 |
| syn-500k | 500,000 | 20.68 | 54.20 | 0.38× | 50.81–82.09 | 5 | 5 |
| syn-1m | 1,000,000 | 56.35 | 127.85 | 0.44× | 123.99–131.81 | 5 | 5 |

### filterSelectionToObjects (warm sparse path, +stale keys)

| Synthetic tier | Atoms | Baseline median ms | Current median ms | Speedup | Current min–max ms | Baseline runs | Current runs |
|---|---:|---:|---:|---:|---|---:|---:|
| syn-10k | 10,000 | 0.22 | 0.01 | 44.40× | 0.01–0.01 | 7 | 7 |
| syn-50k | 50,000 | 1.48 | 0.01 | 164.33× | 0.01–0.01 | 7 | 7 |
| syn-100k | 100,000 | 3.25 | 0.02 | 162.45× | 0.02–0.04 | 7 | 7 |
| syn-250k | 250,000 | 7.38 | 0.08 | 94.67× | 0.07–0.10 | 7 | 7 |
| syn-500k | 500,000 | 19.64 | 0.20 | 97.72× | 0.19–0.24 | 7 | 7 |
| syn-1m | 1,000,000 | 52.30 | 0.55 | 94.74× | 0.42–0.65 | 7 | 7 |

### filterSelectionToObjects (cold: fresh `atoms.slice()`)

| Synthetic tier | Atoms | Baseline median ms | Current median ms | Speedup | Current min–max ms | Baseline runs | Current runs |
|---|---:|---:|---:|---:|---|---:|---:|
| syn-10k | 10,000 | 0.25 | 0.38 | 0.66× | 0.34–0.43 | 5 | 5 |
| syn-50k | 50,000 | 1.46 | 2.14 | 0.68× | 2.02–2.26 | 5 | 5 |
| syn-100k | 100,000 | 3.22 | 4.95 | 0.65× | 4.86–5.06 | 5 | 5 |
| syn-250k | 250,000 | 6.98 | 22.35 | 0.31× | 21.91–23.46 | 5 | 5 |
| syn-500k | 500,000 | 20.54 | 50.26 | 0.41× | 47.87–53.21 | 5 | 5 |
| syn-1m | 1,000,000 | 59.10 | 124.85 | 0.47× | 115.64–128.89 | 5 | 5 |

### cloneDomain (masks/colors/repColors deep copy; COW atom sharing)

| Synthetic tier | Atoms | Baseline median ms | Current median ms | Speedup | Current min–max ms | Baseline runs | Current runs |
|---|---:|---:|---:|---:|---|---:|---:|
| syn-10k | 10,000 | 1.11 | 1.20 | 0.92× | 1.13–1.34 | 5 | 5 |
| syn-50k | 50,000 | 5.78 | 6.29 | 0.92× | 5.95–6.50 | 5 | 5 |
| syn-100k | 100,000 | 15.27 | 16.55 | 0.92× | 15.72–16.76 | 5 | 5 |
| syn-250k | 250,000 | 61.21 | 60.81 | 1.01× | 59.15–69.66 | 5 | 5 |
| syn-500k | 500,000 | 142.11 | 119.38 | 1.19× | 115.45–153.94 | 5 | 5 |
| syn-1m | 1,000,000 | 322.03 | 289.13 | 1.11× | 252.07–303.80 | 5 | 5 |

Notes on warm/cold paths: `countSelectionResidues` and `filterSelectionToObjects` use `obj.byKey` for sparse selections (`keys.size * 2 < atoms.length`) with zero additional per-atom index memory; `byKey` 1:1 consistency is verified once per `(atoms, byKey)` pair and cached in a 1-entry-per-array WeakMap (hence cold calls pay one O(N) verification pass before O(|sel|) lookups, still bounded by baseline O(N)). `deriveView` caches per-chain residue templates on `atoms` WeakMap identity (invalidated on COW `atoms` change, `byKey` change, or chain-list change); sparse selections/hover use `byKey` while dense selections scan `atoms`.

## Undo-history byte budget (`StudioSession`, real domain, 60 undoable mutations)

Domain: 100,000-atom synthetic tier with 45% cartoon mask, 20% sticks mask, 100% per-atom colors, 5% rep-color overrides, and a ~30,000-key `currentSelection` replaced per mutation. Baseline caps history by entry count only (`HISTORY_LIMIT = 100`); current additionally budgets combined undo+redo snapshot estimates to `HISTORY_BYTE_BUDGET = 512 MiB` (evicting oldest entries from the stack bottom, never the newest).

| Metric | Baseline | Current |
|---|---:|---:|
| Budget setting | count-only (100 entries max) | 512 MiB estimated bytes (+ 100 count cap) |
| Mutations pushed | 60 | 60 |
| Undo entries retained after 60 pushes | 60 | 47 |
| Measured retained history heap (`heapUsed` delta after GC, MiB) | 448.48 | 358.83 (-20.0%) |
| Estimated stack bytes (`estimateDomainSnapshotBytes` sum, MiB) | n/a (not in baseline) | 506.10 (ratio to 512 MiB budget: 0.988) |
| Total wall time for 60 mutations (cloneDomain + push + budget trim, ms) | 1558.22 | 1364.46 |

The head-of-stack Undo/Redo golden check (3 `undo()` then 2 `redo()` from the post-eviction state) produced identical `currentSelection` contents in baseline and current (see `historyHeadUndoRedo:syn-100k` above), confirming byte-budget eviction removes oldest snapshots without altering Undo/Redo semantics for retained steps. FieldRepository `history:<token>` references for evicted snapshots are released by `commitDomain` field-ownership diffing (unit-tested). Note `estimateDomainSnapshotBytes` is a calibrated object-model estimate (48 B/Set key, 64 B/Map entry) for O(size) budgeting, not an exact V8 heap byte count — both estimated sum and measured `heapUsed` delta are reported above.

## Real RCSB fixtures — load, worker cache memory, NCI & Overpaint

### Load & retained memory

| Fixture | Atoms | Load median base → curr (ms) | Speedup | Full graph retained MiB (base → curr) | Worker cached retained MiB (base → curr) | Worker cache change |
|---|---:|---|---:|---|---|---:|
| 11FB (real PDB) | 1,573 | 25.58 → 24.16 | 1.06× | 2.95 → 2.85 | 1.92 → 1.20 | -37.5% |
| 3HYW (real mmCIF) | 22,002 | 187.48 → 173.72 | 1.08× | 26.61 → 23.76 | 23.78 → 13.08 | -45.0% |
| 6FVV (real mmCIF) | 110,420 | 997.03 → 944.20 | 1.06× | 121.89 → 108.30 | 116.42 → 63.41 | -45.5% |

`loadHeadlessStructure` end-to-end is dominated by unchanged Mol* mmCIF/PDB parsing, DSSP and valence stages; its small median shifts are mostly JIT/GC noise. The memory reduction comes from dropping eager `posByKey` allocation everywhere and narrowing the worker LRU entry (`rawAtoms`, raw `bonds` rows and `unitRanges` released after load; source text no longer budgeted/retained as a separate cache field).

### NCI & Overpaint timings (median ms)

| Metric | Fixture | Baseline median | Current median | Speedup | Current min–max |
|---|---|---:|---:|---:|---:|
| nciWarm | 11FB | 9.58 | 8.67 | 1.11× | 7.68–10.17 |
| nciWarm | 3HYW | 79.28 | 79.24 | 1.00× | 75.05–84.56 |
| nciWarm | 6FVV | 328.88 | 319.83 | 1.03× | 311.43–325.56 |
| nciCold | 11FB | 10.73 | 10.67 | 1.01× | 10.08–13.96 |
| nciCold | 3HYW | 95.93 | 97.04 | 0.99× | 95.88–100.18 |
| nciCold | 6FVV | 383.57 | 381.55 | 1.01× | 377.88–383.44 |
| colorLayersSticks | 11FB | 2.33 | 2.27 | 1.02× | 1.96–5.08 |
| colorLayersSticks | 3HYW | 18.12 | 17.81 | 1.02× | 17.43–18.01 |
| colorLayersSticks | 6FVV | 110.20 | 106.20 | 1.04× | 102.69–116.01 |
| colorLayersCartoon | 11FB | 0.83 | 0.74 | 1.13× | 0.70–1.59 |
| colorLayersCartoon | 3HYW | 8.50 | 7.87 | 1.08× | 7.52–8.46 |
| colorLayersCartoon | 6FVV | 55.28 | 57.23 | 0.97× | 54.24–61.35 |
| colorLayersRestrict | 11FB | 1.03 | 0.67 | 1.54× | 0.63–1.72 |
| colorLayersRestrict | 3HYW | 14.73 | 12.45 | 1.18× | 11.89–13.91 |
| colorLayersRestrict | 6FVV | 87.10 | 88.55 | 0.98× | 85.54–94.40 |

NCI golden JSON digests (`nci:*`) and narrowed-cache NCI digests (`nciNarrowedCache:*`) match baseline byte-for-byte (cutoff 5 Å, fixed single ligand instance). Overpaint `colorLayers` digests cover 1024-colour palette + rep overrides + object color, cartoon trace-anchor filtering, and `restrictKeys` with `#2` duplicate-suffix strings (stripped identically via `stripDuplicateSuffix`); `sortNumericIndices` only skips `.sort()` when per-unit indices are already ascending (as in `objectColor` layers and contiguous trace-anchor selections). Overpaint remains the compatibility rendering path — no geometry rebuild is added to color-only updates.

## Browser main-thread synthetic scaling (production `vite build` + `vite preview`, blank page, ms median)

Chromium 152.0.7977.82; viewport 1280×800, DPR 1; SwiftShader present but **no WebGL viewer or molecular geometry created** (main-thread CPU stages only).

| Tier | Load median base → curr (ms) | Speedup | Parse base → curr | Extract base → curr | Finalize base → curr | Retained JS heap MiB base → curr |
|---|---|---:|---|---|---|---|
| 10K synthetic mmCIF (20 chains × 100 res) | 75.60 → 75.50 | 1.00× | 7.40 → 7.90 | 33.50 → 33.60 | 30.30 → 30.00 | 8.31 → 7.49 |
| 50K synthetic mmCIF (50 chains × 200 res) | 350.60 → 337.90 | 1.04× | 29.80 → 29.50 | 181.20 → 166.40 | 116.30 → 106.40 | 39.37 → 35.63 |
| 100K synthetic mmCIF (50 chains × 400 res) | 668.20 → 663.20 | 1.01× | 56.20 → 56.80 | 319.80 → 315.90 | 191.40 → 201.20 | 78.24 → 70.77 |
| 250K synthetic mmCIF (50 chains × 1000 res) | 1869.10 → 1802.20 | 1.04× | 143.40 → 191.20 | 795.20 → 791.60 | 548.10 → 514.10 | 192.00 → 174.20 |
| 500K synthetic mmCIF (100 chains × 1000 res) | 4373.20 → 4083.50 | 1.07× | 292.50 → 288.00 | 2183.20 → 2017.30 | 1109.00 → 1086.90 | 384.59 → 349.00 |
| 1M synthetic mmCIF (200 chains × 1000 res) | 10385.10 → 9603.20 | 1.08× | 575.10 → 566.00 | 5605.90 → 5597.80 | 2708.10 → 2590.20 | 770.60 → 699.41 |

### Main-thread blocking during 2 consecutive `loadHeadlessStructure` calls (blank page)

| Tier | Side | Block wall ms | Long tasks | Max long task ms | rAF samples | Max rAF gap ms | rAF gaps >50 ms |
|---|---|---:|---:|---:|---:|---:|---:|
| syn-10k | baseline | 144.90 | 1 | 1235.00 | 5 | 150.00 | 1 |
| syn-10k | current | 146.20 | 1 | 1267.00 | 5 | 133.40 | 1 |
| syn-50k | baseline | 706.60 | 1 | 4166.00 | 5 | 716.60 | 1 |
| syn-50k | current | 690.30 | 1 | 4027.00 | 5 | 683.30 | 1 |
| syn-100k | baseline | 1406.00 | 1 | 7396.00 | 5 | 1399.90 | 1 |
| syn-100k | current | 1357.90 | 1 | 7339.00 | 5 | 1366.60 | 1 |
| syn-250k | baseline | 3704.60 | 1 | 12737.00 | 5 | 3699.90 | 1 |
| syn-250k | current | 3457.80 | 1 | 12300.00 | 5 | 3449.80 | 1 |
| syn-500k | baseline | 8773.30 | 1 | 29065.00 | 5 | 8766.30 | 1 |
| syn-500k | current | 8412.60 | 1 | 27498.00 | 5 | 8416.30 | 1 |
| syn-1m | baseline | 21566.40 | 1 | 68547.00 | 5 | 21565.90 | 1 |
| syn-1m | current | 20537.70 | 1 | 65699.00 | 5 | 20532.60 | 1 |

Browser timings include whole-process JIT/GC noise on small tiers (see JSON min–max / per-run arrays); consecutive-load long tasks on the main thread are expected because headless loading runs synchronously here — background scientific compute belongs in the headless Worker (already landed), and color-only updates go through incremental Overpaint layers without geometry rebuild.

## Reproduce

```bash
E2E_CHROMIUM_PATH=/usr/bin/chromium node scripts/bench-million-atoms.mjs --baseline-ref bc12455 --runs 5 --warmup 1 --browser
```

Script and outputs are intentionally excluded from `npm test` and CI gates. Real fixtures are cached outside the repo (`/tmp/molstudio-headless-bench`) and SHA-256 verified; synthetic mmCIF strings are generated deterministically in-process (SHA-256 recorded in JSON).
