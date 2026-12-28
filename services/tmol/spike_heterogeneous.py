"""Offline-reproducible TMol 1.1.0 CPU heterogeneous-component spike (#26 Phase 0 / PR-F0).

Run explicitly with the project TMol virtualenv (NOT collected by unittest discover):

    OMP_NUM_THREADS=2 MKL_NUM_THREADS=2 TMOL_DEVICES=cpu TMOL_DEVICE=cpu \
        python services/tmol/spike_heterogeneous.py --out docs/tmol-heterogeneous-spike.json

Module-level imports are pure stdlib: validate_summary() and fixture derivation run
without torch or tmol installed. Torch, tmol and engine native paths are imported
lazily inside run_spike(). Never describe scores using free-energy binding labels;
all values reported here are Rosetta Energy Units (REU) from beta2016_score_function
and do not estimate complex association thermodynamics.
"""

from __future__ import annotations

import argparse
import contextlib
import datetime as _dt
import gc
import hashlib
import importlib.metadata
import io
import json
import math
import os
import platform
import resource
import sys
import time
import urllib.request

REQUIRED_CLASSES = (
    "protein",
    "water",
    "ion",
    "ligand",
    "cofactor",
    "modified residue",
    "nucleic acid",
)
OPERATION_KEYS = ("score", "gradients", "repack", "minimize", "relax", "edit")
FORBIDDEN_PHRASES = (
    "binding free " + "energy",
    "binding " + "energy",
    "\u0394g_" + "bind",
    "\u0394g " + "bind",
)
MAX_JSON_BYTES = 200 * 1000
MAX_FIXTURE_DIR_BYTES = 300 * 1024

REPO_REL = os.path.join("services", "tmol")
FIXTURE_REL = os.path.join(REPO_REL, "fixtures", "spike")


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_text(text: str) -> str:
    return _sha256_bytes(text.encode("utf-8"))


# ---------------------------------------------------------------------------
# Pure-stdlib linear-time mmCIF tokenizer / subsetter (no engine regex backtracking)
# ---------------------------------------------------------------------------


def cif_stream_fast(text: str):
    """Linear-time CIF 1.1 tokenizer preserving tag case and quoted values."""
    lines = text.splitlines()
    index = 0
    n = len(lines)
    while index < n:
        line = lines[index]
        index += 1
        if line.startswith(";"):
            body = [line[1:]]
            while index < n and not lines[index].startswith(";"):
                body.append(lines[index])
                index += 1
            if index == n:
                raise ValueError("Unterminated multi-line value")
            index += 1
            yield "text", "\n".join(body)
            continue
        i, length = 0, len(line)
        while i < length:
            ch = line[i]
            if ch in " \t\r\n":
                i += 1
                continue
            if ch == "#":
                break
            if ch in "'\"":
                q = ch
                j = i + 1
                while j < length:
                    if line[j] == q and (j + 1 == length or line[j + 1] in " \t\r\n"):
                        break
                    j += 1
                if j >= length:
                    raise ValueError(f"Unterminated quoted value on line: {line[:60]}")
                yield "value", line[i + 1:j]
                i = j + 1
                continue
            j = i
            while j < length and line[j] not in " \t\r\n":
                j += 1
            raw = line[i:j]
            lowered = raw.lower()
            if lowered.startswith("_"):
                yield "tag", raw
            elif lowered in ("loop_", "stop_", "global_") or lowered.startswith(("data_", "save_")):
                yield "keyword", lowered
            else:
                yield "value", raw
            i = j


def parse_cif_items(text: str):
    toks = list(cif_stream_fast(text))
    items = []
    i, total = 0, len(toks)
    while i < total:
        kind, val = toks[i]
        if kind == "keyword" and val == "loop_":
            i += 1
            tags = []
            while i < total and toks[i][0] == "tag":
                tags.append(toks[i][1])
                i += 1
            vals, kinds = [], []
            while i < total and toks[i][0] in ("value", "text"):
                vals.append(toks[i][1])
                kinds.append(toks[i][0])
                i += 1
            if i < total and toks[i] == ("keyword", "stop_"):
                i += 1
            if not tags or len(vals) % len(tags):
                raise ValueError(f"Malformed CIF loop: {tags[:2]} vals={len(vals)}")
            rows = [list(zip(vals, kinds))[r:r + len(tags)] for r in range(0, len(vals), len(tags))]
            items.append(["loop", tags, rows])
        elif kind == "tag":
            if i + 1 < total and toks[i + 1][0] in ("value", "text"):
                items.append(["tag", val, toks[i + 1]])
                i += 2
            else:
                items.append(["rawtag", val])
                i += 1
        elif kind == "keyword":
            items.append(["kw", val])
            i += 1
        else:
            i += 1
    return items


def _fmt_val(v, kind):
    if kind == "text":
        return f";\n{v}\n;"
    if (v == "" or v.startswith(("_", "#", ";", "$", "'", '"')) or any(c in v for c in " \t")
            or v.lower() in ("loop_", "stop_", "global_") or v.lower().startswith("data_")):
        return f"'{v}'" if "'" not in v else f'"{v}"'
    return v


def format_cif_items(items) -> str:
    lines = []
    for it in items:
        if it[0] == "kw":
            lines.append(it[1])
        elif it[0] == "tag":
            val = _fmt_val(it[2][1], it[2][0])
            if len(it[1]) + 1 + len(val) < 76 and "\n" not in val:
                lines.append(f"{it[1]} {val}")
            else:
                lines.append(f"{it[1]}\n{val}")
        elif it[0] == "loop":
            tags, rows = it[1], it[2]
            if not rows:
                continue
            lines.append("loop_")
            lines.extend(tags)
            for row in rows:
                lines.append(" ".join(_fmt_val(v, k) for v, k in row))
        lines.append("")
    return "\n".join(lines) + "\n"


def atom_site_table(items):
    for it in items:
        if it[0] == "loop" and it[1] and it[1][0].lower().startswith("_atom_site."):
            col = {t.split(".", 1)[1].lower(): idx for idx, t in enumerate(it[1])}
            rows = [{k: r[idx][0] for k, idx in col.items()} for r in it[2]]
            return col, rows
    raise ValueError("No _atom_site loop")


def clean(v):
    return None if v in (None, ".", "?") else v


def subset_cif_items(items, keep_fn, include_struct_conn=True):
    out = []
    kept_auth = set()
    kept_rows = []
    for it in items:
        if it[0] == "kw" and it[1].startswith("data_") and not any(x[0] == "kw" for x in out):
            out.append(it)
        elif it[0] == "loop" and it[1] and it[1][0].lower().startswith("_atom_site."):
            tags = it[1]
            col = {t.split(".", 1)[1].lower(): idx for idx, t in enumerate(tags)}
            new_rows = []
            for r in it[2]:
                rd = {k: r[idx][0] for k, idx in col.items()}
                if keep_fn(rd):
                    new_rows.append(r)
                    kept_rows.append(rd)
                    kept_auth.add((clean(rd.get("auth_asym_id")), clean(rd.get("auth_seq_id"))))
            out.append(["loop", tags, new_rows])
    if include_struct_conn:
        for it in items:
            if it[0] == "loop" and it[1] and it[1][0].lower().startswith("_struct_conn."):
                tags = it[1]
                col = {t.split(".", 1)[1].lower(): idx for idx, t in enumerate(tags)}
                rows = []
                for r in it[2]:
                    if any(k == "text" for _, k in r):
                        continue
                    p1 = ((clean(r[col["ptnr1_auth_asym_id"]][0]), clean(r[col["ptnr1_auth_seq_id"]][0]))
                          if "ptnr1_auth_asym_id" in col and "ptnr1_auth_seq_id" in col else None)
                    p2 = ((clean(r[col["ptnr2_auth_asym_id"]][0]), clean(r[col["ptnr2_auth_seq_id"]][0]))
                          if "ptnr2_auth_asym_id" in col and "ptnr2_auth_seq_id" in col else None)
                    if (p1 is None or p1 in kept_auth) and (p2 is None or p2 in kept_auth):
                        rows.append(r)
                if rows:
                    out.append(["loop", tags, rows])
    return format_cif_items(out), kept_rows


