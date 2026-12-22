"""Single-user Score provider. Run one ASGI process, bound to loopback."""
import asyncio
import json
import sys
from contextlib import asynccontextmanager
from importlib.metadata import version
from pathlib import Path
from typing import Literal
from uuid import uuid4

from fastapi import FastAPI, Header, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field

from engine import DEVICE, digest, inspect

jobs = {}
keys = {}
tasks = {}
slot = asyncio.Semaphore(1)


@asynccontextmanager
async def lifespan(app):
    yield
    active = list(tasks.values())
    for task in active:
        task.cancel()
    await asyncio.gather(*active, return_exceptions=True)


app = FastAPI(lifespan=lifespan)


class Structure(BaseModel):
    model_config = ConfigDict(extra="forbid")
    pdb: str = Field(min_length=1, max_length=1_000_000)


class Score(Structure):
    operation: Literal["tmol.score"]
    seed: int = Field(default=1, ge=0, le=2147483647)
    output_format: Literal["pdb", "cif"] = "pdb"  # PR #11 compatibility, no structure output


@app.get("/v1/capabilities")
async def capabilities():
    return dict(version=version("tmol"), operations=["tmol.score"], tmol_device=DEVICE,
                formats=["pdb"], protocol="molstudio.score/1", max_residues=1024)


@app.post("/v1/inspect")
async def preflight(data: Structure):
    try:
        if not data.pdb.isascii():
            raise ValueError("Expected ASCII PDB")
        atoms, refs = inspect(data.pdb)
        return dict(ok=True, atom_count=atoms, residue_count=len(refs),
                    chains=sorted({r["chain"] for r in refs}))
    except ValueError as exc:
        return dict(ok=False, blockers=[str(exc)])


async def run(job, data):
    try:
        async with slot:
            job.update(state="running")
            proc = await asyncio.create_subprocess_exec(
                sys.executable, str(Path(__file__).with_name("engine.py")),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            )
            try:
                payload = data.model_dump_json(include={"pdb", "seed"}).encode()
                out, _ = await asyncio.wait_for(proc.communicate(payload), 600)
                if proc.returncode:
                    raise RuntimeError("TMol worker failed; check server log")
                result = json.loads(out.splitlines()[-1])
                if result["input_sha256"] != digest(data.pdb):
                    raise RuntimeError("Worker input mismatch")
                job.update(state="succeeded", result=result)
            finally:
                if proc.returncode is None:
                    proc.kill()
                    await proc.wait()
    except TimeoutError:
        job.update(state="failed", error="Worker timeout")
    except Exception as exc:
        job.update(state="failed", error=str(exc))


@app.post("/v1/jobs", status_code=202)
async def submit(data: Score, idempotency_key: str | None = Header(None, max_length=128)):
    fingerprint = digest(data.model_dump_json())
    if idempotency_key and idempotency_key in keys:
        previous, jid = keys[idempotency_key]
        if previous != fingerprint:
            raise HTTPException(409, "Key reused with different input")
        return {"job_id": jid}
    report = await preflight(data)
    if not report["ok"]:
        raise HTTPException(422, report["blockers"])
    if len(tasks) >= 8:
        raise HTTPException(429, "Queue full")
    if len(jobs) >= 128:
        old = next(k for k in jobs if k not in tasks)
        del jobs[old]
        for key, (_, value) in list(keys.items()):
            if value == old:
                del keys[key]
    jid = uuid4().hex
    jobs[jid] = dict(job_id=jid, state="queued")
    if idempotency_key:
        keys[idempotency_key] = fingerprint, jid
    tasks[jid] = asyncio.create_task(run(jobs[jid], data))
    tasks[jid].add_done_callback(lambda _: tasks.pop(jid, None))
    return {"job_id": jid}


@app.get("/v1/jobs/{jid}")
async def status(jid: str, wait_s: float = Query(0, ge=0, le=10)):
    if jid not in jobs:
        raise HTTPException(404, "Unknown or expired job")
    job = jobs[jid]
    if wait_s and jid in tasks:
        await asyncio.wait([tasks[jid]], timeout=wait_s)
    return job


@app.post("/v1/jobs/{jid}/cancel")
async def cancel(jid: str):
    job = await status(jid, 0)
    if job["state"] in ("queued", "running"):
        job.update(state="cancelled")
        tasks[jid].cancel()
    return job
