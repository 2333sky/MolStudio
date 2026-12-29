"""Offline unit tests for the electrostatics service (run on macOS without APBS/PDB2PQR).

Run from services/electrostatics:
  /tmp/ms-es-venv/bin/python -m unittest -v test_electrostatics
"""
from __future__ import annotations

import hashlib
import math
import os
import struct
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from pydantic import ValidationError

import capabilities
import solver
from cachekey import canonical_json, compute_cache_key
from dxgrid import BOHR_TO_ANGSTROM, parse_dx, trilinear_interpolate
from params import (
    HARD_MAX_GRID_VOXELS,
    PrepParamsModel,
    SolverParamsModel,
    validate_dime_voxels,
)
from server import JobManager, ServiceSettings, create_app

FIXTURE_PDB = Path(__file__).resolve().parent / "fixtures" / "1crn.pdb"


def make_dx_text(
    dims=(3, 3, 2),
    origin=(10.0, 20.0, 30.0),
    deltas=((1.5, 0.0, 0.0), (0.0, 2.5, 0.0), (0.0, 0.0, 3.5)),
    values=None,
    dtype="double",
    rank=0,
    units="kT/e",
    array_keyword=True,
) -> str:
    nx, ny, nz = dims
    n = nx * ny * nz
    if values is None:
        values = [float(i) * 0.25 - 3.0 for i in range(n)]
    lines = [
        "# synthetic OpenDX test grid",
        f"object 1 class gridpositions counts {nx} {ny} {nz}",
        f"origin {origin[0]} {origin[1]} {origin[2]}",
        f"delta {deltas[0][0]} {deltas[0][1]} {deltas[0][2]}",
        f"delta {deltas[1][0]} {deltas[1][1]} {deltas[1][2]}",
        f"delta {deltas[2][0]} {deltas[2][1]} {deltas[2][2]}",
        f"object 2 class gridconnections counts {nx} {ny} {nz}",
    ]
    if array_keyword:
        rank_part = f" rank {rank}" + (" shape 1" if rank == 1 else "")
        lines.append(f"object 3 class array type {dtype}{rank_part} items {n} data follows")
    else:
        lines.append("field = data")
    for i in range(0, len(values), 4):
        lines.append(" ".join(f"{v:.10g}" for v in values[i : i + 4]))
    if array_keyword:
        lines.append('attribute "dep" string "positions"')
        lines.append('object "regular positions regular connections" class field')
        lines.append('component "positions" value 1')
        lines.append('component "connections" value 2')
        lines.append('component "data" value 3')
    if units is not None:
        lines.append(f'attribute "units" string "{units}"')
    return "\n".join(lines) + "\n"


class DxParserTests(unittest.TestCase):
    def test_basic_counts_origin_delta_and_z_fastest_values(self):
        text = make_dx_text()
        g = parse_dx(text)
        self.assertEqual(g["dimensions"], (3, 3, 2))
        self.assertEqual(g["origin"], (10.0, 20.0, 30.0))
        self.assertEqual(g["spacing"], (1.5, 2.5, 3.5))
        self.assertEqual(g["units"], "kT/e")
        self.assertEqual(len(g["values"]), 18)
        # Node (i=1, j=0, k=1) must be linear index (1*3 + 0)*2 + 1 = 7
        self.assertEqual(g["values"][(1 * 3 + 0) * 2 + 1], g["values"][7])

    def test_bohr_length_units_conversion_factor(self):
        text = make_dx_text()
        g = parse_dx(text, length_units="bohr")
        self.assertAlmostEqual(BOHR_TO_ANGSTROM, 0.529177210903, places=15)
        for a, b in zip(g["origin"], (10.0 * BOHR_TO_ANGSTROM, 20.0 * BOHR_TO_ANGSTROM, 30.0 * BOHR_TO_ANGSTROM)):
            self.assertAlmostEqual(a, b, places=12)
        self.assertAlmostEqual(g["spacing"][0], 1.5 * BOHR_TO_ANGSTROM, places=12)

    def test_units_attribute_variants_and_absent_default(self):
        self.assertEqual(parse_dx(make_dx_text(units="e/kT"))["units"], "kT/e")
        self.assertEqual(parse_dx(make_dx_text(units="kT / e"))["units"], "kT/e")
        g_absent = parse_dx(make_dx_text(units=None))
        self.assertEqual(g_absent["units"], "kT/e")
        self.assertIsNone(g_absent["unitsHeader"])
        with self.assertRaises(ValueError):
            parse_dx(make_dx_text(units="bogus-unit"))

    def test_rank1_float_and_field_equals_data_forms(self):
        g1 = parse_dx(make_dx_text(dtype="float", rank=1))
        self.assertEqual(len(g1["values"]), 18)
        g2 = parse_dx(make_dx_text(array_keyword=False))
        self.assertEqual(g2["values"], parse_dx(make_dx_text())["values"])

    def test_rejects_non_axis_aligned_and_nonpositive_spacing(self):
        with self.assertRaises(ValueError):
            parse_dx(make_dx_text(deltas=((1.5, 0.4, 0.0), (0.0, 2.5, 0.0), (0.0, 0.0, 3.5))))
        with self.assertRaises(ValueError):
            parse_dx(make_dx_text(deltas=((-1.5, 0.0, 0.0), (0.0, 2.5, 0.0), (0.0, 0.0, 3.5))))
        with self.assertRaises(ValueError):
            parse_dx(make_dx_text(deltas=((0.0, 2.5, 0.0), (1.5, 0.0, 0.0), (0.0, 0.0, 3.5))))

    def test_rejects_nan_infinity_and_count_mismatch(self):
        for bad in ("nan", "NaN", "inf", "-inf", "Infinity"):
            text = make_dx_text().replace("-3", bad, 1)
            with self.assertRaises(ValueError, msg=bad):
                parse_dx(text)
        with self.assertRaises(ValueError):
            parse_dx(make_dx_text(values=[1.0] * 17))
        with self.assertRaises(ValueError):
            parse_dx(make_dx_text(values=[1.0] * 19))
        with self.assertRaises(ValueError):
            parse_dx(make_dx_text().replace("items 18", "items 17"))
        with self.assertRaises(ValueError):
            parse_dx("")


class TrilinearTests(unittest.TestCase):
    def setUp(self):
        self.dims = (4, 5, 6)  # deliberately non-cubic to expose index transpose bugs
        self.origin = (-2.0, 1.0, 0.5)
        self.spacing = (0.8, 0.6, 1.1)
        nx, ny, nz = self.dims

        def make_grid(fn):
            vals = [0.0] * (nx * ny * nz)
            for i in range(nx):
                for j in range(ny):
                    for k in range(nz):
                        x = self.origin[0] + i * self.spacing[0]
                        y = self.origin[1] + j * self.spacing[1]
                        z = self.origin[2] + k * self.spacing[2]
                        vals[(i * ny + j) * nz + k] = fn(x, y, z)
            return {"dimensions": self.dims, "origin": self.origin, "spacing": self.spacing, "values": vals}

        self.linear_fn = lambda x, y, z: 2.5 * x - 1.25 * y + 0.75 * z + 3.0
        self.linear_grid = make_grid(self.linear_fn)
        self.quad_fn = lambda x, y, z: x * x + 3.0 * y * y - 2.0 * z * z
        self.quad_grid = make_grid(self.quad_fn)

    def test_linear_field_corners_midpoints_edges_interior(self):
        nx, ny, nz = self.dims

        def pt(i, j, k):
            return (
                self.origin[0] + i * self.spacing[0],
                self.origin[1] + j * self.spacing[1],
                self.origin[2] + k * self.spacing[2],
            )

        cases = [
            pt(0, 0, 0),  # min corner
            pt(nx - 1, ny - 1, nz - 1),  # max corner
            pt(1, 0, 0),  # node
        ]
        # Midpoints and edges
        x0, x1 = pt(0, 0, 0)[0], pt(3, 0, 0)[0]
        y0, y2 = pt(0, 0, 0)[1], pt(0, 2, 0)[1]
        cases += [
            (x0 + 0.5 * self.spacing[0], self.origin[1], self.origin[2]),
            (0.5 * (x0 + x1), 0.5 * (y0 + y2), self.origin[2] + 1.7 * self.spacing[2]),
            (self.origin[0] + 1.37 * self.spacing[0], self.origin[1] + 2.63 * self.spacing[1], self.origin[2] + 4.21 * self.spacing[2]),
        ]
        for x, y, z in cases:
            got = trilinear_interpolate(self.linear_grid, x, y, z)
            self.assertAlmostEqual(got, self.linear_fn(x, y, z), delta=1e-5)

    def test_quadratic_field_at_nodes_and_piecewise_linear_midpoint(self):
        nx, ny, nz = self.dims
        for i in range(nx):
            for j in range(ny):
                for k in range(nz):
                    x = self.origin[0] + i * self.spacing[0]
                    y = self.origin[1] + j * self.spacing[1]
                    z = self.origin[2] + k * self.spacing[2]
                    self.assertAlmostEqual(
                        trilinear_interpolate(self.quad_grid, x, y, z), self.quad_fn(x, y, z), delta=1e-5
                    )
        # Between x0 and x1 (y,z on nodes) trilinear of x^2 gives average of endpoint squares
        x0, x1 = self.origin[0], self.origin[0] + self.spacing[0]
        xm = 0.5 * (x0 + x1)
        y = self.origin[1] + 2 * self.spacing[1]
        z = self.origin[2] + 3 * self.spacing[2]
        expected = 0.5 * (self.quad_fn(x0, y, z) + self.quad_fn(x1, y, z))
        self.assertAlmostEqual(trilinear_interpolate(self.quad_grid, xm, y, z), expected, delta=1e-12)

    def test_single_spike_index_order_and_bounds(self):
        dims = (4, 3, 5)
        vals = [0.0] * (4 * 3 * 5)
        # spike at i=2, j=1, k=3 -> index (2*3 + 1)*5 + 3 = 38
        vals[(2 * 3 + 1) * 5 + 3] = 42.0
        g = {"dimensions": dims, "origin": (0.0, 0.0, 0.0), "spacing": (1.0, 1.0, 1.0), "values": vals}
        self.assertAlmostEqual(trilinear_interpolate(g, 2.0, 1.0, 3.0), 42.0, places=12)
        self.assertAlmostEqual(trilinear_interpolate(g, 1.5, 1.0, 3.0), 21.0, places=12)
        with self.assertRaises(ValueError):
            trilinear_interpolate(g, -0.01, 1.0, 3.0)
        with self.assertRaises(ValueError):
            trilinear_interpolate(g, 3.1, 1.0, 3.0)
        self.assertAlmostEqual(trilinear_interpolate(g, -5.0, 1.0, 3.0, outside="clamp"), 0.0, places=12)
        with self.assertRaises(ValueError):
            trilinear_interpolate(g, float("nan"), 1.0, 1.0)


