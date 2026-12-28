"""OpenDX `.dx` parser, validation and trilinear interpolation (pure Python).

Conventions (must stay identical to src/domain/electrostatics/dx.ts):
- Index ordering: OpenDX scalar sequence index for grid node (i, j, k), where
  i indexes x, j indexes y, k indexes z, is `idx = (i * ny + j) * nz + k`
  (z increases fastest, then y, then x). Verified from APBS 3.5.0 src/mg/vgrid.c
  (`for i ... for j ... for k`) and docs/formats/opendx.rst.
- Length units: APBS 3.5.0 OpenDX origin/delta are written in Angstrom (see
  docs/using/units.rst and src/mg/vgrid.c). `length_units='bohr'` converts origin
  and delta vectors by `BOHR_TO_ANGSTROM = 0.529177210903` to Angstrom. Parsed
  ElectrostaticGridV1 origin and spacing are ALWAYS in Angstrom.
- Potential units: APBS 3.5.0 OpenDX potentials are in `kT/e`. When an OpenDX
  file carries `attribute "units"` it is honoured; absent header (APBS default)
  defaults to `'kT/e'`. `'e/kT'` is accepted as a label alias for thermal
  potential `kT/e` (values unchanged, canonical units reported as `'kT/e'`).
- Non-axis-aligned delta vectors are rejected with a clear error because
  ElectrostaticGridV1 stores diagonal `spacing` only.
"""
from __future__ import annotations

import math
import re
from typing import Any, Mapping

BOHR_TO_ANGSTROM = 0.529177210903
DEFAULT_DX_UNITS = "kT/e"

_COUNTS_RE = re.compile(
    r"^object\s+\S+\s+class\s+gridpositions\s+counts\s+(\d+)\s+(\d+)\s+(\d+)\b",
    re.IGNORECASE,
)
_ORIGIN_RE = re.compile(r"^origin\s+(\S+)\s+(\S+)\s+(\S+)\s*$", re.IGNORECASE)
_DELTA_RE = re.compile(r"^delta\s+(\S+)\s+(\S+)\s+(\S+)\s*$", re.IGNORECASE)
_ARRAY_RE = re.compile(r"^object\s+\S+\s+class\s+array\b(.*)$", re.IGNORECASE)
_FIELD_RE = re.compile(r"^field\s*=\s*data\b", re.IGNORECASE)
_UNITS_RE = re.compile(r'attribute\s+"units"\s+(?:string\s+)?"([^"]*)"', re.IGNORECASE)
_KEYWORD_PREFIXES = ("attribute", "object", "component", "field", "end")


def _parse_float_token(tok: str) -> float:
    try:
        v = float(tok)
    except ValueError as exc:
        raise ValueError(f"invalid numeric token in OpenDX file: {tok!r}") from exc
    if not math.isfinite(v):
        raise ValueError(f"non-finite value in OpenDX grid: {tok!r}")
    return v


def _normalize_units(label: str | None) -> tuple[str, str | None]:
    """Return (canonical_units, raw_header_label_or_None)."""
    if label is None:
        return DEFAULT_DX_UNITS, None
    compact = label.strip().replace(" ", "")
    low = compact.lower()
    if low in ("kt/e", "kbt/e"):
        return DEFAULT_DX_UNITS, label
    if low == "e/kt":
        return DEFAULT_DX_UNITS, label
    raise ValueError(
        f"unsupported OpenDX units header {label!r}; expected 'kT/e' or 'e/kT'"
    )