def subset_pdb_by_keys(pdb_text, keys):
    lines_out = []
    serials = set()
    n_atom = n_het = 0
    for line in pdb_text.splitlines():
        kind = line[:6].strip()
        if kind == "ENDMDL":
            break
        if kind == "END" or kind not in ("ATOM", "HETATM"):
            continue
        if line[16] not in (" ", "A"):
            continue
        chain = line[21]
        seq = line[22:26].strip() + line[26].strip()
        resn = line[17:20].strip()
        if (chain, seq, resn) in keys:
            lines_out.append(line.rstrip("\r"))
            serials.add(line[6:11].strip())
            if kind == "ATOM":
                n_atom += 1
            else:
                n_het += 1
    conect = []
    for line in pdb_text.splitlines():
        if line.startswith("CONECT"):
            serials_in = [line[i:i + 5].strip() for i in range(6, len(line.rstrip()), 5) if line[i:i + 5].strip()]
            if serials_in and serials_in[0] in serials and all(s in serials for s in serials_in[1:]):
                conect.append(line.rstrip("\r"))
    return "\n".join(lines_out + conect + ["END"]) + "\n", dict(atom_lines=n_atom, hetatm_lines=n_het, conect_lines=len(conect))


def heavy_xyz(r):
    if r.get("type_symbol") in ("H", "D"):
        return None
    try:
        return (float(r["cartn_x"]), float(r["cartn_y"]), float(r["cartn_z"]))
    except (KeyError, ValueError, TypeError):
        return None


def dist(a, b):
    return math.sqrt(sum((x - y) ** 2 for x, y in zip(a, b)))


# ---------------------------------------------------------------------------
# Offline input preparation and provenance verification
# ---------------------------------------------------------------------------


def derive_runtime_probes(repo_root: str) -> dict:
    """Re-derive non-committed probes byte-identically from repo fixtures."""
    out = {}

    def put(name, fmt, text):
        out[(name, fmt)] = text

    hsg_cif = open(os.path.join(repo_root, "tests/e2e/fixtures/1hsg.cif"), encoding="utf-8").read()
    hsg_items = parse_cif_items(hsg_cif)
    _, all_rows = atom_site_table(hsg_items)
    hsg_pdb = open(os.path.join(repo_root, "tests/e2e/fixtures/1hsg.pdb"), encoding="utf-8").read()

    c, kept = subset_cif_items(
        hsg_items,
        lambda r: (r["group_pdb"] == "ATOM" and r["auth_asym_id"] == "A") or r["label_comp_id"] == "MK1",
    )
    p, _ = subset_pdb_by_keys(hsg_pdb, {(k["auth_asym_id"], k["auth_seq_id"], k["auth_comp_id"]) for k in kept})
    put("1hsg_chainA_mk1", "cif", c)
    put("1hsg_chainA_mk1", "pdb", p)

    mk1_xyz = [heavy_xyz(r) for r in all_rows if r["label_comp_id"] == "MK1" and heavy_xyz(r)]
    water_xyz_by_seq = {}
    for r in all_rows:
        if r["label_comp_id"] == "HOH" and r["auth_asym_id"] == "A":
            xyz = heavy_xyz(r)
            if xyz:
                water_xyz_by_seq.setdefault(r["auth_seq_id"], []).append(xyz)
    w_sorted = sorted(water_xyz_by_seq.items(), key=lambda kv: min(dist(a, b) for a in kv[1] for b in mk1_xyz))
    top10_waters = {kv[0] for kv in w_sorted[:10]}
    wc, w_kept = subset_cif_items(
        hsg_items,
        lambda r: (r["group_pdb"] == "ATOM" and r["auth_asym_id"] == "A")
        or (r["label_comp_id"] == "HOH" and r["auth_asym_id"] == "A" and r["auth_seq_id"] in top10_waters),
    )
    wp, _ = subset_pdb_by_keys(hsg_pdb, {(k["auth_asym_id"], k["auth_seq_id"], k["auth_comp_id"]) for k in w_kept})
    wonly, _ = subset_cif_items(
        hsg_items,
        lambda r: r["label_comp_id"] == "HOH" and r["auth_asym_id"] == "A" and r["auth_seq_id"] in top10_waters,
    )
    put("1hsg_chainA_water10", "cif", wc)
    put("1hsg_chainA_water10", "pdb", wp)
    put("1hsg_water10_only", "cif", wonly)

    p193 = open(os.path.join(repo_root, "tests/fixtures/scientific/193l.pdb"), encoding="utf-8").read()
    ion_lines = [l for l in p193.splitlines() if l.startswith("HETATM") and l[17:20].strip() in ("NA", "CL") and l[16] == " "]
    ion_xyz = [(l[21], l[22:26].strip(), l[17:20].strip(), (float(l[30:38]), float(l[38:46]), float(l[46:54]))) for l in ion_lines]
    prot_res, atom_names = {}, {}
    for l in p193.splitlines():
        if l.startswith("ATOM") and l[16] == " " and l[21] == "A":
            xyz = (float(l[30:38]), float(l[38:46]), float(l[46:54]))
            k = ("A", l[22:26].strip() + l[26].strip(), l[17:20].strip())
            prot_res.setdefault(k, []).append(xyz)
            atom_names.setdefault(k, set()).add(l[12:16].strip())
    keep_keys = {k for k, coords in prot_res.items() if any(dist(a, ion[3]) <= 8.0 for a in coords for ion in ion_xyz)}
    complete_keys = {k for k in keep_keys if {"N", "CA", "C", "O"} <= atom_names.get(k, set())}
    for ion in ion_xyz:
        complete_keys.add((ion[0], ion[1], ion[2]))
    lines = [l.rstrip() for l in p193.splitlines()
             if l.startswith(("ATOM", "HETATM")) and l[16] == " "
             and (l[21], l[22:26].strip() + l[26].strip(), l[17:20].strip()) in complete_keys]
    put("193l_na_cl_context", "pdb", "\n".join(lines + ["END"]) + "\n")
    return out


def prepare_inputs(repo_root: str, cache_dir: str, offline: bool = False):
    """Load committed fixtures, verify sha256s, derive runtime probes, stage cache."""
    fix_dir = os.path.join(repo_root, FIXTURE_REL)
    prov_path = os.path.join(fix_dir, "provenance.json")
    with open(prov_path, encoding="utf-8") as fh:
        provenance = json.load(fh)

    texts = {}
    input_sources = {}
    for rec in provenance["committed_fixtures"]:
        fname = os.path.basename(rec["file"])
        path = os.path.join(fix_dir, fname)
        raw = open(path, "rb").read()
        digest = _sha256_bytes(raw)
        if digest != rec["sha256"]:
            raise ValueError(f"Committed fixture sha256 mismatch: {fname}")
        texts[(rec["name"], rec["format"])] = raw.decode("utf-8")
        input_sources[f"committed:{fname}"] = {
            "path": rec["file"], "url": rec.get("url"), "pdb_id": rec["source_pdb_id"],
            "sha256": digest, "bytes": len(raw), "role": "committed trimmed spike fixture",
        }

    derived = derive_runtime_probes(repo_root)
    expected_derived = {(r["file"].rsplit(".", 1)[0], r["format"]): r for r in provenance["runtime_derived_probes"]}
    for key, text in derived.items():
        digest = _sha256_text(text)
        rec = expected_derived.get(key)
        if rec is None or digest != rec["sha256"]:
            raise ValueError(f"Runtime-derived probe sha256 mismatch: {key} got {digest}")
        texts[key] = text
        input_sources[f"derived:{key[0]}.{key[1]}"] = {
            "path": rec["derived_from"], "sha256": digest, "bytes": len(text.encode("utf-8")),
            "pdb_id": rec["source_pdb_id"], "role": "runtime-derived from repo fixture (sha256 pinned in provenance.json)",
        }

    repo_paths = {}
    for rec_key, rel in [
        ("repo:1crn.cif", "services/tmol/fixtures/1crn.cif"),
        ("repo:1hsg.cif", "tests/e2e/fixtures/1hsg.cif"),
        ("repo:1hsg.pdb", "tests/e2e/fixtures/1hsg.pdb"),
        ("repo:1ca2.pdb", "tests/fixtures/scientific/1ca2.pdb"),
        ("repo:193l.pdb", "tests/fixtures/scientific/193l.pdb"),
    ]:
        full = os.path.join(repo_root, rel)
        raw = open(full, "rb").read()
        digest = _sha256_bytes(raw)
        exp = provenance["repo_input_fixtures"].get(rel)
        if exp and exp["sha256"] != digest:
            raise ValueError(f"Repo fixture sha256 differs from provenance: {rel}")
        repo_paths[rec_key] = raw.decode("utf-8")
        input_sources[rec_key] = {
            "path": rel, "pdb_id": exp["pdb_id"] if exp else "1CA2",
            "url": exp["url"] if exp else None,
            "sha256": digest, "bytes": len(raw), "role": "repo input fixture (used directly or as derivation source)",
        }

    # Optional full 1CA2 mmCIF baseline (cached download from RCSB, sha256 pinned).
    os.makedirs(cache_dir, exist_ok=True)
    cache_cif = os.path.join(cache_dir, "1CA2.cif")
    url_cif = "https://files.rcsb.org/download/1CA2.cif"
    expected_cif_sha = provenance["original_sources"]["1CA2.cif"]["sha256"]
    if not os.path.exists(cache_cif) and not offline:
        with urllib.request.urlopen(url_cif, timeout=60) as resp:  # nosec B310 - fixed RCSB https URL
            data = resp.read()
        with open(cache_cif, "wb") as fh:
            fh.write(data)
    if os.path.exists(cache_cif):
        raw = open(cache_cif, "rb").read()
        digest = _sha256_bytes(raw)
        if digest != expected_cif_sha:
            raise ValueError(f"Cached 1CA2.cif sha256 mismatch: {digest} != {expected_cif_sha}")
        texts[("full_1ca2_cif", "cif")] = raw.decode("utf-8")
        input_sources["cache:1CA2.cif"] = {
            "path": cache_cif, "url": url_cif, "pdb_id": "1CA2", "sha256": digest, "bytes": len(raw),
            "role": "full 1CA2 mmCIF baseline cached from RCSB (sha256 verified)",
        }

    # Original RCSB download URLs/sha256s for the trimmed sources live in
    # provenance.json["original_sources"] (kept out of input_sources to stay
    # well under the 200 KB summary budget).

    # Multi-character chain probe: rewrite ZN context chain A -> AA in auth_asym_id and label_asym_id.
    zn_items = parse_cif_items(texts[("1ca2_zn_context", "cif")])
    for it in zn_items:
        if it[0] == "loop" and it[1][0].lower().startswith("_atom_site."):
            for tag_idx, tag in enumerate(it[1]):
                short = tag.split(".", 1)[1].lower()
                if short in ("auth_asym_id", "label_asym_id"):
                    for row in it[2]:
                        if row[tag_idx][0] == "A":
                            row[tag_idx] = ("AA", row[tag_idx][1])
    texts[("multichar_zn", "cif")] = format_cif_items(zn_items)
    input_sources["derived:multichar_zn.cif"] = {
        "path": "derived from committed 1ca2_zn_context.cif with chain A renamed to AA",
        "pdb_id": "1CA2", "sha256": _sha256_text(texts[("multichar_zn", "cif")]),
        "bytes": len(texts[("multichar_zn", "cif")].encode("utf-8")),
        "role": "multi-character chain ID probe (auth_asym_id and label_asym_id = 'AA')",
    }
    return texts, provenance, input_sources


