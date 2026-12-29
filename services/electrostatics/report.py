"""Pure, versioned structure-preparation and solver provenance report builder.

Atom matching & classification rules (deterministic):
- Atom identity key: ``(chain, canonical_resSeq, iCode, cleanAtomName)`` where
  ``iCode`` is uppercase (``''`` when absent) and ``cleanAtomName`` strips quotes
  and whitespace and is uppercased. Leading digits are stripped ONLY for
  hydrogen-name detection (so ``1HB`` is a hydrogen while ``1HB`` and ``HB``
  stay distinct atom identities).
- PDB iCode comes from fixed column 27 (index 26). Standard PQR whitespace lines
  omit iCode; PQR columns are parsed from the end (last 5 tokens = x y z charge
  radius, tokens[2]=atomName, tokens[3]=resName, tokens[4:-5] = [chain, resSeq]
  or [resSeq] or [chain, resSeq, iCode]).
- Pass 1 matches exact identity keys one-to-one (consuming both atoms so matched
  atoms never also appear in `added` or `unmatched`). Matched pairs whose resName
  changed (e.g. HIS -> HIE/HID protonation states) are recorded in `renamed` with
  identical from/to atomName.
- Pass 2 bridges chain/iCode omission by PQR: remaining input and PQR atoms match
  on ``(canonical_resSeq, atomName)`` when PQR chain matches input chain (or is
  empty AND input ``resSeq`` has exactly one distinct chain) AND PQR iCode is empty
  (or equals input iCode) AND input ``(chain, canonical_resSeq)`` group has
  exactly ONE distinct iCode (so insertion codes ``10`` and ``10A`` stay distinct
  when both exist in input). Reported chain/resSeq/iCode come from the INPUT atom
  so iCodes are never lost.
- Pass 3 pairs remaining same-residue unmatched atoms only via explicit known
  heavy aliases (OT1->O, O1->O, OT2->OXT, O2->OXT) or H<->HN alias; consumed pairs
  go to `renamed` and are excluded from `added`/`unmatched`. No speculative
  coordinate-proximity guesses are made.
- All remaining unconsumed input atoms are `unmatched` (atomClass heavy|hydrogen);
  all remaining unconsumed prepared atoms are `added` (isHydrogen flag).
  `prepared.droppedHeavyAtomCount` is the exact uncapped count of unmatched input
  heavy atoms, and `diff.addedHydrogenCount` is the exact uncapped count of added
  hydrogens.
- Non-polymer HETATM residues (excluding waters HOH/WAT/DOD/TIP3 and standard
  amino/nucleic acid polymer residue names) are listed in `unverified` with
  status `'unverified'`, componentClass ligand|cofactor|metal and outcome
  retained|dropped|renamed|unknown. Automated atom matching cannot verify
  chemical parameterization, partial charges, protonation or forcefield support.
- Lists are capped at MAX_DIFF_ENTRIES (1000) while `...Total` fields are exact
  uncapped counts and `...Truncated` flags truncation.
"""
from __future__ import annotations

import hashlib
from typing import Any, Mapping

from dxgrid import BOHR_TO_ANGSTROM

REPORT_VERSION = 1
MAX_DIFF_ENTRIES = 1000
MAX_WARNINGS = 50

_ALIAS_PAIRS = {
    ("OT1", "O"), ("O1", "O"), ("OT2", "OXT"), ("O2", "OXT"),
    ("H", "HN"), ("HN", "H"),
}

WATER_RESNAMES = frozenset({"HOH", "WAT", "DOD", "TIP3", "TIPS"})
POLYMER_RESNAMES = frozenset({
    "ALA", "ARG", "ASN", "ASP", "CYS", "GLN", "GLU", "GLY", "HIS", "ILE",
    "LEU", "LYS", "MET", "PHE", "PRO", "SER", "THR", "TRP", "TYR", "VAL", "MSE",
    "A", "C", "G", "U", "T", "I", "DA", "DC", "DG", "DT", "DI",
})
COFACTOR_RESNAMES = frozenset({
    "NAD", "NAP", "NAI", "FAD", "FMN", "HEM", "HEC", "COA", "ATP", "ADP", "AMP",
    "SAM", "PLP", "GTP", "GDP", "CTP", "UTP", "TTP", "NDP", "BH4", "THB", "MGD",
})
METAL_RESNAMES = frozenset({
    "ZN", "MG", "CA", "NA", "K", "MN", "FE", "CU", "NI", "CO", "CD", "HG", "PT",
    "AU", "AG", "CS", "RB", "SR", "BA", "MO", "W", "RE", "OS", "IR", "PD",
})

