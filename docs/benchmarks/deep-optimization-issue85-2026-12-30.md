# Issue #85 deep optimization — before/after benchmark & golden equivalence

Date: 2026-12-30  
Baseline: `2b1c6a043fada35bb7fde31c57db46468682f4af` (`2b1c6a0`)  
Current: working tree on `2b1c6a043fada35bb7fde31c57db46468682f4af` (branch `qoder/general-session-z9tsxm`)  
Scope: `Refs #85`. Compatibility-preserving CPU/data-path optimizations; Mol*, Overpaint, Float64 coordinates, and PyMOL color semantics are unchanged.

## Environment & methodology

- CPU: Intel(R) Xeon(R) Processor (4 logical cores); RAM: 7.76 GB; OS: linux 5.10.134-013.10.2.kangaroo.al8.x86_64 (x64)
- Node: v22.23.2; esbuild: 0.25.12; Mol*: 5.14.0; Chromium: 152.0.7977.82
- Node protocol: baseline and current run **sequentially in separate child processes** with `--expose-gc --max-old-space-size=6144` (never overlapping CPU load, no cross-implementation polymorphic IC pollution). Per metric: 7 measured runs after 2 warmups (5 runs / 1 warmup for heavy 1M-atom stages; cold NCI clears Mol* `features-*` transient caches before each run). Reported statistic is the **median** (ms), with p90 in the JSON.
- Browser protocol (if present): the existing `scripts/bench-headless-structure.mjs` run verbatim from baseline worktree and current tree (production `vite build` + `vite preview`, Chromium with `--expose-gc` on a blank page without WebGL viewer).
- **Do not mix machine baselines**: `docs/benchmarks/headless-structure-2026-12-29.md` was measured on an Apple M4; all numbers below were measured on this Linux Xeon sandbox. Comparisons are strictly baseline vs current measured in the same run.
- Synthetic tiers measure **CPU data stages only** on generated `RawAtom` / `AtomRecord` inputs (no mmCIF/PDB parser, no WebGL geometry, no 1M-atom SwiftShader rendering). No universal 100× claim is made or implied.

## Fixture provenance

| Fixture | Kind | Atoms | Bonds | Chains | Residues | Units | SHA-256 / generator |
|---|---|---:|---:|---:|---:|---:|---|
| 11FB (real PDB) | real | 1,573 | 1,405 | 1 | 365 | 5 | `d2ab746cdf99298c…` |
| 3HYW (real mmCIF) | real | 22,002 | 21,443 | 6 | 3,767 | 63 | `71edcf35f4cce362…` |
| 6FVV (real mmCIF) | real | 110,420 | 112,345 | 47 | 14,025 | 59 | `9636a48ee1d93396…` |
| Synthetic 1M atoms (200 chains, ALA α-helix, 5 atoms/res) | synthetic | 1,000,000 | 999,800 | 200 | 200,000 | — | `makeRawSynthetic(1_000_000, 200) NeRF ALA α-helix` |
| Synthetic 100k atoms (1,000 chains, ALA α-helix) | synthetic | 100,000 | 99,000 | 1,000 | 20,000 | — | `makeRawSynthetic(100_000, 1_000) NeRF ALA α-helix` |
| Synthetic 1M atoms in 4 DomainObjects (200 chains each) | synthetic | 1,000,000 | — | — | — | — | `makeSyntheticDomain(4 obj, 200 chains/obj, 250 res, 5 atoms/res)` |
| Synthetic 400k atoms in 2 DomainObjects (100 chains each) | synthetic | 400,000 | — | — | — | — | `makeSyntheticDomain(2 obj, 100 chains/obj, 400 res, 5 atoms/res)` |

