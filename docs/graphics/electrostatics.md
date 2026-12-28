# Electrostatic Potential Surface (APBS + PDB2PQR)

`Refs #22` (Phase 4 / PR-E4). MolStudio colors molecular surface mesh **vertices** with an electrostatic potential grid computed by the open-source Poisson–Boltzmann solver **APBS 3.5.0** on a chemically prepared structure from **PDB2PQR 3.8.0**.

> MolStudio never substitutes per-atom partial charges, Coulomb approximations, random grids, or any other fabricated field for an electrostatic potential surface. If the solver service is missing, unreachable, or reports `available: false`, the panel enters an explicit prerequisite state and leaves surface colors untouched.

---

## 1. Architecture and service boundary

- **Own service, no MolBridge, no TMol dependency**: computation runs in `services/electrostatics/`, an independent FastAPI service. It does not import TMol or `torch`, never connects to MolBridge, and never runs Python or numerical PDE solvers inside the browser main thread.
- **Pinned solver versions**:
  - `apbs=3.5.0` (conda-forge binary `apbs`, overridable with `ES_APBS_BIN`) — BSD 3-Clause license.
  - `pdb2pqr==3.8.0` (binary/PyPI `pdb2pqr`, overridable with `ES_PDB2PQR_BIN`) — BSD 3-Clause ("New BSD") license.
- **Execution and safety on the backend**:
  - `pdb2pqr` and `apbs` are executed via `subprocess.Popen` / `subprocess.run` with **argv arrays and `shell=False`** — user values never reach a shell string.
  - Inputs are written to a fresh random temporary directory with fixed safe filenames (`input.pdb`, PQR output, `calculation.in`, `.dx` output), cleaned up after each job.
  - Request JSON uses strict Pydantic models (`extra="forbid"`): unknown or unsupported parameters return HTTP 422 instead of being silently ignored.

### Self-hosted deployment

Recommended conda/micromamba environment (provides both exact binary pins):

```bash
conda create -n electrostatics -c conda-forge python=3.12 apbs=3.5.0 pdb2pqr=3.8.0
conda activate electrostatics
python -m pip install -r services/electrostatics/requirements-web.txt
python -m uvicorn server:app --app-dir services/electrostatics --host 127.0.0.1 --port 8795
```

The frontend defaults to Solver URL `http://127.0.0.1:8795` (editable in the panel). See `services/electrostatics/README.md` for standalone pip setup (`requirements.txt` installs `pdb2pqr==3.8.0` via pip but still requires the `apbs=3.5.0` C binary from conda or the OS package manager).

#### Service environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `ES_CORS_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173,http://127.0.0.1:4173` | Comma-separated browser origins allowed by CORS. **Add your deployed frontend origin** (e.g. `https://<user>.github.io` and any PR preview origin) if the browser origin differs from localhost defaults. |
| `ES_TOKEN` | unset (auth disabled) | Optional shared secret. When set, every non-`/health`/`/healthz` request must send `Authorization: Bearer <token>`. Enter the token in the panel's **Bearer token** field (kept in memory only, never written to `localStorage`). |
| `ES_APBS_BIN`, `ES_PDB2PQR_BIN` | `apbs`, `pdb2pqr` | Executable name on `PATH` or absolute path. |
| `ES_MAX_ATOMS` | `100000` (hard upper bound `5000000`) | Maximum input heavy+H atom count. |
| `ES_MAX_STRUCTURE_BYTES` | `5000000` | Maximum uploaded PDB byte size. |
| `ES_MAX_GRID_VOXELS` | `4000000` (hard ceiling `64,000,000`) | Maximum `nx * ny * nz` voxels accepted per job. |
| `ES_TIMEOUT_SECONDS` | `180` (`1..3600`) | Wall-clock timeout for the PDB2PQR + APBS pipeline; child process groups are killed on timeout or cancel. |
| `ES_MAX_CACHED_JOBS` | `32` | Server-side retained completed jobs / deduplication window. |

