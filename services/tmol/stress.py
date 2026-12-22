"""Latency, queueing, memory and determinism report for the MolStudio TMol provider.

Every number in the report comes from a real provider process and its real
native worker: this script never answers on the provider's behalf. It starts
one provider per device, drives it over HTTP and reports what the provider did
per input size — cold start, engine warm-up, queueing, parse, compute, transfer,
peak memory, throughput and numerical deviation.

Usage:
    python stress.py                       # the two bundled fixtures, cpu
    python stress.py --structure 1ubq.pdb --protein-only
    python stress.py --devices cpu --concurrency 4 --out report.json
"""
import argparse
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from hashlib import sha256
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parent
KEEP = ("ATOM", "TER", "END", "MODEL", "ENDMDL")
REFERENCE = json.loads((ROOT / "fixtures" / "reference.json").read_text())


def text_digest(text):
    """The engine hashes the structure text exactly as it was submitted."""
    return sha256(text.encode()).hexdigest()


# The fixed reference is only ever compared with a byte-identical input: a
# same-sized structure is not the same computation.
REFERENCE_TOTALS = {}
for name, path in (("gly", ROOT / "gly.pdb"), ("frag", ROOT / "fixtures" / "frag.pdb"),
                   ("cif", ROOT / "fixtures" / "label_only.cif")):
    REFERENCE_TOTALS[text_digest(path.read_text())] = REFERENCE["cases"][f"{name}.score"]["total_score"]


def free_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def protein_only(text):
    """Drop every record that is not protein, which the engine asks for anyway."""
    return "\n".join(line for line in text.splitlines() if line[:6].strip() in KEEP) + "\n"


class Provider:
    """One provider process on one device, started cold and measured to ready."""

    def __init__(self, device, directory):
        self.device = device
        self.port = free_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.log = (Path(directory) / f"provider-{device.replace(':', '-')}.log").open("w")
        env = dict(os.environ, TMOL_TOKEN="stress-" + "0" * 32, TMOL_DATA_DIR=directory,
                   TMOL_DEVICES=device, TMOL_URL=self.base,
                   NO_PROXY="127.0.0.1,localhost", PYTHONUNBUFFERED="1")
        env.pop("TMOL_TOKEN_FILE", None)
        started = time.monotonic()
        self.process = subprocess.Popen(
            [sys.executable, "-m", "uvicorn", "server:app", "--app-dir", str(ROOT),
             "--host", "127.0.0.1", "--port", str(self.port), "--log-level", "warning"],
            env=env, cwd=str(ROOT), stdout=self.log, stderr=subprocess.STDOUT)
        self.client = httpx.Client(headers={"Authorization": "Bearer " + env["TMOL_TOKEN"]},
                                   timeout=60, trust_env=False)
        deadline = time.monotonic() + 600
        capabilities = None
        while capabilities is None:
            if self.process.poll() is not None:
                raise RuntimeError(f"provider exited with {self.process.returncode}")
            try:
                reply = self.client.get(f"{self.base}/v1/capabilities")
                if reply.status_code == 200 and reply.json().get("ready"):
                    capabilities = reply.json()
            except Exception:
                pass
            if capabilities is None:
                if time.monotonic() > deadline:
                    raise RuntimeError("provider did not become ready")
                time.sleep(0.25)
        self.cold_start_ms = round((time.monotonic() - started) * 1000, 1)
        self.capabilities = capabilities

    def close(self):
        self.client.close()
        self.process.terminate()
        try:
            self.process.wait(timeout=30)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=30)
        self.log.close()

    def call(self, method, path, **kwargs):
        return self.client.request(method, f"{self.base}/v1/{path}", **kwargs)

    def run(self, body, key=None):
        """Submit one job and long-poll it to a terminal state."""
        started = time.monotonic()
        accepted = self.call("POST", "jobs", json=body,
                             headers={"Idempotency-Key": key} if key else {})
        accepted.raise_for_status()
        jid = accepted.json()["job_id"]
        submit_ms = round((time.monotonic() - started) * 1000, 1)
        while True:
            status = self.call("GET", f"jobs/{jid}", params={"wait_s": 10})
            status.raise_for_status()
            job = status.json()
            if job["finished"]:
                break
        if job["state"] != "succeeded":
            raise RuntimeError(f"job {jid} ended {job['state']}: {job.get('error')}")
        return dict(job_id=jid, submit_ms=submit_ms,
                    wall_ms=round((time.monotonic() - started) * 1000, 1),
                    result_bytes=len(status.content), job=job)

    def download(self, jid, name):
        started = time.monotonic()
        reply = self.call("GET", f"jobs/{jid}/artifacts/{name}")
        reply.raise_for_status()
        return reply.content, round((time.monotonic() - started) * 1000, 1)


