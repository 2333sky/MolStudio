"""Isolated tests. Never open the operator's queue or read their token."""
import asyncio
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from time import sleep
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException
from fastapi.testclient import TestClient

from credentials import endpoint, token
from pool import Worker, devices
from server import app
from storage import Queue

PDB = Path(__file__).with_name("gly.pdb").read_text()
DATA = dict(structure=PDB, input_format="pdb", operation="tmol.score")
# A worker warms itself before it reports ready, so a three-glycine score now
# finishes well inside a second. The timeout case needs work that outlasts
# TMOL_TIMEOUT_S=1 on its own, not the cold start it used to lean on.
SLOW = dict(structure=(Path(__file__).with_name("fixtures") / "frag.pdb").read_text(),
            input_format="pdb", operation="tmol.relax", num_repeats=4)


class ProviderTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = tmp.name
        env = patch.dict(os.environ, TMOL_TOKEN_FILE="", TMOL_TOKEN="t" * 40,
                         TMOL_DATA_DIR=self.root, TMOL_QUEUE_LIMIT="2",
                         TMOL_DEVICES="cpu", TMOL_CACHE_S="3600", TMOL_RECYCLE="100",
                         TMOL_TIMEOUT_S="600", TMOL_RETENTION_S="3600")
        env.start()
        self.addCleanup(env.stop)

    def test_settings(self):
        for invalid in ("cuda:0,cuda", "cpu,cuda:0", "cuda:-1", "", "cuda:01"):
            with patch.dict(os.environ, TMOL_DEVICES=invalid), self.assertRaises(ValueError):
                devices()
        with patch.dict(os.environ, TMOL_DEVICES="cuda:0,cuda:1"):
            self.assertEqual(devices(), ["cuda:0", "cuda:1"])
        with patch.dict(os.environ, TMOL_TOKEN=""), self.assertRaises(RuntimeError):
            token()
        with patch.dict(os.environ, TMOL_URL="http://example.org"), self.assertRaises(ValueError):
            endpoint()

    def test_input_and_cancellation(self):
        with TestClient(app) as client:
            self.assertEqual(client.get("/v1/capabilities").status_code, 401)
            client.headers["Authorization"] = "Bearer wrong"
            self.assertEqual(client.post("/v1/jobs", json=DATA).status_code, 401)
            client.headers["Authorization"] = "Bearer " + token()
            caps = client.get("/v1/capabilities").json()
            self.assertTrue(caps["ready"])
            # The protocol string is the client's compatibility check: a browser
            # that does not know it must refuse to submit rather than guess.
            self.assertEqual(caps["protocol"], "molstudio.compute/1")
            self.assertEqual(caps["formats"], ["pdb", "cif"])
            self.assertEqual(caps["max_batch"], 16)
            self.assertIn("tmol.batch", caps["operations"])

            # A contract violation is refused before anything is queued.
            refused = [
                dict(DATA, operation="tmol.edit"),
                dict(DATA, operation="tmol.nope"),
                dict(DATA, repack_all=True),
                dict(DATA, operation="tmol.repack", repack_all=True,
                     repack=[dict(chain="A", resi="2")]),
                dict(DATA, operation="tmol.repack", repack=[dict(chain="A", resi="9")]),
                dict(DATA, pdb=PDB),
                dict(DATA, structure=None),
            ]
            for body in refused:
                self.assertEqual(client.post("/v1/jobs", json=body).status_code, 422, body)

            # `_parse_pdb` reads fixed columns from a str, so one non-ASCII
            # character before column 54 shifts every field into a different
            # but valid structure. Every PDB input of a batch is checked, not
            # only the single structure a job may carry.
            shifted = PDB.replace("ATOM      1", "ATOM      1é", 1)
            for body in (dict(DATA, structure=shifted),
                         dict(operation="tmol.batch", batch_operation="tmol.score", seed=1,
                              inputs=[dict(structure=PDB, input_format="pdb"),
                                      dict(structure=shifted, input_format="pdb")])):
                answer = client.post("/v1/jobs", json=body)
                self.assertEqual(answer.status_code, 422, body)
                self.assertEqual(answer.json()["detail"], "Expected ASCII PDB")

            for bad in (PDB.replace("  GLY", " AGLY"), PDB + PDB, "ATOM", PDB.replace(" CA ", " N  ")):
                self.assertFalse(client.post("/v1/inspect", json=dict(structure=bad, input_format="pdb")).json()["ok"])
            seen = client.post("/v1/inspect", json=dict(structure=PDB, input_format="pdb")).json()
            self.assertEqual((seen["atom_count"], seen["residue_count"], seen["identity"]), (13, 3, "auth"))
            ids = [client.post("/v1/jobs", json=DATA).json()["job_id"] for _ in range(2)]
            self.assertEqual(client.post("/v1/jobs", json=DATA).status_code, 429)
            for jid, state in zip(reversed(ids), ("queued", "running"), strict=True):
                url = "/v1/jobs/" + jid
                self.assertEqual(client.get(url).json()["state"], state)
                client.post(url + "/cancel").raise_for_status()
                self.assertEqual(client.get(url).json()["state"], "cancelled")
            # The history is paged newest first and never carries a payload or a
            # result, so a long session cannot be read back in one response.
            page = client.get("/v1/jobs?limit=1&offset=0").json()
            self.assertEqual((page["total"], page["limit"], page["offset"]), (2, 1, 0))
            self.assertEqual([entry["job_id"] for entry in page["jobs"]], [ids[1]])
            self.assertEqual(page["jobs"][0]["operation"], "tmol.score")
            self.assertNotIn("payload", page["jobs"][0])
            self.assertNotIn("result", page["jobs"][0])
            self.assertEqual(client.get("/v1/jobs?limit=1&offset=1").json()["jobs"][0]["job_id"], ids[0])
            self.assertEqual(client.get("/v1/jobs?limit=1&offset=2").json()["jobs"], [])
            self.assertEqual(client.get("/v1/jobs?state=cancelled").json()["total"], 2)
            self.assertEqual(client.get("/v1/jobs?state=succeeded").json()["total"], 0)
            self.assertEqual(client.get("/v1/jobs?limit=0").status_code, 422)
            self.assertEqual(client.get("/v1/jobs?state=nope").status_code, 422)
            # The long-poll window is a contract shared with the browser client,
            # which clamps to 30 s; a tighter server bound answered 422.
            self.assertEqual(client.get(f"/v1/jobs/{ids[0]}?wait_s=30").status_code, 200)
            self.assertEqual(client.get(f"/v1/jobs/{ids[0]}?wait_s=31").status_code, 422)
            self.assertEqual(client.get(f"/v1/jobs/{ids[0]}/artifacts/final.pdb").status_code, 404)
            # An ASCII batch is not caught by the guard: it is queued.
            self.assertEqual(client.post("/v1/jobs", json=dict(
                operation="tmol.batch", batch_operation="tmol.score", seed=1,
                inputs=[dict(structure=PDB, input_format="pdb")])).status_code, 202)

    def test_recovery_and_lock(self):
        q = Queue(self.root, 60, 2)
        with self.assertRaises(RuntimeError):
            Queue(self.root, 60, 2)
        jid = q.submit("input", "key")
        waiting = q.submit("next", None)
        for _ in range(3):
            self.assertEqual(q.claim("cpu")["id"], jid)
            q.close()
            q = Queue(self.root, 60, 2)
        try:
            self.assertEqual(q.get(jid)["state"], "failed")
            self.assertEqual(q.get(waiting)["state"], "queued")
            self.assertEqual(q.submit("input", "key"), jid)
            with self.assertRaises(HTTPException) as cm:
                q.submit("other", "key")
            self.assertEqual(cm.exception.status_code, 409)
            self.assertFalse(q.finish(jid, "succeeded", {"x": 1}))
        finally:
            q.close()

    def test_expiration(self):
        q = Queue(self.root, 60, 2)
        try:
            with patch("storage.time", return_value=1000):
                jid = q.submit("p", None)
                q.finish(jid, "succeeded", {"test": 1}, cache_key="k")
                self.assertEqual(q.cached("k", 30), {"test": 1})
                self.assertIsNone(q.cached("k", 0))
                self.assertIsNone(q.cached("other", 30))
            with patch("storage.time", return_value=1031):
                self.assertIsNone(q.cached("k", 30))
            q.trim()
            with self.assertRaises(HTTPException):
                q.get(jid)
        finally:
            q.close()

    def test_retry_is_answered_before_trimming(self):
        q = Queue(self.root, 60, 2)
        try:
            jid = q.submit("input", "key")
            q.finish(jid, "succeeded", {"test": 1})
            with patch("storage.time", return_value=10**10):
                # The job has aged past the retention window. Trimming before the
                # key lookup would delete it and resubmit the same work as a new job.
                self.assertEqual(q.submit("input", "key"), jid)
                self.assertEqual(q.get(jid)["state"], "succeeded")
                # A new submission still trims, and the aged job is gone afterwards.
                self.assertNotEqual(q.submit("other", None), jid)
                with self.assertRaises(HTTPException):
                    q.get(jid)
        finally:
            q.close()

    def test_queue_errors_do_not_end_the_serve_loop(self):
        class Broken:
            def __init__(self):
                self.broken = True
                self.claims = 0
                self.db = None

            def claim(self, device):
                self.claims += 1
                if self.broken:
                    raise sqlite3.DatabaseError("database disk image is malformed")
                return None

        class Probe(Worker):
            """A worker whose subprocess is never spawned."""

            async def start(self):
                self.proc = SimpleNamespace(returncode=None)
                self.info = {"device": self.device}

            async def stop(self):
                self.proc = SimpleNamespace(returncode=None)

        async def scenario():
            queue = Broken()
            worker = Probe("cpu", queue)
            worker.backoff = 0.01
            task = asyncio.create_task(worker.serve())
            await asyncio.sleep(0.2)
            self.assertFalse(task.done(), "a queue error must not end the serve task")
            self.assertGreaterEqual(queue.claims, 2)
            self.assertEqual(worker.fault, "DatabaseError: database disk image is malformed")
            queue.broken = False
            before = queue.claims
            await asyncio.sleep(0.5)
            self.assertFalse(task.done())
            self.assertGreater(queue.claims, before, "the loop must claim again once the queue recovers")
            self.assertIsNone(worker.fault)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task

        asyncio.run(scenario())

    def test_capabilities_expose_a_queue_fault(self):
        with TestClient(app) as client:
            client.headers["Authorization"] = "Bearer " + token()
            queue, worker = app.state.queue, app.state.workers[0]
            self.assertTrue(client.get("/v1/capabilities").json()["ready"])
            claim = queue.claim

            def broken(device):
                raise sqlite3.DatabaseError("database disk image is malformed")

            queue.claim = broken
            worker.wake.set()
            try:
                for _ in range(100):
                    caps = client.get("/v1/capabilities").json()
                    if not caps["ready"]:
                        break
                    sleep(.05)
                self.assertFalse(caps["ready"])
                self.assertEqual(caps["workers"][0]["fault"],
                                 "DatabaseError: database disk image is malformed")
                self.assertFalse(app.state.loops[0].done())
            finally:
                queue.claim = claim
                worker.wake.set()
            # The loop backs off before it retries, so allow the pending delay.
            for _ in range(600):
                caps = client.get("/v1/capabilities").json()
                if caps["ready"]:
                    break
                sleep(.05)
            self.assertTrue(caps["ready"])
            self.assertIsNone(caps["workers"][0]["fault"])

    @unittest.skipUnless(os.getenv("TMOL_LIVE") == "1", "set TMOL_LIVE=1 for real scoring")
    def test_native_reuse_and_restart(self):
        def run(client, seed, key):
            return self._run(client, {**DATA, "seed": seed}, key)

        with TestClient(app) as client:
            client.headers["Authorization"] = "Bearer " + token()
            first = run(client, 1, "first")
            second = run(client, 2, "second")
            info = client.get("/v1/capabilities").json()["workers"][0]
            self.assertEqual(info["processed"], 2)
            self.assertFalse(first["cache_hit"] or second["cache_hit"])
            self.assertAlmostEqual(first["result"]["total_score"], 7.46028, delta=.01)
            print("Native cold/warm ms:", first["result"]["compute_ms"], second["result"]["compute_ms"])
        with TestClient(app) as client:
            client.headers["Authorization"] = "Bearer " + token()
            self.assertEqual(run(client, 1, "first")["job_id"], first["job_id"])
            hit = run(client, 1, "new")
            self.assertTrue(hit["cache_hit"])
            self.assertEqual(hit["result"], first["result"])
            self.assertEqual(client.get("/v1/capabilities").json()["workers"][0]["processed"], 0)

    @unittest.skipUnless(os.getenv("TMOL_LIVE") == "1", "set TMOL_LIVE=1 for real batch scoring")
    def test_batch_reports_every_input(self):
        auth = {"Authorization": "Bearer " + token()}
        good = dict(structure=PDB, input_format="pdb")
        with TestClient(app, headers=auth) as client:
            # The same structure twice is computed once and reported twice.
            job = self._run(client, dict(operation="tmol.batch", batch_operation="tmol.score",
                                         seed=1, inputs=[good, good]))
            result = job["result"]
            self.assertEqual((result["succeeded"], result["failed"], result["duplicates"]), (2, 0, 1))
            self.assertEqual([entry["index"] for entry in result["results"]], [0, 1])
            for entry in result["results"]:
                self.assertAlmostEqual(entry["result"]["total_score"], 7.46028, delta=.01)
                self.assertIn("parse_ms", entry["result"])

            # One refused input is reported on its own; the rest still run.
            mixed = self._run(client, dict(operation="tmol.batch", batch_operation="tmol.score",
                                           seed=1, inputs=[good, dict(structure=PDB + PDB,
                                                                     input_format="pdb")]))
            entries = mixed["result"]["results"]
            self.assertEqual((mixed["result"]["succeeded"], mixed["result"]["failed"]), (1, 1))
            self.assertEqual((entries[0]["ok"], entries[1]["ok"]), (True, False))
            self.assertIsNone(entries[1]["result"])
            self.assertIn("atom", entries[1]["error"].lower())
            self.assertEqual(client.get("/v1/jobs?limit=1").json()["jobs"][0]["operation"], "tmol.batch")

            # A batch without a batch_operation is a contract violation, not a guess.
            self.assertEqual(client.post("/v1/jobs", json=dict(operation="tmol.batch",
                                                              inputs=[good])).status_code, 422)
            self.assertEqual(client.post("/v1/jobs", json=dict(operation="tmol.batch",
                                                              batch_operation="tmol.batch",
                                                              inputs=[good])).status_code, 422)

    @unittest.skipUnless(os.getenv("TMOL_LIVE") == "1", "set TMOL_LIVE=1 for real edits")
    def test_edit_artifact_matches_its_digest(self):
        import hashlib

        auth = {"Authorization": "Bearer " + token()}
        body = dict(DATA, operation="tmol.edit", replacements=[dict(chain="A", resi="2", to="VAL")])
        with TestClient(app, headers=auth) as client:
            first = self._run(client, body)
            result = first["result"]
            self.assertTrue(result["writeback"]["safe"], result["writeback"]["reason"])
            self.assertEqual(result["writeback"]["identity"], "auth")
            # The API stores content, not a second copy of the text.
            self.assertNotIn("text", result["artifacts"][0])
            sha = result["artifacts"][0]["sha256"]
            fetched = client.get(f"/v1/jobs/{first['job_id']}/artifacts/final.pdb")
            self.assertEqual(fetched.headers["X-Artifact-SHA256"], sha)
            self.assertEqual(hashlib.sha256(fetched.content).hexdigest(), sha)
            self.assertEqual(len(fetched.content), result["artifacts"][0]["size"])
            self.assertIn(b"VAL", fetched.content)

            # A cache hit references the stored content instead of resending it.
            second = self._run(client, body)
            self.assertTrue(second["cache_hit"])
            self.assertEqual(second["result"]["artifacts"], result["artifacts"])
            again = client.get(f"/v1/jobs/{second['job_id']}/artifacts/final.pdb")
            self.assertEqual(hashlib.sha256(again.content).hexdigest(), sha)

    def _run(self, client, body, key=None):
        headers = {"Idempotency-Key": key} if key else {}
        jid = client.post("/v1/jobs", json=body, headers=headers).json()["job_id"]
        for _ in range(65):
            job = client.get(f"/v1/jobs/{jid}?wait_s=10").json()
            if job["finished"]:
                break
        self.assertEqual(job["state"], "succeeded", job.get("error"))
        return job

    @unittest.skipUnless(os.getenv("TMOL_LIVE") == "1", "set TMOL_LIVE=1 for worker recovery")
    def test_interruption_timeout_and_replacement(self):
        auth = {"Authorization": "Bearer " + token()}
        with TestClient(app, headers=auth) as client:
            jid = client.post("/v1/jobs", json=SLOW).json()["job_id"]
            path = "/v1/jobs/" + jid
            self.assertEqual(client.get(path).json()["state"], "running")
        with patch.dict(os.environ, TMOL_TIMEOUT_S="1"), TestClient(app, headers=auth) as client:
            first_pid = app.state.workers[0].proc.pid
            job = client.get(path + "?wait_s=5").json()
            self.assertEqual(job["attempts"], 2)
            self.assertEqual(job["error"], "Worker timeout")
            from time import sleep
            for _ in range(100):
                caps = client.get("/v1/capabilities").json()
                if caps["ready"] and caps["workers"][0]["pid"] != first_pid:
                    break
                sleep(.2)
            self.assertTrue(caps["ready"])
            self.assertNotEqual(caps["workers"][0]["pid"], first_pid)


