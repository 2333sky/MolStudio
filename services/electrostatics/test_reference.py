"""AC5 real PDB2PQR + APBS reference numerical comparison.

- In CI solver job (ES_REQUIRE_SOLVER=1): MUST run real solvers and compare; any missing
  binary, version mismatch, or numerical deviation outside tolerance FAILS the test
  (never skipped, never approximated).
- Locally without PDB2PQR/APBS: skips with an explicit prerequisite reason.

Run from services/electrostatics:
  ES_REQUIRE_SOLVER=1 python -m unittest -v test_reference
"""
from __future__ import annotations

import hashlib
import json
import os
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
REF_PATH = HERE / "fixtures" / "reference_apbs.json"
FIXTURE_PATH = HERE / "fixtures" / "1crn.pdb"

from capabilities import detect_capabilities  # noqa: E402
from generate_reference import compute_probe_values, reference_models  # noqa: E402
from solver import run_electrostatics_pipeline  # noqa: E402


class ReferenceSolverComparisonTests(unittest.TestCase):
    def test_real_apbs_matches_committed_reference(self):
        require_solver = os.environ.get("ES_REQUIRE_SOLVER", "") in ("1", "true", "yes")
        if not REF_PATH.is_file():
            msg = f"reference fixture missing: {REF_PATH}"
            if require_solver:
                self.fail(msg)
            self.skipTest(msg)

        ref = json.loads(REF_PATH.read_text(encoding="utf-8"))
        caps = detect_capabilities(force_refresh=True)
        if not caps["available"]:
            msg = "PDB2PQR + APBS unavailable: " + "; ".join(caps["reasons"])
            if require_solver:
                self.fail(msg)
            self.skipTest(msg)

        if require_solver:
            self.assertEqual(
                caps["versions"]["apbs"], ref["environment"]["apbsVersion"],
                "APBS version mismatch against reference provenance",
            )
            self.assertEqual(
                caps["versions"]["pdb2pqr"], ref["environment"]["pdb2pqrVersion"],
                "PDB2PQR version mismatch against reference provenance",
            )
        self.assertEqual(caps["versions"]["apbs"], "3.5.0")
        self.assertEqual(caps["versions"]["pdb2pqr"], "3.8.0")

        fixture_bytes = FIXTURE_PATH.read_bytes()
        fixture_sha = hashlib.sha256(fixture_bytes).hexdigest()
        self.assertEqual(fixture_sha, ref["inputFixture"]["sha256"], "input fixture sha256 drift")

        prep, sp = reference_models()
        structure_text = fixture_bytes.decode("utf-8")
        _grid, dx_text, meta = run_electrostatics_pipeline(
            structure_text,
            prep,
            sp,
            structure_fingerprint=ref["structureFingerprint"],
            versions=caps["versions"],
            timeout_seconds=300.0,
            pdb2pqr_bin=os.environ.get("ES_PDB2PQR_BIN", "pdb2pqr"),
            apbs_bin=os.environ.get("ES_APBS_BIN", "apbs"),
        )

        self.assertEqual(meta["cacheKey"], ref["cacheKey"], "deterministic cacheKey changed")
        self.assertEqual(meta["prepParams"], ref["prepParams"])
        self.assertEqual(meta["solverParameters"], ref["solverParameters"])

        fresh = compute_probe_values(dx_text)
        self.assertEqual(fresh["dimensions"], ref["dx"]["dimensions"])
        self.assertEqual(fresh["units"], ref["dx"]["units"])
        for a, b in zip(fresh["origin"], ref["dx"]["origin"]):
            self.assertAlmostEqual(a, b, delta=1e-4)
        for a, b in zip(fresh["spacing"], ref["dx"]["spacing"]):
            self.assertAlmostEqual(a, b, delta=1e-5)

        tol_abs = float(ref["tolerance"]["abs"])
        tol_rel = float(ref["tolerance"]["rel"])

        def check_close(got: float, expected: float, label: str) -> None:
            bound = tol_abs + tol_rel * abs(expected)
            diff = abs(got - expected)
            self.assertLessEqual(
                diff, bound,
                f"{label}: got {got:.8g}, ref {expected:.8g}, abs diff {diff:.3g} > bound {bound:.3g}",
            )

        for key in ("min", "max", "mean", "absmax"):
            check_close(fresh["statistics"][key], ref["dx"]["statistics"][key], f"stat.{key}")

        max_abs_diff = 0.0
        max_rel_diff = 0.0
        self.assertEqual(len(fresh["probes"]), len(ref["probes"]))
        for idx, (g, r) in enumerate(zip(fresh["probes"], ref["probes"])):
            self.assertEqual(g["fractional"], r["fractional"])
            diff = abs(g["potential"] - r["potential"])
            max_abs_diff = max(max_abs_diff, diff)
            if abs(r["potential"]) > 1e-6:
                max_rel_diff = max(max_rel_diff, diff / abs(r["potential"]))
            check_close(g["potential"], r["potential"], f"probe[{idx}] point={g['point']}")

        self.assertEqual(len(fresh["nodeProbes"]), len(ref["nodeProbes"]))
        for idx, (g, r) in enumerate(zip(fresh["nodeProbes"], ref["nodeProbes"])):
            self.assertEqual(g["indices"], r["indices"])
            check_close(g["potential"], r["potential"], f"nodeProbe[{idx}] indices={g['indices']}")

        dx_sha_fresh = hashlib.sha256(dx_text.encode("utf-8")).hexdigest()
        print(
            f"\n[AC5 real APBS reference] apbs={caps['versions']['apbs']} pdb2pqr={caps['versions']['pdb2pqr']} "
            f"probes={len(ref['probes'])} maxAbsProbeDiff={max_abs_diff:.6e} "
            f"maxRelProbeDiff={max_rel_diff:.6e} dxShaExactMatch={dx_sha_fresh == ref['dx']['sha256']}"
        )


if __name__ == "__main__":
    unittest.main()
