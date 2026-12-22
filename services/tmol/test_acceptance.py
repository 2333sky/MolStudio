"""Deployment and recovery acceptance for a real provider process.

Every case starts the service the way an operator does — a uvicorn process with
its own data directory, token and port — and drives it over HTTP, so what is
checked is the deployed service and its real native worker, not an in-process
stand-in.

The CPU profile runs anywhere a CPU build is installed. The CUDA profile needs
a CUDA build and a visible device and skips otherwise: a CPU run is not CUDA
evidence, so the CUDA cases also assert that the worker reported a cuda device,
a positive `peak_allocated_bytes`, and energies within the documented
cross-device drift of the reference recorded on CPU. The multi-worker case needs
two visible CUDA devices, because the configuration refuses duplicate or mixed
devices.

The timeout and cancel cases need a probe job that outlasts a one-second
timeout on the profile's hardware; they skip, with the measured time, when it
does not.

Run with TMOL_LIVE=1.
"""
import json
import os
import socket
import subprocess
import sys
import tempfile
import unittest
from math import isfinite
from pathlib import Path
from time import monotonic, sleep

import httpx

ROOT = Path(__file__).resolve().parent
GLY = (ROOT / "gly.pdb").read_text()
FRAG = (ROOT / "fixtures" / "frag.pdb").read_text()
LABEL_CIF = (ROOT / "fixtures" / "label_only.cif").read_text()
CRN = (ROOT / "fixtures" / "1crn.cif").read_text()
UPSTREAM = json.loads((ROOT / "fixtures" / "upstream_reference.json").read_text())

LIVE = os.getenv("TMOL_LIVE") == "1"
SCORE = dict(operation="tmol.score", structure=GLY, input_format="pdb", seed=1, output_format="pdb")
# A probe job that outlasts a one-second timeout on CPU; the timeout and cancel
# cases skip when a device computes it faster than that.
SLOW = dict(operation="tmol.relax", structure=FRAG, input_format="pdb", seed=1,
            output_format="pdb", num_repeats=8)
SLOW_ENOUGH_MS = 2000


def cuda_devices():
    """Indices of the visible CUDA devices, empty when this host has none."""
    try:
        import torch
        import tmol
    except Exception:
        return []
    if not (torch.cuda.is_available() and tmol.has_cuda()):
        return []
    return list(range(torch.cuda.device_count()))


def free_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


class Provider:
    """One provider process, started the way an operator starts it."""

    def __init__(self, devices, directory, **overrides):
        self.port = free_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.log_path = Path(directory) / "provider.log"
        self.log = self.log_path.open("w")
        env = dict(os.environ, TMOL_TOKEN="accept-" + "0" * 32, TMOL_DATA_DIR=str(directory),
                   TMOL_DEVICES=devices, TMOL_URL=self.base, NO_PROXY="127.0.0.1,localhost",
                   PYTHONUNBUFFERED="1", **overrides)
        env.pop("TMOL_TOKEN_FILE", None)
        self.process = subprocess.Popen(
            [sys.executable, "-m", "uvicorn", "server:app", "--app-dir", str(ROOT),
             "--host", "127.0.0.1", "--port", str(self.port), "--log-level", "warning"],
            env=env, cwd=str(ROOT), stdout=self.log, stderr=subprocess.STDOUT)
        self.client = httpx.Client(headers={"Authorization": "Bearer " + env["TMOL_TOKEN"]},
                                   timeout=60, trust_env=False)
        self.closed = False

    def tail(self, lines=40):
        self.log.flush()
        return "\n".join(self.log_path.read_text().splitlines()[-lines:])

    def wait_ready(self, timeout=600):
        deadline = monotonic() + timeout
        while monotonic() < deadline:
            if self.process.poll() is not None:
                raise RuntimeError(f"provider exited with {self.process.returncode}: {self.tail()}")
            try:
                reply = self.client.get(f"{self.base}/v1/capabilities")
                if reply.status_code == 200 and reply.json().get("ready"):
                    return reply.json()
            except httpx.HTTPError:
                pass
            sleep(0.25)
        raise RuntimeError(f"provider did not become ready: {self.tail()}")

    def wait_exit(self, timeout=600):
        deadline = monotonic() + timeout
        while self.process.poll() is None and monotonic() < deadline:
            sleep(0.25)
        return self.process.poll()

    def capabilities(self):
        return self.call("GET", "capabilities").json()

    def call(self, method, path, **kwargs):
        return self.client.request(method, f"{self.base}/v1/{path}", **kwargs)

    def submit(self, body, key=None):
        reply = self.call("POST", "jobs", json=body,
                          headers={"Idempotency-Key": key} if key else {})
        reply.raise_for_status()
        return reply.json()["job_id"]

    def job(self, jid):
        reply = self.call("GET", f"jobs/{jid}")
        reply.raise_for_status()
        return reply.json()

    def wait_for(self, jid, predicate, timeout=900):
        deadline = monotonic() + timeout
        job = self.job(jid)
        while not predicate(job):
            if monotonic() > deadline:
                raise RuntimeError(f"job {jid} stayed {job['state']}: {self.tail()}")
            sleep(0.2)
            job = self.job(jid)
        return job

    def wait(self, jid, timeout=900):
        return self.wait_for(jid, lambda job: job["finished"] is not None, timeout)

    def cancel(self, jid):
        reply = self.call("POST", f"jobs/{jid}/cancel")
        reply.raise_for_status()
        return reply.json()

    def wait_worker_replaced(self, old_pid, timeout=600):
        deadline = monotonic() + timeout
        while monotonic() < deadline:
            capabilities = self.capabilities()
            if capabilities["ready"] and capabilities["workers"][0]["pid"] != old_pid:
                return capabilities
            sleep(0.5)
        raise RuntimeError("the worker was not replaced")

    def close(self):
        if self.closed:
            return
        self.closed = True
        self.client.close()
        self.process.terminate()
        try:
            self.process.wait(timeout=60)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=60)
        self.log.close()


