import io
import json
from pathlib import Path
import tempfile
import unittest
import zipfile

from reconcile_pages import extract_bundle, reconcile

A, B, C = "a" * 40, "b" * 40, "c" * 40


def target(sha, pr=0, head=None):
    return {"sha": sha, "head": head or sha, "pr": pr}


def bundle(target, dest):
    site = dest / "site"
    site.mkdir()
    (site / "index.html").write_text(target["sha"])
    return site, {"sha": target["sha"], "head": target["head"], "run_id": 1}


class ReconcileTests(unittest.TestCase):
    def test_update_preserve_cleanup_and_no_rebuild(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            first = reconcile(root, {"main": target(A), "pr1": target(B, 1), "pr2": target(C, 2)}, bundle)
            self.assertEqual(first["pr1"]["status"], "current")
            calls = []

            def unavailable(t, d):
                calls.append(t)
                return None

            # main red, PR1 changed and pending; PR2 merged/closed; PR3 pending.
            second = reconcile(root, {"main": target(B), "pr1": target(C, 1), "pr3": target(A, 3)}, unavailable)
            self.assertEqual(second["main"]["status"], "last-good")
            self.assertEqual(second["pr1"]["status"], "last-good")
            self.assertEqual(second["pr3"]["status"], "pending")
            self.assertEqual((root / "index.html").read_text(), A)
            self.assertEqual((root / "pr1/index.html").read_text(), B)
            self.assertFalse((root / "pr2").exists())
            third = reconcile(root, {"main": target(B), "pr1": target(C, 1)}, bundle)
            self.assertEqual(third["main"]["status"], "current")
            self.assertEqual((root / "pr1/index.html").read_text(), C)
            calls.clear()
            reconcile(root, {"main": target(B), "pr1": target(C, 1)}, unavailable)
            self.assertEqual(calls, [])

    def test_legacy_main_is_never_replaced_by_empty_site(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with self.assertRaises(RuntimeError):
                reconcile(root, {"main": target(A)}, lambda *_: None)
            (root / "index.html").write_text("legacy")
            state = reconcile(root, {"main": target(A)}, lambda *_: None)
            self.assertEqual(state["main"]["status"], "legacy-unverified")
            self.assertEqual((root / "index.html").read_text(), "legacy")

    def test_merge_sha_and_zip_path_validation(self):
        expected = target(A, 1, B)

        def make(meta, path="site/index.html"):
            out = io.BytesIO()
            with zipfile.ZipFile(out, "w") as z:
                z.writestr("metadata.json", json.dumps(meta))
                z.writestr(path, "html")
            return out.getvalue()

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.assertTrue((extract_bundle(make(expected), root, expected) / "index.html").is_file())
        for payload in (make(target(C, 1, B)), make(expected, "site/../bad"), make(expected, "site/.git/config")):
            with tempfile.TemporaryDirectory() as tmp:
                with self.assertRaises(ValueError):
                    extract_bundle(payload, Path(tmp), expected)


if __name__ == "__main__":
    unittest.main()
