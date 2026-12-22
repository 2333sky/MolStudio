"""Engine contract and fixed-reference tests.

Parsing, identity and contract cases need no native runtime. The reference
cases run real TMol on the CPU and compare against `fixtures/reference.json`,
which records what this engine produced with TMol 1.1.0 and PyTorch 2.15.0+cpu
at seed 1. They are skipped unless TMOL_LIVE=1, because a skipped test is never
reported as a passing computation.
"""
import json
import math
import os
import unittest
from pathlib import Path
from unittest import mock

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


AUTH_TAGS = [line.split(".", 1)[1] for line in AUTH_CIF.splitlines() if line.startswith("_atom_site.")]
AUTH_ROWS = [line for line in AUTH_CIF.splitlines() if line.startswith("ATOM")]


def laid_out(tokens_per_line):
    """The records of AUTH_CIF with a different number of tokens per line.

    One token per line splits every record; one line for the whole loop packs
    several records together. A parser that reads lines instead of tokens
    answers differently for each of them.
    """
    tokens = [token for row in AUTH_ROWS for token in row.split()]
    lines = ["data_layout", "loop_"] + [f"_atom_site.{tag}" for tag in AUTH_TAGS]
    lines += [" ".join(tokens[start:start + tokens_per_line])
              for start in range(0, len(tokens), tokens_per_line)]
    return "\n".join(lines) + "\n"


def snapshot(entries):
    """What `_pose_atoms` reports for a structure: atom names and coordinates."""
    return [dict(names=list(entry["atoms"]),
                 coords=[tuple(xyz) for xyz in entry["atoms"].values()]) for entry in entries]


def artifact(entries, blocks, resnames=None):
    """A PDB artifact carrying `blocks` under the identifiers of `entries`."""
    lines = []
    serial = 1
    for position, (entry, block) in enumerate(zip(entries, blocks, strict=True)):
        resn = (resnames or [item["resn"] for item in entries])[position]
        seq = int(entry["resi"].rstrip("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"))
        for name, (x, y, z) in zip(block["names"], block["coords"], strict=True):
            lines.append(
                f"ATOM  {serial:5d} {name:<4s} {resn:>3s} {entry['chain']}{seq:4d}"
                f"{entry['ins_code'] or ' '}"
                f"   {x:8.3f}{y:8.3f}{z:8.3f}  1.00  0.00           {name[0]:>2s}")
            serial += 1
    return "\n".join(lines) + "\nEND\n"


def shifted(block, delta):
    return dict(names=block["names"],
                coords=[(x + delta, y, z) for x, y, z in block["coords"]])


TWO_CHAIN = artifact(
    [dict(chain="A", resi="1", resn="GLY", ins_code=""),
     dict(chain="A", resi="2", resn="GLY", ins_code="A"),
     dict(chain="B", resi="7", resn="GLY", ins_code="")],
    [dict(names=["N", "CA", "C", "O"],
          coords=[(0.0, 0.0, 0.0), (1.460, 0.0, 0.0), (2.0, 1.42, 0.0), (1.32, 2.4, 0.2)]),
     dict(names=["N", "CA", "C", "O"],
          coords=[(3.29, 1.51, -0.24), (4.0, 0.3, -0.6), (5.5, 0.55, -0.4), (6.0, 1.66, -0.2)]),
     dict(names=["N", "CA", "C", "O"],
          coords=[(6.2, -0.56, -0.47), (7.64, -0.46, -0.26), (8.2, -1.84, 0.05), (7.5, -2.86, 0.1)])])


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


