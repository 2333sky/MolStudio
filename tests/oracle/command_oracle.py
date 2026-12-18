#!/usr/bin/env python3
"""Generate P0 command oracle snapshots with a fixed PyMOL build.

Usage:
    PYTHONPATH=/path/to/pymol python3 tests/oracle/command_oracle.py \
        --scenarios tests/oracle/commands.json \
        --fixtures tests/fixtures/selection \
        --out tests/oracle/command-oracle.json

The snapshot is intentionally state-level, not a screenshot: PyMOL and the app
must agree on which atoms are selected / represented / colored / measured.
Object names in the snapshot are the real objectIds produced by MolStudio's
loader; the scenario list names them explicitly for PyMOL too.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sys

from pymol import cmd  # type: ignore

VERSION = "3.1.0a0"


def sha_lines(lines):
    lines = sorted(lines)
    return {
        "count": len(lines),
        "sha256": hashlib.sha256("\n".join(lines).encode("utf-8")).hexdigest(),
    }


def fmt_color(rgb):
    if not rgb:
        return "#000000"
    return "#%02x%02x%02x" % tuple(max(0, min(255, int(round(c * 255)))) for c in rgb[:3])


def atom_key(model, segi, chain, resi, name, alt, elem, atom_id):
    return "|".join([
        model or "",
        segi or "",
        chain or "",
        resi or "",
        name or "",
        alt or "",
        (elem or "").upper(),
        str(atom_id),
    ])


def iterate(selection, extra=""):
    stored = []
    fields = "model, segi, chain, resi, name, alt, elem, ID"
    if extra:
        fields += ", " + extra
    cmd.iterate(selection, "stored.append((" + fields + "))", space={"stored": stored})
    return stored


def selection_keys(selection):
    lines = []
    for model, segi, chain, resi, name, alt, elem, atom_id in iterate(selection):
        lines.append(atom_key(model, segi, chain, resi, name, alt, elem, atom_id))
    return lines


def structure_objects():
    result = []
    enabled = set(cmd.get_names("objects", enabled_only=1))
    for name in sorted(cmd.get_names("objects")):
        if cmd.get_type(name) != "object:molecule":
            continue
        result.append({"name": name, "enabled": name in enabled})
    return result


def snapshot(background_index):
    obj_names = [o["name"] for o in structure_objects()]
    all_atom_lines = []
    for name in obj_names:
        all_atom_lines.extend(selection_keys(name))

    reps = {}
    for rep in ("cartoon", "sticks", "spheres", "surface", "lines"):
        reps[rep] = sha_lines(selection_keys("rep " + rep))

    colors = []
    color_cache = {}
    labels = []
    for model, segi, chain, resi, name, alt, elem, atom_id, color_idx, label in iterate(
        "all", "color, label"
    ):
        key = atom_key(model, segi, chain, resi, name, alt, elem, atom_id)
        if color_idx not in color_cache:
            color_cache[color_idx] = fmt_color(cmd.get_color_tuple(int(color_idx)))
        colors.append(key + "=" + color_cache[color_idx])
        if label:
            labels.append(key + "=" + label)

    named = []
    selections = list(cmd.get_names("selections"))
    for sel in sorted(selections):
        if sel == "sele":
            continue
        named.append({"name": sel, "atoms": sha_lines(selection_keys(sel))})
    current = {"count": 0, "sha256": hashlib.sha256(b"").hexdigest()}
    if "sele" in selections:
        current = sha_lines(selection_keys("sele"))

    if background_index is not None:
        background = fmt_color(cmd.get_color_tuple(int(background_index)))
    else:
        background = None

    return {
        "objects": structure_objects(),
        "atoms": sha_lines(all_atom_lines),
        "reps": reps,
        "colors": sha_lines(colors),
        "labels": sha_lines(labels),
        "namedSelections": named,
        "currentSelection": current,
        "background": background,
    }


def measure_value(kind, selections):
    """Compute a measurement using PyMOL coordinates and its own geometry API."""
    if kind == "distance":
        atoms_a = cmd.get_model(selections[0]).atom
        atoms_b = cmd.get_model(selections[1]).atom
        if not atoms_a or not atoms_b:
            raise ValueError("empty selection in distance")
        best = None
        for a in atoms_a:
            for b in atoms_b:
                if a.index == b.index and a.model == b.model:
                    continue
                d = math.dist((a.coord[0], a.coord[1], a.coord[2]), (b.coord[0], b.coord[1], b.coord[2]))
                if best is None or d < best:
                    best = d
        return round(best, 2)
    if kind == "angle":
        return round(float(cmd.get_angle(*selections)), 2)
    if kind == "dihedral":
        return round(float(cmd.get_dihedral(*selections)), 2)
    raise ValueError("unknown measurement kind: " + kind)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--scenarios", required=True)
    parser.add_argument("--fixtures", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    with open(args.scenarios, "r", encoding="utf-8") as fh:
        scenarios = json.load(fh)

    version = cmd.get_version()
    output = {
        "source": "PyMOL %s (r%d commit %s)" % (version[0], version[1], version[4]),
        "python": sys.version.split()[0],
        "fixtures": {},
        "scenarios": {},
    }
    for scenario in scenarios:
        fixture = scenario["fixture"]
        fixture_path = os.path.join(args.fixtures, fixture)
        with open(fixture_path, "rb") as fh:
            output["fixtures"][fixture] = {
                "bytes": os.path.getsize(fixture_path),
                "sha256": hashlib.sha256(fh.read()).hexdigest(),
            }

        cmd.reinitialize()
        obj_name = scenario.get("objectName", os.path.splitext(fixture)[0])
        cmd.load(fixture_path, obj_name)

        error = None
        for line in scenario.get("commands", []):
            try:
                cmd.do(line)
            except Exception as exc:  # noqa: BLE001 - record oracle failures
                error = f"{line}: {exc}"
                break

        if error is not None:
            output["scenarios"][scenario["name"]] = {
                "commands": scenario.get("commands", []),
                "error": error,
            }
            continue

        background_index = None
        if "background" in scenario:
            kind, value = cmd.get_setting_tuple("bg_rgb")
            assert kind == 5
            background_index = int(value[0])
            if background_index > 10000:
                # A raw 24-bit RGB color; decode the two low bytes.
                background_index = None
                rgb = ((int(value[0]) >> 8) & 0xFF, (int(value[0]) >> 16) & 0xFF, int(value[0]) & 0xFF)
                background = "#%02x%02x%02x" % rgb
            else:
                background = fmt_color(cmd.get_color_tuple(background_index))
        else:
            background = None

        snap = snapshot(background_index)
        if background is not None:
            snap["background"] = background
        elif "background" in scenario:
            snap["background"] = None

        if "count" in scenario:
            snap["count"] = int(cmd.count_atoms(scenario["count"]))

        measurements = []
        for spec in scenario.get("measure", []):
            name = spec["name"]
            exists = name in cmd.get_names("objects")
            value = None
            if exists:
                value = measure_value(spec["kind"], spec["selections"])
            measurements.append({
                "name": name,
                "kind": spec["kind"],
                "exists": exists,
                "value": value,
            })
        snap["measurements"] = measurements

        output["scenarios"][scenario["name"]] = {
            "commands": scenario.get("commands", []),
            "snapshot": snap,
        }

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(output, fh, indent=2, sort_keys=True)
        fh.write("\n")
    print("wrote", args.out, "scenarios:", len(scenarios))


if __name__ == "__main__":
    main()