Full real-fixture SHA-256 digests (all verified before running):
- 11FB.pdb: `d2ab746cdf99298cdd596e5367ea754f19d72508d4d7160759794fd164ba8475`
- 3HYW.cif: `71edcf35f4cce362c2523a47031b7ae00b272e7dd0dbd46a6219141c4fcf9f1a`
- 6FVV.cif: `9636a48ee1d933963cf77049ab8dd086ac44956b1a0896e04ce54bbac98cc88a`

## Golden equivalence (baseline output vs current output)

All 19 digests below were computed independently inside the baseline and current processes. **Every one matched.**

| Check | What is compared | Result | Digest (prefix) |
|---|---|---|---|
| `table:11fb` | Canonical AtomRecord + bond table SHA-256 (keys, coords, ss, altloc, bonds, kinds) | PASS | `0d68cc6d23ea52d4…` |
| `nci:11fb` | Full NCI rows JSON SHA-256 (categories, pair keys, feature keys, distances, flags) | PASS | `7ef928cb734371d9…` |
| `colorLayers:11fb` | Overpaint layer sequence (color, clear flag, sorted atom keys per bundle) SHA-256 | PASS | `db2d0544cede724e…` |
| `colorLayersCartoon:11fb` | Overpaint layer sequence (color, clear flag, sorted atom keys per bundle) SHA-256 | PASS | `8a1cab69fd7e78c5…` |
| `table:3hyw` | Canonical AtomRecord + bond table SHA-256 (keys, coords, ss, altloc, bonds, kinds) | PASS | `adeb1ec50a7f688a…` |
| `nci:3hyw` | Full NCI rows JSON SHA-256 (categories, pair keys, feature keys, distances, flags) | PASS | `7b787f3cadbfdbe5…` |
| `colorLayers:3hyw` | Overpaint layer sequence (color, clear flag, sorted atom keys per bundle) SHA-256 | PASS | `b05ba61b55caa8f9…` |
| `colorLayersCartoon:3hyw` | Overpaint layer sequence (color, clear flag, sorted atom keys per bundle) SHA-256 | PASS | `64f230b86ac870e5…` |
| `table:6fvv` | Canonical AtomRecord + bond table SHA-256 (keys, coords, ss, altloc, bonds, kinds) | PASS | `b32773aebe0ac2bc…` |
| `nci:6fvv` | Full NCI rows JSON SHA-256 (categories, pair keys, feature keys, distances, flags) | PASS | `5fb7556358d3cb82…` |
| `colorLayers:6fvv` | Overpaint layer sequence (color, clear flag, sorted atom keys per bundle) SHA-256 | PASS | `cc2c2dbb33ff3854…` |
| `colorLayersCartoon:6fvv` | Overpaint layer sequence (color, clear flag, sorted atom keys per bundle) SHA-256 | PASS | `828b5cb56f266a3e…` |
| `synthTable:synth-1m` | Canonical AtomRecord + bond table SHA-256 (keys, coords, ss, altloc, bonds, kinds) | PASS | `2619c0d68cfd1398…` |
| `synthTable:synth-manychain` | Canonical AtomRecord + bond table SHA-256 (keys, coords, ss, altloc, bonds, kinds) | PASS | `93d3baf16ecc6089…` |
| `outliner:derive-1m` | Full OutlinerRow[] JSON SHA-256 | PASS | `6054eb71214d1717…` |
| `view:derive-1m` | Full StudioViewState JSON SHA-256 | PASS | `c53e3d7218cd1707…` |
| `browserCounts:small-pdb-11fb` | Browser production-build atom/bond/residue/unit/SS/valence counts, ligand choice, NCI row count | PASS | `a4b6ccd4494763b9…` |
| `browserCounts:medium-cif-3hyw` | Browser production-build atom/bond/residue/unit/SS/valence counts, ligand choice, NCI row count | PASS | `54299179558707f6…` |
| `browserCounts:large-cif-6fvv` | Browser production-build atom/bond/residue/unit/SS/valence counts, ligand choice, NCI row count | PASS | `44ad908c7e0b4bfc…` |

