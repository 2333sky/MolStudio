"""PDB2PQR + APBS command serialization and subprocess lifecycle management.

Security invariants:
- subprocess.Popen is ALWAYS called with an argument list and shell=False.
- Child processes run in their own session (start_new_session=True) so timeout
  and cancel kill the entire process group (including PDB2PQR's child PROPKA).
- Working directories are TemporaryDirectory contexts (cleaned on every exit
  path: success, solver failure, timeout, cancellation).
- Never fabricates potentials or falls back to Coulomb approximations.
"""
from __future__ import annotations

import hashlib
import math
import os
import re
import signal
import subprocess
import tempfile
import threading
import time
from datetime import datetime, timezone
from typing import Any, Mapping

from cachekey import compute_cache_key
from dxgrid import BOHR_TO_ANGSTROM, grid_statistics, parse_dx
from params import PrepParamsModel, SolverParamsModel
from report import build_structure_report, collect_solver_warnings

PQR_FILENAME = "protein.pqr"
INPUT_FILENAME = "input.pdb"
APBS_IN_FILENAME = "calculation.in"
DX_FILENAME = "pot.dx"

# Salt radii (Angstrom) for monovalent electrolyte (NaCl-like), matching PDB2PQR inputgen.
ION_RADII = {"anion": 1.815, "cation": 1.875}

# Conservative server-side padding (Angstrom) for auto box lengths when not supplied.
AUTO_FG_PADDING = 18.0
AUTO_CG_PADDING = 35.0
MIN_FG_LENGTH = 40.0
VALUES_ORDER = "x-outer, y-middle, z-fastest ((i*ny + j)*nz + k)"


class SolverError(Exception):
    def __init__(self, code: str, stage: str, message: str, stderr_tail: str | None = None):
        super().__init__(message)
        self.code = code
        self.stage = stage
        self.message = message
        self.stderr_tail = stderr_tail

    def to_dict(self) -> dict[str, Any]:
        d: dict[str, Any] = {"code": self.code, "stage": self.stage, "message": self.message}
        if self.stderr_tail:
            d["stderrTail"] = self.stderr_tail
        return d


class SolverTimeoutError(SolverError):
    def __init__(self, stage: str, message: str, stderr_tail: str | None = None):
        super().__init__("timeout", stage, message, stderr_tail)


class SolverCancelledError(SolverError):
    def __init__(self, stage: str, message: str = "job cancelled by user"):
        super().__init__("cancelled", stage, message)