class CifStreamTest(unittest.TestCase):
    """The parser reads a token stream, so layout never decides what a record is."""

    def test_layout_does_not_change_the_records(self):
        expected = engine.inspect(AUTH_CIF, "cif")
        # One token per line splits every record; one line for the whole loop
        # packs several records together.
        for tokens_per_line in (1, 2, 3, 5, 14, 14 * len(AUTH_ROWS)):
            with self.subTest(tokens_per_line=tokens_per_line):
                self.assertEqual(engine.inspect(laid_out(tokens_per_line), "cif"), expected)

    def test_comments_and_unrelated_loops_are_not_records(self):
        text = "\n".join([
            "data_decorated",
            "# a comment before the first loop",
            "loop_",
            "_struct.pdbx_descriptor",
            "_struct.title",
            "'crambin'",
            ";a multi-line value",
            "that mentions _atom_site.id and loop_",
            "and would be a record if it were read as tokens",
            ";",
            "loop_",
            *[f"_atom_site.{tag}" for tag in AUTH_TAGS],
            "# a comment inside the loop",
            *[row + "  # a trailing comment" for row in AUTH_ROWS[:4]],
            *AUTH_ROWS[4:],
            "# a comment after the loop",
        ]) + "\n"
        self.assertEqual(engine.inspect(text, "cif"), engine.inspect(AUTH_CIF, "cif"))

    def test_quoted_values_are_one_token_and_are_stripped(self):
        quoted = ["data_quoted", "loop_"] + [f"_atom_site.{tag}" for tag in AUTH_TAGS]
        quoted.append(" ".join(f"'{token}'" for token in AUTH_ROWS[0].split()))
        quoted += AUTH_ROWS[1:]
        self.assertEqual(engine.inspect("\n".join(quoted) + "\n", "cif"),
                         engine.inspect(AUTH_CIF, "cif"))

        padded = AUTH_ROWS[0].split()
        padded[10] = "'N '"  # auth_atom_id, quoted with a trailing space
        text = "\n".join(["data_padded", "loop_"] + [f"_atom_site.{tag}" for tag in AUTH_TAGS]
                         + [" ".join(padded), *AUTH_ROWS[1:]]) + "\n"
        self.assertEqual(engine.inspect(text, "cif"), engine.inspect(AUTH_CIF, "cif"))

    def test_a_hash_inside_a_quoted_value_is_not_a_comment(self):
        extra = AUTH_ROWS[0].split()
        extra[10] = "'N#1'"
        text = "\n".join(["data_hash", "loop_"] + [f"_atom_site.{tag}" for tag in AUTH_TAGS]
                         + [AUTH_ROWS[0], " ".join(extra), *AUTH_ROWS[1:]]) + "\n"
        _, entries = engine.parse(text, "cif")
        self.assertIn("N#1", entries[0]["atoms"])

    def test_tags_are_case_insensitive(self):
        for name in ("_ATOM_SITE.", "_Atom_Site."):
            with self.subTest(name):
                self.assertEqual(engine.inspect(AUTH_CIF.replace("_atom_site.", name), "cif"),
                                 engine.inspect(AUTH_CIF, "cif"))

    def test_refused_streams(self):
        tags = [f"_atom_site.{tag}" for tag in AUTH_TAGS]
        cases = {
            "not a loop": "data_x\n" + "\n".join(
                f"{tag} {value}" for tag, value in zip(tags, AUTH_ROWS[0].split(), strict=True)) + "\n",
            "unterminated text field": "data_x\nloop_\n_struct.title\n;open\n",
            "unterminated quote": "data_x\nloop_\n_struct.title\n'open\n",
            "row of the wrong length": "data_x\nloop_\n" + "\n".join(tags) + "\n" + AUTH_ROWS[0] + " 1.0\n",
            "multi-line value in _atom_site": ("data_x\nloop_\n" + "\n".join(tags)
                                               + "\n;not a coordinate\n;\n" + AUTH_ROWS[0] + "\n"),
            "two _atom_site loops": ("data_x\nloop_\n" + "\n".join(tags) + "\n"
                                     + "\n".join(AUTH_ROWS) + "\nloop_\n" + "\n".join(tags)
                                     + "\n" + AUTH_ROWS[0] + "\n"),
            "loop without tags": "data_x\nloop_\n" + AUTH_ROWS[0] + "\n",
            "no _atom_site": "data_x\nloop_\n_struct.title\ncrambin\n",
        }
        for name, text in cases.items():
            with self.subTest(name), self.assertRaises(Rejected):
                engine.inspect(text, "cif")

    def test_a_real_mmcif_is_read_as_a_token_stream(self):
        text = (FIXTURES / "1crn.cif").read_text()
        atoms, refs = engine.inspect(text, "cif")
        self.assertEqual((atoms, len(refs)), (327, 46))
        self.assertTrue(all(ref["authority"] == "auth" for ref in refs))
        self.assertEqual(refs[0]["chain"], "A")
        self.assertEqual(refs[-1]["resi"], "46")