## Node CPU timings — real RCSB structures (ms, median; lower is better)

| Metric | Fixture | Baseline median | Current median | Speedup | Current min–max |
|---|---|---:|---:|---:|---:|
| loadHeadlessStructure (end-to-end) | 11FB | 25.3 | 24.0 | 1.06× | 21.9–26.3 |
| extractStructureData (isolated) | 11FB | 1.6 | 0.9 | 1.73× | 0.9–1.1 |
| inferCovalentBondPairs | 11FB | 1.3 | 1.2 | 1.07× | 1.2–1.2 |
| finalizeAtoms (incl. bond inference) | 11FB | 3.2 | 2.7 | 1.18× | 2.6–2.8 |
| NCI computeHeadlessInteractions (warm features) | 11FB | 16.9 | 8.3 | 2.04× | 7.2–10.4 |
| NCI computeHeadlessInteractions (cold features) | 11FB | 18.3 | 10.7 | 1.70× | 10.1–13.1 |
| colorLayers (sticks, 1024-colour spectrum + overrides) | 11FB | 3.3 | 2.3 | 1.42× | 2.0–6.1 |
| colorLayers (cartoon trace anchors, 1024 colours) | 11FB | 0.9 | 0.8 | 1.13× | 0.7–1.9 |
| loadHeadlessStructure (end-to-end) | 3HYW | 203.8 | 183.3 | 1.11× | 179.7–198.0 |
| extractStructureData (isolated) | 3HYW | 26.6 | 16.3 | 1.63× | 16.2–19.1 |
| inferCovalentBondPairs | 3HYW | 23.5 | 17.0 | 1.39× | 16.9–17.0 |
| finalizeAtoms (incl. bond inference) | 3HYW | 57.2 | 44.1 | 1.30× | 43.1–45.8 |
| NCI computeHeadlessInteractions (warm features) | 3HYW | 158.3 | 78.6 | 2.01× | 75.6–82.4 |
| NCI computeHeadlessInteractions (cold features) | 3HYW | 178.6 | 99.7 | 1.79× | 93.7–105.6 |
| colorLayers (sticks, 1024-colour spectrum + overrides) | 3HYW | 23.6 | 17.0 | 1.39× | 15.9–18.9 |
| colorLayers (cartoon trace anchors, 1024 colours) | 3HYW | 9.4 | 8.4 | 1.11× | 7.2–9.2 |
| loadHeadlessStructure (end-to-end) | 6FVV | 1142.2 | 1007.2 | 1.13× | 974.1–1045.3 |
| extractStructureData (isolated) | 6FVV | 156.5 | 101.2 | 1.55× | 100.6–103.4 |
| inferCovalentBondPairs | 6FVV | 99.2 | 84.5 | 1.17× | 84.3–89.4 |
| finalizeAtoms (incl. bond inference) | 6FVV | 354.3 | 264.7 | 1.34× | 258.5–276.7 |
| NCI computeHeadlessInteractions (warm features) | 6FVV | 480.2 | 327.8 | 1.46× | 323.2–363.0 |
| NCI computeHeadlessInteractions (cold features) | 6FVV | 558.8 | 389.6 | 1.43× | 377.2–436.1 |
| colorLayers (sticks, 1024-colour spectrum + overrides) | 6FVV | 176.5 | 116.9 | 1.51× | 113.8–188.7 |
| colorLayers (cartoon trace anchors, 1024 colours) | 6FVV | 92.6 | 56.9 | 1.63× | 55.0–68.3 |

NCI context (target ligand units vs total units):

- 11FB (real PDB): ligand `GDP` (`A|202`, 28 atoms), targets **1 / 5** structure units; 38 NCI rows (baseline and current identical).
- 3HYW (real mmCIF): ligand `FAD` (`A|441`, 53 atoms), targets **1 / 63** structure units; 33 NCI rows (baseline and current identical).
- 6FVV (real mmCIF): ligand `ATP` (`I|501`, 31 atoms), targets **1 / 59** structure units; 26 NCI rows (baseline and current identical).