def parse_dx(
    text: str,
    *,
    length_units: str = "angstrom",
    units_override: str | None = None,
) -> dict[str, Any]:
    if length_units not in ("angstrom", "bohr"):
        raise ValueError(f"length_units must be 'angstrom' or 'bohr', got {length_units!r}")
    if not isinstance(text, str) or not text.strip():
        raise ValueError("OpenDX text is empty")

    dimensions: tuple[int, int, int] | None = None
    origin_raw: tuple[float, float, float] | None = None
    deltas: list[tuple[float, float, float]] = []
    header_units: str | None = None
    data_start_idx: int | None = None
    expected_items: int | None = None

    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    # Units attribute may appear after the scalar block (typical OpenDX layout).
    for raw_line in lines:
        line = raw_line.strip()
        if line.lower().startswith("attribute") and 'attribute "units"' in line.lower():
            m = _UNITS_RE.search(line)
            if m:
                header_units = m.group(1)
                break

    for idx, raw_line in enumerate(lines):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        low = line.lower()
        if _COUNTS_RE.match(line):
            m = _COUNTS_RE.match(line)
            assert m is not None
            nx, ny, nz = int(m.group(1)), int(m.group(2)), int(m.group(3))
            if nx <= 0 or ny <= 0 or nz <= 0:
                raise ValueError("OpenDX grid counts must be positive integers")
            dimensions = (nx, ny, nz)
        elif low.startswith("origin"):
            m = _ORIGIN_RE.match(line)
            if not m:
                raise ValueError(f"malformed OpenDX origin line: {line!r}")
            origin_raw = (
                _parse_float_token(m.group(1)),
                _parse_float_token(m.group(2)),
                _parse_float_token(m.group(3)),
            )
        elif low.startswith("delta"):
            m = _DELTA_RE.match(line)
            if not m:
                raise ValueError(f"malformed OpenDX delta line: {line!r}")
            if len(deltas) >= 3:
                raise ValueError("OpenDX file has more than 3 delta lines")
            deltas.append(
                (
                    _parse_float_token(m.group(1)),
                    _parse_float_token(m.group(2)),
                    _parse_float_token(m.group(3)),
                )
            )
        elif _ARRAY_RE.match(line):
            m = _ARRAY_RE.match(line)
            assert m is not None
            rest = m.group(1)
            if "data follows" not in rest.lower():
                raise ValueError("OpenDX array header missing 'data follows'")
            items_m = re.search(r"\bitems\s+(\d+)\b", rest, re.IGNORECASE)
            if items_m and dimensions is not None:
                cand_items = int(items_m.group(1))
                if cand_items != dimensions[0] * dimensions[1] * dimensions[2]:
                    continue  # e.g. positions array in non-multigrid OpenDX
            if items_m:
                expected_items = int(items_m.group(1))
            rank_m = re.search(r"\brank\s+(\d+)\b", rest, re.IGNORECASE)
            if rank_m and int(rank_m.group(1)) not in (0, 1):
                raise ValueError("OpenDX array rank must be 0 or 1")
            type_m = re.search(r"\btype\s+(\S+)", rest, re.IGNORECASE)
            if type_m and type_m.group(1).lower() not in ("double", "float"):
                raise ValueError(f"unsupported OpenDX array type {type_m.group(1)!r}")
            data_start_idx = idx + 1
            break
        elif _FIELD_RE.match(line):
            data_start_idx = idx + 1
            break

    if dimensions is None:
        raise ValueError("OpenDX gridpositions counts header not found")
    if origin_raw is None:
        raise ValueError("OpenDX origin line not found")
    if len(deltas) != 3:
        raise ValueError("OpenDX requires exactly 3 delta vectors")
    if data_start_idx is None:
        raise ValueError("OpenDX data array ('data follows' or 'field = data') not found")

    nx, ny, nz = dimensions
    n_expected = nx * ny * nz
    if expected_items is not None and expected_items != n_expected:
        raise ValueError(
            f"OpenDX items ({expected_items}) != nx*ny*nz ({n_expected})"
        )

    values: list[float] = []
    for raw_line in lines[data_start_idx:]:
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.lower().startswith(_KEYWORD_PREFIXES):
            break
        for tok in line.split():
            if len(values) >= n_expected:
                raise ValueError("OpenDX contains more scalar values than nx*ny*nz")
            values.append(_parse_float_token(tok))

    if len(values) != n_expected:
        raise ValueError(
            f"OpenDX scalar count {len(values)} != nx*ny*nz {n_expected}"
        )

    factor = BOHR_TO_ANGSTROM if length_units == "bohr" else 1.0
    origin = tuple(c * factor for c in origin_raw)
    max_raw_spacing = max(abs(v) for d in deltas for v in d) or 1.0
    tol = 1e-6 * max_raw_spacing

    # d0 must lie along +x, d1 along +y, d2 along +z (diagonal ElectrostaticGridV1).
    diag = (deltas[0][0], deltas[1][1], deltas[2][2])
    off_axis = (
        deltas[0][1], deltas[0][2],
        deltas[1][0], deltas[1][2],
        deltas[2][0], deltas[2][1],
    )
    if any(abs(c) > tol for c in off_axis):
        raise ValueError(
            "non-axis-aligned (skewed/permuted) OpenDX delta vectors are not supported "
            "by diagonal ElectrostaticGridV1.spacing"
        )
    if any(not math.isfinite(s) or s <= 0.0 for s in diag):
        raise ValueError(f"OpenDX delta diagonal spacings must be positive: {diag}")
    spacing = (diag[0] * factor, diag[1] * factor, diag[2] * factor)
    delta_vectors = [[v * factor for v in d] for d in deltas]

    canonical_units, raw_units_label = _normalize_units(units_override if units_override is not None else header_units)
    return {
        "dimensions": dimensions,
        "origin": origin,
        "spacing": spacing,
        "deltaVectors": delta_vectors,
        "values": values,
        "units": canonical_units,
        "unitsHeader": raw_units_label if units_override is None else None,
    }


