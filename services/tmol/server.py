"""Single-tenant Linux compute provider. One ASGI process per data directory."""
import asyncio
import hmac
import json
import os
from contextlib import asynccontextmanager
from importlib.metadata import version
from typing import Literal

from fastapi import FastAPI, Header, HTTPException, Query
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field

from credentials import token
from engine import (BATCH_OPERATIONS, COMPONENT_SUPPORT, MAX_ATOMS, MAX_BATCH, MAX_RESIDUES,
                    OPERATIONS, inspect, validate)
from pool import Worker, devices, number
from storage import Queue
from workspace import router

PROTOCOL = "molstudio.compute/1"
MEDIA_TYPES = {"pdb": "chemical/x-pdb", "cif": "chemical/x-cif"}


@asynccontextmanager
async def lifespan(app):
    app.state.auth = ("Bearer " + token()).encode()
    queue = Queue(os.getenv("TMOL_DATA_DIR", "~/.local/state/molstudio-tmol"),
                  number("TMOL_RETENTION_S", 604800), number("TMOL_QUEUE_LIMIT", 32))
    app.state.queue = queue
    workers, loops = [], []
    try:
        workers = [Worker(device, queue) for device in devices()]
        app.state.workers = workers
        for worker in workers:
            await worker.start()
        loops = [asyncio.create_task(worker.serve()) for worker in workers]
        app.state.loops = loops
        yield
    finally:
        for task in loops:
            task.cancel()
        await asyncio.gather(*loops, return_exceptions=True)
        for worker in workers:
            await worker.stop()
        queue.close()


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None)

_cors_origins = [o.strip() for o in os.getenv("TMOL_CORS_ORIGINS", "").split(",") if o.strip()]
if _cors_origins:
    from fastapi.middleware.cors import CORSMiddleware
    app.add_middleware(
        CORSMiddleware,
        allow_origins=_cors_origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type", "Idempotency-Key"],
    )

app.include_router(router)


@app.middleware("http")
async def authenticate(request, call_next):
    if request.method == "OPTIONS" or request.url.path == "/healthz":
        return await call_next(request)
    supplied = request.headers.get("authorization", "").encode()
    if not hmac.compare_digest(supplied, app.state.auth):
        return JSONResponse({"detail": "Unauthorized"}, 401, headers={"WWW-Authenticate": "Bearer"})
    response = await call_next(request)
    response.headers["Cache-Control"] = "no-store"
    return response


def workers_ready(workers, loops):
    """True iff every worker has a live process, warm info, no fault and a running serve task."""
    workers = workers or []
    loops = loops or []
    if not workers or len(workers) != len(loops):
        return False
    return all(
        w.info and w.proc and w.proc.returncode is None and not task.done() and not w.fault
        for w, task in zip(workers, loops)
    )


@app.get("/healthz")
async def healthz():
    workers = getattr(app.state, "workers", [])
    loops = getattr(app.state, "loops", [])
    ready = workers_ready(workers, loops)
    return JSONResponse({"status": "ok" if ready else "degraded", "ready": ready}, status_code=200 if ready else 503)


@app.get("/v1/capabilities")
async def capabilities():
    workers = getattr(app.state, "workers", None) or []
    ready = workers_ready(workers, getattr(app.state, "loops", None))
    return dict(version=version("tmol"), operations=list(OPERATIONS),
                tmol_device=",".join(w.device for w in workers), ready=ready,
                workers=[dict(**(w.info or {"device": w.device}), processed=w.count,
                              busy=w.current is not None, fault=w.fault) for w in workers],
                formats=["pdb", "cif"], protocol=PROTOCOL,
                max_residues=MAX_RESIDUES, max_atoms=MAX_ATOMS, max_batch=MAX_BATCH,
                component_support=COMPONENT_SUPPORT)


class Structure(BaseModel):
    model_config = ConfigDict(extra="forbid")
    structure: str = Field(min_length=1, max_length=1_000_000)
    input_format: Literal["pdb", "cif"] = "pdb"


class ResidueRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    chain: str = Field(min_length=1, max_length=4)
    resi: str = Field(pattern=r"^-?\d+[A-Za-z]?$")


class Replacement(ResidueRef):
    to: str = Field(pattern=r"^[A-Z]{3}$")


