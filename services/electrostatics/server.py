"""FastAPI electrostatics service (own service, no MolBridge, no TMol dependency).

Run locally (with apbs=3.5.0 and pdb2pqr=3.8.0 installed):
  uvicorn server:app --host 127.0.0.1 --port 8795
"""
from __future__ import annotations

import hmac
import os
import sys
import threading
import time
import uuid
from array import array
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Callable, Literal

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, PlainTextResponse, Response
from pydantic import AliasChoices, BaseModel, ConfigDict, Field, ValidationError, field_validator

from cachekey import compute_cache_key
from capabilities import detect_capabilities
from params import (
    HARD_MAX_GRID_VOXELS,
    PrepParamsModel,
    SolverParamsModel,
    validate_dime_voxels,
)
from solver import (
    ProcessRegistry,
    SolverCancelledError,
    SolverError,
    count_atoms_and_bbox,
    make_structure_fingerprint,
    resolve_box_lengths,
    run_electrostatics_pipeline,
)

PROTOCOL = "molstudio.electrostatics/1"
DEFAULT_MAX_CACHE_BYTES = 256 * 1024 * 1024  # 256 MiB retained grid payload budget


def _env_int(name: str, default: int, minimum: int, maximum: int) -> int:
    raw = os.environ.get(name)
    if not raw:
        return default
    try:
        val = int(raw)
    except ValueError:
        return default
    return min(max(val, minimum), maximum)


def _env_float(name: str, default: float, minimum: float, maximum: float) -> float:
    raw = os.environ.get(name)
    if not raw:
        return default
    try:
        val = float(raw)
    except ValueError:
        return default
    return min(max(val, minimum), maximum)


@dataclass
class ServiceSettings:
    max_atoms: int = 100_000
    max_structure_bytes: int = 5_000_000
    max_grid_voxels: int = 4_000_000
    timeout_seconds: float = 180.0
    max_cached_jobs: int = 32
    max_cache_bytes: int = DEFAULT_MAX_CACHE_BYTES
    pdb2pqr_bin: str = "pdb2pqr"
    apbs_bin: str = "apbs"

    @classmethod
    def from_env(cls) -> "ServiceSettings":
        return cls(
            max_atoms=_env_int("ES_MAX_ATOMS", 100_000, 1, 5_000_000),
            max_structure_bytes=_env_int("ES_MAX_STRUCTURE_BYTES", 5_000_000, 10_000, 50_000_000),
            max_grid_voxels=_env_int(
                "ES_MAX_GRID_VOXELS", 4_000_000, 512, HARD_MAX_GRID_VOXELS
            ),
            timeout_seconds=_env_float("ES_TIMEOUT_SECONDS", 180.0, 1.0, 3600.0),
            max_cached_jobs=_env_int("ES_MAX_CACHED_JOBS", 32, 1, 512),
            max_cache_bytes=_env_int(
                "ES_MAX_CACHE_BYTES",
                DEFAULT_MAX_CACHE_BYTES,
                1_048_576,
                64 * 1024 * 1024 * 1024,
            ),
            pdb2pqr_bin=os.environ.get("ES_PDB2PQR_BIN", "pdb2pqr").strip() or "pdb2pqr",
            apbs_bin=os.environ.get("ES_APBS_BIN", "apbs").strip() or "apbs",
        )

    def public_limits(self) -> dict[str, Any]:
        return {
            "maxAtoms": self.max_atoms,
            "maxStructureBytes": self.max_structure_bytes,
            "maxGridVoxels": min(self.max_grid_voxels, HARD_MAX_GRID_VOXELS),
            "hardMaxGridVoxels": HARD_MAX_GRID_VOXELS,
            "timeoutSeconds": self.timeout_seconds,
            "maxCachedJobs": self.max_cached_jobs,
            "maxCacheBytes": self.max_cache_bytes,
            "minDimeComponent": 9,
            "maxDimeComponent": 513,
        }


