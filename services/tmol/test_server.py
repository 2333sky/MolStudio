"""Run from services/tmol with python -m unittest."""
import unittest
from pathlib import Path

from fastapi.testclient import TestClient

from server import app


class ProviderTest(unittest.TestCase):
    def test_input_and_cancellation(self):
        pdb = Path(__file__).with_name("gly.pdb").read_text()
        data = dict(pdb=pdb, operation="tmol.score")
        with TestClient(app) as client:
            edit = client.post("/v1/jobs", json={**data, "operation": "tmol.edit"})
            self.assertEqual(edit.status_code, 422)
            for bad in (pdb.replace("  GLY", " AGLY"), pdb + pdb, "ATOM", pdb.replace(" CA ", " N  ")):
                self.assertFalse(client.post("/v1/inspect", json={"pdb": bad}).json()["ok"])
            ids = [client.post("/v1/jobs", json=data).json()["job_id"] for _ in range(2)]
            for jid, state in zip(reversed(ids), ("queued", "running"), strict=True):
                url = "/v1/jobs/" + jid
                self.assertEqual(client.get(url).json()["state"], state)
                client.post(url + "/cancel").raise_for_status()
                self.assertEqual(client.get(url).json()["state"], "cancelled")
