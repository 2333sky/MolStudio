"""Worker classification: a refused structure must not cost a native restart."""
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from pool import Worker
from storage import Queue

PDB = Path(__file__).with_name("gly.pdb").read_text()


@unittest.skipUnless(os.getenv("TMOL_LIVE") == "1", "set TMOL_LIVE=1 for a real worker")
class WorkerRejectionTest(unittest.IsolatedAsyncioTestCase):
    async def test_rejected_input_keeps_the_runtime_warm(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(
            os.environ, TMOL_DATA_DIR=tmp, TMOL_DEVICES="cpu", TMOL_CACHE_S="0"
        ):
            queue = Queue(tmp, 3600, 8)
            self.addCleanup(queue.close)
            worker = Worker("cpu", queue)
            await worker.start()
            self.addAsyncCleanup(worker.stop)
            pid = worker.proc.pid

            # The queue is fed directly: /v1/jobs pre-flights with the same
            # validate() and would refuse this payload with 422 first.
            refused = queue.submit(json.dumps(dict(
                operation="tmol.score", structure="ATOM\n", input_format="pdb", seed=1)), None)
            await worker.execute(queue.claim("cpu"))
            job = queue.get(refused)
            self.assertEqual(job["state"], "failed")
            self.assertIn("Invalid atom", job["error"])
            self.assertIsNone(worker.proc.returncode)
            self.assertEqual(worker.proc.pid, pid)
            self.assertEqual(worker.count, 0)

            accepted = queue.submit(json.dumps(dict(
                operation="tmol.score", structure=PDB, input_format="pdb", seed=1)), None)
            await worker.execute(queue.claim("cpu"))
            result = queue.get(accepted)
            self.assertEqual(result["state"], "succeeded", result.get("error"))
            self.assertAlmostEqual(result["result"]["total_score"], 7.46028, delta=.01)
            # Same process, and the refused job never counted as real compute.
            self.assertEqual(worker.proc.pid, pid)
            self.assertEqual(worker.count, 1)
