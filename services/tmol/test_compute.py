"""Engine contract and fixed-reference tests.

Parsing, identity and contract cases need no native runtime. The reference
cases run real TMol on the CPU and compare against `fixtures/reference.json`,
which records what this engine produced with TMol 1.1.0 and PyTorch 2.15.0+cpu
at seed 1. They are skipped unless TMOL_LIVE=1, because a skipped test is never
reported as a passing computation.
"""
import json
import os
import unittest
from pathlib import Path

import engine
from engine import Rejected

FIXTURES = Path(__file__).with_name("fixtures")
GLY = Path(__file__).with_name("gly.pdb").read_text()
FRAG = (FIXTURES / "frag.pdb").read_text()
LABEL_CIF = (FIXTURES / "label_only.cif").read_text()
REFERENCE = json.loads((FIXTURES / "reference.json").read_text())

AUTH_CIF = """data_auth
loop_
_atom_site.group_PDB
_atom_site.type_symbol
_atom_site.label_atom_id
_atom_site.label_comp_id
_atom_site.label_asym_id
_atom_site.label_seq_id
_atom_site.pdbx_PDB_ins_code
_atom_site.auth_seq_id
_atom_site.auth_comp_id
_atom_site.auth_asym_id
_atom_site.auth_atom_id
_atom_site.Cartn_x
_atom_site.Cartn_y
_atom_site.Cartn_z
ATOM N N   GLY A 1 ? 101 GLY B N   29.361 39.686 5.862
ATOM C CA  GLY A 1 ? 101 GLY B CA  30.307 38.663 5.319
ATOM C C   GLY A 1 ? 101 GLY B C   29.760 38.071 4.022
ATOM O O   GLY A 1 ? 101 GLY B O   28.600 38.302 3.676
ATOM N N   ALA A 2 A 102 ALA B N   30.429 37.321 3.402
ATOM C CA  ALA A 2 A 102 ALA B CA  29.991 36.689 2.165
ATOM C C   ALA A 2 A 102 ALA B C   30.978 35.640 1.699
ATOM O O   ALA A 2 A 102 ALA B O   31.856 35.269 2.490
ATOM C CB  ALA A 2 A 102 ALA B CB  28.586 36.078 2.363
"""


def task(structure, operation, fmt="pdb", **kwargs):
    return dict(operation=operation, structure=structure, input_format=fmt, seed=1,
                output_format=kwargs.pop("output_format", "pdb"), **kwargs)


def residue(chain, resi, to=None):
    item = dict(chain=chain, resi=resi)
    if to:
        item["to"] = to
    return item


CASES = {
    "gly.score": task(GLY, "tmol.score"),
    "gly.gradients": task(GLY, "tmol.gradients"),
    "gly.repack_all": task(GLY, "tmol.repack", repack_all=True),
    "gly.repack_subset": task(GLY, "tmol.repack", repack=[residue("A", "2")]),
    "gly.minimize": task(GLY, "tmol.minimize"),
    "gly.relax": task(GLY, "tmol.relax", num_repeats=1),
    "gly.edit": task(GLY, "tmol.edit", replacements=[residue("A", "2", "VAL")]),
    "frag.score": task(FRAG, "tmol.score"),
    "frag.repack_all": task(FRAG, "tmol.repack", repack_all=True),
    "frag.repack_subset": task(FRAG, "tmol.repack", repack=[residue("A", "3"), residue("A", "4")]),
    "frag.minimize_subset": task(FRAG, "tmol.minimize", repack=[residue("A", "3"), residue("A", "4")]),
    "frag.minimize_chi_subset": task(FRAG, "tmol.minimize", space="chi",
                                     repack=[residue("A", "3"), residue("A", "4")]),
    "frag.minimize_all": task(FRAG, "tmol.minimize", max_iterations=50),
    "frag.relax_subset": task(FRAG, "tmol.relax", num_repeats=1,
                              repack=[residue("A", "3"), residue("A", "4")]),
    "frag.edit": task(FRAG, "tmol.edit", replacements=[residue("A", "3", "VAL")]),
    "frag.edit_shell": task(FRAG, "tmol.edit", shell_angstrom=6.0,
                            replacements=[residue("A", "3", "VAL")]),
    "cif.score": task(LABEL_CIF, "tmol.score", fmt="cif"),
    "cif.edit_pdb": task(LABEL_CIF, "tmol.edit", fmt="cif", output_format="pdb",
                         replacements=[residue("A", "2", "VAL")]),
    "cif.edit_cif": task(LABEL_CIF, "tmol.edit", fmt="cif", output_format="cif",
                         replacements=[residue("A", "2", "VAL")]),
}


