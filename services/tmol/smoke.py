"""Live MCP → HTTP → TMol regression. Start server first."""
import asyncio
import json
import os
import sys
from pathlib import Path

import httpx
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

root = Path(__file__).resolve().parent


async def main():
    params = StdioServerParameters(command=sys.executable, args=[str(root / "agent.py")],
                                   env=dict(os.environ))
    async with stdio_client(params) as streams, ClientSession(*streams) as client:
        await client.initialize()

        async def call(name, **kwargs):
            reply = await client.call_tool(name, kwargs)
            assert not reply.isError, reply.content
            return json.loads(reply.content[0].text)

        assert "tmol.score" in (await call("tmol_capabilities"))["operations"]
        from uuid import uuid4
        args = dict(pdb=(root / "gly.pdb").read_text(), request_id=uuid4().hex)
        job = await call("tmol_score", **args)
        assert await call("tmol_score", **args) == job
        url = os.getenv("TMOL_URL", "http://127.0.0.1:8788").rstrip("/") + "/v1"
        conflict = httpx.post(url + "/jobs", headers={"Idempotency-Key": args["request_id"]},
                              json=dict(operation="tmol.score", pdb=args["pdb"], seed=2))
        assert conflict.status_code == 409
        assert not httpx.post(url + "/inspect", json={"pdb": "invalid"}).json()["ok"]
        for _ in range(130):
            status = await call("tmol_job_get", **job, wait_s=5)
            if status["state"] not in ("running", "queued"):
                break
        assert status["state"] == "succeeded", status
        r = status["result"]
        assert len(r["residues"]) == 3
        assert abs(sum(x["score"] for x in r["residues"]) - r["total_score"]) < .006
        assert abs(sum(x["value"] for x in r["terms"]) - r["total_score"]) < .0001
        print(json.dumps(dict(**job, total=r["total_score"], device=r["device"])))


if __name__ == "__main__":
    asyncio.run(main())
