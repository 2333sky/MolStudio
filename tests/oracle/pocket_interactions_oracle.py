#!/usr/bin/env python3
"""Independent geometry oracle for MolStudio pocket and interaction analyses.

This script deliberately does NOT import or execute any MolStudio production
module. It reads a PDB file directly, implements the published definitions:

* Pocket: environment = polymer (ATOM records) heavy atoms within 5.0 A of any
  reference (resn MK1) heavy atom, grouped by residue, expanded to complete
  residues (byres), reference atoms excluded, sorted by min distance.
* Interactions: ligand heavy atoms vs polymer heavy C/N/O atoms within 4.0 A;
  polar-polar <= 4.0 A on a charged side-chain N/O = Salt bridge, polar-polar
  <= 3.5 A = H-bond, carbon-carbon <= 4.0 A = Hydrophobic; one closest pair per
  category + residue. Every category is reported as a candidate label, and a
  ligand atom is only paired with environment atoms of its own object
  (reference-objects scope).

Output JSON is frozen as tests/oracle/pocket-interactions-oracle.json and
checked against the production command path by the unit test.
"""
import argparse
import hashlib
import json
from collections import OrderedDict
from pathlib import Path

MAX_INTERACTION_CUTOFF = 4.0
CATEGORY_ORDER = ["Salt bridge", "H-bond", "Hydrophobic"]
# Every category this screen produces is a heavy-atom candidate: it establishes
# neither formal charges nor protonation nor donor/acceptor geometry.
CATEGORY_LABELS = {
    "Salt bridge": "Salt bridge candidate",
    "H-bond": "H-bond candidate",
    "Hydrophobic": "Hydrophobic candidate",
}
ANIONIC = {"ASP", "GLU"}
CATIONIC = {"LYS", "ARG", "HIS"}
ANIONIC_ATOMS = {"OD1", "OD2", "OE1", "OE2"}
CATIONIC_ATOMS = {"NZ", "NH1", "NH2", "NE", "ND1", "NE2"}


def parse_pdb(text):
    atoms = []
    models = 0
    in_first = True
    for line in text.splitlines():
        rec = line[:6]
        if rec == "MODEL ":
            models += 1
            in_first = models == 1
            continue
        if rec == "ENDMDL":
            if in_first:
                in_first = False
            continue
        if rec not in ("ATOM  ", "HETATM"):
            continue
        if not in_first or len(line) < 54:
            continue
        name = line[12:16].strip()
        if not name:
            continue
        altloc = line[16].strip()
        resn = line[17:20].strip().upper()
        chain = line[21].strip()
        resseq = line[22:26].strip()
        try:
            resseq_num = int(resseq)
            x = float(line[30:38]); y = float(line[38:46]); z = float(line[46:54])
        except ValueError:
            continue
        ins = line[26].strip()
        resi = f"{resseq_num}{ins}"
        element = line[76:78].strip().upper() if len(line) >= 78 else ""
        if not element:
            stripped = "".join(c for c in name if c.isalpha())
            element = stripped[:1].upper() if stripped else ""
        atoms.append({
            "index": len(atoms),
            "id": line[6:11].strip(),
            "record": rec.strip(),
            "is_polymer": rec == "ATOM  ",
            "name": name,
            "altloc": altloc,
            "resn": resn,
            "chain": chain,
            "resi": resi,
            "residue_key": f"{chain}|{resi}",
            "elem": element,
            "x": x, "y": y, "z": z,
            "is_hydrogen": element in ("H", "D"),
            "key": f"{chain}:{resi}:{resn}:{name}" + (f":{altloc}" if altloc else ""),
        })
    return atoms


def dist2(a, b):
    dx = a["x"] - b["x"]; dy = a["y"] - b["y"]; dz = a["z"] - b["z"]
    return dx * dx + dy * dy + dz * dz


