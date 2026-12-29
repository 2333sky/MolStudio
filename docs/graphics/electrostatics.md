# Electrostatic Potential Surface (APBS + PDB2PQR)

`Refs #22` (Phase 4 / PR-E4). MolStudio colors molecular surface mesh **vertices** with an electrostatic potential grid computed by the open-source Poisson–Boltzmann solver **APBS 3.5.0** on a chemically prepared structure from **PDB2PQR 3.8.0**, or with a user-imported ASCII OpenDX `.dx` grid.

> MolStudio never substitutes per-atom partial charges, Coulomb approximations, random grids, or any other fabricated field for an electrostatic potential surface. If the solver service is missing, unreachable, or reports `available: false`, the panel enters an explicit prerequisite state and leaves surface colors untouched.

---

## 1. Architecture and service boundary

- **Own service, no MolBridge, no TMol dependency**: computation runs in `services/electrostatics/`, an independent FastAPI service. It does not import TMol or `torch`, never connects to MolBridge, and never runs Python or numerical PDE solvers inside the browser main thread.
- **Pinned solver versions**:
  - `apbs=3.5.0` (conda-forge binary `apbs`, overridable with `ES_APBS_BIN`) — BSD 3-Clause license.
  - `pdb2pqr==3.8.0` (binary/PyPI `pdb2pqr`, overridable with `ES_PDB2PQR_BIN`) — BSD 3-Clause ("New BSD") license.
- **Execution and safety on the backend**:
  - `pdb2pqr` and `apbs` are executed via `subprocess.Popen` / `subprocess.run` with **argv arrays and `shell=False`** (child processes start in their own session via `start_new_session=True` so timeout/cancel can terminate the whole process group) — user values never reach a shell string.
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

The frontend defaults to Solver URL `http://127.0.0.1:8795` (`DEFAULT_SOLVER_URL`), editable in **Solver settings**. See `services/electrostatics/README.md` for standalone pip setup (`requirements.txt` installs `pdb2pqr==3.8.0` via pip but still requires the `apbs=3.5.0` C binary from conda or the OS package manager).

#### Service environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `ES_CORS_ORIGINS` | `http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173,http://127.0.0.1:4173` | Comma-separated browser origins allowed by CORS. **Add your deployed frontend origin** (e.g. `https://<user>.github.io` and any PR preview origin) if the browser origin differs from localhost defaults. |
| `ES_TOKEN` | unset (auth disabled) | Optional shared secret. When set, every non-`/health`/`/healthz` request must send `Authorization: Bearer <token>`. Enter the token in **Solver settings → Bearer token** (kept in Zustand memory only, never written to `localStorage` or scene/project JSON). |
| `ES_APBS_BIN`, `ES_PDB2PQR_BIN` | `apbs`, `pdb2pqr` | Executable name on `PATH` or absolute path. |
| `ES_MAX_ATOMS` | `100000` (hard upper bound `5000000`) | Maximum input heavy+H atom count. |
| `ES_MAX_STRUCTURE_BYTES` | `5000000` | Maximum uploaded PDB byte size. |
| `ES_MAX_GRID_VOXELS` | `4000000` (hard ceiling `64,000,000`) | Maximum `nx * ny * nz` voxels accepted per job. |
| `ES_TIMEOUT_SECONDS` | `180` (`1..3600`) | Wall-clock timeout for the PDB2PQR + APBS pipeline; child process groups are killed on timeout or cancel. |
| `ES_MAX_CACHED_JOBS` | `32` (`1..512`) | Server-side retained job entry-count bound for the strict LRU window. Enforced together with `ES_MAX_CACHE_BYTES` at submit admission and again under `self._lock` at every job terminal transition (`queued`/`running` jobs are never evicted). |
| `ES_MAX_CACHE_BYTES` | `268435456` (256 MiB; env range `1 MiB..64 GiB`) | Server-side retained terminal-job payload byte budget (sum of `_values_f32` bytes plus retained `_dx` UTF-8 bytes). Reported with `maxCachedJobs` in `/capabilities` `limits.maxCacheBytes`. |

**Server cache & memory budget**: retention is bounded by both `ES_MAX_CACHED_JOBS` and `ES_MAX_CACHE_BYTES`
(strict LRU by `finishedAt`/`createdAt` over terminal jobs only; `queued`/`running` are exempt). Eviction runs
both at `POST /jobs` admission (`_evict_locked()`) and **under `self._lock` at every terminal transition**
(`_execute` early-cancel and `succeeded`/`failed`/`cancelled` paths, `_mark_cancelled`, and `cancel()`),
atomically with the status write so a poller observing `succeeded` already sees that transition's eviction pass
completed. Terminal-transition passes call `_evict_locked(protect_job_id=job_id)` so the job that just
transitioned is excluded from its own eviction pass (always immediately fetchable once observed), while all
other terminal jobs are evicted oldest-first until `len(_jobs) <= max_cached_jobs` and retained payload bytes
`<= max_cache_bytes` (or no remaining evictable terminal candidates remain). Consequently concurrently finishing jobs
cannot accumulate unboundedly past the byte budget between admissions: active `queued`/`running` payloads and
at most the currently protected just-finished payload can exceed `ES_MAX_CACHE_BYTES` transiently (and a single
job larger than `ES_MAX_CACHE_BYTES` is evicted by a later pass once it is no longer protected). Successful jobs
that have `values.f32` retain **only** grid metadata + `_values_f32` in memory (not the ASCII OpenDX text); `/dx` is
rendered on demand from `_values_f32` + `grid` metadata (`%.9g` values / `%.17g` origin & spacing for exact
round-trip), falling back to a retained raw `_dx` string only when `values.f32` is unavailable. Eviction drops
the whole job entry, after which `/jobs/{id}`, `/values.f32` and `/dx` all return **HTTP 404 `job_not_found`**.
Transient per-job working memory during solve (Python `values` list before `float32` packing, APBS child RSS)
and per-request `/dx` text construction are outside the retained-cache budget — see
`services/electrostatics/README.md` ("Cache retention and memory budget").

### Panel layout, Solver settings modal and AC6 prerequisite states

The Electrostatics rail panel is a `ToolPanel` (`title="Electrostatics"`, rendered as `<section role="dialog" aria-label="Electrostatics panel">` — so tests asserting a closed modal must use `getByRole('dialog', { name: 'APBS solver settings' })` rather than a bare `getByRole('dialog')`).

- **Panel solver status line**: `.es-solver-status-line` shows a `.es-solver-dot[data-status]` indicator plus `solverStatusMessage` (or `Solver status: <status>`).
- **Solver settings modal** (`Modal` portal, `title="APBS solver settings"`, `role="dialog" aria-label="APBS solver settings"`): opened by `es-open-solver-settings` (**Solver settings**) and closed via the Modal close button (`aria-label="Close dialog"`), backdrop/Escape handling. It contains:
  - `es-solver-url` (`TextInput`, Solver URL; `setSolverUrl` writes `localStorage['molstudio.electrostatics.solverUrl']` via `persistSolverUrl` and resets connection status to `idle`).
  - `es-solver-token` (`TextInput` `type="password"`, label `"Bearer token (only if ES_TOKEN enabled)"`; memory-only `solverToken`).
  - `es-check-solver` (**Check solver**, label `"Checking solver…"` while `solverStatus === 'checking'`).
  - `es-solver-status` (`role="status"`, `data-status`).
- **Automatic capability checks**: `GET /capabilities` runs on panel mount and whenever `solverUrl` or `solverToken` changes (debounced 200 ms via `scheduleElectrostaticsSolverAutoCheck`), and on demand via **Check solver**. If an explicit `checkElectrostaticsSolver` already started during the debounce window, the pending auto-check is skipped (tracked by monotonic `capCheckSeq`) so overlapping probes are never issued. Conversely, a 503 `SolverUnavailableError` during `runElectrostaticsCalculation` increments `capCheckSeq` before writing `solverStatus: 'unavailable'`, so an older in-flight `/capabilities` probe resolving afterwards cannot flip `solverStatus` back to `'available'` while `jobError.code` is `solver_unavailable`.
- **Actions row**: `es-calculate` (**Calculate**, or **Recalculate** once `applied` exists), `es-cancel` (**Cancel**), `es-clear` (**Clear**). Job progress is reported in `es-job-status` (`data-status`); job errors render in `es-error` (`role="alert"`, `data-code`, never `window.alert`).

**Solver unavailable vs. server unreachable (AC6)**:

- **`capabilities.available === false` or HTTP 503 `solver_unavailable`**: the FastAPI service is running, but `apbs` and/or `pdb2pqr` binaries are missing (or failed version probing). The response lists `missing` binaries and human-readable `reasons`; the panel shows `es-prerequisite` (`role="status"`, headed *"Electrostatic potential prerequisites missing"*) with `Missing: ...` and `reasons` list items, and disables **Calculate**.
- **Server unreachable** (connection refused, DNS failure, CORS block, or fetch network error): `solverStatus === 'unreachable'`; `es-prerequisite` is headed *"Electrostatics solver is unreachable"* and **Calculate** is disabled.
- In both states surface colors are **not** changed to an electrostatics colormap and zero job `POST`s are made. Users can still import a real `.dx` file computed elsewhere (Section 5).

**GitHub Pages static demo**: GitHub Pages serves static frontend assets only and cannot execute Python or APBS. The static demo therefore shows the AC6 prerequisite banner unless you self-host the service above, enable CORS for the Pages origin via `ES_CORS_ORIGINS`, and point **Solver settings → Solver URL** (and Bearer token if configured) at your running service. HTTPS Pages sites calling an `http://` solver require a mixed-content-safe HTTPS endpoint or a local browser context that permits it.

---

## 2. Scientific pipeline, exposed parameters and grid format

### Step 1 — PDB2PQR chemical preparation

MolStudio exports the target structure's PDB text (`getElectrostaticsStructureForObject`: `viewerSourceFor(obj).sourceText` when format is PDB — including superposed coordinate rewrites — or `toPdbText(obj.atoms)` for mmCIF sources, `format: 'pdb'`) and sends it to `POST /v1/electrostatics/jobs` together with `structureFingerprint`.

PDB2PQR performs the chemical preparation — **not** MolStudio's client-side `h_add` tool. `solver.py` builds the exact argv:

```text
pdb2pqr <input.pdb> <output.pqr> --ff <FORCEFIELD> --titration-state-method propka --with-ph <pH> --log-level INFO [--drop-water]
```

(`--ff` is passed as two argv elements with an uppercase forcefield token such as `AMBER`; `--titration-state-method propka` and `--with-ph <ph>` are always passed explicitly so pH actually drives titration states.)

- **Re-protonation / hydrogen addition**: PDB2PQR adds hydrogens and assigns protonation states according to `ph`. Hydrogens previously added in the browser by `h_add` (or present in the input PDB) are **not reused as authoritative protonation state**.
- **Forcefield charges and radii**: partial charges and atom radii come from `AMBER` (default), `CHARMM`, or `PARSE`.
- **`dropWater`** (default `true`): appends `--drop-water`, removing HETATM `HOH` waters. When `false`, waters are retained.

Exposed preparation controls (all sent in `prep` and included in `cacheKey`):

| UI control (testid) | Control kind | JSON field | Default / allowed | Effect |
| --- | --- | --- | --- | --- |
| Forcefield (`es-forcefield`) | `Selector` (combobox) | `prep.forcefield` | `AMBER` (default), `CHARMM`, `PARSE` | `--ff <FORCEFIELD>` |
| pH (`es-ph`) | `NumberInput` (`role="spinbutton"`, Enter/blur commit) | `prep.ph` | `7.0` (`0`–`14`) | `--with-ph <ph>` with PROPKA |
| Drop water (`es-drop-water`) | `Switch` (label `"Drop water (PDB2PQR --drop-water)"`) | `prep.dropWater` | `true` | `--drop-water` flag |

Fixed prep parameter: `titrationStateMethod: 'propka'` (the only method accepted by the backend model).

**PDB2PQR atom-retention summary (`grid.provenance.prepSummary`)**: `solver.py` `collect_prep_summary` records `inputAtomCount` / `pqrAtomCount` (total ATOM/HETATM lines including hydrogens), `inputHeavyAtomCount` / `pqrHeavyAtomCount` (hydrogen-free ATOM/HETATM lines), `droppedAtomCount`, `atomRetentionVerified`, and up to 10 unique `warn` log lines (`warnings`, ≤300 chars each). Heavy-atom retention matches per residue identity `(chain, resSeq, icode)` (resname excluded, so `HIS` → `HID` protonation renames match; unclaimed `(resSeq, icode)` fallback only when chain changed) and canonical heavy atom names (`OT1`/`O1` → `O`, `OT2`/`O2` → `OXT`, hydrogens excluded). When retention cannot be reliably verified (missing files/zero heavy atoms, ambiguous residue candidates at the same `(resSeq, icode)`, simultaneous unmatched input-only and PQR-only atom names on a matched residue, or matched fraction `< 50%`), `atomRetentionVerified` is `false` and `droppedAtomCount` is `null` — never a raw `input - pqr` guess.

### Step 2 — APBS Poisson–Boltzmann solve

The backend converts PQR to APBS `mol pqr` and writes a `mg-auto` `.in` file with `lpbe` (linearized PB), `bcfl sdh`, `srfm smol`, `chgm spl2`, `sdens 0.1`, `swin 0.3`, `srad 1.4`, `temp <temperature>`, centered on molecule 1, plus `write pot dx`. For `ionicStrength > 0` it writes two lines (omitted entirely when `ionicStrength === 0`):

```text
ion charge -1.0 conc <I> radius 1.815
ion charge 1.0 conc <I> radius 1.875
```

Exposed APBS parameters (all sent in `solver` and written into the `.in` file):

| UI control (testid) | JSON field | Default / bounds | `.in` directive / behavior |
| --- | --- | --- | --- |
| Grid points `es-dime-x` / `es-dime-y` / `es-dime-z` | `solver.dime` | `65, 65, 65` (`dimeText: '65, 65, 65'`); `NumberInput` integers `9..513`, subject to voxel cap | `dime nx ny nz` |
| Protein dielectric (`es-pdie`) | `solver.pdie` | `2`, `> 0` | `pdie` |
| Solvent dielectric (`es-sdie`) | `solver.sdie` | `78.54`, `> 0` | `sdie` |
| Ionic strength (`es-ionic-strength`) | `solver.ionicStrength` | `0.15` M, `0`–`10` | `ion ... conc <I>` lines when `> 0` |
| Temperature (`es-temperature`) | `solver.temperature` | `298.15` K, `> 0` | `temp` (thermal scale of `kT/e`) |
| `es-fglen-x/y/z` (inside `es-advanced-box`) | `solver.fglen` | optional integers `>= 1` Å (`min: 1`, `hasClear`, `placeholder="auto"`); blank = auto resolved server-side | `fglen fx fy fz` (and `glen` derived under `mg-auto`) |
| `es-cglen-x/y/z` (inside `es-advanced-box`) | `solver.cglen` | same, optional | `cglen cx cy cz` |

`fglen`/`cglen` live inside a closed-by-default `Collapsible` `data-testid="es-advanced-box"` with trigger text `"Fine / coarse grid box lengths (optional, Å)"` (`defaultIsOpen={false}`; children remain mounted in the DOM when collapsed). Store defaults: `fglenText: ''`, `cglenText: ''`.

Fixed solver parameters sent by the UI: `method: 'mg-auto'`, `bcfl: 'sdh'`, `srad: 1.4`. The UI intentionally does **not** expose `mg-manual`, `glen`/`spacing`, `bcfl` alternatives, `srad`, or probe/surface type switches in this panel. Every exposed parameter is validated client-side and backend-side and changes `.in` bytes and `cacheKey`.

### Display controls and mutual exclusion with hydrophobicity

Under *Surface display* (`ElectrostaticsPanel.tsx`):

- `es-palette` (`Selector`): `red-white-blue` (`"Red – White – Blue (negative red, positive blue)"`, default) or `blue-white-red` (`"Blue – White – Red (negative blue, positive red)"`).
- `es-range-mode` (`Selector`): store default `'auto'` — options `manual` (`"Manual ±R (default ±5)"`) and `auto` (`"Auto (symmetric surface range)"`).
- `es-manual-r` (`NumberInput`, label ``Manual R (${manualR} kT/e)``): store default `manualR: 5`, `min: 0.1`, `step: 0.5`, **disabled** unless `rangeMode === 'manual'`.
- `es-show-legend` (`Switch`, label `"Show legend"`): updates `s.showLegend` and calls `session.setElectrostaticsSurfaceLegendVisible(show)` (non-undoable) to update `domain.surfaceColoring.showLegend`.