UNVERIFIED_REASON = (
    "Non-polymer component: automated atom matching does not verify chemical "
    "parameterization, partial charges, protonation state, or forcefield retention."
)


def _clean_name(raw: str) -> str:
    return raw.strip().strip("'\"").upper()


def _canon_resseq(raw: str) -> str:
    s = raw.strip()
    try:
        return str(int(s))
    except ValueError:
        return s


def _resseq_display(canon: str) -> int | str:
    try:
        return int(canon)
    except ValueError:
        return canon


def _is_hydrogen_name(clean: str) -> bool:
    s = clean.lstrip("0123456789")
    return s.startswith("H") or s.startswith("D")


def _atom_label_fields(a: dict[str, Any]) -> dict[str, Any]:
    return {
        "chain": a["chain"],
        "resSeq": _resseq_display(a["res_seq"]),
        "iCode": a["i_code"],
    }


def parse_pdb_atoms(pdb_text: str) -> list[dict[str, Any]]:
    atoms: list[dict[str, Any]] = []
    for line in pdb_text.splitlines():
        if not (line.startswith("ATOM  ") or line.startswith("HETATM")):
            continue
        parts = line.split()
        if len(parts) < 11:
            continue
        chain = line[21].strip()
        res_seq_raw = line[22:26].strip() or parts[5]
        icode = line[26].strip().upper()
        res_name = line[17:20].strip()
        raw_name = line[12:16].strip() or parts[2]
        name = _clean_name(raw_name)
        elem = line[76:78].strip().upper() if len(line) >= 78 else ""
        if elem:
            is_h = elem in ("H", "D")
        else:
            is_h = _is_hydrogen_name(name) and not (
                line.startswith("HETATM") and name in METAL_RESNAMES and res_name in METAL_RESNAMES
            )
        try:
            xyz = (float(line[30:38]), float(line[38:46]), float(line[46:54]))
        except ValueError:
            xyz = (None, None, None)
        atoms.append({
            "chain": chain,
            "res_seq": _canon_resseq(res_seq_raw),
            "i_code": icode,
            "res_name": res_name,
            "name": name,
            "is_h": is_h,
            "record": "HETATM" if line.startswith("HETATM") else "ATOM",
            "elem": elem or (name.lstrip("0123456789")[:1] if name else ""),
            "xyz": xyz,
        })
    return atoms


def parse_pqr_atoms(pqr_text: str) -> list[dict[str, Any]]:
    atoms: list[dict[str, Any]] = []
    for line in pqr_text.splitlines():
        parts = line.split()
        if not parts or parts[0] not in ("ATOM", "HETATM") or len(parts) < 10:
            continue
        try:
            float(parts[-5])
            float(parts[-4])
            float(parts[-3])
            float(parts[-2])
            float(parts[-1])
        except ValueError:
            continue
        name = _clean_name(parts[2])
        res_name = parts[3]
        mid = parts[4:-5]
        chain = ""
        icode = ""
        if len(mid) == 1:
            res_tok = mid[0]
        elif len(mid) == 2:
            chain, res_tok = mid[0], mid[1]
        elif len(mid) >= 3:
            chain, res_tok = mid[0], mid[1]
            icode = mid[2].strip().upper()
        else:
            continue
        # Support combined resSeq+icode token like '10A' as well as split iCode.
        if len(res_tok) > 1 and res_tok[-1].isalpha() and res_tok[:-1].lstrip("-").isdigit():
            icode = icode or res_tok[-1].upper()
            res_tok = res_tok[:-1]
        canon_res = _canon_resseq(res_tok)
        res_name_up = res_name.upper()
        is_h = _is_hydrogen_name(name) and not (
            parts[0] == "HETATM" and name in METAL_RESNAMES and res_name_up in METAL_RESNAMES
        )
        try:
            xyz: tuple[Any, ...] = (float(parts[-5]), float(parts[-4]), float(parts[-3]))
        except ValueError:
            xyz = (None, None, None)
        atoms.append({
            "chain": chain,
            "res_seq": canon_res,
            "i_code": icode,
            "res_name": res_name,
            "name": name,
            "is_h": is_h,
            "record": "HETATM" if parts[0] == "HETATM" else "ATOM",
            "elem": name.lstrip("0123456789")[:1] if name else "",
            "xyz": xyz,
        })
    return atoms


def _res_summary(atoms: list[dict[str, Any]]) -> tuple[int, int, int]:
    heavy = sum(1 for a in atoms if not a["is_h"])
    hyd = sum(1 for a in atoms if a["is_h"])
    res_keys = {(a["chain"], a["res_seq"], a["i_code"]) for a in atoms}
    return heavy, hyd, len(res_keys)


