"""Cross-checks against a reference generated without the engine.

`fixtures/upstream_reference.json` is written by `upstream_reference.py`, which
never imports `engine`. The live cases here compare what the engine reports
against that file, and re-score the artifacts the engine writes with upstream
TMol, so a number the engine invented cannot pass.

A skip is never reported as a passing computation: the live cases need
TMOL_LIVE=1, and they skip when the recorded TMol or PyTorch build is not the
one installed, because numbers from another build prove nothing.
"""
import hashlib
import json
import os
import re
import unittest
from importlib.metadata import version
from pathlib import Path

import engine
import upstream_reference
from engine import Rejected

HERE = Path(__file__).parent
FIXTURES = HERE / "fixtures"
UPSTREAM = json.loads((FIXTURES / "upstream_reference.json").read_text())

# A PDB artifact carries three decimals, so re-scoring it moves the energy a
# little; an mmCIF artifact keeps the coordinates and stays exact.
RESCORE_TOLERANCE = {"pdb": 0.05, "cif": 0.005}
REFERENCE_TOLERANCE = 0.005

EDITS = {
    "gly": dict(replacements=[dict(chain="A", resi="2", to="VAL")], output_format="pdb"),
    "frag": dict(replacements=[dict(chain="A", resi="3", to="VAL")], output_format="pdb"),
    "1crn": dict(replacements=[dict(chain="A", resi="6", to="VAL")], output_format="cif"),
}


def task(name, operation, **kwargs):
    relative, fmt = upstream_reference.CASES[name]
    return dict(operation=operation, structure=(HERE / relative).read_text(), input_format=fmt,
                seed=1, output_format=kwargs.pop("output_format", "pdb"), **kwargs)


class IndependenceTest(unittest.TestCase):
    """The reference must not be the engine talking to itself."""

    def test_the_reference_script_does_not_import_the_engine(self):
        source = (HERE / "upstream_reference.py").read_text()
        self.assertIsNone(re.search(r"^\s*(?:import|from)\s+engine\b", source, re.MULTILINE))

    def test_the_reference_was_recorded_for_the_fixtures_on_disk(self):
        self.assertEqual(sorted(UPSTREAM["cases"]), sorted(upstream_reference.CASES))
        for name, case in UPSTREAM["cases"].items():
            with self.subTest(name):
                text = (HERE / upstream_reference.CASES[name][0]).read_text()
                self.assertEqual(case["sha256"], hashlib.sha256(text.encode()).hexdigest())
                self.assertEqual(case["residues"], len(case["per_residue"]))
                self.assertGreater(len(case["terms"]), 0)

    def test_the_reference_records_the_environment_it_needs(self):
        recorded = UPSTREAM["environment"]
        for key in ("device", "score_function", "seed", "tmol", "torch", "generated_by"):
            self.assertIn(key, recorded)
        self.assertEqual(recorded["generated_by"], "services/tmol/upstream_reference.py")


@unittest.skipUnless(os.getenv("TMOL_LIVE") == "1", "set TMOL_LIVE=1 for real TMol compute")
class UpstreamReferenceTest(unittest.TestCase):
    def setUp(self):
        recorded = UPSTREAM["environment"]
        current = dict(device=os.getenv("TMOL_DEVICE", "cpu"), tmol=version("tmol"))
        import torch

        current["torch"] = str(torch.__version__)
        if any(recorded[key] != value for key, value in current.items()):
            self.skipTest(f"the reference was recorded with {recorded}, not {current}; "
                          "regenerate it with upstream_reference.py --write")

    def test_the_engine_reports_the_upstream_energies(self):
        for name, case in UPSTREAM["cases"].items():
            with self.subTest(name):
                result = engine.compute(task(name, "tmol.score"))
                self.assertTrue(result["identity"]["verified"], result["identity"]["reason"])
                self.assertAlmostEqual(result["total_score"], case["total_score"],
                                       delta=REFERENCE_TOLERANCE)
                self.assertEqual([term["name"] for term in result["terms"]],
                                 [term["name"] for term in case["terms"]])
                for reported, expected in zip(result["terms"], case["terms"], strict=True):
                    self.assertAlmostEqual(reported["value"], expected["value"],
                                           delta=REFERENCE_TOLERANCE)
                self.assertEqual([(row["chain"], row["resi"], row["resn"]) for row in result["residues"]],
                                 [(row["chain"], row["resi"], row["resn"]) for row in case["per_residue"]])
                for reported, expected in zip(result["residues"], case["per_residue"], strict=True):
                    self.assertAlmostEqual(reported["score"], expected["score"],
                                           delta=REFERENCE_TOLERANCE)

    def test_an_artifact_carries_the_energy_the_engine_reported(self):
        for name, edit in EDITS.items():
            with self.subTest(name):
                result = engine.compute(task(name, "tmol.edit", **edit))
                self.assertTrue(result["writeback"]["safe"], result["writeback"]["reason"])
                artifact = result["artifacts"][0]
                fmt = edit["output_format"]
                rescored = upstream_reference.score(artifact["text"], fmt, optimize_hydrogens=False)
                self.assertEqual(len(rescored["residues"]), len(result["residues"]))
                self.assertAlmostEqual(rescored["total_score"], result["total_score"],
                                       delta=RESCORE_TOLERANCE[fmt])

    def test_a_structure_the_reference_never_saw_is_still_refused(self):
        # The cross-check must not soften the engine's refusals.
        with self.assertRaises(Rejected):
            engine.compute(dict(operation="tmol.score", structure="ATOM\n", input_format="pdb",
                                seed=1, output_format="pdb"))


if __name__ == "__main__":
    unittest.main()
