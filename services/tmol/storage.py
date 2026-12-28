"""SQLite owned by one ASGI process. No transactions span an await."""
import fcntl
import json
import os
import sqlite3
from pathlib import Path
from time import time
from uuid import uuid4

from fastapi import HTTPException

from engine import digest
from workspace import initialize


class Queue:
    def __init__(self, directory, ttl, capacity):
        root = Path(directory).expanduser()
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.lock = (root / "owner.lock").open("a")
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            self.lock.close()
            raise RuntimeError("TMOL_DATA_DIR already has a queue owner") from None
        self.ttl = ttl
        self.capacity = capacity
        self.history = max(1, int(os.getenv("TMOL_PROJECT_HISTORY", "100")))
        self.db = sqlite3.connect(root / "jobs.sqlite3", timeout=30.0)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            PRAGMA journal_mode=WAL;
            PRAGMA busy_timeout=30000;
            PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS jobs (
                id TEXT PRIMARY KEY, idem TEXT UNIQUE, fingerprint TEXT NOT NULL,
                state TEXT NOT NULL, payload TEXT, created REAL, finished REAL,
                attempts INTEGER DEFAULT 0, result TEXT, error TEXT, device TEXT,
                cache_key TEXT, hit INTEGER DEFAULT 0, operation TEXT
            );
            CREATE INDEX IF NOT EXISTS by_state ON jobs(state, created);
            CREATE INDEX IF NOT EXISTS reusable ON jobs(cache_key, finished);
            CREATE TABLE IF NOT EXISTS artifacts (
                sha TEXT PRIMARY KEY, size INTEGER NOT NULL, data BLOB NOT NULL
            );
            CREATE TABLE IF NOT EXISTS job_artifacts (
                job TEXT NOT NULL, name TEXT NOT NULL, sha TEXT NOT NULL,
                PRIMARY KEY(job, name)
            );
        """)
        # A queue written before the history page existed has no operation
        # column; a finished job has dropped its payload, so it cannot be
        # recovered afterwards.
        if "operation" not in {row["name"] for row in self.db.execute("PRAGMA table_info(jobs)")}:
            self.db.execute("ALTER TABLE jobs ADD COLUMN operation TEXT")
        initialize(self.db)
        with self.db:
            self.db.execute("UPDATE jobs SET state='queued',device=NULL WHERE state='running'")
            self.db.execute("""UPDATE jobs SET state='failed', error='Interrupted repeatedly',
                finished=?, payload=NULL WHERE state='queued' AND attempts>=3""", (time(),))
            self.trim()

    def close(self):
        self.db.close()
        self.lock.close()

    def trim(self):
        """Bound the queue and the workspace rows that pin jobs.

        ``project_jobs`` keeps the newest ``TMOL_PROJECT_HISTORY`` completed
        results per ``(project, sha)``. A job that is still queued or running is
        never unpinned, so a live or shared result is never dropped while it is
        still needed. Unpinned rows then age out with the transient queue.
        """
        self.db.execute("DELETE FROM project_jobs WHERE job NOT IN (SELECT id FROM jobs)")
        self.db.execute("""DELETE FROM project_jobs WHERE rowid IN (
            SELECT pinned FROM (
                SELECT p.rowid AS pinned, ROW_NUMBER() OVER (
                    PARTITION BY p.project, p.sha ORDER BY j.created DESC, j.rowid DESC) AS rank
                FROM project_jobs p JOIN jobs j ON j.id = p.job WHERE j.finished IS NOT NULL)
            WHERE rank > ?)""", (self.history,))
        self.db.execute("DELETE FROM jobs WHERE finished < ? AND id NOT IN (SELECT job FROM project_jobs)", (time() - self.ttl,))
        self.db.execute("""DELETE FROM jobs WHERE id IN (
            SELECT id FROM jobs WHERE finished IS NOT NULL AND id NOT IN (SELECT job FROM project_jobs) ORDER BY finished DESC LIMIT -1 OFFSET 128)""")
        self.db.execute("DELETE FROM job_artifacts WHERE job NOT IN (SELECT id FROM jobs)")
        self.db.execute("DELETE FROM artifacts WHERE sha NOT IN (SELECT sha FROM job_artifacts)")

    def submit(self, payload, key, project_job=None, operation=None):
        """Enqueue a job, or answer a retry of a key this queue already accepted.

        ``key`` is the caller's idempotency token. A retry that carries it back
        with the same payload fingerprint returns the original job id and
        creates nothing, so a lost answer can be recovered by repeating the
        request. The fingerprint covers the payload only: the provenance row
        written to ``project_jobs`` belongs to the first submission and is
        deliberately neither keyed nor fingerprinted, so a retry answers with
        the original captured snapshot instead of re-attributing that job to a
        newer selection or origin. A changed payload under a reused key is a
        different job, and is refused with 409.

        The key is looked up before anything is trimmed, so a retry of a job
        that has aged past the retention window still answers with the
        original job instead of silently submitting a second one.

        ``project_job`` may be a callable; it is then read inside this
        transaction, after the key lookup and before anything is written, so
        the provenance is captured together with the job and a guard that
        raises aborts the submission.
        """
        fingerprint = digest(payload)
        with self.db:
            if key:
                prior = self.db.execute("SELECT id,fingerprint FROM jobs WHERE idem=?", (key,)).fetchone()
                if prior:
                    if prior["fingerprint"] != fingerprint:
                        raise HTTPException(409, "Key reused with different input")
                    return prior["id"]
            provenance = project_job(self.db) if callable(project_job) else project_job
            self.trim()
            count = self.db.execute("SELECT count(*) FROM jobs WHERE finished IS NULL").fetchone()[0]
            if count >= self.capacity:
                raise HTTPException(429, "Queue full")
            jid = uuid4().hex
            self.db.execute("""INSERT INTO jobs(id,idem,fingerprint,state,payload,created,operation)
                VALUES(?,?,?,'queued',?,?,?)""", (jid, key or None, fingerprint, payload, time(), operation))
            if provenance:
                self.db.execute("INSERT INTO project_jobs VALUES(?,?,?,?,?,?)", (jid, *provenance))
            return jid

    def claim(self, device):
        with self.db:
            row = self.db.execute("""SELECT id,payload,fingerprint FROM jobs
                WHERE state='queued' ORDER BY created,rowid LIMIT 1""").fetchone()
            if row:
                self.db.execute("""UPDATE jobs SET state='running',attempts=attempts+1,
                    device=? WHERE id=?""", (device, row["id"]))
            return row

    def cached(self, key, lifetime):
        if lifetime:
            row = self.db.execute("""SELECT result FROM jobs WHERE cache_key=?
                AND state='succeeded' AND hit=0 AND finished>? ORDER BY finished DESC LIMIT 1""",
                                  (key, time() - min(lifetime, self.ttl))).fetchone()
            if row:
                return json.loads(row["result"])

    def finish(self, jid, state, result=None, error=None, cache_key=None, hit=False, artifacts=()):
        with self.db:
            changed = self.db.execute("""UPDATE jobs SET state=?,result=?,error=?,finished=?,
                payload=NULL,cache_key=?,hit=? WHERE id=? AND finished IS NULL""",
                (state, json.dumps(result, allow_nan=False) if result else None,
                 error, time(), cache_key, hit, jid)).rowcount
            if changed:
                for name, sha, data in artifacts:
                    if data is not None:
                        self.db.execute("INSERT OR IGNORE INTO artifacts(sha,size,data) VALUES(?,?,?)",
                                        (sha, len(data), data))
                    if not self.db.execute("SELECT 1 FROM artifacts WHERE sha=?", (sha,)).fetchone():
                        raise ValueError(f"Artifact content for {name} is gone")
                    self.db.execute("INSERT OR REPLACE INTO job_artifacts(job,name,sha) VALUES(?,?,?)",
                                    (jid, name, sha))
            self.trim()
            return changed

    def artifact(self, jid, name):
        row = self.db.execute("""SELECT a.sha AS sha, a.data AS data FROM job_artifacts j
            JOIN artifacts a ON a.sha = j.sha WHERE j.job=? AND j.name=?""", (jid, name)).fetchone()
        if row is None:
            raise HTTPException(404, "Unknown or expired artifact")
        return row["sha"], row["data"]

    def get(self, jid):
        row = self.db.execute("""SELECT id AS job_id,state,created,finished,attempts,
            result,error,device,hit FROM jobs WHERE id=?""", (jid,)).fetchone()
        if row is None:
            raise HTTPException(404, "Unknown or expired job")
        data = dict(row)
        data["cache_hit"] = bool(data.pop("hit"))
        if data["result"]:
            data["result"] = json.loads(data["result"])
        return data

    def page(self, limit, offset, state=None):
        """One page of job summaries, newest first; payloads and results stay out."""
        clause, args = ("WHERE state=?", (state,)) if state else ("", ())
        total = self.db.execute(f"SELECT count(*) FROM jobs {clause}", args).fetchone()[0]
        rows = self.db.execute(f"""SELECT id AS job_id,state,operation,created,finished,
            attempts,error,device,hit FROM jobs {clause}
            ORDER BY created DESC,rowid DESC LIMIT ? OFFSET ?""", (*args, limit, offset)).fetchall()
        jobs = []
        for row in rows:
            data = dict(row)
            data["cache_hit"] = bool(data.pop("hit"))
            jobs.append(data)
        return total, jobs