def _capped(items: list[dict[str, Any]], total: int) -> dict[str, Any]:
    return {
        "entries": items[:MAX_DIFF_ENTRIES],
        "total": int(total),
        "truncated": bool(total > MAX_DIFF_ENTRIES),
    }


def _component_class(in_atoms: list[dict[str, Any]]) -> str | None:
    if not any(a["record"] == "HETATM" for a in in_atoms):
        return None
    res_name = in_atoms[0]["res_name"].upper()
    if res_name in WATER_RESNAMES or res_name in POLYMER_RESNAMES:
        return None
    if res_name in METAL_RESNAMES:
        return "metal"
    if res_name in COFACTOR_RESNAMES:
        return "cofactor"
    # Single heavy atom with metal element column is a metal ion.
    heavy_elems = {a["elem"] for a in in_atoms if not a["is_h"] and a["elem"]}
    if len(in_atoms) == 1 and heavy_elems and next(iter(heavy_elems)) in METAL_RESNAMES:
        return "metal"
    return "ligand"


def build_structure_report(
    *,
    input_pdb: str,
    pqr_text: str,
    pdb2pqr_version: str,
    apbs_version: str,
    pdb2pqr_argv: list[str],
    apbs_argv: list[str],
    prep_params: Mapping[str, Any],
    solver_params: Mapping[str, Any],
    origin: list[float],
    spacing: list[float],
    dimensions: list[int],
    values_order: str,
    input_sha256: str | None = None,
    dx_sha256: str | None = None,
    dx_units_header: str | None = None,
    dx_length_units: str = "angstrom",
    warnings: list[str] | None = None,
    source_kind: str = "solver",
) -> dict[str, Any]:
    """Build the version-1 report dictionary (plain JSON-serializable, no big arrays)."""
    in_atoms = parse_pdb_atoms(input_pdb)
    prep_atoms = parse_pqr_atoms(pqr_text)
    n_in = len(in_atoms)
    n_prep = len(prep_atoms)

    used_in = [False] * n_in
    used_prep = [False] * n_prep
    pairs: list[tuple[int, int, str]] = []  # (in_idx, prep_idx, how)

    prep_by_id: dict[tuple[str, str, str, str], list[int]] = {}
    for pi, p in enumerate(prep_atoms):
        prep_by_id.setdefault((p["chain"], p["res_seq"], p["i_code"], p["name"]), []).append(pi)

    # Pass 1: exact full identity match.
    for ii, a in enumerate(in_atoms):
        key = (a["chain"], a["res_seq"], a["i_code"], a["name"])
        bucket = prep_by_id.get(key)
        if not bucket:
            continue
        while bucket and used_prep[bucket[0]]:
            bucket.pop(0)
        if bucket:
            pi = bucket.pop(0)
            used_in[ii] = True
            used_prep[pi] = True
            pairs.append((ii, pi, "exact"))

    # Input chains / iCodes per canonical_resSeq to disambiguate fields PQR omitted.
    input_icodes_by_loose: dict[tuple[str, str], set[str]] = {}
    input_chains_by_resseq: dict[str, set[str]] = {}
    for a in in_atoms:
        input_icodes_by_loose.setdefault((a["chain"], a["res_seq"]), set()).add(a["i_code"])
        input_chains_by_resseq.setdefault(a["res_seq"], set()).add(a["chain"])

    def _bridge_compatible(a: dict[str, Any], p: dict[str, Any]) -> bool:
        if a["res_seq"] != p["res_seq"]:
            return False
        chain_ok = a["chain"] == p["chain"] or (
            p["chain"] == "" and len(input_chains_by_resseq.get(a["res_seq"], ())) == 1
        )
        icode_ok = a["i_code"] == p["i_code"] or (
            p["i_code"] == "" and len(input_icodes_by_loose.get((a["chain"], a["res_seq"]), ())) == 1
        )
        return chain_ok and icode_ok

    # Pass 2: PQR omitted chain and/or iCode on an unambiguous residue group.
    prep_by_resseq_name: dict[tuple[str, str], list[int]] = {}
    for pi, p in enumerate(prep_atoms):
        if used_prep[pi]:
            continue
        prep_by_resseq_name.setdefault((p["res_seq"], p["name"]), []).append(pi)
    for ii, a in enumerate(in_atoms):
        if used_in[ii]:
            continue
        chosen = None
        for pi in prep_by_resseq_name.get((a["res_seq"], a["name"]), []):
            if used_prep[pi]:
                continue
            if _bridge_compatible(a, prep_atoms[pi]):
                chosen = pi
                break
        if chosen is not None:
            used_in[ii] = True
            used_prep[chosen] = True
            pairs.append((ii, chosen, "icode-bridge"))

    # Pass 3: conservative explicit atom-name aliases within the same bridged residue.
    prep_by_resseq: dict[str, list[int]] = {}
    for pi, p in enumerate(prep_atoms):
        if not used_prep[pi]:
            prep_by_resseq.setdefault(p["res_seq"], []).append(pi)
    for ii, a in enumerate(in_atoms):
        if used_in[ii]:
            continue
        chosen = None
        for pi in prep_by_resseq.get(a["res_seq"], []):
            if used_prep[pi]:
                continue
            p = prep_atoms[pi]
            if _bridge_compatible(a, p) and (a["name"], p["name"]) in _ALIAS_PAIRS:
                chosen = pi
                break
        if chosen is not None:
            used_in[ii] = True
            used_prep[chosen] = True
            pairs.append((ii, chosen, "alias"))

    renamed_all: list[dict[str, Any]] = []
    matched_prep_resname_by_in: dict[int, str] = {}
    matched_prep_name_by_in: dict[int, str] = {}
    for ii, pi, _how in pairs:
        ia, pa = in_atoms[ii], prep_atoms[pi]
        matched_prep_resname_by_in[ii] = pa["res_name"]
        matched_prep_name_by_in[ii] = pa["name"]
        if ia["res_name"] != pa["res_name"] or ia["name"] != pa["name"]:
            renamed_all.append({
                **_atom_label_fields(ia),
                "fromResName": ia["res_name"],
                "toResName": pa["res_name"],
                "fromAtomName": ia["name"],
                "toAtomName": pa["name"],
            })

    unmatched_all: list[dict[str, Any]] = []
    unmatched_heavy_count = 0
    for ii, a in enumerate(in_atoms):
        if used_in[ii]:
            continue
        if not a["is_h"]:
            unmatched_heavy_count += 1
        unmatched_all.append({
            **_atom_label_fields(a),
            "resName": a["res_name"],
            "atomName": a["name"],
            "atomClass": "hydrogen" if a["is_h"] else "heavy",
            "reason": "not_in_prepared",
        })

    added_all: list[dict[str, Any]] = []
    added_h_count = 0
    added_heavy_count = 0
    for pi, p in enumerate(prep_atoms):
        if used_prep[pi]:
            continue
        # Recover input chain/iCode for display when PQR dropped them on an unambiguous residue.
        chain = p["chain"]
        if not chain and len(input_chains_by_resseq.get(p["res_seq"], ())) == 1:
            chain = next(iter(input_chains_by_resseq[p["res_seq"]]))
        icode = p["i_code"]
        lkey = (chain, p["res_seq"])
        if not icode and len(input_icodes_by_loose.get(lkey, set())) == 1:
            icode = next(iter(input_icodes_by_loose[lkey]))
        if p["is_h"]:
            added_h_count += 1
        else:
            added_heavy_count += 1
        added_all.append({
            "chain": chain,
            "resSeq": _resseq_display(p["res_seq"]),
            "iCode": icode,
            "resName": p["res_name"],
            "atomName": p["name"],
            "isHydrogen": bool(p["is_h"]),
        })

    # Unverified non-polymer HETATM components grouped by input strict residue key.
    groups: dict[tuple[str, str, str], list[int]] = {}
    for ii, a in enumerate(in_atoms):
        groups.setdefault((a["chain"], a["res_seq"], a["i_code"]), []).append(ii)
    unverified_all: list[dict[str, Any]] = []
    for _rkey, idxs in groups.items():
        comp_atoms = [in_atoms[i] for i in idxs]
        comp_class = _component_class(comp_atoms)
        if comp_class is None:
            continue
        first = comp_atoms[0]
        matched_cnt = sum(1 for i in idxs if used_in[i])
        total_cnt = len(idxs)
        # Residue-level fate: all atoms matched (and residue name unchanged) ->
        # retained; all matched with resName or atom alias rename -> renamed;
        # zero matched -> dropped; partial match -> unknown.
        renamed_here = matched_cnt > 0 and any(
            in_atoms[i]["res_name"] != matched_prep_resname_by_in.get(i, in_atoms[i]["res_name"])
            or (
                i in matched_prep_name_by_in
                and matched_prep_name_by_in[i] != in_atoms[i]["name"]
            )
            for i in idxs
        )
        if matched_cnt == total_cnt:
            outcome = "renamed" if renamed_here else "retained"
        elif matched_cnt == 0:
            outcome = "dropped"
        else:
            outcome = "unknown"
        unverified_all.append({
            **_atom_label_fields(first),
            "resName": first["res_name"],
            "componentClass": comp_class,
            "status": "unverified",
            "outcome": outcome,
            "reason": UNVERIFIED_REASON,
        })

    u_capped = _capped(unmatched_all, len(unmatched_all))
    r_capped = _capped(renamed_all, len(renamed_all))
    a_capped = _capped(added_all, len(added_all))
    v_capped = _capped(unverified_all, len(unverified_all))

    in_heavy, in_hyd, in_residues = _res_summary(in_atoms)
    p_heavy, p_hyd, p_residues = _res_summary(prep_atoms)
    chain_count = len({a["chain"] for a in in_atoms})
    nx, ny, nz = int(dimensions[0]), int(dimensions[1]), int(dimensions[2])

    clean_warnings: list[str] = []
    seen_w: set[str] = set()
    for w in warnings or []:
        s = str(w).strip()[:300]
        if s and s not in seen_w:
            seen_w.add(s)
            clean_warnings.append(s)
        if len(clean_warnings) >= MAX_WARNINGS:
            break

    sha = input_sha256 or hashlib.sha256(input_pdb.encode("utf-8")).hexdigest()
    return {
        "reportVersion": REPORT_VERSION,
        "sourceKind": source_kind,
        "input": {
            "sha256": sha,
            "format": "pdb",
            "atomCount": n_in,
            "heavyAtomCount": in_heavy,
            "hydrogenCount": in_hyd,
            "residueCount": in_residues,
            "chainCount": chain_count,
        },
        "prepared": {
            "atomCount": n_prep,
            "heavyAtomCount": p_heavy,
            "hydrogenCount": p_hyd,
            "addedHydrogenCount": added_h_count,
            "droppedHeavyAtomCount": unmatched_heavy_count,
            "unmatchedHeavyCount": unmatched_heavy_count,
            "residueCount": p_residues,
        },
        "tools": {
            "pdb2pqr": {"version": str(pdb2pqr_version), "argv": [str(x) for x in pdb2pqr_argv]},
            "apbs": {"version": str(apbs_version), "argv": [str(x) for x in apbs_argv]},
        },
        "parameters": {
            "prep": {k: v for k, v in dict(prep_params).items()},
            "solver": {k: v for k, v in dict(solver_params).items()},
        },
        "units": {
            "length": "angstrom",
            "potential": "kT/e",
            "bohrToAngstrom": BOHR_TO_ANGSTROM,
            "temperatureUnit": "K",
            "dxLengthUnits": dx_length_units,
            "dxUnitsHeader": dx_units_header,
            "unitSource": "solver",
        },
        "grid": {
            "origin": [float(v) for v in origin],
            "spacing": [float(v) for v in spacing],
            "dimensions": [nx, ny, nz],
            "voxelCount": nx * ny * nz,
            "dtype": "float32",
            "byteOrder": "little",
            "valuesOrder": values_order,
            "units": "kT/e",
            "dxSha256": dx_sha256,
        },
        "warnings": clean_warnings,
        "diff": {
            "unmatched": u_capped["entries"],
            "unmatchedTotal": u_capped["total"],
            "unmatchedTruncated": u_capped["truncated"],
            "renamed": r_capped["entries"],
            "renamedTotal": r_capped["total"],
            "renamedTruncated": r_capped["truncated"],
            "added": a_capped["entries"],
            "addedTotal": a_capped["total"],
            "addedHydrogenCount": added_h_count,
            "addedHeavyCount": added_heavy_count,
            "addedTruncated": a_capped["truncated"],
            "unverified": v_capped["entries"],
            "unverifiedTotal": v_capped["total"],
            "unverifiedTruncated": v_capped["truncated"],
        },
    }


def collect_solver_warnings(workdir: str) -> list[str]:
    """Collect unique 'warn' lines from solve stdout/stderr logs (up to 40)."""
    import os

    out: list[str] = []
    seen: set[str] = set()
    for name in ("solve.stdout.log", "solve.stderr.log"):
        path = os.path.join(workdir, name)
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as fh:
                for raw in fh:
                    line = raw.strip()
                    if not line or "warn" not in line.lower():
                        continue
                    item = line[:300]
                    if item in seen:
                        continue
                    seen.add(item)
                    out.append(item)
                    if len(out) >= 40:
                        return out
        except OSError:
            continue
    return out
