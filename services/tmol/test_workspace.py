"""Workspace contract including persistence outside the transient queue TTL."""
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from server import app

PDB = Path(__file__).with_name("gly.pdb").read_text()


class WorkspaceTest(unittest.TestCase):
    def test_shared_selection_and_persistence(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(
            os.environ, TMOL_TOKEN_FILE="", TMOL_TOKEN="x" * 48,
            TMOL_DATA_DIR=tmp, TMOL_DEVICES="cpu", TMOL_RETENTION_S="60",
        ):
            headers = {"Authorization": "Bearer " + "x" * 48}
            data = dict(pdb=PDB, origin="viewer", name="test.pdb")
            with TestClient(app, headers=headers) as c:
                def add(name):
                    url = f"/v1/projects/{name}/structures"
                    return url + "/" + c.post(url, json=data).json()["sha"]

                a, b = add("alpha"), add("beta")
                update = dict(keys=["A:1:GLY:CA"], revision=0, origin="agent")
                self.assertEqual(c.put(a + "/selection", json=update).status_code, 200)
                self.assertEqual(c.put(a + "/selection", json=update).status_code, 409)
                bad = dict(update, keys=["A:999:GLY:CA"], revision=1)
                self.assertEqual(c.put(a + "/selection", json=bad).status_code, 422)
                self.assertEqual(c.get(b).json()["selection"], [])
                self.assertEqual(add("alpha"), a)
                self.assertEqual(c.get(a).json()["selection"], update["keys"])
                self.assertNotIn("pdb", c.get(a).json())
                run = dict(origin="viewer", request_id="unique")
                jid = c.post(a + "/score", json=run).json()["job_id"]
                self.assertEqual(c.post(a + "/score", json=run).json()["job_id"], jid)
                self.assertEqual(c.post(a + "/score", json=dict(run, seed=9)).status_code, 409)
                self.assertEqual(c.get(b + "/jobs/" + jid).status_code, 404)
                c.post("/v1/jobs/" + jid + "/cancel").raise_for_status()
                c.put(a + "/selection", json=dict(update, keys=[], revision=1)).raise_for_status()
                with patch("storage.time", return_value=10**10):
                    # Exercise retention through the owner event loop, never open SQLite here.
                    self.assertEqual(c.post(a + "/score", json=run).json()["job_id"], jid)
            with TestClient(app, headers=headers) as c:
                state = c.get(a + "?include_pdb=true").json()
                self.assertEqual(state["pdb"], PDB)
                self.assertEqual(state["revision"], 2)
                self.assertEqual(state["selection"], [])
                job = c.get(a + "/jobs/" + jid).json()
                self.assertEqual(job["state"], "cancelled")
                self.assertEqual(job["selection"], update["keys"])
                self.assertEqual(c.get(b).json()["jobs"], [])