def _grid_node(values: list[float] | tuple[float, ...], ny: int, nz: int, i: int, j: int, k: int) -> float:
    return values[(i * ny + j) * nz + k]


def trilinear_interpolate(
    grid: Mapping[str, Any],
    x: float,
    y: float,
    z: float,
    *,
    outside: str = "reject",
) -> float:
    """Sample ElectrostaticGridV1-compatible dict at (x, y, z) in Angstrom.

    outside='reject' (default): raise ValueError if point is outside grid node
    extents (tolerance 1e-9 fractional index for exact-corner float rounding).
    outside='clamp': clamp fractional indices to [0, n-1].
    """
    if outside not in ("reject", "clamp"):
        raise ValueError("outside must be 'reject' or 'clamp'")
    coords = (float(x), float(y), float(z))
    if not all(math.isfinite(c) for c in coords):
        raise ValueError("sample coordinates must be finite numbers")

    nx, ny, nz = grid["dimensions"]
    ox, oy, oz = grid["origin"]
    sx, sy, sz = grid["spacing"]
    values = grid["values"]

    fcoords = []
    for c, o, s, n in ((coords[0], ox, sx, nx), (coords[1], oy, sy, ny), (coords[2], oz, sz, nz)):
        f = (c - o) / s
        if outside == "reject" and (f < -1e-9 or f > (n - 1) + 1e-9):
            raise ValueError(f"point ({x}, {y}, {z}) is outside grid bounds")
        f = min(max(f, 0.0), float(n - 1))
        fcoords.append(f)

    idxs = []
    for f, n in zip(fcoords, (nx, ny, nz)):
        if n == 1:
            idxs.append((0, 0, 0.0))
        else:
            i0 = min(int(math.floor(f)), n - 2)
            idxs.append((i0, i0 + 1, f - i0))
    (x0, x1, tx), (y0, y1, ty), (z0, z1, tz) = idxs

    c000 = _grid_node(values, ny, nz, x0, y0, z0)
    c001 = _grid_node(values, ny, nz, x0, y0, z1)
    c010 = _grid_node(values, ny, nz, x0, y1, z0)
    c011 = _grid_node(values, ny, nz, x0, y1, z1)
    c100 = _grid_node(values, ny, nz, x1, y0, z0)
    c101 = _grid_node(values, ny, nz, x1, y0, z1)
    c110 = _grid_node(values, ny, nz, x1, y1, z0)
    c111 = _grid_node(values, ny, nz, x1, y1, z1)

    c00 = c000 * (1 - tx) + c100 * tx
    c01 = c001 * (1 - tx) + c101 * tx
    c10 = c010 * (1 - tx) + c110 * tx
    c11 = c011 * (1 - tx) + c111 * tx
    c0 = c00 * (1 - ty) + c10 * ty
    c1 = c01 * (1 - ty) + c11 * ty
    return c0 * (1 - tz) + c1 * tz


def grid_statistics(values: list[float]) -> dict[str, float]:
    if not values:
        raise ValueError("cannot compute statistics of empty grid")
    mn = min(values)
    mx = max(values)
    amax = max(abs(mn), abs(mx))
    return {
        "min": mn,
        "max": mx,
        "mean": sum(values) / len(values),
        "absmax": amax,
    }