def _render_dx_from_f32(grid_meta: dict[str, Any], f32_bytes: bytes) -> str | None:
    """Serialize cached grid metadata + little-endian float32 bytes to OpenDX text.

    Values are formatted with '.9g' (exact IEEE-754 binary32 round-trip) and origin/spacing
    with '.17g' (exact float64 round-trip). Built per request and never retained in cache.
    """
    dims = grid_meta.get("dimensions")
    origin = grid_meta.get("origin")
    spacing = grid_meta.get("spacing")
    if not (isinstance(dims, (list, tuple)) and len(dims) == 3):
        return None
    if not (isinstance(origin, (list, tuple)) and len(origin) == 3):
        return None
    if not (isinstance(spacing, (list, tuple)) and len(spacing) == 3):
        return None
    try:
        nx, ny, nz = int(dims[0]), int(dims[1]), int(dims[2])
        ox, oy, oz = float(origin[0]), float(origin[1]), float(origin[2])
        sx, sy, sz = float(spacing[0]), float(spacing[1]), float(spacing[2])
    except (TypeError, ValueError, OverflowError):
        return None
    n = nx * ny * nz
    if nx <= 0 or ny <= 0 or nz <= 0 or len(f32_bytes) != n * 4:
        return None

    arr = array("f")
    arr.frombytes(f32_bytes)
    if sys.byteorder != "little":
        arr.byteswap()

    unit_label = str(grid_meta.get("units") or "kT/e").replace('"', "").replace("\n", " ").strip() or "kT/e"
    lines = [
        "# OpenDX grid synthesized from cached float32 values",
        f"object 1 class gridpositions counts {nx} {ny} {nz}",
        f"origin {ox:.17g} {oy:.17g} {oz:.17g}",
        f"delta {sx:.17g} 0 0",
        f"delta 0 {sy:.17g} 0",
        f"delta 0 0 {sz:.17g}",
        f"object 2 class gridconnections counts {nx} {ny} {nz}",
        f"object 3 class array type float rank 0 items {n} data follows",
    ]
    for start in range(0, n, 4):
        end = min(start + 4, n)
        lines.append(" ".join(f"{arr[j]:.9g}" for j in range(start, end)))
    lines.extend(
        [
            'attribute "dep" string "positions"',
            'object "regular positions regular connections" class field',
            'component "positions" value 1',
            'component "connections" value 2',
            'component "data" value 3',
            f'attribute "units" string "{unit_label}"',
        ]
    )
    return "\n".join(lines) + "\n"


class SubmissionRejected(Exception):
    def __init__(self, status_code: int, code: str, message: str, extra: dict[str, Any] | None = None):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.extra = extra or {}


class ElectrostaticsJobRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    structure: str = Field(min_length=1, max_length=50_000_000)
    format: Literal["pdb"] = "pdb"
    structure_fingerprint: str | None = Field(
        default=None,
        validation_alias=AliasChoices("structureFingerprint", "structure_fingerprint"),
        max_length=256,
    )
    prep: PrepParamsModel = Field(default_factory=PrepParamsModel)
    solver: SolverParamsModel = Field(default_factory=SolverParamsModel)

    @field_validator("structure_fingerprint")
    @classmethod
    def _clean_fp(cls, v: str | None) -> str | None:
        if v is None:
            return None
        v = v.strip()
        if not v or any(ord(ch) < 32 for ch in v):
            raise ValueError("structureFingerprint must be non-empty without control characters")
        return v