def timing(run):
    """The parts of one job a caller can attribute to the provider."""
    result = run["job"]["result"]
    return dict(
        submit_ms=run["submit_ms"], wall_ms=run["wall_ms"],
        compute_ms=result["compute_ms"], parse_ms=result["parse_ms"],
        peak_rss_bytes=result["peak_rss_bytes"], result_bytes=run["result_bytes"],
        cache_hit=run["job"]["cache_hit"], total_score=result["total_score"],
        input_sha256=result["input_sha256"], device=result["device"],
        tmol=result["tmol"], torch=result["torch"],
    )


def measure(provider, label, text, fmt, concurrency):
    seen = provider.call("POST", "inspect", json=dict(structure=text, input_format=fmt))
    seen.raise_for_status()
    inspection = seen.json()
    if not inspection["ok"]:
        raise RuntimeError(f"{label}: {inspection['blockers']}")
    atoms, residues = inspection["atom_count"], inspection["residue_count"]

    score = dict(operation="tmol.score", structure=text, input_format=fmt, seed=1,
                 output_format="pdb")
    first_run = provider.run(score)
    first = timing(first_run)
    # The identical payload is served from the result cache, so this is transfer only.
    cached = timing(provider.run(score))
    # An inert parameter change makes the same computation a new job: the only
    # honest way to measure how far two independent runs may drift.
    twin = timing(provider.run(dict(score, output_format="cif")))

    # Only a byte-identical input may be compared with the recorded reference.
    reference = REFERENCE_TOTALS.get(first["input_sha256"])
    moved = first_run["job"]["result"]["residues"][0]
    edit = provider.run(dict(
        operation="tmol.minimize", structure=text, input_format=fmt, seed=1,
        output_format="pdb", max_iterations=20,
        repack=[dict(chain=moved["chain"], resi=moved["resi"])]))
    artifact = edit["job"]["result"]["artifacts"][0]
    blob, download_ms = provider.download(edit["job_id"], artifact["name"])
    edit_timing = timing(edit)
    edit_timing.update(
        artifact_bytes=len(blob), artifact_download_ms=download_ms,
        artifact_verified=sha256(blob).hexdigest() == artifact["sha256"],
        writeback_safe=edit["job"]["result"]["writeback"]["safe"])

    batch = provider.run(dict(operation="tmol.batch", batch_operation="tmol.score", seed=1,
                              inputs=[dict(structure=text, input_format=fmt)] * 2))
    batch_result = batch["job"]["result"]

    # Queueing: distinct seeds are distinct jobs, submitted back to back.
    started = time.monotonic()
    accepted = []
    for seed in range(2, 2 + concurrency):
        body = dict(score, seed=seed)
        reply = provider.call("POST", "jobs", json=body)
        reply.raise_for_status()
        accepted.append(reply.json()["job_id"])
    walls, computes = [], []
    for jid in accepted:
        while True:
            job = provider.call("GET", f"jobs/{jid}", params={"wait_s": 10}).json()
            if job["finished"]:
                break
        if job["state"] != "succeeded":
            raise RuntimeError(f"queued job {jid} ended {job['state']}")
        walls.append(round((time.monotonic() - started) * 1000, 1))
        computes.append(job["result"]["compute_ms"])
    elapsed = (time.monotonic() - started)

    return dict(
        structure=label, input_format=fmt, atoms=atoms, residues=residues,
        reference_total=reference,
        reference_delta=None if reference is None else abs(first["total_score"] - reference),
        first=first, cached=cached, twin=twin,
        deviation=abs(first["total_score"] - twin["total_score"]),
        edit=edit_timing,
        batch=dict(wall_ms=batch["wall_ms"], compute_ms=batch_result["compute_ms"],
                   peak_rss_bytes=batch_result["peak_rss_bytes"],
                   result_bytes=batch["result_bytes"],
                   duplicates=batch_result["duplicates"],
                   succeeded=batch_result["succeeded"]),
        queue=dict(concurrency=concurrency, walls_ms=walls, compute_ms=computes,
                   throughput_per_s=round(len(accepted) / elapsed, 3)),
    )