def analyze_pocket(atoms, reference, cutoff, heavy_only, byres, object_name):
    ref_heavy = [a for a in reference if not (heavy_only and a["is_hydrogen"])]
    if heavy_only and not ref_heavy:
        ref_heavy = list(reference)
    ref_keys = {a["key"] for a in reference}
    has_polymer = any(a["is_polymer"] for a in atoms)
    matched = []
    for a in atoms:
        if a["key"] in ref_keys:
            continue
        if has_polymer and not a["is_polymer"]:
            continue
        if heavy_only and a["is_hydrogen"]:
            continue
        # Nearest reference atom (first one on a tie), so the reported distance
        # can be audited as one atom pair.
        best_r = None
        d2 = None
        for r in ref_heavy:
            cand = dist2(a, r)
            if d2 is None or cand < d2:
                d2 = cand
                best_r = r
        if d2 <= cutoff * cutoff + 1e-9:
            matched.append((a, d2 ** 0.5, best_r))
    groups = OrderedDict()
    for a, d, r in matched:
        gk = f"{object_name}|{a['residue_key']}"
        g = groups.get(gk)
        if g is None:
            g = {"chain": a["chain"], "resi": a["resi"], "resn": a["resn"],
                 "min": d, "nearest_key": a["key"], "nearest_ref_key": r["key"],
                 "members": set()}
            groups[gk] = g
        if d < g["min"]:
            g["min"] = d
            g["nearest_key"] = a["key"]
            g["nearest_ref_key"] = r["key"]
        if byres:
            for o in atoms:
                if o["residue_key"] == a["residue_key"] and o["key"] not in ref_keys:
                    g["members"].add(o["key"])
        else:
            g["members"].add(a["key"])
    rows = []
    ordered = sorted(
        groups.items(),
        key=lambda kv: (kv[1]["min"], kv[1]["chain"],
                        (int("".join(c for c in kv[1]["resi"] if c.isdigit() or c == "-" ) or 0),
                         kv[1]["resi"]), object_name),
    )
    for _, g in ordered:
        if not g["members"]:
            continue
        rows.append({
            "residue": f"{g['resn']} {g['resi']}",
            "chain": g["chain"],
            "distance": round(g["min"], 2),
            "distance_raw": round(g["min"], 6),
            "atoms": len(g["members"]),
            "object": object_name,
            "nearest_key": g["nearest_key"],
            "nearest_reference_key": g["nearest_ref_key"],
        })
    pocket_keys = {k for g in groups.values() for k in g["members"]}
    return rows, len(ref_heavy), len(pocket_keys)


def is_polar(e):
    return e in ("N", "O")


def categorize(lig, prot, d):
    if not prot["is_polymer"] or prot["is_hydrogen"] or lig["is_hydrogen"]:
        return None
    le, pe = lig["elem"], prot["elem"]
    if is_polar(le) and is_polar(pe) and d <= 4.0:
        charged = ((prot["resn"] in ANIONIC and prot["name"].upper() in ANIONIC_ATOMS) or
                   (prot["resn"] in CATIONIC and prot["name"].upper() in CATIONIC_ATOMS))
        if charged:
            return "Salt bridge"
    if is_polar(le) and is_polar(pe) and d <= 3.5:
        return "H-bond"
    if le == "C" and pe == "C" and d <= 4.0:
        return "Hydrophobic"
    return None