## Node CPU timings — synthetic scaling tiers (ms, median; CPU stages only, no WebGL/parser)

| Metric | Fixture | Baseline median | Current median | Speedup |
|---|---|---:|---:|---:|
| inferCovalentBondPairs | synth-1m (1M atoms, 200 chains) | 834.8 | 748.7 | 1.11× |
| finalizeAtoms (incl. bond inference) | synth-1m (1M atoms, 200 chains) | 3492.9 | 2901.6 | 1.20× |
| inferCovalentBondPairs | synth-manychain (100k atoms, 1000 chains) | 64.0 | 60.2 | 1.06× |
| finalizeAtoms (incl. bond inference) | synth-manychain (100k atoms, 1000 chains) | 274.3 | 217.9 | 1.26× |
| deriveOutliner (warm caches) | synthetic 1M atoms (4 obj × 200 chains) | 881.5 | 323.0 | 2.73× |
| deriveView (warm caches) | synthetic 1M atoms (4 obj × 200 chains) | 3687.4 | 472.9 | 7.80× |
| deriveOutliner (cold, fresh atoms arrays) | synthetic 1M atoms (4 obj × 200 chains) | 964.6 | 471.9 | 2.04× |
| deriveOutliner (warm, 5% atoms coloured) | synthetic 400k atoms (2 obj × 100 chains) | 283.3 | 21.5 | 13.17× |
| maskSignature (cartoon mask) | 1,000,000-key single-object projection | 66.7 | 64.5 | 1.03× |
| colorSignature (cartoon, 1M colours + 250k rep overrides) | 1,000,000-key single-object projection | 330.8 | 113.6 | 2.91× |

Projection signature return string per call on the 1M-key projection:
- `maskSignature` (cartoon mask 1,000,000 keys): baseline sorted-array JSON = **17.06 MiB** (17,888,900 chars) → current order-independent hash **22 chars**.
- `colorSignature` (cartoon, 1,000,000 color entries + 250,000 rep overrides + objectColor): baseline JSON = **35.63 MiB** (37,361,127 chars) → current rolling hash **16 chars**.

## Worker cache memory estimate validation

Formula: `atoms * 1150 + bonds * 64 + sourceTextLength * 2`. Measured retained heap is the `heapUsed` delta after `gc()` retaining one `HeadlessLoadedStructure` (plus its source string).

| Real fixture | Measured retained heap (MiB) | Formula estimate (MiB) | Measured bytes/atom |
|---|---:|---:|---:|
| 11FB (real PDB) | 2.96 | 2.37 | 1,973 |
| 3HYW (real mmCIF) | 26.59 | 29.97 | 1,267 |
| 6FVV (real mmCIF) | 121.99 | 150.28 | 1,158 |

## Browser main-thread timings (production build, `scripts/bench-headless-structure.mjs`, ms median)

### loadHeadlessStructure() end-to-end

| Tier | Baseline median | Current median | Speedup | Baseline min–max | Current min–max |
|---|---:|---:|---:|---:|---:|
| Small — 11FB (PDB) | 24.6 | 23.6 | 1.04× | 22.9–26.4 | 21.9–26.8 |
| Medium — 3HYW (mmCIF) | 200.4 | 192.7 | 1.04× | 194.2–218.5 | 182.9–201.7 |
| Large — 6FVV (mmCIF) | 1036.5 | 946.9 | 1.09× | 1025.4–1076.3 | 934.1–972.5 |

### extractStructureData