class SerializationTests(unittest.TestCase):
    def test_pdb2pqr_argv_maps_all_params(self):
        a = solver.build_pdb2pqr_argv(
            "input.pdb", "protein.pqr", PrepParamsModel(forcefield="AMBER", ph=7.0, drop_water=True), executable="pdb2pqr"
        )
        self.assertIsInstance(a, list)
        self.assertEqual(a[:3], ["pdb2pqr", "input.pdb", "protein.pqr"])
        self.assertIn("--ff", a)
        self.assertEqual(a[a.index("--ff") + 1], "AMBER")
        self.assertEqual(a[a.index("--with-ph") + 1], "7")
        self.assertIn("--drop-water", a)
        self.assertEqual(a[a.index("--titration-state-method") + 1], "propka")

        b = solver.build_pdb2pqr_argv(
            "in x.pdb", "out.pqr", PrepParamsModel(forcefield="CHARMM", ph=5.25, drop_water=False)
        )
        self.assertNotEqual(a, b)
        self.assertEqual(b[b.index("--ff") + 1], "CHARMM")
        self.assertEqual(b[b.index("--with-ph") + 1], "5.25")
        self.assertNotIn("--drop-water", b)
        self.assertIn("in x.pdb", b)  # single list element, no shell splitting

    def test_apbs_in_every_param_changes_config(self):
        base_sp = SolverParamsModel()
        bbox_min, bbox_max = (0.0, 0.0, 0.0), (20.0, 22.0, 24.0)
        base_box = solver.resolve_box_lengths(base_sp, bbox_min, bbox_max)
        base_text = solver.render_apbs_input("protein.pqr", base_sp, base_box)
        self.assertIn("    mg-auto\n", base_text)
        self.assertIn("    pdie 2\n", base_text)
        self.assertIn("    temp 298.15\n", base_text)
        self.assertIn("    ion charge -1.0 conc 0.15 radius 1.815\n", base_text)
        self.assertIn("    write pot dx pot\n", base_text)

        cases = [
            SolverParamsModel(pdie=4.5),
            SolverParamsModel(sdie=60.0),
            SolverParamsModel(temperature=310.0),
            SolverParamsModel(ionic_strength=0.0),
            SolverParamsModel(ionic_strength=0.3),
            SolverParamsModel(dime=(81, 81, 81)),
            SolverParamsModel(fglen=(70.0, 72.0, 74.0)),
            SolverParamsModel(cglen=(110.0, 110.0, 112.0)),
            SolverParamsModel(bcfl="mdh"),
            SolverParamsModel(srad=1.2),
            SolverParamsModel(method="mg-manual"),
        ]
        for sp in cases:
            sp.validate_method_consistency()
            box = solver.resolve_box_lengths(sp, bbox_min, bbox_max)
            txt = solver.render_apbs_input("protein.pqr", sp, box)
            self.assertNotEqual(txt, base_text, msg=str(sp))
        manual_sp = SolverParamsModel(method="mg-manual", spacing=(1.1, 1.2, 1.3))
        manual_txt = solver.render_apbs_input(
            "protein.pqr", manual_sp, solver.resolve_box_lengths(manual_sp, bbox_min, bbox_max)
        )
        self.assertIn("    mg-manual\n", manual_txt)
        self.assertIn("    grid 1.1 1.2 1.3\n", manual_txt)
        self.assertIn("    ion", base_text)
        self.assertNotIn("    ion ", solver.render_apbs_input(
            "protein.pqr", SolverParamsModel(ionic_strength=0.0), base_box
        ))

    def test_param_validation_and_no_inert_params(self):
        with self.assertRaises(ValueError):
            SolverParamsModel(method="mg-auto", spacing=(1.0, 1.0, 1.0)).validate_method_consistency()
        with self.assertRaises(ValidationError):
            SolverParamsModel.model_validate({"pdie": 2, "inertFlag": 123})  # extra=forbid
        with self.assertRaises(ValidationError):
            PrepParamsModel.model_validate({"forcefield": "AMBER; touch /tmp/pwn"})
        with self.assertRaises(ValidationError):
            SolverParamsModel.model_validate({"dime": [65.5, 65, 65]})
        with self.assertRaises(ValidationError):
            PrepParamsModel.model_validate({"ph": 15.0})
        self.assertEqual(validate_dime_voxels((65, 65, 65), 300000), 65**3)
        with self.assertRaises(ValueError):
            validate_dime_voxels((200, 200, 200), 4_000_000)
        with self.assertRaises(ValueError):
            validate_dime_voxels((513, 513, 513), HARD_MAX_GRID_VOXELS)

    def test_cache_key_vector_and_sensitivity(self):
        prep = {"forcefield": "AMBER", "ph": 7.0, "dropWater": True, "titrationStateMethod": "propka"}
        solver_params = {
            "temperature": 298.15, "pdie": 2.0, "dime": [65, 65, 65], "method": "mg-auto",
            "sdie": 78.54, "ionicStrength": 0.15, "bcfl": "sdh", "srad": 1.4,
        }
        k = compute_cache_key("sha256:test-fp-001", prep, "APBS", "3.5.0", solver_params, 1)
        self.assertEqual(k, "eb5d38891ba31cae18ce5a698c0819d4f3c89fd5ce2cf0ee39bb86e9b30e10cd")
        # Key order independence
        prep2 = dict(reversed(list(prep.items())))
        sp2 = dict(reversed(list(solver_params.items())))
        self.assertEqual(compute_cache_key("sha256:test-fp-001", prep2, "APBS", "3.5.0", sp2, 1), k)
        # Sensitivity to each component
        self.assertNotEqual(compute_cache_key("sha256:other", prep, "APBS", "3.5.0", solver_params, 1), k)
        self.assertNotEqual(compute_cache_key("sha256:test-fp-001", {**prep, "ph": 8.0}, "APBS", "3.5.0", solver_params, 1), k)
        self.assertNotEqual(compute_cache_key("sha256:test-fp-001", prep, "APBS", "3.4.0", solver_params, 1), k)
        self.assertNotEqual(compute_cache_key("sha256:test-fp-001", prep, "APBS", "3.5.0", {**solver_params, "pdie": 3}, 1), k)


class SubprocessSecurityTests(unittest.TestCase):
    def test_popen_called_with_list_and_shell_false(self):
        calls = []

        class FakeProc:
            pid = 999999
            returncode = 0

            def poll(self):
                return 0

            def wait(self, timeout=None):
                return 0

        with patch("subprocess.Popen", side_effect=lambda args, **kw: (calls.append((args, kw)) or FakeProc())):
            with tempfile.TemporaryDirectory() as td:
                solver.run_managed_subprocess(["apbs", "calculation.in"], stage="solve", workdir=td, timeout_seconds=5)
        self.assertEqual(len(calls), 1)
        args, kw = calls[0]
        self.assertIsInstance(args, list)
        self.assertIs(kw["shell"], False)

    def test_real_shell_metacharacters_do_not_execute(self):
        marker = Path(tempfile.gettempdir()) / f"ms-es-injection-{os.getpid()}-{time.time_ns()}.txt"
        payload = f"; touch {marker} #"
        argv = [
            sys.executable,
            "-c",
            "import sys; print('ok', len(sys.argv))",
            payload,
            "$(touch " + str(marker) + ")",
            "`touch " + str(marker) + "`",
        ]
        with tempfile.TemporaryDirectory() as td:
            solver.run_managed_subprocess(argv, stage="prep", workdir=td, timeout_seconds=10)
        self.assertFalse(marker.exists(), "shell metacharacters must not execute")

    def test_real_timeout_kills_subprocess(self):
        with tempfile.TemporaryDirectory() as td:
            t0 = time.monotonic()
            with self.assertRaises(solver.SolverTimeoutError):
                solver.run_managed_subprocess(
                    [sys.executable, "-c", "import time; time.sleep(15)"],
                    stage="solve",
                    workdir=td,
                    timeout_seconds=0.3,
                )
            self.assertLess(time.monotonic() - t0, 5.0)

    def test_real_cancel_event_kills_subprocess_group(self):
        with tempfile.TemporaryDirectory() as td:
            ev = threading.Event()
            err_box = []

            def target():
                try:
                    solver.run_managed_subprocess(
                        [sys.executable, "-c", "import time; time.sleep(15)"],
                        stage="solve",
                        workdir=td,
                        timeout_seconds=20,
                        cancel_event=ev,
                    )
                except Exception as exc:  # noqa: BLE001
                    err_box.append(exc)

            t = threading.Thread(target=target)
            t.start()
            time.sleep(0.2)
            t0 = time.monotonic()
            ev.set()
            t.join(timeout=5)
            self.assertFalse(t.is_alive(), "cancelled subprocess did not terminate promptly")
            self.assertLess(time.monotonic() - t0, 5.0)
            self.assertEqual(len(err_box), 1)
            self.assertIsInstance(err_box[0], solver.SolverCancelledError)


def _fake_grid(prep, sp, fingerprint, versions):
    sp_params = sp.to_canonical_box({"fglen": (50.0, 50.0, 50.0), "cglen": (80.0, 80.0, 80.0), "glen": (50.0, 50.0, 50.0)})
    ck = compute_cache_key(fingerprint, prep.to_canonical(), "APBS", versions.get("apbs") or "3.5.0", sp_params, 1)
    return {
        "formatVersion": 1,
        "origin": [0.0, 0.0, 0.0],
        "spacing": [1.0, 1.0, 1.0],
        "dimensions": [2, 2, 2],
        "units": "kT/e",
        "values": [1.0, -1.0, 2.0, -2.0, 3.0, -3.0, 4.0, -4.0],
        "structureFingerprint": fingerprint,
        "prepParams": prep.to_canonical(),
        "solver": {"name": "APBS", "version": versions.get("apbs") or "3.5.0", "parameters": sp_params},
        "createdAt": "2026-01-01T00:00:00+00:00",
        "cacheKey": ck,
    }


def _req(pdb: str, *, pdie: float = 2.0):
    from server import ElectrostaticsJobRequest
    return ElectrostaticsJobRequest.model_validate(
        {"structure": pdb, "format": "pdb", "solver": {"pdie": pdie}}
    )