class NumberingAuthorityTest(unittest.TestCase):
    """The numbering a file is read with is decided over every record."""

    @staticmethod
    def cif(rows):
        return "\n".join(["data_x", "loop_"] + [f"_atom_site.{tag}" for tag in AUTH_TAGS]
                         + [" ".join(row) for row in rows]) + "\n"

    def test_a_residue_without_author_numbering_makes_the_whole_file_label_numbered(self):
        rows = [row.split() for row in AUTH_ROWS]
        for position in range(4, len(AUTH_ROWS)):  # every atom of the second residue
            rows[position][7] = "?"  # auth_seq_id
            rows[position][9] = "?"  # auth_asym_id
        _, refs = engine.inspect(self.cif(rows), "cif")
        # The first residue still carries author identifiers; reading the
        # authority off it would call this file author-numbered.
        self.assertTrue(all(ref["authority"] == "label" for ref in refs))
        self.assertEqual([(ref["chain"], ref["resi"], ref["ins_code"]) for ref in refs],
                         [("A", "1", ""), ("A", "2A", "A")])
        self.assertTrue(all(ref["auth_seq"] is None or ref["auth_seq"] == 101 for ref in refs))

    def test_atoms_of_one_residue_must_carry_the_same_identifiers(self):
        rows = [row.split() for row in AUTH_ROWS]
        rows[1][5] = "9"  # the second atom of the first residue disagrees on label_seq_id
        with self.assertRaises(Rejected) as caught:
            engine.inspect(self.cif(rows), "cif")
        self.assertIn("carry different identifiers", str(caught.exception))

    def test_a_residue_without_any_numbering_is_refused(self):
        rows = [row.split() for row in AUTH_ROWS]
        rows[0][5] = "?"  # label_seq_id
        rows[0][7] = "?"  # auth_seq_id
        with self.assertRaises(Rejected) as caught:
            engine.inspect(self.cif(rows), "cif")
        self.assertIn("Every residue needs author or label chain and sequence identifiers",
                      str(caught.exception))


class WritebackPostconditionTest(unittest.TestCase):
    """An artifact with the right residues can still carry the wrong atoms."""

    def setUp(self):
        _, self.entries = engine.parse(GLY, "pdb")
        self.refs = [engine._identity(entry) for entry in self.entries]
        self.prepared = snapshot(self.entries)

    def judge(self, written, final=None, movable=(), design=None, entries=None):
        entries = entries or self.entries
        resnames = [(design or {}).get(position, entry["resn"])
                    for position, entry in enumerate(entries)]
        text = artifact(entries, written, resnames)
        return engine._writeback(text, "pdb", self.refs, design or {}, "auth",
                                 prepared=self.prepared, final=final or written,
                                 movable=set(movable))

    def test_an_artifact_that_carries_the_computed_atoms_is_accepted(self):
        blocks = [self.prepared[0], shifted(self.prepared[1], 0.4), self.prepared[2]]
        judged = self.judge(blocks, movable={1})
        self.assertTrue(judged["safe"], judged["reason"])
        self.assertEqual(len(judged["residues"]), 3)

    def test_a_frozen_residue_that_moved_is_refused(self):
        blocks = [shifted(self.prepared[0], 0.5), self.prepared[1], self.prepared[2]]
        judged = self.judge(blocks, movable={1})
        self.assertFalse(judged["safe"])
        self.assertIn("moved, but the operation did not touch it", judged["reason"])

    def test_an_atom_the_engine_did_not_build_is_refused(self):
        extra = dict(names=self.prepared[1]["names"] + ["CB"],
                     coords=self.prepared[1]["coords"] + [(1.0, 2.0, 3.0)])
        built = [self.prepared[0], extra, self.prepared[2]]
        missing = self.judge(self.prepared, final=built, movable={1})
        self.assertFalse(missing["safe"])
        self.assertIn("missing ['CB']", missing["reason"])

        unexpected = self.judge(built, final=self.prepared, movable={1})
        self.assertFalse(unexpected["safe"])
        self.assertIn("unexpected ['CB']", unexpected["reason"])

    def test_coordinates_must_be_the_ones_the_engine_computed(self):
        written = [self.prepared[0], shifted(self.prepared[1], 0.01), self.prepared[2]]
        judged = self.judge(written, final=self.prepared, movable={1})
        self.assertFalse(judged["safe"])
        self.assertIn("is not where the engine left it", judged["reason"])

    def test_expected_atom_changes_are_allowed_only_where_the_operation_worked(self):
        designed = dict(names=["N", "CA", "C", "O", "CB", "H"],
                        coords=self.prepared[1]["coords"] + [(1.0, 2.0, 3.0), (1.5, 2.5, 3.5)])
        blocks = [self.prepared[0], designed, self.prepared[2]]
        # A designed residue may change its side chain and gain hydrogens.
        accepted = self.judge(blocks, movable={1}, design={1: "VAL"})
        self.assertTrue(accepted["safe"], accepted["reason"])
        # The same atoms on a residue the operation never touched are a defect.
        refused = self.judge(blocks, movable=(), design={1: "VAL"})
        self.assertFalse(refused["safe"])
        self.assertIn("changed its atoms, but the operation did not touch it", refused["reason"])

    def test_a_non_finite_coordinate_is_refused(self):
        broken = [dict(names=self.prepared[1]["names"],
                       coords=[(math.inf, 0.0, 0.0)] + self.prepared[1]["coords"][1:])]
        blocks = [self.prepared[0], broken[0], self.prepared[2]]
        judged = self.judge(blocks, movable={1})
        self.assertFalse(judged["safe"])
        self.assertIn("could not be re-read", judged["reason"])

    def test_chains_and_insertion_codes_survive_a_round_trip(self):
        _, entries = engine.parse(TWO_CHAIN, "pdb")
        refs = [engine._identity(entry) for entry in entries]
        prepared = snapshot(entries)
        text = artifact(entries, prepared)
        judged = engine._writeback(text, "pdb", refs, {}, "auth",
                                   prepared=prepared, final=prepared, movable=set())
        self.assertTrue(judged["safe"], judged["reason"])
        self.assertEqual([(ref["chain"], ref["resi"]) for ref in judged["residues"]],
                         [("A", "1"), ("A", "2A"), ("B", "7")])

        renamed = [dict(entry, chain="C") if position == 2 else entry
                   for position, entry in enumerate(entries)]
        refused = engine._writeback(artifact(renamed, prepared), "pdb", refs, {}, "auth",
                                    prepared=prepared, final=prepared, movable=set())
        self.assertFalse(refused["safe"])
        self.assertIn("in the artifact but", refused["reason"])


