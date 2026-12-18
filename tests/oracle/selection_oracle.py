"""Generate selection-oracle.json with PyMOL (pin: pymol-open-source 3.2.0a0.post5859).

Usage:
  MOLSTUDIO_ROOT="$PWD" PYTHONPATH=/tmp/pymol-oracle /tmp/pymol-oracle/bin/pymol -c -q -r tests/oracle/selection_oracle.py
"""
from pymol import cmd, stored
import hashlib, json, os, datetime

ROOT = os.environ.get("MOLSTUDIO_ROOT") or os.getcwd()

FIXTURES = [
    ("1hsg", "tests/e2e/fixtures/1hsg.pdb", [
        "all", "polymer", "organic", "solvent", "name CA", "chain A", "resn HOH", "elem C",
        "ss H", "ss S", "ss L", 'ss ""', "alt \"\"", "alt A", "segi \"\"", "segi A",
        "resi 10", "resi 10-20", "resi 10 & chain A", "id 2", "id 1-10",
        "b > 15", "b >= 15", "b < 15", "b <= 15", "b = 15",
        "q = 1", "q > 1", "q >= 1", "q < 1", "q <= 1",
        "byres name CA", "bychain name CA", "byobject name CA",
        "name CA+CB", "name CA name CB", "(name CA) (name CB)", "name CA or name CB",
        "not resi 1", "all not resi 1", "resn HOH & not solvent",
        "(name CA) expand 5", "(name CA) around 5",
        "(name CA) within 5 of (resn HOH)", "polymer within 5 of organic",
        "all near_to 5 of (resn HOH)", "polymer near_to 5 of organic",
        "/1hsg//A/10/CA", "/1hsg//A/10", "/*/*/*/*",
        "neighbor (name CA & resi 10 & chain A)", "bound_to (name CA & resi 10 & chain A)",
        "neighbor (resi 10 & chain A)", "bound_to (resi 10 & chain A)",
        "neighbor (resi 10)", "bound_to (name CA+CB & resi 10)",
    ]),
    ("1ubq", "tests/fixtures/selection/1ubq.pdb", [
        "all", "polymer", "organic", "solvent", "name CA", "chain A", "resn HOH", "elem C",
        "ss H", "ss S", 'ss ""', "alt \"\"", "resi 10", "id 2", "b > 15", "q = 1",
        "byres name CA", "(name CA) expand 5", "(name CA) around 5",
        "(name CA) within 5 of (resn HOH)", "neighbor (name CA & resi 10)",
        "bound_to (name CA & resi 10)",
    ]),
    ("4hhb", "tests/fixtures/selection/4hhb.pdb", [
        "all", "polymer", "organic", "solvent", "name CA", "chain A", "resn HOH", "resn HEM",
        "elem C", "ss H", "ss S", 'ss ""', "alt \"\"", "alt A", "resi 10", "id 2",
        "b > 15", "q = 1", "byres name CA", "(name CA) expand 5", "(name CA) around 5",
        "(name CA) within 5 of (resn HOH)", "neighbor (name CA & resi 10)",
        "bound_to (name CA & resi 10)",
        "neighbor (resn HEM and elem FE)", "bound_to (resn HEM and elem FE)",
    ]),
    ("altins", "tests/fixtures/selection/alt_ins.pdb", [
        "all", "alt A", "alt B", 'alt ""', "resi 1", "resi 2A", "resi 2",
        "byres name CA", "id 2", "name CA", "resn ALA",
    ]),
    ("dist3", "tests/fixtures/selection/dist3.pdb", [
        "all", "resi 1", "resi 2", "all within 4 of (resi 1)", "all near_to 4 of (resi 1)",
        "(resi 1) expand 4", "(resi 1) around 4", "resi 1 or resi 2",
    ]),
    ("multimodel", "tests/fixtures/selection/multimodel.pdb", [
        "all", "solvent",
    ]),
]

def norm_key(row):
    model, segi, chain, resi, name, alt, elem, atom_id = row
    # The first model is what MolStudio loads; model number is compared by fixture state.
    return "|".join([str(x) for x in (segi or "", chain, resi, name, alt or "", elem.upper(), atom_id)])

def digest(rows):
    lines = sorted(norm_key(r) for r in rows)
    h = hashlib.sha256()
    h.update("\n".join(lines).encode())
    return h.hexdigest()

def main():
    version = cmd.get_version()
    result = {
        "generator": "tests/oracle/selection_oracle.py",
        "generated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "pymol_version": {
            "version": version[0], "major": version[1], "minor": version[2],
            "build": version[3], "commit": version[4],
        },
        "wheel": "pymol-open-source==3.2.0a0.post5859",
        "key_format": "segi|chain|resi(with ins)|name|alt|elem|ID sorted; sha256 of newline-joined keys",
        "fixtures": {},
    }
    for obj, rel, queries in FIXTURES:
        path = os.path.join(ROOT, rel)
        with open(path, "rb") as f:
            sha = hashlib.sha256(f.read()).hexdigest()
        cmd.reinitialize()
        cmd.load(path, obj)
        state = 1 if obj == "multimodel" else 0
        entry = {"path": rel, "sha256": sha, "state": 1 if state else None, "queries": {}}
        for q in queries:
            stored.rows = []
            try:
                cmd.iterate(q, "stored.rows.append((model,segi,chain,resi,name,alt,elem,ID))")
                rows = list(stored.rows)
                entry["queries"][q] = {
                    "count": len(rows),
                    "key_sha256": digest(rows),
                    "keys": sorted(norm_key(r) for r in rows),
                }
            except Exception as e:
                entry["queries"][q] = {"error": str(e)}
        result["fixtures"][obj] = entry
    out = os.path.join(ROOT, "tests/oracle/selection-oracle.json")
    with open(out, "w") as f:
        json.dump(result, f, indent=2, sort_keys=True)
        f.write("\n")

main()
