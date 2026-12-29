# MolStudio Electrostatics Service (`services/electrostatics/`)

Own FastAPI electrostatics service for MolStudio (`Refs #22`, PR-E4a). Computes real
electrostatic potential grids by running **PDB2PQR** (protonation, forcefield charges/radii,
PQR conversion) followed by **APBS** (Poisson-Boltzmann solver, OpenDX `.dx` potential grid).
No Coulomb approximation or fabricated fallback is ever substituted when a solver is missing,
fails, times out, or is cancelled.

## 1. Exact pins, versions and licenses

| Component | Exact pin | How installed | License |
| --- | --- | --- | --- |
| APBS | `apbs=3.5.0` (binary on `PATH`, or `ES_APBS_BIN`) | `conda install -c conda-forge apbs=3.5.0` or micromamba (`mamba-org/setup-micromamba` in CI) | BSD 3-Clause License (APBS, `apbs` package, Copyright APBS contributors; see <https://github.com/Electrostatics/apbs/blob/main/LICENSE.txt>) |
| PDB2PQR | `pdb2pqr==3.8.0` (PyPI / conda-forge, binary `pdb2pqr` or `ES_PDB2PQR_BIN`) | `requirements.txt` (pip) or conda `pdb2pqr=3.8.0` | BSD 3-Clause License ("New BSD", `pdb2pqr` LICENSE, Copyright PDB2PQR contributors; see <https://github.com/Electrostatics/pdb2pqr/blob/master/LICENSE>) |
| Python runtime | Python `3.12` (CI) / `>=3.10` supported | conda/micromamba or system venv | PSF License |
| Web stack (pip) | `fastapi==0.115.12`, `uvicorn==0.34.3`, `httpx==0.28.1`, `pydantic==2.10.6` | `requirements-web.txt` (and `requirements.txt`) | MIT (FastAPI, Starlette), BSD-3-Clause (uvicorn, pydantic), BSD-3-Clause (httpx) |
| Prep runtime deps | `numpy==2.2.5`, `pdb2pqr==3.8.0` | `requirements.txt` only (never installed over conda pins in CI) | BSD-3-Clause (NumPy) |

License notices:
- **APBS**: BSD-3-Clause — redistribution and use in source and binary forms, with or without
  modification, permitted subject to retaining copyright notice, conditions and disclaimer,
  non-endorsement of derived products without specific prior written permission.
- **PDB2PQR**: BSD-3-Clause (PDB2PQR upstream `LICENSE` carries the standard 3-clause BSD text).
- MolStudio's electrostatics service is our own Python code calling the unmodified upstream
  `pdb2pqr` and `apbs` executables as subprocesses. MolBridge (`LICENSE.MolBridge`) is **not**
  used as a dependency, service or submodule.

### Two install requirements files

- `requirements.txt`: standalone pip environments. Installs `pdb2pqr==3.8.0` plus pinned web stack.
  Still requires the separate C binary `apbs=3.5.0` from conda-forge / OS package manager.
- `requirements-web.txt`: web-only pins (`fastapi`, `uvicorn`, `httpx`, `pydantic`) for conda/micromamba
  environments that already provide `apbs=3.5.0` and `pdb2pqr=3.8.0`. CI installs this file with
  `python -m pip install -r services/electrostatics/requirements-web.txt` so pip never overwrites or
  downgrades conda's `pdb2pqr` or NumPy builds.

## 2. Running locally

With conda/micromamba (recommended, full real solver):

```bash
conda create -n electrostatics -c conda-forge python=3.12 apbs=3.5.0 pdb2pqr=3.8.0
conda activate electrostatics
python -m pip install -r services/electrostatics/requirements-web.txt
uvicorn server:app --app-dir services/electrostatics --host 127.0.0.1 --port 8795
```

Without PDB2PQR/APBS (e.g. macOS UI development — service runs, `/health` returns 200 with
`status: "degraded"`, `available: false`, and job submission returns HTTP 503 with missing reasons):

```bash
python3 -m venv /tmp/ms-es-venv
/tmp/ms-es-venv/bin/pip install fastapi==0.115.12 uvicorn==0.34.3 httpx==0.28.1 pydantic==2.10.6
/tmp/ms-es-venv/bin/python -m uvicorn server:app --app-dir services/electrostatics --port 8795
```

Useful environment variables:
- `ES_APBS_BIN`, `ES_PDB2PQR_BIN` — executable names/paths (default `apbs`, `pdb2pqr`).
- `ES_MAX_ATOMS` (default `100000`, max `5000000`), `ES_MAX_STRUCTURE_BYTES` (default `5,000,000`),
  `ES_MAX_GRID_VOXELS` (default `4,000,000`, hard cap always `64,000,000`),
  `ES_TIMEOUT_SECONDS` (default `180`, range `1..3600`), `ES_MAX_CACHED_JOBS` (default `32`, range `1..512`).
- `ES_MAX_CACHE_BYTES` (default `268435456` = 256 MiB, accepted range `1048576..68719476736` bytes = `1 MiB..64 GiB`)
  — retained terminal-job payload byte budget, applied together with `ES_MAX_CACHED_JOBS` (see
  "Cache retention and memory budget" below). Both `maxCachedJobs` and `maxCacheBytes` are reported in
  `GET /capabilities` `limits`.
- `ES_CORS_ORIGINS` — comma-separated allowed origins (default `localhost:5173/4173`, `127.0.0.1:5173/4173`,
  and the GitHub Pages origin `https://2333sky.github.io`).
- `ES_TOKEN` — optional shared bearer token required as `Authorization: Bearer <token>` on all
  non-`/health` endpoints when set.

## 3. REST API contract (for E4b frontend)

Base URL default when running locally: `http://127.0.0.1:8795`. All JSON responses include
`Cache-Control: no-store`. Errors are JSON objects with `error` (string code) and `message`.

### Health & capabilities (always safe, never throws when binaries absent)

- `GET /health` or `GET /healthz` → HTTP 200:
  ```json
  {
    "status": "degraded",
    "available": false,
    "missing": ["apbs", "pdb2pqr"],
    "reasons": ["apbs executable not found on PATH ...", "pdb2pqr executable not found on PATH ..."],
    "versions": { "apbs": null, "pdb2pqr": null }
  }
  ```
  When both exist, `status` is `"ok"`, `available` is `true`, and `versions` reports parsed CLI
  version strings (e.g. `"3.5.0"`, `"3.8.0"`).
- `GET /capabilities` or `GET /v1/electrostatics/capabilities` → HTTP 200:
  `{ available, missing, reasons, versions: { apbs, pdb2pqr }, expectedVersions: { apbs: "3.5.0", pdb2pqr: "3.8.0" }, solver: "APBS", prepTool: "PDB2PQR", forcefields, bcflOptions, defaults, limits }`.

### Submit job: `POST /v1/electrostatics/jobs`

Request JSON (`extra="forbid"` — unknown fields rejected with 422 so no inert parameter is accepted):

```json
{
  "structure": "ATOM      1  N   THR ...\n...",
  "format": "pdb",
  "structureFingerprint": "sha256:...optional; ignored for hashing (server always recomputes sha256 of structure)",
  "prep": {
    "forcefield": "AMBER",
    "ph": 7.0,
    "dropWater": true,
    "titrationStateMethod": "propka"
  },
  "solver": {
    "method": "mg-auto",
    "dime": [65, 65, 65],
    "pdie": 2.0,
    "sdie": 78.54,
    "ionicStrength": 0.15,
    "temperature": 298.15,
    "fglen": null,
    "cglen": null,
    "glen": null,
    "spacing": null,
    "bcfl": "sdh",
    "srad": 1.4
  }
}
```

Parameter → solver mapping (all exposed parameters are genuinely passed through):
- `prep.forcefield` (`AMBER` | `CHARMM` | `PARSE`) → `pdb2pqr --ff <FF>` (uppercased/canonicalized).
- `prep.ph` (`0..14`) → `pdb2pqr --with-ph <ph>` together with `--titration-state-method propka`.
- `prep.dropWater` (bool) → adds `--drop-water` to PDB2PQR argv when `true` (omitted when `false`).
- `solver.method` (`mg-auto` | `mg-manual`) → APBS `.in` `elec` block keyword; `mg-manual` uses `glen`/`dime`.
- `solver.dime` (`[nx, ny, nz]`, each `9..513`, `nx*ny*nz <= min(ES_MAX_GRID_VOXELS, 64_000_000)`) → `dime nx ny nz`.
- `solver.pdie` (>0) → `pdie <value>`; `solver.sdie` (>0) → `sdie <value>`; `solver.temperature` (>0) → `temp <value>`.
- `solver.ionicStrength` (`0..10` M) → symmetric monovalent salt pair `ion charge -1.0 conc <I> radius 1.815` (Cl−) and `ion charge 1.0 conc <I> radius 1.875` (Na+); omitted when `0`.
- `solver.bcfl` (`sdh` | `mdh` | `dir` | `zer`) → `bcfl <value>`; `solver.srad` (>0) → `srad <value>`.
- `solver.fglen`/`solver.cglen` (Angstrom, positive) → `fglen`/`cglen` (for `mg-auto`); auto defaults when null:
  `fglen_i = max(span_i + 36, 40)`, `cglen_i = max(fglen_i, span_i + 70)`.
- `solver.glen` (positive Angstrom) / `solver.spacing` (positive Angstrom) → `glen` or derived box (`spacing * (dime-1)`).
- `structure` and `solver.spacing`/`fglen`/`glen` are validated for atom count, byte size, voxel cap, and
  positivity. Canonical resolved parameters (including resolved `fglen`/`cglen`/`glen` and `spacing` if
  specified) are stored in `grid.solver.parameters` and hashed into `cacheKey`.

Responses:
- `202 Accepted` (new job or active duplicate): `{ "jobId": string, "status": "queued"|"running", "cacheKey": 64-hex, "cacheHit": false, "deduplicated": bool, "job": JobSnapshot }`.
- `200 OK` (completed `cacheKey` already cached): `{ "jobId": string, "status": "succeeded", "cacheKey": 64-hex, "cacheHit": true, "deduplicated": false, "job": JobSnapshot }`.
- `503 Service Unavailable` when prerequisites missing: flat object
  `{ "error": "solver_unavailable", "code": "solver_unavailable", "available": false, "missing": string[], "reasons": string[], "message": string, "prerequisite": string }`.
- `400 Bad Request` for `atom_limit_exceeded`, `structure_too_large`, `invalid_structure`, `invalid_grid_parameters` → `{ "error": string, "message": string }`.
- `422 Unprocessable Entity` for Pydantic/field validation errors → `{ "error": "invalid_parameters", "message": string, "errors": [{ "loc": [...], "msg": string, "type": string }] }`.

### Poll job: `GET /v1/electrostatics/jobs/{jobId}`

Returns `JobSnapshot` (HTTP 200) or HTTP 404 `{ "error": "job_not_found", "message": ... }`:

```json
{
  "jobId": "hex32",
  "status": "queued | running | succeeded | failed | cancelled",
  "stage": "prep | solve | null",
  "cacheKey": "64 lowercase hex chars",
  "structureFingerprint": "sha256:...",
  "prepParams": { "forcefield": "AMBER", "ph": 7, "dropWater": true, "titrationStateMethod": "propka" },
  "solverParameters": { "method": "mg-auto", "dime": [65, 65, 65], "pdie": 2, "sdie": 78.54, "ionicStrength": 0.15, "temperature": 298.15, "fglen": [..], "cglen": [..], "bcfl": "sdh", "srad": 1.4 },
  "createdAt": "ISO-8601",
  "startedAt": "ISO-8601 | null",
  "finishedAt": "ISO-8601 | null",
  "error": null,
  "grid": null
}
```

`grid` is non-null **only** when `status === "succeeded"`, and contains the `ElectrostaticGridV1` metadata
(see §5) **without the heavy `values` array** (neither `values` nor internal `_values_f32`/`_dx` fields are
ever serialized in snapshots). Fetch grid values via `GET .../values.f32` (preferred binary) or
`GET .../dx` (OpenDX text fallback), or re-download from a cached job. Completed-job `cacheKey` dedup and
active-job dedup are unchanged. For jobs whose solver produced a parseable `float32` payload, the cache
retains **only** the `grid` metadata and `_values_f32` bytes (`_dx` is stored as `None`); raw OpenDX text is
kept only as a fallback when no binary `values.f32` payload was produced.

#### Cache retention and memory budget

- **Dual bound**: completed/failed/cancelled jobs in `_jobs` are bounded by both `ES_MAX_CACHED_JOBS`
  (entry count, default `32`) and `ES_MAX_CACHE_BYTES` (payload bytes, default `256 MiB`).
  `_cached_payload_bytes_locked()` counts `len(_values_f32)` plus `len(_dx.encode("utf-8"))` when `_dx` is a
  string (small per-job metadata dicts of a few KB are not included in this byte figure).
- **Strict LRU over terminal jobs only**: `_evict_locked()` sorts `status in {succeeded, failed, cancelled}` jobs
  by `(finishedAt or createdAt, jobId)` and pops oldest entries until `len(_jobs) <= max_cached_jobs` and
  `total_payload_bytes <= max_cache_bytes` (or no eligible terminal jobs remain). **`queued` and `running` jobs
  are never evicted.**
- **Enforcement at admission AND under `_lock` at every terminal transition**: `_evict_locked()` runs both in
  `submit()` after inserting the new `queued` job (`protect_job_id=None`) and inside `self._lock` at every
  terminal transition (`_execute` early-cancel return, `succeeded` payload write, `SolverError` failure,
  unexpected exception, `_mark_cancelled`, and `cancel()`), atomically with the status mutation. Any poller that
  observes a terminal status therefore sees that transition's eviction pass already completed — concurrently
  finishing large `succeeded` jobs cannot sit above `ES_MAX_CACHE_BYTES` until a future `POST /jobs`.
- **`protect_job_id` and residual transient excess**: terminal-transition passes pass
  `protect_job_id=job_id` so the job that just transitioned is never evicted by its **own** completion pass
  (its caller can always fetch it immediately after observing completion). All other non-protected terminal
  jobs are evicted oldest-first to restore both budgets. Budgets can therefore only be exceeded transiently by
  currently active `queued`/`running` jobs plus at most the just-protected payload (or a single job whose own
  payload exceeds `max_cache_bytes`, which is evicted by a subsequent eviction pass once other terminal jobs
  are gone). There is no admission-only window where multiple completed sibling jobs accumulate past the byte
  budget.
- **Transient working memory (outside the retained budget)**: during `_execute`, a running job briefly holds
  the parsed Python `values` list (4M Python floats ≈ 100+ MiB of list/boxed-float overhead) while packing
  `f32_bytes`; this is released when `_execute` returns. APBS/PDB2PQR subprocess RSS is separate. Each
  `queued`/`running` job runs on its own daemon thread — the service does **not** impose an extra semaphore
  limit on concurrent job threads, so operators should bound concurrency/CPU/memory at the process or
  container level. `/dx` requests build the ASCII text transiently per request (tens of MB for a 4M-voxel
  grid) and do not store it back in the job cache.
On failure `error` is `{ code, stage, message, stderrTail? }` (e.g. `solver_timeout`, `pdb2pqr_failed`, `apbs_failed`).
On cancel `error` is `{ "code": "cancelled", "message": "job cancelled by user" }`. E4b should poll every
500–1000 ms until `status` is in `succeeded | failed | cancelled`.

### Cancel job

- `POST /v1/electrostatics/jobs/{jobId}/cancel` (or `DELETE /v1/electrostatics/jobs/{jobId}`) → HTTP 200 `JobSnapshot` (idempotent). Kills the active subprocess process group (`os.killpg(..., SIGKILL)` after `start_new_session=True`), sets status `cancelled` immediately, and discards any late solver result.

### Binary float32 grid values download (preferred)

- `GET /v1/electrostatics/jobs/{jobId}/values.f32` → HTTP 200 `application/octet-stream` raw little-endian
  IEEE-754 `float32` bytes (`nx*ny*nz*4` bytes, z-fastest `(i*ny + j)*nz + k` order, no header).
  Browser `new Float32Array(await res.arrayBuffer())` reads it directly.
- HTTP 409 `{ "error": "job_not_succeeded", "status": ... }` when `status != "succeeded"` **or** when a
  succeeded job lacks `_values_f32` (raw-text-only fallback); HTTP 404 `{ "error": "job_not_found" }` when the
  job is unknown **or was evicted from the LRU cache** (eviction removes the entire job entry).

### Raw OpenDX download

- `GET /v1/electrostatics/jobs/{jobId}/dx` → HTTP 200 `text/plain` OpenDX ASCII text when succeeded;
  HTTP 409 `{ "error": "job_not_succeeded", "status": ... }` when `status != "succeeded"` or when neither
  on-demand rendering nor a retained raw `_dx` yields text; HTTP 404 `{ "error": "job_not_found" }` when
  unknown or evicted.
- For jobs with cached `_values_f32`, the text is **generated on demand** per request from `grid.dimensions`,
  `origin`, `spacing` and the little-endian `float32` bytes (values formatted `%.9g` = exact IEEE-754 binary32
  round-trip, origin/spacing `%.17g` = exact float64 round-trip, `type float rank 0`, `attribute "units"`
  when `grid.units` is present). The generated text is not cached in `_jobs`. Only when `_values_f32` is
  absent (or on-demand rendering fails) does it fall back to a retained raw `_dx` string.

## 4. Security, process isolation, and determinism

- All subprocesses invoked with argument lists (`Popen([...], shell=False)`) — never `shell=True`.
- Temporary workspace per job: `tempfile.TemporaryDirectory(prefix="ms-electrostatics-")`, always removed
  on success, failure, timeout or cancel. Input structure and fixed filenames (`protein.pqr`, `input.in`, `pot.dx`) live only inside it.
- Timeouts and cancellation kill the entire process group (`SIGKILL` on POSIX) and `wait()` on the child.
- `OMP_NUM_THREADS=1` (and `OPENBLAS_NUM_THREADS=1`, `MKL_NUM_THREADS=1`) set for solver child processes
  so multithreaded BLAS reduction order cannot vary between runs.

## 5. Grid conventions & `ElectrostaticGridV1`

`ElectrostaticGridV1` (validated by `src/domain/electrostatics/validate.ts` `validateElectrostaticGrid`):
- `formatVersion: 1`
- `origin: [ox, oy, oz]` (Angstrom, structure coordinate frame)
- `spacing: [sx, sy, sz]` (Angstrom, positive finite — diagonal axis spacing)
- `dimensions: [nx, ny, nz]` (positive integers)
- `units: "kT/e"` (canonical thermal potential unit `k_B T / e`; header `'e/kT'` or `'kBT/e'` normalized to `'kT/e'`, values unchanged)
- `values: number[]` (or `Float32Array`), length `nx*ny*nz`, all finite (returned by `solver.run_electrostatics_pipeline` and reconstructed on the client from `values.f32` or `.dx`; omitted from REST `JobSnapshot.grid`). **Index order z-fastest**:
  `values[(i * ny + j) * nz + k]` (verified against APBS 3.5.0 `src/mg/vgrid.c`).
- `structureFingerprint: string` — always `"sha256:" + sha256Hex(input PDB bytes)` (UTF-8), computed by the server from `structure` (any client-supplied `structureFingerprint` is ignored for hashing/cache keys).
- `prepParams: Record<string, string | number | boolean>` — canonical prep params used.
- `solver: { name: 'APBS', version: string, parameters: Record<string, unknown> }`
- `createdAt: string` (ISO-8601 UTC)
- `cacheKey: string` (64-char lowercase hex SHA-256)
- `provenance?: object` — extra trace info: `pdb2pqrVersion`, `pdb2pqrArgv`, `apbsArgv`, `apbsInput`
  (exact `.in` text), `inputSha256`, `dxSha256`, `dxLengthUnits` (`'angstrom'`), `dxUnitsHeader`,
  `bohrToAngstrom` (`0.529177210903`), `valuesOrder`, `gridStatistics` (`{ min, max, mean, absmax }`),
  `prepSummary` (`{ inputAtomCount, pqrAtomCount, droppedAtomCount, atomRetentionVerified, inputHeavyAtomCount, pqrHeavyAtomCount, warnings }`).
  `warnings` are up to 10 unique PDB2PQR log lines containing `warn` case-insensitively, each truncated to 300 chars.
  `inputAtomCount` / `pqrAtomCount` are raw ATOM/HETATM line counts (including hydrogens). Heavy-atom retention is matched
  per residue by residue identity `(chain, resSeq, icode)` — which deliberately excludes `resname`, so protonation renames
  such as `HIS` → `HID` still match — with a fallback to an unclaimed `(resSeq, icode)` candidate when chain assignment changed,
  and canonical heavy atom names (`OT1`/`O1` → `O`, `OT2`/`O2` → `OXT`, quotes/leading digits stripped, hydrogens excluded):
  `inputHeavyAtomCount`/`pqrHeavyAtomCount` are heavy-atom ATOM/HETATM line counts, and `droppedAtomCount`
  is the count of unmatched input heavy-atom names. When retention cannot be reliably established — missing/unreadable input or PQR,
  zero heavy atoms, ambiguous residue correspondence (multiple unclaimed candidates at the same sequence number), atoms that
  differ in both directions (`in_left && p_left` on a matched residue), or matched-atom fraction `< 50%` — `atomRetentionVerified`
  is `false` and `droppedAtomCount` is `null` rather than a fabricated `max(0, input - pqr)` count.

### Unit conversions & Bohr

- APBS 3.5.0 `.dx` origin/delta are in **Angstrom** (`dxLengthUnits: 'angstrom'`), so no length scaling
  is applied. If parsing a Bohr-unit OpenDX file via `parseDxGrid(text, { lengthUnits: 'bohr' })`,
  `origin` and `spacing` are multiplied by `BOHR_TO_ANGSTROM = 0.529177210903`.
- APBS writes dimensionless reduced electrostatic potential `e*phi/(k_B T)` whose canonical unit is
  reported as `kT/e` (so 1 unit of potential = one thermal voltage `k_B T/e`, ~25.69 mV at 298.15 K).
  OpenDX `attribute "units"` labels `kT/e`, `kBT/e` and the thermal-scale alias label `e/kT` all normalize
  to canonical `'kT/e'` with values unchanged. Non-axis-aligned delta vectors are rejected.

### `cacheKey` exact formula (cross-language)

Both Python (`services/electrostatics/cachekey.py`) and TS (`src/domain/electrostatics/cacheKey.ts`
`computeElectrostaticCacheKey`) compute:

```
payload = structureFingerprint
        + canonicalJson(prepParams)
        + solverName                      # "APBS"
        + solverVersion                   # e.g. "3.5.0"
        + canonicalJson(solverParameters) # canonical resolved solver.parameters
        + str(formatVersion)              # "1"
cacheKey = sha256Hex(utf8(payload))       # 64 lowercase hex chars
```

`canonicalJson` sorts object keys lexicographically at every depth, uses compact separators (`,`, `:`),
and renders integer-valued numbers without `.0` (`2.0` → `"2"`, `0.15` → `"0.15"`).

## 6. Tests & real solver reference verification (AC5)

- Local unit tests (no solvers needed on Mac):
  `cd services/electrostatics && /tmp/ms-es-venv/bin/python -m unittest discover -v`
- Real reference generation (requires `apbs=3.5.0` and `pdb2pqr=3.8.0` on `PATH`):
  `python services/electrostatics/generate_reference.py --out-dir /tmp/es-ref-out`
  Outputs `reference_apbs.json`, `pot.dx` and `pot.dx.gz` from real `1CRN` PDB2PQR + APBS runs
  (fixed `AMBER`, `pH 7.0`, `mg-auto`, `dime 49 49 49` — ~1.6 MB uncompressed OpenDX, `pdie 2.0`, `sdie 78.54`,
  `ionicStrength 0.15 M`, `temperature 298.15`, `fglen 60 60 60`, `cglen 90 90 90`, `bcfl sdh`, `srad 1.4`).
  Exits non-zero if solvers are unavailable.
- Real reference comparison in CI (`ES_REQUIRE_SOLVER=1` turns any missing solver or missing fixture into failure):
  `cd services/electrostatics && ES_REQUIRE_SOLVER=1 python -m unittest -v test_reference`
- CI workflow `.github/workflows/electrostatics.yml` uses pinned `mamba-org/setup-micromamba` and all
  GitHub Actions pinned by full commit SHA, runs Python unit tests + `ES_REQUIRE_SOLVER=1` reference comparison
  against `fixtures/reference_apbs.json` and `fixtures/pot.dx.gz`, and runs Vitest grid parser/interpolation tests.