class PipelineAndJobTests(unittest.TestCase):
    def _settings(self, **kw) -> ServiceSettings:
        defaults = dict(max_atoms=1000, max_structure_bytes=500_000, max_grid_voxels=500_000, timeout_seconds=30.0)
        defaults.update(kw)
        return ServiceSettings(**defaults)

    def _available_caps(self, **kw):
        return {
            "available": True,
            "missing": [],
            "reasons": [],
            "versions": {"apbs": "3.5.0", "pdb2pqr": "3.8.0"},
            "limits": self._settings().public_limits(),
            **kw,
        }

    def test_full_pipeline_with_fake_subprocess_cleans_tempdir(self):
        dx_text = make_dx_text(dims=(3, 3, 2))
        seen_workdirs = []
        real_tmpdir = tempfile.TemporaryDirectory

        def fake_run(argv, *, stage, workdir, **kw):
            seen_workdirs.append(workdir)
            if stage == "prep":
                with open(os.path.join(workdir, solver.PQR_FILENAME), "w") as fh:
                    fh.write("ATOM 1 N PRO 1 0.0 0.0 0.0 0.0 1.5\n")
            else:
                self.assertTrue(os.path.isfile(os.path.join(workdir, solver.APBS_IN_FILENAME)))
                with open(os.path.join(workdir, solver.DX_FILENAME), "w") as fh:
                    fh.write(dx_text)

        structure = FIXTURE_PDB.read_text()
        with patch.object(solver, "run_managed_subprocess", side_effect=fake_run):
            grid, dx_out, meta = solver.run_electrostatics_pipeline(
                structure,
                PrepParamsModel(),
                SolverParamsModel(),
                versions={"apbs": "3.5.0", "pdb2pqr": "3.8.0"},
            )
        self.assertEqual(len(seen_workdirs), 2)
        self.assertEqual(seen_workdirs[0], seen_workdirs[1])
        self.assertFalse(os.path.exists(seen_workdirs[0]), "TemporaryDirectory must be cleaned up")
        self.assertEqual(dx_out, dx_text)
        self.assertEqual(grid["dimensions"], [3, 3, 2])
        self.assertEqual(len(grid["values"]), 18)
        self.assertEqual(grid["units"], "kT/e")
        self.assertEqual(grid["solver"]["name"], "APBS")
        self.assertEqual(grid["provenance"]["pdb2pqrVersion"], "3.8.0")
        self.assertEqual(grid["cacheKey"], meta["cacheKey"])

    def test_apbs_version_banner_accepted_despite_nonzero_exit_code(self):
        import subprocess
        fake = subprocess.CompletedProcess(
            args=["apbs", "--version"], returncode=13,
            stdout="APBS 3.5.0\nVersion APBS 3.5.0\n", stderr="",
        )
        with patch.object(capabilities.subprocess, "run", return_value=fake):
            self.assertEqual(capabilities._read_version("/usr/bin/apbs", "apbs"), "3.5.0")
        bad = subprocess.CompletedProcess(
            args=["pdb2pqr", "--version"], returncode=1, stdout="broken\n", stderr="err"
        )
        with patch.object(capabilities.subprocess, "run", return_value=bad):
            with self.assertRaises(RuntimeError):
                capabilities._read_version("/usr/bin/pdb2pqr", "pdb2pqr")

    def test_health_capabilities_and_503_prerequisite_when_missing(self):
        settings = self._settings()
        with patch.object(capabilities, "_resolve_binary", return_value=None):
            capabilities.reset_capability_cache()
            caps = capabilities.detect_capabilities(limits=settings.public_limits(), force_refresh=True)
        self.assertFalse(caps["available"])
        self.assertIn("apbs", caps["missing"])
        self.assertIn("pdb2pqr", caps["missing"])
        self.assertTrue(len(caps["reasons"]) >= 2)

        app = create_app(settings, capability_provider=lambda **kw: caps)
        client = TestClient(app)
        for path in ("/health", "/healthz", "/capabilities", "/v1/electrostatics/capabilities"):
            r = client.get(path)
            self.assertEqual(r.status_code, 200, path)
            self.assertFalse(r.json()["available"])
        body = {"structure": FIXTURE_PDB.read_text(), "format": "pdb"}
        r = client.post("/v1/electrostatics/jobs", json=body)
        self.assertEqual(r.status_code, 503)
        j = r.json()
        self.assertEqual(j["error"], "solver_unavailable")
        self.assertFalse(j["available"])
        self.assertIn("apbs", j["missing"])
        self.assertNotIn("grid", j)
        capabilities.reset_capability_cache()

    def test_job_success_cache_hit_and_param_invalidation(self):
        calls = []

        def fake_runner(structure, prep, sp, **kw):
            calls.append((prep.forcefield, prep.ph, sp.pdie))
            kw["on_stage"]("solve")
            grid = _fake_grid(prep, sp, kw["structure_fingerprint"], kw["versions"])
            return grid, "DX TEXT"

        settings = self._settings()
        mgr = JobManager(settings, runner=fake_runner, capability_provider=lambda **kw: self._available_caps())
        app = create_app(settings, manager=mgr, capability_provider=lambda **kw: self._available_caps())
        client = TestClient(app)
        pdb = FIXTURE_PDB.read_text()

        r1 = client.post("/v1/electrostatics/jobs", json={"structure": pdb, "prep": {"ph": 7.0}})
        self.assertEqual(r1.status_code, 202, r1.text)
        job_id = r1.json()["jobId"]
        snap = self._wait(mgr, job_id)
        self.assertEqual(snap["status"], "succeeded", snap)
        self.assertEqual(snap["grid"]["formatVersion"], 1)
        self.assertEqual(snap["grid"]["units"], "kT/e")
        self.assertEqual(snap["grid"]["solver"]["version"], "3.5.0")
        dx_resp = client.get(f"/v1/electrostatics/jobs/{job_id}/dx")
        self.assertEqual(dx_resp.status_code, 200)
        # OpenDX is synthesized on demand from cached float32 values (not dual-retained).
        dx_parsed = parse_dx(dx_resp.text)
        self.assertEqual(dx_parsed["dimensions"], (2, 2, 2))
        self.assertEqual(dx_parsed["units"], "kT/e")
        self.assertEqual(dx_parsed["values"], [1.0, -1.0, 2.0, -2.0, 3.0, -3.0, 4.0, -4.0])
        self.assertIsNone(mgr._jobs[job_id]["_dx"])

        # Same params -> cache hit, solver NOT called again
        r2 = client.post("/v1/electrostatics/jobs", json={"structure": pdb, "prep": {"ph": 7.0}})
        self.assertEqual(r2.status_code, 200)
        self.assertTrue(r2.json()["cacheHit"])
        self.assertEqual(r2.json()["jobId"], job_id)
        self.assertEqual(len(calls), 1)

        # Change solver pdie -> new cacheKey and solver re-run
        r3 = client.post("/v1/electrostatics/jobs", json={"structure": pdb, "prep": {"ph": 7.0}, "solver": {"pdie": 4.0}})
        self.assertEqual(r3.status_code, 202)
        self.assertNotEqual(r3.json()["cacheKey"], r1.json()["cacheKey"])
        self.assertEqual(self._wait(mgr, r3.json()["jobId"])["status"], "succeeded")
        self.assertEqual(len(calls), 2)

    def test_cancel_and_late_result_never_overwrite_cancelled(self):
        started = threading.Event()

        def slow_runner(structure, prep, sp, **kw):
            started.set()
            ev: threading.Event = kw["cancel_event"]
            # Simulate a solver that ignores cancel briefly and returns late
            time.sleep(0.4)
            return _fake_grid(prep, sp, kw["structure_fingerprint"], kw["versions"]), "LATE DX"

        settings = self._settings()
        mgr = JobManager(settings, runner=slow_runner, capability_provider=lambda **kw: self._available_caps())
        app = create_app(settings, manager=mgr, capability_provider=lambda **kw: self._available_caps())
        client = TestClient(app)
        r = client.post("/v1/electrostatics/jobs", json={"structure": FIXTURE_PDB.read_text()})
        job_id = r.json()["jobId"]
        self.assertTrue(started.wait(timeout=3))
        rc = client.post(f"/v1/electrostatics/jobs/{job_id}/cancel")
        self.assertEqual(rc.status_code, 200)
        self.assertEqual(rc.json()["status"], "cancelled")
        time.sleep(0.6)
        final = client.get(f"/v1/electrostatics/jobs/{job_id}").json()
        self.assertEqual(final["status"], "cancelled")
        self.assertIsNone(final["grid"])
        self.assertEqual(client.get(f"/v1/electrostatics/jobs/{job_id}/dx").status_code, 409)
        # Idempotent cancel
        self.assertEqual(client.post(f"/v1/electrostatics/jobs/{job_id}/cancel").status_code, 200)
        # DELETE alias also cancels/returns
        self.assertEqual(client.request("DELETE", f"/v1/electrostatics/jobs/{job_id}").json()["status"], "cancelled")

    def test_failure_and_limit_errors_have_no_fake_grid(self):
        def fail_runner(structure, prep, sp, **kw):
            raise solver.SolverError("subprocess_failed", "solve", "APBS failed", "boom stderr")

        settings = self._settings(max_atoms=10, max_grid_voxels=200_000)
        mgr = JobManager(settings, runner=fail_runner, capability_provider=lambda **kw: self._available_caps())
        app = create_app(settings, manager=mgr, capability_provider=lambda **kw: self._available_caps())
        client = TestClient(app)
        pdb = FIXTURE_PDB.read_text()

        # Atom limit (1crn has 327 atoms > 10)
        r_atoms = client.post("/v1/electrostatics/jobs", json={"structure": pdb})
        self.assertEqual(r_atoms.status_code, 400)
        self.assertEqual(r_atoms.json()["error"], "atom_limit_exceeded")

        # Dime voxel cap exceeded (65^3 = 274625 > 200000), separate atom limit
        settings_dim = self._settings(max_atoms=1000, max_grid_voxels=200_000)
        client_dim = TestClient(create_app(settings_dim, manager=JobManager(settings_dim, runner=fail_runner, capability_provider=lambda **kw: self._available_caps()), capability_provider=lambda **kw: self._available_caps()))
        r_dim = client_dim.post("/v1/electrostatics/jobs", json={"structure": pdb, "solver": {"dime": [65, 65, 65]}})
        self.assertEqual(r_dim.status_code, 400)
        self.assertEqual(r_dim.json()["error"], "invalid_grid_parameters")

        # Invalid parameter type / extra inert param -> uniform 422 error shape
        r_422 = client.post("/v1/electrostatics/jobs", json={"structure": pdb, "solver": {"pdie": -1}})
        self.assertEqual(r_422.status_code, 422)
        self.assertEqual(r_422.json()["error"], "invalid_parameters")
        self.assertIn("message", r_422.json())

        # Unknown job endpoints
        self.assertEqual(client.get("/v1/electrostatics/jobs/nope").status_code, 404)
        self.assertEqual(client.post("/v1/electrostatics/jobs/nope/cancel").status_code, 404)
        self.assertEqual(client.get("/v1/electrostatics/jobs/nope/dx").status_code, 404)

        # Solver failure with generous limits -> failed with explicit error and grid=None
        mgr2 = JobManager(self._settings(), runner=fail_runner, capability_provider=lambda **kw: self._available_caps())
        client2 = TestClient(create_app(self._settings(), manager=mgr2, capability_provider=lambda **kw: self._available_caps()))
        r2 = client2.post("/v1/electrostatics/jobs", json={"structure": pdb})
        snap = self._wait(mgr2, r2.json()["jobId"])
        self.assertEqual(snap["status"], "failed")
        self.assertEqual(snap["error"]["code"], "subprocess_failed")
        self.assertIsNone(snap["grid"])

    def test_structure_byte_limit_and_non_pdb_atom_count(self):
        settings = self._settings(max_structure_bytes=10_000)
        mgr = JobManager(settings, runner=lambda *a, **k: None, capability_provider=lambda **kw: self._available_caps())
        client = TestClient(create_app(settings, manager=mgr, capability_provider=lambda **kw: self._available_caps()))
        big = "ATOM      1  N   PRO A   1       0.000   0.000   0.000  1.00  0.00           N\n" * 300
        r = client.post("/v1/electrostatics/jobs", json={"structure": big})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.json()["error"], "structure_too_large")
        r2 = client.post("/v1/electrostatics/jobs", json={"structure": "REMARK only no atoms\n"})
        self.assertEqual(r2.status_code, 400)
        self.assertEqual(r2.json()["error"], "invalid_structure")

    def test_values_f32_binary_endpoint_snapshot_stripping_and_not_ready_statuses(self):
        def fake_runner(structure, prep, sp, **kw):
            grid = _fake_grid(prep, sp, kw["structure_fingerprint"], kw["versions"])
            grid["provenance"] = {"prepSummary": {"inputAtomCount": 327, "pqrAtomCount": 320, "droppedAtomCount": 7, "warnings": ["w1"]}}
            return grid, "DX TEXT"

        def fail_runner(structure, prep, sp, **kw):
            raise solver.SolverError("subprocess_failed", "solve", "APBS failed")

        settings = self._settings()
        mgr = JobManager(settings, runner=fake_runner, capability_provider=lambda **kw: self._available_caps())
        client = TestClient(create_app(settings, manager=mgr, capability_provider=lambda **kw: self._available_caps()))

        # Unknown job -> 404 job_not_found
        r404 = client.get("/v1/electrostatics/jobs/does-not-exist/values.f32")
        self.assertEqual(r404.status_code, 404)
        self.assertEqual(r404.json()["error"], "job_not_found")

        pdb = FIXTURE_PDB.read_text()
        r = client.post("/v1/electrostatics/jobs", json={"structure": pdb})
        self.assertEqual(r.status_code, 202, r.text)
        job_id = r.json()["jobId"]
        # Submit snapshot must not contain grid values or internal fields.
        self.assertNotIn("values", (r.json()["job"]["grid"] or {}))
        self.assertNotIn("_values_f32", r.json()["job"])

        snap = self._wait(mgr, job_id)
        self.assertEqual(snap["status"], "succeeded")
        self.assertIsNotNone(snap["grid"])
        self.assertNotIn("values", snap["grid"])
        self.assertNotIn("_values_f32", snap)
        self.assertNotIn("_dx", snap)
        self.assertEqual(
            snap["grid"]["provenance"]["prepSummary"]["droppedAtomCount"], 7
        )

        get_snap = client.get(f"/v1/electrostatics/jobs/{job_id}").json()
        self.assertNotIn("values", get_snap["grid"])
        self.assertNotIn("_values_f32", get_snap)

        # Internal job keeps compact float32 bytes, not Python float list, and does not retain _dx.
        internal = mgr._jobs[job_id]
        self.assertIsInstance(internal["_values_f32"], bytes)
        self.assertEqual(len(internal["_values_f32"]), 8 * 4)
        self.assertIsNone(internal["_dx"])
        self.assertNotIn("values", internal["grid"])

        rbin = client.get(f"/v1/electrostatics/jobs/{job_id}/values.f32")
        self.assertEqual(rbin.status_code, 200)
        self.assertTrue(rbin.headers["content-type"].startswith("application/octet-stream"))
        self.assertEqual(len(rbin.content), 8 * 4)
        unpacked = list(struct.unpack("<8f", rbin.content))
        self.assertEqual(unpacked, [1.0, -1.0, 2.0, -2.0, 3.0, -3.0, 4.0, -4.0])
        self.assertEqual(rbin.headers.get("cache-control"), "no-store")

        # DX fallback endpoint synthesizes OpenDX matching values.f32 bit-for-bit.
        dx_fallback = client.get(f"/v1/electrostatics/jobs/{job_id}/dx")
        self.assertEqual(dx_fallback.status_code, 200)
        dx_parsed = parse_dx(dx_fallback.text)
        self.assertEqual(dx_parsed["values"], unpacked)
        self.assertEqual(struct.pack("<8f", *dx_parsed["values"]), rbin.content)

        # Cache-hit submit response also omits values.
        r_hit = client.post("/v1/electrostatics/jobs", json={"structure": pdb})
        self.assertEqual(r_hit.status_code, 200)
        self.assertNotIn("values", r_hit.json()["job"]["grid"])

        # Failed job -> 409 job_not_succeeded on values.f32 and null grid in snapshot.
        fail_settings = self._settings()
        fail_mgr = JobManager(fail_settings, runner=fail_runner, capability_provider=lambda **kw: self._available_caps())
        fail_client = TestClient(create_app(fail_settings, manager=fail_mgr, capability_provider=lambda **kw: self._available_caps()))
        rf = fail_client.post("/v1/electrostatics/jobs", json={"structure": pdb})
        fsnap = self._wait(fail_mgr, rf.json()["jobId"])
        self.assertEqual(fsnap["status"], "failed")
        self.assertIsNone(fsnap["grid"])
        rfbin = fail_client.get(f"/v1/electrostatics/jobs/{rf.json()['jobId']}/values.f32")
        self.assertEqual(rfbin.status_code, 409)
        self.assertEqual(rfbin.json()["error"], "job_not_succeeded")

        # Cancelled job -> 409 on values.f32.
        started_ev = threading.Event()

        def slow_runner(structure, prep, sp, **kw):
            started_ev.set()
            time.sleep(0.4)
            return _fake_grid(prep, sp, kw["structure_fingerprint"], kw["versions"]), "DX"

        slow_settings = self._settings()
        slow_mgr = JobManager(slow_settings, runner=slow_runner, capability_provider=lambda **kw: self._available_caps())
        cancel_client = TestClient(create_app(slow_settings, manager=slow_mgr, capability_provider=lambda **kw: self._available_caps()))
        rc = cancel_client.post("/v1/electrostatics/jobs", json={"structure": pdb})
        cid = rc.json()["jobId"]
        self.assertTrue(started_ev.wait(timeout=3))
        cancel_client.post(f"/v1/electrostatics/jobs/{cid}/cancel")
        self._wait(slow_mgr, cid)
        rcbin = cancel_client.get(f"/v1/electrostatics/jobs/{cid}/values.f32")
        self.assertEqual(rcbin.status_code, 409)
        self.assertEqual(rcbin.json()["error"], "job_not_succeeded")

    def test_server_recomputes_structure_fingerprint_and_ignores_client_claim(self):
        calls = []

        def fake_runner(structure, prep, sp, **kw):
            calls.append(1)
            return _fake_grid(prep, sp, kw["structure_fingerprint"], kw["versions"]), "DX"

        settings = self._settings()
        mgr = JobManager(settings, runner=fake_runner, capability_provider=lambda **kw: self._available_caps())
        client = TestClient(create_app(settings, manager=mgr, capability_provider=lambda **kw: self._available_caps()))
        pdb = FIXTURE_PDB.read_text()
        real_fp = solver.make_structure_fingerprint(pdb)

        r1 = client.post(
            "/v1/electrostatics/jobs",
            json={"structure": pdb, "structureFingerprint": "sha256:forged-client-hash"},
        )
        self.assertEqual(r1.status_code, 202, r1.text)
        jid = r1.json()["jobId"]
        snap = self._wait(mgr, jid)
        self.assertEqual(snap["structureFingerprint"], real_fp)
        self.assertEqual(snap["grid"]["structureFingerprint"], real_fp)

        expected_ck = compute_cache_key(
            real_fp,
            snap["prepParams"],
            "APBS",
            "3.5.0",
            snap["solverParameters"],
            1,
        )
        self.assertEqual(r1.json()["cacheKey"], expected_ck)

        # Omitting fingerprint or sending the real one deduplicates onto the same job.
        r2 = client.post("/v1/electrostatics/jobs", json={"structure": pdb})
        self.assertEqual(r2.status_code, 200)
        self.assertTrue(r2.json()["cacheHit"])
        self.assertEqual(r2.json()["jobId"], jid)
        self.assertEqual(len(calls), 1)

    def test_strict_lru_evicts_only_oldest_terminal_and_never_active_jobs(self):
        release_a = threading.Event()
        release_b = threading.Event()
        started_a = threading.Event()
        started_b = threading.Event()

        def controlled_runner(structure, prep, sp, **kw):
            tag = sp.pdie
            if tag == 2.0:
                started_a.set()
                release_a.wait(timeout=5)
            elif tag == 3.0:
                started_b.set()
                release_b.wait(timeout=5)
            return _fake_grid(prep, sp, kw["structure_fingerprint"], kw["versions"]), "DX"

        settings = self._settings(max_cached_jobs=1)
        mgr = JobManager(settings, runner=controlled_runner, capability_provider=lambda **kw: self._available_caps())
        pdb = FIXTURE_PDB.read_text()

        # Submit running job A (pdie=2) then running job B (pdie=3) -> both active, none evicted.
        r_a = mgr.submit(_req(pdb, pdie=2.0), versions={"apbs": "3.5.0", "pdb2pqr": "3.8.0"})[1]
        self.assertTrue(started_a.wait(timeout=3))
        r_b = mgr.submit(_req(pdb, pdie=3.0), versions={"apbs": "3.5.0", "pdb2pqr": "3.8.0"})[1]
        self.assertTrue(started_b.wait(timeout=3))
        with mgr._lock:
            self.assertIn(r_a["jobId"], mgr._jobs)
            self.assertIn(r_b["jobId"], mgr._jobs)
            self.assertEqual(mgr._jobs[r_a["jobId"]]["status"], "running")
            self.assertEqual(mgr._jobs[r_b["jobId"]]["status"], "running")
            self.assertEqual(len(mgr._jobs), 2)  # exceeds max_cached_jobs=1, never evicts active jobs

        # A finishes while B is still running: A is kept fetchable, B (active) is never evicted.
        release_a.set()
        self.assertEqual(self._wait(mgr, r_a["jobId"])["status"], "succeeded")
        with mgr._lock:
            self.assertIn(r_a["jobId"], mgr._jobs)
            self.assertIn(r_b["jobId"], mgr._jobs)
            self.assertEqual(mgr._jobs[r_b["jobId"]]["status"], "running")

        # B finishes -> terminal-transition eviction enforces max_cached_jobs=1 among terminal jobs
        # (A finished before B -> A evicted at B completion, B still fetchable, no new submit needed).
        release_b.set()
        self.assertEqual(self._wait(mgr, r_b["jobId"])["status"], "succeeded")
        with mgr._lock:
            self.assertLessEqual(len(mgr._jobs), 1)
            self.assertIn(r_b["jobId"], mgr._jobs)
            self.assertNotIn(r_a["jobId"], mgr._jobs)
        self.assertIsNone(mgr.get(r_a["jobId"]))
        self.assertEqual(mgr.get_values_f32(r_b["jobId"])[0], "ok")

        # A subsequent submission + completion keeps LRU size <= 1 (C newest, B evicted).
        r_c = mgr.submit(_req(pdb, pdie=4.0), versions={"apbs": "3.5.0", "pdb2pqr": "3.8.0"})[1]
        self.assertEqual(self._wait(mgr, r_c["jobId"])["status"], "succeeded")
        with mgr._lock:
            self.assertLessEqual(len(mgr._jobs), 1)
            self.assertIn(r_c["jobId"], mgr._jobs)
            self.assertNotIn(r_a["jobId"], mgr._jobs)
            self.assertNotIn(r_b["jobId"], mgr._jobs)

    def test_on_demand_dx_precision_and_raw_dx_fallback_without_f32(self):
        # Non-integer coordinates/spacings and float32 edge values round-trip bit-exactly.
        special_values = [1.23456789, -3.4028235e38, 1e-38, 0.1, -0.1, 123456.789, -0.000123456789, 7.0]

        def precise_runner(structure, prep, sp, **kw):
            grid = _fake_grid(prep, sp, kw["structure_fingerprint"], kw["versions"])
            grid["origin"] = [-12.34567891234567, 0.125, 3.75]
            grid["spacing"] = [0.8333333333333334, 1.25, 2.5]
            grid["values"] = special_values
            return grid, "RAW DX SHOULD NOT BE RETAINED"

        settings = self._settings()
        mgr = JobManager(settings, runner=precise_runner, capability_provider=lambda **kw: self._available_caps())
        client = TestClient(create_app(settings, manager=mgr, capability_provider=lambda **kw: self._available_caps()))
        pdb = FIXTURE_PDB.read_text()
        r = client.post("/v1/electrostatics/jobs", json={"structure": pdb})
        job_id = r.json()["jobId"]
        self.assertEqual(self._wait(mgr, job_id)["status"], "succeeded")

        rbin = client.get(f"/v1/electrostatics/jobs/{job_id}/values.f32")
        self.assertEqual(rbin.status_code, 200)
        dx1 = client.get(f"/v1/electrostatics/jobs/{job_id}/dx")
        dx2 = client.get(f"/v1/electrostatics/jobs/{job_id}/dx")
        self.assertEqual(dx1.status_code, 200)
        self.assertEqual(dx1.text, dx2.text, "repeated /dx calls are deterministic")
        parsed = parse_dx(dx1.text)
        self.assertEqual(struct.pack("<8f", *parsed["values"]), rbin.content)
        self.assertEqual(parsed["origin"], (-12.34567891234567, 0.125, 3.75))
        self.assertEqual(parsed["spacing"], (0.8333333333333334, 1.25, 2.5))
        self.assertIsNone(mgr._jobs[job_id]["_dx"])
        # Trilinear sampling over the parsed on-demand DX works like any other OpenDX grid.
        mid = parsed["origin"][0] + 0.5 * parsed["spacing"][0]
        self.assertTrue(math.isfinite(trilinear_interpolate(parsed, mid, parsed["origin"][1], parsed["origin"][2], outside="clamp")))

        # Fallback: when a runner produces no list/tuple values, raw DX is kept so /dx still works.
        raw_dx = make_dx_text(dims=(2, 2, 2))

        def no_f32_runner(structure, prep, sp, **kw):
            grid = _fake_grid(prep, sp, kw["structure_fingerprint"], kw["versions"])
            grid["values"] = None
            return grid, raw_dx

        mgr2 = JobManager(self._settings(), runner=no_f32_runner, capability_provider=lambda **kw: self._available_caps())
        client2 = TestClient(create_app(self._settings(), manager=mgr2, capability_provider=lambda **kw: self._available_caps()))
        r2 = client2.post("/v1/electrostatics/jobs", json={"structure": pdb})
        jid2 = r2.json()["jobId"]
        self.assertEqual(self._wait(mgr2, jid2)["status"], "succeeded")
        self.assertEqual(client2.get(f"/v1/electrostatics/jobs/{jid2}/dx").text, raw_dx)
        self.assertEqual(client2.get(f"/v1/electrostatics/jobs/{jid2}/values.f32").status_code, 409)

    def test_byte_budget_evicts_oldest_terminal_never_active_and_respects_env_and_limits(self):
        # Defaults and env overrides.
        default_settings = ServiceSettings()
        self.assertEqual(default_settings.max_cache_bytes, 256 * 1024 * 1024)
        with patch.dict(os.environ, {"ES_MAX_CACHE_BYTES": "10485760", "ES_MAX_CACHED_JOBS": "7"}):
            env_settings = ServiceSettings.from_env()
        self.assertEqual(env_settings.max_cache_bytes, 10 * 1024 * 1024)
        self.assertEqual(env_settings.max_cached_jobs, 7)
        limits = default_settings.public_limits()
        self.assertEqual(limits["maxCacheBytes"], 256 * 1024 * 1024)
        self.assertEqual(limits["maxCachedJobs"], 32)

        # 8 float32 values = 32 payload bytes per succeeded job; budget = 48 bytes (1.5 jobs).
        settings = self._settings(max_cached_jobs=32, max_cache_bytes=48)
        mgr = JobManager(
            settings,
            runner=lambda structure, prep, sp, **kw: (
                _fake_grid(prep, sp, kw["structure_fingerprint"], kw["versions"]),
                "DX",
            ),
            capability_provider=lambda **kw: self._available_caps(),
        )
        pdb = FIXTURE_PDB.read_text()
        j1 = mgr.submit(_req(pdb, pdie=1.0))[1]["jobId"]
        self.assertEqual(self._wait(mgr, j1)["status"], "succeeded")
        with mgr._lock:
            self.assertEqual(mgr._cached_payload_bytes_locked(), 32)
            self.assertIn(j1, mgr._jobs)
        j2 = mgr.submit(_req(pdb, pdie=2.0))[1]["jobId"]
        self.assertEqual(self._wait(mgr, j2)["status"], "succeeded")
        # J2's completion itself re-enforces the 48-byte budget (64 > 48): oldest J1 evicted
        # immediately under the completion lock, without waiting for a J3 admission.
        with mgr._lock:
            self.assertEqual(mgr._cached_payload_bytes_locked(), 32)
            self.assertNotIn(j1, mgr._jobs)
            self.assertIn(j2, mgr._jobs)

        # Admitting J3 and completing J3 evicts J2 (oldest over-budget terminal) and retains J3.
        j3 = mgr.submit(_req(pdb, pdie=3.0))[1]["jobId"]
        self.assertEqual(self._wait(mgr, j3)["status"], "succeeded")
        with mgr._lock:
            self.assertLessEqual(mgr._cached_payload_bytes_locked(), 48)
            self.assertNotIn(j1, mgr._jobs)
            self.assertNotIn(j2, mgr._jobs)
            self.assertIn(j3, mgr._jobs)
            mgr._evict_locked()
            self.assertLessEqual(mgr._cached_payload_bytes_locked(), 48)
            self.assertIn(j3, mgr._jobs)  # newest terminal job survives

        self.assertIsNone(mgr.get(j1))
        app = create_app(settings, manager=mgr, capability_provider=lambda **kw: self._available_caps())
        client = TestClient(app)
        self.assertEqual(client.get(f"/v1/electrostatics/jobs/{j1}/values.f32").status_code, 404)
        self.assertEqual(client.get(f"/v1/electrostatics/jobs/{j1}/dx").status_code, 404)

        # Active (running) jobs are never evicted by byte pressure, and a job's own
        # completion never evicts itself before the caller can fetch its result
        # (older sibling terminal jobs ARE evicted on that completion).
        release_active = threading.Event()
        active_started = threading.Event()
        big_values = [float(i) for i in range(32)]  # 128 f32 bytes per job

        def controlled_runner(structure, prep, sp, **kw):
            grid = _fake_grid(prep, sp, kw["structure_fingerprint"], kw["versions"])
            grid["values"] = [v + sp.pdie for v in big_values]
            if sp.pdie == 10.0:
                active_started.set()
                release_active.wait(timeout=5)
            return grid, "DX TEXT " + ("x" * 500)

        tiny = self._settings(max_cached_jobs=32, max_cache_bytes=64)  # fits 0 of 128B jobs on eviction
        mgr_active = JobManager(tiny, runner=controlled_runner, capability_provider=lambda **kw: self._available_caps())
        ra = mgr_active.submit(_req(pdb, pdie=10.0))[1]["jobId"]
        self.assertTrue(active_started.wait(timeout=3))
        rb = mgr_active.submit(_req(pdb, pdie=11.0))[1]["jobId"]
        self.assertEqual(self._wait(mgr_active, rb)["status"], "succeeded")

        # rb's 128B payload exceeds the 64B byte cap, yet A (still running) is untouched
        # and rb itself was not self-evicted on completion so its caller can fetch it.
        with mgr_active._lock:
            self.assertIn(ra, mgr_active._jobs)
            self.assertEqual(mgr_active._jobs[ra]["status"], "running")
            self.assertIn(rb, mgr_active._jobs)
            self.assertEqual(mgr_active._job_payload_bytes(mgr_active._jobs[rb]), 128)

        # A new admission evicts rb (oldest over-budget terminal) while sparing running A.
        rc = mgr_active.submit(_req(pdb, pdie=12.0))[1]["jobId"]
        self.assertEqual(self._wait(mgr_active, rc)["status"], "succeeded")
        with mgr_active._lock:
            self.assertIn(ra, mgr_active._jobs)
            self.assertIn(rc, mgr_active._jobs)
            self.assertNotIn(rb, mgr_active._jobs)

        release_active.set()
        self.assertEqual(self._wait(mgr_active, ra)["status"], "succeeded")
        # A finished last -> A's completion evicts older terminal rc (over 64B budget) while
        # keeping A itself fetchable immediately after completion.
        self.assertIsNone(mgr_active.get(rc))
        self.assertIsNotNone(mgr_active.get(ra))
        expected_ra = [v + 10.0 for v in big_values]
        self.assertEqual(mgr_active.get_values_f32(ra), ("ok", struct.pack("<32f", *expected_ra)))

    def test_concurrent_running_jobs_completion_reenforces_byte_budget(self):
        # Each succeeded job stores 32 float32 values = 128 payload bytes; budget 300B
        # holds at most 2 jobs (2*128=256 <= 300 < 3*128=384).
        budget = 300
        settings = self._settings(max_cached_jobs=32, max_cache_bytes=budget)

        def payload_for(pdie: float) -> list[float]:
            return [round(pdie * 100.0 + i * 0.5, 3) for i in range(32)]

        def runner(structure, prep, sp, **kw):
            grid = _fake_grid(prep, sp, kw["structure_fingerprint"], kw["versions"])
            grid["values"] = payload_for(sp.pdie)
            return grid, "RAW DX " + ("z" * 1000)

        pdb = FIXTURE_PDB.read_text()

        # Part 1: four concurrent running jobs released sequentially in known order.
        # No further submit() happens after all four are running, so budget enforcement
        # must come from completion-time eviction alone.
        gates = {pdie: threading.Event() for pdie in (1.0, 2.0, 3.0, 4.0)}
        started = {pdie: threading.Event() for pdie in (1.0, 2.0, 3.0, 4.0)}

        def gated_runner(structure, prep, sp, **kw):
            pdie = sp.pdie
            started[pdie].set()
            gates[pdie].wait(timeout=10)
            return runner(structure, prep, sp, **kw)

        mgr_g = JobManager(
            settings,
            runner=gated_runner,
            capability_provider=lambda **kw: self._available_caps(),
        )
        client = TestClient(create_app(settings, manager=mgr_g, capability_provider=lambda **kw: self._available_caps()))
        jids: dict[float, str] = {}
        for pdie in (1.0, 2.0, 3.0, 4.0):
            jids[pdie] = mgr_g.submit(_req(pdb, pdie=pdie))[1]["jobId"]
        for pdie in (1.0, 2.0, 3.0, 4.0):
            self.assertTrue(started[pdie].wait(timeout=5))
        with mgr_g._lock:
            self.assertEqual(len(mgr_g._jobs), 4)
            for j in mgr_g._jobs.values():
                self.assertEqual(j["status"], "running")

        order = [1.0, 2.0, 3.0, 4.0]
        for idx, pdie in enumerate(order):
            gates[pdie].set()
            self.assertEqual(self._wait(mgr_g, jids[pdie])["status"], "succeeded")
            expected_kept = order[max(0, idx - 1): idx + 1]  # newest two finishers
            expected_evicted = order[: max(0, idx - 1)]
            with mgr_g._lock:
                self.assertLessEqual(mgr_g._cached_payload_bytes_locked(), budget)
                self.assertEqual(
                    sum(1 for j in mgr_g._jobs.values() if j["status"] == "succeeded"),
                    len(expected_kept),
                )
            for keep_pdie in expected_kept:
                expected_f32 = struct.pack("<32f", *payload_for(keep_pdie))
                self.assertEqual(mgr_g.get_values_f32(jids[keep_pdie]), ("ok", expected_f32))
                r_keep = client.get(f"/v1/electrostatics/jobs/{jids[keep_pdie]}/values.f32")
                self.assertEqual(r_keep.status_code, 200)
                self.assertEqual(r_keep.content, expected_f32)
            for gone_pdie in expected_evicted:
                self.assertIsNone(mgr_g.get(jids[gone_pdie]))
                self.assertEqual(client.get(f"/v1/electrostatics/jobs/{jids[gone_pdie]}/values.f32").status_code, 404)
                self.assertEqual(client.get(f"/v1/electrostatics/jobs/{jids[gone_pdie]}/dx").status_code, 404)

        # Part 2: six jobs all running concurrently are released simultaneously; once every
        # worker thread exits (after its locked terminal transition + eviction pass), retained
        # bytes are back within budget and retained f32 payloads are exact and uncorrupted.
        release_all = threading.Event()
        all_started_count = [0]
        started_cond = threading.Condition()

        def simultaneous_runner(structure, prep, sp, **kw):
            with started_cond:
                all_started_count[0] += 1
                if all_started_count[0] == 6:
                    started_cond.notify_all()
            release_all.wait(timeout=10)
            return runner(structure, prep, sp, **kw)

        mgr_s = JobManager(
            settings,
            runner=simultaneous_runner,
            capability_provider=lambda **kw: self._available_caps(),
        )
        orig_execute = mgr_s._execute
        remaining = [6]
        done_cond = threading.Condition()

        def tracked_execute(*args, **kwargs):
            try:
                orig_execute(*args, **kwargs)
            finally:
                with done_cond:
                    remaining[0] -= 1
                    if remaining[0] == 0:
                        done_cond.notify_all()

        mgr_s._execute = tracked_execute  # type: ignore[method-assign]
        client_s = TestClient(create_app(settings, manager=mgr_s, capability_provider=lambda **kw: self._available_caps()))
        six_pids = (101.0, 102.0, 103.0, 104.0, 105.0, 106.0)
        six_jids = [mgr_s.submit(_req(pdb, pdie=p))[1]["jobId"] for p in six_pids]
        with started_cond:
            self.assertTrue(started_cond.wait_for(lambda: all_started_count[0] == 6, timeout=5))
        with mgr_s._lock:
            self.assertEqual(len(mgr_s._jobs), 6)  # all six running, none evicted early
            # Sum of imminent payloads (6 * 128 = 768B) far exceeds the 300B byte budget.
        release_all.set()
        with done_cond:
            self.assertTrue(done_cond.wait_for(lambda: remaining[0] == 0, timeout=15))

        expected_bytes_by_job = {
            jid: struct.pack("<32f", *payload_for(p)) for jid, p in zip(six_jids, six_pids)
        }
        with mgr_s._lock:
            retained_ids = [j["jobId"] for j in mgr_s._jobs.values() if j["status"] == "succeeded"]
            retained_bytes = mgr_s._cached_payload_bytes_locked()
            total_jobs = len(mgr_s._jobs)
            for jid in retained_ids:
                self.assertEqual(mgr_s._jobs[jid]["_values_f32"], expected_bytes_by_job[jid])
        # Perform HTTP assertions outside mgr_s._lock (handlers acquire the same lock).
        self.assertLessEqual(retained_bytes, budget)
        self.assertLessEqual(total_jobs, 32)
        self.assertGreaterEqual(len(retained_ids), 1)
        self.assertLessEqual(len(retained_ids), 2)
        for jid in retained_ids:
            r = client_s.get(f"/v1/electrostatics/jobs/{jid}/values.f32")
            self.assertEqual(r.status_code, 200)
            self.assertEqual(r.content, expected_bytes_by_job[jid])

    def test_default_cors_allows_github_pages_origin(self):
        env = {k: v for k, v in os.environ.items() if k != "ES_CORS_ORIGINS"}
        with patch.dict(os.environ, env, clear=True):
            app = create_app(self._settings(), capability_provider=lambda **kw: self._available_caps())
        client = TestClient(app)
        r = client.options(
            "/v1/electrostatics/jobs",
            headers={
                "Origin": "https://2333sky.github.io",
                "Access-Control-Request-Method": "POST",
            },
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers.get("access-control-allow-origin"), "https://2333sky.github.io")

    def test_prep_summary_counts_atoms_dedupes_and_caps_warnings(self):
        dx_text = make_dx_text(dims=(3, 3, 2))
        long_line = "WARNING " + ("x" * 400)

        def fake_run(argv, *, stage, workdir, **kw):
            if stage == "prep":
                with open(os.path.join(workdir, solver.PQR_FILENAME), "w") as fh:
                    for i in range(10):
                        fh.write(f"ATOM  {i+1:5d}  CA  ALA A{i+1:4d}      1.0  2.0  3.0  1.00  0.00           C\n")
                    fh.write("HETATM    1  C1  MK1 A 100      1.0  2.0  3.0  1.00  0.00           C\n")
                with open(os.path.join(workdir, "prep.stdout.log"), "w") as fh:
                    fh.write("INFO normal line without keyword\n")
                    fh.write("WARNING duplicate warning\n")
                    fh.write("warn duplicate warning\n")  # distinct case text -> distinct string, both contain warn
                    fh.write(long_line + "\n")
                    for i in range(15):
                        fh.write(f"UserWarning extra warning number {i}\n")
            else:
                with open(os.path.join(workdir, solver.DX_FILENAME), "w") as fh:
                    fh.write(dx_text)

        structure = FIXTURE_PDB.read_text()
        input_atoms = sum(1 for l in structure.splitlines() if l.startswith("ATOM  ") or l.startswith("HETATM"))
        with patch.object(solver, "run_managed_subprocess", side_effect=fake_run):
            grid, _, _ = solver.run_electrostatics_pipeline(
                structure,
                PrepParamsModel(),
                SolverParamsModel(),
                versions={"apbs": "3.5.0", "pdb2pqr": "3.8.0"},
            )
        summary = grid["provenance"]["prepSummary"]
        self.assertEqual(summary["inputAtomCount"], input_atoms)
        self.assertEqual(summary["pqrAtomCount"], 11)
        # Heavy-atom matching: the 10 CA atoms match input CA by residue identity,
        # while MK1 C1 does not match any input heavy atom (327 - 10 = 317).
        self.assertTrue(summary["atomRetentionVerified"])
        self.assertEqual(summary["inputHeavyAtomCount"], input_atoms)
        self.assertEqual(summary["pqrHeavyAtomCount"], 11)
        self.assertEqual(summary["droppedAtomCount"], input_atoms - 10)
        self.assertEqual(len(summary["warnings"]), 10)
        self.assertEqual(len(set(summary["warnings"])), len(summary["warnings"]))
        for w in summary["warnings"]:
            self.assertIn("warn", w.lower())
            self.assertLessEqual(len(w), 300)
        self.assertTrue(any(len(w) == 300 for w in summary["warnings"]))

        # Extra atoms in PQR (e.g. added hydrogens) without input.pdb cannot be verified.
        with tempfile.TemporaryDirectory() as td:
            with open(os.path.join(td, solver.PQR_FILENAME), "w") as fh:
                for i in range(30):
                    fh.write(f"ATOM  {i+1:5d}  H   ALA A{i+1:4d}      1.0  2.0  3.0  1.00  0.00           H\n")
            s2 = solver.collect_prep_summary(td, 10)
        self.assertIsNone(s2["droppedAtomCount"])
        self.assertFalse(s2["atomRetentionVerified"])
        self.assertEqual(s2["pqrAtomCount"], 30)
        self.assertEqual(s2["pqrHeavyAtomCount"], 0)

    def test_prep_summary_api_heavy_atom_matching_cases(self):
        dx_text = make_dx_text(dims=(3, 3, 2))
        fixture_lines = [
            l for l in FIXTURE_PDB.read_text().splitlines()
            if l.startswith("ATOM  ") or l.startswith("HETATM")
        ]

        def fmt_pdb(serial, name, resn, chain, resseq, x, y, z, elem):
            aname = f" {name:<3s}" if len(name) < 4 else f"{name:<4s}"
            return (
                f"ATOM  {serial:5d} {aname} {resn:>3s} {chain or ' '}{int(resseq):4d}    "
                f"{x:8.3f}{y:8.3f}{z:8.3f}  1.00  0.00          {elem:>2s}  "
            )

        def pqr_from_pdb_line(line, *, with_chain=True, name_override=None, resn_override=None):
            name = name_override or line[12:16].strip()
            resn = resn_override or line[17:20].strip()
            chain = line[21].strip()
            resseq = int(line[22:26])
            x, y, z = float(line[30:38]), float(line[38:46]), float(line[46:54])
            if with_chain:
                return (
                    f"ATOM      1 {name:>4s} {resn:>3s} {chain or ' '}{resseq:4d}    "
                    f"{x:8.3f}{y:8.3f}{z:8.3f}  0.0000 1.700"
                )
            return f"ATOM 1 {name} {resn} {resseq} {x:.3f} {y:.3f} {z:.3f} 0.0000 1.700"

        def h_line(idx, resseq=1):
            return f"ATOM {9000+idx} H{idx} ALA {resseq} {1.0+idx*0.1:.3f} 2.000 3.000 -0.1 1.1"

        # Case 1: drop one heavy atom (first CB) + add 20 hydrogens -> verified, dropped=1.
        cb_idx = next(i for i, l in enumerate(fixture_lines) if l[12:16].strip() == "CB")
        case1_pqr = [
            pqr_from_pdb_line(l) for i, l in enumerate(fixture_lines) if i != cb_idx
        ] + [h_line(i) for i in range(20)]

        # Case 2: only add hydrogens (chain-less whitespace PQR) -> verified, dropped=0.
        case2_pqr = [pqr_from_pdb_line(l, with_chain=False) for l in fixture_lines] + [
            h_line(i) for i in range(20)
        ]

        # Case 3: renames HIS->HID (protonation state) and OT1/OT2 -> O/OXT.
        his_names = ["N", "CA", "C", "O", "CB", "CG", "ND1", "CD2", "CE1", "NE2"]
        case3_input_lines = []
        replaced_res1 = False
        for l in fixture_lines:
            if int(l[22:26]) == 1:
                if not replaced_res1:
                    for j, an in enumerate(his_names):
                        case3_input_lines.append(
                            fmt_pdb(j + 1, an, "HIS", "A", 1, 16.0 + j * 0.4, 14.0, 3.5, an[0])
                        )
                    replaced_res1 = True
                continue
            if int(l[22:26]) == 46 and l[12:16].strip() in ("O", "OXT"):
                new_name = "OT1" if l[12:16].strip() == "O" else "OT2"
                l = fmt_pdb(
                    int(l[6:11]), new_name, l[17:20].strip(), l[21].strip(), 46,
                    float(l[30:38]), float(l[38:46]), float(l[46:54]), "O",
                )
            case3_input_lines.append(l)
        case3_pqr = []
        for l in case3_input_lines:
            if int(l[22:26]) == 1:
                case3_pqr.append(pqr_from_pdb_line(l, resn_override="HID"))
            elif int(l[22:26]) == 46 and l[12:16].strip() == "OT1":
                case3_pqr.append(pqr_from_pdb_line(l, name_override="O"))
            elif int(l[22:26]) == 46 and l[12:16].strip() == "OT2":
                case3_pqr.append(pqr_from_pdb_line(l, name_override="OXT"))
            else:
                case3_pqr.append(pqr_from_pdb_line(l))

        # Case 4a: PQR has only hydrogens -> cannot verify heavy-atom retention.
        case4a_pqr = [h_line(i) for i in range(25)]
        # Case 4b: PQR heavy names do not correspond to input names -> cannot verify.
        case4b_pqr = []
        for idx, l in enumerate(fixture_lines):
            if l[12:16].strip().startswith("H"):
                continue
            fake_name = f"Q{idx % 50 + 1}"
            x, y, z = float(l[30:38]), float(l[38:46]), float(l[46:54])
            case4b_pqr.append(
                f"ATOM {idx+1} {fake_name} {l[17:20].strip()} {int(l[22:26])} {x:.3f} {y:.3f} {z:.3f} 0.0 1.7"
            )

        base_structure = FIXTURE_PDB.read_text()
        case3_structure = "\n".join(case3_input_lines) + "\nEND\n"
        scenarios = [
            ("drop-heavy-add-h", base_structure, case1_pqr, True, 1, 326),
            ("add-h-only", base_structure, case2_pqr, True, 0, 327),
            ("rename-his-ot", case3_structure, case3_pqr, True, 0, None),
            ("all-h-unverifiable", base_structure, case4a_pqr, False, None, 0),
            ("mismatch-names", base_structure, case4b_pqr, False, None, None),
        ]

        for label, structure_text, pqr_lines, exp_verified, exp_dropped, exp_pqr_heavy in scenarios:
            with self.subTest(case=label):
                def fake_run(argv, *, stage, workdir, _pqr=pqr_lines, **kw):
                    if stage == "prep":
                        with open(os.path.join(workdir, solver.PQR_FILENAME), "w") as fh:
                            fh.write("\n".join(_pqr) + "\n")
                    else:
                        with open(os.path.join(workdir, solver.DX_FILENAME), "w") as fh:
                            fh.write(dx_text)

                settings = self._settings()
                mgr = JobManager(
                    settings,
                    runner=solver.run_electrostatics_pipeline,
                    capability_provider=lambda **kw: self._available_caps(),
                )
                app = create_app(
                    settings,
                    manager=mgr,
                    capability_provider=lambda **kw: self._available_caps(),
                )
                client = TestClient(app)
                with patch.object(solver, "run_managed_subprocess", side_effect=fake_run):
                    r = client.post("/v1/electrostatics/jobs", json={"structure": structure_text})
                    self.assertEqual(r.status_code, 202, r.text)
                    job_id = r.json()["jobId"]
                    snap = self._wait(mgr, job_id)
                    self.assertEqual(snap["status"], "succeeded", snap)

                api_snap = client.get(f"/v1/electrostatics/jobs/{job_id}")
                self.assertEqual(api_snap.status_code, 200, api_snap.text)
                body = api_snap.json()
                self.assertEqual(body["status"], "succeeded", body)
                ps = body["grid"]["provenance"]["prepSummary"]
                self.assertEqual(ps["atomRetentionVerified"], exp_verified)
                self.assertEqual(ps["droppedAtomCount"], exp_dropped)
                if exp_pqr_heavy is not None:
                    self.assertEqual(ps["pqrHeavyAtomCount"], exp_pqr_heavy)
                self.assertIsInstance(ps["inputHeavyAtomCount"], int)
                self.assertIsInstance(ps["pqrAtomCount"], int)

    @staticmethod
    def _wait(mgr: JobManager, job_id: str, timeout: float = 5.0) -> dict:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            snap = mgr.get(job_id)
            assert snap is not None
            if snap["status"] in JobManager.TERMINAL:
                return snap
            time.sleep(0.01)
        return mgr.get(job_id)  # type: ignore[return-value]