class Group(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=64)
    residues: list[ResidueRef] = Field(min_length=1, max_length=MAX_RESIDUES)


class BatchInput(Structure):
    pass


class Task(BaseModel):
    model_config = ConfigDict(extra="forbid")
    operation: Literal[OPERATIONS]
    structure: str | None = Field(default=None, max_length=1_000_000)
    input_format: Literal["pdb", "cif"] = "pdb"
    seed: int = Field(default=1, ge=0, le=2147483647)
    output_format: Literal["pdb", "cif"] = "pdb"
    replacements: list[Replacement] = Field(default_factory=list, max_length=MAX_RESIDUES)
    repack: list[ResidueRef] = Field(default_factory=list, max_length=MAX_RESIDUES)
    repack_all: bool = False
    shell_angstrom: float | None = Field(default=None, ge=0, le=30)
    groups: list[Group] = Field(default_factory=list, max_length=64)
    space: Literal["cartesian", "chi"] = "cartesian"
    max_iterations: int | None = Field(default=None, ge=1, le=100000)
    num_repeats: int = Field(default=2, ge=1, le=8)
    batch_operation: Literal[BATCH_OPERATIONS] | None = None
    inputs: list[BatchInput] = Field(default_factory=list, max_length=MAX_BATCH)


@app.post("/v1/inspect")
async def preflight(data: Structure):
    try:
        if data.input_format == "pdb" and not data.structure.isascii():
            raise ValueError("Expected ASCII PDB")
        atoms, refs = await asyncio.to_thread(inspect, data.structure, data.input_format)
        return dict(ok=True, atom_count=atoms, residue_count=len(refs),
                    chains=sorted({ref["chain"] for ref in refs}),
                    identity=refs[0]["authority"])
    except ValueError as exc:
        return dict(ok=False, blockers=[str(exc)])


@app.post("/v1/jobs", status_code=202)
async def submit(data: Task, idempotency_key: str | None = Header(None, max_length=128)):
    request = data.model_dump(mode="json", exclude_none=True)
    try:
        # `_parse_pdb` reads fixed columns from a str, so one non-ASCII
        # character before column 54 shifts every field into a different but
        # valid structure. Every PDB input is checked, not only a single one.
        if request.get("input_format") == "pdb" and request.get("structure") and not request["structure"].isascii():
            raise ValueError("Expected ASCII PDB")
        for item in request.get("inputs") or []:
            if item.get("input_format", "pdb") == "pdb" and not item["structure"].isascii():
                raise ValueError("Expected ASCII PDB")
        validate(request)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None
    payload = json.dumps(request, sort_keys=True, separators=(",", ":"))
    jid = app.state.queue.submit(payload, idempotency_key, operation=request["operation"])
    for worker in app.state.workers:
        worker.wake.set()
    return {"job_id": jid}


JOB_STATES = Literal["queued", "running", "succeeded", "failed", "cancelled"]


@app.get("/v1/jobs")
async def history(limit: int = Query(20, ge=1, le=100), offset: int = Query(0, ge=0),
                  state: JOB_STATES | None = None):
    """Newest-first page of job summaries; payloads and results are never paged."""
    total, jobs = app.state.queue.page(limit, offset, state)
    return dict(total=total, limit=limit, offset=offset, jobs=jobs)


@app.get("/v1/jobs/{jid}")
async def status(jid: str, wait_s: float = Query(0, ge=0, le=30)):
    loop = asyncio.get_running_loop()
    end = loop.time() + wait_s
    while True:
        job = app.state.queue.get(jid)
        remaining = end - loop.time()
        if job["finished"] is not None or remaining <= 0:
            return job
        await asyncio.sleep(min(remaining, 0.2))


@app.get("/v1/jobs/{jid}/artifacts/{name}")
async def artifact(jid: str, name: str):
    sha, data = app.state.queue.artifact(jid, name)
    return Response(content=data, media_type=MEDIA_TYPES.get(name.rsplit(".", 1)[-1], "application/octet-stream"),
                    headers={"X-Artifact-SHA256": sha})


@app.post("/v1/jobs/{jid}/cancel")
async def cancel(jid: str):
    queue = app.state.queue
    if queue.finish(jid, "cancelled"):
        for worker in app.state.workers:
            if worker.current == jid:
                worker.active.cancel()
    return queue.get(jid)