class ParameterEchoTest(unittest.TestCase):
    """The result carries the parameters the run accepted, so a reader can compare them."""

    def test_every_accepted_parameter_is_reported_at_the_value_used(self):
        request = task(GLY, "tmol.minimize", repack=[residue("A", "2")], max_iterations=50)
        self.assertEqual(engine.accepted_parameters("tmol.minimize", request),
                         {"max_iterations": 50, "repack": [residue("A", "2")],
                          "repack_all": False, "space": "cartesian"})
        # A parameter the caller left out is reported at its default, so the
        # fingerprint is the whole accepted set and never a subset of what one
        # side happened to send. A parameter this operation does not accept is
        # not part of it at all.
        self.assertEqual(engine.accepted_parameters("tmol.score", task(GLY, "tmol.score")),
                         {"groups": []})

    def test_the_reported_default_is_not_the_shared_module_default(self):
        reported = engine.accepted_parameters("tmol.score", task(GLY, "tmol.score"))
        reported["groups"].append("mutated")
        self.assertEqual(engine.DEFAULTS["groups"], [])
        self.assertEqual(engine.accepted_parameters("tmol.score", task(GLY, "tmol.score")),
                         {"groups": []})


class BatchIsolationTest(unittest.TestCase):
    """One input that fails is reported on its own; the batch still runs."""

    BROKEN = GLY.replace("  CA ", "  CB ")

    @staticmethod
    def request(*structures):
        return dict(operation="tmol.batch", batch_operation="tmol.score", seed=1, output_format="pdb",
                    inputs=[dict(structure=text, input_format="pdb") for text in structures])

    def test_an_input_that_fails_outside_rejected_does_not_abort_the_batch(self):
        def single(request, text, fmt, operation):
            if text == self.BROKEN:
                raise RuntimeError("TMol could not build the pose")
            return dict(operation=operation, total_score=7.5, artifacts=[])

        request = self.request(GLY, self.BROKEN)
        engine.validate(request)
        with mock.patch.object(engine, "_single", side_effect=single):
            result = engine.compute(request)
        # The batch is not aborted and nothing is re-raised: the failure belongs
        # to the one input that caused it.
        self.assertEqual((result["succeeded"], result["failed"]), (1, 1))
        self.assertTrue(result["results"][0]["ok"])
        self.assertEqual(result["results"][0]["result"]["total_score"], 7.5)
        self.assertFalse(result["results"][1]["ok"])
        self.assertIsNone(result["results"][1]["result"])
        self.assertIn("RuntimeError", result["results"][1]["error"])
        self.assertIn("could not build the pose", result["results"][1]["error"])

    def test_a_batch_whose_every_input_fails_is_refused(self):
        request = self.request(self.BROKEN, self.BROKEN.replace("GLY", "ALA"))
        with mock.patch.object(engine, "_single", side_effect=RuntimeError("boom")):
            with self.assertRaises(Rejected):
                engine.compute(request)

    def test_a_refused_input_still_reports_the_reason_alone(self):
        def single(request, text, fmt, operation):
            raise Rejected("Invalid atom, alternate location or atom limit exceeded")

        request = self.request(GLY, self.BROKEN)
        with mock.patch.object(engine, "_single", side_effect=single):
            with self.assertRaises(Rejected) as caught:
                engine.compute(request)
        self.assertIn("Invalid atom", str(caught.exception))