def number(value):
    """A measurement that was not taken is printed as a dash, never as a zero."""
    return "—" if value is None else f"{value:.3e}"


def markdown(report):
    environment = report["environment"]
    lines = [f"### device {report['device']} · protocol {environment['protocol']}", "",
             f"cold start {report['cold_start_ms']} ms · engine warm-up "
             f"{report['warmup']['ms']} ms (ok={report['warmup']['ok']}) · "
             f"tmol {environment['tmol']} · torch {environment['torch']} · "
             f"limits {environment['max_atoms']} atoms / "
             f"{environment['max_residues']} residues / "
             f"{environment['max_batch']} inputs per batch", "",
             "| input | atoms | residues | parse ms | first compute ms | first wall ms | "
             "cached wall ms | edit compute ms | artifact B | artifact ms | queue walls ms | "
             "throughput /s | result B | peak RSS MiB | Δ reference | Δ twin |",
             "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"]
    for row in report["scales"]:
        lines.append(
            f"| {row['structure']} | {row['atoms']} | {row['residues']} | "
            f"{row['first']['parse_ms']} | {row['first']['compute_ms']} | "
            f"{row['first']['wall_ms']} | {row['cached']['wall_ms']} | "
            f"{row['edit']['compute_ms']} | {row['edit']['artifact_bytes']} | "
            f"{row['edit']['artifact_download_ms']} | {row['queue']['walls_ms']} | "
            f"{row['queue']['throughput_per_s']} | {row['first']['result_bytes']} | "
            f"{round(row['first']['peak_rss_bytes'] / 1048576, 1)} | "
            f"{number(row['reference_delta'])} | {number(row['deviation'])} |")
    unrecorded = [row["structure"] for row in report["scales"] if row["reference_total"] is None]
    if unrecorded:
        lines += ["", "no byte-identical recorded reference for: " + ", ".join(unrecorded)]
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--structure", action="append", default=[],
                        help="PDB or mmCIF file to measure (repeatable)")
    parser.add_argument("--protein-only", action="store_true",
                        help="drop every non-protein record before submitting")
    parser.add_argument("--devices", default=os.getenv("TMOL_DEVICES", "cpu"))
    parser.add_argument("--concurrency", type=int, default=4)
    parser.add_argument("--out", help="write the full JSON report here")
    options = parser.parse_args()

    paths = [Path(p) for p in (options.structure or [str(ROOT / "gly.pdb"),
                                                     str(ROOT / "fixtures" / "frag.pdb")])]
    structures = []
    for path in paths:
        text = path.read_text()
        structures.append((path.name + (" (protein only)" if options.protein_only else ""),
                           protein_only(text) if options.protein_only else text,
                           "cif" if path.suffix == ".cif" else "pdb"))

    devices = []
    for device in [name.strip() for name in options.devices.split(",") if name.strip()]:
        with tempfile.TemporaryDirectory() as directory:
            provider = Provider(device, directory)
            try:
                worker = provider.capabilities["workers"][0]
                scales = [measure(provider, label, text, fmt, options.concurrency)
                          for label, text, fmt in structures]
                devices.append(dict(
                    device=device, cold_start_ms=provider.cold_start_ms,
                    warmup=worker["warmup"], pid=worker["pid"],
                    environment=dict(protocol=provider.capabilities["protocol"],
                                    tmol=scales[0]["first"]["tmol"],
                                    torch=scales[0]["first"]["torch"],
                                    max_atoms=provider.capabilities["max_atoms"],
                                    max_residues=provider.capabilities["max_residues"],
                                    max_batch=provider.capabilities["max_batch"]),
                    scales=scales))
            finally:
                provider.close()

    report = dict(generated=time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                  protein_only=options.protein_only, concurrency=options.concurrency,
                  devices=devices)
    for entry in devices:
        print(markdown(entry))
    if options.out:
        Path(options.out).write_text(json.dumps(report, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