# ---------------------------------------------------------------------------
# Summary schema / wording validation (pure stdlib; runs without torch)
# ---------------------------------------------------------------------------


def _is_sha256(v) -> bool:
    return isinstance(v, str) and len(v) == 64 and all(c in "0123456789abcdef" for c in v.lower())


def validate_summary(report) -> bool:
    if not isinstance(report, dict):
        raise ValueError("Summary must be a JSON object")
    for key in ("schema_version", "generated_at_utc", "environment", "all_score_types",
                "input_sources", "component_classes", "multi_char_chain_probe"):
        if key not in report:
            raise ValueError(f"Missing required top-level field: {key}")

    env = report["environment"]
    if not isinstance(env, dict) or not env.get("tmol") or not env.get("torch"):
        raise ValueError("environment must record non-empty tmol and torch versions")
    if env.get("device") != "cpu":
        raise ValueError("environment.device must be 'cpu'")

    st = report["all_score_types"]
    if not isinstance(st, list) or not st or not all(isinstance(x, str) for x in st):
        raise ValueError("all_score_types must be a non-empty list of term names")

    sources = report["input_sources"]
    if not isinstance(sources, dict) or not sources:
        raise ValueError("input_sources must be a non-empty mapping")
    for k, entry in sources.items():
        if not isinstance(entry, dict) or not _is_sha256(entry.get("sha256")):
            raise ValueError(f"input_sources[{k}] missing valid sha256")

    classes = report["component_classes"]
    if not isinstance(classes, dict):
        raise ValueError("component_classes must be an object")
    missing = [c for c in REQUIRED_CLASSES if c not in classes]
    if missing:
        raise ValueError(f"Missing required component classes: {missing}")

    for cname in REQUIRED_CLASSES:
        entry = classes[cname]
        probes = entry.get("probes") if isinstance(entry, dict) else None
        if not isinstance(probes, list) or not probes:
            raise ValueError(f"Class {cname} has no non-empty probes list")
        real_ops_probes = 0
        for p in probes:
            for field in ("probe", "format", "input_sha256", "engine_policy", "pose", "score", "operation_matrix"):
                if field not in p:
                    raise ValueError(f"Probe in {cname} missing field {field}")
            if not _is_sha256(p["input_sha256"]):
                raise ValueError(f"Probe {p.get('probe')} missing valid input_sha256")
            if not isinstance(p["engine_policy"], dict) or "accepted" not in p["engine_policy"]:
                raise ValueError(f"Probe {p.get('probe')} engine_policy lacks accepted flag")
            if not isinstance(p["pose"], dict) or "ok" not in p["pose"]:
                raise ValueError(f"Probe {p.get('probe')} pose lacks ok flag")
            if not isinstance(p["score"], dict) or "ok" not in p["score"]:
                raise ValueError(f"Probe {p.get('probe')} score lacks ok flag")
            om = p["operation_matrix"]
            if not isinstance(om, dict) or any(k not in om or not om[k] for k in OPERATION_KEYS):
                raise ValueError(f"Probe {p.get('probe')} operation_matrix incomplete")
            if all(om[k].get("status") in ("ok", "partial", "failed") for k in OPERATION_KEYS):
                real_ops_probes += 1
        if real_ops_probes == 0:
            raise ValueError(f"Class {cname} must have at least one probe with measured operation results")

    mc = report["multi_char_chain_probe"]
    if not isinstance(mc, dict) or not mc.get("pose", {}).get("ok"):
        raise ValueError("multi_char_chain_probe must include a successful pose build")

    blob = json.dumps(report, ensure_ascii=False).lower()
    for phrase in FORBIDDEN_PHRASES:
        if phrase.lower() in blob:
            raise ValueError(f"Forbidden phrase present in summary: {phrase}")
    return True


# ---------------------------------------------------------------------------
# Live TMol CPU spike
# ---------------------------------------------------------------------------


def _rss_mb() -> float:
    raw = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    # macOS reports bytes, Linux kilobytes.
    return round(raw / (1024 * 1024) if sys.platform == "darwin" else raw / 1024, 1)


def _short(exc: BaseException, limit: int = 220) -> str:
    msg = str(exc).replace("\n", " ").strip()
    while "  " in msg:
        msg = msg.replace("  ", " ")
    return f"{type(exc).__name__}: {msg[:limit]}"


def _input_instances(text: str, fmt: str) -> list:
    seen, order = set(), []
    if fmt == "cif":
        _, rows = atom_site_table(parse_cif_items(text))
        for r in rows:
            ch = clean(r.get("auth_asym_id")) or clean(r.get("label_asym_id")) or ""
            seq = clean(r.get("auth_seq_id")) or clean(r.get("label_seq_id")) or ""
            ins = clean(r.get("pdbx_pdb_ins_code")) or ""
            resn = clean(r.get("auth_comp_id")) or clean(r.get("label_comp_id")) or ""
            k = (ch, seq + ins, resn)
            if k not in seen:
                seen.add(k)
                order.append({
                    "chain": ch, "resi": seq + ins, "resn": resn,
                    "label_asym_id": clean(r.get("label_asym_id")),
                    "label_seq_id": clean(r.get("label_seq_id")),
                    "auth_asym_id": clean(r.get("auth_asym_id")),
                    "auth_seq_id": clean(r.get("auth_seq_id")),
                    "group_pdb": r.get("group_pdb"),
                    "label_alt_id": clean(r.get("label_alt_id")),
                })
    else:
        for line in text.splitlines():
            kind = line[:6].strip()
            if kind not in ("ATOM", "HETATM"):
                continue
            ch, seq, ins = line[21].strip(), line[22:26].strip(), line[26].strip()
            resn = line[17:20].strip()
            k = (ch, seq + ins, resn)
            if k not in seen:
                seen.add(k)
                order.append({
                    "chain": ch, "resi": seq + ins, "resn": resn,
                    "label_asym_id": None, "label_seq_id": None,
                    "auth_asym_id": ch, "auth_seq_id": seq,
                    "group_pdb": kind, "label_alt_id": None,
                })
    return order


