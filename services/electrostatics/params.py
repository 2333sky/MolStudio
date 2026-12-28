"""Validated preparation and APBS solver parameters.

Every parameter accepted here is genuinely wired into PDB2PQR argv or the APBS
`.in` file (see solver.py) and into cacheKey. `extra='forbid'` ensures a misspelled
or unsupported parameter is rejected instead of silently ignored.
"""
from __future__ import annotations

import math
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

FORCEFIELDS = ("AMBER", "CHARMM", "PARSE")
BCFL_OPTIONS = ("sdh", "mdh", "dir", "zer")
MIN_DIME_COMPONENT = 9
MAX_DIME_COMPONENT = 513
HARD_MAX_GRID_VOXELS = 64_000_000  # handoff card #22 cap (<= 64M voxels)

DEFAULT_FORCEFIELD = "AMBER"
DEFAULT_PH = 7.0
DEFAULT_PDIE = 2.0
DEFAULT_SDIE = 78.54
DEFAULT_IONIC_STRENGTH = 0.15
DEFAULT_TEMPERATURE = 298.15
DEFAULT_DIME = (65, 65, 65)
DEFAULT_BCFL = "sdh"
DEFAULT_SRAD = 1.4


def _finite_positive_triplet(value: Any) -> tuple[float, float, float] | None:
    if value is None:
        return None
    if not isinstance(value, (list, tuple)) or len(value) != 3:
        raise ValueError("expected a 3-element array [x, y, z]")
    out = []
    for v in value:
        if isinstance(v, bool) or not isinstance(v, (int, float)):
            raise ValueError("triplet components must be numbers")
        f = float(v)
        if not math.isfinite(f) or f <= 0.0 or f > 1.0e5:
            raise ValueError("triplet components must be finite and in (0, 100000]")
        out.append(f)
    return (out[0], out[1], out[2])


class _StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class PrepParamsModel(_StrictModel):
    forcefield: Literal["AMBER", "CHARMM", "PARSE"] = DEFAULT_FORCEFIELD
    ph: float = Field(default=DEFAULT_PH, ge=0.0, le=14.0)
    drop_water: bool = Field(default=True, validation_alias="dropWater")
    titration_state_method: Literal["propka"] = Field(
        default="propka", validation_alias="titrationStateMethod"
    )

    @field_validator("forcefield", mode="before")
    @classmethod
    def _upper_ff(cls, v: Any) -> Any:
        return v.upper() if isinstance(v, str) else v

    @field_validator("ph")
    @classmethod
    def _finite_ph(cls, v: float) -> float:
        if not math.isfinite(v):
            raise ValueError("ph must be finite")
        return v

    def to_canonical(self) -> dict[str, str | float | bool]:
        return {
            "forcefield": self.forcefield,
            "ph": float(self.ph),
            "dropWater": bool(self.drop_water),
            "titrationStateMethod": self.titration_state_method,
        }


class SolverParamsModel(_StrictModel):
    method: Literal["mg-auto", "mg-manual"] = "mg-auto"
    dime: tuple[int, int, int] = DEFAULT_DIME
    pdie: float = Field(default=DEFAULT_PDIE, gt=0.0, le=1000.0)
    sdie: float = Field(default=DEFAULT_SDIE, gt=0.0, le=1000.0)
    ionic_strength: float = Field(
        default=DEFAULT_IONIC_STRENGTH, ge=0.0, le=10.0, validation_alias="ionicStrength"
    )
    temperature: float = Field(default=DEFAULT_TEMPERATURE, gt=0.0, le=1000.0)
    fglen: tuple[float, float, float] | None = None
    cglen: tuple[float, float, float] | None = None
    glen: tuple[float, float, float] | None = None
    spacing: tuple[float, float, float] | None = None
    bcfl: Literal["sdh", "mdh", "dir", "zer"] = DEFAULT_BCFL
    srad: float = Field(default=DEFAULT_SRAD, ge=0.5, le=5.0)

    @field_validator("dime", mode="before")
    @classmethod
    def _check_dime(cls, v: Any) -> Any:
        if not isinstance(v, (list, tuple)) or len(v) != 3:
            raise ValueError("dime must be [nx, ny, nz]")
        out = []
        for x in v:
            if isinstance(x, bool) or not isinstance(x, int):
                raise ValueError("dime components must be integers")
            if x < MIN_DIME_COMPONENT or x > MAX_DIME_COMPONENT:
                raise ValueError(
                    f"dime components must be in [{MIN_DIME_COMPONENT}, {MAX_DIME_COMPONENT}]"
                )
            out.append(x)
        return tuple(out)

    @field_validator("fglen", "cglen", "glen", "spacing", mode="before")
    @classmethod
    def _check_triplet(cls, v: Any) -> Any:
        return _finite_positive_triplet(v)

    @field_validator("pdie", "sdie", "ionic_strength", "temperature", "srad")
    @classmethod
    def _finite_float(cls, v: float) -> float:
        if not math.isfinite(v):
            raise ValueError("parameter must be finite")
        return v

    @field_validator("bcfl", mode="before")
    @classmethod
    def _lower_bcfl(cls, v: Any) -> Any:
        return v.lower() if isinstance(v, str) else v

    def validate_method_consistency(self) -> None:
        if self.method == "mg-auto" and (self.glen is not None or self.spacing is not None):
            raise ValueError(
                "glen/spacing apply to method='mg-manual'; use fglen/cglen with method='mg-auto'"
            )
        if self.method == "mg-manual" and self.spacing is not None and self.glen is not None:
            raise ValueError("specify either glen or spacing for mg-manual, not both")

    def to_canonical_box(self, resolved_box: dict[str, tuple[float, float, float]]) -> dict[str, Any]:
        d: dict[str, Any] = {
            "method": self.method,
            "dime": [int(x) for x in self.dime],
            "pdie": float(self.pdie),
            "sdie": float(self.sdie),
            "ionicStrength": float(self.ionic_strength),
            "temperature": float(self.temperature),
            "bcfl": self.bcfl,
            "srad": float(self.srad),
        }
        if self.method == "mg-auto":
            d["fglen"] = [float(x) for x in resolved_box["fglen"]]
            d["cglen"] = [float(x) for x in resolved_box["cglen"]]
            if self.spacing is not None:
                d["spacing"] = [float(x) for x in self.spacing]
        else:
            d["glen"] = [float(x) for x in resolved_box["glen"]]
        if self.spacing is not None:
            d["spacing"] = [float(x) for x in self.spacing]
        return d


def validate_dime_voxels(dime: tuple[int, int, int], max_voxels: int) -> int:
    nx, ny, nz = dime
    for v in (nx, ny, nz):
        if isinstance(v, bool) or not isinstance(v, int) or v < 2:
            raise ValueError("dime components must be integers >= 2")
    voxels = nx * ny * nz
    cap = min(int(max_voxels), HARD_MAX_GRID_VOXELS)
    if voxels > cap:
        raise ValueError(f"grid has {voxels} voxels, exceeding limit of {cap}")
    return voxels


def default_params_dicts() -> dict[str, Any]:
    prep = PrepParamsModel().to_canonical()
    sp = SolverParamsModel()
    sp.validate_method_consistency()
    return {"prepParams": prep, "solver": sp.model_dump()}
