"""stdio adapter. The host supplies the trusted provider URL."""

import httpx
from mcp.server.fastmcp import FastMCP

from credentials import endpoint, token

mcp = FastMCP("MolStudio Score")

base = endpoint()


def request(method, path, **kwargs):
    kwargs.setdefault("headers", {})["Authorization"] = "Bearer " + token()
    response = httpx.request(method, base + "/v1/" + path, timeout=20, **kwargs)
    response.raise_for_status()
    return response.json()


@mcp.tool()
def tmol_capabilities() -> dict:
    """Get engine version, device and supported operations."""
    return request("GET", "capabilities")


@mcp.tool()
def tmol_score(pdb: str, seed: int = 1, request_id: str = "") -> dict:
    """Submit an ASCII protein PDB for beta2016 scoring. Returns a job_id."""
    return request("POST", "jobs", json=dict(operation="tmol.score", pdb=pdb, seed=seed),
                   headers={"Idempotency-Key": request_id} if request_id else {})


def job_path(job_id):
    if len(job_id) != 32 or any(c not in "0123456789abcdef" for c in job_id):
        raise ValueError("Invalid job ID")
    return "jobs/" + job_id


@mcp.tool()
def tmol_job_get(job_id: str, wait_s: int = 2) -> dict:
    """Read job state and weighted scores. These scores are not free energies."""
    return request("GET", job_path(job_id), params={"wait_s": wait_s})


@mcp.tool()
def tmol_job_cancel(job_id: str) -> dict:
    """Cancel a queued or running job."""
    return request("POST", job_path(job_id) + "/cancel")


if __name__ == "__main__":
    mcp.run(transport="stdio")
