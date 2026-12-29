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

        # Issue #69: versioned solver provenance report from REAL PDB2PQR 3.8.0 + APBS 3.5.0.
        report = _grid["provenance"]["report"]
        self.assertIs(report, meta["report"])
        self.assertEqual(report["reportVersion"], 1)
        self.assertEqual(report["sourceKind"], "solver")
        self.assertEqual(report["tools"]["pdb2pqr"]["version"], "3.8.0")
        self.assertEqual(report["tools"]["apbs"]["version"], "3.5.0")
        self.assertEqual(report["tools"]["pdb2pqr"]["version"], caps["versions"]["pdb2pqr"])
        self.assertEqual(report["tools"]["apbs"]["version"], caps["versions"]["apbs"])
        self.assertEqual(report["parameters"]["prep"], ref["prepParams"])
        self.assertEqual(report["parameters"]["solver"], ref["solverParameters"])
        for forbidden in ("palette", "paletteId", "domain", "opacity"):
            self.assertNotIn(forbidden, report["parameters"]["prep"])
            self.assertNotIn(forbidden, report["parameters"]["solver"])
        self.assertEqual(report["units"]["length"], "angstrom")
        self.assertEqual(report["units"]["potential"], "kT/e")
        self.assertEqual(report["units"]["temperatureUnit"], "K")
        self.assertEqual(report["input"]["sha256"], fixture_sha)
        self.assertEqual(report["input"]["atomCount"], 327)
        self.assertEqual(report["grid"]["dimensions"], ref["dx"]["dimensions"])
        self.assertEqual(report["grid"]["voxelCount"], 49 ** 3)
        self.assertEqual(
            report["grid"]["voxelCount"],
            report["grid"]["dimensions"][0] * report["grid"]["dimensions"][1] * report["grid"]["dimensions"][2],
        )
        for v in report["grid"]["origin"]:
            self.assertTrue(abs(v) < 1e6)
        for s in report["grid"]["spacing"]:
            self.assertTrue(0 < s < 100)
        self.assertGreater(report["prepared"]["addedHydrogenCount"], 0)
        self.assertGreaterEqual(report["diff"]["addedHydrogenCount"], report["prepared"]["addedHydrogenCount"])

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


    def test_fixed_sample_adds_hydrogen_and_loses_heavy_atoms_real_solver(self):
        """Issue #69 fixed sample: PDB2PQR adds H while dropping water O heavy atoms."""
        require_solver = os.environ.get("ES_REQUIRE_SOLVER", "") in ("1", "true", "yes")
        caps = detect_capabilities(force_refresh=True)
        if not caps["available"]:
            msg = "PDB2PQR + APBS unavailable: " + "; ".join(caps["reasons"])
            if require_solver:
                self.fail(msg)
            self.skipTest(msg)
        self.assertEqual(caps["versions"]["apbs"], "3.5.0")
        self.assertEqual(caps["versions"]["pdb2pqr"], "3.8.0")

        from params import PrepParamsModel, SolverParamsModel

        sample_path = HERE / "fixtures" / "provenance_add_h_and_loss.pdb"
        raw = sample_path.read_bytes()
        structure_text = raw.decode("utf-8")
        sample_sha = hashlib.sha256(raw).hexdigest()
        prep = PrepParamsModel(forcefield="AMBER", ph=7.0, drop_water=True, titration_state_method="propka")
        sp = SolverParamsModel(method="mg-auto", dime=(33, 33, 33))
        grid, _dx, _meta = run_electrostatics_pipeline(
            structure_text,
            prep,
            sp,
            versions=caps["versions"],
            timeout_seconds=300.0,
            pdb2pqr_bin=os.environ.get("ES_PDB2PQR_BIN", "pdb2pqr"),
            apbs_bin=os.environ.get("ES_APBS_BIN", "apbs"),
        )
        report = grid["provenance"]["report"]
        self.assertEqual(report["reportVersion"], 1)
        self.assertEqual(report["tools"]["pdb2pqr"]["version"], "3.8.0")
        self.assertEqual(report["tools"]["apbs"]["version"], "3.5.0")
        self.assertEqual(report["input"]["sha256"], sample_sha)
        self.assertEqual(report["input"]["atomCount"], 335)
        self.assertEqual(report["units"]["potential"], "kT/e")
        self.assertEqual(report["units"]["length"], "angstrom")
        self.assertEqual(report["parameters"]["prep"], prep.to_canonical())
        self.assertEqual(report["parameters"]["solver"]["dime"], [33, 33, 33])
        # 8 explicit HETATM water O atoms are dropped by --drop-water while PDB2PQR adds H.
        self.assertGreater(report["prepared"]["addedHydrogenCount"], 0)
        self.assertGreater(report["prepared"]["droppedHeavyAtomCount"], 0)
        unmatched_heavy = [u for u in report["diff"]["unmatched"] if u["atomClass"] == "heavy"]
        self.assertTrue(unmatched_heavy, "expected at least one unmatched heavy atom in report list")
        self.assertTrue(any(u["resName"] == "HOH" for u in unmatched_heavy))
        self.assertEqual(report["prepared"]["droppedHeavyAtomCount"], report["diff"]["unmatchedTotal"] - sum(1 for u in report["diff"]["unmatched"] if u["atomClass"] == "hydrogen"))


if __name__ == "__main__":
    unittest.main()
