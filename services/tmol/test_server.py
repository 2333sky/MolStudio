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
DATA = dict(pdb=PDB, operation="tmol.score")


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
            self.assertTrue(client.get("/v1/capabilities").json()["ready"])
            edit = client.post("/v1/jobs", json={**DATA, "operation": "tmol.edit"})
            self.assertEqual(edit.status_code, 422)
            for bad in (PDB.replace("  GLY", " AGLY"), PDB + PDB, "ATOM", PDB.replace(" CA ", " N  ")):
                self.assertFalse(client.post("/v1/inspect", json={"pdb": bad}).json()["ok"])
            ids = [client.post("/v1/jobs", json=DATA).json()["job_id"] for _ in range(2)]
            self.assertEqual(client.post("/v1/jobs", json=DATA).status_code, 429)
            for jid, state in zip(reversed(ids), ("queued", "running"), strict=True):
                url = "/v1/jobs/" + jid
                self.assertEqual(client.get(url).json()["state"], state)
                client.post(url + "/cancel").raise_for_status()
                self.assertEqual(client.get(url).json()["state"], "cancelled")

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
            reply = client.post("/v1/jobs", json={**DATA, "seed": seed},
                                headers={"Idempotency-Key": key})
            jid = reply.json()["job_id"]
            for _ in range(65):
                job = client.get(f"/v1/jobs/{jid}?wait_s=10").json()
                if job["finished"]:
                    break
            self.assertEqual(job["state"], "succeeded", job.get("error"))
            return job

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

    @unittest.skipUnless(os.getenv("TMOL_LIVE") == "1", "set TMOL_LIVE=1 for worker recovery")
    def test_interruption_timeout_and_replacement(self):
        auth = {"Authorization": "Bearer " + token()}
        with TestClient(app, headers=auth) as client:
            jid = client.post("/v1/jobs", json=DATA).json()["job_id"]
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
