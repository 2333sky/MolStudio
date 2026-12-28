"""Deterministic canonical JSON + SHA-256 cache keys shared with the TS domain.

Formula (handoff card #22 PR-E4):
  cacheKey = sha256Hex(
      structureFingerprint
      + canonicalJson(prepParams)
      + solverName
      + solverVersion
      + canonicalJson(solverParameters)
      + str(formatVersion)
  )
Returned as a 64-character lowercase hex string.
"""
from __future__ import annotations

import hashlib
import json
import math
from typing import Any, Mapping


def canonical_json(value: Any) -> str:
    """Serialize JSON with recursively sorted keys and compact separators."""
    if isinstance(value, Mapping):
        return "{" + ",".join(
            json.dumps(str(k), ensure_ascii=False) + ":" + canonical_json(value[k])
            for k in sorted(value.keys(), key=str)
        ) + "}"
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(canonical_json(v) for v in value) + "]"
    if isinstance(value, bool) or value is None:
        return json.dumps(value)
    if isinstance(value, (int, float)):
        f = float(value)
        if not math.isfinite(f):
            raise ValueError("cacheKey canonicalization rejects non-finite numbers")
        # Match JS Number -> JSON number formatting for ordinary finite values.
        if f == int(f) and abs(f) < 1e21:
            return str(int(f))
        return repr(f)
    return json.dumps(value, ensure_ascii=False)


def compute_cache_key(
    structure_fingerprint: str,
    prep_params: Mapping[str, Any],
    solver_name: str,
    solver_version: str,
    solver_parameters: Mapping[str, Any],
    format_version: int = 1,
) -> str:
    payload = (
        structure_fingerprint
        + canonical_json(prep_params)
        + solver_name
        + solver_version
        + canonical_json(solver_parameters)
        + str(format_version)
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()
