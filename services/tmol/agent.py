"""stdio adapter. The host supplies the trusted provider URL."""

import re

import httpx
from mcp.server.fastmcp import FastMCP

from credentials import endpoint, token

mcp = FastMCP("MolStudio Workspace", stateless_http=True, json_response=True)

base = endpoint()


def request(method, path, **kwargs):
    kwargs.setdefault("headers", {})["Authorization"] = "Bearer " + token()
    response = httpx.request(method, base + "/v1/" + path, timeout=20, **kwargs)
    if response.is_error:
        # Keep the provider's body: it carries the reason an agent has to act on.
        raise RuntimeError(f"HTTP {response.status_code}: {response.text}")
    return response.json()


@mcp.tool()
def tmol_capabilities() -> dict:
    """Get engine version, device and supported operations."""
    return request("GET", "capabilities")


@mcp.tool()
def tmol_score(structure: str, input_format: str = "pdb", seed: int = 1, request_id: str = "") -> dict:
    """Submit a protein structure (PDB or mmCIF) for beta2016 scoring. Returns a job_id."""
    return request("POST", "jobs",
                   json=dict(operation="tmol.score", structure=structure,
                             input_format=input_format, seed=seed),
                   headers={"Idempotency-Key": request_id} if request_id else {})


@mcp.tool()
def tmol_batch(batch_operation: str, structures: list[str], input_format: str = "pdb",
               seed: int = 1, request_id: str = "") -> dict:
    """Run one operation (e.g. tmol.score) on up to 16 structures as a single job.

    Identical structures are computed once and reported per input. Returns a job_id.
    """
    return request("POST", "jobs",
                   json=dict(operation="tmol.batch", batch_operation=batch_operation,
                             inputs=[dict(structure=text, input_format=input_format)
                                     for text in structures], seed=seed),
                   headers={"Idempotency-Key": request_id} if request_id else {})


@mcp.tool()
def tmol_jobs(limit: int = 20, offset: int = 0, state: str = "") -> dict:
    """Read one newest-first page of job summaries without their payloads or results.

    `state` is one of queued, running, succeeded, failed, cancelled; omit it for every state.
    """
    params = {"limit": limit, "offset": offset}
    if state:
        params["state"] = state
    return request("GET", "jobs", params=params)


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


def project_path(project, sha=None):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,96}", project):
        raise ValueError("Invalid project")
    if sha is None:
        return "projects/" + project
    if not re.fullmatch(r"[0-9a-f]{64}", sha):
        raise ValueError("Invalid structure digest")
    return f"projects/{project}/structures/{sha}"


@mcp.tool()
def workspace_list(project: str = "") -> dict:
    """List shared project IDs, or immutable structures in one project."""
    return request("GET", project_path(project) if project else "projects")


@mcp.tool()
def workspace_add(project: str, name: str, pdb: str) -> dict:
    """Add a PDB snapshot to the project. Existing selections are preserved."""
    return request("POST", project_path(project) + "/structures",
                   json=dict(name=name, pdb=pdb, origin="agent"))


@mcp.tool()
def workspace_read(project: str, sha: str, include_pdb: bool = False) -> dict:
    """Read atom selection, revision and recent job summaries. Optionally return PDB."""
    return request("GET", project_path(project, sha), params={"include_pdb": include_pdb})


@mcp.tool()
def workspace_select(project: str, sha: str, revision: int, keys: list[str]) -> dict:
    """Replace selection with chain:resi:resname:atom keys, [] clears. Re-read on 409."""
    return request("PUT", project_path(project, sha) + "/selection",
                   json=dict(revision=revision, keys=keys, origin="agent"))


@mcp.tool()
def workspace_score(project: str, sha: str, request_id: str, revision: int, seed: int = 1) -> dict:
    """Score the whole structure against the selection revision you last read with workspace_read.

    Pass the revision you read, not a guess: a revision another origin has since
    replaced is refused with 409 stale_revision, so re-read and retry. Reuse
    request_id only for retries of the same submission.
    """
    return request("POST", project_path(project, sha) + "/score",
                   json=dict(request_id=request_id, seed=seed, origin="agent", revision=revision))


@mcp.tool()
def workspace_result(project: str, sha: str, job_id: str) -> dict:
    """Read job state and persisted result with the original selection."""
    return request("GET", project_path(project, sha) + "/" + job_path(job_id))


if __name__ == "__main__":
    mcp.run(transport="stdio")