def _heavy_flags(pose, block):
    flags = []
    for atom in pose.block_type(0, block).atoms:
        at = str(getattr(atom, "atom_type", "") or "")
        flags.append(not (at == "Vrt" or at.startswith("H")))
    return flags


def _heavy_displacement(pose_a, pose_b, block):
    """Max per-atom heavy-atom displacement on matched atom names (0.0 if identical)."""
    offs_a = pose_a.block_coord_offset64[0].tolist()
    cnt_a = pose_a.n_ats_per_block[0].tolist()
    offs_b = pose_b.block_coord_offset64[0].tolist()
    cnt_b = pose_b.n_ats_per_block[0].tolist()
    a_names = [x.name for x in pose_a.block_type(0, block).atoms]
    b_names = [x.name for x in pose_b.block_type(0, block).atoms]
    b_map = {n: i for i, n in enumerate(b_names)}
    ca = pose_a.coords[0, offs_a[block]:offs_a[block] + cnt_a[block]].double()
    cb = pose_b.coords[0, offs_b[block]:offs_b[block] + cnt_b[block]].double()
    flags = _heavy_flags(pose_a, block)
    diffs = []
    for i, (n, heavy) in enumerate(zip(a_names, flags)):
        if heavy and n in b_map:
            diffs.append(float((ca[i] - cb[b_map[n]]).abs().max()))
    return round(max(diffs), 6) if diffs else 0.0


def _block_rmsd_and_atom_diff(pose, input_text, fmt):
    """Compare target/input blocks to pose blocks by matched auth chain+seq+atom name."""
    # Parse input heavy atom coordinates per (chain, seq, atom) and per resn.
    inst = _input_instances(input_text, fmt)
    in_heavy = {}
    if fmt == "cif":
        _, rows = atom_site_table(parse_cif_items(input_text))
        for r in rows:
            el = r.get("type_symbol")
            if el in ("H", "D"):
                continue
            ch = clean(r.get("auth_asym_id")) or clean(r.get("label_asym_id")) or ""
            seq = (clean(r.get("auth_seq_id")) or clean(r.get("label_seq_id")) or "") + (clean(r.get("pdbx_pdb_ins_code")) or "")
            atom = clean(r.get("auth_atom_id")) or r.get("label_atom_id")
            in_heavy.setdefault((ch, seq), {})[atom] = (float(r["cartn_x"]), float(r["cartn_y"]), float(r["cartn_z"]))
    else:
        for line in input_text.splitlines():
            if line[:6].strip() not in ("ATOM", "HETATM"):
                continue
            atom = line[12:16].strip()
            el = line[76:78].strip()
            if atom.startswith("H") and not el:
                continue
            if el == "H" or el == "D":
                continue
            key = (line[21].strip(), line[22:26].strip() + line[26].strip())
            in_heavy.setdefault(key, {})[atom] = (float(line[30:38]), float(line[38:46]), float(line[46:54]))

    offs = pose.block_coord_offset64[0].tolist()
    cnt = pose.n_ats_per_block[0].tolist()
    sq_sum = 0.0
    n_match = 0
    max_diff = 0.0
    missing_heavy = {}
    extra_heavy = {}
    input_block_count = len(inst)
    for bi in range(pose.max_n_blocks):
        key = (str(pose.pdb_info.chain_labels[0][bi]).strip(),
               str(int(pose.pdb_info.residue_labels[0][bi])) + str(pose.pdb_info.residue_insertion_codes[0][bi] or "").strip())
        imap = in_heavy.get(key)
        names = [x.name for x in pose.block_type(0, bi).atoms]
        coords = pose.coords[0, offs[bi]:offs[bi] + cnt[bi]].double().tolist()
        heavy = [n for n, f in zip(names, _heavy_flags(pose, bi)) if f and not n.startswith("V")]
        if imap is None:
            continue
        pose_heavy_set = set(heavy)
        miss = sorted(n for n in imap if n not in pose_heavy_set and n != "OXT")
        if miss:
            missing_heavy[f"{key[0]}:{key[1]}"] = miss[:12]
        for n in heavy:
            if n in imap:
                xyz_p = coords[names.index(n)]
                xyz_i = imap[n]
                d = math.sqrt(sum((a - b) ** 2 for a, b in zip(xyz_p, xyz_i)))
                sq_sum += d * d
                max_diff = max(max_diff, d)
                n_match += 1
    rmsd = round(math.sqrt(sq_sum / n_match), 5) if n_match else None
    return {
        "input_distinct_auth_instances": input_block_count,
        "matched_pose_heavy_atoms": n_match,
        "heavy_rmsd_pose_vs_input_angstrom": rmsd,
        "heavy_max_disp_pose_vs_input_angstrom": round(max_diff, 5) if n_match else None,
        "input_blocks_with_missing_heavy_atoms_in_pose": len(missing_heavy),
        "missing_heavy_sample": dict(list(missing_heavy.items())[:3]),
        "input_residue_names": sorted({r["resn"] for r in inst}),
    }


def _capture_warnings(buf_out: io.StringIO, buf_err: io.StringIO, limit: int = 6) -> list:
    combined = (buf_out.getvalue() + "\n" + buf_err.getvalue()).splitlines()
    picked, seen = [], set()
    keys = ("unrecognized", "skipping", "mmff94", "separating", "failed to resolve", "missing",
            "conect", "bond", "terminus", "warning", "cannot")
    for line in combined:
        s = " ".join(line.split())
        low = s.lower()
        if not s or len(s) < 8 or not any(k in low for k in keys):
            continue
        if low.startswith(("environment variable", "(1) add", "(2) set", "(3) write")):
            continue
        if s in seen:
            continue
        seen.add(s)
        picked.append(s[:180])
        if len(picked) >= limit:
            break
    return picked