class IdentityTest(unittest.TestCase):
    def test_pdb_residues_carry_author_identity(self):
        atoms, refs = engine.inspect(GLY, "pdb")
        self.assertEqual(atoms, 13)
        self.assertEqual([(r["chain"], r["resi"], r["resn"], r["authority"]) for r in refs],
                         [("A", "1", "GLY", "auth"), ("A", "2", "GLY", "auth"), ("A", "3", "GLY", "auth")])
        self.assertEqual(refs[0]["label_chain"], None)

    def test_cif_prefers_author_numbering_and_keeps_insertion_codes(self):
        _, refs = engine.inspect(AUTH_CIF, "cif")
        self.assertEqual([(r["chain"], r["resi"], r["ins_code"]) for r in refs],
                         [("B", "101", ""), ("B", "102A", "A")])
        self.assertEqual([(r["label_chain"], r["label_seq"]) for r in refs], [("A", 1), ("A", 2)])
        self.assertTrue(all(r["authority"] == "auth" for r in refs))

    def test_cif_without_author_columns_falls_back_to_label(self):
        _, refs = engine.inspect(LABEL_CIF, "cif")
        self.assertEqual([(r["chain"], r["resi"]) for r in refs], [("A", "1"), ("A", "2")])
        self.assertTrue(all(r["authority"] == "label" for r in refs))

    def test_refused_structures(self):
        cases = {
            "non-protein": GLY.replace("ATOM", "HETATM"),
            "alternate location": GLY.replace("  N   GLY", "  N  AGLY"),
            "two models": "MODEL\n" + GLY + "ENDMDL\nMODEL\n" + GLY + "ENDMDL\n",
            "unknown residue": GLY.replace("GLY", "XYZ"),
            "incomplete backbone": "\n".join(l for l in GLY.splitlines() if " CA " not in l),
            "non-finite coordinate": GLY.replace("1.460", "  inf"),
            "no atoms": "END\n",
        }
        for name, text in cases.items():
            with self.subTest(name), self.assertRaises(Rejected):
                engine.inspect(text, "pdb")
        with self.assertRaises(Rejected):
            engine.inspect(GLY, "mol2")
        with self.assertRaises(Rejected):
            engine.inspect("data_x\nloop_\n_atom_site.id\n1\n", "cif")

    def test_selectors_resolve_uniquely_or_are_refused(self):
        _, refs = engine.inspect(AUTH_CIF, "cif")
        index = engine._index(refs)
        self.assertEqual(engine._resolve(index, "B", "102A"), 1)
        # A residue that exists only with an insertion code is named, never
        # guessed: the caller is told which identifier the structure uses.
        with self.assertRaises(Rejected) as cm:
            engine._resolve(index, "B", "102")
        self.assertIn("B:102A", str(cm.exception))
        with self.assertRaises(Rejected):
            engine._resolve(index, "B", "999")


class ContractTest(unittest.TestCase):
    def test_refused_requests(self):
        cases = {
            "unknown operation": task(GLY, "tmol.nope"),
            "no structure": dict(operation="tmol.score", seed=1),
            "parameter of another operation": task(GLY, "tmol.score", repack_all=True),
            "edit without replacements": task(GLY, "tmol.edit"),
            "both selectors": task(GLY, "tmol.repack", repack_all=True, repack=[residue("A", "1")]),
            "unknown residue": task(GLY, "tmol.repack", repack=[residue("A", "9")]),
            "unknown residue type": task(GLY, "tmol.edit", replacements=[residue("A", "1", "XYZ")]),
            "unknown group residue": task(GLY, "tmol.score", groups=[dict(name="g", residues=[residue("A", "9")])]),
            "batch without inputs": dict(operation="tmol.batch", batch_operation="tmol.score", seed=1),
            "batch with a structure": dict(operation="tmol.batch", batch_operation="tmol.score", seed=1,
                                           structure=GLY, inputs=[dict(structure=GLY, input_format="pdb")]),
            "batch of an unknown operation": dict(operation="tmol.batch", batch_operation="tmol.nope", seed=1,
                                                  inputs=[dict(structure=GLY, input_format="pdb")]),
        }
        for name, request in cases.items():
            with self.subTest(name), self.assertRaises(Rejected):
                engine.validate(request)

    def test_accepted_requests(self):
        engine.validate(task(GLY, "tmol.score", groups=[dict(name="all", residues=[residue("A", "1")])]))
        engine.validate(task(GLY, "tmol.edit", replacements=[residue("A", "2", "VAL")], shell_angstrom=6.0))
        engine.validate(dict(operation="tmol.batch", batch_operation="tmol.score", seed=1,
                             inputs=[dict(structure=GLY, input_format="pdb")]))

    def test_writeback_refuses_a_mapping_it_cannot_prove(self):
        _, refs = engine.inspect(LABEL_CIF, "cif")
        refused = engine._writeback(GLY, "pdb", refs, {}, "label")
        self.assertFalse(refused["safe"])
        self.assertIn("label", refused["reason"])

        _, auth_refs = engine.inspect(GLY, "pdb")
        accepted = engine._writeback(GLY, "pdb", auth_refs, {}, "auth")
        self.assertTrue(accepted["safe"])
        self.assertEqual(len(accepted["residues"]), len(auth_refs))

        renumbered = GLY.replace(" A   2 ", " A   7 ")
        self.assertFalse(engine._writeback(renumbered, "pdb", auth_refs, {}, "auth")["safe"])
        self.assertFalse(engine._writeback(GLY, "pdb", auth_refs, {0: "VAL"}, "auth")["safe"])
        self.assertFalse(engine._writeback("ATOM\n", "pdb", auth_refs, {}, "auth")["safe"])


