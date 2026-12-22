"""MCP adapter contract. No provider process, no network, no credential."""
import asyncio
import unittest
from unittest.mock import patch

import agent

SHA = "a" * 64
JID = "b" * 32


class AgentContractTest(unittest.TestCase):
    def test_tool_surface(self):
        tools = asyncio.run(agent.mcp.list_tools())
        self.assertEqual(sorted(tool.name for tool in tools), [
            "tmol_batch", "tmol_capabilities", "tmol_job_cancel", "tmol_job_get",
            "tmol_jobs", "tmol_score",
            "workspace_add", "workspace_list", "workspace_read", "workspace_result",
            "workspace_score", "workspace_select",
        ])
        for tool in tools:
            self.assertTrue(tool.description, f"{tool.name} has no description for the host")

    def test_identifiers_are_validated_before_any_request(self):
        for project in ("", "a/b", "x" * 97, "lab space"):
            with self.assertRaises(ValueError):
                agent.project_path(project)
        with self.assertRaises(ValueError):
            agent.project_path("lab", "not-a-sha")
        self.assertEqual(agent.project_path("lab", SHA), f"projects/lab/structures/{SHA}")
        for job in ("", "z" * 32, "A" * 32, "b" * 31):
            with self.assertRaises(ValueError):
                agent.job_path(job)
        self.assertEqual(agent.job_path(JID), f"jobs/{JID}")

    def test_requests_match_the_http_contract(self):
        calls = []

        def record(method, path, **kwargs):
            calls.append((method, path, kwargs))
            return {"ok": True}

        with patch.object(agent, "request", record):
            agent.tmol_score("PDB", seed=3, request_id="retry-1")
            agent.tmol_score("PDB")
            agent.tmol_score("data_x", input_format="cif")
            agent.tmol_job_get(JID, wait_s=5)
            agent.tmol_job_cancel(JID)
            agent.workspace_list()
            agent.workspace_list("lab")
            agent.workspace_add("lab", "gly.pdb", "PDB")
            agent.workspace_read("lab", SHA)
            agent.workspace_select("lab", SHA, 2, ["A:1:GLY:CA"])
            agent.workspace_score("lab", SHA, "request-1", 2, seed=5)
            agent.workspace_result("lab", SHA, JID)
            agent.tmol_batch("tmol.score", ["PDB", "PDB2"], seed=2, request_id="batch-1")
            agent.tmol_batch("tmol.score", ["PDB"])
            agent.tmol_jobs()
            agent.tmol_jobs(limit=5, offset=10, state="succeeded")

        self.assertEqual(calls[0], ("POST", "jobs", dict(
            json=dict(operation="tmol.score", structure="PDB", input_format="pdb", seed=3),
            headers={"Idempotency-Key": "retry-1"})))
        # Without a request id the adapter must not invent one: a retry would
        # otherwise silently become a second job.
        self.assertEqual(calls[1], ("POST", "jobs", dict(
            json=dict(operation="tmol.score", structure="PDB", input_format="pdb", seed=1), headers={})))
        self.assertEqual(calls[2], ("POST", "jobs", dict(
            json=dict(operation="tmol.score", structure="data_x", input_format="cif", seed=1), headers={})))
        self.assertEqual(calls[3], ("GET", f"jobs/{JID}", dict(params={"wait_s": 5})))
        self.assertEqual(calls[4], ("POST", f"jobs/{JID}/cancel", {}))
        self.assertEqual(calls[5], ("GET", "projects", {}))
        self.assertEqual(calls[6], ("GET", "projects/lab", {}))
        self.assertEqual(calls[7], ("POST", "projects/lab/structures", dict(
            json=dict(name="gly.pdb", pdb="PDB", origin="agent"))))
        self.assertEqual(calls[8], ("GET", f"projects/lab/structures/{SHA}",
                                    dict(params={"include_pdb": False})))
        self.assertEqual(calls[9], ("PUT", f"projects/lab/structures/{SHA}/selection", dict(
            json=dict(revision=2, keys=["A:1:GLY:CA"], origin="agent"))))
        self.assertEqual(calls[10], ("POST", f"projects/lab/structures/{SHA}/score", dict(
            json=dict(request_id="request-1", seed=5, origin="agent", revision=2))))
        self.assertEqual(calls[11], ("GET", f"projects/lab/structures/{SHA}/jobs/{JID}", {}))
        self.assertEqual(calls[12], ("POST", "jobs", dict(
            json=dict(operation="tmol.batch", batch_operation="tmol.score",
                      inputs=[dict(structure="PDB", input_format="pdb"),
                              dict(structure="PDB2", input_format="pdb")], seed=2),
            headers={"Idempotency-Key": "batch-1"})))
        self.assertEqual(calls[13], ("POST", "jobs", dict(
            json=dict(operation="tmol.batch", batch_operation="tmol.score",
                      inputs=[dict(structure="PDB", input_format="pdb")], seed=1),
            headers={})))
        # An empty state must not be sent: the provider would reject it.
        self.assertEqual(calls[14], ("GET", "jobs", dict(params={"limit": 20, "offset": 0})))
        self.assertEqual(calls[15], ("GET", "jobs", dict(
            params={"limit": 5, "offset": 10, "state": "succeeded"})))