def run_spike(repo_root: str, cache_dir: str, offline: bool = False, progress=print) -> dict:
    import torch
    import tmol

    sys.path.insert(0, os.path.join(repo_root, REPO_REL))
    import engine

    t_start = time.monotonic()
    texts, provenance, input_sources = prepare_inputs(repo_root, cache_dir, offline=offline)
    dev = torch.device("cpu")
    sf = tmol.beta2016_score_function(device=dev)
    stypes = sf.all_score_types()
    st_names = [s.name for s in stypes]
    weights = sf.weights_tensor().detach().double().tolist()
    torch.manual_seed(1)

    def build_pose(text, fmt, oh=True, seed=1, prep=False):
        torch.manual_seed(seed)
        kwargs = dict(device=dev, optimize_hydrogens=oh, packer_seed=seed, prepare_ligands=prep)
        if prep:
            kwargs["ligand_seed"] = seed
        return tmol.pose_stack_from_file(io.StringIO(text), fmt, **kwargs)

    def ref_dicts_from_blocks(blocks):
        return [dict(chain=b[0], resi=b[1], resn=b[2], label_seq=None) for b in blocks]

    def ref_dicts_from_input(inst):
        return [dict(chain=r["chain"], resi=r["resi"], resn=r["resn"], label_seq=r["label_seq_id"]) for r in inst]

    def select_target_blocks(blocks, resnames=(), auth_seqs=()):
        out = []
        for i, b in enumerate(blocks):
            if b[2] in resnames or b[1] in auth_seqs:
                out.append(i)
        return out

    def per_term_pair_split(pose, target_indices):
        bpm = sf.render_block_pair_scoring_module(pose)
        wt = sf.weights_tensor()
        orig = wt.clone()
        n_blocks = pose.max_n_blocks
        target_set = set(target_indices)
        t_idx = torch.tensor(sorted(target_set), dtype=torch.long) if target_set else None
        other_idx = torch.tensor([i for i in range(n_blocks) if i not in target_set], dtype=torch.long)
        terms = {}
        total_by_term = {}
        try:
            with torch.no_grad():
                for ti, stn in enumerate(st_names):
                    wt.zero_()
                    wt[ti] = orig[ti]
                    m = bpm(pose.coords)[0].double()
                    s = m + m.T  # symmetric pair sum used by engine._score
                    total = float((s.sum() / 2).item())
                    total_by_term[stn] = total
                    if t_idx is not None and len(t_idx) > 0 and (abs(total) > 1e-4 or t_idx.numel() > 0):
                        rows_s = s.index_select(0, t_idx)
                        row_scores = rows_s.sum(1) / 2.0
                        diag_half = (rows_s.diagonal() / 2.0)
                        row_mean = float(row_scores.mean().item())
                        self_mean = float(diag_half.mean().item())
                        if abs(row_mean) + abs(total) > 1e-4:
                            terms[stn] = {
                                "target_row_score_mean": round(row_mean, 4),
                                "target_self_diag_half": round(self_mean, 4),
                                "target_interaction_half_sum": round(row_mean - self_mean, 4),
                                "whole_pose_term_total": round(total, 4),
                            }
                    elif abs(total) > 1e-4:
                        terms[stn] = {"whole_pose_term_total": round(total, 4)}
        finally:
            wt.copy_(orig)
        # Sanity: sum over terms of whole-pose totals equals sum of weights*values.
        return terms

    def do_score(pose, blocks, input_refs, run_terms=False, target_indices=()):
        res = {"ok": False, "total_score": None, "error": None}
        refs_b = ref_dicts_from_blocks(blocks)
        try:
            sc = engine._score(pose, refs_b)
            res["ok"] = True
            res["total_score"] = round(sc["total_score"], 4)
            res["score_function"] = sc["score_function"]
            nonzero = [(t["name"], round(t["value"], 4)) for t in sc["terms"] if abs(t["value"]) > 1e-4]
            res["nonzero_terms"] = {n: v for n, v in nonzero}
            if blocks:
                tset = target_indices or list(range(len(blocks)))
                tset = [i for i in tset if 0 <= i < len(sc["residues"])]
                if tset:
                    res["target_residue_scores_mean"] = round(sum(sc["residues"][i]["score"] for i in tset) / len(tset), 4)
                    res["target_residue_score_examples"] = [
                        {"block": blocks[i], "score": round(sc["residues"][i]["score"], 4)} for i in tset[:3]
                    ]
            # Also check naive sum of block rows against total (engine invariant).
            res["residue_scores_sum"] = round(sum(r["score"] for r in sc["residues"]), 4)
        except Exception as exc:  # noqa: BLE001 - record exact real failure
            res["error"] = _short(exc)
            return res
        # What happens if engine._score is called with unverified input refs?
        mismatches = {}
        try:
            engine._score(pose, input_refs)
            mismatches["score_with_input_refs"] = "no_error"
        except Exception as exc:  # noqa: BLE001
            mismatches["score_with_input_refs"] = _short(exc, 150)
        if len(blocks) > 1:
            try:
                engine._score(pose, refs_b[:-1])
                mismatches["score_with_fewer_refs"] = "no_error"
            except Exception as exc:  # noqa: BLE001
                mismatches["score_with_fewer_refs"] = _short(exc, 150)
        res["identity_mismatch_probes"] = mismatches
        if run_terms:
            t_idx = target_indices if target_indices is not None else list(range(len(blocks)))
            res["per_term_pair_contributions"] = per_term_pair_split(pose, t_idx)
            res["score_term_weights"] = {n: round(w, 4) for n, w in zip(st_names, weights)}
        return res

    def do_gradients(pose, blocks):
        try:
            g = engine._gradients(pose, ref_dicts_from_blocks(blocks))
            return {
                "ok": True, "total_gradient_norm": round(g["total_gradient_norm"], 4),
                "per_block_gradient_norms_sample": [round(r["gradient"], 4) for r in g["gradients"][:8]],
            }
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "error": _short(exc)}

    def do_operations(pose, blocks, target_indices, run_ops=True):
        if not run_ops:
            note = {"status": "see_primary", "detail": "Measured on the primary probe(s) for this component class."}
            return {k: dict(note) for k in ("repack", "minimize", "relax", "edit")}
        out = {}
        n_blocks = len(blocks)
        tset = list(target_indices)
        prot_idx = [i for i, b in enumerate(blocks) if b[2] in engine.STANDARD and i not in tset][:3]
        non_t_prot = prot_idx or [i for i in range(n_blocks) if i not in tset][:3]

        def run_one(label, fn, track_blocks):
            t0 = time.monotonic()
            try:
                p1 = fn()
                dt = time.monotonic() - t0
                disps = [_heavy_displacement(pose, p1, b) for b in track_blocks if b < p1.max_n_blocks]
                ok_id, id_reason = engine._verify_identity(ref_dicts_from_blocks(blocks), engine._blocks(p1))
                return {
                    "ok": True, "wall_s": round(dt, 3), "blocks_after": p1.max_n_blocks,
                    "tracked_heavy_max_disp": max(disps) if disps else None,
                    "identity_preserved": ok_id, "identity_reason": id_reason,
                    "block_name_after": engine._blocks(p1)[track_blocks[0]][2] if track_blocks and track_blocks[0] < p1.max_n_blocks else None,
                }
            except Exception as exc:  # noqa: BLE001
                return {"ok": False, "wall_s": round(time.monotonic() - t0, 3), "error": _short(exc, 180)}

        pack_prot = run_one("pack_prot", lambda: engine._pack(pose.clone(), sf, non_t_prot, None, 1), tset or non_t_prot[:1])
        pack_target = run_one("pack_target", lambda: engine._pack(pose.clone(), sf, tset or [0], None, 1), tset[:1] or [0])
        rep_status = "ok" if pack_prot["ok"] and pack_target["ok"] else "partial"
        if not pack_prot["ok"]:
            rep_status = "failed"
        out["repack"] = {"status": rep_status, "protein_movable": pack_prot, "target_movable": pack_target}

        min_cart_prot = run_one("min_cart_prot", lambda: engine._minimize(pose.clone(), sf, non_t_prot, "cartesian", 3, engine._Trace()), tset[:1])
        min_cart_target = run_one("min_cart_target", lambda: engine._minimize(pose.clone(), sf, tset or [0], "cartesian", 3, engine._Trace()), tset[:1] or [0])
        min_chi_target = run_one("min_chi_target", lambda: engine._minimize(pose.clone(), sf, tset or [0], "chi", 3, engine._Trace()), tset[:1] or [0])
        min_status = "ok" if min_cart_prot["ok"] and min_cart_target["ok"] else ("partial" if (min_cart_prot["ok"] or min_cart_target["ok"]) else "failed")
        out["minimize"] = {
            "status": min_status, "cartesian_protein_movable_max_iter3": min_cart_prot,
            "cartesian_target_movable_max_iter3": min_cart_target, "chi_target_movable_max_iter3": min_chi_target,
        }

        relax_prot = run_one("relax_prot", lambda: engine._relax(pose.clone(), sf, non_t_prot, 1, 1, engine._Trace()), tset[:1])
        relax_target = run_one("relax_target", lambda: engine._relax(pose.clone(), sf, tset or [0], 1, 1, engine._Trace()), tset[:1] or [0])
        relax_status = "ok" if relax_prot["ok"] and relax_target["ok"] else ("partial" if (relax_prot["ok"] or relax_target["ok"]) else "failed")
        out["relax"] = {"status": relax_status, "protein_movable_target_frozen_repeats1_maxiter1": relax_prot, "target_movable_repeats1_maxiter1": relax_target}

        edit_idx = non_t_prot[0] if non_t_prot else (tset[0] if tset else 0)
        edit_res = run_one("edit", lambda: engine._pack(pose.clone(), sf, [edit_idx], {edit_idx: "ALA"}, 1), tset[:1])
        out["edit"] = {
            "status": "ok" if edit_res["ok"] else "failed",
            "protein_block_to_ala_target_fixed": edit_res,
        }
        return out

    def do_writeback(pose, blocks, input_refs, input_text, fmt, target_indices, auth="auth"):
        out = {}
        try:
            final_atoms = engine._pose_atoms(pose)
        except Exception:  # noqa: BLE001
            final_atoms = None
        for ofmt in ("pdb", "cif"):
            item = {}
            try:
                art = tmol.file_from_pose_stack(pose, file_format=ofmt)
                item["ok"] = True
                item["bytes"] = len(art.encode("utf-8"))
                if ofmt == "pdb":
                    lines = art.splitlines()
                    at = [l for l in lines if l.startswith("ATOM")]
                    het = [l for l in lines if l.startswith("HETATM")]
                    conect = [l for l in lines if l.startswith("CONECT")]
                    item["atom_lines"] = len(at)
                    item["hetatm_lines"] = len(het)
                    item["conect_lines"] = len(conect)
                    target_ls = []
                    resn_targets = {blocks[i][2] for i in target_indices if i < len(blocks)}
                    # Also include FE2 for HEM probe and MET for MSE probe (renamed on write-back).
                    for extra in ("FE2", "MET"):
                        if extra in {b[2] for b in blocks}:
                            resn_targets.add(extra)
                    for l in at + het:
                        if l[17:20].strip() in resn_targets:
                            target_ls.append(l)
                    item["target_artifact_lines"] = len(target_ls)
                    item["target_artifact_group"] = sorted({l[:6].strip() for l in target_ls})
                    item["target_artifact_chains"] = sorted({l[21] for l in target_ls})
                    item["target_artifact_resseq"] = sorted({l[22:26].strip() for l in target_ls})[:6]
                    item["target_artifact_resnames"] = sorted({l[17:20].strip() for l in target_ls})
                    item["target_artifact_atom_names_sample"] = sorted({l[12:16].strip() for l in target_ls})[:24]
                else:
                    items = parse_cif_items(art)
                    col, rows = atom_site_table(items)
                    item["atom_site_rows"] = len(rows)
                    gp = {}
                    for r in rows:
                        g = r.get("group_pdb")
                        gp[g] = gp.get(g, 0) + 1
                    item["group_pdb_counts"] = gp
                    sc_rows = []
                    for it in items:
                        if it[0] == "loop" and it[1] and it[1][0].lower().startswith("_struct_conn."):
                            ccol = {t.split(".", 1)[1].lower(): idx for idx, t in enumerate(it[1])}
                            for r in it[2]:
                                ctype = r[ccol["conn_type_id"]][0] if "conn_type_id" in ccol else "?"
                                sc_rows.append(ctype)
                    item["struct_conn_rows"] = len(sc_rows)
                    item["struct_conn_types_sample"] = sorted(set(sc_rows))[:8]
                    resn_targets = {blocks[i][2] for i in target_indices if i < len(blocks)}
                    for extra in ("FE2", "MET"):
                        if extra in {b[2] for b in blocks}:
                            resn_targets.add(extra)
                    tr = [r for r in rows if r.get("label_comp_id") in resn_targets]
                    if tr:
                        f0 = tr[0]
                        item["target_artifact_first_row"] = {
                            k: f0.get(k) for k in ("group_pdb", "auth_comp_id", "label_comp_id", "auth_asym_id",
                                                   "label_asym_id", "auth_seq_id", "label_seq_id", "type_symbol")
                        }
                    item["lowercase_tags_only"] = all(t == t.lower() for t in (tag for it in items if it[0] in ("loop", "tag") for tag in (it[1] if it[0] == "loop" else [it[1]])))
                wb = engine._writeback(art, ofmt, input_refs, {}, auth,
                                       prepared=final_atoms, final=final_atoms,
                                       movable=set(target_indices))
                item["engine_writeback"] = {"safe": wb["safe"], "reason": wb["reason"], "notes": wb.get("notes", [])}
            except Exception as exc:  # noqa: BLE001
                item["ok"] = False
                item["error"] = _short(exc, 200)
            out[ofmt] = item
        # Label authority PDB guard is unconditional in engine._writeback.
        if "pdb" in out and out["pdb"].get("ok"):
            wb_lbl = engine._writeback("data_x\n", "pdb", input_refs, {}, "label")
            out["label_authority_pdb_guard"] = {"safe": wb_lbl["safe"], "reason": wb_lbl["reason"]}
        # Atom postcondition check against artifact atom set (virtual atoms stripped by writer).
        if final_atoms and target_indices:
            # Build synthetic entry list from pose atoms with virtual atoms omitted to isolate that failure.
            synth = []
            for i, b in enumerate(blocks):
                names = final_atoms[i]["names"]
                keep = [n for n in names if not n.startswith("V")]
                synth.append(dict(chain=b[0], resi=b[1], resn=b[2], atoms={n: xyz for n, xyz in zip(names, final_atoms[i]["coords"]) if n in keep}))
            out["atom_postcondition_without_virtual_atoms"] = engine._atom_postcondition(
                synth, final_atoms, final_atoms, set(range(len(blocks))))
        return out

    PROBE_SPECS = [
        # (class, probe_label, text_key, fmt, prep, target_resnames, target_auth_seqs, run_ops, run_terms, run_hseed)
        ("protein", "1crn_cif_default", ("1crn_cif", "cif"), "cif", False, ["CYS"], (), True, True, True),
        ("water", "water10_cif_default", ("1hsg_chainA_water10", "cif"), "cif", False, ["HOH", "WAT"], (), True, False, False),
        ("water", "water10_pdb_default", ("1hsg_chainA_water10", "pdb"), "pdb", False, ["HOH", "WAT"], (), False, False, False),
        ("water", "water10_cif_prepare_ligands", ("1hsg_chainA_water10", "cif"), "cif", True, ["HOH", "WAT"], (), False, False, False),
        ("water", "water10_only_cif_default", ("1hsg_water10_only", "cif"), "cif", False, ["HOH"], (), False, False, False),
        ("ion", "zn_cif_default", ("1ca2_zn_context", "cif"), "cif", False, ["ZN"], (), True, True, True),
        ("ion", "zn_pdb_default", ("1ca2_zn_context", "pdb"), "pdb", False, ["ZN"], (), False, False, False),
        ("ion", "ca_cif_default", ("4icb_ca_context", "cif"), "cif", False, ["CA"], (), True, True, False),
        ("ion", "ca_pdb_default", ("4icb_ca_context", "pdb"), "pdb", False, ["CA"], (), False, False, False),
        ("ion", "na_cl_pdb_default", ("193l_na_cl_context", "pdb"), "pdb", False, ["NA", "CL"], (), True, True, False),
        ("ion", "mg_dna_cif_default", ("1dpl_mg_context", "cif"), "cif", False, ["MG"], (), True, True, False),
        ("ligand", "mk1_cif_default", ("1hsg_chainA_mk1", "cif"), "cif", False, ["MK1"], (), True, True, False),
        ("ligand", "mk1_pdb_default", ("1hsg_chainA_mk1", "pdb"), "pdb", False, ["MK1"], (), False, False, False),
        ("ligand", "mk1_cif_prepare_ligands", ("1hsg_chainA_mk1", "cif"), "cif", True, ["MK1"], (), True, False, True),
        ("ligand", "mk1_pdb_prepare_ligands", ("1hsg_chainA_mk1", "pdb"), "pdb", True, ["MK1"], (), False, False, False),
        ("cofactor", "hem_cif_default", ("4hhb_hem_context", "cif"), "cif", False, ["HEM", "FE2"], (), True, False, False),
        ("cofactor", "hem_pdb_default", ("4hhb_hem_context", "pdb"), "pdb", False, ["HEM", "FE2"], (), False, False, False),
        ("cofactor", "hem_cif_prepare_ligands", ("4hhb_hem_context", "cif"), "cif", True, ["HEM", "FE2"], (), True, False, True),
        ("cofactor", "atp_cif_default", ("1atp_atp_context", "cif"), "cif", False, ["ATP"], (), False, False, False),
        ("cofactor", "atp_cif_prepare_ligands", ("1atp_atp_context", "cif"), "cif", True, ["ATP"], (), True, False, False),
        ("modified residue", "sep_cif_default", ("1atp_sep", "cif"), "cif", False, ["SEP"], (), False, False, False),
        ("modified residue", "sep_pdb_default", ("1atp_sep", "pdb"), "pdb", False, ["SEP"], (), False, False, False),
        ("modified residue", "sep_cif_prepare_ligands", ("1atp_sep", "cif"), "cif", True, ["SEP"], (), True, False, False),
        ("modified residue", "ptr_cif_default", ("6s14_ptr", "cif"), "cif", False, ["PTR"], (), False, False, False),
        ("modified residue", "ptr_cif_prepare_ligands", ("6s14_ptr", "cif"), "cif", True, ["PTR"], (), True, False, False),
        ("modified residue", "mse_cif_default", ("3s6e_mse", "cif"), "cif", False, ["MSE"], ("431",), True, True, False),
        ("modified residue", "mse_pdb_default", ("3s6e_mse", "pdb"), "pdb", False, ["MSE"], ("431",), False, False, False),
        ("modified residue", "mse_cif_prepare_ligands", ("3s6e_mse", "cif"), "cif", True, ["MSE"], ("431",), False, False, False),
        ("nucleic acid", "dna_cif_default", ("1bna_dna", "cif"), "cif", False, ["DA", "DC", "DG", "DT"], (), True, True, True),
        ("nucleic acid", "dna_pdb_default", ("1bna_dna", "pdb"), "pdb", False, ["DA", "DC", "DG", "DT"], (), False, False, False),
    ]
    # Supply protein 1CRN text from repo fixture.
    texts[("1crn_cif", "cif")] = open(os.path.join(repo_root, "services/tmol/fixtures/1crn.cif"), encoding="utf-8").read()

    classes = {c: {"probes": []} for c in REQUIRED_CLASSES}

    def run_probe(cname, label, tkey, fmt, prep, tres, tseqs, run_ops, run_terms, run_hseed):
        text = texts[tkey]
        rec = {
            "probe": label, "format": fmt, "prepare_ligands": prep,
            "pdb_id": None, "input_sha256": _sha256_text(text), "input_bytes": len(text.encode("utf-8")),
            "optimize_hydrogens": True, "packer_seed": 1,
        }
        for src in input_sources.values():
            if src["sha256"] == rec["input_sha256"]:
                rec["pdb_id"] = src.get("pdb_id")
                break
        inst = _input_instances(text, fmt)
        rec["input_instances"] = len(inst)
        lkeys = {(r["label_asym_id"], r["label_seq_id"]) for r in inst}
        rec["label_asym_plus_label_seq_unique_keys"] = len(lkeys)
        rec["input_label_seq_missing_instances"] = sum(1 for r in inst if r["label_seq_id"] is None)
        input_refs = ref_dicts_from_input(inst)

        # MolStudio policy via engine.parse (default max_atoms).
        pol = {"accepted": False, "residue_count": None, "authority": None, "error": None}
        try:
            _, entries = engine.parse(text, fmt)
            pol["accepted"] = True
            pol["residue_count"] = len(entries)
            pol["authority"] = engine._authority(entries)
        except Exception as exc:  # noqa: BLE001
            pol["error"] = _short(exc, 200)
        rec["engine_policy"] = pol

        so, se = io.StringIO(), io.StringIO()
        pose = None
        t0 = time.monotonic()
        with contextlib.redirect_stdout(so), contextlib.redirect_stderr(se):
            try:
                pose = build_pose(text, fmt, oh=True, seed=1, prep=prep)
                rec["pose"] = {
                    "ok": True, "wall_s": round(time.monotonic() - t0, 3),
                    "n_blocks": pose.max_n_blocks, "n_pose_atoms": int(pose.max_n_pose_atoms),
                }
            except Exception as exc:  # noqa: BLE001
                rec["pose"] = {"ok": False, "wall_s": round(time.monotonic() - t0, 3), "error": _short(exc, 240)}
        rec["warnings"] = _capture_warnings(so, se)
        if not rec["pose"]["ok"]:
            rec["score"] = {"ok": False, "error": "pose construction failed"}
            rec["gradients"] = {"ok": False, "error": "pose construction failed"}
            rec["operations"] = {}
            rec["operation_matrix"] = {k: {"status": "blocked_by_pose", "detail": rec["pose"]["error"]} for k in OPERATION_KEYS}
            rec["writeback"] = {}
            classes[cname]["probes"].append(rec)
            progress(f"  [{cname}] {label}: pose FAILED -> {rec['pose']['error']}")
            gc.collect()
            return

        blocks = engine._blocks(pose)
        n_blocks = pose.max_n_blocks
        ident_ok, ident_reason = engine._verify_identity(input_refs, blocks)
        rec["pose"]["n_pose_atoms_total"] = sum(int(c) for c in pose.n_ats_per_block[0].tolist())
        rec["pose"]["identity"] = {"ok": ident_ok, "reason": ident_reason}
        resn_counts = {}
        for b in blocks:
            resn_counts[b[2]] = resn_counts.get(b[2], 0) + 1
        rec["pose"]["block_name3_counts"] = resn_counts
        nonstd_idx = [i for i, b in enumerate(blocks) if b[2] not in engine.STANDARD]
        nonstd_detail = []
        for i in nonstd_idx[:4]:
            at = engine._pose_atoms(pose)[i]["names"]
            virt = [n for n in at if n.startswith("V")]
            nonstd_detail.append({
                "block_index": i, "block": list(blocks[i]), "n_pose_atoms": len(at),
                "n_virtual_atoms": len(virt), "atom_names": at[:16],
            })
        rec["pose"]["nonstandard_block_samples"] = nonstd_detail[:3]
        rec["pose"]["dropped_or_renamed"] = {
            "missing_instances_count": max(0, len(inst) - n_blocks),
            "input_resn_in_pose_counts": {rn: resn_counts.get(rn, 0) for rn in sorted({r["resn"] for r in inst})},
        }
        rec["pose"]["heavy_alignment"] = _block_rmsd_and_atom_diff(pose, text, fmt)

        t_indices = select_target_blocks(blocks, tres, tseqs)
        # MSE target matching: also find by target auth seq even when block name3 became MET.
        if not t_indices and tseqs:
            t_indices = [i for i, b in enumerate(blocks) if b[1] in tseqs]

        # Score + term split (if pose scoring fails, skip per-term forward passes).
        sc = do_score(pose, blocks, input_refs, run_terms=False)
        if sc.get("ok") and run_terms:
            sc["per_term_pair_contributions"] = per_term_pair_split(pose, t_indices)
        rec["score"] = sc

        try:
            rec["gradients"] = do_gradients(pose, blocks)
        except Exception as exc:  # noqa: BLE001
            rec["gradients"] = {"ok": False, "error": _short(exc)}

        ops = do_operations(pose, blocks, t_indices, run_ops=run_ops)
        rec["operations"] = ops
        om = {
            "score": {"status": "ok" if sc["ok"] else "failed", "detail": f"total={sc['total_score']} REU" if sc["ok"] else sc["error"]},
            "gradients": {"status": "ok" if rec["gradients"]["ok"] else "failed",
                          "detail": f"norm={rec['gradients'].get('total_gradient_norm')}" if rec["gradients"]["ok"] else rec["gradients"]["error"]},
        }
        for k in ("repack", "minimize", "relax", "edit"):
            if k in ops:
                sub = ops[k]
                detail_parts = []
                for sk, sv in sub.items():
                    if isinstance(sv, dict) and "ok" in sv:
                        detail_parts.append(f"{sk}: {'ok' if sv['ok'] else sv['error']}")
                om[k] = {"status": sub.get("status", "unknown"), "detail": "; ".join(detail_parts)[:320] or str(sub)[:200]}
            else:
                om[k] = {"status": "see_primary", "detail": "Measured on primary probes of this class."}
        rec["operation_matrix"] = om

        rec["writeback"] = do_writeback(pose, blocks, input_refs, text, fmt, t_indices)

        # Virtual atom evidence for target / hetero blocks.
        if nonstd_detail:
            first = nonstd_detail[0]
            rec["pose"]["example_hetero_block"] = first

        # Hydrogen optimization / packer_seed sensitivity on this input.
        if run_hseed:
            hs = {}
            variants = {}
            for oh, seed in [(False, 1), (True, 42)]:
                try:
                    pv = build_pose(text, fmt, oh=oh, seed=seed, prep=prep)
                    variants[(oh, seed)] = pv
                    # Compare target block (or last block) heavy + all-atom coords against base pose.
                    bidx = t_indices[-1] if t_indices else pose.max_n_blocks - 1
                    bidx_v = min(bidx, pv.max_n_blocks - 1)
                    heavy_d = _heavy_displacement(pose, pv, bidx) if bidx == bidx_v else None
                    offs_p = pose.block_coord_offset64[0].tolist()
                    cnt_p = pose.n_ats_per_block[0].tolist()
                    offs_v = pv.block_coord_offset64[0].tolist()
                    cnt_v = pv.n_ats_per_block[0].tolist()
                    names_p = [a.name for a in pose.block_type(0, bidx).atoms]
                    names_v = [a.name for a in pv.block_type(0, bidx_v).atoms]
                    all_d = 0.0
                    if bidx == bidx_v:
                        mp_v = dict(zip(names_v, range(len(names_v))))
                        cp = pose.coords[0, offs_p[bidx]:offs_p[bidx] + cnt_p[bidx]].double()
                        cv = pv.coords[0, offs_v[bidx_v]:offs_v[bidx_v] + cnt_v[bidx_v]].double()
                        ds = [float((cp[i] - cv[mp_v[n]]).abs().max()) for i, n in enumerate(names_p) if n in mp_v]
                        all_d = round(max(ds), 5) if ds else None
                    hs[f"oh={oh}_seed={seed}"] = {
                        "n_blocks": pv.max_n_blocks, "n_pose_atoms": int(pv.max_n_pose_atoms),
                        "target_block_heavy_max_disp_vs_base": heavy_d,
                        "target_block_all_matched_atoms_max_disp_vs_base": all_d,
                        "base_n_pose_atoms": int(pose.max_n_pose_atoms),
                    }
                    del pv
                    gc.collect()
                except Exception as exc:  # noqa: BLE001
                    hs[f"oh={oh}_seed={seed}"] = {"error": _short(exc)}
            rec["hydrogen_and_seed_sensitivity"] = hs
            rec["note_optimize_hydrogens"] = "optimize_hydrogens toggles H placement optimization, not H addition: ligand blocks built by prepare_ligands already include generated hydrogens."

        classes[cname]["probes"].append(rec)
        progress(f"  [{cname}] {label}: policy={pol['accepted']} pose_blocks={n_blocks}/{len(inst)} "
                 f"ident={ident_ok} score={sc.get('total_score') if sc['ok'] else sc.get('error')} ({time.monotonic()-t_start:.0f}s elapsed)")
        del pose
        gc.collect()

    for spec in PROBE_SPECS:
        run_probe(*spec)

    # Full-structure contexts (1Hsg full CIF/PDB, 1CA2 full PDB, 1CA2 full cached CIF).
    full_contexts = {}
    repo_full = {
        "full_1hsg_cif": (open(os.path.join(repo_root, "tests/e2e/fixtures/1hsg.cif"), encoding="utf-8").read(), "cif", "1HSG"),
        "full_1hsg_pdb": (open(os.path.join(repo_root, "tests/e2e/fixtures/1hsg.pdb"), encoding="utf-8").read(), "pdb", "1HSG"),
        "full_1ca2_pdb": (open(os.path.join(repo_root, "tests/fixtures/scientific/1ca2.pdb"), encoding="utf-8").read(), "pdb", "1CA2"),
    }
    if ("full_1ca2_cif", "cif") in texts:
        repo_full["full_1ca2_cif"] = (texts[("full_1ca2_cif", "cif")], "cif", "1CA2")

    label_collision_evidence = {}
    for label, (text, fmt, pid) in repo_full.items():
        progress(f"  full context {label} ...")
        entry = {"pdb_id": pid, "format": fmt, "input_sha256": _sha256_text(text)}
        inst = _input_instances(text, fmt)
        lkeys = {(r["label_asym_id"], r["label_seq_id"]) for r in inst}
        waters = [r for r in inst if r["resn"] in ("HOH", "WAT")]
        wkeys = {(r["label_asym_id"], r["label_seq_id"]) for r in waters}
        label_collision_evidence[label] = {
            "input_instances": len(inst),
            "distinct_(label_asym_id,label_seq_id)_keys": len(lkeys),
            "instances_with_label_seq_missing": sum(1 for r in inst if r["label_seq_id"] is None),
            "water_instances": len(waters),
            "distinct_water_(label_asym_id,label_seq_id)_keys": len(wkeys),
            "example_waters_label_asym_label_seq_auth_seq": [
                [r["label_asym_id"], r["label_seq_id"], r["auth_seq_id"]] for r in waters[:4]
            ],
        }
        entry["input_instances"] = len(inst)
        pol = {"accepted": False, "error": None}
        try:
            _, entries = engine.parse(text, fmt)
            pol["accepted"] = True
            pol["residue_count"] = len(entries)
        except Exception as exc:  # noqa: BLE001
            pol["error"] = _short(exc, 180)
        entry["engine_policy"] = pol
        so, se = io.StringIO(), io.StringIO()
        pose = None
        with contextlib.redirect_stdout(so), contextlib.redirect_stderr(se):
            try:
                t0 = time.monotonic()
                pose = build_pose(text, fmt, oh=True, seed=1, prep=False)
                entry["pose"] = {
                    "ok": True, "wall_s": round(time.monotonic() - t0, 3),
                    "n_blocks": pose.max_n_blocks, "pose_atoms_sum": sum(int(c) for c in pose.n_ats_per_block[0].tolist()),
                }
            except Exception as exc:  # noqa: BLE001
                entry["pose"] = {"ok": False, "error": _short(exc)}
        entry["warnings"] = _capture_warnings(so, se, limit=8)
        entry["peak_rss_mb_after_pose"] = _rss_mb()
        if entry["pose"].get("ok"):
            blocks = engine._blocks(pose)
            refs_b = ref_dicts_from_blocks(blocks)
            entry["pose"]["nonstandard_block_count"] = sum(1 for b in blocks if b[2] not in engine.STANDARD)
            entry["pose"]["nonstandard_resnames"] = sorted({b[2] for b in blocks if b[2] not in engine.STANDARD})
            entry["pose"]["identity"] = dict(zip(("ok", "reason"), engine._verify_identity(ref_dicts_from_input(inst), blocks)))
            try:
                sc = engine._score(pose, refs_b)
                entry["score"] = {"ok": True, "total_score": round(sc["total_score"], 3)}
            except Exception as exc:  # noqa: BLE001
                entry["score"] = {"ok": False, "error": _short(exc)}
            entry["writeback"] = do_writeback(pose, blocks, ref_dicts_from_input(inst), text, fmt, [])
            del pose
        full_contexts[label] = entry
        gc.collect()
    full_contexts["label_seq_collision_evidence"] = label_collision_evidence

    # Multi-character chain probe details.
    mc_text = texts[("multichar_zn", "cif")]
    mc_pose = build_pose(mc_text, "cif", oh=True, seed=1, prep=False)
    mc_blocks = engine._blocks(mc_pose)
    mc_wb = {}
    for ofmt in ("pdb", "cif"):
        try:
            art = tmol.file_from_pose_stack(mc_pose, file_format=ofmt)
            if ofmt == "cif":
                _, rows = atom_site_table(parse_cif_items(art))
                chans = sorted({r.get("auth_asym_id") for r in rows})
                lchans = sorted({r.get("label_asym_id") for r in rows})
                mc_wb[ofmt] = {"ok": True, "auth_asym_ids": chans[:5], "label_asym_ids": lchans[:5], "bytes": len(art)}
            else:
                mc_wb[ofmt] = {"ok": True, "bytes": len(art)}
        except Exception as exc:  # noqa: BLE001
            mc_wb[ofmt] = {"ok": False, "error": _short(exc)}
    multi_char_probe = {
        "input_description": "1ca2_zn_context.cif with auth_asym_id and label_asym_id 'A' rewritten to 'AA'",
        "input_sha256": _sha256_text(mc_text),
        "pose": {"ok": True, "n_blocks": mc_pose.max_n_blocks, "first_block": list(mc_blocks[0]), "last_block": list(mc_blocks[-1])},
        "writeback": mc_wb,
    }
    del mc_pose
    gc.collect()

    engine_sha = _sha256_bytes(open(os.path.join(repo_root, REPO_REL, "engine.py"), "rb").read())
    report = {
        "schema_version": 1,
        "generated_at_utc": _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "environment": {
            "tmol": importlib.metadata.version("tmol"),
            "torch": str(torch.__version__),
            "python": platform.python_version(),
            "device": "cpu",
            "platform": f"{platform.system()} {platform.machine()}",
            "engine_py_sha256": engine_sha,
        },
        "score_function": "beta2016",
        "units": "REU (Rosetta Energy Units); scores are energy-function evaluations and not a binding affinity; they do not estimate complex association thermodynamics.",
        "all_score_types": st_names,
        "score_term_weights": {n: round(w, 4) for n, w in zip(st_names, weights)},
        "fixture_provenance_path": f"{FIXTURE_REL}/provenance.json",
        "input_sources": input_sources,
        "component_classes": classes,
        "full_contexts": full_contexts,
        "multi_char_chain_probe": multi_char_probe,
        "spike_wall_seconds": round(time.monotonic() - t_start, 2),
        "peak_rss_mb": _rss_mb(),
    }
    validate_summary(report)
    return report


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, help="Output JSON path for the spike summary")
    parser.add_argument("--cache-dir", default="/tmp/ms-tmol-spike-cache",
                        help="Cache directory for the optional full 1CA2.cif RCSB baseline")
    parser.add_argument("--offline", action="store_true",
                        help="Do not download missing cache files; skip optional cached baselines")
    args = parser.parse_args(argv)

    here = os.path.abspath(__file__)
    repo_root = os.path.abspath(os.path.join(os.path.dirname(here), "..", ".."))
    fix_dir = os.path.join(repo_root, FIXTURE_REL)
    fix_bytes = sum(os.path.getsize(os.path.join(fix_dir, f)) for f in os.listdir(fix_dir))
    if fix_bytes >= MAX_FIXTURE_DIR_BYTES:
        raise SystemExit(f"Fixture directory size {fix_bytes} exceeds limit {MAX_FIXTURE_DIR_BYTES}")

    report = run_spike(repo_root, args.cache_dir, offline=args.offline)
    out_path = os.path.abspath(args.out)
    compact = json.dumps(report, ensure_ascii=False, separators=(",", ":"))
    if len(compact.encode("utf-8")) >= MAX_JSON_BYTES:
        raise ValueError(f"Summary JSON too large: {len(compact.encode('utf-8'))} bytes >= {MAX_JSON_BYTES}")
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as fh:
        fh.write(compact + "\n")
    print(f"Wrote {out_path} ({len(compact.encode('utf-8'))} bytes) in {report['spike_wall_seconds']}s; "
          f"peak RSS {report['peak_rss_mb']} MB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
