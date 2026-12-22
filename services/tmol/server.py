"""Single-tenant Linux Score provider. One ASGI process per data directory."""
import asyncio
import hmac
import os
from contextlib import asynccontextmanager
from importlib.metadata import version
from typing import Literal

from fastapi import FastAPI, Header, HTTPException, Query
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from credentials import token
from engine import inspect
from pool import Worker, devices, number
from storage import Queue
from workspace import router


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


app.include_router(router)


@app.middleware("http")
async def authenticate(request, call_next):
    supplied = request.headers.get("authorization", "").encode()
    if not hmac.compare_digest(supplied, app.state.auth):
        return JSONResponse({"detail": "Unauthorized"}, 401, headers={"WWW-Authenticate": "Bearer"})
    response = await call_next(request)
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/v1/capabilities")
async def capabilities():
    workers = app.state.workers
    ready = all(w.info and w.proc.returncode is None and not task.done() and not w.fault
                for w, task in zip(workers, app.state.loops))
    return dict(version=version("tmol"), operations=["tmol.score"],
                tmol_device=",".join(w.device for w in workers), ready=ready,
                workers=[dict(**(w.info or {"device": w.device}), processed=w.count,
                              busy=w.current is not None, fault=w.fault) for w in workers],
                formats=["pdb"], protocol="molstudio.score/1", max_residues=1024)


class Structure(BaseModel):
    model_config = ConfigDict(extra="forbid")
    pdb: str = Field(min_length=1, max_length=1_000_000)


class Score(Structure):
    operation: Literal["tmol.score"]
    seed: int = Field(default=1, ge=0, le=2147483647)
    output_format: Literal["pdb", "cif"] = "pdb"  # PR #11 compatibility, no structure output


@app.post("/v1/inspect")
async def preflight(data: Structure):
    try:
        if not data.pdb.isascii():
            raise ValueError("Expected ASCII PDB")
        atoms, refs = await asyncio.to_thread(inspect, data.pdb)
        return dict(ok=True, atom_count=atoms, residue_count=len(refs),
                    chains=sorted({r["chain"] for r in refs}))
    except ValueError as exc:
        return dict(ok=False, blockers=[str(exc)])


@app.post("/v1/jobs", status_code=202)
async def submit(data: Score, idempotency_key: str | None = Header(None, max_length=128)):
    report = await preflight(data)
    if not report["ok"]:
        raise HTTPException(422, report["blockers"])
    payload = data.model_dump_json(include={"pdb", "seed"})
    jid = app.state.queue.submit(payload, idempotency_key)
    for worker in app.state.workers:
        worker.wake.set()
    return {"job_id": jid}


@app.get("/v1/jobs/{jid}")
async def status(jid: str, wait_s: float = Query(0, ge=0, le=10)):
    loop = asyncio.get_running_loop()
    end = loop.time() + wait_s
    while True:
        job = app.state.queue.get(jid)
        remaining = end - loop.time()
        if job["finished"] is not None or remaining <= 0:
            return job
        await asyncio.sleep(min(remaining, 0.2))


@app.post("/v1/jobs/{jid}/cancel")
async def cancel(jid: str):
    queue = app.state.queue
    if queue.finish(jid, "cancelled"):
        for worker in app.state.workers:
            if worker.current == jid:
                worker.active.cancel()
    return queue.get(jid)