class HealthAndCapabilitiesReadinessTest(unittest.TestCase):
    """Readiness state machine without spawning real TMol subprocesses."""

    def setUp(self):
        self.saved_state = dict(app.state._state)
        self.addCleanup(self._restore_state)
        version_patch = patch("server.version", return_value="test-version")
        version_patch.start()
        self.addCleanup(version_patch.stop)
        app.state.auth = b"Bearer " + b"t" * 40
        self.headers = {"Authorization": "Bearer " + "t" * 40}
        # Never enter the context manager: lifespan must not spawn real workers.
        self.client = TestClient(app)

    def _restore_state(self):
        app.state._state.clear()
        app.state._state.update(self.saved_state)

    @staticmethod
    def _worker(*, has_info=True, has_proc=True, returncode=None, fault=None):
        return SimpleNamespace(
            device="cpu",
            info={"device": "cpu", "pid": 1234} if has_info else None,
            proc=SimpleNamespace(returncode=returncode) if has_proc else None,
            fault=fault,
            current=None,
            count=0,
        )

    @staticmethod
    def _loop(done=False):
        return SimpleNamespace(done=lambda: done)

    def _assert_ready(self, workers, loops, expected):
        app.state.workers = list(workers)
        app.state.loops = list(loops)
        hz = self.client.get("/healthz")
        self.assertEqual(hz.status_code, 200 if expected else 503, (len(workers), len(loops), hz.text))
        self.assertEqual(hz.json(), {"status": "ok" if expected else "degraded", "ready": expected})
        caps = self.client.get("/v1/capabilities", headers=self.headers)
        self.assertEqual(caps.status_code, 200, caps.text)
        self.assertEqual(caps.json()["ready"], expected, (len(workers), len(loops), caps.json()))
        self.assertEqual(len(caps.json()["workers"]), len(workers))

    def test_healthy_workers_are_ready_on_both_endpoints(self):
        self._assert_ready(
            [self._worker(), self._worker()],
            [self._loop(), self._loop()],
            True,
        )
        # Public healthz and authenticated capabilities keep their auth contracts.
        self.assertEqual(self.client.get("/v1/capabilities").status_code, 401)

    def test_worker_and_loop_count_mismatches_are_not_ready(self):
        cases = [
            (0, 0),
            (1, 0),  # all(zip(workers, loops)) was vacuously True for 1 worker / 0 loops
            (2, 0),
            (2, 1),  # unpaired second worker used to be silently skipped
            (1, 2),
            (0, 2),
        ]
        for n_workers, n_loops in cases:
            with self.subTest(n_workers=n_workers, n_loops=n_loops):
                self._assert_ready(
                    [self._worker() for _ in range(n_workers)],
                    [self._loop() for _ in range(n_loops)],
                    False,
                )

    def test_exited_unspawned_cold_task_done_and_fault_workers_are_not_ready(self):
        cases = {
            "worker_exited": (self._worker(returncode=1), self._loop(done=False)),
            "proc_missing": (self._worker(has_proc=False), self._loop(done=False)),
            "info_missing": (self._worker(has_info=False), self._loop(done=False)),
            "task_done": (self._worker(), self._loop(done=True)),
            # Queue fault while serve task is still running (see test_capabilities_expose_a_queue_fault).
            "fault_with_running_task": (
                self._worker(fault="DatabaseError: database disk image is malformed"),
                self._loop(done=False),
            ),
        }
        for label, (bad_worker, bad_loop) in cases.items():
            with self.subTest(case=label):
                self._assert_ready(
                    [self._worker(), bad_worker],
                    [self._loop(), bad_loop],
                    False,
                )