class ProfileChecks:
    """One device profile, checked end to end through the HTTP API.

    Mixed into a TestCase per profile so the shared cases run once per device
    and the mixin itself is never collected as a suite.
    """

    devices = "cpu"
    profile = "cpu"
    slow_ms = None

    def directory(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        return tmp.name

    def start(self, directory, **overrides):
        provider = Provider(self.devices, directory, **overrides)
        self.addCleanup(provider.close)
        return provider

    def tolerance(self, value):
        """A CPU run reproduces the reference; another device may drift."""
        if self.profile == "cpu":
            return 0.005
        return 0.05 + abs(value) * 1e-2

    def assert_device_evidence(self, capabilities, result):
        worker = capabilities["workers"][0]
        self.assertEqual(result["device"], self.devices)
        if self.profile == "cpu":
            # Only a CUDA worker reports device memory, so a CPU result can
            # never be mistaken for a CUDA one.
            self.assertNotIn("peak_allocated_bytes", result)
            self.assertIsNone(worker.get("gpu"))
        else:
            self.assertGreater(result["peak_allocated_bytes"], 0)
            self.assertTrue(worker["gpu"])
            self.assertTrue(worker["cuda_runtime"])

    def assert_numbers(self, result):
        expected = UPSTREAM["cases"]["gly"]
        self.assertTrue(result["identity"]["verified"], result["identity"]["reason"])
        self.assertTrue(isfinite(result["total_score"]))
        self.assertAlmostEqual(result["total_score"], expected["total_score"],
                               delta=self.tolerance(expected["total_score"]))
        self.assertAlmostEqual(sum(term["value"] for term in result["terms"]),
                               result["total_score"], delta=self.tolerance(result["total_score"]))
        self.assertEqual([(row["chain"], row["resi"], row["resn"]) for row in result["residues"]],
                         [(row["chain"], row["resi"], row["resn"]) for row in expected["per_residue"]])
        for reported, reference in zip(result["residues"], expected["per_residue"], strict=True):
            self.assertAlmostEqual(reported["score"], reference["score"],
                                   delta=self.tolerance(reference["score"]))

    def probe_slow_job_ms(self):
        """How long the probe job computes here, measured once per profile."""
        if type(self).slow_ms is None:
            with tempfile.TemporaryDirectory() as directory:
                provider = Provider(self.devices, directory, TMOL_CACHE_S="0")
                try:
                    provider.wait_ready()
                    job = provider.wait(provider.submit(SLOW))
                    type(self).slow_ms = job["result"]["compute_ms"]
                finally:
                    provider.close()
        return type(self).slow_ms

    def require_a_slow_probe_job(self):
        measured = self.probe_slow_job_ms()
        if measured < SLOW_ENOUGH_MS:
            self.skipTest(f"the probe job computes in {measured} ms here, which cannot outlast a "
                          "one-second timeout; raise num_repeats for this device")

    def test_the_deployment_reports_the_device_and_the_numbers_it_computed(self):
        provider = self.start(self.directory(), TMOL_CACHE_S="0")
        capabilities = provider.wait_ready()
        self.assertEqual(capabilities["protocol"], "molstudio.compute/1")
        self.assertEqual(capabilities["tmol_device"], self.devices)
        self.assertEqual([worker["device"] for worker in capabilities["workers"]], [self.devices])
        self.assertTrue(capabilities["workers"][0]["warmup"]["ok"],
                        capabilities["workers"][0]["warmup"]["error"])
        # An unauthenticated caller must not reach the queue.
        anonymous = httpx.get(f"{provider.base}/v1/capabilities", timeout=10, trust_env=False)
        self.assertEqual(anonymous.status_code, 401)

        job = provider.wait(provider.submit(SCORE))
        self.assertEqual(job["state"], "succeeded", job.get("error"))
        self.assertFalse(job["cache_hit"])
        self.assertGreater(job["result"]["peak_rss_bytes"], 0)
        self.assert_device_evidence(capabilities, job["result"])
        self.assert_numbers(job["result"])

    def test_an_interrupted_job_runs_again_and_a_finished_job_does_not_change(self):
        directory = self.directory()
        provider = self.start(directory, TMOL_CACHE_S="0")
        provider.wait_ready()
        finished = provider.wait(provider.submit(SCORE, key="kept"))
        self.assertEqual(finished["state"], "succeeded", finished.get("error"))
        interrupted = provider.submit(SLOW, key="interrupted")
        provider.wait_for(interrupted, lambda job: job["state"] == "running")

        provider.close()  # the operator restarts the service mid-job
        provider = self.start(directory, TMOL_CACHE_S="0")
        provider.wait_ready()

        again = provider.wait(interrupted)
        self.assertEqual(again["state"], "succeeded", again.get("error"))
        self.assertGreaterEqual(again["attempts"], 2)
        kept = provider.job(finished["job_id"])
        self.assertEqual((kept["state"], kept["attempts"], kept["result"]),
                         (finished["state"], finished["attempts"], finished["result"]))
        # The idempotency key still answers with the job it created.
        self.assertEqual(provider.submit(SCORE, key="kept"), finished["job_id"])

    def test_a_timeout_fails_the_job_and_a_replacement_worker_serves_the_next_one(self):
        self.require_a_slow_probe_job()
        provider = self.start(self.directory(), TMOL_CACHE_S="0", TMOL_TIMEOUT_S="1")
        first = provider.wait_ready()["workers"][0]["pid"]
        job = provider.wait(provider.submit(SLOW))
        self.assertEqual(job["state"], "failed")
        self.assertEqual(job["error"], "Worker timeout")

        provider.wait_worker_replaced(first)
        following = provider.wait(provider.submit(SCORE, key="after-timeout"))
        self.assertEqual(following["state"], "succeeded", following.get("error"))
        self.assertEqual(following["result"]["device"], self.devices)

    def test_cancelling_a_running_job_stops_it_and_the_worker_comes_back(self):
        self.require_a_slow_probe_job()
        provider = self.start(self.directory(), TMOL_CACHE_S="0")
        first = provider.wait_ready()["workers"][0]["pid"]
        running = provider.submit(SLOW)
        provider.wait_for(running, lambda job: job["state"] == "running")
        queued = provider.submit(SCORE)
        self.assertEqual(provider.job(queued)["state"], "queued")

        self.assertEqual(provider.cancel(queued)["state"], "cancelled")
        self.assertEqual(provider.cancel(running)["state"], "cancelled")
        self.assertEqual(provider.job(running)["state"], "cancelled")

        provider.wait_worker_replaced(first)
        following = provider.wait(provider.submit(SCORE, key="after-cancel"))
        self.assertEqual(following["state"], "succeeded", following.get("error"))

    def test_a_full_batch_reports_every_input(self):
        provider = self.start(self.directory(), TMOL_CACHE_S="0")
        provider.wait_ready()
        inputs = [dict(structure=GLY, input_format="pdb"), dict(structure=GLY, input_format="pdb"),
                  dict(structure=FRAG, input_format="pdb"),
                  dict(structure=LABEL_CIF, input_format="cif"),
                  dict(structure=CRN, input_format="cif")]
        inputs += [dict(structure=GLY, input_format="pdb")] * 11
        self.assertEqual(len(inputs), 16)

        job = provider.wait(provider.submit(dict(operation="tmol.batch", batch_operation="tmol.score",
                                                  seed=1, inputs=inputs)))
        self.assertEqual(job["state"], "succeeded", job.get("error"))
        result = job["result"]
        self.assertEqual((result["succeeded"], result["failed"]), (16, 0))
        # Thirteen identical inputs are computed once and reported thirteen times.
        self.assertEqual(result["duplicates"], 12)
        self.assertEqual([entry["index"] for entry in result["results"]], list(range(16)))
        self.assertTrue(all(entry["ok"] for entry in result["results"]))
        self.assertEqual({entry["result"]["device"] for entry in result["results"]}, {self.devices})

        # One input more than the limit is refused, not silently truncated.
        refused = provider.call("POST", "jobs", json=dict(operation="tmol.batch",
                                                          batch_operation="tmol.score",
                                                          inputs=inputs + inputs[:1]))
        self.assertEqual(refused.status_code, 422)


@unittest.skipUnless(LIVE, "set TMOL_LIVE=1 for deployment acceptance")
class CpuAcceptance(ProfileChecks, unittest.TestCase):
    devices = "cpu"
    profile = "cpu"


@unittest.skipUnless(LIVE, "set TMOL_LIVE=1 for deployment acceptance")
class CudaAcceptance(ProfileChecks, unittest.TestCase):
    devices = "cuda:0"
    profile = "cuda"

    @classmethod
    def setUpClass(cls):
        if not cuda_devices():
            raise unittest.SkipTest("no CUDA device on this host: a CPU run is not CUDA evidence")


@unittest.skipUnless(LIVE, "set TMOL_LIVE=1 for deployment acceptance")
class MultiWorkerAcceptance(unittest.TestCase):
    """Two workers on two devices; the configuration refuses duplicate or mixed devices."""

    @classmethod
    def setUpClass(cls):
        if len(cuda_devices()) < 2:
            raise unittest.SkipTest("two visible CUDA devices are needed; duplicate and mixed "
                                    "devices are refused, so CPU cannot stand in")

    def test_two_workers_serve_two_jobs_at_once(self):
        with tempfile.TemporaryDirectory() as directory:
            provider = Provider("cuda:0,cuda:1", directory, TMOL_CACHE_S="0")
            try:
                capabilities = provider.wait_ready()
                self.assertEqual([worker["device"] for worker in capabilities["workers"]],
                                 ["cuda:0", "cuda:1"])
                self.assertEqual(len({worker["pid"] for worker in capabilities["workers"]}), 2)

                jobs = [provider.submit(SLOW), provider.submit(dict(SLOW, seed=2))]
                deadline = monotonic() + 120
                while monotonic() < deadline:
                    if all(worker["busy"] for worker in provider.capabilities()["workers"]):
                        break
                    sleep(0.25)
                else:
                    self.fail("both workers were never busy at the same time")

                results = [provider.wait(jid) for jid in jobs]
                self.assertEqual([job["state"] for job in results], ["succeeded", "succeeded"])
                self.assertEqual({job["result"]["device"] for job in results}, {"cuda:0", "cuda:1"})
            finally:
                provider.close()


@unittest.skipUnless(LIVE, "set TMOL_LIVE=1 for deployment acceptance")
class NoSilentDowngradeTest(unittest.TestCase):
    """A deployment that asks for CUDA must not answer on CPU."""

    def test_a_cuda_deployment_without_a_device_does_not_start(self):
        if cuda_devices():
            self.skipTest("this host has CUDA, where a cuda:0 deployment is expected to start")
        with tempfile.TemporaryDirectory() as directory:
            provider = Provider("cuda:0", directory)
            try:
                self.assertIsNotNone(provider.wait_exit(), provider.tail())
                self.assertIn("CUDA unavailable", provider.tail())
                with self.assertRaises(httpx.HTTPError):
                    httpx.get(f"{provider.base}/v1/capabilities", timeout=10, trust_env=False)
            finally:
                provider.close()


if __name__ == "__main__":
    unittest.main()
