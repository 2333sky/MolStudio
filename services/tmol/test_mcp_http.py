"""Real MCP Streamable HTTP gateway against a real provider process.

`mcp_http.py` (the gateway) and `server.py` (the provider API) run as two
separate processes here, and the client is the MCP SDK's own Streamable HTTP
transport: no in-process shortcut, no simulated tool reply, and the score that
comes back is the one TMol computed.

Skipped unless TMOL_LIVE=1, because the provider starts a real native worker.
"""
import asyncio
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import timedelta
from pathlib import Path
from uuid import uuid4

import httpx
from mcp import ClientSession
from mcp.client.streamable_http import streamablehttp_client

ROOT = Path(__file__).resolve().parent
PDB = (ROOT / "gly.pdb").read_text()
TOKEN = "gateway-test-token-" + "0" * 32
LIVE = os.getenv("TMOL_LIVE") == "1"
TOOLS = {"tmol_capabilities", "tmol_score", "tmol_job_get", "tmol_job_cancel",
         "tmol_batch", "tmol_jobs",
         "workspace_list", "workspace_add", "workspace_read", "workspace_select",
         "workspace_score", "workspace_result"}
# gly.pdb, beta2016, seed 1 — the same total the fixed reference records.
REFERENCE_TOTAL = 7.460280659448472

state = {}


def free_port():
    with socket.socket() as socket_:
        socket_.bind(("127.0.0.1", 0))
        return socket_.getsockname()[1]


def wait_for(predicate, what, timeout=180):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        try:
            if predicate():
                return
        except Exception as error:  # the process is still coming up
            last = error
        time.sleep(0.25)
    raise RuntimeError(f"Timed out waiting for {what}: {last}")


def setUpModule():
    if not LIVE:
        return
    directory = tempfile.TemporaryDirectory()
    api_port, gateway_port = free_port(), free_port()
    env = dict(os.environ, TMOL_TOKEN=TOKEN, TMOL_DATA_DIR=directory.name, TMOL_DEVICES="cpu",
               TMOL_URL=f"http://127.0.0.1:{api_port}", OMP_NUM_THREADS="2",
               NO_PROXY="127.0.0.1,localhost", PYTHONUNBUFFERED="1")
    env.pop("TMOL_TOKEN_FILE", None)
    logs = []

    def spawn(module, port):
        log = (Path(directory.name) / f"{module}.log").open("w")
        logs.append(log)
        return subprocess.Popen(
            [sys.executable, "-m", "uvicorn", f"{module}:app", "--app-dir", str(ROOT),
             "--host", "127.0.0.1", "--port", str(port), "--log-level", "warning"],
            env=env, cwd=str(ROOT), stdout=log, stderr=subprocess.STDOUT)

    headers = {"Authorization": "Bearer " + TOKEN}
    api = spawn("server", api_port)
    wait_for(lambda: (lambda reply: reply.status_code == 200 and reply.json()["ready"])(
        httpx.get(f"http://127.0.0.1:{api_port}/v1/capabilities", headers=headers, timeout=5)),
        "the provider API")
    gateway = spawn("mcp_http", gateway_port)
    wait_for(lambda: httpx.get(f"http://127.0.0.1:{gateway_port}/mcp", timeout=5).status_code == 401,
             "the MCP gateway")
    state.update(directory=directory, api=api, gateway=gateway, logs=logs, headers=headers,
                 api_url=f"http://127.0.0.1:{api_port}/v1",
                 mcp_url=f"http://127.0.0.1:{gateway_port}/mcp")


def tearDownModule():
    if not LIVE:
        return
    for name in ("api", "gateway"):
        process = state[name]
        if process.poll() is not None:
            tail = (Path(state["directory"].name) / f"{'server' if name == 'api' else 'mcp_http'}.log")
            print(f"{name} exited with {process.returncode}:\n{tail.read_text()[-2000:]}", file=sys.stderr)
        process.terminate()
        try:
            process.wait(timeout=20)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=20)
    for log in state["logs"]:
        log.close()
    state["directory"].cleanup()