def analyze_interactions(atoms, ligand, cutoff, object_name):
    effective = min(cutoff, MAX_INTERACTION_CUTOFF)
    ligand_heavy = [a for a in ligand if not a["is_hydrogen"]]
    ligand_keys = {a["key"] for a in ligand}
    has_polymer = any(a["is_polymer"] for a in atoms)
    best = OrderedDict()
    for prot in atoms:
        if prot["key"] in ligand_keys:
            continue
        if has_polymer and not prot["is_polymer"]:
            continue
        if prot["is_hydrogen"]:
            continue
        pe = prot["elem"]
        if pe != "C" and not is_polar(pe):
            continue
        for lig in ligand_heavy:
            le = lig["elem"]
            if pe == "C" and le != "C":
                continue
            if pe != "C" and not is_polar(le):
                continue
            d = dist2(lig, prot) ** 0.5
            if d > effective + 1e-9:
                continue
            category = categorize(lig, prot, d)
            if not category:
                continue
            key = f"{category}|{object_name}|{prot['residue_key']}"
            prev = best.get(key)
            if prev is None or d < prev["distance"]:
                best[key] = {"category": category, "ligand": lig, "protein": prot, "distance": d}
    entries = sorted(best.values(), key=lambda e: (
        e["distance"], CATEGORY_ORDER.index(e["category"]), e["protein"]["chain"],
        (int("".join(c for c in e["protein"]["resi"] if c.isdigit() or c == "-") or 0),
         e["protein"]["resi"]),
    ))
    rows = []
    counts = {}
    overlay_keys = set()
    for e in entries:
        label = CATEGORY_LABELS[e["category"]]
        counts[label] = counts.get(label, 0) + 1
        rows.append({
            "interaction": label,
            "ligandAtom": e["ligand"]["name"],
            "residue": f"{e['protein']['resn']} {e['protein']['resi']}",
            "chain": e["protein"]["chain"],
            "proteinAtom": e["protein"]["name"],
            "object": object_name,
            "distance": round(e["distance"], 2),
            "distance_raw": round(e["distance"], 6),
            "ligand_key": e["ligand"]["key"],
            "partner_key": e["protein"]["key"],
        })
        overlay_keys.add(e["ligand"]["key"]); overlay_keys.add(e["protein"]["key"])
    return rows, counts, len(overlay_keys), effective


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pdb", required=True)
    ap.add_argument("--object-name", default="1hsg")
    ap.add_argument("--reference-resn", default="MK1")
    ap.add_argument("--pocket-cutoff", type=float, default=5.0)
    ap.add_argument("--interaction-cutoff", type=float, default=5.0)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    text = Path(args.pdb).read_text(encoding="utf-8")
    atoms = parse_pdb(text)
    reference = [a for a in atoms if a["resn"] == args.reference_resn]
    pocket_rows, ref_heavy, pocket_atoms = analyze_pocket(
        atoms, reference, args.pocket_cutoff, True, True, args.object_name)
    int_rows, counts, overlay_atoms, effective = analyze_interactions(
        atoms, reference, args.interaction_cutoff, args.object_name)
    out = {
        "source": "tests/oracle/pocket_interactions_oracle.py (independent stdlib PDB parser and geometry implementation; does not import production modules)",
        "definition": {
            "pocket": {
                "reference": "resn " + args.reference_resn + " (heavy atoms)",
                "environment": "polymer ATOM records (fallback: all non-reference atoms) when any polymer exists",
                "cutoff_angstrom": args.pocket_cutoff,
                "metric": "nearest reference heavy-atom distance <= cutoff",
                "heavy_only": True,
                "byres": True,
                "byres_expansion": "all atoms of a matched residue in the same object, excluding reference selection atoms",
                "group": "object + chain + resi (insertion code included)",
                "sort": "min distance asc, chain, numeric resi, object id",
                "row_values": "residue='RESN RESI', chain, distance rounded 2 decimals, atoms=member count, object name",
                "row_identity": "nearest_key (environment atom) and nearest_reference_key (reference atom) are the two ends of distance_raw, so the reported distance is auditable as one atom pair",
                "scope": "reference-objects (default): the environment of each object is searched against that object's own reference atoms only; no distance is measured across objects",
                "units": "angstrom (A)",
            },
            "interactions": {
                "ligand": "resn " + args.reference_resn + " heavy atoms",
                "environment": "polymer heavy atoms with element C/N/O when any polymer exists",
                "requested_cutoff_angstrom": args.interaction_cutoff,
                "effective_cutoff_angstrom": effective,
                "salt_bridge": "polar (N/O) x polar <= 4.0 A, protein ASP/GLU OD1/OD2/OE1/OE2 or LYS/ARG/HIS NZ/NH1/NH2/NE/ND1/NE2",
                "hbond": "polar (N/O) x polar <= 3.5 A (unless salt bridge)",
                "hydrophobic": "C x C <= 4.0 A",
                "row_granularity": "one closest pair per category + object + residue (ties keep first in PDB atom order)",
                "sort": "distance asc, category Salt bridge > H-bond > Hydrophobic, chain, numeric resi",
                "row_values": "interaction (candidate label), ligandAtom, residue='RESN RESI', chain, proteinAtom, object (ligand object, or 'ligand -> partner' when they differ), distance rounded 2 decimals",
                "row_identity": "ligand_key and partner_key are the two ends of distance_raw, so the reported distance is auditable as one atom pair",
                "labels": "every category is reported as a candidate: the screen establishes neither formal charges nor protonation nor donor/acceptor geometry",
                "scope": "reference-objects (default): a ligand atom is only paired with environment atoms of its own object; cross-object screening needs an explicit scope=all_objects",
                "engine": "geometric screen (the headless fallback; the Mol* native engine is a different computation and is not covered by this oracle)",
                "units": "angstrom (A)",
                "hydrogen_policy": "heavy-atom heuristic; no formal charge or angle assignment; fixture has no hydrogens",
            },
        },
        "fixture": {
            "path": args.pdb,
            "sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
            "atom_count": len(atoms),
        },
        "query": {
            "object_name": args.object_name,
            "reference_resn": args.reference_resn,
            "reference_atoms": len(reference),
            "reference_heavy_atoms": ref_heavy,
            "pocket_command": f"pocket resn {args.reference_resn}, {args.pocket_cutoff:g}",
            "interactions_command": f"interactions resn {args.reference_resn}, {args.interaction_cutoff:g}",
        },
        "pocket": {
            "rows": pocket_rows,
            "row_count": len(pocket_rows),
            "selection_atom_count": pocket_atoms,
            "warnings": [],
            "expected_provenance": {
                "toolId": "pocket",
                "algorithm": "pocket-contact",
                "algorithmVersion": "2.0.0",
                "parameters": {
                    "cutoff": args.pocket_cutoff,
                    "heavyOnly": True,
                    "byres": True,
                    # The provenance records the resolved selection size.
                    "referenceAtoms": len(reference),
                    "scope": "reference-objects",
                    "aggregation": "one row per object + residue, nearest reference heavy-atom distance",
                },
                "units": ["Å"],
            },
        },
        "interactions": {
            "rows": int_rows,
            "row_count": len(int_rows),
            "counts": {
                CATEGORY_LABELS[k]: counts[CATEGORY_LABELS[k]]
                for k in CATEGORY_ORDER if counts.get(CATEGORY_LABELS[k])
            },
            "overlay_atom_count": overlay_atoms,
            "warnings": [
                "No hydrogen atoms are present; H-bonds and salt bridges are inferred from heavy-atom geometry (heuristic).",
                "Interaction categories are a heavy-atom heuristic (no formal charge or angle assignment); use for triage.",
            ],
            "expected_provenance": {
                "toolId": "interactions",
                "algorithm": "contacts-heuristic",
                "algorithmVersion": "2.0.0",
                "parameters": {
                    "engine": "geometric-screen",
                    "cutoffRequested": args.interaction_cutoff,
                    "cutoffEffective": effective,
                    "aggregation": "one row per category + ligand object + ligand residue + environment object + environment residue, closest pair",
                    "scope": "reference-objects",
                    "ligandAtoms": len(reference),
                    "saltBridge": 4.0,
                    "hbond": 3.5,
                    "hydrophobic": 4.0,
                },
                "units": ["Å"],
            },
        },
    }
    Path(args.out).write_text(json.dumps(out, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
