"""Persistent project records. One provider credential is one trust domain."""
import asyncio
import json
from time import time
from typing import Annotated

from fastapi import APIRouter, HTTPException, Path, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from engine import digest, inspect
from pool import number

router = APIRouter(prefix="/v1/projects")
Project = Annotated[str, Path(pattern=r"^[A-Za-z0-9_-]{1,96}$")]
StructureId = Annotated[str, Path(pattern=r"^[a-f0-9]{64}$")]

# Atom keys per (project, sha), oldest evicted first. A structure is immutable,
# so its key set only has to be parsed once; an upload drops the entry again.
_ATOMS = {}
_ATOMS_LIMIT = 64


def initialize(db):
    db.executescript("""
        CREATE TABLE IF NOT EXISTS structures(
          project TEXT, sha TEXT, name TEXT, pdb TEXT, selection TEXT DEFAULT '[]',
          revision INTEGER DEFAULT 0, origin TEXT, updated REAL,
          PRIMARY KEY(project,sha)
        );
        CREATE TABLE IF NOT EXISTS project_jobs(
          job TEXT PRIMARY KEY, project TEXT, sha TEXT, origin TEXT, selection TEXT, revision INTEGER
        );
        CREATE INDEX IF NOT EXISTS project_history ON project_jobs(project,sha);
    """)


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")
    origin: str = Field(min_length=1, max_length=96)


class Upload(Input):
    name: str = Field(min_length=1, max_length=200)
    pdb: str = Field(min_length=1, max_length=1_000_000)


class Selection(Input):
    revision: int = Field(ge=0)
    keys: list[Annotated[str, Field(max_length=64)]] = Field(max_length=10000)


class Run(Input):
    seed: int = Field(default=1, ge=0, le=2147483647)
    request_id: str = Field(min_length=1, max_length=128)
    revision: int


class StaleRevision(Exception):
    """The revision the client flushed is no longer the structure's revision."""

    def __init__(self, revision):
        super().__init__(revision)
        self.revision = revision


def structure(db, project, sha):
    row = db.execute("SELECT * FROM structures WHERE project=? AND sha=?", (project, sha)).fetchone()
    if not row:
        raise HTTPException(404, "Unknown project structure")
    return row


def atom_keys(pdb):
    for line in pdb.splitlines():
        if line[:6].strip() == "ATOM":
            yield ":".join((line[21].strip(), str(int(line[22:26])) + line[26].strip(),
                            line[17:20].strip(), line[12:16].strip()))


async def atom_key_set(db, project, sha):
    """Atom keys of a structure, parsed once per (project, sha) and off the loop."""
    cached = _ATOMS.get((project, sha))
    if cached is None:
        row = db.execute("SELECT pdb FROM structures WHERE project=? AND sha=?", (project, sha)).fetchone()
        if not row:
            raise HTTPException(404, "Unknown project structure")
        cached = await asyncio.to_thread(frozenset, atom_keys(row["pdb"]))
        if len(_ATOMS) >= _ATOMS_LIMIT:
            del _ATOMS[next(iter(_ATOMS))]
        _ATOMS[(project, sha)] = cached
    return cached


@router.get("")
async def projects(request: Request):
    db = request.app.state.queue.db
    return {"projects": [dict(r) for r in db.execute(
        "SELECT project,count(*) AS structures,max(updated) AS updated FROM structures "
        "GROUP BY project ORDER BY updated DESC")]}


@router.get("/{project}")
async def catalog(request: Request, project: Project):
    db = request.app.state.queue.db
    return {"project": project, "structures": [dict(r) for r in db.execute(
        "SELECT sha,name,revision,updated FROM structures WHERE project=? ORDER BY updated DESC", (project,))]}


@router.post("/{project}/structures")
async def upload(request: Request, project: Project, data: Upload):
    if not data.pdb.isascii():
        raise HTTPException(422, "Expected ASCII PDB")
    try:
        await asyncio.to_thread(inspect, data.pdb, "pdb")
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    sha = digest(data.pdb)
    db = request.app.state.queue.db
    limit = number("TMOL_PROJECT_STRUCTURES", 64)
    _ATOMS.pop((project, sha), None)
    with db:
        known = db.execute("SELECT 1 FROM structures WHERE project=? AND sha=?", (project, sha)).fetchone()
        if not known:
            stored = db.execute("SELECT count(*) FROM structures WHERE project=?", (project,)).fetchone()[0]
            if stored >= limit:
                raise HTTPException(429, f"Project structure limit reached ({limit})")
        db.execute("INSERT OR IGNORE INTO structures(project,sha,name,pdb,origin,updated) VALUES(?,?,?,?,?,?)",
                   (project, sha, data.name, data.pdb, data.origin, time()))
    return {"project": project, "sha": sha}