### Solver unavailable vs. server unreachable (AC6)

The panel checks `GET /capabilities` on mount (debounced 200 ms), when Solver URL changes, and via **Check solver**:

- **`capabilities.available === false` or HTTP 503 `solver_unavailable`**: the FastAPI service is running, but `apbs` and/or `pdb2pqr` binaries are missing (or failed version probing). The response lists `missing` binaries and human-readable `reasons`; the panel shows `es-prerequisite` with those reasons and disables **Calculate**.
- **Server unreachable** (connection refused, DNS failure, CORS block, or fetch network error): the panel shows `es-prerequisite` headed *"Electrostatics solver is unreachable"*, displays the connection error, and disables **Calculate**.
- In both states surface colors are **not** changed to an electrostatics colormap and zero job `POST`s are made. Users can still import a real `.dx` file computed elsewhere (Section 5).

**GitHub Pages static demo**: GitHub Pages serves static frontend assets only and cannot execute Python or APBS. The static demo therefore shows the AC6 prerequisite banner unless you self-host the service above, enable CORS for the Pages origin via `ES_CORS_ORIGINS`, and point the panel's **Solver URL** (and Bearer token if configured) at your running service. HTTPS Pages sites calling an `http://` solver require a mixed-content-safe HTTPS endpoint or a local browser context that permits it.

---

## 2. Scientific pipeline and exposed parameters

### Step 1 — PDB2PQR chemical preparation

MolStudio exports the target object's source PDB text (`format: 'pdb'`) and sends it to `POST /v1/electrostatics/jobs` together with `structureFingerprint`.

PDB2PQR performs the chemical preparation — **not** MolStudio's client-side `h_add` tool:

- **Re-protonation / hydrogen addition**: PDB2PQR adds hydrogens and assigns protonation states from scratch according to `ph` (via `--ph-calc-method=propka`, `titrationStateMethod: 'propka'`). Hydrogens previously added in the browser by `h_add` (or present in the input PDB) are **not reused as authoritative protonation state** — PDB2PQR rebuilds protonation according to `ph`.
- **Forcefield charges and radii**: partial charges and atom radii come from the selected PDB2PQR forcefield (`AMBER`, `CHARMM`, or `PARSE`).
- **`dropWater`** (default `true`): passes PDB2PQR `--drop-water` semantics, removing HETATM `HOH` waters from the prepared structure. When `false`, waters are retained and prepared by PDB2PQR.