Only **one** domain `surfaceColoring` can be active at a time (`DomainState.surfaceColoring`, default `{ kind: 'none' }`). Electrostatics and hydrophobicity are mutually exclusive: enabling one replaces the other's `surfaceColoring` (unpinning the previous grid's memory pin). If `s.applied` exists in the panel store while `domain.surfaceColoring.kind !== 'electrostatics'`, the panel notes that an active hydrophobicity coloring is shown instead. Panel `s.applied` metadata by itself is not proof that ES colors are on the surface; `SurfaceColorKey` and the Mol* adapter both follow domain `surfaceColoring`.

### Step 3 — OpenDX `.dx` output, units and coordinate frame

- **Potential units**: APBS 3.5.0 OpenDX output represents potential in **`kT/e`** (thermal voltage units `k_B T / e` at the solve temperature). The `.dx` header normally omits `attribute "units"`, in which case `parseDxGrid` defaults `units` to `DEFAULT_DX_UNITS = 'kT/e'`. If `attribute "units"` is present, only `'kT/e'`/`'kBT/e'` or the alias `'e/kT'` are accepted and canonicalized to `'kT/e'`; other labels (e.g. mV or kcal/mol) are **rejected** with `INVALID_GRID` rather than silently converted.
  - MolStudio **never** relabels values as `mV` or `kcal/mol`. For reference only, `1 kT/e ≈ 25.6926 mV` at 298.15 K; the frontend has no mV conversion helper and both UI and legend display native `kT/e` only.
- **Length units**: APBS 3.5.0 writes `.dx` `origin` and `delta` in **Ångströms**, so `lengthUnits: 'angstrom'` (parser default, factor `1`) is used for both solver output and panel `.dx` import. `parseDxGrid` also accepts `lengthUnits: 'bohr'` programmatically, scaling `origin` and diagonal `spacing` by `BOHR_TO_ANGSTROM = 0.529177210903`. All `ElectrostaticGridV1.origin` and `spacing` fields are stored in **Å**.
- **Grid geometry and ordering**: `origin` is node `(0,0,0)` in Å, `spacing` is `[dx, dy, dz]` in Å (each strictly `> 0`), `dimensions` is `[nx, ny, nz]`. Off-diagonal `delta` entries with `|value| > 1e-6 * maxRawSpacing` are rejected because `ElectrostaticGridV1` stores axis-aligned `spacing` only. Flattened `values` follow **`(i * ny + j) * nz + k` (`z` fastest)**, with exact count `nx * ny * nz` and every value finite.
- **ASCII only**: `parseDxGrid` (`src/domain/electrostatics/dx.ts`) parses ASCII OpenDX (`type float` / `double`, `class gridpositions` + `origin` + three `delta` lines, and `data follows` or `field = ...` scalar blocks, CRLF normalized, `#` comments skipped). Binary `.dx` payloads and non-axis-aligned bases are rejected with `ElectrostaticGridError('INVALID_GRID', ...)`.

### Surface vertex sampling and the dedicated coloring representation

ES coloring does **not** overwrite the domain surface representation (`ms/proj/<id>/surface/rep`) or touch domain `masks.surface`, atom colors (`obj.colors`, `repColors`, `objectColors`), or `surface/overpaint`. Instead:

- `domain.surfaceColoring` has `kind: 'electrostatics'` with `fieldKey`, `objectIds`, `targetObjectId`, `paletteId`, `domain: [-R, +R]`, `offset` (`1.4` Å by default from `attachGridToViewer`), `surfaceType` (`'molecular-surface'` by default; preserved from a previous non-none `surfaceColoring` if present), `probeRadius` (`1.4` default), `opacity` (`1` default), `showLegend`, `structureFingerprint` (**source** structure fingerprint of the grid — `'unassigned'` for external OpenDX, never replaced by the target fingerprint), `targetFingerprint` (fingerprint of the target structure this grid is mapped onto; recorded separately), `sourceKind` (`'solver' | 'external-dx'`), and optional `jobId`/`solverUrl`.
- The Mol* adapter (`planSurfaceColoring` / `syncSurfaceColoring` in `src/engine/molstarAdapter.ts`) builds/updates a **separate** bundle surface representation at `ms/proj/<id>/surface-coloring/rep` (component `.../comp`, label ``${record.name} surface coloring``), keyed by `geometrySig` (surface type, probe radius, covered atom keys) and recolored in place via `updateColoringRepInPlace` when only `colorSig` (theme params, opacity, legend/surface extras) changes.
  - Covered atom keys come from `polymerKeysForRecord(record)` for ES: non-solvent atoms with `isPolymer !== false` (falling back to all non-solvent atoms only when an object has no polymer atoms), deduplicated after `stripDuplicateSuffix`.
  - `type` is `molecular-surface` (`probeRadius: coloring.probeRadius`, default `1.4`) or `gaussian-surface` (`radiusOffset = max(0, probeRadius - 1.4)`); `type.params.alpha = coloring.opacity`, `solidInterior: false`, `smoothColors: { name: 'off', params: {} }`, and current `clip` planes are synchronized.
- `colorTheme.name` is **`'ms-electrostatics'`** (`src/graphics/electrostatics/theme.ts`) with params `{ fieldKey, paletteId, domain: [-R, R], offset }` (`offset` default `1.4` Å) and default `fallbackColor = FALLBACK_POTENTIAL_COLOR = Color(0x9ca3af)` (`#9ca3af`). The theme uses `granularity: 'vertex'`, `preferSmoothing: false`, `legend: undefined`.
- At each local mesh vertex `loc.position` (when `isPositionLocation(loc)`), the sample point is **`p + n * offset`** along the surface normal `loc.normal` (when `offset !== 0 && loc.normal`), matching ChimeraX's default 1.4 Å outward offset so potential is read just outside the solvent-excluded surface rather than inside the vdW core. `entry.sample(x, y, z)` trilinearly interpolates the prepared grid.
- **Out-of-grid vertices are never clamped to grid edges**: `entry.sample` returns `NaN` for coordinates more than `TOL = 1e-3` Å outside the grid node extents (`origin` to `origin + (n-1)*spacing`); non-finite coordinates or a missing grid sampler also fail. Non-finite results map to neutral grey `#9ca3af` and increment `coverageState.outOfGrid`, which the viewport legend reports when `> 0`. (`sampleClamped` also exists on `PreparedGridSampler` and clamps fractionally to `[0, n-1]` with the same trilinear arithmetic as `sampleTrilinear(..., { outside: 'clamp' })`, but the surface color theme deliberately uses `sample`, not `sampleClamped`.)
- **Coordinate frame requirement**: `planSurfaceColoring` only applies `electrostatics` coloring to structures whose units all satisfy `unit.conformation.operator.isIdentity === true`. Non-identity symmetry/assembly transforms (or an empty bundle key set, missing `fieldKey`, or rep-params build failure) yield a non-`'ready'` `planSurfaceColoring` result and are excluded from `keep`, so any previously attached `surface-coloring` rep/comp for that object is removed by `syncSurfaceColoring` rather than left showing stale colors.

### `ElectrostaticGridV1` schema (formatVersion 1)

```ts
interface ElectrostaticGridV1 {
  formatVersion: 1;
  origin: [number, number, number];      // Angstrom
  spacing: [number, number, number];     // positive finite Angstrom steps
  dimensions: [number, number, number];  // positive integers (9..513 from service)
  units: string;                         // canonical 'kT/e'
  values: Float32Array | number[];       // length === nx*ny*nz, all finite
  structureFingerprint: string;          // 'sha256:<hex of input PDB text>'
  prepParams: Record<string, string | number | boolean>;
  solver: { name: 'APBS'; version: string; parameters: Record<string, unknown> };
  createdAt: string;                     // ISO timestamp
  cacheKey: string;                      // 64-char lowercase sha256 hex
  provenance?: Record<string, unknown>;  // pdb2pqrVersion, argv, apbsInput, prepSummary, gridStatistics...
}
```

`validateElectrostaticGrid(raw, expectedFingerprint?)` enforces every field above and rejects `NaN`/`Infinity` values, zero/negative/NaN spacing, mismatched `values.length`, wrong `formatVersion`, empty `units`, missing solver/prep metadata, or a fingerprint mismatch with `ElectrostaticGridError`. Multi-megabyte `values` arrays are **never** stored in Mol* `colorTheme.params` (only the string `fieldKey` is stored there) and never embedded in scene or project JSON.

---

## 3. Legend polarity, range and viewport color key (AC2)