@router.get("/{project}/structures/{sha}")
async def snapshot(request: Request, project: Project, sha: StructureId, include_pdb: bool = False):
    db = request.app.state.queue.db
    row = dict(structure(db, project, sha))
    if not include_pdb:
        del row["pdb"]
    row["selection"] = json.loads(row["selection"])
    row["jobs"] = [dict(r) for r in db.execute("""
        SELECT j.id AS job_id,j.state,j.created,j.finished,j.error,j.device,j.hit AS cache_hit,
               p.origin,p.revision,json_extract(j.result,'$.total_score') AS total
        FROM project_jobs p JOIN jobs j ON p.job=j.id WHERE p.project=? AND p.sha=?
        ORDER BY j.created DESC LIMIT 100""", (project, sha))]
    return row


@router.put("/{project}/structures/{sha}/selection")
async def select(request: Request, project: Project, sha: StructureId, data: Selection):
    db = request.app.state.queue.db
    keys = sorted(set(data.keys))
    if not set(keys).issubset(await atom_key_set(db, project, sha)):
        raise HTTPException(422, "Atom key does not exist in this structure")
    with db:
        changed = db.execute("""UPDATE structures SET selection=?,revision=revision+1,origin=?,updated=?
            WHERE project=? AND sha=? AND revision=?""",
            (json.dumps(keys), data.origin, time(), project, sha, data.revision)).rowcount
        if not changed:
            raise HTTPException(409, "Selection changed. Read the current revision before retrying.")
    return {"revision": data.revision + 1, "selection": keys}


@router.post("/{project}/structures/{sha}/score", status_code=202)
async def submit(request: Request, project: Project, sha: StructureId, data: Run):
    """Score the whole shared structure and record the selection it was asked for.

    The idempotency key is (project, structure, request_id), so a retry of a
    submission whose answer was lost returns the original job. That job's
    provenance — origin, selection and revision — is the snapshot captured when
    it was first submitted, and a retry never re-attributes it: reusing the
    request id after the shared selection or the origin changed is a retry of
    the original captured snapshot, not a new score of the current one. Only the
    payload is fingerprinted, so a changed seed under a reused key is refused
    with 409 instead of silently returning the earlier job.
    """
    q = request.app.state.queue
    row = structure(q.db, project, sha)
    payload = json.dumps({"operation": "tmol.score", "structure": row["pdb"], "input_format": "pdb",
                          "seed": data.seed, "output_format": "pdb"},
                         sort_keys=True, separators=(",", ":"))
    key = "\0project:" + digest(json.dumps([project, sha, data.request_id]))

    def capture(db):
        # Read inside the queue's transaction, after the idempotency lookup: a
        # retry answers with the original job, a revision the client did not
        # flush is refused, and only a matching revision is captured — so the
        # recorded revision is the one this job is created against, never one
        # that landed around it.
        current = structure(db, project, sha)
        if data.revision != current["revision"]:
            raise StaleRevision(current["revision"])
        return (project, sha, data.origin, current["selection"], current["revision"])

    try:
        jid = q.submit(payload, key, capture, operation="tmol.score")
    except StaleRevision as stale:
        return JSONResponse({"detail": "stale_revision", "revision": stale.revision}, status_code=409)
    for worker in request.app.state.workers:
        worker.wake.set()
    return {"job_id": jid}


@router.get("/{project}/structures/{sha}/jobs/{jid}")
async def result(request: Request, project: Project, sha: StructureId, jid: str):
    queue = request.app.state.queue
    row = queue.db.execute("SELECT * FROM project_jobs WHERE project=? AND sha=? AND job=?",
                           (project, sha, jid)).fetchone()
    if not row:
        raise HTTPException(404, "Unknown project job")
    return dict(**queue.get(jid), origin=row["origin"], selection=json.loads(row["selection"]),
                revision=row["revision"], sha=sha, project=project)
