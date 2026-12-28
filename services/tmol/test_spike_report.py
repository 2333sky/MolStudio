"""Stdlib-only tests for the #26 F0 spike summary, fixtures and provenance.

Runs under `python -m unittest discover -v` in services/tmol without torch, tmol,
GPU, or network access (both with and without TMOL_LIVE set).
"""

from __future__ import annotations

import copy
import importlib.util
import json
import os
import subprocess
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
SUMMARY_PATH = os.path.join(REPO_ROOT, "docs", "tmol-heterogeneous-spike.json")
MATRIX_DOC_PATH = os.path.join(REPO_ROOT, "docs", "tmol-component-support.md")
FIXTURE_DIR = os.path.join(HERE, "fixtures", "spike")
PROVENANCE_PATH = os.path.join(FIXTURE_DIR, "provenance.json")


def _load_spike_module():
    spec = importlib.util.spec_from_file_location(
        "spike_heterogeneous", os.path.join(HERE, "spike_heterogeneous.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


spike = _load_spike_module()


class SpikeReportTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(SUMMARY_PATH, encoding="utf-8") as fh:
            cls.raw_text = fh.read()
        cls.report = json.loads(cls.raw_text)
        with open(PROVENANCE_PATH, encoding="utf-8") as fh:
            cls.prov = json.load(fh)

    def test_summary_schema_and_size(self):
        self.assertLess(len(self.raw_text.encode("utf-8")), 200 * 1000)
        self.assertTrue(spike.validate_summary(self.report))
        self.assertEqual(set(spike.REQUIRED_CLASSES) - set(self.report["component_classes"]), set())

    def test_versions_and_input_sha256s(self):
        env = self.report["environment"]
        self.assertTrue(env["tmol"])
        self.assertTrue(env["torch"])
        self.assertEqual(env["device"], "cpu")
        self.assertTrue(self.report["all_score_types"])
        self.assertIn("metal_coordination", self.report["all_score_types"])
        self.assertIn("fa_elec", self.report["all_score_types"])
        self.assertGreaterEqual(len(self.report["input_sources"]), 15)
        for entry in self.report["input_sources"].values():
            self.assertEqual(len(entry["sha256"]), 64)

    def test_seven_classes_have_measured_matrix_fields(self):
        for cname in spike.REQUIRED_CLASSES:
            entry = self.report["component_classes"][cname]
            self.assertTrue(entry["probes"], cname)
            for p in entry["probes"]:
                self.assertIsInstance(p["engine_policy"]["accepted"], bool)
                self.assertIn("ok", p["pose"])
                self.assertIn("ok", p["score"])
                for op in spike.OPERATION_KEYS:
                    self.assertTrue(p["operation_matrix"].get(op))
            self.assertTrue(
                any(all(p["operation_matrix"][op]["status"] in ("ok", "partial", "failed") for op in spike.OPERATION_KEYS)
                    for p in entry["probes"]),
                cname,
            )

    def test_no_forbidden_phrases_in_json_and_doc(self):
        texts = [self.raw_text]
        if os.path.exists(MATRIX_DOC_PATH):
            with open(MATRIX_DOC_PATH, encoding="utf-8") as fh:
                texts.append(fh.read())
        for text in texts:
            low = text.lower()
            for phrase in spike.FORBIDDEN_PHRASES:
                self.assertNotIn(phrase.lower(), low)

    def test_matrix_doc_has_exact_english_row_labels(self):
        self.assertTrue(os.path.exists(MATRIX_DOC_PATH))
        with open(MATRIX_DOC_PATH, encoding="utf-8") as fh:
            lines = fh.read().splitlines()
        starts = [l for l in lines if l.startswith("| ")]
        for label in spike.REQUIRED_CLASSES:
            self.assertTrue(any(l.startswith(f"| {label} |") for l in starts), label)

    def test_fixture_sha256s_and_sizes_match_provenance(self):
        total_bytes = 0
        for fname in os.listdir(FIXTURE_DIR):
            total_bytes += os.path.getsize(os.path.join(FIXTURE_DIR, fname))
        self.assertLess(total_bytes, 300 * 1000)
        self.assertEqual(len(self.prov["committed_fixtures"]), 16)
        for rec in self.prov["committed_fixtures"]:
            fname = os.path.basename(rec["file"])
            path = os.path.join(FIXTURE_DIR, fname)
            with open(path, "rb") as fh:
                import hashlib
                digest = hashlib.sha256(fh.read()).hexdigest()
            self.assertEqual(digest, rec["sha256"], fname)
            src = self.report["input_sources"].get(f"committed:{fname}")
            self.assertIsNotNone(src, fname)
            self.assertEqual(src["sha256"], rec["sha256"])
        for rec in self.prov["runtime_derived_probes"]:
            key = f"derived:{rec['file']}"
            self.assertIn(key, self.report["input_sources"])
            self.assertEqual(self.report["input_sources"][key]["sha256"], rec["sha256"])

    def test_validate_summary_rejects_corruption(self):
        bad = copy.deepcopy(self.report)
        del bad["component_classes"]["ion"]
        with self.assertRaises(ValueError):
            spike.validate_summary(bad)

        bad2 = copy.deepcopy(self.report)
        bad2["notes"] = spike.FORBIDDEN_PHRASES[0]
        with self.assertRaises(ValueError):
            spike.validate_summary(bad2)

        bad3 = copy.deepcopy(self.report)
        bad3["input_sources"][next(iter(bad3["input_sources"]))]["sha256"] = "deadbeef"
        with self.assertRaises(ValueError):
            spike.validate_summary(bad3)

    def test_module_and_validator_run_without_torch(self):
        code = (
            "import importlib.util, json, sys; "
            "spec = importlib.util.spec_from_file_location('s', sys.argv[1]); "
            "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); "
            "r = json.load(open(sys.argv[2])); "
            "assert m.validate_summary(r) is True; "
            "assert 'torch' not in sys.modules; "
            "assert 'tmol' not in sys.modules"
        )
        proc = subprocess.run(
            [sys.executable, "-c", code, os.path.join(HERE, "spike_heterogeneous.py"), SUMMARY_PATH],
            capture_output=True, text=True, timeout=30, check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)


if __name__ == "__main__":
    unittest.main()