The scientific color key lives **in the viewport tree**, not in the panel and not in a portal: `SurfaceColorKey` (`src/components/viewport/SurfaceColorKey.tsx`, mounted inside `.ms-viewport` in `Viewport.tsx` as a **sibling** of `#molstudio-viewport`). It is pointer-transparent, adapts text contrast to dark custom hex backgrounds (`hexLuminance < 0.45` adds `ms-surface-color-key--dark`), and returns `null` (DOM count 0, e.g. `expect(legend).toHaveCount(0)`) when `domain.surfaceColoring.kind === 'none'` or `showLegend === false`. Consequently screenshots cropped to `#molstudio-viewport` do **not** include the legend DOM overlay.

For `electrostatics` coloring, `SurfaceColorKey` renders `data-testid="electrostatics-legend"` (`role="group"`, `aria-label="Electrostatic potential color key"`) **only** while `coloring.fieldKey` resolves in `electrostaticGridStore` to a grid that passes `isEsGridValidForSurfaceColoring(grid, coloring)` and `gridCacheState` is neither `'restoring'` nor `'missing'` — when a grid is missing or failed recovery, the legend unmounts (DOM count 0) rather than showing a colorbar for absent values.

- Data attributes: `data-job-id`, `data-cache-key` (resolved from the in-memory grid when present), `data-units="kT/e"`, `data-range-r` (stringified effective `R` derived from `coloring.domain`), `data-palette` (`red-white-blue` or `blue-white-red`), `data-source-kind`, `data-theme-attached` (`'true'` when `esThemeAttached || Boolean(grid)`), `data-cache-state` (`useSurfaceGridStatusStore` state for `fieldKey`, default `'persisted'`), and `data-source-verified` (`'false'` when `sourceKind === 'external-dx'`, else `'true'`). `title` holds `Cache key: <cacheKey>` when the grid is in memory.
- Title row: `Electrostatic potential` with `electrostatics-legend-units` (`kT/e`).
- Colorbar swatch `electrostatics-legend-swatch` (`linear-gradient(to right, <neg> 0%, #ffffff 50%, <pos> 100%)`).
- Ticks `es-legend-min`, `es-legend-mid` (`0`), `es-legend-max` from `legendTickLabels(R)` (`-${fmt(R)}`, `0`, `+${fmt(R)}`; integers without decimals via `formatRangeLabel`, non-integers up to 3 decimals below 10 / 1 decimal at ≥10).
- Range row `electrostatics-legend-range`: `Range: −<R> to +<R> kT/e` (note the typographic minus `−` here, versus ASCII `-` in the min tick).
- Polarity row `electrostatics-legend-polarity`: `palettePolarityText(paletteId, R)`:
  - `red-white-blue`: `Red = negative potential (−<R> kT/e) · Blue = positive potential (+<R> kT/e)`
  - `blue-white-red`: `Blue = negative potential (−<R> kT/e) · Red = positive potential (+<R> kT/e)`
- Parameter summary `electrostatics-legend-params` (only non-null parts, joined by ` · `): `method: ...`, `dime: x, y, z`, `fglen: ...` / `cglen: ...` (when present), `pdie`, `sdie`, `temperature: <T> K`, `forcefield`, `pH` (merged from `esApplied.requestedSolver`/`grid.solver.parameters` and `esApplied.requestedPrep`/`grid.prepParams`).
- Provenance block `electrostatics-legend-provenance` (one child `div` per line):
  - Solver grids: `APBS <version>` (plus ` · PDB2PQR <version>` when known), then prep summary (`<forcefield> · pH <ph> · drop water yes|no`), and — when `grid.provenance.prepSummary` is present — `PDB2PQR heavy atoms: <dropped> dropped (verified; <pqrAtomCount>/<inputAtomCount> total atoms)` if `atomRetentionVerified !== false && typeof droppedAtomCount === 'number'`, otherwise `PDB2PQR atom retention unverified (<pqrAtomCount>/<inputAtomCount> total atoms)`, plus up to 3 `Warning: <w>` lines.
  - External grids: `External OpenDX grid (user-imported)` followed by `Source structure unverified (external OpenDX)`, and (when `esApplied.fileName` is set) `File: <fileName>`; `applied.apbsVersion` and `applied.pdb2pqrVersion` are `null` rather than invented.
- Coverage row `electrostatics-legend-coverage` — rendered **only** when `coverage.total > 0 && coverage.outOfGrid > 0` for the current `fieldKey`: `Outside grid (<rounded %>): neutral grey`.

| Palette ID | Selector option label | Negative end (`-R`) | Midpoint (`0 kT/e`) | Positive end (`+R`) |
| --- | --- | --- | --- | --- |
| `red-white-blue` (**default**) | `"Red – White – Blue (negative red, positive blue)"` | ColorBrewer RdBu dark red `rgb(178, 24, 43)` (`#b2182b`) | White `rgb(255, 255, 255)` (`#ffffff`) | ColorBrewer RdBu dark blue `rgb(33, 102, 172)` (`#2166ac`) |
| `blue-white-red` | `"Blue – White – Red (negative blue, positive red)"` | Blue `rgb(33, 102, 172)` (`#2166ac`) | White `rgb(255, 255, 255)` (`#ffffff`) | Red `rgb(178, 24, 43)` (`#b2182b`) |

Physically, with the default palette **negative electrostatic potential is red** (attractive to positive charges/cations) and **positive potential is blue**. Piecewise-linear RGB interpolation runs from exact white at `0` to each endpoint at `±R` (channel-rounded); values beyond `±R` clamp to endpoint colors. Invalid/non-finite potentials or a non-symmetric/invalid domain (`min >= 0` or `max <= 0`) return `FALLBACK_POTENTIAL_COLOR` (`#9ca3af`), never an invented ramp color.

### Auto vs manual range (exact rules)

`attachGridToViewer` computes `autoRangeR` once per applied grid via `autoRangeFromGrid(fieldKey, grid, runtime, targetObjectId)` (`controller.ts`):

- When `runtime.getSurfaceSamplePoints(targetObjectId)` returns points (`session.getSurfaceSamplePoints`: for each atom with `isPolymer && !isSolvent && !isHydrogen`, the 6 offsets `[x±3, y, z]`, `[x, y±3, z]`, `[x, y, z±3]` in Å), samples them with `sampler.sample` and takes `vals = |finite values|` sorted ascending. Let `q` be the 98th-percentile element (`index = min(len-1, floor(len*0.98))`) and `maxVal` the largest sample: `peak = max(q, min(maxVal, q * 1.5))` and `R = max(1, ceil(peak * 10) / 10)` (rounded up to 0.1 `kT/e`, at least `1`).
- If no finite surface-neighborhood samples exist, falls back to `max(1, |sampler.min|, |sampler.max|)` when a sampler is in memory, else `max|grid value|`, else `provenance.gridStatistics.absmax` (or `10`).
- `effectiveRangeR` is then `manualR > 0 ? manualR : 5` for `rangeMode === 'manual'`, and `autoRangeR > 0 ? autoRangeR : 5` for `rangeMode === 'auto'`.

**Zero solver calls on display changes**: changing palette, range mode, manual `R`, or **Show legend** only recolors the attached grid (non-undoable `recolorElectrostaticsSurfaceTheme` / `setElectrostaticsSurfaceLegendVisible`) — zero new `POST /jobs` requests (verified by Mode 1 E2E test `b`).

---

## 4. Provenance, persistence, cache, staleness, cancellation and scenes

### `structureFingerprint` and `cacheKey`

- **`structureFingerprint`**: `'sha256:' + sha256Hex(pdbText)` of the exact PDB text submitted to the service (source PDB bytes — rewritten for coordinates when `superpose` is active — or `toPdbText(obj.atoms)` for mmCIF sources).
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

### Where grids, parameters and tokens live (and do not live)