def _fmt_pdb_rec(record, serial, name, resn, chain, resseq, icode, x, y, z, elem):
    return (
        f"{record:<6}{serial:5d} {name:<4s} {resn:>3s} {chain or ' '}{int(resseq):4d}{icode:1s}   "
        f"{x:8.3f}{y:8.3f}{z:8.3f}  1.00 20.00          {elem:>2s}  "
    )


class StructureReportTests(unittest.TestCase):
    @staticmethod
    def _available_caps():
        return {
            "available": True, "missing": [], "reasons": [],
            "versions": {"apbs": "3.5.0", "pdb2pqr": "3.8.0"},
            "limits": {},
        }

    def _synthetic_inputs(self):
        rows = [
            # HIS 5 renamed to HIE in PQR (resName rename, same atom names)
            _fmt_pdb_rec("ATOM", 1, "N", "HIS", "A", 5, "", 1, 1, 1, "N"),
            _fmt_pdb_rec("ATOM", 2, "CA", "HIS", "A", 5, "", 2, 1, 1, "C"),
            # PHE 6: CZ lost heavy atom; HA hydrogen and extra heavy CG added in PQR
            _fmt_pdb_rec("ATOM", 3, "N", "PHE", "A", 6, "", 4, 1, 1, "N"),
            _fmt_pdb_rec("ATOM", 4, "CA", "PHE", "A", 6, "", 5, 1, 1, "C"),
            _fmt_pdb_rec("ATOM", 5, "CZ", "PHE", "A", 6, "", 6, 1, 1, "C"),
            # GLY 7 with OT1 alias-renamed to O in PQR, plus H renamed HN
            _fmt_pdb_rec("ATOM", 6, "N", "GLY", "A", 7, "", 7, 1, 1, "N"),
            _fmt_pdb_rec("ATOM", 7, "OT1", "GLY", "A", 7, "", 8, 1, 1, "O"),
            _fmt_pdb_rec("ATOM", 8, "H", "GLY", "A", 7, "", 8, 2, 1, "H"),
            # Insertion-code residue 20B: PQR drops iCode -> must bridge to iCode 'B'
            _fmt_pdb_rec("ATOM", 9, "N", "ALA", "B", 20, "B", 10, 1, 1, "N"),
            _fmt_pdb_rec("ATOM", 10, "CA", "ALA", "B", 20, "B", 11, 1, 1, "C"),
            # Distinct base residue 20 (no iCode) must stay distinct from 20B
            _fmt_pdb_rec("ATOM", 11, "N", "SER", "B", 20, "", 20, 1, 1, "N"),
            # Ligand LIG on insertion-coded residue 30A (partial atom retention -> unknown)
            _fmt_pdb_rec("HETATM", 12, "C1", "LIG", "C", 30, "A", 30, 1, 1, "C"),
            _fmt_pdb_rec("HETATM", 13, "O1", "LIG", "C", 30, "A", 31, 1, 1, "O"),
            # Metal ZN retained, cofactor NAD dropped
            _fmt_pdb_rec("HETATM", 14, "ZN", "ZN", "D", 1, "", 40, 1, 1, "ZN"),
            _fmt_pdb_rec("HETATM", 15, "N1", "NAD", "D", 2, "", 45, 1, 1, "N"),
            # Water HOH dropped (not listed in unverified; O counted in unmatched heavy)
            _fmt_pdb_rec("HETATM", 16, "O", "HOH", "E", 1, "", 50, 1, 1, "O"),
        ]
        input_pdb = "\n".join(rows) + "\nEND\n"
        pqr_lines = [
            "ATOM 1 N HIE A 5 1.0 1.0 1.0 0.1 1.6",
            "ATOM 2 CA HIE A 5 2.0 1.0 1.0 0.2 1.7",
            "ATOM 3 N PHE A 6 4.0 1.0 1.0 -0.1 1.6",
            "ATOM 4 CA PHE A 6 5.0 1.0 1.0 0.1 1.7",
            "ATOM 5 CG PHE A 6 5.5 1.2 1.0 0.0 1.7",  # extra heavy not in input -> added heavy
            "ATOM 6 HA PHE A 6 5.1 2.2 1.0 0.1 1.1",  # added hydrogen
            "ATOM 7 N GLY A 7 7.0 1.0 1.0 -0.1 1.6",
            "ATOM 8 O GLY A 7 8.0 1.0 1.0 -0.5 1.5",   # OT1 -> O alias rename
            "ATOM 9 HN GLY A 7 8.0 2.0 1.0 0.2 1.0",  # H -> HN alias rename
            # B 20 chain-resSeq matches both 20B and 20 -> ambiguous iCode for N; use CA bridged? No:
            # Input loose group (B,20) has TWO iCodes ('B' and ''), so Pass 2 skips bridging.
            # Pass 1 matched PQR iCode '' to input (B,20,'') N! CA stays unmatched for 20 and 20B.
            "ATOM 10 N SER B 20 20.0 1.0 1.0 -0.1 1.6",
            # ZN metal retained
            "HETATM 11 ZN ZN D 1 40.0 1.0 1.0 2.0 1.1",
            # LIG partial: C1 retained, O1 dropped (use HETATM so metal guard unaffected)
            "HETATM 12 C1 LIG C 30 30.0 1.0 1.0 0.1 1.7",
        ]
        return input_pdb, "\n".join(pqr_lines) + "\n"

    def test_pure_diff_all_four_lists_icode_and_unverified(self):
        from report import build_structure_report

        input_pdb, pqr_text = self._synthetic_inputs()
        prep = PrepParamsModel(forcefield="AMBER", ph=6.5, drop_water=True).to_canonical()
        sp = SolverParamsModel(dime=(11, 11, 11), pdie=4.0, sdie=80.0)
        solver_params = sp.to_canonical_box({"fglen": (50.0, 50.0, 50.0), "cglen": (80.0, 80.0, 80.0)})
        sha = hashlib.sha256(input_pdb.encode("utf-8")).hexdigest()
        rep = build_structure_report(
            input_pdb=input_pdb,
            pqr_text=pqr_text,
            pdb2pqr_version="3.8.0",
            apbs_version="3.5.0",
            pdb2pqr_argv=["pdb2pqr", "input.pdb", "protein.pqr", "--ff", "AMBER"],
            apbs_argv=["apbs", "calculation.in"],
            prep_params=prep,
            solver_params=solver_params,
            origin=[1.0, 2.0, 3.0],
            spacing=[0.5, 0.6, 0.7],
            dimensions=[3, 3, 2],
            values_order=solver.VALUES_ORDER,
            input_sha256=sha,
            dx_sha256="d" * 64,
            dx_units_header="kT/e",
            warnings=["Warning: duplicate check", "Warning: duplicate check"],
        )
        self.assertEqual(rep["reportVersion"], 1)
        self.assertEqual(rep["sourceKind"], "solver")
        self.assertEqual(rep["input"]["sha256"], sha)
        self.assertEqual(rep["input"]["atomCount"], 16)
        self.assertEqual(rep["input"]["heavyAtomCount"], 15)  # 1 explicit H atom
        self.assertEqual(rep["input"]["hydrogenCount"], 1)
        self.assertEqual(rep["tools"]["pdb2pqr"]["version"], "3.8.0")
        self.assertEqual(rep["tools"]["apbs"]["version"], "3.5.0")
        self.assertEqual(rep["tools"]["apbs"]["argv"], ["apbs", "calculation.in"])
        self.assertEqual(rep["parameters"]["prep"], prep)
        self.assertEqual(rep["parameters"]["solver"], solver_params)
        for bad in ("palette", "domain", "opacity", "paletteId"):
            self.assertNotIn(bad, rep["parameters"]["prep"])
            self.assertNotIn(bad, rep["parameters"]["solver"])
        self.assertEqual(rep["units"]["length"], "angstrom")
        self.assertEqual(rep["units"]["potential"], "kT/e")
        self.assertAlmostEqual(rep["units"]["bohrToAngstrom"], BOHR_TO_ANGSTROM, places=12)
        self.assertEqual(rep["grid"]["origin"], [1.0, 2.0, 3.0])
        self.assertEqual(rep["grid"]["spacing"], [0.5, 0.6, 0.7])
        self.assertEqual(rep["grid"]["dimensions"], [3, 3, 2])
        self.assertEqual(rep["grid"]["voxelCount"], 18)
        self.assertEqual(rep["grid"]["dtype"], "float32")
        self.assertEqual(rep["grid"]["byteOrder"], "little")
        self.assertEqual(rep["grid"]["valuesOrder"], solver.VALUES_ORDER)
        self.assertEqual(rep["warnings"], ["Warning: duplicate check"])

        diff = rep["diff"]
        # Renamed: HIS5->HIE5 (N, CA) + OT1->O + H->HN = 4 entries.
        self.assertEqual(diff["renamedTotal"], 4)
        self.assertFalse(diff["renamedTruncated"])
        pairs = {(r["fromAtomName"], r["toAtomName"], r["fromResName"], r["toResName"]) for r in diff["renamed"]}
        self.assertIn(("N", "N", "HIS", "HIE"), pairs)
        self.assertIn(("OT1", "O", "GLY", "GLY"), pairs)
        self.assertIn(("H", "HN", "GLY", "GLY"), pairs)

        unmatched_keys = {(u["chain"], u["resSeq"], u["iCode"], u["atomName"]) for u in diff["unmatched"]}
        # Genuine heavy loss CZ, water O, NAD N1, LIG O1, plus ambiguous 20B N/CA and 20 CA.
        self.assertIn(("A", 6, "", "CZ"), unmatched_keys)
        self.assertIn(("E", 1, "", "O"), unmatched_keys)
        self.assertIn(("D", 2, "", "N1"), unmatched_keys)
        self.assertIn(("C", 30, "A", "O1"), unmatched_keys)
        self.assertIn(("B", 20, "B", "N"), unmatched_keys)
        self.assertIn(("B", 20, "B", "CA"), unmatched_keys)
        self.assertNotIn(("B", 20, "", "N"), unmatched_keys)  # exact iCode '' match kept
        # Renamed atoms are NOT double-counted in unmatched or added.
        self.assertNotIn(("A", 7, "", "OT1"), unmatched_keys)
        self.assertFalse(diff["unmatchedTruncated"])
        self.assertEqual(diff["unmatchedTotal"], len(diff["unmatched"]))

        self.assertEqual(diff["addedHydrogenCount"], 1)
        self.assertEqual(diff["addedHeavyCount"], 1)
        self.assertEqual(diff["addedTotal"], 2)
        added_names = {(a["resName"], a["atomName"], a["isHydrogen"]) for a in diff["added"]}
        self.assertIn(("PHE", "HA", True), added_names)
        self.assertIn(("PHE", "CG", False), added_names)

        # Prepared summary uncapped exact counts.
        self.assertEqual(rep["prepared"]["addedHydrogenCount"], 1)
        unmatched_heavy = sum(1 for u in diff["unmatched"] if u["atomClass"] == "heavy")
        self.assertEqual(rep["prepared"]["droppedHeavyAtomCount"], unmatched_heavy)
        self.assertEqual(rep["prepared"]["unmatchedHeavyCount"], unmatched_heavy)

        # Unverified ligand / cofactor / metal with exact class, iCode and outcome.
        uv = {(u["resName"], u["componentClass"]): u for u in diff["unverified"]}
        self.assertEqual(len(diff["unverified"]), diff["unverifiedTotal"])
        self.assertEqual(diff["unverifiedTotal"], 3)
        self.assertEqual(uv[("ZN", "metal")]["outcome"], "retained")
        self.assertEqual(uv[("NAD", "cofactor")]["outcome"], "dropped")
        self.assertEqual(uv[("LIG", "ligand")]["outcome"], "unknown")
        self.assertEqual(uv[("LIG", "ligand")]["iCode"], "A")
        self.assertEqual(uv[("LIG", "ligand")]["resSeq"], 30)
        for u in diff["unverified"]:
            self.assertEqual(u["status"], "unverified")
            self.assertIn("not verify", u["reason"])
        self.assertFalse(any(u["resName"] == "HOH" for u in diff["unverified"]))

    def test_icode_single_residue_bridged_and_truncation_capped(self):
        from report import build_structure_report, MAX_DIFF_ENTRIES

        # Single 10A insertion-code residue in input, PQR drops iCode -> bridged, iCode preserved.
        input_pdb = "\n".join([
            _fmt_pdb_rec("ATOM", 1, "N", "ALA", "A", 10, "A", 0, 0, 0, "N"),
            _fmt_pdb_rec("ATOM", 2, "CA", "ALA", "A", 10, "A", 1, 0, 0, "C"),
        ]) + "\n"
        pqr_text = "ATOM 1 N ALA 10 0.0 0.0 0.0 0.1 1.6\nATOM 2 CA ALA 10 1.0 0.0 0.0 0.2 1.7\n"
        rep = build_structure_report(
            input_pdb=input_pdb, pqr_text=pqr_text, pdb2pqr_version="3.8.0", apbs_version="3.5.0",
            pdb2pqr_argv=[], apbs_argv=[], prep_params={}, solver_params={},
            origin=[0, 0, 0], spacing=[1, 1, 1], dimensions=[2, 2, 2], values_order="test",
        )
        self.assertEqual(rep["diff"]["unmatchedTotal"], 0)
        self.assertEqual(rep["diff"]["addedTotal"], 0)
        self.assertEqual(rep["diff"]["renamedTotal"], 0)

        # Truncation caps list but keeps exact uncapped total.
        big_pdb = "\n".join(
            _fmt_pdb_rec("ATOM", i + 1, f"Q{i}", "LIG", "Z", i + 1, "", i, 0, 0, "C")
            for i in range(MAX_DIFF_ENTRIES + 50)
        ) + "\n"
        rep2 = build_structure_report(
            input_pdb=big_pdb, pqr_text="", pdb2pqr_version="3.8.0", apbs_version="3.5.0",
            pdb2pqr_argv=[], apbs_argv=[], prep_params={}, solver_params={},
            origin=[0, 0, 0], spacing=[1, 1, 1], dimensions=[2, 2, 2], values_order="test",
        )
        self.assertEqual(rep2["diff"]["unmatchedTotal"], MAX_DIFF_ENTRIES + 50)
        self.assertEqual(len(rep2["diff"]["unmatched"]), MAX_DIFF_ENTRIES)
        self.assertTrue(rep2["diff"]["unmatchedTruncated"])

    def test_server_report_values_f32_dx_and_cache_hit_preserved(self):
        from report import build_structure_report  # noqa: F401

        input_pdb, pqr_text = self._synthetic_inputs()
        dx_text = make_dx_text(dims=(3, 3, 2), units="kT/e")
        call_count = {"n": 0}

        def fake_run(argv, *, stage, workdir, **kw):
            if stage == "prep":
                call_count["n"] += 1
                with open(os.path.join(workdir, solver.PQR_FILENAME), "w") as fh:
                    fh.write(pqr_text)
                with open(os.path.join(workdir, "prep.stdout.log"), "w") as fh:
                    fh.write("INFO: prep ok\nWARNING: synthetic test warning from pdb2pqr\n")
            else:
                with open(os.path.join(workdir, solver.DX_FILENAME), "w") as fh:
                    fh.write(dx_text)
                with open(os.path.join(workdir, "solve.stderr.log"), "w") as fh:
                    fh.write("WARNING: synthetic APBS warning line\n")

        settings = ServiceSettings()
        mgr = JobManager(
            settings,
            runner=solver.run_electrostatics_pipeline,
            capability_provider=lambda **kw: self._available_caps(),
        )
        app = create_app(settings, manager=mgr, capability_provider=lambda **kw: self._available_caps())
        client = TestClient(app)
        payload = {
            "structure": input_pdb,
            "prep": {"ph": 7.4, "dropWater": True, "forcefield": "AMBER"},
            "solver": {"dime": [33, 33, 33], "pdie": 3.0, "sdie": 78.5},
        }
        with patch.object(solver, "run_managed_subprocess", side_effect=fake_run):
            r = client.post("/v1/electrostatics/jobs", json=payload)
            self.assertEqual(r.status_code, 202, r.text)
            job_id = r.json()["jobId"]
            deadline = time.monotonic() + 5
            snap = mgr.get(job_id)
            while time.monotonic() < deadline and snap["status"] not in JobManager.TERMINAL:
                time.sleep(0.01)
                snap = mgr.get(job_id)
            self.assertEqual(snap["status"], "succeeded", snap)

            api = client.get(f"/v1/electrostatics/jobs/{job_id}").json()
            rep = api["grid"]["provenance"]["report"]
            self.assertIsNotNone(rep)
            self.assertEqual(api["report"], rep)
            self.assertEqual(rep["reportVersion"], 1)
            self.assertEqual(rep["parameters"]["prep"]["ph"], 7.4)
            self.assertEqual(rep["parameters"]["solver"]["pdie"], 3.0)
            self.assertEqual(rep["parameters"]["solver"]["dime"], [33, 33, 33])
            self.assertNotIn("palette", rep["parameters"]["prep"])
            self.assertEqual(rep["input"]["sha256"], hashlib.sha256(input_pdb.encode("utf-8")).hexdigest())
            self.assertEqual(rep["grid"]["dimensions"], [3, 3, 2])
            self.assertEqual(rep["grid"]["voxelCount"], 18)
            self.assertIn("WARNING: synthetic test warning from pdb2pqr", rep["warnings"])
            self.assertIn("WARNING: synthetic APBS warning line", rep["warnings"])

            # Binary path and DX fallback both work while report lives in job metadata JSON.
            rb = client.get(f"/v1/electrostatics/jobs/{job_id}/values.f32")
            self.assertEqual(rb.status_code, 200)
            self.assertEqual(len(rb.content), 18 * 4)
            self.assertEqual(client.get(f"/v1/electrostatics/jobs/{job_id}").json()["grid"]["provenance"]["report"], rep)
            rdx = client.get(f"/v1/electrostatics/jobs/{job_id}/dx")
            self.assertEqual(rdx.status_code, 200)
            self.assertIn("object 1 class gridpositions", rdx.text)

            # Identical resubmit hits cache and preserves identical report.
            r2 = client.post("/v1/electrostatics/jobs", json=payload)
            self.assertEqual(r2.status_code, 200, r2.text)
            self.assertTrue(r2.json()["cacheHit"])
            self.assertEqual(r2.json()["job"]["grid"]["provenance"]["report"], rep)
            self.assertEqual(r2.json()["job"]["report"], rep)
            self.assertEqual(call_count["n"], 1)

    def test_fixed_sample_fixture_is_valid_and_has_water_loss_setup(self):
        path = Path(__file__).resolve().parent / "fixtures" / "provenance_add_h_and_loss.pdb"
        self.assertTrue(path.is_file())
        text = path.read_text()
        atom_count, _, _ = solver.count_atoms_and_bbox(text)
        self.assertEqual(atom_count, 335)
        waters = [l for l in text.splitlines() if l.startswith("HETATM") and l[17:20].strip() == "HOH"]
        self.assertEqual(len(waters), 8)


if __name__ == "__main__":
    unittest.main()
