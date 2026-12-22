"""Live MCP → HTTP → TMol regression. Start server first."""
import argparse
import asyncio
import json
import os
import sys
from pathlib import Path

import httpx
from credentials import endpoint, token
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

root = Path(__file__).resolve().parent


async def main(require_gpu):
    params = StdioServerParameters(command=sys.executable, args=[str(root / "agent.py")],
                                   env=dict(os.environ))
    async with stdio_client(params) as streams, ClientSession(*streams) as client:
        await client.initialize()

        async def call(name, **kwargs):
            reply = await client.call_tool(name, kwargs)
            assert not reply.isError, reply.content
            return json.loads(reply.content[0].text)

        caps = await call("tmol_capabilities")
        assert caps["ready"] and "tmol.score" in caps["operations"]
        assert caps["protocol"] == "molstudio.compute/1", caps["protocol"]
        if require_gpu:
            assert all(w.get("gpu") and w["device"].startswith("cuda:") for w in caps["workers"])
        from uuid import uuid4
        structure = (root / "gly.pdb").read_text()
        args = dict(structure=structure, input_format="pdb", request_id=uuid4().hex)
        job = await call("tmol_score", **args)
        assert await call("tmol_score", **args) == job
        url = endpoint() + "/v1"
        auth = {"Authorization": "Bearer " + token()}
        conflict = httpx.post(url + "/jobs", headers={**auth, "Idempotency-Key": args["request_id"]},
                              json=dict(operation="tmol.score", structure=structure,
                                        input_format="pdb", seed=2))
        assert conflict.status_code == 409, conflict.text
        refused = httpx.post(url + "/inspect", headers=auth,
                             json={"structure": "invalid", "input_format": "pdb"})
        assert not refused.json()["ok"], refused.text
        for _ in range(130):
            status = await call("tmol_job_get", **job, wait_s=5)
            if status["state"] not in ("running", "queued"):
                break
        assert status["state"] == "succeeded", status
        r = status["result"]
        if require_gpu:
            assert not status["cache_hit"], "Use an empty cache or TMOL_CACHE_S=0 for GPU acceptance"
            assert r["device"].startswith("cuda:") and r["peak_allocated_bytes"] > 0
        assert len(r["residues"]) == 3
        assert abs(sum(x["score"] for x in r["residues"]) - r["total_score"]) < .006
        assert abs(sum(x["value"] for x in r["terms"]) - r["total_score"]) < .0001
        print(json.dumps(dict(**job, total=r["total_score"], device=r["device"],
                              cache_hit=status["cache_hit"], compute_ms=r["compute_ms"],
                              peak_allocated_bytes=r.get("peak_allocated_bytes"))))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--require-gpu", action="store_true")
    asyncio.run(main(parser.parse_args().require_gpu))
