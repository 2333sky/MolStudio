"""Reconcile static Pages from successful CI artifacts. Never run artifact code."""
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import zipfile

PREVIEW = re.compile(r"pr[1-9][0-9]*\Z")
SHA = re.compile(r"[0-9a-f]{40}\Z")
STATE = "deployment.json"
MAX_BYTES = 700 * 1024 * 1024


def api(repo, endpoint, *, paginate=False, binary=False, extra=()):
    cmd = ["gh", "api", f"repos/{repo}/{endpoint}", *extra]
    if paginate:
        cmd += ["--paginate", "--slurp"]
    data = subprocess.check_output(cmd)
    if binary:
        return data
    result = json.loads(data)
    if paginate:
        return [item for page in result for item in page]
    return result


def current_targets(repo):
    main = api(repo, "branches/main")["commit"]["sha"]
    prs = api(repo, "pulls?state=open&base=main&per_page=100", paginate=True)
    targets = {"main": {"head": main, "sha": main, "pr": 0}}
    for pr in prs:
        if (pr["head"].get("repo") or {}).get("full_name") != repo:
            continue
        n = int(pr["number"])
        targets[f"pr{n}"] = {
            "head": pr["head"]["sha"], "sha": pr.get("merge_commit_sha"), "pr": n,
        }
    return targets


def extract_bundle(data, destination, expected, digest=None):
    if digest and digest != "sha256:" + hashlib.sha256(data).hexdigest():
        raise ValueError("Artifact digest mismatch")
    archive = destination / "bundle.zip"
    archive.write_bytes(data)
    with zipfile.ZipFile(archive) as z:
        if sum(i.file_size for i in z.infolist()) > MAX_BYTES:
            raise ValueError("Artifact exceeds size limit")
        seen = set()
        for entry in z.infolist():
            path = PurePosixPath(entry.filename)
            if (path.is_absolute() or "\\" in entry.filename or
                    any(p in (".", "..") or p.startswith(".") for p in path.parts) or
                    path in seen or not path.parts):
                raise ValueError(f"Unsafe artifact path: {entry.filename}")
            if path.parts[0] not in ("site", "metadata.json") or (
                path.parts[0] == "metadata.json" and len(path.parts) != 1
            ):
                raise ValueError("Unexpected bundle layout")
            mode = stat.S_IFMT(entry.external_attr >> 16)
            if mode not in (0, stat.S_IFREG, stat.S_IFDIR):
                raise ValueError("Artifact contains non-regular files")
            seen.add(path)
        z.extractall(destination)
    metadata = json.loads((destination / "metadata.json").read_text())
    if metadata != expected:
        raise ValueError(f"Artifact does not match the tested revision: {metadata}")
    site = destination / "site"
    if not (site / "index.html").is_file():
        raise ValueError("Artifact has no index.html")
    # A main artifact cannot overwrite preview slots or the trusted manifest.
    if any(PREVIEW.fullmatch(p.name) or p.name == STATE for p in site.iterdir()):
        raise ValueError("Artifact uses a reserved top-level path")
    return site


def find_bundle(repo, target, destination):
    sha, head = target["sha"], target["head"]
    if not sha or not SHA.fullmatch(sha) or not SHA.fullmatch(head):
        return None
    event = "pull_request" if target["pr"] else "push"
    runs = api(repo, f"actions/workflows/ci.yml/runs?event={event}&head_sha={head}&status=success&per_page=100")
    for run in runs["workflow_runs"]:
        if (run["conclusion"] != "success" or run["event"] != event or
                run["head_sha"] != head or (run.get("head_repository") or {}).get("full_name") != repo or
                (not target["pr"] and run["head_branch"] != "main")):
            continue
        if target["pr"] and not any(p["number"] == target["pr"] for p in run.get("pull_requests", [])):
            continue
        artifacts = api(repo, f"actions/runs/{run['id']}/artifacts?name=pages-bundle&per_page=100")
        for artifact in artifacts["artifacts"]:
            if artifact["name"] != "pages-bundle" or artifact["expired"]:
                continue
            if artifact["size_in_bytes"] > MAX_BYTES:
                raise ValueError("Artifact exceeds download limit")
            data = api(repo, f"actions/artifacts/{artifact['id']}/zip", binary=True)
            # A green run for the same head but older base is possible; do not
            # publish that as the current merge. Other malformed bundles fail closed.
            with zipfile.ZipFile(io.BytesIO(data)) as z:
                if z.getinfo("metadata.json").file_size > 4096:
                    raise ValueError("Artifact metadata too large")
                meta = json.loads(z.read("metadata.json"))
            if meta != target:
                continue
            site = extract_bundle(data, destination, target, artifact.get("digest"))
            return site, {"head": head, "sha": sha, "run_id": run["id"]}
    return None


def remove(path):
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path)
    else:
        path.unlink(missing_ok=True)


def reconcile(snapshot, targets, get_bundle):
    state_path = snapshot / STATE
    old = json.loads(state_path.read_text()) if state_path.is_file() else {}
    records = {}
    for slot, target in targets.items():
        point = snapshot if slot == "main" else snapshot / slot
        old_record = old.get(slot, {})
        if (old_record.get("sha") and old_record["sha"] == target["sha"]
                and old_record.get("head") == target["head"] and (point / "index.html").is_file()):
            records[slot] = old_record
            continue
        with tempfile.TemporaryDirectory() as tmp:
            verified = get_bundle(target, Path(tmp))
            if verified:
                site, record = verified
                if slot == "main":
                    for p in snapshot.iterdir():
                        if p.name != ".git" and not PREVIEW.fullmatch(p.name):
                            remove(p)
                else:
                    remove(point)
                shutil.copytree(site, point, dirs_exist_ok=True)
                records[slot] = record
            elif (point / "index.html").is_file():
                # Preserve last-known-good (or explicitly unverified legacy)
                # bytes, even when CI fails or a new head is still running.
                records[slot] = old_record or {"head": None, "sha": None, "run_id": None}
    for p in snapshot.iterdir():
        if PREVIEW.fullmatch(p.name) and p.name not in targets:
            remove(p)
    if not (snapshot / "index.html").is_file():
        raise RuntimeError("No verified main bundle or existing production site; refusing empty deploy")
    manifest = {}
    for slot, target in targets.items():
        record = records.get(slot, {"head": None, "sha": None, "run_id": None})
        point = snapshot if slot == "main" else snapshot / slot
        present = (point / "index.html").is_file()
        current = bool(record["sha"] and record["sha"] == target["sha"] and record["head"] == target["head"])
        manifest[slot] = {**record, "requested_head": target["head"], "requested_sha": target["sha"],
                          "status": "current" if current else "last-good" if present and record["sha"]
                          else "legacy-unverified" if present else "pending"}
    state_path.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")
    (snapshot / ".nojekyll").touch()
    return manifest


def main():
    repo = os.environ["GITHUB_REPOSITORY"]
    snapshot, output = map(Path, sys.argv[1:3])
    targets = current_targets(repo)
    manifest = reconcile(snapshot, targets, lambda target, dest: find_bundle(repo, target, dest))
    # Do not tar a checkout's .git or hidden files, nor follow symlinks.
    for path in snapshot.rglob("*"):
        if ".git" in path.relative_to(snapshot).parts:
            continue
        if path.is_symlink() or not (path.is_file() or path.is_dir()):
            raise ValueError(f"Unsafe snapshot entry {path}")
    shutil.copytree(snapshot, output, ignore=shutil.ignore_patterns(".git", ".*"))
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