class Gateway:
    """One MCP session over Streamable HTTP."""

    async def __aenter__(self):
        self.transport = streamablehttp_client(state["mcp_url"], headers=state["headers"], timeout=30)
        read, write, _ = await self.transport.__aenter__()
        self.session = ClientSession(read, write, read_timeout_seconds=timedelta(seconds=120))
        await self.session.__aenter__()
        await self.session.initialize()
        return self

    async def __aexit__(self, *exc):
        await self.session.__aexit__(*exc)
        await self.transport.__aexit__(*exc)

    async def call(self, tool, **arguments):
        reply = await self.session.call_tool(tool, arguments)
        if reply.isError:
            raise AssertionError(f"{tool} failed: {reply.content[0].text}")
        return json.loads(reply.content[0].text)

    async def failure(self, tool, **arguments):
        reply = await self.session.call_tool(tool, arguments)
        if not reply.isError:
            raise AssertionError(f"{tool} unexpectedly succeeded: {reply.content[0].text}")
        return reply.content[0].text


@unittest.skipUnless(LIVE, "set TMOL_LIVE=1 for the real MCP gateway")
class GatewayTest(unittest.IsolatedAsyncioTestCase):
    def test_a_client_without_the_credential_is_refused(self):
        self.assertEqual(httpx.get(state["mcp_url"], timeout=5).status_code, 401)
        self.assertEqual(httpx.get(state["api_url"] + "/capabilities", timeout=5).status_code, 401)

    async def test_tools_and_protocol(self):
        async with Gateway() as mcp:
            listed = await mcp.session.list_tools()
            self.assertEqual({tool.name for tool in listed.tools}, TOOLS)
            capabilities = await mcp.call("tmol_capabilities")
            self.assertEqual(capabilities["protocol"], "molstudio.compute/1")
            self.assertTrue(capabilities["ready"])
            self.assertIn("tmol.score", capabilities["operations"])

    async def test_batch_reports_every_input_and_pages_the_history(self):
        async with Gateway() as mcp:
            job = await mcp.call("tmol_batch", batch_operation="tmol.score",
                                 structures=[PDB, PDB, PDB])
            jid = job["job_id"]
            for _ in range(240):
                row = await mcp.call("tmol_job_get", job_id=jid, wait_s=5)
                if row["state"] not in ("queued", "running"):
                    break
            self.assertEqual(row["state"], "succeeded", row.get("error"))
            result = row["result"]
            self.assertEqual((result["batch_operation"], result["succeeded"], result["failed"]),
                             ("tmol.score", 3, 0))
            # The same structure three times is computed once and reported thrice.
            self.assertEqual(result["duplicates"], 2)
            self.assertEqual([entry["index"] for entry in result["results"]], [0, 1, 2])
            for entry in result["results"]:
                self.assertAlmostEqual(entry["result"]["total_score"], REFERENCE_TOTAL, places=5)
            self.assertEqual(result["inputs_sha256"], [result["inputs_sha256"][0]] * 3)

            page = await mcp.call("tmol_jobs", limit=1, offset=0)
            self.assertEqual((page["limit"], page["offset"]), (1, 0))
            # Newest first: this job was submitted last, so it heads the page.
            self.assertEqual([entry["job_id"] for entry in page["jobs"]], [jid])
            self.assertEqual(page["jobs"][0]["operation"], "tmol.batch")
            # A summary never carries the payload or the result.
            self.assertNotIn("result", page["jobs"][0])
            self.assertNotIn("payload", page["jobs"][0])
            self.assertGreaterEqual(page["total"], 1)
            beyond = await mcp.call("tmol_jobs", limit=1, offset=page["total"])
            self.assertEqual(beyond["jobs"], [])
            done = await mcp.call("tmol_jobs", state="succeeded")
            self.assertTrue(done["jobs"])
            self.assertEqual({entry["state"] for entry in done["jobs"]}, {"succeeded"})

    async def test_user_selection_is_readable_and_a_stale_revision_conflicts(self):
        project = "alpha-" + uuid4().hex[:8]
        async with Gateway() as mcp:
            sha = (await mcp.call("workspace_add", project=project, name="gly.pdb", pdb=PDB))["sha"]
            initial = await mcp.call("workspace_read", project=project, sha=sha)
            self.assertEqual((initial["selection"], initial["revision"]), ([], 0))

            # The viewer's own write path is REST with origin "viewer".
            written = httpx.put(
                f"{state['api_url']}/projects/{project}/structures/{sha}/selection",
                headers=state["headers"], timeout=10,
                json={"revision": 0, "keys": ["A:1:GLY:CA"], "origin": "viewer"})
            self.assertEqual(written.status_code, 200, written.text)

            seen = await mcp.call("workspace_read", project=project, sha=sha)
            self.assertEqual(seen["selection"], ["A:1:GLY:CA"])
            self.assertEqual((seen["revision"], seen["origin"]), (1, "viewer"))

            # An agent that still holds revision 0 is refused, never merged.
            stale = await mcp.failure("workspace_select", project=project, sha=sha,
                                      revision=0, keys=["A:2:GLY:CA"])
            self.assertIn("409", stale)
            self.assertEqual((await mcp.call("workspace_read", project=project, sha=sha))["selection"],
                             ["A:1:GLY:CA"])

            fresh = await mcp.call("workspace_select", project=project, sha=sha,
                                   revision=1, keys=["A:2:GLY:CA"])
            self.assertEqual(fresh, {"revision": 2, "selection": ["A:2:GLY:CA"]})

    async def test_agent_job_is_visible_and_confined_to_its_project(self):
        suffix = uuid4().hex[:8]
        mine, other = f"mine-{suffix}", f"other-{suffix}"
        request_id = uuid4().hex
        async with Gateway() as mcp:
            sha = (await mcp.call("workspace_add", project=mine, name="gly.pdb", pdb=PDB))["sha"]
            # The same text in another project: same digest, separate record.
            self.assertEqual((await mcp.call("workspace_add", project=other, name="gly.pdb", pdb=PDB))["sha"],
                             sha)
            await mcp.call("workspace_select", project=mine, sha=sha, revision=0, keys=["A:1:GLY:CA"])

            job = await mcp.call("workspace_score", project=mine, sha=sha,
                                 request_id=request_id, revision=1)
            jid = job["job_id"]
            # A retry with the same request_id is the same job, not a second one.
            self.assertEqual((await mcp.call("workspace_score", project=mine, sha=sha,
                                             request_id=request_id, revision=1))["job_id"], jid)

            for _ in range(240):
                row = await mcp.call("workspace_result", project=mine, sha=sha, job_id=jid)
                if row["state"] not in ("queued", "running"):
                    break
                await asyncio.sleep(0.5)
            self.assertEqual(row["state"], "succeeded", row.get("error"))
            self.assertAlmostEqual(row["result"]["total_score"], REFERENCE_TOTAL, places=5)
            # The job is bound to the shared structure and to the selection it started from.
            self.assertEqual(row["result"]["input_sha256"], sha)
            self.assertEqual(row["selection"], ["A:1:GLY:CA"])
            self.assertEqual(row["origin"], "agent")

            listed = await mcp.call("workspace_read", project=mine, sha=sha)
            self.assertEqual([(entry["job_id"], entry["origin"]) for entry in listed["jobs"]], [(jid, "agent")])

            # Cross-project: the other project neither lists nor resolves this job.
            self.assertEqual((await mcp.call("workspace_read", project=other, sha=sha))["jobs"], [])
            self.assertEqual((await mcp.call("workspace_read", project=other, sha=sha))["selection"], [])
            self.assertIn("404", await mcp.failure("workspace_result", project=other, sha=sha, job_id=jid))


if __name__ == "__main__":
    unittest.main()