| Tier | Baseline median | Current median | Speedup | Baseline min–max | Current min–max |
|---|---:|---:|---:|---:|---:|
| Small — 11FB (PDB) | 8.6 | 8.6 | 1.00× | 8.4–10.1 | 7.0–11.2 |
| Medium — 3HYW (mmCIF) | 107.9 | 96.1 | 1.12× | 97.6–117.6 | 94.1–117.3 |
| Large — 6FVV (mmCIF) | 555.2 | 498.1 | 1.11× | 544.6–561.6 | 491.9–508.2 |

### finalizeAtoms + index maps

| Tier | Baseline median | Current median | Speedup | Baseline min–max | Current min–max |
|---|---:|---:|---:|---:|---:|
| Small — 11FB (PDB) | 4.2 | 3.7 | 1.14× | 4.0–4.9 | 3.5–6.8 |
| Medium — 3HYW (mmCIF) | 59.2 | 47.6 | 1.24× | 55.8–76.1 | 43.2–66.0 |
| Large — 6FVV (mmCIF) | 298.3 | 261.1 | 1.14× | 278.5–321.3 | 247.7–269.9 |

### Valence hints

| Tier | Baseline median | Current median | Speedup | Baseline min–max | Current min–max |
|---|---:|---:|---:|---:|---:|
| Small — 11FB (PDB) | 0.9 | 1.0 | 0.90× | 0.7–1.0 | 0.8–1.1 |
| Medium — 3HYW (mmCIF) | 10.0 | 13.3 | 0.75× | 9.8–13.3 | 10.9–13.4 |
| Large — 6FVV (mmCIF) | 50.9 | 51.2 | 0.99× | 48.7–58.7 | 48.7–53.1 |

### computeHeadlessInteractions (NCI)

| Tier | Baseline median | Current median | Speedup | Baseline min–max | Current min–max |
|---|---:|---:|---:|---:|---:|
| Small — 11FB (PDB) | 19.4 | 11.4 | 1.70× | 17.1–23.5 | 10.5–13.1 |
| Medium — 3HYW (mmCIF) | 183.4 | 107.7 | 1.70× | 178.6–195.2 | 101.4–135.9 |
| Large — 6FVV (mmCIF) | 610.0 | 435.7 | 1.40× | 606.6–693.7 | 433.5–452.2 |

### Headless load stage sum

| Tier | Baseline median | Current median | Speedup | Baseline min–max | Current min–max |
|---|---:|---:|---:|---:|---:|
| Small — 11FB (PDB) | 25.8 | 25.6 | 1.01× | 23.3–30.3 | 23.3–27.8 |
| Medium — 3HYW (mmCIF) | 211.4 | 186.3 | 1.13× | 196.4–236.7 | 180.3–227.3 |
| Large — 6FVV (mmCIF) | 1055.4 | 955.7 | 1.10× | 1030.9–1088.0 | 943.1–972.6 |

Note: browser measurements here are main-thread CPU stages on a blank page (no WebGL viewer), with SwiftShader present but unused for scene rendering. Browser timings include whole-run GC/JIT variance; see min–max and JSON per-run arrays.
Notes on untouched/control paths: valence-hint code is not modified by this PR (included as a control); at `--runs 5` the small/medium valence medians show overlapping min–max ranges and GC/JIT noise (baseline 3HYW max 13.3 ms vs current max 13.4 ms). `loadHeadlessStructure` end-to-end remains dominated by unchanged Mol* mmCIF/PDB parsing, DSSP and valence stages, so end-to-end gains are modest (browser 1.04–1.09×, stage sum 1.01–1.13×); the largest wins are in targeted NCI (browser 1.40–1.70×) and 1M-scale domain/projection work.

## Reproduce

```bash
node scripts/bench-deep-optimization.mjs --baseline-ref 2b1c6a0 --runs 7 --warmup 2 --browser --out-prefix docs/benchmarks/deep-optimization-issue85-2026-12-30
```

Fixtures are cached outside the repo (`/tmp/molstudio-headless-bench`) and SHA-256 verified. Script and outputs are intentionally excluded from `npm test` and CI gates.