Exposed preparation controls (all sent verbatim in the request body's `prep` and included in `cacheKey`):

| UI control | JSON field | Allowed / default | Effect |
| --- | --- | --- | --- |
| Forcefield | `prep.forcefield` | `AMBER` (default), `CHARMM`, `PARSE` | Charge/radius parameter set and `--ff=<FORCEFIELD>` |
| pH | `prep.ph` | number `0`–`14`, default `7.0` | Protonation state assignment (`ph` / `--ph-calc-method=propka`) |
| Drop water | `prep.dropWater` | boolean, default `true` | Water stripping before PQR generation |

Fixed prep parameter: `titrationStateMethod: 'propka'` (the only method accepted by the backend model).

### Step 2 — APBS Poisson–Boltzmann solve

The backend converts PQR to APBS `mol pqr` and writes a `mg-auto` `.in` file using the **linearized Poisson–Boltzmann equation (`lpbe`)**, molecular surface definition (`srfm smol`), quadratic B-spline charge mapping (`chgm spl2`), solvent density `sdens 0.1`, spline window `swin 0.3`, boundary condition `bcfl sdh` (single Debye–Hückel from a Debye–Hückel reference potential), solvent probe radius `srad` (default `1.4` Å), centered on molecule 1 (`cgcent`/`fgcent mol 1`). Monovalent ions use `ion charge -1.0` (radius `1.815` Å) and `ion charge 1.0` (radius `1.875` Å) at concentration `ionicStrength` (omitted when `ionicStrength === 0`).

Exposed APBS parameters (all sent in `solver` and written into the `.in` file):

| UI control | JSON field | Default / bounds | `.in` directive / behavior |
| --- | --- | --- | --- |
| Grid points | `solver.dime` | `65, 65, 65`; integers `9..513` each, subject to voxel cap | `dime nx ny nz` |
| Protein dielectric | `solver.pdie` | `2`, `> 0` | `pdie` |
| Solvent dielectric | `solver.sdie` | `78.54` (water at ~298 K), `> 0` | `sdie` |
| Ionic strength (M) | `solver.ionicStrength` | `0.15` M (physiological saline), `0`–`10` | `ion ... conc <I>` lines |
| Temperature (K) | `solver.temperature` | `298.15` K, `> 0` | `temp` (and thermal scale `kT/e` unit) |
| Fine grid length | `solver.fglen` | optional `x, y, z` in Å; blank = auto from molecular bounding box | `fglen fx fy fz` (with `mg-auto`) |
| Coarse grid length | `solver.cglen` | optional `x, y, z` in Å; blank = auto | `cglen cx cy cz` (with `mg-auto`) |

Fixed solver parameters sent by the UI: `method: 'mg-auto'`, `bcfl: 'sdh'`, `srad: 1.4`. The UI intentionally does **not** expose `mg-manual`, `glen`/`spacing`, `bcfl` alternatives, `srad`, probe/surface type switches, or controls the backend would reject as inert under `mg-auto`. Every exposed numeric/text parameter is validated client-side and backend-side and genuinely changes the `.in` file and `cacheKey`.

### Step 3 — OpenDX `.dx` output, units and coordinate frame

- **Potential units**: APBS 3.5.0 OpenDX output represents potential in **`kT/e`** (thermal voltage units `k_B T / e`, dimensionless electrostatic potential energy per unit elementary charge at the solve temperature). The `.dx` comment header carries `# POTENTIAL (kT/e)` and normally omits `attribute "units"`, in which case both Python `dxgrid.py` and TypeScript `parseDxGrid` default `units` to `'kT/e'`. If an explicit `attribute "units"` header is present, only `'kT/e'`/`'kBT/e'` or the alias `'e/kT'` are accepted and canonicalized to `'kT/e'`; unsupported labels (e.g. mV or kcal/mol) are **rejected** rather than converted silently.
  - MolStudio **never** relabels values as `mV` or `kcal/mol`. To convert `kT/e` to mV at temperature `T`, multiply by `k_B T / e ≈ 0.25652 T/298.15 V` (≈ `25.693 mV` at 298.15 K); the UI and legend display native `kT/e` only.
- **Length units**: APBS 3.5.0 writes `.dx` `origin` and `delta` vectors in **Ångströms**, matching Mol* source coordinates, so `lengthUnits: 'angstrom'` is used for APBS output. `parseDxGrid` also supports `lengthUnits: 'bohr'` for external Bohr grids, converting origin and spacing vectors by `BOHR_TO_ANGSTROM = 0.529177210903`. All `ElectrostaticGridV1.origin` and `spacing` fields are in **Å**.
- **Grid geometry and ordering**: `origin` is grid node `(0,0,0)` in Å, `spacing` is the positive diagonal spacing `[dx, dy, dz]` in Å, `dimensions` is `[nx, ny, nz]`. Off-diagonal (non-axis-aligned) `delta` vectors are rejected explicitly because `ElectrostaticGridV1` stores diagonal `spacing` only. Flattened `values` follow OpenDX order **`(i * ny + j) * nz + k` (`z` fastest, then `y`, then `x`)**, with `values.length === nx * ny * nz` and every value finite.
- **Surface vertex sampling**: Mol* color theme `'ms-electrostatics'` uses Mol* `ColorTheme` granularity `'vertex'` with `preferSmoothing: false` and representation `smoothColors: { name: 'off', params: {} }`. At each local mesh vertex `(x, y, z)` in the PDB Å frame it evaluates **trilinear interpolation** over the 8 adjacent grid nodes and maps through the symmetric diverging palette. Vertices outside the grid box are clamped to the nearest grid boundary node (`sampleClamped`, `outside: 'clamp'`) — the external-import banner warns when grid coverage of the structure bounding box is `< 95%`.

### `ElectrostaticGridV1` schema (formatVersion 1)

```ts
interface ElectrostaticGridV1 {
  formatVersion: 1;
  origin: [number, number, number];      // Angstrom
  spacing: [number, number, number];     // positive finite Angstrom steps
  dimensions: [number, number, number];  // positive integers (9..513 from service)
  units: string;                         // canonical 'kT/e'
  values: Float32Array | number[];       // length === nx*ny*nz, all finite
  structureFingerprint: string;          // 'sha256:<hex of input PDB bytes>'
  prepParams: Record<string, string | number | boolean>;
  solver: { name: 'APBS'; version: string; parameters: Record<string, unknown> };
  createdAt: string;                     // ISO timestamp
  cacheKey: string;                      // 64-char lowercase sha256 hex
  provenance?: Record<string, unknown>;  // pdb2pqrVersion, argv, apbsInput, hashes, stats...
}
```

`validateElectrostaticGrid(raw, expectedFingerprint?)` enforces every field above and rejects `NaN`/`Infinity` values, zero/negative/NaN spacing, mismatched `values.length`, wrong `formatVersion`, empty `units`, missing solver/prep metadata, or a fingerprint mismatch with `ElectrostaticGridError`. The grid array is kept **only in memory**, never inside Mol* theme params or scene JSON.

---

## 3. Legend polarity and range (AC2)

The legend (`electrostatics-legend`) always shows the current `units` (`kT/e`), symmetric displayed range `[-R, +R]` with ticks `-R`, `0`, `+R`, midpoint neutrality, and an explicit polarity line matching the selected palette:

| Palette ID | Menu label / mapping | Negative end (`-R`) | Midpoint (`0 kT/e`) | Positive end (`+R`) |
| --- | --- | --- | --- | --- |
| `red-white-blue` (**default**) | "Red – White – Blue (negative red, positive blue)" — legend text: **"Red = negative potential"** and **"Blue = positive potential"** | ColorBrewer RdBu dark red `rgb(178, 24, 43)` | White `rgb(255, 255, 255)` (neutral) | ColorBrewer RdBu dark blue `rgb(33, 102, 172)` |
| `blue-white-red` | "Blue – White – Red (negative blue, positive red)" — legend text: **"Blue = negative potential"** and **"Red = positive potential"** | Blue `rgb(33, 102, 172)` | White `rgb(255, 255, 255)` (neutral) | Red `rgb(178, 24, 43)` |

In physical terms for the default palette, **negatively charged atoms/regions (negative electrostatic potential) appear red** (attractive to positive charges/cations) and **positively charged regions (positive electrostatic potential) appear blue**. Piecewise-linear RGB interpolation runs from white at exact `0` to each endpoint at `±R`; values beyond `±R` clamp to the endpoint colors.

- **Auto range**: `R = max(|grid min|, |grid max|)` computed from the solved grid (so the colorbar is symmetric about 0).
- **Manual range**: user enters `R > 0` in `kT/e` to inspect finer variations around neutral potential.
- **Zero solver calls on display changes**: changing palette, range mode, manual `R`, or the **Show legend** toggle only recolors the already-attached Mol* surface theme — it never resubmits a solver job.

---

## 4. Provenance, cache, staleness, cancellation and scenes

### Provenance shown in the UI (AC3)

For a solver-calculated result, the legend provenance block and collapsible details show:

- Solver and versions: `APBS <version>` and `PDB2PQR <version>` (from the grid `solver.version` and provenance).
- Prep assumptions: `forcefield`, `pH`, `drop water` (plus full `prepParams` JSON including `titrationStateMethod`).
- Key APBS parameters: `pdie`, `sdie`, `ionicStrength` (M) summary plus full `solver.parameters` JSON (`dime`, `temperature`, `fglen`/`cglen`, `method`, `bcfl`, `srad`).
- Full generated APBS input `.in` text and `apbsArgv`, plus `pdb2pqrArgv`, `inputSha256` and target structure fingerprint. Exported/shared grids carry the same `ElectrostaticGridV1` metadata fields; the panel itself does not add a separate grid export file button.

### Fingerprints and `cacheKey`

- **`structureFingerprint`**: `'sha256:' + sha256Hex(pdbText)` of the exact PDB text submitted to the service — the loaded source PDB bytes (or coordinate-transformed PDB after Superpose; mmCIF is converted to PDB via `toPdbText` and its hash labeled accordingly).
- **`cacheKey`**: deterministic hash (identical formula in Python `cachekey.py` and TypeScript `computeElectrostaticCacheKey`):

  ```text
  sha256Hex(
    structureFingerprint
    + canonicalJson(prepParams)
    + 'APBS'
    + solverVersion
    + canonicalJson(solverParameters)   // resolved fglen/cglen included on backend
    + '1'                               // formatVersion
  )
  ```

  (`canonicalJson` serializes objects with recursively sorted keys and compact separators.)

- **Frontend memory caches** (module-level, never persisted to disk):
  - Grid LRU `electrostaticGridStore` holds at most **4** prepared grids (`MAX_ELECTROSTATIC_GRIDS = 4`).
  - Request cache `electrostaticRequestCache` holds at most **4** completed `(structureFingerprint, prepParams, solverParameters, solverVersion)` request keys mapping to cached grid entries.
  - Repeating **Calculate/Recalculate** with an unchanged structure fingerprint and unchanged prep/solver parameters (and unchanged APBS version) reuses the cached validated grid: **zero new `POST /jobs` requests**. Changing any prep/solver parameter or editing the structure changes the request key and computes fresh.

### Staleness (AC4)

Two distinct stale mechanisms are enforced:

1. **Prep/solver parameter drift**: editing any prep or APBS parameter after applying a result shows `es-stale`: *"Structure or parameters changed — Recalculate"*. Old coloring is only allowed to remain labeled as previous parameters until recalculated; parameter edits never auto-trigger solver runs.
2. **Structure identity / coordinate change**: a store subscription checks `(objectId, revision, atomCount)` and current `structureFingerprint` against `applied.structureFingerprint`. If the target object is edited, mutated, superposed, replaced, or deleted (`revision` or content hash changed), the ES theme is **detached immediately** from the surface (`clearTheme`), `themeAttached` becomes `false`, `es-stale` instructs the user to **Recalculate**, and the surface reverts to domain colors. The check also runs **immediately when the panel mounts**, so deletions that happen while the Electrostatics panel is closed are caught on reopen. No solver request is issued by staleness detection.

### Job lifecycle and cancel

- Status states: `idle` → `submitting` → `queued` / `running` (stage shown when reported) → `succeeded` / `failed` / `cancelled`. Errors render in a custom inline `role="alert"` box (`es-error`, never `window.alert`).
- **Cancel**: increments a monotonic `activeRunId` generation token, sends `POST /v1/electrostatics/jobs/{jobId}/cancel` to the service (which kills the PDB2PQR/APBS process group via `ProcessRegistry` and ignores late worker completion), and aborts all local HTTP fetches and poll sleeps through `AbortController`.
- **Late-response guard**: after submission, each poll, grid resolution and before attaching to the viewer, aborted or superseded runs exit early (`runId !== activeRunId` or `signal.aborted`) and never overwrite newer UI state or repaint the surface.

### Coexistence with domain colors and overpaint

Applying ES coloring updates the Mol* surface representation's `colorTheme` to `'ms-electrostatics'` and temporarily sets the surface representation's Mol* overpaint `layers` to `[]` so user PyMOL `color` overpaint (e.g. `color red` on a surface) does not hide the potential colors. It **never mutates domain `obj.colors`, `obj.repColors`, or selection state**. **Clear** removes the ES theme state, rebuilds the surface representation from current domain projection (restoring prior domain `colorTheme` and overpaint layers, and hiding auto-shown surfaces if ES turned them on), and resets `applied` to `null`. If the structure changes while `applied` is still present, `session.ts` projection sync re-applies or detaches ES coloring consistently with the stored ES state.

### Scene / project persistence

Scene JSON and project JSON **do not serialize electrostatic grids, solver tokens, or panel parameter state**. The only persistent browser storage is `localStorage` key `molstudio.electrostatics.solverUrl` (the configured Solver URL; bearer token is in-memory only).

When recalling a scene in the same browser session:

- `StudioSession` emits an electrostatics scene-recall event. If an in-memory `applied` grid is still present in the 4-entry LRU and its `structureFingerprint` matches the recalled structure, the cached grid is re-applied with its previous palette and `rangeR`.
- Otherwise the ES theme is cleared and the panel marks `es-stale` with *"Cached potential grid not available or structure changed — Recalculate"*.
- Scene recall **never** submits a solver job automatically.

---

## 5. External OpenDX `.dx` import

Users who ran APBS elsewhere can import a real `.dx` file with **Import .dx** even while the solver service is unreachable or missing (`AC6` prerequisite state does not block `.dx` import):

1. The file is parsed locally with `parseDxGrid(..., { lengthUnits: 'angstrom', ... })` — grids whose origin/delta are in Bohr must be converted to Å before import or via the parser's `bohr` option programmatically; the file picker labels the expected length frame as Ångström. Units must be `kT/e` (or an accepted `kT/e` alias header). Malformed grids (NaN/Infinity, bad dimensions, non-diagonal delta, unsupported units) are rejected with `INVALID_GRID` and never applied.
2. A confirmation banner (`es-dx-banner`) displays file name, origin, dimensions, spacing, bounding-box overlap with the target structure, and the target structure fingerprint. **Apply grid** is disabled until the user checks *"Grid matches loaded structure"*.
3. On apply, the grid is re-validated against the **current** target `structureFingerprint` at apply time (rejecting if the target changed between staging and confirmation) and colored with the same `'ms-electrostatics'` theme.
4. Provenance is explicitly labeled **`External OpenDX grid (user-imported)`** (`data-source-kind="external-dx"`), `apbsVersion`/`pdb2pqrVersion` are shown as `null` in applied metadata rather than invented, and the legend notes that solver/protonation provenance is not asserted for imported grids. External imports are never counted as AC1 solver runs.

---

## 6. Reference fixture and tests (AC5)

- **Committed fixture**: `services/electrostatics/fixtures/` contains `1crn.pdb` (crambin, 327 heavy atoms in source PDB; small standard protein with no non-standard ligands), `pot.dx.gz` (real APBS 3.5.0 OpenDX output) and `reference_apbs.json` (provenance: exact `apbsVersion: "3.5.0"`, `pdb2pqrVersion: "3.8.0"`, platform, `pdb2pqrArgv`, `apbsArgv`, full `apbsInput`, input/dx sha256, `cacheKey`, grid dimensions/origin/spacing/statistics, 16 surface/probe points plus 8 grid-node `nodeProbes` values, and documented numeric tolerances).
- **Reference tolerance rationale**: `abs = 0.001 kT/e`, `rel = 0.01` (1%) for fresh APBS runs, absorbing cross-runner BLAS/OpenMP floating-point reduction differences while remaining far tighter than physical parameter changes; cross-language trilinear interpolation on the *same* `.dx` file is verified to `crossLanguageAbs = 1e-5 kT/e` (APBS writes `%.6e`, 7 significant digits).
- **CI verification** (`.github/workflows/electrostatics.yml`, job `Real PDB2PQR + APBS reference (linux-64)`):
  - Installs `apbs=3.5.0` and `pdb2pqr=3.8.0` via micromamba on `ubuntu-24.04`.
  - Runs Python unit tests and `ES_REQUIRE_SOLVER=1 python -m unittest -v test_reference` (real solver numerical comparison — fails if solver missing, never skips).
  - Runs TS domain/unit Vitest tests (`npx vitest run src/tests/unit/electrostatics*.test.ts --maxWorkers=2`).
  - Starts the real FastAPI service on `127.0.0.1:8795` and runs `tests/e2e/electrostatics-real-solver.spec.ts` (`ES_E2E_REAL_SOLVER=1`, real Chromium + Vite on `8797`), asserting exact versions, exact `cacheKey`, Mol* theme state, non-degenerate color spread, all 24 reference probes on a fresh `.dx` download, and clean restore on **Clear**.
- **Mode 1 local E2E** (`tests/e2e/electrostatics-surface.spec.ts`): self-contained HTTP stub on port 8795 serving the committed real APBS `.dx` fixture to exercise browser cache/recolor/cancel/stale/AC6/external-import contracts without local APBS binaries. Mode 2 registers **zero** tests unless `ES_E2E_REAL_SOLVER=1` is set.

---

## 7. Limitations and scientific scope

- **Standard residues and forcefields**: PDB2PQR with `AMBER`/`CHARMM`/`PARSE` handles standard amino acids and nucleic acids with its built-in forcefield templates. Non-standard ligands, cofactors, unusual modified residues (unless forcefield-supported), or metals without parameters may be rejected or fail in PDB2PQR/APBS; the service reports the failure as a structured error (`code` + `message`) and MolStudio shows `es-error` — no fallback potential is rendered.
- **Coordinate frame**: coloring requires the structure to be in its asymmetric-unit frame (Mol* `unit.conformation.operator` must be identity; symmetry-expanded mates are not supported by the coordinate check). PDB coordinates are Å and match the APBS grid origin/spacing frame after Angstrom conversion. Structures superposed with rigid-body transforms are exported in their transformed coordinates so grid and surface share the same frame.
- **Orthogonal grids only**: off-diagonal `delta` (rotated grids) are rejected. Surface vertices outside the grid box are clamped to box edges, so users should ensure `fglen`/`cglen` cover the full region of interest (or use auto box lengths).
- **Linearized PB (`lpbe`) with fixed ion model**: single Debye–Hückel boundary conditions (`bcfl sdh`), monovalent 1:1 salt with fixed ion radii (`1.875` Å cation, `1.815` Å anion), `mg-auto` multigrid method. `kT/e` is thermal voltage unit, temperature-dependent (`temp` directive also scales `kT`); comparison of grids solved at different temperatures should account for that.
- **Compute resources**: `dime` components are bounded to `9..513` and total voxels to `ES_MAX_GRID_VOXELS` (default 4M, hard cap 64M) so a dense grid cannot OOM the host. PDB2PQR + APBS typically takes tens of seconds for small proteins (e.g. 1crn on a 49³ grid) and minutes for large proteins/grids; cancellation terminates running subprocesses.
- **Not binding free energy**: the displayed surface is the **electrostatic potential** of the prepared molecule alone (`kT/e`), not an interaction free energy, pKa prediction, binding affinity, or an exact point charge density at atomic nuclei. It should be interpreted qualitatively (charge complementarity, electrostatic patches) alongside the documented forcefield, pH and ionic strength assumptions.