@unittest.skipUnless(os.getenv("TMOL_LIVE") == "1", "set TMOL_LIVE=1 for real TMol compute")
class GuardTest(unittest.TestCase):
    """A pose that is not the input structure is refused before any number is reported."""

    def test_a_pose_that_is_not_the_input_structure_is_refused(self):
        pose = engine._build_pose(GLY, "pdb", 1)
        good = engine._blocks(pose)
        broken = {
            "reordered": [good[1], good[0], good[2]],
            "another chain": [good[0], ("B", good[1][1], good[1][2]), good[2]],
            "another residue type": [good[0], good[1], (good[2][0], good[2][1], "ALA")],
            "a residue lost": good[:2],
        }
        for name, blocks in broken.items():
            with self.subTest(name), mock.patch.object(engine, "_blocks", return_value=blocks):
                with self.assertRaises(Rejected) as caught:
                    engine.compute(task(GLY, "tmol.score"))
                self.assertIn("The engine built a different structure", str(caught.exception))

    def test_an_edit_that_changes_residue_identity_is_refused(self):
        pose = engine._build_pose(GLY, "pdb", 1)
        good = engine._blocks(pose)
        with mock.patch.object(engine, "_blocks", side_effect=[good, good[:2]]):
            with self.assertRaises(Rejected) as caught:
                engine.compute(task(GLY, "tmol.edit", replacements=[residue("A", "2", "VAL")]))
        self.assertIn("The engine changed the residue identity", str(caught.exception))

    def test_a_computed_result_carries_the_parameters_it_accepted(self):
        result = engine.compute(task(GLY, "tmol.minimize", max_iterations=5))
        self.assertEqual(result["parameters"], {"max_iterations": 5, "repack": [],
                                                "repack_all": False, "space": "cartesian"})

    def test_a_real_mmcif_scores_and_writes_back(self):
        text = (FIXTURES / "1crn.cif").read_text()
        scored = engine.compute(task(text, "tmol.score", fmt="cif"))
        self.assertTrue(scored["identity"]["verified"], scored["identity"]["reason"])
        self.assertTrue(math.isfinite(scored["total_score"]))
        self.assertEqual(len(scored["residues"]), 46)

        edited = engine.compute(task(text, "tmol.edit", fmt="cif", output_format="cif",
                                     replacements=[residue("A", "6", "VAL")]))
        self.assertTrue(edited["writeback"]["safe"], edited["writeback"]["reason"])
        self.assertEqual(edited["artifacts"][0]["name"], "final.cif")
        # The artifact is the structure the engine computed, not a copy of the input.
        _, refs = engine.inspect(edited["artifacts"][0]["text"], "cif")
        self.assertEqual(len(refs), 46)
        self.assertEqual(refs[5]["resn"], "VAL")
        self.assertNotEqual(refs[5]["resn"], scored["residues"][5]["resn"])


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
        # Every entry carries the parameters the batch ran with, so an entry
        # can be compared with a single-structure result.
        self.assertEqual(result["results"][0]["result"]["parameters"], {"groups": []})
        self.assertFalse(result["results"][1]["ok"])
        self.assertIn("Invalid atom", result["results"][1]["error"])

    def test_batch_of_refused_inputs_fails_the_job(self):
        request = dict(operation="tmol.batch", batch_operation="tmol.score", seed=1, output_format="pdb",
                       inputs=[dict(structure="ATOM\n", input_format="pdb")])
        with self.assertRaises(Rejected):
            engine.compute(request)


if __name__ == "__main__":
    unittest.main()
