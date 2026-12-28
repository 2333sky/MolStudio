# Headless structure & NCI main-thread benchmark (D4a)

Date: 2026-12-29  
Branch commit: `1e7e21655ea4ad9a190af2988890eec7e4b5f570`  
Build: **production** `vite build` + `vite preview` (port 15427), harness bundled with esbuild `minify: true`; **Vite dev server / HMR overhead excluded**.

## Environment

- CPU: Apple M4 (10 logical cores)
- RAM: 16 GB; OS: darwin 27.3.0
- Node: v22.22.0; Chromium: 151.0.7922.34 (Playwright Chromium executable)
- User agent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/151.0.0.0 Safari/537.36`
- Mol* runtime context: `SyncRuntimeContext (Mol* synchronous RuntimeContext)` — all heavy stages execute synchronously on the browser main thread.
- Protocol: warm-up 1 pass(es) + **6 measured iterations** per stage per tier; medians and p90 reported (plus min–max for key stages). Main-thread blocking measured during back-to-back continuous `loadHeadlessStructure` and `loadHeadlessStructure` + `computeHeadlessInteractions` runs with `PerformanceObserver('longtask')` and rAF timestamps.
- Fixed NCI parameters: cutoff = **5 Å**; ligand selection = first instance (by chain, resSeq, insertion code) of fixed ligand comp id per tier, weak hydrogen bonds disabled via existing `buildInteractionProviders` defaults.

## Fixture sizes & provenance (real RCSB structures, no synthetic scaling)

| Tier | Source & format | SHA-256 (verified) | File size | Atoms | Residues | Units | Chains | ss H / S / unassigned | Fixed ligand (atoms) | NCI contacts |
|---|---|---|---:|---:|---:|---:|---:|---|---|---:|
| Small — 11FB (PDB) | [`11FB.pdb`](https://files.rcsb.org/download/11FB.pdb) (pdb) | `d2ab746cdf99298c…` | 0.28 MB | 1,573 | 365 | 5 | 1 | 603 / 339 / 631 | GDP (28) | 38 |
| Medium — 3HYW (mmCIF) | [`3HYW.cif`](https://files.rcsb.org/download/3HYW.cif) (mmcif) | `71edcf35f4cce362…` | 2.27 MB | 22,002 | 3,767 | 63 | 6 | 7501 / 4902 / 9599 | FAD (53) | 33 |
| Large — 6FVV (mmCIF) | [`6FVV.cif`](https://files.rcsb.org/download/6FVV.cif) (mmcif) | `9636a48ee1d93396…` | 11.16 MB | 110,420 | 14,025 | 59 | 47 | 58447 / 16960 / 35013 | ATP (31) | 26 |

Full SHA-256 values:
- small-pdb-11fb: `d2ab746cdf99298cdd596e5367ea754f19d72508d4d7160759794fd164ba8475`
- medium-cif-3hyw: `71edcf35f4cce362c2523a47031b7ae00b272e7dd0dbd46a6219141c4fcf9f1a`
- large-cif-6fvv: `9636a48ee1d933963cf77049ab8dd086ac44956b1a0896e04ce54bbac98cc88a`

> Note on secondary structure: `attachStructureSecondaryStructure` uses Mol* `SecondaryStructureProvider` in `auto` mode. For experimental PDB-archive entries with deposited secondary structure (`_struct_conf` / HELIX / SHEET — present in all three crystal fixtures here), `auto` reuses `ModelSecondaryStructure` (~0.2–0.7 ms). For unannotated / non-archive models (e.g. AlphaFold, TMol predictions), `auto` runs Kabsch–Sander DSSP. We therefore report both the exact `auto` stage and a separate **forced Kabsch–Sander DSSP** stage (`dsspKabschSanderMs`) on a fresh `Structure.ofModel` of the same coordinates.

## Stage timings on browser main thread (ms, median [p90] over measured runs)

### Small — 11FB (PDB) (1,573 atoms, 365 residues)

| Stage | Median (ms) | p90 (ms) | Min–Max (ms) |
|---|---:|---:|---:|
| Parse (CIF.parseText / parsePDB) | 1.2 | 3.2 | 0.8–3.2 |
| Trajectory build | 11.7 | 18.3 | 8.1–18.3 |
| Structure.ofModel | 0.0 | 0.1 | 0.0–0.1 |
| attachStructureSecondaryStructure (auto, as in loadHeadlessStructure) | 0.1 | 0.2 | 0.0–0.2 |
| Pure Kabsch–Sander DSSP (forced dssp, unannotated-model cost) | 0.9 | 1.5 | 0.7–1.5 |
| extractStructureData | 7.1 | 8.9 | 6.5–8.9 |
| finalizeAtoms + maps | 4.7 | 5.4 | 4.5–5.4 |
| computeStructureValenceHints | 1.2 | 1.4 | 0.8–1.4 |
| DSSP (auto) + valence combined | 1.3 | 1.5 | 0.8–1.5 |
| Pure DSSP + valence combined | 2.1 | 2.8 | 1.5–2.8 |
| Headless load stage sum | 26.0 | 37.3 | 20.8–37.3 |
| computeHeadlessInteractions (NCI) | 13.7 | 18.0 | 12.8–18.0 |
| Stage load sum + NCI | 39.4 | 55.3 | 33.6–55.3 |
| `loadHeadlessStructure()` API wall time (end-to-end) | 23.3 | 28.4 | 22.3–28.4 |

### Medium — 3HYW (mmCIF) (22,002 atoms, 3,767 residues)

| Stage | Median (ms) | p90 (ms) | Min–Max (ms) |
|---|---:|---:|---:|
| Parse (CIF.parseText / parsePDB) | 12.8 | 25.8 | 12.4–25.8 |
| Trajectory build | 9.2 | 10.9 | 8.9–10.9 |
| Structure.ofModel | 0.4 | 0.6 | 0.4–0.6 |
| attachStructureSecondaryStructure (auto, as in loadHeadlessStructure) | 0.2 | 0.3 | 0.2–0.3 |
| Pure Kabsch–Sander DSSP (forced dssp, unannotated-model cost) | 6.6 | 8.8 | 6.6–8.8 |
| extractStructureData | 71.2 | 72.7 | 70.2–72.7 |
| finalizeAtoms + maps | 46.2 | 49.5 | 45.8–49.5 |
| computeStructureValenceHints | 8.6 | 9.2 | 8.6–9.2 |
| DSSP (auto) + valence combined | 8.9 | 9.4 | 8.8–9.4 |
| Pure DSSP + valence combined | 15.2 | 17.9 | 15.2–17.9 |
| Headless load stage sum | 150.5 | 167.7 | 148.3–167.7 |
| computeHeadlessInteractions (NCI) | 112.4 | 116.1 | 110.9–116.1 |
| Stage load sum + NCI | 263.0 | 283.8 | 259.2–283.8 |
| `loadHeadlessStructure()` API wall time (end-to-end) | 148.0 | 149.4 | 147.0–149.4 |

### Large — 6FVV (mmCIF) (110,420 atoms, 14,025 residues)

| Stage | Median (ms) | p90 (ms) | Min–Max (ms) |
|---|---:|---:|---:|
| Parse (CIF.parseText / parsePDB) | 48.1 | 73.1 | 43.1–73.1 |
| Trajectory build | 35.6 | 36.7 | 33.9–36.7 |
| Structure.ofModel | 5.2 | 5.4 | 1.7–5.4 |
| attachStructureSecondaryStructure (auto, as in loadHeadlessStructure) | 0.7 | 0.9 | 0.6–0.9 |
| Pure Kabsch–Sander DSSP (forced dssp, unannotated-model cost) | 25.4 | 26.4 | 24.2–26.4 |
| extractStructureData | 342.0 | 353.0 | 332.5–353.0 |
| finalizeAtoms + maps | 193.7 | 218.4 | 189.8–218.4 |
| computeStructureValenceHints | 30.3 | 33.4 | 29.0–33.4 |
| DSSP (auto) + valence combined | 30.9 | 34.1 | 29.9–34.1 |
| Pure DSSP + valence combined | 56.1 | 58.8 | 53.2–58.8 |
| Headless load stage sum | 666.2 | 679.5 | 637.1–679.5 |
| computeHeadlessInteractions (NCI) | 370.8 | 372.8 | 369.9–372.8 |
| Stage load sum + NCI | 1038.1 | 1049.6 | 1009.9–1049.6 |
| `loadHeadlessStructure()` API wall time (end-to-end) | 657.2 | 680.0 | 647.6–680.0 |

## Main-thread blocking during continuous runs (large tier & all tiers)

| Tier | Scenario | Wall median (ms) | Runs with longtask | Mean longtasks/run | Mean longtask ms/run | Max longtask (ms) | Longtasks >200 ms (total) | Max rAF gap (ms) | rAF gaps >50 ms (mean/run) | Est. dropped frames (mean/run) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| Small — 11FB (PDB) | loadHeadlessStructure only | 23.3 | 0/6 | 0.0 | 0.0 | 0.0 | 0 | 28.5 | 0.0 | 0.0 |
| Small — 11FB (PDB) | loadHeadlessStructure + NCI | 43.8 | 0/6 | 0.0 | 0.0 | 0.0 | 0 | 47.9 | 0.0 | 1.0 |
| Medium — 3HYW (mmCIF) | loadHeadlessStructure only | 148.0 | 6/6 | 1.0 | 148.0 | 149.0 | 0 | 149.6 | 1.0 | 7.0 |
| Medium — 3HYW (mmCIF) | loadHeadlessStructure + NCI | 261.5 | 6/6 | 1.0 | 261.7 | 271.0 | 6 | 271.3 | 1.0 | 14.2 |
| Large — 6FVV (mmCIF) | loadHeadlessStructure only | 657.2 | 6/6 | 1.0 | 659.3 | 680.0 | 6 | 680.1 | 1.0 | 37.8 |
| Large — 6FVV (mmCIF) | loadHeadlessStructure + NCI | 1029.6 | 6/6 | 1.0 | 1033.8 | 1053.0 | 6 | 1053.0 | 1.0 | 60.5 |

## Reproduce

```bash
node /tmp/ms-tools/heavy-lock.mjs exec --mode exclusive -- \
  env E2E_CHROMIUM_PATH="$E2E_CHROMIUM_PATH" E2E_PORT=5427 \
  node scripts/bench-headless-structure.mjs --runs 6 --cutoff 5
```

Fixtures are downloaded on demand from `files.rcsb.org` into `/tmp/molstudio-headless-bench` and verified by the SHA-256 hashes above before execution. Script is intentionally excluded from `npm test` and CI gates.
