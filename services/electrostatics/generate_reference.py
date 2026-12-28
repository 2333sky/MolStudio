"""Generate REAL APBS reference fixture for MolStudio Electrostatics (AC5).

Requires real apbs=3.5.0 and pdb2pqr=3.8.0 on PATH (or via ES_APBS_BIN / ES_PDB2PQR_BIN).
Never fabricates or approximates values; exits non-zero if solvers are unavailable.

Usage (from services/electrostatics or repo root):
  python services/electrostatics/generate_reference.py --out-dir /tmp/es-ref-out
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import platform
import sys
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from capabilities import detect_capabilities  # noqa: E402
from dxgrid import grid_statistics, parse_dx, trilinear_interpolate  # noqa: E402
from params import PrepParamsModel, SolverParamsModel  # noqa: E402
from solver import run_electrostatics_pipeline  # noqa: E402

DEFAULT_FIXTURE = HERE / "fixtures" / "1crn.pdb"
FIXTURE_SOURCE_URL = "https://files.rcsb.org/download/1CRN.pdb"

# Deterministic off-node fractional coordinates inside the grid box. Fractions are
# chosen away from exact 0.5/integer indices so all 8 trilinear weights are exercised.
PROBE_FRACTIONS: list[list[float]] = [
    [0.137, 0.219, 0.353],
    [0.5, 0.5, 0.5],
    [0.823, 0.741, 0.619],
    [0.211, 0.863, 0.437],
    [0.619, 0.257, 0.773],
    [0.333, 0.471, 0.629],
    [0.509, 0.493, 0.531],
    [0.913, 0.119, 0.443],
    [0.083, 0.517, 0.917],
    [0.277, 0.601, 0.139],
    [0.731, 0.389, 0.859],
    [0.449, 0.883, 0.277],
    [0.167, 0.373, 0.511],
    [0.587, 0.157, 0.691],
    [0.907, 0.671, 0.083],
    [0.381, 0.793, 0.921],
]

# Exact grid-node indices used to verify z-fastest ((i*ny + j)*nz + k) indexing in TS.
NODE_PROBE_INDICES: list[list[int]] = [
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
    [10, 20, 30],
    [24, 24, 24],
    [17, 31, 23],
    [48, 48, 48],
]


def reference_models() -> tuple[PrepParamsModel, SolverParamsModel]:
    # 49^3 = 117,649 voxels keeps the real uncompressed OpenDX fixture < 2 MB.
    prep = PrepParamsModel(
        forcefield="AMBER", ph=7.0, drop_water=True, titration_state_method="propka"
    )
    solver = SolverParamsModel(
        method="mg-auto",
        dime=(49, 49, 49),
        pdie=2.0,
        sdie=78.54,
        ionic_strength=0.15,
        temperature=298.15,
        fglen=(60.0, 60.0, 60.0),
        cglen=(90.0, 90.0, 90.0),
        bcfl="sdh",
        srad=1.4,
    )
    return prep, solver


def compute_probe_values(dx_text: str) -> dict:
    parsed = parse_dx(dx_text, length_units="angstrom")
    ox, oy, oz = parsed["origin"]
    sx, sy, sz = parsed["spacing"]
    nx, ny, nz = parsed["dimensions"]

    probes = []
    for frac in PROBE_FRACTIONS:
        point = [
            ox + frac[0] * (nx - 1) * sx,
            oy + frac[1] * (ny - 1) * sy,
            oz + frac[2] * (nz - 1) * sz,
        ]
        val = trilinear_interpolate(parsed, point[0], point[1], point[2], outside="reject")
        probes.append({"fractional": frac, "point": point, "potential": val})

    node_probes = []
    for ijk in NODE_PROBE_INDICES:
        i, j, k = ijk
        assert i < nx and j < ny and k < nz
        point = [ox + i * sx, oy + j * sy, oz + k * sz]
        val = trilinear_interpolate(parsed, point[0], point[1], point[2], outside="reject")
        raw_val = parsed["values"][(i * ny + j) * nz + k]
        if abs(val - raw_val) > 1e-9:
            raise RuntimeError(
                f"trilinear node check failed at {ijk}: {val} != {raw_val} (index order bug?)"
            )
        node_probes.append({"indices": ijk, "point": point, "potential": raw_val})

    return {
        "dimensions": [int(nx), int(ny), int(nz)],
        "origin": [float(v) for v in parsed["origin"]],
        "spacing": [float(v) for v in parsed["spacing"]],
        "units": parsed["units"],
        "unitsHeader": parsed["unitsHeader"],
        "statistics": grid_statistics(parsed["values"]),
        "probes": probes,
        "nodeProbes": node_probes,
    }


def generate_reference(out_dir: Path, fixture: Path = DEFAULT_FIXTURE) -> dict:
    caps = detect_capabilities(force_refresh=True)
    if not caps["available"]:
        raise SystemExit(
            "PDB2PQR + APBS prerequisites unavailable; refusing to fabricate reference values: "
            + "; ".join(caps["reasons"])
        )

    structure_text = fixture.read_text(encoding="utf-8")
    fixture_sha = hashlib.sha256(fixture.read_bytes()).hexdigest()
    prep, sp = reference_models()

    grid, dx_text, meta = run_electrostatics_pipeline(
        structure_text,
        prep,
        sp,
        structure_fingerprint="sha256:" + fixture_sha,
        versions=caps["versions"],
        timeout_seconds=300.0,
        pdb2pqr_bin=os.environ.get("ES_PDB2PQR_BIN", "pdb2pqr"),
        apbs_bin=os.environ.get("ES_APBS_BIN", "apbs"),
    )

    probe_data = compute_probe_values(dx_text)
    if probe_data["dimensions"] != grid["dimensions"]:
        raise RuntimeError("grid dimensions mismatch between service grid and .dx parser")
    stats = probe_data["statistics"]
    if not (stats["absmax"] > 0.0 and stats["max"] > stats["min"]):
        raise RuntimeError(f"APBS grid looks degenerate (statistics={stats})")

    reference = {
        "schemaVersion": 1,
        "generator": "services/electrostatics/generate_reference.py",
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "provenanceNote": (
            "Real PDB2PQR + APBS OpenDX potential grid on 1CRN crambin. Potentials in kT/e, "
            "coordinates in Angstrom. Trilinear interpolation index order is z-fastest "
            "((i*ny + j)*nz + k). No fabricated or Coulomb-approximation values."
        ),
        "environment": {
            "apbsVersion": caps["versions"]["apbs"],
            "pdb2pqrVersion": caps["versions"]["pdb2pqr"],
            "platform": f"{platform.system()}-{platform.machine()}",
            "pythonVersion": platform.python_version(),
            "ompNumThreads": "1",
        },
        "inputFixture": {
            "path": "services/electrostatics/fixtures/1crn.pdb",
            "sourceUrl": FIXTURE_SOURCE_URL,
            "sha256": fixture_sha,
        },
        "prepParams": meta["prepParams"],
        "solverParameters": meta["solverParameters"],
        "cacheKey": meta["cacheKey"],
        "structureFingerprint": "sha256:" + fixture_sha,
        "commands": {
            "pdb2pqrArgv": grid["provenance"]["pdb2pqrArgv"],
            "apbsArgv": grid["provenance"]["apbsArgv"],
            "apbsInput": grid["provenance"]["apbsInput"],
        },
        "dx": {
            "sha256": meta["dxSha256"],
            "bytes": len(dx_text.encode("utf-8")),
            "lengthUnits": "angstrom",
            "units": probe_data["units"],
            "unitsHeader": probe_data["unitsHeader"],
            "dimensions": probe_data["dimensions"],
            "origin": probe_data["origin"],
            "spacing": probe_data["spacing"],
            "statistics": stats,
            "valuesOrder": "x-outer, y-middle, z-fastest ((i*ny + j)*nz + k)",
        },
        "probes": probe_data["probes"],
        "nodeProbes": probe_data["nodeProbes"],
        "tolerance": {
            "abs": 1e-3,
            "rel": 1e-2,
            "crossLanguageAbs": 1e-5,
            "rationale": (
                "APBS OpenDX writes values as %.6e (7 significant digits; max decimal rounding "
                "relative error 5e-7). Probes interpolate the exact parsed .dx values, so TS "
                "trilinear on the committed .dx must match within 1e-5 kT/e (float64 math ~1e-12 "
                "expected). Fresh APBS runs are compared with abs=1e-3 kT/e, rel=1e-2 to absorb "
                "small BLAS/OpenMP floating-point reduction differences across runners while "
                "remaining far tighter than physical parameter changes (pdie/sdie/ionic strength)."
            ),
        },
    }

    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "reference_apbs.json").write_text(
        json.dumps(reference, indent=2) + "\n", encoding="utf-8"
    )
    (out_dir / "pot.dx").write_bytes(dx_text.encode("utf-8"))
    (out_dir / "pot.dx.gz").write_bytes(gzip.compress(dx_text.encode("utf-8"), mtime=0))
    return reference


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out-dir", required=True, type=Path, help="Output directory")
    parser.add_argument("--fixture", type=Path, default=DEFAULT_FIXTURE, help="Input PDB fixture")
    args = parser.parse_args()
    ref = generate_reference(args.out_dir.resolve(), args.fixture.resolve())
    print(
        json.dumps(
            {
                "outDir": str(args.out_dir),
                "apbsVersion": ref["environment"]["apbsVersion"],
                "pdb2pqrVersion": ref["environment"]["pdb2pqrVersion"],
                "dimensions": ref["dx"]["dimensions"],
                "origin": ref["dx"]["origin"],
                "spacing": ref["dx"]["spacing"],
                "statistics": ref["dx"]["statistics"],
                "dxBytes": ref["dx"]["bytes"],
                "dxSha256": ref["dx"]["sha256"],
                "firstProbe": ref["probes"][0],
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
