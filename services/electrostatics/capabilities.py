"""Dependency/capability detection. Never raises when PDB2PQR or APBS is absent."""
from __future__ import annotations

import os
import re
import shutil
import subprocess
import threading
import time
from typing import Any, Callable

from params import BCFL_OPTIONS, DEFAULT_DIME, FORCEFIELDS

_VERSION_RE = re.compile(r"\d+\.\d+(?:\.\d+)?")
_CACHE_TTL_SECONDS = 5.0
_cache_lock = threading.Lock()
_cache: tuple[float, dict[str, Any]] | None = None

BINARY_ENV = {"apbs": "ES_APBS_BIN", "pdb2pqr": "ES_PDB2PQR_BIN"}
DEFAULT_BINS = {"apbs": "apbs", "pdb2pqr": "pdb2pqr"}
EXPECTED_PINS = {"apbs": "3.5.0", "pdb2pqr": "3.8.0"}


def _resolve_binary(name: str) -> str | None:
    configured = os.environ.get(BINARY_ENV[name], DEFAULT_BINS[name]).strip()
    if not configured:
        return None
    if os.path.sep in configured:
        return configured if os.path.isfile(configured) and os.access(configured, os.X_OK) else None
    return shutil.which(configured)


def _read_version(exe_path: str, name: str) -> str:
    proc = subprocess.run(
        [exe_path, "--version"],
        shell=False,
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    out = f"{proc.stdout or ''}\n{proc.stderr or ''}"
    m = _VERSION_RE.search(out)
    # APBS 3.5.0 prints "APBS 3.5.0" + banner and exits with non-zero status (observed 13)
    # on `--version`; accept a parsed version banner for apbs, and require exit 0 otherwise.
    if m and (proc.returncode == 0 or name == "apbs"):
        return m.group(0)
    if proc.returncode != 0:
        raise RuntimeError(f"`{name} --version` exited with code {proc.returncode}: {out.strip()[:200]}")
    return out.strip().splitlines()[0][:80] if out.strip() else "unknown"


def detect_capabilities(
    *,
    limits: dict[str, Any] | None = None,
    force_refresh: bool = False,
) -> dict[str, Any]:
    global _cache
    now = time.monotonic()
    with _cache_lock:
        if not force_refresh and _cache is not None and now - _cache[0] < _CACHE_TTL_SECONDS:
            return dict(_cache[1])

    missing: list[str] = []
    reasons: list[str] = []
    versions: dict[str, str | None] = {"apbs": None, "pdb2pqr": None}

    for name in ("pdb2pqr", "apbs"):
        pin = EXPECTED_PINS[name]
        path = _resolve_binary(name)
        if path is None:
            missing.append(name)
            reasons.append(
                f"{name} executable not found on PATH (required pin: {name}={pin}; "
                f"override binary path with {BINARY_ENV[name]})"
            )
            continue
        try:
            versions[name] = _read_version(path, name)
        except Exception as exc:  # noqa: BLE001 - report honestly, never crash health
            missing.append(name)
            reasons.append(f"{name} found at {path} but version probe failed: {exc}")

    available = not missing and versions["apbs"] is not None and versions["pdb2pqr"] is not None
    report: dict[str, Any] = {
        "available": available,
        "missing": missing,
        "reasons": reasons,
        "versions": versions,
        "expectedVersions": dict(EXPECTED_PINS),
        "solver": {"name": "APBS", "version": versions["apbs"]},
        "prepTool": {"name": "PDB2PQR", "version": versions["pdb2pqr"]},
        "forcefields": list(FORCEFIELDS),
        "bcflOptions": list(BCFL_OPTIONS),
        "defaults": {
            "prepParams": {
                "forcefield": "AMBER",
                "ph": 7.0,
                "dropWater": True,
                "titrationStateMethod": "propka",
            },
            "solver": {
                "method": "mg-auto",
                "dime": list(DEFAULT_DIME),
                "pdie": 2.0,
                "sdie": 78.54,
                "ionicStrength": 0.15,
                "temperature": 298.15,
                "bcfl": "sdh",
                "srad": 1.4,
            },
            "inputFormat": "pdb",
            "units": "kT/e",
            "lengthUnits": "angstrom",
        },
    }
    if limits is not None:
        report["limits"] = limits

    with _cache_lock:
        _cache = (time.monotonic(), report)
    return dict(report)


def reset_capability_cache() -> None:
    global _cache
    with _cache_lock:
        _cache = None