| Storage tier | What is stored | Key / capacity / lifetime |
| --- | --- | --- |
| Mol* `colorTheme.params` & domain `DomainState.surfaceColoring` | Lightweight JSON only: `kind`, `fieldKey` (opaque string), `objectIds`, `targetObjectId`, `paletteId`, `domain`, `offset`, `surfaceType`, `probeRadius`, `opacity`, `showLegend`, `structureFingerprint` (source), `targetFingerprint?` (target), `sourceKind`, `jobId?`, `solverUrl?` | Never holds grid `values`. Survives domain undo/redo for apply/clear and is captured into scene/project snapshots. |
| In-memory grid LRU `electrostaticGridStore` (`src/graphics/electrostatics/sampling.ts`) | `PreparedGridSampler` per grid (precomputed strides, origin, max extents, `min`/`max`/`absmax`, `sample`/`sampleClamped`) | `gridStorageKey(grid)` = `'esg:' + sha256Hex(canonicalJson({ cacheKey, dimensions, origin, spacing, structureFingerprint, valuesSha256 }))` where `valuesSha256` is `sha256Bytes` of the exact Float32 value bytes (full content digest, not just metadata). `MAX_ELECTROSTATIC_GRIDS = 4` **unpinned** entries plus any `pinned` entries (pinned entries are exempt from eviction; `attachGridToViewer` / `applyElectrostaticsSurfaceTheme` pin the active `fieldKey`). In `attachGridToViewer` pin ownership is **transactional**: it pins the candidate `fieldKey` before `await runtime.applyTheme` only as an LRU-eviction guard (recording `wasFieldPinned`), does **not** unpin the previous `applied.fieldKey` up front, and commits the unpin of `prevFieldKey` (and `persistEsGridCache`) only after `applyTheme` resolves **and** `isCurrent()` still holds; on `applyTheme` rejection or supersession it rolls back the candidate pin (unpinning only when `!wasFieldPinned`) and returns `null` / rethrows without unpinning the previous field. |
| In-memory request cache `electrostaticRequestCache` | Completed `(structureFingerprint, prepParams, solverParameters, solverVersion)` → validated grid lookup | At most **4** request keys. Repeat **Calculate/Recalculate** with identical fingerprint, prep/solver params and solver version reuses the cached grid with **zero** new `POST /jobs` — but only when `electrostaticGridStore` still holds the grid and (for `esg:` keys) `gridStorageKey(sampler.grid) === fieldKey` (`ElectrostaticRequestCache.lookup` deletes mismatched entries and misses cleanly so a tampered/missing memory grid is never reused). |
| IndexedDB (`src/persistence/surfaceGrids.ts`) + reactive status (`src/persistence/surfaceGridStatus.ts`) | Database `molstudio-surface-grids` (version 1), object store **`es-grids`** (plus `mlp-grids` for hydrophobicity MLP fields). Record keyed by `fieldKey`: `StoredEsGrid = { key, savedAt (ISO string), meta?: { jobId?, solverUrl? }, grid: ElectrostaticGridV1 }` where `grid.values` is copied to a `Float32Array` | Written asynchronously via `persistEsGridCache(fieldKey, grid, meta)` (wraps `saveEsGridToCache`, handling both a `false` resolution and a thrown error such as quota exhaustion, guarded by a monotonic `seq` so a slow superseded write never overwrites a newer status). Status is one of `'persisted' | 'unpersisted' | 'restoring' | 'missing'` in `useSurfaceGridStatusStore`. `unpersisted` means the grid **is currently displayable from memory** but was not saved to IndexedDB (panel `es-cache-status` `data-state="unpersisted"`, legend `data-cache-state="unpersisted"` still shown). `loadEsGridFromCache` rebuilds `values` into a `Float32Array` when needed. |
| `localStorage` | Only `molstudio.electrostatics.solverUrl` (`SOLVER_URL_STORAGE_KEY`) | Written on `setSolverUrl`; read at store initialization. |
| Zustand memory store (`store.ts`) | Panel draft/settings (`solverToken`, `forcefield`, `ph`, `dropWater`, `dimeText`, `fglenText`, `cglenText`, `paletteId`, `rangeMode`, `manualR`, `showLegend`, etc.) and run metadata (`applied`, `jobStatus`, `pendingExternal`, `staleInfo`) | Token is **memory-only**, never persisted to `localStorage` or scene JSON. `s.applied` is panel metadata; domain `surfaceColoring` is the authoritative render state. |

### Scene and project persistence, recall and grid rehydration

Scene records (`src/domain/scenes.ts`: `SceneRecord.surfaceColoring?: SurfaceColoringState`, cloned via `cloneSurfaceColoring` and normalized via `normalizeSurfaceColoring`) and project JSON (`src/persistence/project.ts`) **do serialize the lightweight `surfaceColoring` state object**. They **do not** serialize multi-MB grid `values`, solver Bearer tokens, or the panel's draft prep/solver form fields.

On **scene recall** (`session.recallScene`):

