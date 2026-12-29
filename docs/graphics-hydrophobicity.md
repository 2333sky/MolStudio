# Hydrophobicity / lipophilicity surface (MLP and Kyte–Doolittle)

`Refs #22` (PR-E3, modernized onto domain `surfaceColoring`). MolStudio's **Hydrophobicity** left-rail tool (`group: 'view'`) renders a dedicated, non-destructive surface representation colored by a physicochemical scale:

- **MLP (default)**: Molecular Lipophilicity Potential (Fauchère–Pliska 1983 atom contributions), sampled from a regular 3D field grid computed in the browser.
- **Kyte–Doolittle (1982)**: residue hydropathy index mapped onto surface vertices via nearest indexed polymer atom.

> Hydrophobicity / lipophilicity here is a **physicochemical property** of residues or functional groups. It is **not** solvent accessibility (SASA — whether a surface is buried or exposed does not change a residue's scale value) and **not** a transfer free energy (ΔG).

## 1. Non-destructive architecture: domain `surfaceColoring` and a dedicated rep

Current implementation **supersedes** the original PR-E3 Option A design (overpaint layers appended to the domain surface plus surface-mask backup/restore). None of that mask/overpaint mutation remains:

- **Single source of truth**: `DomainState.surfaceColoring` (`src/domain/surfaceColoring.ts`), with `SurfaceColoringState = { kind: 'none' } | ElectrostaticsSurfaceColoring | HydrophobicitySurfaceColoring` (default `{ kind: 'none' }` in `src/domain/state.ts`).
  ```ts
  interface HydrophobicitySurfaceColoring {
    kind: 'hydrophobicity';
    scaleId: string;                    // 'mlp' | 'kyte-doolittle-1982'
    paletteId: string;                  // HydrophobicityPaletteId
    domain: [number, number];           // [min, max], min < max
    objectIds: string[];
    target: 'all' | 'selection';
    targetKeys: Record<string, string[]>; // objectId -> target atom keys
    fieldKey?: string;                  // MLP grid registry key (only when scaleId === 'mlp')
    surfaceType: 'molecular-surface' | 'gaussian-surface';
    probeRadius: number;
    opacity: number;
    showLegend?: boolean;
  }
  ```
- **Never touches domain colors, masks or overpaint**:
  - Domain `obj.colors`, `obj.repColors`, `objectColors` (PyMOL `color` / rep-color commands) are **never** read-modified or overwritten.
  - `masks.surface` (`domain` surface mask toggles) is **never** unioned, backed up or restored — water or non-target atoms simply are not in the coloring bundle's atom keys, and user surface masks stay exactly as the user set them.
  - The domain molecular surface (`ms/proj/<id>/surface/rep`) and its overpaint cell (`ms/proj/<id>/surface/overpaint`, driven by domain `colorLayers`) are **left alone** (no `colorTheme` override, no `smoothColors` override on the domain surface, no appended hydrophobicity overpaint layers).
- **Dedicated Mol* nodes** (`src/engine/molstarAdapter.ts`):
  - Component ref `ms/proj/<id>/surface-coloring/comp` (label ``${record.name} surface coloring``, `StateTransforms.Model.StructureComponent` with `type: { name: 'bundle', params: bundleForStructure(structure, new Set(keys)) }`), attached under the object's root structure ref.
  - Representation ref `ms/proj/<id>/surface-coloring/rep` (`StateTransforms.Representation.StructureRepresentation3D` with `createStructureRepresentationParams`).
  - Vertex `ColorTheme` registered in `plugin.representation.structure.themes.colorThemeRegistry` (`'ms-hydrophobicity-mlp'` or `'ms-hydrophobicity-kd'`).
- **Mutual exclusion with electrostatics**: because both use the single `surfaceColoring` slot, at most one property surface coloring (and therefore at most one viewport color key) is active at a time. Enabling hydrophobicity while electrostatics is active replaces `surfaceColoring` and calls `electrostaticGridStore.unpin(prev.fieldKey)`; enabling electrostatics while MLP hydrophobicity is active unpins the old MLP `fieldKey`.
- **Domain pure helpers retained**: `computeHydrophobicityColorGroups` and `HydrophobicityMapCache` in `src/domain/hydrophobicityScales.ts` still exist as pure per-residue/hex-grouping utilities and are used by `session.getHydrophobicitySurface()` to compute status summary counts — they are **not** used to build Mol* overpaint layers on surfaces.

### Session lifecycle and undo

`session.setHydrophobicitySurface(request)` (`src/stores/session.ts`):

- `request` (`HydrophobicitySurfaceRequest`): `{ scaleId?, paletteId?, range?, target?, surfaceType?, probeRadius?, opacity?, showLegend? }`.
  - `scaleId` defaults to `DEFAULT_HYDROPHOBICITY_SCALE_ID` (`'mlp'`, validated via `getHydrophobicityScale` which throws on unknown scale ids).
  - `paletteId` must be one of `'lipophilicity' | 'blue-red' | 'gold-teal'` else falls back to `defaultPaletteForScale(scale.id)` (`'blue-red'` for KD, `'lipophilicity'` for MLP).
  - `range` defaults to `defaultRangeForScale(scale.id)` (the scale's full `domain`) and is validated by `normalizeHydrophobicityRange` (finite numbers with `min < max`, otherwise throws `'Hydrophobicity range requires finite values with min < max.'`).
  - `surfaceType`/`probeRadius`/`opacity` default to `request.*` if supplied, else inherit from any non-`none` previous `surfaceColoring` (`prevSurfaceTypeOf`/`prevProbeRadiusOf`/`prevOpacityOf`), else `'molecular-surface'` / `1.4` / `1`. `showLegend` defaults to `request.showLegend` ?? previous hydro `showLegend` ?? `true`.
- **Target atom resolution**:
  - `target: 'all'` (default): every domain object with `objectVisible.get(obj.id) !== false` (hidden objects skipped).
  - `target: 'selection'`: only objects with a non-empty `state.currentSelection.get(obj.id)`; only atoms in that selection.
  - In both cases atoms must satisfy `atom.isPolymer && !atom.isSolvent`. Keys are grouped per `objectId` into `targetKeys` (`objectIds = Object.keys(targetKeys)`).
  - If nothing matches, **throws before any domain mutation** (`runDomainMutation` is not called, so no partial state):
    - Selection: `'Current selection contains no polymer residues. Select polymer residues before enabling hydrophobicity.'`
    - All: `'No visible polymer objects available for hydrophobicity surface.'`
- **MLP field creation**: when `scaleId === 'mlp'`, computes `field = computeMlpField(targetAtoms)`, stores `fieldKey = putMlpGrid(field)`, calls `pinMlpGrid(fieldKey)`, and asynchronously persists to IndexedDB via `void saveMlpGridToCache(fieldKey, field).catch(() => {})`. (KD computes no grid and sets no `fieldKey`.)
- **Unpin replaced grids**: unpins `prev.fieldKey` when replacing a previous hydro MLP coloring with a different `fieldKey`, and unpins `prev.fieldKey` in `electrostaticGridStore` when replacing an electrostatics coloring.
- Writes `work.surfaceColoring = { kind: 'hydrophobicity', ... }` inside `runDomainMutation(..., true)` — **undoable** (pushes `undoStack`, clears `redoStack`) — and returns `this.getHydrophobicitySurface()`.
- `recolorHydrophobicitySurface({ paletteId?, range?, showLegend? })`: updates only `paletteId` / `domain` / `showLegend` on an active hydro `surfaceColoring` with **`undoable = false`**. It does **not** recompute MLP grids or rebuild bundles (only `colorSig` changes → in-place recolor). If `surfaceColoring.kind !== 'hydrophobicity'` it is a no-op returning `idleHydrophobicityStatus()`.
- `clearHydrophobicitySurface()`: if currently hydro, calls `unpinMlpGrid(prev.fieldKey)` (if present) and sets `work.surfaceColoring = { kind: 'none' }` with **`undoable = true`**, then returns `idleHydrophobicityStatus()`. On the next projection sync the adapter deletes `.../surface-coloring/rep` and `.../surface-coloring/comp` and clears inactive KD spatial indexes. Domain surface, masks, PyMOL atom colors and domain overpaint are untouched throughout.

### Persistence and scene/project recall

- Scene JSON (`SceneRecord.surfaceColoring` via `cloneSurfaceColoring` in `src/domain/scenes.ts` / `src/tools/scenesRun.ts`) and project JSON (`src/persistence/project.ts`) **serialize the lightweight `HydrophobicitySurfaceColoring` object** (including `targetKeys`, `domain`, `paletteId`, `scaleId`, and `fieldKey` for MLP) — never `MlpField.values` or solver secrets.
- `normalizeSurfaceColoring` validates/normalizes on load: invalid or empty `targetKeys` → `{ kind: 'none' }`; `objectIds` is filtered to ids with non-empty `targetKeys[id]` (falling back to `Object.keys(targetKeys)`); `domain` must have finite `min < max` (else `[-20, 20]`); `surfaceType` normalized to `'gaussian-surface'` or `'molecular-surface'`; `probeRadius >= 0.1`, `opacity` clamped to `[0, 1]`.
- **Scene recall**: `applySceneToState` restores `state.surfaceColoring`, and the adapter's projection sync renders from it:
  - **KD**: needs no serialized blob. `ensureHydrophobicityKdAtoms(objectId, record.atoms, scaleId)` rebuilds the per-object spatial index deterministically from current atom coordinates and residue `resn` on demand.
  - **MLP**: `planSurfaceColoring` requires `coloring.fieldKey` to resolve via `getMlpGrid(fieldKey)` in the in-memory registry. If `fieldKey` is absent it returns `{ status: 'invalid' }` (no reload); if the grid is not in memory (e.g. after page reload or LRU eviction), it triggers `requestMlpGridReload(fieldKey)` (`molstarAdapter.ts`) and returns `{ status: 'waiting' }` for that pass; the async loader reads IndexedDB store `mlp-grids` via `loadMlpGridFromCache(fieldKey)`, re-inserts under the **same** key with `putMlpGrid(field, fieldKey)` + `pinMlpGrid(fieldKey)`, and calls `scheduleProjectionSync()`. Because only `{ status: 'ready' }` objects enter `keep`, any previously attached `surface-coloring` rep/comp for that object (and any now-unused KD spatial index) is removed by `syncSurfaceColoring` during `'waiting'`/`'invalid'` passes rather than leaving stale colors on screen, and re-attaches once `scheduleProjectionSync()` re-plans with the grid in memory. (If IndexedDB was cleared, re-enabling hydrophobicity recomputes the field locally from current atoms — hydrophobicity never requires an external network service.)

## 2. Scales and scientific provenance

`src/domain/hydrophobicityScales.ts` and `src/domain/mlpField.ts` are the single sources of truth. `HYDROPHOBICITY_SCALES = [MLP_SCALE, KYTE_DOOLITTLE_SCALE]` — this order is also the option order of `hydrophob-scale` in the UI.

### MLP — Molecular Lipophilicity Potential (default)

| Property | Value |
| --- | --- |
| Scale id / version | `'mlp'` (`MLP_SCALE_ID` / `DEFAULT_HYDROPHOBICITY_SCALE_ID`) / `'1.0.0'` (`MLP_SCALE_VERSION`) |
| `name` (legend title) | `'MLP (lipophilicity potential)'` |
| `label` (panel option label) | `'MLP — Fauchère–Pliska lipophilicity'` |
| `unit` | `'MLP potential'` |
| `domain` (`MLP_DOMAIN`) | `[-20, 20]` (default displayed range `[-20, 20]`, `DEFAULT_HYDROPHOBICITY_RANGE`) |
| Default palette | `'lipophilicity'` (`defaultPaletteForScale('mlp')` and `DEFAULT_HYDROPHOBICITY_PALETTE`) |
| Citation | `'Fauchère JL, Pliska V. Eur J Med Chem. 1983;18:369–375.'` |

Atom parameter table `MLP_FI_TABLE` (FIDATA atom lipophilicity contributions `f_i` keyed by 3-letter `resn` and cleaned PDB atom name — leading digits stripped, surrounding quotes/whitespace removed, uppercased):

- Backbone shared by standard amino acids: `C: -0.1002`, `CA: -0.1571`, `N: -0.6149`, `O: -0.0233` (`GLY` overrides `CA` to `-0.2018`).
- 20 standard amino acids (`ALA`, `ARG`, `ASN`, `ASP`, `CYS`, `GLN`, `GLU`, `GLY`, `HIS`, `ILE`, `LEU`, `LYS`, `MET`, `PHE`, `PRO`, `SER`, `THR`, `TRP`, `TYR`, `VAL`) plus common modified/cap entries: `MSE` (includes `SE: 0.6601`, so **MLP does map `MSE`**, unlike KD), `HYP`, `PCA`, `ACE`, `NME`, `NH2`, `UNK` (backbone values only).
- Hydrogens (`isHydrogenAtom`: `isHydrogen` flag, element `H`/`D`, or cleaned atom name starting with `H`/`D`) have `f_i = 0` and never contribute to the field; unlisted atoms/residues also yield `f_i = 0` (`mlpFiForAtom`).

Grid field computation `computeMlpField(atoms, options)` (`src/domain/mlpField.ts`):

- Parameters: `spacing = MLP_DEFAULT_SPACING = 1` Å (isotropic; must be finite `> 0`), `maxDistance = MLP_DEFAULT_MAX_DISTANCE = 5` Å, `gridMargin = MLP_DEFAULT_GRID_MARGIN = 10` Å.
- Bounding box: min/max over all finite-coordinate input atoms on each axis, padded by `±gridMargin`. Span rounding to an integer number of grid intervals: `span = hiRaw - loRaw`, `rem = span % spacing`, `adjustment = (rem === 0 ? 0 : (spacing - rem) % spacing) / 2`, `lo = loRaw - adjustment`, `hi = hiRaw + adjustment`, `ngrid = Math.round((hi - lo) / spacing)`, node count `n = ngrid + 1`. Stored `origin` is `[lo_x, lo_y, lo_z]` and `spacing` is the scalar isotropic step.
- Node value at grid point `r` (node positions `origin + index * spacing`):
  ```text
  f(r) = Σ_{atoms with f_i ≠ 0} 100 · f_i · exp(−|r − r_atom|)     (summed only for |r − r_atom| ≤ maxDistance)
  ```
  Implementation iterates atoms with `f_i ≠ 0` over their bounded index box `[ceil((coord - maxDistance - origin)/spacing), floor((coord + maxDistance - origin)/spacing)]` and skips nodes with squared distance `> maxDistance²`, writing into `values: Float32Array` in OpenDX-like index order **`(i * ny + j) * nz + k` (`z` fastest)**. `dimensions` is `[nx, ny, nz]` (node counts, not interval counts).
- Sampling `sampleMlpField(field, x, y, z)`: trilinear interpolation over the 8 neighboring nodes. Non-finite coordinates or positions outside the node extents (`origin` to `origin + (n-1)*spacing` on each axis, tolerance **`1e-4` Å**) return **`NaN`** (never clamped silently from outside; inside the tolerance band the fractional index is clamped to `[0, n-1]`).
- `mlpMeanFiForResidue(resn)`: mean of the **non-zero** `f_i` values in that residue's table entry (fallback `0`), used by scalar residue helpers.

### Kyte–Doolittle hydropathy (1982)

| Property | Value |
| --- | --- |
| Scale id / version | `'kyte-doolittle-1982'` (`KYTE_DOOLITTLE_SCALE_ID`; alias `HYDROPHOBICITY_SCALE_VERSION`) / `'1.0.0'` (`KYTE_DOOLITTLE_SCALE_VERSION`) |
| `name` (legend title) | `'Kyte–Doolittle'` |
| `label` (panel option label) | `'Kyte–Doolittle (1982)'` |
| `unit` | `'hydropathy index (dimensionless)'` (`KYTE_DOOLITTLE_UNIT`) |
| `domain` (`KYTE_DOOLITTLE_DOMAIN`) | `[-4.5, 4.5]` (`KYTE_DOOLITTLE_DOMAIN`) |
| Default palette | `'blue-red'` (`defaultPaletteForScale('kyte-doolittle-1982')`) |
| Citation | `'Kyte J, Doolittle RF. J Mol Biol. 1982;157:105–132.'` |

Exact 20 standard L-amino acid values `KYTE_DOOLITTLE_VALUES` (single source of truth; `ARG = -4.5` most hydrophilic, `ILE = +4.5` most hydrophobic):

| ALA | ARG | ASN | ASP | CYS | GLN | GLU | GLY | HIS | ILE |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1.8 | -4.5 | -3.5 | -3.5 | 2.5 | -3.5 | -3.5 | -0.4 | -3.2 | 4.5 |

| LEU | LYS | MET | PHE | PRO | SER | THR | TRP | TYR | VAL |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 3.8 | -3.9 | 1.9 | 2.8 | -1.6 | -0.8 | -0.7 | -0.9 | -1.3 | 4.2 |

**Unmapped residues and the `#b8b8b8` rule**:

- `isMappedHydrophobicityResidue(resn, scaleId)`:
  - KD: `scale.values[resn.trim().toUpperCase()] !== undefined`. Thus `MSE` (selenomethionine) is deliberately **not** mapped to `MET`; `SEP`, `DA`, `MK1` (ligands), `HOH` (water) and nucleic acids are unmapped under KD.
  - MLP: `isMlpMappedResidue(resn)` — `MLP_FI_TABLE` has an entry containing at least one non-zero `f_i` (so `MSE` is mapped for MLP).
- In `HydrophobicityMapCache` (residue summary composition used by `getHydrophobicitySurface()`), KD additionally requires a residue group (`chain|resi`, via `hydrophobicityResidueKey` = `residueKeyOf(chain, resi)`, so altloc `A`/blank share a residue while insertion codes `25` and `25A` stay distinct) to have a **single** `resn` (`comps.size === 1`); microheterogeneous mixed-comp residues get `mapped: false`. (The per-vertex KD surface ColorTheme maps surface points via nearest indexed atom's `resn` — see Section 4.)
- Scalar sentinel vs surface color: `hydrophobicityValueForResidue` returns `MISSING_HYDROPHOBICITY_VALUE = 0` for unmapped KD `resn` **as a numeric placeholder only**. Coloring functions never paint unmapped entries with `palette(0)`:
  - `hydrophobicityColorForResidue` returns `UNMAPPED_HYDROPHOBICITY_COLOR` (`'#b8b8b8'`) whenever `!isMappedHydrophobicityResidue`.
  - Both Mol* ColorThemes return `HYDROPHOBICITY_FALLBACK_COLOR = Color(0xb8b8b8)` for unmapped, missing-field, non-position, or out-of-grid vertices. `#b8b8b8` is explicit neutral grey, visually distinct from both palettes' near-white midpoints (`#ffffff` / `#f7f7f7`).

## 3. Palettes, range mapping and validation

`HYDROPHOBICITY_PALETTES` (`HydrophobicityPaletteId = 'lipophilicity' | 'blue-red' | 'gold-teal'`), in UI option order for `hydrophob-palette`:

| Palette ID | `label` (panel option & Selector) | Negative (`min`) | Midpoint (`0`) | Positive (`max`) | Direction labels (`negativeDirectionLabel` / `positiveDirectionLabel`) |
| --- | --- | --- | --- | --- | --- |
| `lipophilicity` (**default for MLP & overall default**) | `'Lipophilicity (teal → white → gold)'` | `#008b8b` (teal) | `#ffffff` (white) | `#b8860b` (gold) | `'Teal = lipophobic (−)'` / `'Gold = lipophilic (+)'` |
| `blue-red` (default for KD) | `'Blue–White–Red (hydrophilic → hydrophobic)'` | `#2b6cb0` (blue) | `#f7f7f7` (ivory-white) | `#c0392b` (red) | `'Blue = hydrophilic (−)'` / `'Red = hydrophobic (+)'` |
| `gold-teal` | `'Teal–Ivory–Gold (hydrophilic → hydrophobic)'` | `#0f766e` (teal) | `#f7f7f7` (ivory) | `#9c6b10` (gold) | `'Teal = hydrophilic (−)'` / `'Gold = hydrophobic (+)'` |

(Note: the panel Selector labels come from `HYDROPHOBICITY_PALETTES.map(p => ({ value: p.id, label: p.label }))`, so they use the arrow labels above. Inside `colorThemes.ts` the Mol* `PD.Select` metadata labels are slightly shorter — `'Lipophilicity (teal – white – gold)'`, `'Blue – White – Red'`, `'Teal – Ivory – Gold'` — and only affect Mol* theme metadata, not the panel UI or `SurfaceColorKey`.)

Range and color math:

- `normalizeHydrophobicityRange(range)` requires a length-2 array of finite numbers with `min < max`; otherwise throws (`'Hydrophobicity range must be [min, max].'` or `'Hydrophobicity range requires finite values with min < max.'`).
- `hydrophobicityColorForValue(value, paletteId, range)` (`src/domain/hydrophobicityScales.ts`) and `createHydrophobicityColorFn(paletteId, domain)` (hoisted per-theme factory in `colorThemes.ts`, with identical `Math.round` per RGB channel) compute:
  - value clamped to `v = clamp(value, min, max)` (non-finite `value` throws in `hydrophobicityColorForValue` and returns `HYDROPHOBICITY_FALLBACK_COLOR` in `createHydrophobicityColorFn`).
  - `[min, 0]` branch (`v <= 0`): piecewise lerp `negativeColor → midpointColor` with `t = (v - min) / (0 - min)` (guarded `1` if `min === 0`), `t` clamped to `[0, 1]`.
  - `[0, max]` branch (`v > 0`): `midpointColor → positiveColor` with `t = v / max` (guarded `1` if `max === 0`).
  - The displayed range may be narrowed symmetrically or asymmetrically around 0, but both endpoints must satisfy `min < max` (the `0` anchor is fixed at the palette midpoint).
- `hydrophobicityColorbarCss(paletteId, range)` produces the exact CSS legend swatch gradient: `linear-gradient(90deg, ${negativeColor} 0%, ${midpointColor} ${pivot.toFixed(2)}%, ${positiveColor} 100%)` where `pivot = clamp(((0 - min) / (max - min)) * 100, 0, 100)`.

## 4. Mol* `ColorTheme` providers and per-vertex resolution

Both providers live in `src/graphics/surfaceProperties/hydrophobicity/colorThemes.ts`, are registered idempotently by `registerHydrophobicityColorThemes(plugin)` during `syncSurfaceColoring`, and use **`granularity: 'vertex'`**, **`preferSmoothing: false`**, **`legend: undefined`** (the DOM `SurfaceColorKey` legend is used instead), and rep `type.params.smoothColors = { name: 'off', params: {} }`.

Shared representation params built in `planSurfaceColoring` (`molstarAdapter.ts`):

- `surfaceType`: `coloring.surfaceType` — default `'molecular-surface'` (`typeParams.probeRadius = coloring.probeRadius`, default `1.4`), or `'gaussian-surface'` (`typeParams.radiusOffset = Math.max(0, coloring.probeRadius - 1.4)`).
- `typeParams`: `{ alpha: coloring.opacity, solidInterior: false, smoothColors: { name: 'off', params: {} }, clip: currentClipParam() }`.
- Unlike electrostatics, hydrophobicity `planSurfaceColoring` is **not** gated on `unit.conformation.operator.isIdentity` (the adapter applies that gate only for `coloring.kind === 'electrostatics'`).
- Covered bundle keys per object: `coloring.targetKeys[objectId]` when present and non-empty (mapped through `stripDuplicateSuffix` and deduplicated), else `polymerKeysForRecord(record)` (non-solvent `isPolymer !== false` atoms, fallback non-solvent, deduplicated). If `keys.length === 0` (or `createStructureRepresentationParams` throws) `planSurfaceColoring` returns `{ status: 'invalid' }`; combined with MLP `'waiting'`/`'invalid'`, non-`'ready'` objects are excluded from `keep` so `syncSurfaceColoring` removes any previously attached coloring `rep`/`comp` for that pass instead of retaining stale geometry/colors.

### `'ms-hydrophobicity-mlp'` (`HYDROPHOBICITY_MLP_THEME_NAME`)

- Provider label `'MLP lipophilicity potential'`; `defaultValues` palette `'lipophilicity'`, domain `[-20, 20]`.
- `colorTheme.params` passed by adapter: `{ fieldKey, paletteId, domain: [coloring.domain[0], coloring.domain[1]] }` (`fallbackColor` defaults to `Color(0xb8b8b8)` via param definition).
- Sampling: `field = getMlpGrid(props.fieldKey)` resolved once per `factory` call (only if in memory). For each vertex with `isPositionLocation(loc)` it evaluates `sampleMlpField(field, loc.position[0], loc.position[1], loc.position[2])` **at the vertex position itself — no normal offset** (deliberately matching ChimeraX `mlp`, which calls `color_sample` on molecular surface vertices; contrast with ES's 1.4 Å outward offset).
- Non-finite sample (outside grid node extents / `NaN` coordinate) or missing `field` → `fallback` (`#b8b8b8`).

### `'ms-hydrophobicity-kd'` (`HYDROPHOBICITY_KD_THEME_NAME`)

- Provider label `'Kyte–Doolittle hydropathy'`; `defaultValues` palette `'blue-red'`, domain `[-4.5, 4.5]`, `scaleId` `KYTE_DOOLITTLE_SCALE_ID`.
- `colorTheme.params` passed by adapter: `{ objectId, scaleId: coloring.scaleId, paletteId: coloring.paletteId, domain: [coloring.domain[0], coloring.domain[1]] }`.
- Why not `granularity: 'group'`: molecular-surface vertices are interpolated over atom positions and Mol* group IDs do not cleanly represent solvent-excluded patches bridging residues; instead the adapter maintains a deterministic **per-object spatial hash index** and maps each surface vertex to its nearest indexed polymer atom.
- Spatial index (`prepareHydrophobicityKdAtoms` / `ensureHydrophobicityKdAtoms`):
  - Bucket size `KD_CELL_SIZE = 4` Å (`bucketKey(ix, iy, iz)` with `Math.floor(coord / 4)`), search cutoff `KD_CUTOFF = 4` Å.
  - Indexes only atoms with `isPolymer !== false && !isSolvent && !isHydrogen` and finite `x, y, z`. Each indexed item stores `{ x, y, z, value: hydrophobicityValueForResidue(a.resn, scaleId), mapped: isMappedHydrophobicityResidue(a.resn, scaleId) }`.
  - `ensureHydrophobicityKdAtoms` computes signature `${scaleId}|${count}|${coordHash}` (hash over `Math.round(coord * 100)` of indexed atoms). If unchanged for `objectId`, reuses the existing index and `version` (`rebuilt: false`); otherwise rebuilds and increments global `kdVersionCounter` (`version`).
  - The adapter puts `extraSig = kd.version` into `colorSig` (and records `kdActiveIds` per sync), so a coordinate/scale-triggered rebuild **always** triggers `updateColoringRepInPlace` to refresh vertex colors even if theme params strings did not change. Indexes for objects no longer active in KD mode are removed via `clearHydrophobicityKdAtoms(objectId)` at the end of `syncSurfaceColoring`.
- Lookup `sampleKdValue(objectId, x, y, z)`: searches the `3×3×3` neighboring buckets around the vertex's bucket for indexed atoms within squared distance `<= cutoff²` (`16` Å²) and returns the closest one's `value` — or **`null`** when no indexed atom is within 4 Å **or** the closest indexed atom has `mapped === false`.
- Theme `color(loc)`: non-position location or `sampleKdValue(...) === null` → `fallback` (`#b8b8b8`); otherwise `createHydrophobicityColorFn(paletteId, domain)(value)`.

### Adapter sync, in-place recolor and cleanup

`syncSurfaceColoring(projection)` (`molstarAdapter.ts`) decides per `objectId` in `coloring.objectIds`:

- Skip (do not keep) when object is absent from `projection.objects`, `obj.visible === false`, no loaded adapter `record`, or `this.objectVisible.get(objectId) === false` — hydrophobicity never forces hidden objects visible.
- `geometrySig = JSON.stringify([coloring.kind, objectId, surfaceType, coloring.probeRadius, keys.length, hashKeyList(keys)])` and `colorSig = JSON.stringify([themeName, colorParams, coloring.opacity, extraSig])`:
  - Same `geometrySig`, different `colorSig` → `updateColoringRepInPlace(repRef, plan)` (Mol* `update` on existing rep ref changing `colorTheme` merged params, `alpha`, `smoothColors: 'off'`, `solidInterior: false`, `clip`) — no bundle rebuild, no grid recomputation for palette/range/opacity changes.
  - Different `geometrySig` (or pre-existing stale cells in `plugin.state.data.cells`) → delete old `repRef`/`compRef` first, then create bundle component + representation anew.
  - Any `coloringNodes` entries whose `objectId` is not in `keep` (disabled, target changed, object hidden/deleted, hydro replaced by ES or vice versa) → `deleteRefs([node.repRef, node.compRef])` and removed from `coloringNodes`.

## 5. Panel UI, controls and status (`HydrophobicityPanel.tsx`)

Panel container: `ToolPanel` with `title="Hydrophobicity"`, `toolId={extension?.id ?? 'hydrophobicity-surface'}` (rendered by `ToolPanel` as `<section role="dialog" aria-label="Hydrophobicity panel">`), inner root `<div className="ms-hydrophob" data-hydrophob-panel="1">`.

Intro copy explicitly states: it colors a dedicated surface representation by MLP lipophilicity potential (default) or residue Kyte–Doolittle hydropathy, uses independent domain `surfaceColoring` — PyMOL atom colors and surface masks are never changed — and is a physicochemical property, not solvent accessibility or ΔG.

Controls (Astryx wrappers from `src/components/ui/` — `Selector` testid is on `button[role="combobox"]` with popover `role="option"` items; `NumberInput` is `role="spinbutton"` committing on Enter/blur; `Switch` testid is on `input[role="switch"]`):

| Control testid | Widget / label | Behavior |
| --- | --- | --- |
| `hydrophob-scale` | `Selector`, label `Scale`, options from `HYDROPHOBICITY_SCALES` (`mlp` → `"MLP — Fauchère–Pliska lipophilicity"`, `kyte-doolittle-1982` → `"Kyte–Doolittle (1982)"`) | Disabled while `busy`. Resets palette and range to `defaultPaletteForScale(next)` / `defaultRangeForScale(next)`. If currently active, immediately re-runs `applyEnable` with the new scale (recomputing MLP grid when switching to `mlp`, or building KD spatial index when switching to KD). |
| `hydrophob-target` | `Selector`, label `Target`, options `all` → `"All polymer objects"`, `selection` → `"Current selection"` | Disabled while `busy`. Updates draft; if active, immediately re-runs `applyEnable` with the new target. |
| `hydrophob-palette` | `Selector`, label `Diverging palette`, options from `HYDROPHOBICITY_PALETTES` | Disabled while `busy`. If active, calls `recolorHydrophobicitySurface({ paletteId })` (in-place recolor only, no grid rebuild). |
| `hydrophob-min` | `NumberInput`, label `Min (hydrophilic)`, `step={0.1}` | Disabled while `busy`. On commit, if `nextMin < range[1]` clears error, updates draft and (if active) calls `recolorHydrophobicitySurface({ range: next })`; else sets error `"Range must have min < max."`. |
| `hydrophob-max` | `NumberInput`, label `Max (hydrophobic)`, `step={0.1}` | Symmetric validation `range[0] < nextMax` and same error string. |
| (range hint div) | `.ms-hydrophob-range-hint` | Text ``Scale domain ${formatTick(scale.domain[0])} … ${formatTick(scale.domain[1])}. Press Enter or blur to apply a range.`` (`formatTick` gives `-20.0 … +20.0` for MLP and `-4.5 … +4.5` for KD). |
| `hydrophob-legend-toggle` | `Switch`, label `Show legend` | Updates draft; if active, calls `recolorHydrophobicitySurface({ showLegend: checked })` (non-undoable; hides/shows viewport `SurfaceColorKey`). |
| `hydrophob-toggle` | Single `Button`, `label={active ? 'Disable hydrophobicity' : 'Enable hydrophobicity'}`, `aria-pressed={active}`, `variant={active ? 'secondary' : 'primary'}`, `isDisabled={busy}` | Single primary action toggle (no extra confirmation buttons). Enable validates `range[0] < range[1]` (else sets `"Range must have min < max."`) and calls `setHydrophobicitySurface({ scaleId, paletteId, range, target, showLegend })`; Disable calls `clearHydrophobicitySurface()`. |

Error and status blocks:

- `hydrophob-error` (`role="alert"`, `.ms-hydrophob-error`): rendered only when `error` is non-null. Any thrown error from session methods (empty selection, no visible polymer objects, invalid range) is caught by `run` and shown here (guarded by `requestSeq` so stale async completions cannot overwrite newer state).
- `hydrophob-status` (`.ms-hydrophob-status`, `data-active="true" | "false"`, `aria-live="polite"`):
  - `<strong>`: `'Hydrophobicity surface active'` or `'Hydrophobicity surface off'`.
  - ``Residues: ${status.mappedResidueCount} mapped · ${status.unmappedResidueCount} unmapped``
  - `Unmapped residues / outside grid use neutral grey (#b8b8b8).`
- Draft state synchronization: `useEffect` syncs `draftScaleId`/`draftTarget`/`draftPaletteId`/`draftRange`/`draftShowLegend` from `activeColoring` whenever domain `surfaceColoring` changes (e.g. undo, scene recall, or ES enabling), so the controls reflect what is actually applied.

### `session.getHydrophobicitySurface()` status shape (and its legacy fields)

- Returns `idleHydrophobicityStatus()` (`active: false`, `applied: false`, `scaleId: 'mlp'`, `scaleVersion: '1.0.0'`, `paletteId: 'lipophilicity'`, `range: [-20, 20]`, empty `objectIds`/`objects`, zero counts and zeroed `cache` stats) whenever `domain.surfaceColoring.kind !== 'hydrophobicity'`.
- When active (`computeDomainHydrophobicityStatus`): returns `{ active: true, applied: true, scaleId, scaleVersion, paletteId, range: [domain[0], domain[1]], objectIds, residueCount, mappedResidueCount, unmappedResidueCount, objects, cache: { size, hits, misses } }`, where `cache` is `session.hydrophobMapCache` (`HydrophobicityMapCache`, default max **32** entries keyed by `${hydrophobicityStructureFingerprint(atoms, obj.revision)}|${scaleId}|${scale.version}`; fingerprint is SHA-256 over sorted tab-separated rows of `hydrophobicityResidueKey(a)` (`chain|resi`), uppercased `resn`, atom `key`, `altloc`, `x`, `y`, `z` prefixed by `<revision>\n`). Thus atom removal, coordinate/revision changes or scale changes miss the summary cache and recompute counts deterministically (see E2E test 2).
- **Important for tests — legacy overpaint diagnostic fields are stubs**: each `objects[i]` (`HydrophobicityObjectSurfaceStats`) intentionally reports `surfaceRepPresent: false`, `smoothColors: 'off'`, `colorLayerCount: 0`, `layerColors: []`, `overpaintRef: null` (alongside real `objectId`, `structureFingerprint`, `cacheKey`, `cacheHit`, and per-object `residueCount`/`mappedResidueCount`/`unmappedResidueCount` computed via `computeHydrophobicityColorGroups` over `targetKeys`). Do **not** assert `layerColors` or `colorLayerCount` to verify surface colors. Assert:
  1. Mol* state tree node `ms/proj/<id>/surface-coloring/rep` exists with `colorTheme.name` (`'ms-hydrophobicity-mlp'` / `'ms-hydrophobicity-kd'`) and expected `colorTheme.params` / `type.params`, and `ms/proj/<id>/surface/rep` plus domain masks/colors/overpaint are unchanged; and
  2. WebGL canvas pixel colors (diverging palette endpoints/midpoint and `#b8b8b8` presence/differences).

## 6. Viewport color key (`SurfaceColorKey` hydrophobicity branch)

`SurfaceColorKey` (`src/components/viewport/SurfaceColorKey.tsx`) renders inside the viewport DOM tree (mounted in `Viewport.tsx` inside `.ms-viewport` as a **sibling** of `#molstudio-viewport`, **no portal**, pointer-transparent via CSS class `.ms-surface-color-key`). Because it is a sibling of the canvas container, screenshots of `#molstudio-viewport` alone do not include the legend DOM. It returns `null` (assert with `toHaveCount(0)`, never `not.toBeVisible()`) whenever `domain.surfaceColoring.kind === 'none'` or `coloring.showLegend === false`. Dark custom hex backgrounds (`hexLuminance(backgroundToHex(background)) < 0.45`) add `ms-surface-color-key--dark`.

When `coloring.kind === 'hydrophobicity'`, `SurfaceColorKey` renders `data-testid="hydrophobicity-legend"` (`role="group"`, `aria-label="${scale.name} hydrophobicity legend"`, `data-scale-id={scale.id}`, `data-palette={paletteId}` where palette is normalized to `'blue-red' | 'gold-teal'` or fallback `'lipophilicity'`):

1. Title `.ms-surface-color-key__title`: `scale.name` (`MLP (lipophilicity potential)` or `Kyte–Doolittle`).
2. Unit row: `scale.unit` (`MLP potential` or `hydropathy index (dimensionless)`).
3. Colorbar `data-testid="hydrophobicity-colorbar"` (`aria-hidden="true"`): attributes `data-min={domain[0]}`, `data-max={domain[1]}`, inline CSS `background: hydrophobicityColorbarCss(paletteId, domain)` (`linear-gradient(90deg, ...)` with pivot at the exact `0` position).
4. Ticks: `hydrophob-legend-min` (`formatHydrophobLegendTick(domain[0])` — `0` for `0`, positive values with `+` prefix and one decimal e.g. `+4.5`, negative with one decimal e.g. `-20.0`), a plain `<span>0</span>` **only when `domain[0] < 0 && domain[1] > 0`**, and `hydrophob-legend-max`.
5. Interpretation line: `INTERPRETATION_TEXT` = `'Positive = hydrophobic · Negative = hydrophilic'` (verbatim for both scales).
6. Palette direction line: `${palette.negativeDirectionLabel} · ${palette.positiveDirectionLabel}` — verbatim `Teal = lipophobic (−) · Gold = lipophilic (+)` (`lipophilicity`), `Blue = hydrophilic (−) · Red = hydrophobic (+)` (`blue-red`), or `Teal = hydrophilic (−) · Gold = hydrophobic (+)` (`gold-teal`).
7. Unmapped swatch row (wrapper `div` with `title={UNMAPPED_LEGEND_NOTE}`): swatch `data-testid="hydrophob-unmapped-swatch"` with inline `backgroundColor: #b8b8b8` (`UNMAPPED_HYDROPHOBICITY_COLOR`), label `UNMAPPED_LEGEND_LABEL` = `'Unmapped / outside grid (neutral grey)'`.
8. Note line: `UNMAPPED_LEGEND_NOTE` = `'Unmapped residues / outside grid: neutral grey'`.
9. Citation line: `scale.citation`.

## 7. Tests

- **Domain & session unit tests**:
  - `src/tests/unit/hydrophobicity.test.ts` — exact KD 20-aa table and `[-4.5, 4.5]` domain, scale ids/versions/citations for MLP and KD, `MSE`/`SEP`/`DA`/`MK1`/`HOH` unmapped grey rule, palette directions/endpoints/midpoints and range validation, residue grouping (`chain|resi`, altloc vs insertion code) and `HydrophobicityMapCache` fingerprint/scale invalidation, hex color grouping, and `StudioSession` delegates (`setHydrophobicitySurface` writing `domain.surfaceColoring` without touching masks/atom colors and clearing cleanly, selection target, invalid range / empty selection rejection without partial mutation; includes `mlpField` checks).
  - `src/tests/unit/adapter-surface-coloring.test.ts` — headless adapter assertions that ES/hydro colorings live on dedicated `.../surface-coloring/rep` nodes, recolor in place and delete cleanly without touching domain surface/overpaint/masks, KD vs MLP theme selection and KD spatial-index lifecycle, and `type.params.clip` sync.
- **Real Mol* headless theme tests**: `src/tests/unit/hydrophobicity-surface-headless.test.ts` (real `PluginContext` + `colorThemeRegistry`): registers both themes, maps `ILE`/`ARG` to exact KD hexes and unmapped/far positions to `#b8b8b8` with zero overpaint layers, tracks atom coordinate/composition edits via spatial-index rebuilds, and colors MLP vertices by exact trilinear grid samples returning grey outside the grid or with no field.
- **Browser E2E**: `tests/e2e/hydrophobicity-surface.spec.ts` (2 tests, run with `E2E_TMOL=0`):
  1. `hydrophobicity surface renders dedicated ColorTheme rep, keeps domain masks/colors/overpaint intact and removes it on disable` — verifies scale/palette/range/legend toggles, Mol* `colorTheme` params on `.../surface-coloring/rep`, WebGL pixel color spread, `SurfaceColorKey` visibility/`toHaveCount(0)` toggling, preservation of domain masks/atom colors/overpaint, and clean rep removal on disable.
  2. `structure atom removal invalidates fingerprint and recomputes hydrophobicity with a single coloring rep and clean disable` — verifies structure edit invalidation/recomputation, single coloring rep invariant, and clean teardown.
