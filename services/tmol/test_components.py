"""Component support matrix, bijection/write-back integrity and AC5 scope tests.

Non-live tests never score a pose (pose builds are avoided or mocked). Live CPU
tests run only under TMOL_LIVE=1 and memoize engine jobs so each expensive score
is computed once per class.
"""
import hashlib
import io
import json
import os
import re
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import engine
from engine import Rejected

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
SPIKE = HERE / "fixtures" / "spike"
COMP = HERE / "fixtures" / "components"
DOCS = REPO / "docs"
SRC_TMOL = REPO / "src" / "tmol"

FORBIDDEN_PHRASES = (
    "binding free " + "energy",
    "binding " + "energy",
    "Δg_" + "bind",
    "Δg " + "bind",
)
LEGACY_HET = "Remove non-protein components before computing"
LEGACY_ATOM = "Only standard amino acids are supported"
MUTATING = ("tmol.repack", "tmol.minimize", "tmol.relax", "tmol.edit")


def read(path):
    return Path(path).read_text(encoding="utf-8")


def sha256(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def synthetic_cif(rows):
    header = [
        "data_synthetic", "loop_",
        "_atom_site.group_PDB", "_atom_site.id", "_atom_site.type_symbol",
        "_atom_site.label_atom_id", "_atom_site.label_alt_id", "_atom_site.label_comp_id",
        "_atom_site.label_asym_id", "_atom_site.label_entity_id", "_atom_site.label_seq_id",
        "_atom_site.pdbx_PDB_ins_code", "_atom_site.Cartn_x", "_atom_site.Cartn_y",
        "_atom_site.Cartn_z", "_atom_site.occupancy", "_atom_site.B_iso_or_equiv",
        "_atom_site.auth_seq_id", "_atom_site.auth_comp_id", "_atom_site.auth_asym_id",
        "_atom_site.auth_atom_id", "_atom_site.pdbx_PDB_model_num",
    ]
    return "\n".join(header + [" ".join(engine._cif_cell(v) for v in r) for r in rows] + ["#", ""])


def crow(group, serial, element, atom, comp, label_chain, label_seq, x, y, z,
         auth_seq=None, auth_chain=None, label_alt=".", ins="?", model="1"):
    auth_chain = label_chain if auth_chain is None else auth_chain
    auth_seq = label_seq if auth_seq is None else auth_seq
    label_seq_cell = "." if label_seq is None else str(label_seq)
    return [group, str(serial), element, atom, label_alt, comp, label_chain, "1",
            label_seq_cell, ins, str(x), str(y), str(z), "1.00", "20.0",
            "." if auth_seq is None else str(auth_seq), comp, auth_chain, atom, model]


ALA_ROWS = [
    crow("ATOM", 1, "N", "N", "ALA", "A", 1, 0, 0, 0),
    crow("ATOM", 2, "C", "CA", "ALA", "A", 1, 1.5, 0, 0),
    crow("ATOM", 3, "C", "C", "ALA", "A", 1, 2.5, 0.5, 0),
    crow("ATOM", 4, "O", "O", "ALA", "A", 1, 3.5, 0.5, 0),
]


def clean_dealtloc_cif(path):
    """Strip alternate-location duplicates so parse reaches component checks."""
    tags, rows = engine._cif_atom_site(read(path))
    col = {tag.split(".", 1)[1].lower(): i for i, tag in enumerate(tags)}
    seen = set()
    kept = []
    for row in rows:
        key = (row[col["auth_asym_id"]], row[col["auth_seq_id"]], row[col["auth_atom_id"]])
        if key in seen:
            continue
        seen.add(key)
        row = list(row)
        row[col["label_alt_id"]] = "."
        kept.append(row)
    return synthetic_cif_from_tags(tags, kept)


def synthetic_cif_from_tags(tags, rows):
    lines = ["data_clean", "loop_"] + list(tags)
    lines += [" ".join(engine._cif_cell(v) for v in row) for row in rows]
    lines.append("#")
    return "\n".join(lines) + "\n"


def rewrite_cif_loops(text, rewrites):
    """Rewrite raw CIF loop lines by {category_prefix: callable(raw_tags, row_values)->row_values}."""
    lines = text.splitlines()
    for prefix, fn in rewrites.items():
        start, stop, raw_tags = engine._find_cif_loop(lines, prefix)
        if start is None:
            continue
        data_start = start + 1 + len(raw_tags)
        for li in range(data_start, stop):
            parts = lines[li].split()
            if len(parts) != len(raw_tags):
                continue
            out_lines = fn(raw_tags, parts)
            if out_lines is not None:
                lines[li] = " ".join(out_lines)
    return "\n".join(lines) + "\n"


def multi_char_zn_cif():
    def rename(tag_kind):
        def fn(tags, parts):
            parts = list(parts)
            for i, tag in enumerate(tags):
                low = tag.lower()
                if tag_kind == "atom" and low in ("_atom_site.label_asym_id", "_atom_site.auth_asym_id"):
                    if parts[i] in ("A", "B"):
                        parts[i] = "AA" if parts[i] == "A" else "BB"
                elif tag_kind == "conn" and "asym_id" in low:
                    if parts[i] in ("A", "B"):
                        parts[i] = "AA" if parts[i] == "A" else "BB"
            return parts
        return fn

    return rewrite_cif_loops(read(COMP / "1ca2_zn_context.cif"), {
        "_atom_site.": rename("atom"),
        "_struct_conn.": rename("conn"),
    })


def has_no_virtual_atom_names(entries):
    return all(not engine._is_virtual_name(name) for e in entries for name in e["atoms"])


class ComponentMatrixTest(unittest.TestCase):
    def test_capabilities_matrix_keys_and_operations(self):
        self.assertEqual(len(engine.REQUIRED_CLASSES), 7)
        self.assertEqual(set(engine.COMPONENT_SUPPORT), set(engine.REQUIRED_CLASSES))
        expected_keys = {"protein", "water", "ion", "ligand", "cofactor", "modified residue", "nucleic acid"}
        self.assertEqual(set(engine.COMPONENT_SUPPORT), expected_keys)
        matrix = engine.COMPONENT_SUPPORT
        self.assertEqual(matrix["protein"]["status"], "supported")
        for op in ("tmol.score", "tmol.gradients", *MUTATING):
            self.assertIn(op, matrix["protein"]["supported_operations"])
        for kind in ("ion", "nucleic acid"):
            self.assertEqual(matrix[kind]["status"], "partial")
            self.assertEqual(matrix[kind]["supported_operations"], ["tmol.score", "tmol.gradients"])
            self.assertTrue(matrix[kind]["batch_supported"])
        for kind in ("water", "ligand", "cofactor", "modified residue"):
            self.assertEqual(matrix[kind]["status"], "rejected")
            self.assertEqual(matrix[kind]["supported_operations"], [])
            self.assertFalse(matrix[kind]["batch_supported"])
            self.assertTrue(matrix[kind]["reason"])
        blob = json.dumps(matrix, ensure_ascii=False).lower()
        for phrase in FORBIDDEN_PHRASES:
            self.assertNotIn(phrase, blob)

    def test_fixture_identity_metadata_and_ion_numbering(self):
        for name in ("1bna_dna.cif", "1bna_dna.pdb"):
            fmt = name.rsplit(".", 1)[1]
            atoms, entries = engine.parse(read(COMP / name), fmt)
            self.assertGreater(atoms, 100)
            self.assertEqual(len(entries), 24)
            for entry in entries:
                self.assertEqual(entry["component_kind"], "nucleic acid")
                self.assertEqual(entry["group_pdb"], "ATOM")
                self.assertIn(entry["chem_comp_id"], engine.DNA_NAMES)
                self.assertIn("C1'", entry["atoms"])
            _, refs = engine.inspect(read(COMP / name), fmt)
            self.assertEqual(len(refs), 24)
            self.assertEqual(refs[0]["authority"], "auth")

        for name, expected_resi in (("1ca2_zn_context.cif", ["262"]),
                                    ("1ca2_zn_context.pdb", ["262"])):
            _, entries = engine.parse(read(COMP / name), name.rsplit(".", 1)[1])
            ions = [e for e in entries if e["component_kind"] == "ion"]
            self.assertEqual(len(ions), 1)
            self.assertEqual([i["resi"] for i in ions], expected_resi)
            self.assertEqual(ions[0]["resn"], "ZN")
            self.assertEqual(ions[0]["chem_comp_id"], "ZN")
            self.assertEqual(ions[0]["group_pdb"], "HETATM")
            self.assertIsNone(ions[0]["label_seq"])
            self.assertEqual(ions[0]["auth_seq"], 262)

        _, ca_entries = engine.parse(read(COMP / "4icb_ca_context.cif"), "cif")
        ca_ions = [e for e in ca_entries if e["component_kind"] == "ion"]
        self.assertEqual(len(ca_ions), 2)
        # Two ions share label_asym_id='B'/'C' with label_seq=None: distinct auth ids avoid collision.
        self.assertTrue(all(i["label_seq"] is None for i in ca_ions))
        self.assertEqual([(i["chain"], i["resi"]) for i in ca_ions], [("A", "76"), ("A", "77")])

    def test_rejection_matrix_all_classes_and_reasons(self):
        zn = crow("HETATM", 20, "ZN", "ZN", "ZN", "C", None, 5, 5, 5, 262, "C")
        ca = crow("HETATM", 21, "CA", "CA", "CA", "D", None, 15, 5, 5, 76, "D")
        dna_row = crow("ATOM", 30, "C", "C1'", "DA", "B", 1, 0, 5, 0)
        cases = [
            ("water-hetatm-cif", synthetic_cif(ALA_ROWS + [crow("HETATM", 40, "O", "O", "HOH", "W", None, 8, 8, 8, 501, "W")]), "cif", ["water", "HOH", "dropped"], LEGACY_HET),
            ("water-pdb", "HETATM  900  O   HOH W 501       8.000   8.000   8.000  1.00 20.00           O  \n" + (Path(HERE / "gly.pdb").read_text()), "pdb", ["water"], LEGACY_HET),
            ("water-only", synthetic_cif([crow("HETATM", 40, "O", "O", "HOH", "W", None, 8, 8, 8, 501, "W")]), "cif", ["water"], LEGACY_HET),
            ("full-1ca2-with-167-waters", read(REPO / "tests" / "fixtures" / "scientific" / "1ca2.pdb"), "pdb", ["water", "HOH"], LEGACY_HET),
            ("chloride-ion", synthetic_cif(ALA_ROWS + [crow("HETATM", 22, "CL", "CL", "CL", "E", None, 25, 5, 5, 301, "E")]), "cif", ["CL", "single-species"], LEGACY_HET),
            ("mg-ion-with-dna", read(SPIKE / "1dpl_mg_context.cif"), "cif", ["MG", "nucleotides"], LEGACY_HET),
            ("mixed-zn-ca", synthetic_cif(ALA_ROWS + [zn, ca]), "cif", ["mixed metal ion species", "CA", "ZN"], LEGACY_HET),
            ("zn-only-no-protein", synthetic_cif([zn]), "cif", ["ZN/CA", "protein metalloprotein"], LEGACY_HET),
            ("zn-with-dna-no-protein", synthetic_cif([dna_row, zn]), "cif", ["ZN/CA", "nucleic acid"], LEGACY_HET),
            ("ion-missing-auth-numbering", synthetic_cif(ALA_ROWS + [crow("HETATM", 20, "ZN", "ZN", "ZN", "C", None, 5, 5, 5, None, None)]), "cif", ["author or label chain and sequence identifiers"], None),
            ("mk1-ligand-cif", read(COMP / "1hsg_chainA_mk1.cif"), "cif", ["MK1", "ligand", "Elec charge"], LEGACY_HET),
            ("mk1-ligand-pdb", read(COMP / "1hsg_chainA_mk1.pdb"), "pdb", ["MK1", "ligand", "Elec charge"], LEGACY_HET),
            ("hem-cofactor", read(SPIKE / "4hhb_hem_context.cif"), "cif", ["HEM", "cofactor", "Elec charge"], LEGACY_HET),
            ("atp-cofactor", read(SPIKE / "1atp_atp_context.cif"), "cif", ["ATP", "cofactor", "Elec charge"], LEGACY_HET),
            ("mse-clean-cif", clean_dealtloc_cif(SPIKE / "3s6e_mse.cif"), "cif", ["MSE", "MET", "SE"], LEGACY_HET),
            ("sep-cif", read(SPIKE / "1atp_sep.cif"), "cif", ["SEP", "modified residue"], LEGACY_HET),
            ("sep-pdb", read(SPIKE / "1atp_sep.pdb"), "pdb", ["SEP", "modified residue"], LEGACY_HET),
            ("ptr-clean-cif", clean_dealtloc_cif(SPIKE / "6s14_ptr.cif"), "cif", ["PTR", "modified residue"], LEGACY_HET),
            ("hetatm-gly", synthetic_cif(ALA_ROWS + [crow("HETATM", 31, "C", "CA", "GLY", "A", 2, 0, 1, 2)]), "cif", ["GLY", "modified residue"], LEGACY_HET),
            ("atom-nonstandard-xyz", synthetic_cif(ALA_ROWS + [crow("ATOM", 32, "C", "CA", "XYZ", "A", 2, 0, 1, 2)]), "cif", ["XYZ", "modified residue"], LEGACY_ATOM),
            ("rna-u-atom", synthetic_cif(ALA_ROWS + [crow("ATOM", 33, "C", "C1'", "U", "B", 1, 0, 1, 2)]), "cif", ["U", "RNA", "nucleic acid"], LEGACY_ATOM),
            ("rna-a-hetatm", synthetic_cif(ALA_ROWS + [crow("HETATM", 34, "C", "C1'", "RA", "B", None, 0, 1, 2, 1, "B")]), "cif", ["RA"], LEGACY_HET),
            ("dna-missing-c1", synthetic_cif(ALA_ROWS + [crow("ATOM", 35, "P", "P", "DA", "B", 1, 0, 1, 2)]), "cif", ["Incomplete DNA backbone", "C1'"], None),
            ("cross-group-repeated-id", synthetic_cif(ALA_ROWS + [crow("HETATM", 36, "ZN", "ZN", "ZN", "Z", None, 5, 5, 5, 1, "A")]), "cif", ["Repeated residue identifier"], None),
        ]
        for name, text, fmt, needles, legacy in cases:
            with self.subTest(case=name):
                with self.assertRaises(Rejected) as ctx:
                    engine.parse(text, fmt)
                message = str(ctx.exception)
                self.assertNotIn("KeyError", message)
                self.assertNotIn("Traceback", message)
                self.assertNotIn("RuntimeError", message)
                for needle in needles:
                    self.assertIn(needle, message)
                if legacy is not None:
                    self.assertTrue(message.startswith(legacy), message)

    def test_mutating_ops_rejected_for_all_hetero_fixtures_in_preflight_and_compute(self):
        fixtures = [
            (COMP / "1bna_dna.cif", "cif"),
            (COMP / "1bna_dna.pdb", "pdb"),
            (COMP / "1lmb_protein_dna.cif", "cif"),
            (COMP / "1ca2_zn_context.cif", "cif"),
            (COMP / "1ca2_zn_context.pdb", "pdb"),
            (COMP / "4icb_ca_context.cif", "cif"),
            (COMP / "4icb_ca_context.pdb", "pdb"),
        ]
        for path, fmt in fixtures:
            text = read(path)
            _, entries = engine.parse(text, fmt)
            target = entries[0]
            for op in MUTATING:
                request = dict(operation=op, structure=text, input_format=fmt)
                if op == "tmol.edit":
                    request["replacements"] = [dict(chain=target["chain"], resi=target["resi"], to="ALA")]
                with self.subTest(fixture=path.name, op=op):
                    with self.assertRaises(Rejected) as vctx:
                        engine.validate(request)
                    with self.assertRaises(Rejected) as cctx:
                        engine.compute(request)
                    for message in (str(vctx.exception), str(cctx.exception)):
                        self.assertIn(op, message)
                        self.assertIn("tmol.score", message)
                        self.assertIn("not supported", message)
                    kind_word = "nucleic acid" if "dna" in path.name.lower() and "1lmb" not in path.name else None
                    if "1lmb" in path.name:
                        self.assertIn("nucleic acid", str(vctx.exception))
                    elif kind_word:
                        self.assertIn(kind_word, str(vctx.exception))
                    else:
                        self.assertIn("ion", str(vctx.exception))

    def test_pure_protein_mutating_preflight_unaffected_and_validate_score_ok(self):
        text = read(HERE / "gly.pdb")
        for op in ("tmol.score", "tmol.gradients", *MUTATING):
            request = dict(operation=op, structure=text, input_format="pdb")
            if op == "tmol.edit":
                request["replacements"] = [dict(chain="A", resi="1", to="SER")]
            self.assertIsNone(engine.validate(request))

    def test_score_and_gradients_admitted_for_supported_scope_in_validate(self):
        for path, fmt in ((COMP / "1bna_dna.cif", "cif"), (COMP / "1ca2_zn_context.cif", "cif"),
                          (COMP / "4icb_ca_context.cif", "cif"), (COMP / "1lmb_protein_dna.cif", "cif")):
            for op in ("tmol.score", "tmol.gradients"):
                self.assertIsNone(engine.validate(dict(operation=op, structure=read(path), input_format=fmt)))

    def test_existing_structural_guards_preserved(self):
        # Multi-model
        multi = read(COMP / "1bna_dna.cif")
        tags, rows = engine._cif_atom_site(multi)
        extra = []
        model_pos = [t.lower() for t in tags].index("_atom_site.pdbx_pdb_model_num")
        for row in rows[:20]:
            r = list(row)
            r[model_pos] = "2"
            extra.append(r)
        with self.assertRaises(Rejected) as ctx:
            engine.parse(synthetic_cif_from_tags(tags, rows + extra), "cif")
        self.assertIn("Only single-model structures are supported", str(ctx.exception))

        # Alternate locations
        alt = synthetic_cif([crow("ATOM", 1, "C", "CA", "ALA", "A", 1, 0, 0, 0, label_alt="B")] + ALA_ROWS[1:])
        with self.assertRaises(Rejected) as ctx:
            engine.parse(alt, "cif")
        self.assertIn("Alternate locations are not supported", str(ctx.exception))

        # Protein missing CA
        broken = "\n".join(line for line in read(HERE / "gly.pdb").splitlines() if not line[12:16].strip() == "CA") + "\n"
        with self.assertRaises(Rejected) as ctx:
            engine.parse(broken, "pdb")
        self.assertIn("Incomplete backbone", str(ctx.exception))

        # Missing all sequence identifiers
        no_ids = synthetic_cif([crow("ATOM", 1, "N", "N", "ALA", "A", None, 0, 0, 0, None, "A")])
        with self.assertRaises(Rejected) as ctx:
            engine.parse(no_ids, "cif")
        self.assertIn("Every residue needs author or label chain and sequence identifiers", str(ctx.exception))

    def test_build_pose_wraps_native_errors_as_rejected(self):
        with mock.patch("tmol.pose_stack_from_file", side_effect=RuntimeError("simulated native pose fault")):
            with self.assertRaises(Rejected) as ctx:
                engine._build_pose(read(COMP / "1bna_dna.cif"), "cif", 1)
        self.assertIn("Could not build a TMol pose", str(ctx.exception))
        self.assertIn("simulated native pose fault", str(ctx.exception))

    def test_score_and_gradient_guards_nonlive(self):
        refs = [dict(chain="A", resi="1", resn="ALA"), dict(chain="A", resi="2", resn="ALA")]
        stub = SimpleNamespace(max_n_blocks=2, coords=None, device="cpu")
        with mock.patch("engine._blocks", return_value=[("A", "1", "ALA"), ("A", "2", "ALA")]):
            with self.assertRaises(Rejected):
                engine._score(stub, refs[:-1])
            with self.assertRaises(Rejected):
                engine._score(stub, refs + [refs[0]])
            with self.assertRaises(Rejected):
                engine._score(stub, [refs[1], refs[0]])
            with self.assertRaises(Rejected):
                engine._gradients(stub, refs[:-1])

        # Pair matrix shape guard is exercised with a fake scoring function before heavy work.
        import torch

        class FakeTerm:
            def __init__(self, name):
                self.name = name

        whole = lambda coords, sum_terms=False: torch.zeros((1, 1))
        pair = lambda coords: [torch.zeros((3, 3))]

        class FakeFunction:
            def render_whole_pose_scoring_module(self, pose):
                return whole

            def render_block_pair_scoring_module(self, pose):
                return pair

            def all_score_types(self):
                return [FakeTerm("fa_atr")]

        stub2 = SimpleNamespace(max_n_blocks=2, coords=torch.zeros(4), device="cpu")
        with mock.patch("engine._blocks", return_value=[("A", "1", "ALA"), ("A", "2", "ALA")]), \
                mock.patch("tmol.beta2016_score_function", return_value=FakeFunction()):
            with self.assertRaises(Rejected) as ctx:
                engine._score(stub2, refs)
            self.assertIn("Inconsistent score decomposition", str(ctx.exception))

    def test_atom_postcondition_virtual_filter_and_nonmovable_checks(self):
        entries = [dict(chain="A", resi="1", atoms={"CA": (0.0, 0.0, 0.0), "ZN": (2.0, 0.0, 0.0)})]
        prepared = [dict(names=["CA", "ZN", "V1", "V2", "V3", "V4"],
                         coords=[(0.0, 0.0, 0.0), (2.0, 0.0, 0.0), (9, 9, 9), (9, 9, 9), (9, 9, 9), (9, 9, 9)])]
        final = [dict(names=["CA", "ZN"],
                      coords=[(0.0, 0.0, 0.0), (2.0, 0.0, 0.0)])]
        self.assertIsNone(engine._atom_postcondition(entries, prepared, final, set()))

        # Non-movable atom moved by 0.5 A between prepared and final.
        prepared_moved = [dict(names=["CA", "ZN"], coords=[(0.0, 0.0, 0.0), (1.5, 0.0, 0.0)])]
        reason = engine._atom_postcondition(entries, prepared_moved, final, set())
        self.assertIsNotNone(reason)
        self.assertIn("moved, but the operation did not touch it", reason)
        self.assertIsNone(engine._atom_postcondition(entries, prepared_moved, final, {0}))

        # Artifact atom missing vs unexpected atom.
        bad_names = [dict(names=["CA"], coords=[(0.0, 0.0, 0.0)])]
        reason = engine._atom_postcondition(entries, prepared, bad_names, set())
        self.assertIn("does not carry the atoms", reason)

    def test_writeback_label_pdb_multichar_chain_and_residue_order_guards(self):
        refs = [dict(chain="A", resi="1", resn="ALA", label_seq=None, label_chain=None, ins_code=""),
                dict(chain="A", resi="2", resn="ZN", label_seq=None, label_chain=None, ins_code="")]
        wb = engine._writeback("whatever", "pdb", refs, {}, "label")
        self.assertFalse(wb["safe"])
        self.assertIn("PDB cannot carry label numbering", wb["reason"])
        wb2 = engine._writeback("whatever", "pdb", [dict(refs[0], chain="AA")], {}, "auth")
        self.assertFalse(wb2["safe"])
        self.assertIn("multi-character chain", wb2["reason"])
        self.assertIn("mmCIF", wb2["reason"])
        self.assertEqual(engine._writeback("not a structure", "cif", refs, {}, "auth")["safe"], False)
        self.assertIn("could not be re-read", engine._writeback("data_x\n", "cif", refs, {}, "auth")["reason"])

    def test_merge_struct_conn_preserves_metalc_and_rewrites_labels(self):
        source = read(COMP / "1ca2_zn_context.cif")
        source_metalc = engine._metalc_signatures(source)
        self.assertEqual(len(source_metalc), 1)
        conn_rows = [r for r in engine._struct_conn_dicts(source) if r.get("conn_type_id") == "metalc"]
        self.assertTrue(conn_rows)
        # Build a minimal synthetic exported CIF carrying the two partner atoms under new label ids.
        r1 = conn_rows[0]
        ac1, aseq1, at1 = r1["ptnr1_auth_asym_id"], r1["ptnr1_auth_seq_id"], r1["ptnr1_label_atom_id"]
        ac2, aseq2, at2 = r1["ptnr2_auth_asym_id"], r1["ptnr2_auth_seq_id"], r1["ptnr2_label_atom_id"]
        comp1 = r1.get("ptnr1_auth_comp_id") or "ZN"
        comp2 = r1.get("ptnr2_auth_comp_id") or "HIS"
        exported = synthetic_cif([
            crow("HETATM", 1, "ZN" if comp1 == "ZN" else "C", at1, comp1, "LBLX", None, 0, 0, 0, int(aseq1), ac1),
            crow("ATOM", 2, "N", at2, comp2, "LBLY", 50, 2, 0, 0, int(aseq2), ac2),
        ])
        merged = engine._merge_struct_conn(source, exported)
        self.assertIn("_struct_conn.ptnr1_auth_asym_id", merged)
        self.assertIn("_struct_conn.conn_type_id", merged)
        self.assertEqual(engine._metalc_signatures(merged), source_metalc)
        tags, rows = engine._cif_atom_site(merged)
        self.assertTrue(rows)
        conn_after = [r for r in engine._struct_conn_dicts(merged) if r.get("conn_type_id") == "metalc"]
        self.assertEqual(len(conn_after), 1)
        # label_asym_id and label_seq_id come from exported rows, not the source file.
        labels = {conn_after[0]["ptnr1_label_asym_id"], conn_after[0]["ptnr2_label_asym_id"]}
        self.assertEqual(labels, {"LBLX", "LBLY"})
        # Without source metalc in artifact, writeback on a real-shaped artifact is checked in live tests.

    def test_batch_per_input_isolation_with_mocked_single(self):
        dna = read(COMP / "1bna_dna.cif")
        mk1 = read(COMP / "1hsg_chainA_mk1.cif")

        def fake_single(request, text, fmt, operation):
            _, entries = engine.parse(text, fmt)
            engine._check_operation_support(entries, operation)
            return dict(operation=operation, total_score=79.4, residues=[], artifacts=[])

        request = dict(operation="tmol.batch", batch_operation="tmol.score", input_format="cif",
                       inputs=[dict(structure=dna, input_format="cif"),
                               dict(structure=mk1, input_format="cif"),
                               dict(structure=dna, input_format="cif")])
        self.assertIsNone(engine.validate(request))
        with mock.patch("engine._single", side_effect=fake_single), mock.patch("engine._device", return_value="cpu"):
            batch = engine.compute(request)
            self.assertEqual(batch["succeeded"], 2)
            self.assertEqual(batch["failed"], 1)
            self.assertEqual(batch["duplicates"], 1)
            self.assertTrue(batch["results"][0]["ok"])
            self.assertFalse(batch["results"][1]["ok"])
            self.assertIn("MK1", batch["results"][1]["error"])
            self.assertTrue(batch["results"][2]["ok"])

        with mock.patch("engine._single", side_effect=Rejected("component refused")), \
                mock.patch("engine._device", return_value="cpu"):
            with self.assertRaises(Rejected) as ctx:
                engine.compute(dict(request, inputs=[dict(structure=mk1, input_format="cif")]))
            self.assertIn("Every batch input was refused", str(ctx.exception))

    def test_provenance_hashes_and_spike_fixture_untouched(self):
        provenance = json.loads(read(COMP / "provenance.json"))
        self.assertEqual(provenance["schema_version"], 1)
        self.assertTrue(provenance["coordinate_modifications"].startswith("none"))
        committed = provenance["committed_fixtures"]
        self.assertGreaterEqual(len(committed), 10)
        names = {item["file"] for item in committed}
        for required in ("1bna_dna.cif", "1ca2_zn_context.cif", "1hsg_chainA_mk1.cif",
                         "1lmb_protein_dna.cif"):
            self.assertIn(required, names)
        for item in committed:
            payload = (COMP / item["file"]).read_bytes()
            self.assertEqual(hashlib.sha256(payload).hexdigest(), item["sha256"], item["file"])
            self.assertEqual(len(payload), item["bytes"], item["file"])
            self.assertTrue(item["method"])
        for entry in provenance["original_sources"].values():
            self.assertTrue(entry["url"].startswith("https://"))
            self.assertEqual(len(entry["sha256"]), 64)
        spike_prov = json.loads(read(SPIKE / "provenance.json"))
        self.assertIn("committed_fixtures", spike_prov)

    def test_ac5_forbidden_phrases_absent_and_caveats_consistent(self):
        files = [
            HERE / "engine.py", HERE / "server.py",
            DOCS / "tmol-component-support.md", DOCS / "tmol.md",
            SRC_TMOL / "types.ts", SRC_TMOL / "client.ts", SRC_TMOL / "analysis.ts",
            REPO / "src" / "commands" / "handlers" / "tmol.ts",
        ]
        for path in files:
            lowered = read(path).lower()
            for phrase in FORBIDDEN_PHRASES:
                self.assertNotIn(phrase, lowered, f"{path.name} contains forbidden phrase")

        caveat = engine.HETEROGENEOUS_SCORE_CAVEAT
        self.assertIn("not a binding affinity", caveat)
        self.assertIn("does not estimate complex association thermodynamics", caveat)
        analysis_ts = read(SRC_TMOL / "analysis.ts")
        self.assertIn(f"'{caveat}'", analysis_ts)
        self.assertIn("it is not an experimental ΔG and not a binding affinity.", analysis_ts)

        doc = read(DOCS / "tmol-component-support.md")
        self.assertIn("## 0. Current MolStudio F1 runtime matrix", doc)
        for label in engine.REQUIRED_CLASSES:
            self.assertIn(f"| {label} |", doc)


class RestComponentPolicyTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient
        from server import app
        from credentials import token

        cls._tmp = tempfile.TemporaryDirectory()
        cls._env = mock.patch.dict(os.environ, TMOL_TOKEN_FILE="", TMOL_TOKEN="t" * 40,
                                  TMOL_DATA_DIR=cls._tmp.name, TMOL_QUEUE_LIMIT="4",
                                  TMOL_DEVICES="cpu", TMOL_DEVICE="cpu",
                                  TMOL_CACHE_S="3600", TMOL_RECYCLE="100",
                                  TMOL_TIMEOUT_S="600", TMOL_RETENTION_S="3600")
        cls._env.start()
        cls._client_ctx = TestClient(app)
        cls.client = cls._client_ctx.__enter__()
        cls.client.headers["Authorization"] = "Bearer " + token()

    @classmethod
    def tearDownClass(cls):
        cls._client_ctx.__exit__(None, None, None)
        cls._env.stop()
        cls._tmp.cleanup()

    def test_capabilities_component_support(self):
        caps = self.client.get("/v1/capabilities")
        self.assertEqual(caps.status_code, 200, caps.text)
        support = caps.json().get("component_support")
        self.assertIsInstance(support, dict)
        self.assertEqual(set(support), set(engine.REQUIRED_CLASSES))
        self.assertEqual(support["ion"]["supported_operations"], ["tmol.score", "tmol.gradients"])

    def test_inspect_200_blockers_and_jobs_422_details(self):
        dna_cif = read(COMP / "1bna_dna.cif")
        zn_cif = read(COMP / "1ca2_zn_context.cif")
        mk1_cif = read(COMP / "1hsg_chainA_mk1.cif")
        water = synthetic_cif([crow("HETATM", 40, "O", "O", "HOH", "W", None, 8, 8, 8, 501, "W")])

        for text, fmt, count in ((dna_cif, "cif", 24), (zn_cif, "cif", 18)):
            resp = self.client.post("/v1/inspect", json=dict(structure=text, input_format=fmt))
            self.assertEqual(resp.status_code, 200)
            body = resp.json()
            self.assertTrue(body["ok"], body)
            self.assertEqual(body["residue_count"], count)

        for text, fmt, needle in ((mk1_cif, "cif", "MK1"), (water, "cif", "water"),
                                  (read(SPIKE / "1atp_sep.cif"), "cif", "SEP")):
            resp = self.client.post("/v1/inspect", json=dict(structure=text, input_format=fmt))
            self.assertEqual(resp.status_code, 200)
            body = resp.json()
            self.assertFalse(body["ok"], body)
            self.assertIn(needle, body["blockers"][0])
            self.assertNotIn("KeyError", body["blockers"][0])

        refused_jobs = [
            (dict(operation="tmol.score", structure=mk1_cif, input_format="cif"), ["MK1", LEGACY_HET]),
            (dict(operation="tmol.score", structure=water, input_format="cif"), ["water", LEGACY_HET]),
            (dict(operation="tmol.repack", structure=dna_cif, input_format="cif"), ["nucleic acid", "not supported"]),
            (dict(operation="tmol.minimize", structure=zn_cif, input_format="cif"), ["ion", "tmol.score"]),
        ]
        for body, needles in refused_jobs:
            resp = self.client.post("/v1/jobs", json=body)
            self.assertEqual(resp.status_code, 422, resp.text)
            detail = resp.json()["detail"]
            self.assertIsInstance(detail, str)
            for needle in needles:
                self.assertIn(needle, detail)
            self.assertNotIn("KeyError", detail)
            self.assertNotIn("Traceback", detail)


@unittest.skipUnless(os.getenv("TMOL_LIVE") == "1", "live TMol CPU tests need TMOL_LIVE=1")
class LiveComponentScoreTest(unittest.TestCase):
    _jobs = {}
    _poses = {}

    @classmethod
    def run_job(cls, path, fmt=None, operation="tmol.score", output_format="cif"):
        fmt = fmt or path.suffix.lstrip(".")
        text = read(path)
        key = (str(path), fmt, operation, output_format)
        if key not in cls._jobs:
            request = dict(operation=operation, structure=text, input_format=fmt,
                           output_format=output_format)
            engine.validate(request)
            cls._jobs[key] = engine.compute(request)
        return text, cls._jobs[key]

    @classmethod
    def get_pose(cls, path, fmt=None):
        fmt = fmt or path.suffix.lstrip(".")
        key = (str(path), fmt)
        if key not in cls._poses:
            cls._poses[key] = engine._build_pose(read(path), fmt, 1)
        return cls._poses[key]

    @staticmethod
    def assert_common_ho_contract(test, text, fmt, result, expected_total, expected_count):
        test.assertAlmostEqual(result["total_score"], expected_total, delta=0.05)
        test.assertEqual(result["operation"], "tmol.score")
        test.assertEqual(len(result["residues"]), expected_count)
        test.assertEqual(result["input_sha256"], hashlib.sha256(text.encode("utf-8")).hexdigest())
        wb = result.get("writeback")
        test.assertIsNotNone(wb)
        test.assertTrue(wb["safe"], wb.get("reason"))
        artifacts = result.get("artifacts")
        test.assertTrue(artifacts)
        out_text = artifacts[0]["text"]
        out_fmt = "cif" if artifacts[0]["name"].endswith(".cif") else "pdb"
        _, out_entries = engine.parse(out_text, out_fmt, max_atoms=None)
        test.assertEqual(len(out_entries), expected_count)
        test.assertTrue(has_no_virtual_atom_names(out_entries))
        expected_ids = [(r["chain"], r["resi"], r["resn"]) for r in result["residues"]]
        actual_ids = [(e["chain"], e["resi"], e["resn"]) for e in out_entries]
        test.assertEqual(actual_ids, expected_ids)
        test.assertEqual(result["score_scope"], "heterogeneous-mapped-pose-potential-energy")
        test.assertEqual(result["score_caveat"], engine.HETEROGENEOUS_SCORE_CAVEAT)
        coverage = result["energy_coverage"]
        test.assertFalse(coverage["solvent_included"])
        test.assertIn("does not estimate complex association thermodynamics", coverage["note"])
        test.assertEqual(sum(coverage["instance_counts"].values()), expected_count)
        return out_text, out_fmt

    def assert_pose_roundtrip(self, artifact_text, fmt, expected_refs):
        import torch
        import tmol

        pose = tmol.pose_stack_from_file(io.StringIO(artifact_text), fmt,
                                         device=torch.device("cpu"),
                                         optimize_hydrogens=True, packer_seed=1)
        ok, reason = engine._verify_identity(expected_refs, engine._blocks(pose))
        self.assertTrue(ok, reason)

    def test_dna_cif_score_bijection_terms_and_roundtrip(self):
        path = COMP / "1bna_dna.cif"
        text, result = self.run_job(path, output_format="cif")
        self.assertEqual(sha256(text), sha256(read(path)))
        self.assert_common_ho_contract(self, text, "cif", result, 79.3877, 24)
        terms = {row["name"]: row["value"] for row in result["terms"]}
        self.assertAlmostEqual(terms["na_torsion"], 304.3275, delta=1.0)
        self.assertNotEqual(terms.get("na_torsion_well", 0.0), 0.0)
        self.assertAlmostEqual(terms.get("metal_coordination", 0.0), 0.0, delta=1e-9)
        for protein_term in ("rama", "omega"):
            if protein_term in terms:
                self.assertAlmostEqual(terms[protein_term], 0.0, delta=1e-6)
        coverage = result["energy_coverage"]
        self.assertEqual(coverage["component_kinds"], ["nucleic acid"])
        self.assertIn("na_torsion", coverage["nonzero_terms"])
        self.assertTrue(all(r["resn"] in engine.DNA_NAMES for r in result["residues"]))
        out_text = result["artifacts"][0]["text"]
        self.assert_pose_roundtrip(out_text, "cif", result["residues"])

    def test_dna_pdb_score_and_cif_gradients(self):
        text, result = self.run_job(COMP / "1bna_dna.pdb", fmt="pdb", output_format="pdb")
        self.assert_common_ho_contract(self, text, "pdb", result, 79.3877, 24)
        self.assertIn("Heterogeneous PDB export", " ".join(result["writeback"]["notes"]))

        _, grad = self.run_job(COMP / "1bna_dna.cif", operation="tmol.gradients", output_format="cif")
        self.assertGreater(grad["total_gradient_norm"], 0.0)
        self.assertEqual(len(grad["gradients"]), 24)
        self.assertTrue(grad["writeback"]["safe"], grad["writeback"].get("reason"))
        self.assertEqual(grad["score_scope"], "heterogeneous-mapped-pose-potential-energy")

    def test_protein_dna_complex_1lmb_score_and_gradients(self):
        text, result = self.run_job(COMP / "1lmb_protein_dna.cif", output_format="cif")
        self.assert_common_ho_contract(self, text, "cif", result, 226.9390, 219)
        terms = {row["name"]: row["value"] for row in result["terms"]}
        self.assertAlmostEqual(terms.get("na_torsion", 0.0), 352.43, delta=2.0)
        self.assertEqual(result["energy_coverage"]["component_kinds"], ["nucleic acid", "protein"])
        self.assert_pose_roundtrip(result["artifacts"][0]["text"], "cif", result["residues"])

        text_p, res_p = self.run_job(COMP / "1lmb_protein_dna.cif", output_format="pdb")
        self.assert_common_ho_contract(self, text_p, "cif", res_p, 226.9390, 219)
        grad_text, grad = self.run_job(COMP / "1lmb_protein_dna.cif", operation="tmol.gradients", output_format="cif")
        self.assertGreater(grad["total_gradient_norm"], 0.0)
        self.assertEqual(len(grad["gradients"]), 219)
        self.assertTrue(grad["writeback"]["safe"], grad["writeback"].get("reason"))

    def test_zn_metalloprotein_score_gradients_metalc_and_coords(self):
        text, result = self.run_job(COMP / "1ca2_zn_context.cif", output_format="cif")
        self.assert_common_ho_contract(self, text, "cif", result, 94.6976, 18)
        terms = {row["name"]: row["value"] for row in result["terms"]}
        self.assertAlmostEqual(terms.get("metal_coordination", 0.0), -7.6389, delta=0.5)
        self.assertLess(result["energy_coverage"]["metal_coordination"], 0.0)
        zinc_refs = [r for r in result["residues"] if r["resn"] == "ZN"]
        self.assertEqual(len(zinc_refs), 1)
        self.assertEqual((zinc_refs[0]["chain"], zinc_refs[0]["resi"]), ("A", "262"))
        self.assertEqual(zinc_refs[0]["component_kind"], "ion")

        out_text = result["artifacts"][0]["text"]
        _, out_entries = engine.parse(out_text, "cif", max_atoms=None)
        zn_out = next(e for e in out_entries if e["resn"] == "ZN")
        self.assertAlmostEqual(zn_out["atoms"]["ZN"][0], -6.788, delta=1e-3)
        self.assertAlmostEqual(zn_out["atoms"]["ZN"][1], -1.621, delta=1e-3)
        self.assertAlmostEqual(zn_out["atoms"]["ZN"][2], 15.381, delta=1e-3)

        source_metalc = engine._metalc_signatures(text)
        self.assertTrue(source_metalc)
        self.assertTrue(source_metalc <= engine._metalc_signatures(out_text))
        self.assert_pose_roundtrip(out_text, "cif", result["residues"])

        # Negative control: raw engine CIF export without _merge_struct_conn fails the metalc check.
        pose = self.get_pose(COMP / "1ca2_zn_context.cif")
        raw_export = engine._export_artifact(pose, "cif")
        refs = [engine._identity(e) for e in engine.parse(text, "cif")[1]]
        raw_wb = engine._writeback(raw_export, "cif", refs, {}, "auth",
                                   source_text=text, source_fmt="cif")
        self.assertFalse(source_metalc <= engine._metalc_signatures(raw_export))
        self.assertFalse(raw_wb["safe"])
        self.assertIn("_struct_conn", raw_wb["reason"])
        # Merged artifact passes with source_text metalc check enabled.
        merged_wb = engine._writeback(out_text, "cif", refs, {}, "auth",
                                      source_text=text, source_fmt="cif")
        self.assertTrue(merged_wb["safe"], merged_wb.get("reason"))

        # PDB output from CIF source and CIF/PDB from PDB source all verified.
        for path, fmt, out_fmt in ((COMP / "1ca2_zn_context.cif", "cif", "pdb"),
                                   (COMP / "1ca2_zn_context.pdb", "pdb", "pdb"),
                                   (COMP / "1ca2_zn_context.pdb", "pdb", "cif")):
            t, r = self.run_job(path, fmt=fmt, output_format=out_fmt)
            self.assert_common_ho_contract(self, t, fmt, r, 94.6976, 18)

        _, grad = self.run_job(COMP / "1ca2_zn_context.cif", operation="tmol.gradients", output_format="cif")
        self.assertGreater(grad["total_gradient_norm"], 0.0)
        self.assertEqual(len(grad["gradients"]), 18)
        self.assertTrue(grad["writeback"]["safe"])

    def test_ca_metalloprotein_score_and_metalc_preserved(self):
        text, result = self.run_job(COMP / "4icb_ca_context.cif", output_format="cif")
        self.assert_common_ho_contract(self, text, "cif", result, 37.6440, 19)
        terms = {row["name"]: row["value"] for row in result["terms"]}
        self.assertAlmostEqual(terms.get("metal_coordination", 0.0), -44.6102, delta=1.0)
        ca_refs = [(r["chain"], r["resi"]) for r in result["residues"] if r["resn"] == "CA"]
        self.assertEqual(ca_refs, [("A", "76"), ("A", "77")])
        source_metalc = engine._metalc_signatures(text)
        out_text = result["artifacts"][0]["text"]
        self.assertTrue(source_metalc)
        self.assertTrue(source_metalc <= engine._metalc_signatures(out_text))
        self.assert_pose_roundtrip(out_text, "cif", result["residues"])
        _, t_pdb = self.run_job(COMP / "4icb_ca_context.pdb", fmt="pdb", output_format="pdb")
        self.assert_common_ho_contract(self, read(COMP / "4icb_ca_context.pdb"), "pdb", t_pdb, 37.6440, 19)

    def test_pure_protein_score_has_no_hetero_fields_or_extra_artifacts(self):
        result = engine.compute(dict(operation="tmol.score", structure=read(HERE / "fixtures" / "1crn.cif"),
                                     input_format="cif", output_format="cif"))
        self.assertNotIn("score_scope", result)
        self.assertNotIn("energy_coverage", result)
        self.assertNotIn("score_caveat", result)
        self.assertNotIn("artifacts", result)
        self.assertTrue(result["identity"]["verified"])

    def test_multichar_chain_cif_ok_and_pdb_refused_cleanly(self):
        text_aa = multi_char_zn_cif()
        out = engine.compute(dict(operation="tmol.score", structure=text_aa, input_format="cif",
                                  output_format="cif"))
        self.assertAlmostEqual(out["total_score"], 94.6976, delta=0.05)
        self.assertTrue(out["writeback"]["safe"], out["writeback"].get("reason"))
        with self.assertRaises(Rejected) as ctx:
            engine.compute(dict(operation="tmol.score", structure=text_aa, input_format="cif",
                                output_format="pdb"))
        message = str(ctx.exception)
        self.assertIn("mmCIF", message)
        self.assertNotIn("Traceback", message)
        self.assertIn("multi-character", message.lower())

    def test_hardened_score_guards_on_real_pose_and_mse_surrogate(self):
        pose = self.get_pose(COMP / "1ca2_zn_context.cif")
        entries = engine.parse(read(COMP / "1ca2_zn_context.cif"), "cif")[1]
        refs = [engine._identity(e) for e in entries]
        self.assertIsNone(engine._verify_pose_atoms(entries, engine._pose_atoms(pose)))
        for bad in (refs[:-1], refs + [refs[0]], [refs[1], refs[0]] + refs[2:], list(reversed(refs))):
            with self.assertRaises(Rejected):
                engine._score(pose, bad)
            with self.assertRaises(Rejected):
                engine._gradients(pose, bad)

        # MSE pose silently rewrites MSE -> MET: refs naming input MSE must be refused, never scored as MET.
        import torch
        import tmol

        mse_pose = tmol.pose_stack_from_file(io.StringIO(read(SPIKE / "3s6e_mse.cif")), "cif",
                                             device=torch.device("cpu"),
                                             optimize_hydrogens=True, packer_seed=1)
        blocks = engine._blocks(mse_pose)
        tags, rows = engine._cif_atom_site(read(SPIKE / "3s6e_mse.cif"))
        col = {t.split(".", 1)[1]: i for i, t in enumerate(tags)}
        resn_by_key = {}
        for row in rows:
            resn_by_key.setdefault((row[col["auth_asym_id"]], str(int(row[col["auth_seq_id"]]))),
                                   row[col["auth_comp_id"]])
        mse_refs = [dict(chain=c, resi=r, resn=resn_by_key.get((c, r), n)) for c, r, n in blocks]
        self.assertTrue(any(r["resn"] == "MSE" for r in mse_refs))
        with self.assertRaises(Rejected) as ctx:
            engine._score(mse_pose, mse_refs)
        self.assertIn("MSE", str(ctx.exception))
        self.assertIn("MET", str(ctx.exception))

        # Heavy-atom verification catches dropped SE on a block that otherwise keeps identity.
        target_idx = next(i for i, (c, r, n) in enumerate(blocks)
                          if n == "MET" and resn_by_key.get((c, r)) == "MSE")
        tc, tr, _ = blocks[target_idx]
        one_entry = [dict(chain=tc, resi=tr, resn="MSE", component_kind="modified residue",
                          atoms={"SE": (0, 0, 0)}, elements={"SE": "SE"})]
        one_pose_block = [engine._pose_atoms(mse_pose)[target_idx]]
        reason = engine._verify_pose_atoms(one_entry, one_pose_block)
        self.assertIsNotNone(reason)
        self.assertIn("SE", reason)

    def test_negative_writeback_controls_on_real_pose_and_artifact(self):
        text = read(COMP / "1ca2_zn_context.cif")
        _, entries = engine.parse(text, "cif")
        refs = [engine._identity(e) for e in entries]
        pose = self.get_pose(COMP / "1ca2_zn_context.cif")
        prepared = engine._pose_atoms(pose)
        final = engine._pose_atoms(pose)
        artifact = engine._export_artifact(pose, "cif")

        self.assertTrue(engine._writeback(artifact, "cif", refs, {}, "auth",
                                          prepared=prepared, final=final, movable=set())["safe"])

        # Virtual V* atoms in prepared/final pose blocks are ignored and never leak into artifact.
        prep_virtual = [dict(b, names=list(b["names"]), coords=list(b["coords"])) for b in prepared]
        for v in range(1, 5):
            prep_virtual[0]["names"].append(f"V{v}")
            prep_virtual[0]["coords"].append((99.0, 99.0, 99.0))
        wb_v = engine._writeback(artifact, "cif", refs, {}, "auth",
                                 prepared=prep_virtual, final=final, movable=set())
        self.assertTrue(wb_v["safe"], wb_v.get("reason"))

        # Non-movable atom moved in final pose vs prepared is caught.
        final_moved = [dict(b, names=list(b["names"]), coords=list(b["coords"])) for b in final]
        x, y, z = final_moved[0]["coords"][0]
        final_moved[0]["coords"][0] = (x + 0.5, y, z)
        wb_m = engine._writeback(artifact, "cif", refs, {}, "auth",
                                 prepared=prepared, final=final_moved, movable=set())
        self.assertFalse(wb_m["safe"])
        self.assertIn("not where the engine left it", wb_m["reason"])

        # Moving a non-movable atom relative to unchanged artifact coordinates (pose moved by 0.5A and re-exported not needed:
        # directly perturb prepared reference for writeback comparison where final matches artifact).
        prep_shifted = [dict(b, names=list(b["names"]), coords=list(b["coords"])) for b in prepared]
        px, py, pz = prep_shifted[0]["coords"][0]
        prep_shifted[0]["coords"][0] = (px + 0.5, py, pz)
        wb_shift = engine._writeback(artifact, "cif", refs, {}, "auth",
                                     prepared=prep_shifted, final=final, movable=set())
        self.assertFalse(wb_shift["safe"])
        self.assertIn("moved, but the operation did not touch it", wb_shift["reason"])

        # Altered artifact component identity (ZN -> MET) is refused.
        def change_zn(tags, parts):
            parts = list(parts)
            for i, tag in enumerate(tags):
                if tag.lower() in ("_atom_site.label_comp_id", "_atom_site.auth_comp_id") and parts[i] == "ZN":
                    parts[i] = "MET"
                if tag.lower() in ("_atom_site.label_atom_id", "_atom_site.auth_atom_id") and parts[i] == "ZN":
                    parts[i] = "CA"
            return parts

        bad_comp_artifact = rewrite_cif_loops(artifact, {"_atom_site.": change_zn})
        wb_comp = engine._writeback(bad_comp_artifact, "cif", refs, {}, "auth")
        self.assertFalse(wb_comp["safe"])

        # Deleted atom from artifact is refused.
        removed = []
        dropped = False
        for line in artifact.splitlines():
            if not dropped and line.startswith("ATOM") and " CA " in line:
                dropped = True
                continue
            removed.append(line)
        wb_del = engine._writeback("\n".join(removed) + "\n", "cif", refs, {}, "auth")
        self.assertFalse(wb_del["safe"])
        self.assertIsNotNone(wb_del["reason"])

    def test_pose_atom_guard_catches_silent_heavy_atom_loss_live(self):
        text = read(COMP / "1bna_dna.cif")
        _, entries = engine.parse(text, "cif")
        pose = self.get_pose(COMP / "1bna_dna.cif")
        pose_atoms = engine._pose_atoms(pose)
        # Drop C1' from first DNA entry input side -> pose has extra; drop an atom from pose side -> input lost it.
        broken_pose_atoms = [dict(b, names=list(b["names"]), coords=list(b["coords"])) for b in pose_atoms]
        removed_name = next(n for n in broken_pose_atoms[0]["names"] if not engine._is_virtual_name(n) and n != "C1'")
        idx = broken_pose_atoms[0]["names"].index(removed_name)
        broken_pose_atoms[0]["names"].pop(idx)
        broken_pose_atoms[0]["coords"].pop(idx)
        reason = engine._verify_pose_atoms(entries, broken_pose_atoms)
        self.assertIsNotNone(reason)
        self.assertIn(removed_name, reason)
        self.assertIn("lost or renamed heavy atoms", reason)

    def test_live_batch_isolation_and_all_refused(self):
        dna = read(COMP / "1bna_dna.cif")
        mk1 = read(COMP / "1hsg_chainA_mk1.cif")
        request = dict(operation="tmol.batch", batch_operation="tmol.score",
                       inputs=[dict(structure=dna, input_format="cif"),
                               dict(structure=mk1, input_format="cif"),
                               dict(structure=dna, input_format="cif")])
        self.assertIsNone(engine.validate(request))
        batch = engine.compute(request)
        self.assertEqual(batch["succeeded"], 2)
        self.assertEqual(batch["failed"], 1)
        self.assertEqual(batch["duplicates"], 1)
        self.assertTrue(batch["results"][0]["ok"])
        self.assertFalse(batch["results"][1]["ok"])
        self.assertIn("MK1", batch["results"][1]["error"])
        self.assertAlmostEqual(batch["results"][0]["result"]["total_score"], 79.3877, delta=0.05)

        all_bad = dict(operation="tmol.batch", batch_operation="tmol.score",
                       inputs=[dict(structure=mk1, input_format="cif"),
                               dict(structure=mk1, input_format="cif")])
        self.assertIsNone(engine.validate(all_bad))
        with self.assertRaises(Rejected) as ctx:
            engine.compute(all_bad)
        self.assertIn("Every batch input was refused", str(ctx.exception))


if __name__ == "__main__":
    unittest.main()
