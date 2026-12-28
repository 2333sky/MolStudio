# Hydrophobicity surface (Kyte–Doolittle)

PR-E3 of issue #22. Adds a non-destructive **Hydrophobicity** surface coloring mode on the left rail (`Hydrophobicity`, group `view`).

## Scientific scale and provenance

- Scale id: `kyte-doolittle-1982` (`KYTE_DOOLITTLE_SCALE_ID`), version `1.0.0` (`KYTE_DOOLITTLE_SCALE_VERSION`).
- Citation: Kyte J, Doolittle RF. *A simple method for displaying the hydropathic character of a protein.* J. Mol. Biol. 157, 105–132 (1982).
- Single source of truth: `src/domain/hydrophobicityScales.ts` (`KYTE_DOOLITTLE_VALUES`, 20 standard L-amino acids).
- Fixed full scale domain: `[-4.5, +4.5]` dimensionless hydropathy index (`ARG = -4.5` most hydrophilic, `ILE = +4.5` most hydrophobic).
- **Not** solvent accessibility (SASA) and **not** free energy (ΔG): colors describe each residue's physicochemical hydropathy, independent of how buried or exposed a residue's surface atoms are.

## Color mapping, palettes and unmapped rule

- Two diverging palettes, both anchored at hydropathy `0` on the palette midpoint `#f7f7f7`:
  - `blue-red` (default, `Blue–White–Red`): blue `#2b6cb0` (hydrophilic) → ivory-white `#f7f7f7` (0) → red `#c0392b` (hydrophobic).
  - `gold-teal` (`Teal–Ivory–Gold`): teal `#0f766e` → `#f7f7f7` → gold `#9c6b10`.
- `min`/`max` range defaults to `[-4.5, +4.5]`, can be narrowed (validated `min < max`), and updates legend and mapping consistently. Values outside the displayed range are clamped to the endpoints.
- **Unmapped residues** (`MSE`, `SEP`, `DA`, ligands like `MK1`, water `HOH`, mixed-composition microheterogeneous residues) return `MISSING_HYDROPHOBICITY_VALUE = 0` and are **always** painted explicit neutral grey `#b8b8b8` (`UNMAPPED_HYDROPHOBICITY_COLOR`), never the near-white midpoint color. The legend shows a separate grey swatch labelled `"Unmapped / non-standard (neutral grey)"` plus `"MSE / non-standard / ligands: neutral grey"`.
- `MSE` is deliberately **not** silently mapped to `MET`.

## Residue grouping, solvent and cache rules

- Residue key: `residueKeyOf(chain, resi)` (`chain|resi`, e.g. `A|25`), so altloc `A` and blank altloc atoms of the same residue share one value and insertion code `25A` never collides with `25`.
- Surface target:
  - `All polymer objects` (default): all visible polymer objects; surface mask is unioned with each object's non-solvent atom keys. **Solvent water is not auto-added to the surface mask** by this tool; if water is already in a surface mask, it is colored neutral grey.
  - `Current selection`: only selected non-solvent atoms of selected objects.
- Caching: per-residue values are cached by `hydrophobicityStructureFingerprint(atoms)` (content-derived SHA-256 over residue identity, altloc and coordinates; session also feeds domain revision into fallback fingerprints) + `scaleId` + `scaleVersion` in a bounded LRU (`HydrophobicityMapCache`). Layer colors additionally key by palette/range/unmapped color, but reuse the cached composition table. Adapter surface layer application is also signature-checked per structure/mask/config, and structure reloads re-parse Mol* `Structure` refs, so stale colors cannot persist after atom removal, coordinate edits or object reload.

## Non-destructive composition (Option A) and PyMOL color restoration

- Coloring uses **Option A**: hydrophobicity overpaint layers are appended *after* the domain's `colorLayers` inside the **same** Mol* `OverpaintStructureRepresentation3DFromBundle` cell (`ms/proj/<id>/surface/overpaint`) attached to the molecular-surface representation.
  - Later overpaint layers win in Mol*, so every atom in the visible surface mask gets either its KD hex or neutral grey; no underlying PyMOL color leaks through.
  - Sibling overpaint cells are intentionally **not** used: Mol* replaces `repr.state.overpaint` with `Overpaint.Empty` when one sibling overpaint cell is removed, which would hide user colors.
  - Domain state (`obj.colors`, `repColors`, `objectColors`) is never read-mutated or overwritten.
- Because surface mask changes would otherwise alter user masks, the session backs up each target object's prior `surface` mask set once and restores it (filtered to still-live atoms) on disable or target removal. Surface masks toggles use non-undoable domain mutations so hydrophobicity toggling does not pollute user undo history.
- Overpaint smoothing is forced off (`smoothColors: { name: 'off', params: {} }`) while hydrophobicity is active so Mol* does not spatially blur KD colors across residue boundaries; the previous `smoothColors` value is saved and restored on disable.
- Atom color groups are keyed by hex, bounding overpaint layers to at most 21 (20 KD values + unmapped grey) regardless of residue count.