@unittest.skipUnless(os.getenv("TMOL_LIVE") == "1", "set TMOL_LIVE=1 for real TMol compute")
class ReferenceTest(unittest.TestCase):
    def test_every_case_matches_its_recorded_result(self):
        self.assertEqual(sorted(CASES), sorted(REFERENCE["cases"]))
        for name, request in CASES.items():
            with self.subTest(name):
                engine.validate(request)
                result = engine.compute(request)
                expected = REFERENCE["cases"][name]
                self.assertAlmostEqual(result["total_score"], expected["total_score"], delta=0.05)
                self.assertTrue(result["identity"]["verified"], result["identity"]["reason"])
                if "total_gradient_norm" in expected:
                    self.assertAlmostEqual(result["total_gradient_norm"],
                                           expected["total_gradient_norm"], delta=0.05)
                    self.assertEqual(len(result["gradients"]), len(expected["gradients"]))
                    for row, value in zip(result["gradients"], expected["gradients"], strict=True):
                        self.assertAlmostEqual(row["gradient"], value, delta=0.05)
                if "writeback" in expected:
                    self.assertEqual(result["writeback"]["safe"], expected["writeback"]["safe"])
                    if expected["writeback"]["reason"]:
                        self.assertIn(expected["writeback"]["reason"], result["writeback"]["reason"])
                    self.assertEqual(len(result["artifacts"]), 1)
                    self.assertGreater(len(result["artifacts"][0]["text"]), 0)

    def test_subset_minimization_freezes_every_other_residue(self):
        import torch
        import tmol

        pose = engine._build_pose(FRAG, "pdb", 1)
        before = pose.coords.clone()
        function = tmol.beta2016_score_function(device=pose.device)
        moved = engine._minimize(pose, function, [2, 3], "cartesian", None, engine._Trace())
        offsets = pose.block_coord_offset64[0].tolist()
        counts = pose.n_ats_per_block[0].tolist()
        delta = (moved.coords - before).abs().max(dim=-1).values[0]
        for block in range(pose.max_n_blocks):
            start = offsets[block]
            change = float(delta[start:start + counts[block]].max())
            if block in (2, 3):
                self.assertGreater(change, 0.0)
            else:
                self.assertEqual(change, 0.0)

    def test_batch_reports_each_input_separately(self):
        request = dict(operation="tmol.batch", batch_operation="tmol.score", seed=1, output_format="pdb",
                       inputs=[dict(structure=GLY, input_format="pdb"),
                               dict(structure="ATOM\n", input_format="pdb")])
        engine.validate(request)
        result = engine.compute(request)
        self.assertEqual((result["succeeded"], result["failed"]), (1, 1))
        self.assertTrue(result["results"][0]["ok"])
        self.assertAlmostEqual(result["results"][0]["result"]["total_score"],
                               REFERENCE["cases"]["gly.score"]["total_score"], delta=0.05)
        self.assertFalse(result["results"][1]["ok"])
        self.assertIn("Invalid atom", result["results"][1]["error"])

    def test_batch_of_refused_inputs_fails_the_job(self):
        request = dict(operation="tmol.batch", batch_operation="tmol.score", seed=1, output_format="pdb",
                       inputs=[dict(structure="ATOM\n", input_format="pdb")])
        with self.assertRaises(Rejected):
            engine.compute(request)


if __name__ == "__main__":
    unittest.main()