class ProcessRegistry:
    """Tracks live child Popen handles per job key so cancel can kill them promptly."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._procs: dict[str, subprocess.Popen[str]] = {}

    def register(self, key: str, proc: subprocess.Popen[str]) -> None:
        with self._lock:
            self._procs[key] = proc

    def unregister(self, key: str, proc: subprocess.Popen[str]) -> None:
        with self._lock:
            if self._procs.get(key) is proc:
                self._procs.pop(key, None)

    def kill(self, key: str) -> bool:
        with self._lock:
            proc = self._procs.get(key)
        if proc is None:
            return False
        _kill_process_group(proc)
        return True


def _kill_process_group(proc: subprocess.Popen[Any]) -> None:
    try:
        if os.name == "posix":
            try:
                pgid = os.getpgid(proc.pid)
                os.killpg(pgid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
        if proc.poll() is None:
            proc.kill()
    except (ProcessLookupError, PermissionError, OSError):
        pass


def _solver_env() -> dict[str, str]:
    env = dict(os.environ)
    # Deterministic single-threaded OpenMP/BLAS reduces FP non-determinism across runs.
    for var in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS", "NUMEXPR_NUM_THREADS"):
        env[var] = "1"
    return env


def _tail(path: str, max_chars: int = 4000) -> str:
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            data = fh.read()
        return data[-max_chars:]
    except OSError:
        return ""


def run_managed_subprocess(
    argv: list[str],
    *,
    stage: str,
    workdir: str,
    timeout_seconds: float,
    cancel_event: threading.Event | None = None,
    process_registry: ProcessRegistry | None = None,
    process_key: str | None = None,
) -> None:
    if isinstance(argv, str) or not all(isinstance(a, str) for a in argv):
        raise TypeError("subprocess argv must be a list of strings")

    env = _solver_env()
    stdout_path = os.path.join(workdir, f"{stage}.stdout.log")
    stderr_path = os.path.join(workdir, f"{stage}.stderr.log")
    start = time.monotonic()
    deadline = start + timeout_seconds

    with open(stdout_path, "w", encoding="utf-8") as out_fh, open(
        stderr_path, "w", encoding="utf-8"
    ) as err_fh:
        try:
            proc = subprocess.Popen(
                argv,
                shell=False,
                cwd=workdir,
                stdout=out_fh,
                stderr=err_fh,
                start_new_session=(os.name == "posix"),
                env=env,
            )
        except OSError as exc:
            raise SolverError(
                "binary_spawn_failed", stage, f"failed to start {argv[0]}: {exc}"
            ) from exc

        if process_registry is not None and process_key is not None:
            process_registry.register(process_key, proc)

        try:
            while proc.poll() is None:
                if cancel_event is not None and cancel_event.is_set():
                    _kill_process_group(proc)
                    proc.wait()
                    raise SolverCancelledError(stage)
                now = time.monotonic()
                if now > deadline:
                    _kill_process_group(proc)
                    proc.wait()
                    raise SolverTimeoutError(
                        stage,
                        f"{argv[0]} exceeded timeout of {timeout_seconds:g}s (killed process group)",
                        _tail(stderr_path),
                    )
                try:
                    proc.wait(timeout=min(0.05, max(0.005, deadline - now)))
                except subprocess.TimeoutExpired:
                    pass

            rc = proc.returncode
        finally:
            if process_registry is not None and process_key is not None:
                process_registry.unregister(process_key, proc)
            if proc.poll() is None:
                _kill_process_group(proc)
                try:
                    proc.wait(timeout=5)
                except Exception:  # noqa: BLE001
                    pass

    if rc != 0:
        err_tail = _tail(stderr_path)
        out_tail = _tail(stdout_path, 1500)
        combined = (err_tail + ("\n" + out_tail if out_tail else "")).strip()
        raise SolverError(
            "subprocess_failed",
            stage,
            f"{argv[0]} exited with code {rc}" + (f": {combined[-600:]}" if combined else ""),
            combined or None,
        )


def count_atoms_and_bbox(structure_text: str) -> tuple[int, tuple[float, float, float], tuple[float, float, float]]:
    count = 0
    mins = [math.inf, math.inf, math.inf]
    maxs = [-math.inf, -math.inf, -math.inf]
    for line in structure_text.splitlines():
        if line.startswith("ATOM  ") or line.startswith("HETATM"):
            try:
                x, y, z = float(line[30:38]), float(line[38:46]), float(line[46:54])
            except ValueError as exc:
                raise SolverError(
                    "invalid_structure", "input", f"malformed PDB coordinate columns: {line!r}"
                ) from exc
            if not all(math.isfinite(v) for v in (x, y, z)):
                raise SolverError("invalid_structure", "input", "non-finite PDB coordinates")
            count += 1
            for k, v in enumerate((x, y, z)):
                mins[k] = min(mins[k], v)
                maxs[k] = max(maxs[k], v)
    if count == 0:
        raise SolverError("invalid_structure", "input", "structure contains no ATOM/HETATM records")
    return count, (mins[0], mins[1], mins[2]), (maxs[0], maxs[1], maxs[2])


def build_pdb2pqr_argv(
    input_path: str,
    output_pqr_path: str,
    prep: PrepParamsModel,
    *,
    executable: str = "pdb2pqr",
) -> list[str]:
    argv = [
        executable,
        str(input_path),
        str(output_pqr_path),
        "--ff",
        prep.forcefield,
        "--titration-state-method",
        prep.titration_state_method,
        "--with-ph",
        format(float(prep.ph), ".10g"),
        "--log-level",
        "INFO",
    ]
    if prep.drop_water:
        argv.append("--drop-water")
    return argv


def resolve_box_lengths(
    sp: SolverParamsModel,
    bbox_min: tuple[float, float, float],
    bbox_max: tuple[float, float, float],
) -> dict[str, tuple[float, float, float]]:
    span = [max(0.0, bbox_max[k] - bbox_min[k]) for k in range(3)]
    auto_fg = tuple(max(span[k] + 2.0 * AUTO_FG_PADDING, MIN_FG_LENGTH) for k in range(3))
    auto_cg = tuple(max(auto_fg[k], span[k] + 2.0 * AUTO_CG_PADDING) for k in range(3))
    fg = sp.fglen if sp.fglen is not None else auto_fg
    cg = sp.cglen if sp.cglen is not None else auto_cg

    for k in range(3):
        if fg[k] < 1.0 or cg[k] < 1.0:
            raise SolverError("invalid_box", "config", "box lengths must be >= 1 Angstrom")
    box: dict[str, tuple[float, float, float]] = {"fglen": tuple(fg), "cglen": tuple(cg)}
    if sp.method == "mg-manual":
        if sp.spacing is not None:
            box["glen"] = tuple(float(sp.spacing[k]) * (sp.dime[k] - 1) for k in range(3))
        else:
            box["glen"] = tuple(sp.glen) if sp.glen is not None else tuple(fg)
    return box


def _fmt(value: float) -> str:
    v = float(value)
    if not math.isfinite(v):
        raise SolverError("invalid_param", "config", "refusing to serialize non-finite parameter")
    return format(v, ".10g")


def render_apbs_input(
    pqr_filename: str,
    sp: SolverParamsModel,
    resolved_box: Mapping[str, tuple[float, float, float]],
) -> str:
    if pqr_filename != PQR_FILENAME:
        raise ValueError(f"pqr_filename must be fixed safe basename {PQR_FILENAME!r}")
    nx, ny, nz = sp.dime
    lines = [
        "read",
        f"    mol pqr {pqr_filename}",
        "end",
        "elec",
        f"    {sp.method}",
        f"    dime {nx} {ny} {nz}",
    ]
    if sp.method == "mg-auto":
        fg = resolved_box["fglen"]
        cg = resolved_box["cglen"]
        lines += [
            f"    cglen {_fmt(cg[0])} {_fmt(cg[1])} {_fmt(cg[2])}",
            f"    fglen {_fmt(fg[0])} {_fmt(fg[1])} {_fmt(fg[2])}",
            "    cgcent mol 1",
            "    fgcent mol 1",
        ]
    else:
        if sp.spacing is not None:
            s = sp.spacing
            lines.append(f"    grid {_fmt(s[0])} {_fmt(s[1])} {_fmt(s[2])}")
        else:
            gl = resolved_box["glen"]
            lines.append(f"    glen {_fmt(gl[0])} {_fmt(gl[1])} {_fmt(gl[2])}")
        lines.append("    gcent mol 1")

    lines += [
        "    mol 1",
        "    lpbe",
        f"    bcfl {sp.bcfl}",
        f"    pdie {_fmt(sp.pdie)}",
        f"    sdie {_fmt(sp.sdie)}",
        "    srfm smol",
        "    chgm spl2",
        "    sdens 0.1",
        f"    srad {_fmt(sp.srad)}",
        "    swin 0.3",
        f"    temp {_fmt(sp.temperature)}",
    ]
    if sp.ionic_strength > 0.0:
        c = _fmt(sp.ionic_strength)
        lines += [
            f"    ion charge -1.0 conc {c} radius {_fmt(ION_RADII['anion'])}",
            f"    ion charge 1.0 conc {c} radius {_fmt(ION_RADII['cation'])}",
        ]
    lines += [
        "    calcenergy total",
        "    calcforce no",
        f"    write pot dx {DX_FILENAME[:-3]}",
        "end",
        "quit",
        "",
    ]
    return "\n".join(lines)


_ATOM_NAME_RE = re.compile(r"\s*\S+\s*")
_RESSEQ_INT_RE = re.compile(r"^-?\d+$")
_RESSEQ_ICODE_RE = re.compile(r"^(-?\d+)([A-Za-z]?)$")
_HEAVY_ALIAS = {
    "OT1": "O",
    "O1": "O",
    "O": "O",
    "OT2": "OXT",
    "O2": "OXT",
    "OXT": "OXT",
}


def _parse_finite_float(tok: str) -> float | None:
    try:
        val = float(tok)
    except (TypeError, ValueError):
        return None
    return val if math.isfinite(val) else None


def _clean_atom_name(raw: str) -> str:
    cleaned = raw.strip().strip("'\"").upper()
    return re.sub(r"^\d+", "", cleaned)


def _canonical_heavy_name(raw: str) -> str:
    clean = _clean_atom_name(raw)
    return _HEAVY_ALIAS.get(clean, clean)


def _parse_atom_record_for_matching(line: str) -> tuple[tuple[str, int, str], str, bool] | None:
    """Parse (residue_key, canonical_atom_name, is_hydrogen) or None for non-atom lines.

    Residue identity is (chain, resSeq, icode) — deliberately excluding resname so
    protonation renames like HIS->HID still match. Handles both fixed-column PDB
    and whitespace-delimited PQR (with or without chain id, with charge/radius).
    """
    parts = line.split()
    if not parts or parts[0] not in ("ATOM", "HETATM") or len(parts) < 6:
        return None

    elem_col = line[76:78].strip().upper() if len(line) >= 78 else ""
    clean_name = _clean_atom_name(parts[2])
    is_hydrogen = elem_col in ("H", "D") or clean_name.startswith("H") or clean_name.startswith("D")

    # 1) Strict fixed-column PDB layout cross-checked against whitespace tokens.
    if len(line) >= 54:
        raw_name = line[12:16]
        resn_f = line[17:20].strip()
        chain_f = line[21].strip()
        resseq_f = line[22:26].strip()
        icode_f = line[26].strip()
        x_s, y_s, z_s = line[30:38], line[38:46], line[46:54]
        x_f = _parse_finite_float(x_s)
        y_f = _parse_finite_float(y_s)
        z_f = _parse_finite_float(z_s)
        if (
            _ATOM_NAME_RE.fullmatch(raw_name)
            and resn_f
            and _RESSEQ_INT_RE.fullmatch(resseq_f)
            and x_f is not None
            and y_f is not None
            and z_f is not None
        ):
            fixed_xyz = (round(x_f, 3), round(y_f, 3), round(z_f, 3))
            for start in (6, 5, 7):
                if start + 3 <= len(parts):
                    toks = parts[start : start + 3]
                    vals = [_parse_finite_float(t) for t in toks]
                    if all(v is not None for v in vals):
                        if tuple(round(v, 3) for v in vals if v is not None) == fixed_xyz:
                            name_f = _clean_atom_name(raw_name)
                            is_h_f = elem_col in ("H", "D") or name_f.startswith("H") or name_f.startswith("D")
                            return (
                                (chain_f, int(resseq_f), icode_f.upper()),
                                _canonical_heavy_name(name_f),
                                is_h_f,
                            )
            # Also accept pure fixed-column lines with quoted/internal-space atom names.
            if len(parts) in (12, 13, 14) and len(parts) >= 8 and parts[2].startswith(("'", '"')):
                return (
                    (chain_f, int(resseq_f), icode_f.upper()),
                    _canonical_heavy_name(raw_name),
                    is_hydrogen,
                )

    # 2) Token fallback for PQR (optional chain, optional trailing charge/radius).
    if len(parts) >= 8 and _parse_finite_float(parts[3]) is None:
        for i in (7, 6, 5):
            if i + 2 >= len(parts):
                continue
            x_v = _parse_finite_float(parts[i])
            y_v = _parse_finite_float(parts[i + 1])
            z_v = _parse_finite_float(parts[i + 2])
            if x_v is None or y_v is None or z_v is None:
                continue
            prev = parts[i - 1]
            m = _RESSEQ_ICODE_RE.fullmatch(prev)
            if m and i in (5, 6):
                chain = "" if i == 5 else parts[4]
                return (
                    (chain, int(m.group(1)), m.group(2).upper()),
                    _canonical_heavy_name(clean_name),
                    is_hydrogen,
                )
            if i == 7 and _RESSEQ_INT_RE.fullmatch(parts[5]) and re.fullmatch(r"[A-Za-z]", parts[6]):
                return (parts[4], int(parts[5]), parts[6].upper()), _canonical_heavy_name(clean_name), is_hydrogen
    return None


def _read_heavy_atom_residues(path: str) -> tuple[list[tuple[tuple[str, int, str], set[str]]], int] | None:
    """Return (ordered [(res_key, set of canonical heavy atom names)], heavy_line_count) or None."""
    if not os.path.isfile(path):
        return None
    ordered_keys: list[tuple[str, int, str]] = []
    by_key: dict[tuple[str, int, str], set[str]] = {}
    heavy_lines = 0
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                rec = _parse_atom_record_for_matching(line)
                if rec is None or rec[2]:
                    continue
                heavy_lines += 1
                rkey, aname = rec[0], rec[1]
                if rkey not in by_key:
                    by_key[rkey] = set()
                    ordered_keys.append(rkey)
                by_key[rkey].add(aname)
    except OSError:
        return None
    return [(k, by_key[k]) for k in ordered_keys], heavy_lines


def _assess_heavy_atom_retention(
    in_data: tuple[list[tuple[tuple[str, int, str], set[str]]], int] | None,
    pqr_data: tuple[list[tuple[tuple[str, int, str], set[str]]], int] | None,
) -> dict[str, Any]:
    input_heavy_lines = in_data[1] if in_data is not None else 0
    pqr_heavy_lines = pqr_data[1] if pqr_data is not None else 0
    base = {
        "inputHeavyAtomCount": int(input_heavy_lines),
        "pqrHeavyAtomCount": int(pqr_heavy_lines),
    }
    if in_data is None or pqr_data is None or input_heavy_lines == 0 or pqr_heavy_lines == 0:
        return {**base, "atomRetentionVerified": False, "droppedAtomCount": None}

    in_residues, _ = in_data
    pqr_residues, _ = pqr_data
    in_by_key: dict[tuple[str, int, str], list[int]] = {}
    in_by_seq: dict[tuple[int, str], list[int]] = {}
    for idx, (rkey, _) in enumerate(in_residues):
        in_by_key.setdefault(rkey, []).append(idx)
        in_by_seq.setdefault((rkey[1], rkey[2]), []).append(idx)

    claimed: dict[int, int] = {}  # input residue idx -> PQR residue idx
    ambiguous = False
    for pi, (pkey, _) in enumerate(pqr_residues):
        candidates = [ii for ii in in_by_key.get(pkey, []) if ii not in claimed]
        if not candidates:
            all_seq = in_by_seq.get((pkey[1], pkey[2]), [])
            unclaimed_seq = [ii for ii in all_seq if ii not in claimed]
            if len(unclaimed_seq) > 1:
                ambiguous = True
            candidates = unclaimed_seq[:1]
        if candidates:
            claimed[candidates[0]] = pi

    matched_total = 0
    both_sides_differ = 0
    unmatched_input_heavy = 0
    for ii, (_, in_set) in enumerate(in_residues):
        pi = claimed.get(ii)
        p_set = pqr_residues[pi][1] if pi is not None else set()
        inter = in_set & p_set
        in_left = in_set - p_set
        p_left = p_set - in_set
        matched_total += len(inter)
        unmatched_input_heavy += len(in_left)
        if in_left and p_left:
            both_sides_differ += 1

    input_unique_heavy = sum(len(s) for _, s in in_residues)
    verified = (
        not ambiguous
        and both_sides_differ == 0
        and input_unique_heavy > 0
        and matched_total >= 0.5 * min(input_unique_heavy, pqr_heavy_lines)
    )
    return {
        **base,
        "atomRetentionVerified": verified,
        "droppedAtomCount": unmatched_input_heavy if verified else None,
    }


def collect_prep_summary(workdir: str, input_atom_count: int) -> dict[str, Any]:
    """Summarize PDB2PQR heavy-atom retention and warnings before the temp dir is cleaned.

    Reads prep.stdout.log / prep.stderr.log produced by run_managed_subprocess,
    keeps unique lines mentioning "warn" (case-insensitive, max 10 x 300 chars),
    and counts ATOM/HETATM records in the emitted PQR. Heavy-atom loss is matched
    by residue identity and canonical atom name (hydrogens excluded, OT1/OT2 and
    HIS/HID renames tolerated); when retention cannot be reliably verified,
    `atomRetentionVerified` is False and `droppedAtomCount` is None.
    """
    warnings: list[str] = []
    seen: set[str] = set()
    for name in ("prep.stdout.log", "prep.stderr.log"):
        path = os.path.join(workdir, name)
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as fh:
                raw_lines = fh.readlines()
        except OSError:
            continue
        for raw in raw_lines:
            line = raw.strip()
            if not line or "warn" not in line.lower():
                continue
            item = line[:300]
            if item in seen:
                continue
            seen.add(item)
            warnings.append(item)
            if len(warnings) >= 10:
                break
        if len(warnings) >= 10:
            break

    pqr_atom_count = 0
    pqr_path = os.path.join(workdir, PQR_FILENAME)
    try:
        with open(pqr_path, "r", encoding="utf-8", errors="replace") as fh:
            for raw in fh:
                parts = raw.split(None, 1)
                if parts and parts[0] in ("ATOM", "HETATM"):
                    pqr_atom_count += 1
    except OSError:
        pass

    in_data = _read_heavy_atom_residues(os.path.join(workdir, INPUT_FILENAME))
    pqr_data = _read_heavy_atom_residues(pqr_path)
    retention = _assess_heavy_atom_retention(in_data, pqr_data)

    return {
        "inputAtomCount": int(input_atom_count),
        "pqrAtomCount": pqr_atom_count,
        "droppedAtomCount": retention["droppedAtomCount"],
        "atomRetentionVerified": retention["atomRetentionVerified"],
        "inputHeavyAtomCount": retention["inputHeavyAtomCount"],
        "pqrHeavyAtomCount": retention["pqrHeavyAtomCount"],
        "warnings": warnings,
    }


def make_structure_fingerprint(structure_text: str) -> str:
    return "sha256:" + hashlib.sha256(structure_text.encode("utf-8")).hexdigest()


def run_electrostatics_pipeline(
    structure_text: str,
    prep: PrepParamsModel,
    sp: SolverParamsModel,
    *,
    structure_fingerprint: str | None = None,
    versions: Mapping[str, str | None],
    timeout_seconds: float = 120.0,
    cancel_event: threading.Event | None = None,
    process_registry: ProcessRegistry | None = None,
    process_key: str | None = None,
    pdb2pqr_bin: str = "pdb2pqr",
    apbs_bin: str = "apbs",
    max_atoms: int = 100_000,
    on_stage: Any = None,
) -> tuple[dict[str, Any], str, dict[str, Any]]:
    """Run real PDB2PQR + APBS in a TemporaryDirectory. Returns (grid_v1, dx_text, meta)."""
    sp.validate_method_consistency()
    fingerprint = structure_fingerprint or make_structure_fingerprint(structure_text)
    atom_count, bbox_min, bbox_max = count_atoms_and_bbox(structure_text)
    if atom_count > max_atoms:
        raise SolverError(
            "atom_limit_exceeded", "input", f"structure has {atom_count} atoms, limit is {max_atoms}"
        )

    with tempfile.TemporaryDirectory(prefix="ms-electrostatics-") as workdir:
        input_path = os.path.join(workdir, INPUT_FILENAME)
        with open(input_path, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(structure_text)

        if on_stage is not None:
            on_stage("prep")
        pdb2pqr_argv = build_pdb2pqr_argv(
            INPUT_FILENAME, PQR_FILENAME, prep, executable=pdb2pqr_bin
        )
        prep_timeout = min(timeout_seconds, 600.0)
        run_managed_subprocess(
            pdb2pqr_argv,
            stage="prep",
            workdir=workdir,
            timeout_seconds=prep_timeout,
            cancel_event=cancel_event,
            process_registry=process_registry,
            process_key=process_key,
        )
        if cancel_event is not None and cancel_event.is_set():
            raise SolverCancelledError("prep")

        pqr_path = os.path.join(workdir, PQR_FILENAME)
        if not os.path.isfile(pqr_path) or os.path.getsize(pqr_path) == 0:
            raise SolverError(
                "prep_output_missing", "prep", "PDB2PQR succeeded without producing non-empty PQR"
            )

        prep_summary = collect_prep_summary(workdir, atom_count)

        resolved_box = resolve_box_lengths(sp, bbox_min, bbox_max)
        apbs_in_text = render_apbs_input(PQR_FILENAME, sp, resolved_box)
        with open(os.path.join(workdir, APBS_IN_FILENAME), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(apbs_in_text)

        if on_stage is not None:
            on_stage("solve")
        apbs_argv = [apbs_bin, APBS_IN_FILENAME]
        run_managed_subprocess(
            apbs_argv,
            stage="solve",
            workdir=workdir,
            timeout_seconds=timeout_seconds,
            cancel_event=cancel_event,
            process_registry=process_registry,
            process_key=process_key,
        )

        dx_path = os.path.join(workdir, DX_FILENAME)
        if not os.path.isfile(dx_path) or os.path.getsize(dx_path) == 0:
            raise SolverError(
                "solver_output_missing",
                "solve",
                f"APBS succeeded without producing non-empty {DX_FILENAME}",
            )
        with open(dx_path, "r", encoding="utf-8") as fh:
            dx_text = fh.read()
        with open(pqr_path, "r", encoding="utf-8", errors="replace") as fh:
            pqr_text = fh.read()
        solve_warnings = collect_solver_warnings(workdir)

    parsed = parse_dx(dx_text, length_units="angstrom")
    nx, ny, nz = parsed["dimensions"]
    canonical_prep = prep.to_canonical()
    canonical_solver = sp.to_canonical_box(resolved_box)
    apbs_version = versions.get("apbs") or "unknown"
    p2q_version = versions.get("pdb2pqr") or "unknown"
    cache_key = compute_cache_key(
        fingerprint, canonical_prep, "APBS", apbs_version, canonical_solver, 1
    )
    dx_bytes = dx_text.encode("utf-8")
    dx_sha256 = hashlib.sha256(dx_bytes).hexdigest()
    input_sha256 = hashlib.sha256(structure_text.encode("utf-8")).hexdigest()
    values = [float(v) for v in parsed["values"]]
    created_at = datetime.now(timezone.utc).isoformat()
    warnings = list(dict.fromkeys(list(prep_summary["warnings"]) + solve_warnings))
    report = build_structure_report(
        input_pdb=structure_text,
        pqr_text=pqr_text,
        pdb2pqr_version=p2q_version,
        apbs_version=apbs_version,
        pdb2pqr_argv=list(pdb2pqr_argv),
        apbs_argv=[apbs_bin, APBS_IN_FILENAME],
        prep_params=canonical_prep,
        solver_params=canonical_solver,
        origin=[float(v) for v in parsed["origin"]],
        spacing=[float(v) for v in parsed["spacing"]],
        dimensions=[int(nx), int(ny), int(nz)],
        values_order=VALUES_ORDER,
        input_sha256=input_sha256,
        dx_sha256=dx_sha256,
        dx_units_header=parsed["unitsHeader"],
        dx_length_units="angstrom",
        warnings=warnings,
    )

    grid: dict[str, Any] = {
        "formatVersion": 1,
        "origin": [float(v) for v in parsed["origin"]],
        "spacing": [float(v) for v in parsed["spacing"]],
        "dimensions": [int(nx), int(ny), int(nz)],
        "units": parsed["units"],
        "values": values,
        "structureFingerprint": fingerprint,
        "prepParams": canonical_prep,
        "solver": {
            "name": "APBS",
            "version": apbs_version,
            "parameters": canonical_solver,
        },
        "createdAt": created_at,
        "cacheKey": cache_key,
        "provenance": {
            "generator": "molstudio-electrostatics-service",
            "pdb2pqrVersion": p2q_version,
            "pdb2pqrArgv": pdb2pqr_argv,
            "apbsArgv": [apbs_bin, APBS_IN_FILENAME],
            "apbsInput": apbs_in_text,
            "inputFormat": "pdb",
            "inputSha256": input_sha256,
            "structureAtomCount": atom_count,
            "prepSummary": prep_summary,
            "report": report,
            "dxSha256": dx_sha256,
            "dxLengthUnits": "angstrom",
            "dxUnitsHeader": parsed["unitsHeader"],
            "bohrToAngstrom": BOHR_TO_ANGSTROM,
            "valuesOrder": VALUES_ORDER,
            "gridStatistics": grid_statistics(values),
        },
    }
    meta = {
        "prepParams": canonical_prep,
        "solverParameters": canonical_solver,
        "cacheKey": cache_key,
        "dxSha256": grid["provenance"]["dxSha256"],
        "inputSha256": input_sha256,
        "dxText": dx_text,
        "report": report,
    }
    return grid, dx_text, meta