class JobManager:
    """Thread-backed job lifecycle with process-group cancel and cacheKey dedup/LRU cache."""

    TERMINAL = ("succeeded", "failed", "cancelled")

    def __init__(
        self,
        settings: ServiceSettings,
        *,
        runner: Callable[..., Any] = run_electrostatics_pipeline,
        capability_provider: Callable[[], dict[str, Any]] | None = None,
    ):
        self.settings = settings
        self._runner = runner
        self._capability_provider = capability_provider
        self._lock = threading.RLock()
        self._jobs: dict[str, dict[str, Any]] = {}
        self._registry = ProcessRegistry()

    def _get_capabilities(self) -> dict[str, Any]:
        if self._capability_provider is not None:
            return self._capability_provider()
        return detect_capabilities(limits=self.settings.public_limits())

    @staticmethod
    def _job_payload_bytes(job: dict[str, Any]) -> int:
        total = 0
        f32 = job.get("_values_f32")
        if isinstance(f32, (bytes, bytearray, memoryview)):
            total += len(f32)
        dx = job.get("_dx")
        if isinstance(dx, str):
            total += len(dx.encode("utf-8"))
        return total

    def _cached_payload_bytes_locked(self) -> int:
        return sum(self._job_payload_bytes(j) for j in self._jobs.values())

    def _evict_locked(self, protect_job_id: str | None = None) -> None:
        # Strict LRU over terminal jobs only; queued/running jobs are never evicted
        # even when active concurrency temporarily exceeds max_cached_jobs or
        # max_cache_bytes. Enforces both entry-count and payload-byte budgets.
        # protect_job_id (the job whose own terminal transition triggered this pass)
        # is excluded from eviction so its caller can always fetch it immediately;
        # all other terminal jobs are evicted oldest-first to restore the budgets.
        limit = max(1, self.settings.max_cached_jobs)
        byte_limit = max(0, int(self.settings.max_cache_bytes))
        total_bytes = self._cached_payload_bytes_locked()
        if len(self._jobs) <= limit and total_bytes <= byte_limit:
            return
        finished = [
            j for j in self._jobs.values()
            if j["status"] in self.TERMINAL and j["jobId"] != protect_job_id
        ]
        finished.sort(key=lambda j: (j.get("finishedAt") or j["createdAt"], j["jobId"]))
        for j in finished:
            if len(self._jobs) <= limit and total_bytes <= byte_limit:
                break
            removed = self._jobs.pop(j["jobId"], None)
            if removed is not None:
                total_bytes -= self._job_payload_bytes(removed)

    def submit(
        self,
        req: ElectrostaticsJobRequest,
        *,
        versions: dict[str, str | None] | None = None,
    ) -> tuple[int, dict[str, Any]]:
        try:
            encoded = req.structure.encode("utf-8")
        except UnicodeEncodeError as exc:
            raise SubmissionRejected(400, "invalid_structure", f"structure is not valid UTF-8: {exc}")
        if len(encoded) > self.settings.max_structure_bytes:
            raise SubmissionRejected(
                400,
                "structure_too_large",
                f"structure is {len(encoded)} bytes, limit is {self.settings.max_structure_bytes}",
            )
        try:
            atom_count, bbox_min, bbox_max = count_atoms_and_bbox(req.structure)
        except SolverError as exc:
            raise SubmissionRejected(400, exc.code, exc.message) from exc
        if atom_count > self.settings.max_atoms:
            raise SubmissionRejected(
                400,
                "atom_limit_exceeded",
                f"structure has {atom_count} atoms, limit is {self.settings.max_atoms}",
            )

        sp = req.solver
        try:
            sp.validate_method_consistency()
            validate_dime_voxels(sp.dime, self.settings.max_grid_voxels)
        except ValueError as exc:
            raise SubmissionRejected(400, "invalid_grid_parameters", str(exc)) from exc

        resolved_box = resolve_box_lengths(sp, bbox_min, bbox_max)
        prep_params = req.prep.to_canonical()
        solver_params = sp.to_canonical_box(resolved_box)
        # Server-authoritative fingerprint: never trust a client self-reported hash.
        fingerprint = make_structure_fingerprint(req.structure)

        if versions is None:
            versions = self._get_capabilities()["versions"]
        apbs_version = versions.get("apbs") or "unknown"
        cache_key = compute_cache_key(
            fingerprint, prep_params, "APBS", apbs_version, solver_params, 1
        )

        with self._lock:
            # Cache hit on completed result or dedup of an active identical calculation.
            for existing in list(self._jobs.values()):
                if existing["cacheKey"] == cache_key and (
                    existing["status"] in ("queued", "running")
                    or (existing["status"] == "succeeded" and existing.get("grid") is not None)
                ):
                    hit_succeeded = existing["status"] == "succeeded"
                    snap = self._snapshot_locked(existing)
                    return (
                        200 if hit_succeeded else 202,
                        {
                            "jobId": existing["jobId"],
                            "status": existing["status"],
                            "cacheKey": cache_key,
                            "cacheHit": hit_succeeded,
                            "deduplicated": True,
                            "job": snap,
                        },
                    )

            job_id = uuid.uuid4().hex
            now_iso = datetime.now(timezone.utc).isoformat()
            job: dict[str, Any] = {
                "jobId": job_id,
                "status": "queued",
                "stage": None,
                "cacheKey": cache_key,
                "structureFingerprint": fingerprint,
                "prepParams": prep_params,
                "solverParameters": solver_params,
                "versions": dict(versions),
                "createdAt": now_iso,
                "startedAt": None,
                "finishedAt": None,
                "error": None,
                "grid": None,
                "_dx": None,
                "_values_f32": None,
                "_cancel_event": threading.Event(),
            }
            self._jobs[job_id] = job
            self._evict_locked()

        thread = threading.Thread(
            target=self._execute,
            args=(job_id, req.structure, req.prep, sp, fingerprint),
            name=f"es-job-{job_id[:8]}",
            daemon=True,
        )
        thread.start()
        with self._lock:
            snap = self._snapshot_locked(self._jobs[job_id])
        return 202, {
            "jobId": job_id,
            "status": snap["status"],
            "cacheKey": cache_key,
            "cacheHit": False,
            "deduplicated": False,
            "job": snap,
        }

    def _execute(
        self,
        job_id: str,
        structure: str,
        prep: PrepParamsModel,
        sp: SolverParamsModel,
        fingerprint: str,
    ) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return
            if job["status"] == "cancelled" or job["_cancel_event"].is_set():
                job["status"] = "cancelled"
                job["finishedAt"] = datetime.now(timezone.utc).isoformat()
                self._evict_locked(protect_job_id=job_id)
                return
            job["status"] = "running"
            job["stage"] = "prep"
            job["startedAt"] = datetime.now(timezone.utc).isoformat()
            cancel_event = job["_cancel_event"]
            versions = dict(job["versions"])

        def on_stage(stage_name: str) -> None:
            with self._lock:
                j = self._jobs.get(job_id)
                if j is not None and j["status"] == "running":
                    j["stage"] = stage_name

        try:
            result = self._runner(
                structure,
                prep,
                sp,
                structure_fingerprint=fingerprint,
                versions=versions,
                timeout_seconds=self.settings.timeout_seconds,
                cancel_event=cancel_event,
                process_registry=self._registry,
                process_key=job_id,
                pdb2pqr_bin=self.settings.pdb2pqr_bin,
                apbs_bin=self.settings.apbs_bin,
                max_atoms=self.settings.max_atoms,
                on_stage=on_stage,
            )
            grid = result[0]
            dx_text = result[1] if len(result) > 1 else None
            if cancel_event.is_set():
                raise SolverCancelledError("solve")
            with self._lock:
                job = self._jobs.get(job_id)
                if job is None or job["status"] == "cancelled":
                    return  # never overwrite a cancelled job with a late result
                values = grid.get("values") if isinstance(grid, dict) else None
                f32_bytes: bytes | None = None
                if isinstance(values, (list, tuple)):
                    arr = array("f", values)
                    if sys.byteorder != "little":
                        arr.byteswap()
                    f32_bytes = arr.tobytes()
                grid_meta = (
                    {k: v for k, v in grid.items() if k != "values"}
                    if isinstance(grid, dict)
                    else grid
                )
                job["status"] = "succeeded"
                job["stage"] = None
                job["grid"] = grid_meta
                job["_values_f32"] = f32_bytes
                # Do not hold ASCII OpenDX text alongside f32 for normal grids:
                # get_dx() regenerates OpenDX on demand from grid + _values_f32.
                job["_dx"] = None if f32_bytes is not None else dx_text
                job["finishedAt"] = datetime.now(timezone.utc).isoformat()
                job["error"] = None
                self._evict_locked(protect_job_id=job_id)
        except SolverCancelledError:
            self._mark_cancelled(job_id)
        except SolverError as exc:
            with self._lock:
                job = self._jobs.get(job_id)
                if job is None:
                    return
                if job["status"] == "cancelled" or cancel_event.is_set():
                    job["status"] = "cancelled"
                    job["error"] = {"code": "cancelled", "stage": job.get("stage"), "message": "job cancelled by user"}
                else:
                    job["status"] = "failed"
                    job["error"] = exc.to_dict()
                job["stage"] = None
                job["grid"] = None
                job["_dx"] = None
                job["_values_f32"] = None
                job["finishedAt"] = datetime.now(timezone.utc).isoformat()
                self._evict_locked(protect_job_id=job_id)
        except Exception as exc:  # noqa: BLE001 - report explicit failure, never fake output
            with self._lock:
                job = self._jobs.get(job_id)
                if job is None:
                    return
                job["status"] = "failed"
                job["stage"] = None
                job["grid"] = None
                job["_dx"] = None
                job["_values_f32"] = None
                job["error"] = {
                    "code": "internal_error",
                    "message": f"{type(exc).__name__}: {str(exc)[:400]}",
                }
                job["finishedAt"] = datetime.now(timezone.utc).isoformat()
                self._evict_locked(protect_job_id=job_id)

    def _mark_cancelled(self, job_id: str) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None or job["status"] in self.TERMINAL:
                return
            job["status"] = "cancelled"
            job["stage"] = None
            job["grid"] = None
            job["_dx"] = None
            job["_values_f32"] = None
            job["error"] = {"code": "cancelled", "message": "job cancelled by user"}
            job["finishedAt"] = datetime.now(timezone.utc).isoformat()
            self._evict_locked(protect_job_id=job_id)

    @staticmethod
    def _snapshot_locked(job: dict[str, Any]) -> dict[str, Any]:
        raw_grid = job.get("grid")
        grid_meta = (
            {k: v for k, v in raw_grid.items() if k != "values"}
            if isinstance(raw_grid, dict)
            else None
        )
        return {
            "jobId": job["jobId"],
            "status": job["status"],
            "stage": job.get("stage"),
            "cacheKey": job["cacheKey"],
            "structureFingerprint": job["structureFingerprint"],
            "prepParams": job["prepParams"],
            "solverParameters": job["solverParameters"],
            "createdAt": job["createdAt"],
            "startedAt": job.get("startedAt"),
            "finishedAt": job.get("finishedAt"),
            "error": job.get("error"),
            "grid": grid_meta if job["status"] == "succeeded" else None,
            "report": (
                grid_meta["provenance"]["report"]
                if job["status"] == "succeeded"
                and isinstance(grid_meta, dict)
                and isinstance(grid_meta.get("provenance"), dict)
                and isinstance(grid_meta["provenance"].get("report"), dict)
                else None
            ),
        }

    def get(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            return self._snapshot_locked(job) if job is not None else None

    def get_dx(self, job_id: str) -> tuple[str, str] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return None
            status = job["status"]
            if status != "succeeded":
                return ("", status)
            f32_bytes = job.get("_values_f32")
            grid_meta = job.get("grid")
            raw_dx = job.get("_dx")
        # Render outside the lock; local references stay valid even if job is evicted meanwhile.
        if isinstance(f32_bytes, bytes) and isinstance(grid_meta, dict):
            rendered = _render_dx_from_f32(grid_meta, f32_bytes)
            if rendered is not None:
                return ("ok", rendered)
        if isinstance(raw_dx, str):
            return ("ok", raw_dx)
        return ("", status)

    def get_values_f32(self, job_id: str) -> tuple[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return None
            if job["status"] != "succeeded" or job.get("_values_f32") is None:
                return ("", job["status"])
            return ("ok", job["_values_f32"])

    def cancel(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return None
            if job["status"] not in self.TERMINAL:
                job["_cancel_event"].set()
                job["status"] = "cancelled"
                job["error"] = {"code": "cancelled", "message": "job cancelled by user"}
                job["finishedAt"] = datetime.now(timezone.utc).isoformat()
                self._evict_locked(protect_job_id=job_id)
        # Kill process group outside the lock so cancel never deadlocks worker cleanup.
        self._registry.kill(job_id)
        return self.get(job_id)


def _wait_for_job(manager: JobManager, job_id: str, timeout: float = 10.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        snap = manager.get(job_id)
        assert snap is not None
        if snap["status"] in JobManager.TERMINAL:
            return snap
        time.sleep(0.02)
    snap = manager.get(job_id)
    assert snap is not None
    return snap


def create_app(
    settings: ServiceSettings | None = None,
    *,
    manager: JobManager | None = None,
    capability_provider: Callable[..., dict[str, Any]] | None = None,
) -> FastAPI:
    settings = settings or ServiceSettings.from_env()

    def get_caps() -> dict[str, Any]:
        if capability_provider is not None:
            return capability_provider(limits=settings.public_limits())
        return detect_capabilities(limits=settings.public_limits())

    mgr = manager or JobManager(settings, capability_provider=lambda: get_caps())
    app = FastAPI(title="MolStudio Electrostatics Service", version="1.0.0")
    app.state.settings = settings
    app.state.manager = mgr

    origins = [
        o.strip()
        for o in os.environ.get(
            "ES_CORS_ORIGINS",
            "http://localhost:5173,http://127.0.0.1:5173,http://localhost:4173,http://127.0.0.1:4173,https://2333sky.github.io",
        ).split(",")
        if o.strip()
    ]
    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type"],
    )

    @app.middleware("http")
    async def optional_auth_and_cache_headers(request: Request, call_next):
        token = os.environ.get("ES_TOKEN", "")
        if token and request.method != "OPTIONS" and request.url.path not in ("/health", "/healthz"):
            supplied = (request.headers.get("authorization") or "").encode()
            expected = ("Bearer " + token).encode()
            if not hmac.compare_digest(supplied, expected):
                return JSONResponse({"error": "unauthorized", "message": "Invalid or missing bearer token"}, 401)
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(RequestValidationError)
    async def validation_exception_handler(_request: Request, exc: RequestValidationError):
        errors = [
            {"loc": list(e.get("loc", ())), "msg": e.get("msg", "invalid value"), "type": e.get("type", "value_error")}
            for e in exc.errors()
        ]
        first_msg = errors[0]["msg"] if errors else "invalid request parameters"
        return JSONResponse(
            status_code=422,
            content={
                "error": "invalid_parameters",
                "message": first_msg,
                "errors": errors,
            },
        )

    @app.exception_handler(ValidationError)
    async def pydantic_validation_handler(_request: Request, exc: ValidationError):
        errors = [
            {"loc": list(e.get("loc", ())), "msg": e.get("msg", "invalid value"), "type": e.get("type", "value_error")}
            for e in exc.errors()
        ]
        return JSONResponse(
            status_code=422,
            content={"error": "invalid_parameters", "message": errors[0]["msg"], "errors": errors},
        )

    @app.exception_handler(SubmissionRejected)
    async def submission_rejected_handler(_request: Request, exc: SubmissionRejected):
        return JSONResponse(
            status_code=exc.status_code,
            content={"error": exc.code, "message": exc.message, **exc.extra},
        )

    def health_payload() -> dict[str, Any]:
        caps = get_caps()
        return {
            "status": "ok" if caps["available"] else "degraded",
            "available": bool(caps["available"]),
            "missing": caps["missing"],
            "reasons": caps["reasons"],
            "versions": caps["versions"],
        }

    @app.get("/health")
    @app.get("/healthz")
    async def health():
        return JSONResponse(health_payload(), status_code=200)

    @app.get("/capabilities")
    @app.get("/v1/electrostatics/capabilities")
    async def capabilities():
        return get_caps()

    @app.post("/v1/electrostatics/jobs")
    async def submit_job(req: ElectrostaticsJobRequest):
        caps = get_caps()
        if not caps["available"]:
            return JSONResponse(
                status_code=503,
                content={
                    "error": "solver_unavailable",
                    "code": "solver_unavailable",
                    "available": False,
                    "missing": caps["missing"],
                    "reasons": caps["reasons"],
                    "message": "Electrostatics prerequisite missing: PDB2PQR + APBS service dependencies unavailable. "
                    + "; ".join(caps["reasons"]),
                    "prerequisite": "Install pinned dependencies (apbs=3.5.0, pdb2pqr=3.8.0) and start services/electrostatics.",
                },
            )
        status_code, payload = mgr.submit(req, versions=caps["versions"])
        return JSONResponse(status_code=status_code, content=payload)

    @app.get("/v1/electrostatics/jobs/{job_id}")
    async def get_job(job_id: str):
        snap = mgr.get(job_id)
        if snap is None:
            return JSONResponse(
                status_code=404, content={"error": "job_not_found", "message": f"unknown jobId {job_id}"}
            )
        return snap

    def _do_cancel(job_id: str):
        snap = mgr.cancel(job_id)
        if snap is None:
            return JSONResponse(
                status_code=404, content={"error": "job_not_found", "message": f"unknown jobId {job_id}"}
            )
        return snap

    @app.post("/v1/electrostatics/jobs/{job_id}/cancel")
    async def cancel_job(job_id: str):
        return _do_cancel(job_id)

    @app.delete("/v1/electrostatics/jobs/{job_id}")
    async def cancel_job_delete(job_id: str):
        return _do_cancel(job_id)

    @app.get("/v1/electrostatics/jobs/{job_id}/dx")
    async def get_job_dx(job_id: str):
        res = mgr.get_dx(job_id)
        if res is None:
            return JSONResponse(
                status_code=404, content={"error": "job_not_found", "message": f"unknown jobId {job_id}"}
            )
        tag, value = res
        if tag != "ok":
            return JSONResponse(
                status_code=409,
                content={"error": "job_not_succeeded", "status": value, "message": f"job status is {value}"},
            )
        return PlainTextResponse(value, media_type="text/plain; charset=utf-8")

    @app.get("/v1/electrostatics/jobs/{job_id}/values.f32")
    async def get_job_values_f32(job_id: str):
        res = mgr.get_values_f32(job_id)
        if res is None:
            return JSONResponse(
                status_code=404, content={"error": "job_not_found", "message": f"unknown jobId {job_id}"}
            )
        tag, value = res
        if tag != "ok":
            return JSONResponse(
                status_code=409,
                content={"error": "job_not_succeeded", "status": value, "message": f"job status is {value}"},
            )
        return Response(content=value, media_type="application/octet-stream")

    return app


app = create_app()