1. `recallScene` applies the scene (including `state.surfaceColoring` via `applySceneToState`) and then calls `emitElectrostaticsSceneRecalled()` (`src/graphics/electrostatics/lifecycle.ts`). The controller subscribes once and runs `handleElectrostaticsSceneRecall(defaultElectrostaticsRuntime)`. Each invocation captures a monotonic `generation = ++sceneRecallGeneration` and the requested `(fieldKey, targetObjectId, structureFingerprint)`; `isRequestCurrent()` checks both `generation === sceneRecallGeneration` and that the live `useStudio.getState().surfaceColoring` still has `kind === 'electrostatics'` with identical `fieldKey`, `targetObjectId` and `structureFingerprint`.
2. If the recalled `domain.surfaceColoring.kind !== 'electrostatics'`, controller `applied` is reset to `null` and `themeAttached` to `false` (only if `generation` is still current).
3. Otherwise `rehydrateGridForDomain(domainEs, runtime, isRequestCurrent)` tries to resolve `surfaceColoring.fieldKey` **without ever submitting a solver job** (no `POST /jobs` on scene load), and returns `{ grid, storageKey } | null`. It checks `isCurrent()` after every `await` (`loadEsGridFromCache`, `getJob`, `fetchJobValuesF32`) and before any `electrostaticGridStore` `put`/`pin` side effect — a superseded recall returns `null` early **without** writing the memory store, pinning keys, rebinding domain `fieldKey`, setting `staleInfo`/`applied` or calling `recolorTheme`:
   - **① Memory LRU**: `electrostaticGridStore.peek(fieldKey)` → if still current and `isDomainGridCurrent(inMem.grid, domainEs, runtime)` passes → `pin(fieldKey)` → `{ grid: inMem.grid, storageKey: fieldKey }`. Tampered or stale in-memory grids are skipped (not trusted and not pinned).
   - **② IndexedDB**: `loadEsGridFromCache(fieldKey)` → `isCurrent()` → `isDomainGridCurrent` must pass → `electrostaticGridStore.putAs(fieldKey, grid)` + `pin(fieldKey)` → `{ grid, storageKey: fieldKey }` (re-registered under the exact persisted `fieldKey`; invalid content is never `putAs`'d into memory).
   - **③ Solver job re-fetch (data download only, when `solverUrl` and `jobId` are both present)**: `client.getJob(jobId)` → `isCurrent()`; if `status === 'succeeded'` and `snap.grid`, `fetchJobValuesF32(jobId)` → `isCurrent()` → `isDomainGridCurrent` on `{ ...snap.grid, values }` must pass → `putAs(fieldKey, candidate)` + `pin(fieldKey)`. Never re-runs PDB2PQR/APBS and never creates a job.

   **Unified grid provenance validation (`isEsGridValidForSurfaceColoring(grid, coloring, currentTargetFingerprint?)`, `sampling.ts`)** is used by memory recall, IndexedDB recall, Job recovery, adapter `planSurfaceColoring` (`isEsGridUsableForColoring`) and `SurfaceColorKey`. It enforces **all** of:
   - `validateElectrostaticGrid(grid)` succeeds; when `fieldKey` starts with `'esg:'`, `gridStorageKey(grid) === fieldKey` (content-addressed hash over full values prevents wrong values under an old key).
   - **Source fingerprint is never substituted by target fingerprint**: for `sourceKind === 'external-dx'`, `grid.structureFingerprint` must equal `coloring.structureFingerprint` (or `'unassigned'` when domain source is empty). For solver grids, `grid.structureFingerprint` must be non-empty and not `'unassigned'`, and must match `coloring.structureFingerprint` when domain records a non-`'unassigned'` source fingerprint.
   - **Target fingerprint / current structure check**: `coloring.targetFingerprint` (or source `structureFingerprint` for legacy solver entries without `targetFingerprint`) defines the expected target fingerprint. When `currentTargetFingerprint` is supplied (recall passes `runtime.getFingerprint(domainEs.targetObjectId)`), a `null` current fingerprint (target object deleted) fails; otherwise `currentTargetFingerprint` must equal the expected target fingerprint. For external DX without an explicit `currentTargetFingerprint` argument, `targetFingerprint` must be present.

   Apply-time checks in `session.applyElectrostaticsSurfaceTheme` mirror this: `options.targetFingerprint` (when supplied) and the live `getElectrostaticsFingerprintForObject(targetObjectId)` must match, and for non-`'external-dx'` grids `grid.structureFingerprint` must be present and match that target fingerprint (otherwise throws `ElectrostaticGridError('FINGERPRINT_MISMATCH', ...)` before any store/domain mutation).
4. Back in `handleElectrostaticsSceneRecall`, `isRequestCurrent()` is re-checked before touching domain or controller state. If `rehydrated.storageKey !== latestDomain.fieldKey`, `session.rebindElectrostaticsSurfaceFieldKey(latestDomain.fieldKey, rehydrated.storageKey)` updates domain `fieldKey` non-undoably and the handler re-verifies `generation === sceneRecallGeneration`, `kind === 'electrostatics'`, `fieldKey === rehydrated.storageKey`, `targetObjectId` and `structureFingerprint` before continuing (any mismatch exits silently). Only then does it apply the success / miss outcome below.
5. On rehydration success, controller `applied` is rebuilt (`paletteId` normalized to `'blue-white-red'` only when stored as such, else `'red-white-blue'`; `sourceKind === 'external-dx'` gets provenance label `External OpenDX grid (user-imported)`). After confirming the current structure's fingerprint still matches `rebuilt.structureFingerprint`, `themeAttached` is set to `true`, `staleInfo` cleared and `runtime.recolorTheme` refreshes colors.
6. If the recall is still current and **no** cached copy passes validation in any tier, or the rebuilt grid is not current for the target: `themeAttached` becomes `false`, `staleInfo` is set to `STALE_CACHE_MESSAGE` = **`"Cached potential grid not available or structure changed — Recalculate"`** (surfaced via `es-stale`), and `setSurfaceGridCacheStatus(fieldKey, 'missing', ...)` sets `es-cache-status` `data-state="missing"`. `SurfaceColorKey` returns `null` for `'missing'` (legend removed while the grid is unavailable), and the panel shows `es-cache-status` with the explicit recovery entries **Recalculate** (`es-calculate`) and **Import .dx** (`es-dx-input`). Domain `surfaceColoring` is not silently turned into a fake grid. During rehydration (`!electrostaticGridStore.peek(fieldKey)`), status is set to `'restoring'` (`es-cache-status` `data-state="restoring"`, legend hidden until restored).
7. Independently, during Mol* projection sync, `planSurfaceColoring` returns a `SurfaceColoringPlanResult` (`{ status: 'ready', plan }` or `{ status: 'waiting' | 'invalid' }`). For `electrostatics`, `!coloring.fieldKey` is `'invalid'` (no reload triggered); a `fieldKey` missing from `electrostaticGridStore.peek(fieldKey)` triggers `requestEsGridReload(fieldKey)` (`molstarAdapter.ts`, marks status `'restoring'`) and returns `{ status: 'waiting' }`; a grid present in memory that fails `isEsGridValidForSurfaceColoring` returns `{ status: 'invalid' }`. `requestEsGridReload` reads IndexedDB via `loadEsGridFromCache` and only calls `electrostaticGridStore.putAs(fieldKey, grid)` + `pin` after `isEsGridValidForSurfaceColoring` passes; otherwise it hands off to controller recall (`emitElectrostaticsSceneRecalled()`, which tries Job recovery before marking `'missing'`). An empty bundle `keys` list or `createStructureRepresentationParams` failure returns `'invalid'` (no reload). In `syncSurfaceColoring`, **only** `'ready'` plans with a resolved bundle enter `keep`: `'waiting'` and `'invalid'` objects are omitted from `keep`, so the cleanup pass deletes their old `ms/proj/<id>/surface-coloring/{comp,rep}` (`coloringNodes` refs, plus associated KD index cleanup) instead of leaving a previously applied grid's colors on screen while the new grid is missing, mismatched or still rehydrating. Domain `masks.surface`, atom colors, `surface/rep` `colorTheme` and `surface/overpaint` are never touched.

### Network grid resolution for a succeeded solver job

When a job snapshot reaches `succeeded`, `resolveSucceededGrid` (`src/graphics/electrostatics/client.ts`) resolves values in this order:

1. Check `structureFingerprint` against the expected fingerprint — mismatch throws `ElectrostaticClientError` with code `FINGERPRINT_MISMATCH` (never attaches a grid from another structure).
2. If the job snapshot's `grid` payload already carries numeric `values` (`hasNumericValues`), validate it directly with `validateElectrostaticGrid`.
3. Otherwise fetch **`GET /v1/electrostatics/jobs/{jobId}/values.f32`** (`application/octet-stream`, little-endian `Float32Array`, `z`-fastest order; implemented in `services/electrostatics/server.py`). The response must be non-empty with `byteLength % 4 === 0`, else it throws `ElectrostaticClientError('invalid_response', ...)`; valid bytes are combined with `snap.grid` metadata and passed through `validateElectrostaticGrid`.
4. If the `.f32` fetch/validation fails (for a non-abort reason), fall back to **`GET /v1/electrostatics/jobs/{jobId}/dx`** (ASCII OpenDX text, rendered on demand by the service from cached `_values_f32` + `grid` metadata unless only raw `_dx` was retained; `values` formatted `%.9g` for exact binary32 round-trip) parsed with `parseDxGrid(dxText, ...)`. Note that once the server evicts the job under its count/byte LRU budget, both `/values.f32` and `/dx` return HTTP 404 (`job_not_found`) and client-side IndexedDB/memory rehydration (steps ①/② above) is what serves subsequent recalls.

### Staleness (AC4)

`watchElectrostaticsStructureChanges` (`ensureElectrostaticsWatcher` reference-counted singleton; also ensured on panel mount with an immediate check) compares a signature `${objectId}:${revision}:${atomCount}:${runtime.getFingerprint(targetObjectId) ?? ''}` (now including the live structure fingerprint, so in-place coordinate edits that do not bump `revision` are still detected once `useStudio` publishes) and `runtime.getFingerprint` against `applied`:

1. **Structure identity / coordinate change**: if the target fingerprint differs from `(applied.targetFingerprint ?? applied.structureFingerprint)` (edited, mutated, superposed, replaced or deleted object), the ES theme is **detached immediately** via `runtime.clearTheme({ hideAutoShownSurface: false })` (which sets domain `surfaceColoring` back to `{ kind: 'none' }` and unpins `fieldKey`), `themeAttached` becomes `false`, and `staleInfo` is `STALE_PARAMS_MESSAGE` = **`"Structure or parameters changed — Recalculate"`** (`es-stale`). The domain surface reverts to its normal domain projection — because `hideAutoShownSurface` is `false`, Clear does **not** auto-hide the surface. Running this check on panel mount catches edits made while the panel was closed. No solver request is issued. In addition, deleting objects cleans up domain state directly: `removeObject` (`src/domain/state.ts`) sets ES `surfaceColoring` to `{ kind: 'none' }` when `targetObjectId` or `objectIds` contains the deleted id (and removes deleted objects from hydro `objectIds`/`targetKeys`, or resets hydro to `{ kind: 'none' }` when empty), and `delete all` (`deleteEverything` in `src/commands/handlers/display.ts`) sets `state.surfaceColoring = { kind: 'none' }`.
2. **Prep/solver parameter drift (`hasParameterDrift`) and invalid draft parameters**: editing draft prep or APBS parameters after applying a result also shows `es-stale` with `STALE_PARAMS_MESSAGE` = `Structure or parameters changed — Recalculate` (`data-reason="parameter-drift"`), **without** detaching the already-applied coloring (until recalculation or structure change). `hasParameterDrift` returns **`true`** (never `false`) when `buildPrepInput(s)` or `buildSolverInput(s)` throws — invalid current parameters can never be reported as matching the applied result. When current draft parameters fail validation (`getParameterValidationError() !== null`), `es-stale` instead shows `INVALID_PARAMS_MESSAGE` = **`"Current parameters are invalid — fix inputs and Recalculate (previous result still shown)"`** with `data-reason="invalid-parameters"` (explicit `s.staleInfo` takes precedence with `data-reason="stale"`). The already-applied `applied`, domain `surfaceColoring`, pinned grid and theme/legend stay untouched (`themeAttached` stays `true`, `themeAttached === false` reminder only appears when coloring was actually detached). Explicitly clicking Calculate with invalid parameters fails fast with `jobError.code = 'invalid_parameters'` (`es-error[data-code="invalid_parameters"]`) **before** allocating a new `activeRunId` generation, touching `electrostaticRequestCache` or submitting any `POST /jobs`, so neither the previous displayed result nor an unrelated in-flight run is disturbed.

### Job lifecycle, cancel and Clear

- Status states: `idle` → `submitting` → `queued` / `running` (stage shown when reported) → `succeeded` / `failed` / `cancelled`.
- **Cancel**: increments a monotonic `activeRunId` generation token, sends `POST /v1/electrostatics/jobs/{jobId}/cancel` (backend kills the PDB2PQR/APBS process group via `ProcessRegistry` and ignores late worker completion), and aborts local HTTP fetches/poll sleeps via `AbortController`.
- **Late-response guard & unified generation ownership**: `runElectrostaticsCalculation` allocates one `runId = ++activeRunId` and one `AbortController` **before both memory-cache-hit application and solver execution** (and when solver availability is not already confirmed, records `generationAtEntry` before `await checkElectrostaticsSolver(...)` and exits with `cancelled` if `activeRunId` changed during that probe). `isRunCurrent = () => runId === activeRunId && !ac.signal.aborted` is checked after every `await` (poll/grid resolution, `attachGridToViewer` → `applyTheme`, and before any store write). `attachGridToViewer` itself checks `isCurrent()` on entry and after `await runtime.applyTheme(...)`, rolling back candidate pin and returning `null` when superseded; superseded callers return `error.code = 'cancelled'` and never write `applied`/`themeAttached`/`jobStatus` or call `runtime.clearTheme()` (which would emit `electrostaticsSurfaceCleared` and cancel a newer run). After a still-current `applyTheme` resolves, the target fingerprint is re-checked; only on a confirmed fingerprint change does the run clear the theme, unpin and set `FINGERPRINT_MISMATCH` failure state.
- **External `.dx` apply ownership (`applyExternalDxImport`)**: follows the exact same generation rules — allocates its own `runId = ++activeRunId` + `AbortController` (setting `activeAbort`/`activeJobId`/`activeClient`), checks `isRunCurrent()` before attach and after `await attachGridToViewer(validated, info.objectId, fpNow, runtime, null, isRunCurrent)`, and snapshots `requestedPrep`/`requestedSolver` **before** awaiting attach (falling back to the staged grid's `prepParams`/`solver.parameters` if current draft inputs fail validation, so post-apply metadata never throws). Clear, Cancel or any newer solver/DX run invalidates a pending DX apply, which then returns `{ ok: false, error: 'External .dx application superseded or cancelled' }` without touching store state. If `applyTheme` rejects while still current, pin rollback leaves the previous `applied` and domain coloring intact and `applyExternalDxImport` only sets `jobError`/`jobStatus: 'failed'` (or `'cancelled'` for abort errors).
- **Clear (`es-clear`, `clearElectrostaticsSurface`) and domain-driven clearing**: `session.clearElectrostaticsSurfaceTheme` **always** calls `emitElectrostaticsSurfaceCleared()` first (even when `domain.surfaceColoring` is not yet ES, so Clear cancels a first calculation still in flight). `session.commitDomain` also emits `emitElectrostaticsSurfaceCleared()` whenever committed domain state transitions from `kind === 'electrostatics'` to non-electrostatics (e.g. object deletion, `delete all`, hydrophobicity replacing ES, undo). The controller's `subscribeElectrostaticsSurfaceCleared` handler increments `activeRunId` and `sceneRecallGeneration`, aborts `activeAbort` and clears `activeClient`/`activeJobId`; if `jobStatus` was `'submitting'`/`'queued'`/`'running'` it sets `jobStatus: 'cancelled'`, `jobStage: null`, `jobId: null`, `jobError: null`, `jobMessage: 'Calculation cancelled'`. `clearElectrostaticsSurfaceTheme` itself unpins `fieldKey` and sets domain `surfaceColoring` to `{ kind: 'none' }` non-undoably (domain surface, masks, atom colors and user overpaint were never modified and continue to render normally). Panel Clear additionally clears store run state (`applied: null`, `themeAttached: false`, `staleInfo: null`, `pendingExternal: null`, `jobStatus: 'idle'`). Late solver results arriving after deletion/Clear fail the `runId`/`generation`/`isRequestCurrent()` guards and never recreate `surfaceColoring`, re-pin grids, or repaint the surface.
- **Undo behavior**: initial `applyElectrostaticsSurfaceTheme` and hydrophobicity `setHydrophobicitySurface`/`clearHydrophobicitySurface` use `runDomainMutation(..., true)` (undoable — they push onto `undoStack` and clear `redoStack`). Recolor (`recolorElectrostaticsSurfaceTheme`, `recolorHydrophobicitySurface`), legend visibility, field-key rebind and clear-detach (`clearElectrostaticsSurfaceTheme`) are non-undoable (`undoable = false`).

---

## 5. External OpenDX `.dx` import

Users who ran APBS (or another PB solver producing axis-aligned `kT/e` grids) elsewhere can import a `.dx` file with **Import .dx** (`es-dx-input`, `FileInput` `accept=".dx"`) **even while the solver is unreachable or missing** — the AC6 prerequisite state never blocks `.dx` import.

1. **Local parse and validation** (`prepareExternalDxImport`): reads the file as text and calls `parseDxGrid(text, { lengthUnits: 'angstrom', structureFingerprint: 'unassigned', prepParams: buildPrepInput(s), solverVersion: 'not-asserted', solverParameters: {}, provenance: { generator: 'external-openDx-import', inputFormat: 'OpenDX', dxLengthUnits: 'angstrom', sourceUnverified: true } })` followed by `validateElectrostaticGrid(grid)` (no target fingerprint substituted into the grid's source fingerprint). The staged `pendingExternal` stores `targetObjectId: info.objectId` and `targetFingerprint: info.fingerprint` separately.
   - The panel import path fixes `lengthUnits: 'angstrom'` — Bohr-based external grids must be converted to Å before import (or parsed programmatically with `lengthUnits: 'bohr'`).
   - Units must be `kT/e` (or an accepted alias header). Malformed grids (binary, NaN/Infinity, wrong item count, non-axis-aligned `delta`, non-positive diagonal spacing, unsupported units header) are rejected and surface in `es-dx-error` (`role="alert"`, message prefixed `INVALID_GRID: ...`); `pendingExternal` is cleared to `null` and nothing is applied.
2. **Review modal gate**: on success `pendingExternal` is staged and a custom `Modal` opens with `title="Review external OpenDX grid"` (`role="dialog"`, width 480):
   - `es-dx-banner`: heading **Review external grid before applying**, `File <fileName> · origin [x, y, z] Å · dimensions [nx, ny, nz]` (origin to 3 decimals), `Box coverage: <pct>% of structure bounding box.`, and the summary `warning` string (`Grid origin [...] Å, dimensions [...], spacing [...] Å covers <pct>% of structure bounding box. External grids are not verified against this structure by a solver.`).
   - When `boxFraction < 0.95` it shows an extra explicit warning that grid coverage is partial and **out-of-bounds surface points outside the grid are displayed in neutral grey (never clamped to grid edges)**.
   - `es-dx-fingerprint`: `Target structure fingerprint: <fingerprint>`.
   - Checkbox `es-dx-confirm` (`CheckboxInput`, label `"Grid matches loaded structure"`, local `dxConfirmed` state reset when staging/closing).
   - Primary button `es-dx-apply` (**Apply grid**, `isDisabled={!dxConfirmed}`) and `es-dx-discard` (**Discard**, closes the modal and clears `pendingExternal` without applying). Closing via the modal close button (`closeDxModal`) also discards `pendingExternal`.
3. **Apply re-validation**: `applyExternalDxImport(true)` refuses unconfirmed requests, allocates its generation token (`runId = ++activeRunId` + `AbortController`), re-reads current target fingerprint `fpNow` and throws `FINGERPRINT_MISMATCH` (caught into failed `jobError` state when still current) if `fpNow !== pending.targetFingerprint` (target structure changed after staging). It then validates `validateElectrostaticGrid(pending.grid)` and applies via `attachGridToViewer(validated, info.objectId, fpNow, runtime, null, isRunCurrent)` → `session.applyElectrostaticsSurfaceTheme({ sourceKind: 'external-dx', targetFingerprint: fpNow, ... })`, which records `domain.surfaceColoring.structureFingerprint = 'unassigned'` (source unverified) and `targetFingerprint = fpNow` separately. After `attachGridToViewer` resolves it re-checks `isRunCurrent()` (superseded/Clear-interleaved applies return `{ ok: false, error: 'External .dx application superseded or cancelled' }` without touching store state) and `runtime.getFingerprint(info.objectId) === fpNow` — if the target changed while applying and the run is still current, it unpins the candidate field key, calls `runtime.clearTheme` and records `jobStatus: 'failed'` with `jobError.code = 'FINGERPRINT_MISMATCH'` (`applied: null`, `themeAttached: false`) instead of leaving stale colors marked current on changed coordinates.
4. **Provenance**: `sourceKind` is `'external-dx'` (derived from `grid.provenance.generator === 'external-openDx-import'`), `data-source-kind="external-dx"` and `data-source-verified="false"` on `electrostatics-legend`, legend provenance lines `External OpenDX grid (user-imported)` and `Source structure unverified (external OpenDX)`, `applied.apbsVersion = null` and `applied.pdb2pqrVersion = null` (never invented), `solver.version` recorded as `'not-asserted'`. External imports are never counted as AC1 solver runs.

---

## 6. Reference fixture and tests (AC5)

- **Committed fixture**: `services/electrostatics/fixtures/` contains `1crn.pdb` (crambin, 327 heavy atoms in source PDB; small standard protein with no non-standard ligands), `pot.dx.gz` (real APBS 3.5.0 OpenDX output) and `reference_apbs.json` (provenance: exact `apbsVersion: "3.5.0"`, `pdb2pqrVersion: "3.8.0"`, platform, `pdb2pqrArgv`, `apbsArgv`, full `apbsInput`, input/dx sha256, `cacheKey` = `"2639dfaa5f0508ce3ad41d729f18387511b165ac41325c88a58180a1c4b37d23"` for dimensions `[49, 49, 49]`, origin/spacing/statistics, 16 surface/probe points plus 8 grid-node `nodeProbes` values, and documented numeric tolerances).
- **Reference tolerance rationale**: `abs = 0.001 kT/e`, `rel = 0.01` (1%) for fresh APBS runs, absorbing cross-runner BLAS/OpenMP floating-point reduction differences while remaining far tighter than physical parameter changes; cross-language trilinear interpolation on the *same* `.dx` file is verified to `crossLanguageAbs = 1e-5 kT/e` (APBS writes `%.6e`, 7 significant digits).
- **CI verification** (`.github/workflows/electrostatics.yml`, job `Real PDB2PQR + APBS reference (linux-64)`):
  - Installs `apbs=3.5.0` and `pdb2pqr=3.8.0` via micromamba on `ubuntu-24.04`.
  - Runs Python unit tests and `ES_REQUIRE_SOLVER=1 python -m unittest -v test_reference` (real solver numerical comparison — fails if solver missing, never skips).
  - Runs TS domain/unit Vitest tests (`npx vitest run src/tests/unit/electrostatics*.test.ts --maxWorkers=2`).
  - Starts the real FastAPI service on `127.0.0.1:8795` and runs `tests/e2e/electrostatics-real-solver.spec.ts` with `CI=1 E2E_PORT=8797 E2E_TMOL=0 ES_E2E_REAL_SOLVER=1 ES_SOLVER_URL=http://127.0.0.1:8795` (real Chromium + Vite on `8797`), asserting exact versions, exact `cacheKey`, dedicated `surface-coloring` Mol* theme state, viewport legend attributes/polarity/units, non-degenerate surface color spread, reference probes and clean restore on **Clear**.
- **Mode 1 local E2E** (`tests/e2e/electrostatics-surface.spec.ts`): self-contained HTTP stub on port 8795 serving the committed real APBS `.dx` fixture to exercise browser cache/recolor/cancel/stale/AC6/external-import contracts without local APBS binaries (6 tests `a`–`f`, including `values.f32`/`.dx` resolution and zero-POST recolor assertions).
- **Mode 2 real-solver E2E** (`tests/e2e/electrostatics-real-solver.spec.ts`): registers **zero** tests unless `process.env.ES_E2E_REAL_SOLVER === '1'` is set (so machines without APBS — including local dev sandboxes — neither skip-silently mid-run nor execute fake solver assertions; CI sets the flag explicitly against the pinned conda binaries).
- **Provenance, late-result and cache-status regression tests**:
  - `src/tests/unit/electrostatics-provenance-and-late-results.test.ts` — P0-3: A→A apply mounts `ms-electrostatics` with exact sampled vertex colors and leaves domain `surface/rep` untouched, A→B and `targetFingerprint` mismatch rejected with prior display preserved; same-ID in-place coordinate edit without `revision` bump changes fingerprint, fails apply/recall validation and detaches via watcher; cache content mismatch rejected across memory lookup, `ElectrostaticRequestCache.lookup`, IndexedDB recall, Job recall and adapter/legend checks while valid IndexedDB/Job recovery restores exact values; external OpenDX keeps `'unassigned'` source fingerprint separate from `targetFingerprint` (`data-source-verified="false"`); late solver completions after target object deletion, `Clear` (`clearElectrostaticsSurfaceTheme` / session clear before first surface) or `delete all`, and late Job recall after deletion/Clear never recreate domain `surfaceColoring`, rep or pins.
  - `src/tests/unit/surface-grid-cache-status.dom.test.tsx` — P1-8 jsdom regressions shared with hydrophobicity (see `docs/graphics-hydrophobicity.md` §7): `persistEsGridCache` handles `false` and `QuotaExceededError` → `'unpersisted'`; `unpersisted` keeps legend (`data-cache-state="unpersisted"`) and memory display working with matching sampled values; clearing memory + IndexedDB with Job unavailable transitions to `missing` (`es-cache-status` `data-state="missing"`, legend unmounted, `themeAttached === false`, `es-stale` and `es-calculate`/`es-dx-input` recovery paths) and `es-calculate` restores exact sampled values.
  - Python `services/electrostatics/test_electrostatics.py` (`test_prep_summary_api_heavy_atom_matching_cases` and `collect_prep_summary` cases) covers P1-7 heavy-atom identity matching and `atomRetentionVerified: false` / `droppedAtomCount: null` fallbacks.

---

## 7. Limitations and scientific scope

- **Standard residues and forcefields**: PDB2PQR with `AMBER`/`CHARMM`/`PARSE` handles standard amino acids and nucleic acids with its built-in forcefield templates. Non-standard ligands, cofactors, unusual modified residues (unless forcefield-supported), or metals without parameters may be rejected or fail in PDB2PQR/APBS; the service reports the failure as a structured error (`code` + `message`) and MolStudio shows `es-error` — no fallback potential is rendered.
- **Coordinate frame**: coloring requires the structure to be in its identity operator frame (`planSurfaceColoring` checks `unit.conformation.operator.isIdentity === true` for every unit; symmetry-expanded non-identity instances are not colored by this theme). PDB coordinates are Å and match the APBS grid origin/spacing frame after Angstrom conversion. Structures superposed with rigid-body transforms are exported in their transformed coordinates so grid and surface share the same frame.
- **Orthogonal ASCII grids only, explicit out-of-grid grey**: binary `.dx` and off-diagonal `delta` (rotated/sheared) grids are rejected. Surface sample points outside the grid node extents (`> 1e-3` Å tolerance) are **not** clamped to box edges — they render neutral grey `#9ca3af` and trigger the legend's `Outside grid (...%): neutral grey` line. Users can set explicit `fglen`/`cglen` under `es-advanced-box` (or rely on the server's padded auto box lengths) so the box covers the full region of interest.
- **Sampling offset**: by default potentials are sampled 1.4 Å outward along each vertex normal (`offset: 1.4` in domain `surfaceColoring` / theme params). This avoids reading deep interior grid values on a solvent-excluded surface but means colors represent potential slightly outside the molecular surface.
- **Linearized PB (`lpbe`) with fixed ion model**: single Debye–Hückel boundary conditions (`bcfl sdh`), monovalent 1:1 salt with fixed ion radii (`1.875` Å cation, `1.815` Å anion), `mg-auto` multigrid method. `kT/e` is temperature-dependent thermal voltage unit (`temp` directive scales `kT`); comparison of grids solved at different temperatures should account for that.
- **Compute resources**: `dime` components are bounded to `9..513` and total voxels to `ES_MAX_GRID_VOXELS` (default 4M, hard cap 64M) so a dense grid cannot OOM the host. PDB2PQR + APBS typically takes tens of seconds for small proteins (e.g. 1crn on a 49³ grid) and minutes for large proteins/grids; cancellation terminates running subprocesses.
- **Not binding free energy**: the displayed surface is the **electrostatic potential** of the prepared molecule alone (`kT/e`), not an interaction free energy, pKa prediction, binding affinity, or an exact point charge density at atomic nuclei. It should be interpreted qualitatively (charge complementarity, electrostatic patches) alongside the documented forcefield, pH and ionic strength assumptions.
