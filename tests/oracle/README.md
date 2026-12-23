# Selection oracle (PyMOL pin)

`selection-oracle.json` freezes PyMOL results for the selection grammar covered
by `src/selection/**`. It is generated, not hand-edited.

- Generator: `tests/oracle/selection_oracle.py`
- PyMOL pin: `pymol-open-source==3.2.0a0.post5859`
  (`cmd.get_version()` = `3.2.0a`, build `1794565746`, commit
  `3250e7a3029ed734023c2c01890b0ca76f5579f6`)
- Wheels/install used for generation: local oracle environment
  (`PYTHONPATH=/tmp/pymol-oracle /tmp/pymol-oracle/bin/pymol`), wheel SHA-256
  `91f2064400011a3a95f157d2edbe73e9457c1ef04f545a91617c332ff7e61b51`
- Generated on: 2026-12-17
- Command:
  ```sh
  MOLSTUDIO_ROOT="$PWD" PYTHONPATH=/tmp/pymol-oracle \
    /tmp/pymol-oracle/bin/pymol -c -q -r tests/oracle/selection_oracle.py
  ```
- Key format: `segi|chain|resi(with ins)|name|alt|elem|ID` (first model, the
  only model MolStudio loads). Each query records `count`, `key_sha256` (the
  SHA-256 of the sorted selected keys joined by `\n`) and the full sorted
  `keys` array so tests compute Jaccard / missing / extra atom sets directly.
  Error cases record `error`.
- Fixtures queried: `1hsg`, `1ubq`, `4hhb`, `altins`, `dist3`, `multimodel`
  (see `tests/fixtures/selection/README.md`). The PyMOL object name for
  `alt_ins.pdb` is `altins`, matching the object id produced by the real
  MolStudio load path (`makeObjectId("alt_ins") === "altins"`).

`src/tests/unit/selection.test.ts` evaluates the queries through the pure
headless PDB fallback; `src/tests/unit/selection-molstar-oracle.test.ts`
evaluates the same queries through the production Mol* extraction path
(including runtime bond graph for `neighbor` / `bound_to`). The Mol* path must
match every non-error oracle query at Jaccard = 1 (non-empty) with zero
missing/extra atoms; double-empty queries are counted separately.

Path divergence: `neighbor (resn HEM and elem FE)` and
`bound_to (resn HEM and elem FE)` on `4hhb` return 20 atoms in PyMOL (4 heme
FE × 4 porphyrin N + proximal HIS NE2 via the deposited connectivity). The
Mol* extraction path reproduces all 20 (Jaccard = 1). The pure headless PDB
fallback has no metal-coordination bond inference and returns 0; this is
recorded as the fallback limitation and is why those two queries use
`approximate` in the parameter matrix for headless/loaded-without-Mol* use.
`tests/unit/selection.test.ts` pins the fallback 20-vs-0 case explicitly.

# Pocket / interactions independent geometry oracle (T18)

PyMOL has no same-name binding-pocket or interaction-category command, so
these analyses remain **extension** in `docs/support-matrix.md` (not PyMOL
`exact`). To make the published 5 Å heavy-atom/byres pocket definition and the
heavy-atom interaction thresholds independently checkable, the oracle uses a
standalone Python standard-library implementation that reads PDB lines and
never imports anything from `src/`.

- Generator: `tests/oracle/pocket_interactions_oracle.py`
- Frozen output: `tests/oracle/pocket-interactions-oracle.json`
- Fixture: `tests/e2e/fixtures/1hsg.pdb`
  (SHA-256 `d430675c358060808ef614002cfdcfcfa824714d89f1240adf5749d2ba60fed1`,
  1686 atoms)
- Query: reference `resn MK1` (45 receptor ligand atoms), object name `1hsg`
- Commands compared through the production path:
  `pocket resn MK1, 5` and `interactions resn MK1, 5`
- Command to regenerate (deterministic, stdlib only):
  ```sh
  python3 tests/oracle/pocket_interactions_oracle.py \
    --pdb tests/e2e/fixtures/1hsg.pdb --object-name 1hsg \
    --reference-resn MK1 --pocket-cutoff 5 --interaction-cutoff 5 \
    --out tests/oracle/pocket-interactions-oracle.json
  ```
- Test: `src/tests/unit/pocket-interactions-oracle.test.ts`

Definitions frozen in the oracle JSON and checked against production rows,
provenance, parameters, units and warnings:

- **Pocket**: `heavyOnly=true`, `byres=true`, cutoff 5.0 Å, scope
  `reference-objects` (the single-object fixture searches inside its own
  object). Environment atoms are polymer heavy atoms within the cutoff of any
  reference heavy atom (nearest distance); reference atoms are excluded inside
  their own object only; matched residues are expanded to all non-reference
  atoms of the residue in the same object and grouped by object + chain +
  resi. Sorted by minimum distance, chain, numeric resi. Every row also records
  the two ends of its distance (`nearest_reference_key` + `nearest_key`), and
  the test recomputes the pair distance from the loaded coordinates, so
  `distance_A` is auditable atom-pair by atom-pair. Result: 33 residue
  rows / 236 atoms; first `ASP 25 B 2.63`, last `LEU 76 B 4.96`. Units Å;
  algorithm `pocket-contact` 2.0.0; parameters `cutoff=5`, `heavyOnly=true`,
  `byres=true`, `referenceAtoms=45`, `scope=reference-objects`,
  `aggregation=one row per object + residue, nearest reference heavy-atom
  distance`.
- **Interactions**: requested cutoff 5 Å is clamped to the published maximum
  4.0 Å; this oracle covers the **geometric screen** only (`engine=geometric`,
  the headless path) — the Mol* native engine is a different computation and is
  not pinned here. Ligand = reference heavy atoms; environment = polymer heavy
  atoms with element C/N/O; salt bridge = polar N/O pair ≤ 4.0 Å with a protein
  charged side-chain atom (`ASP/GLU OD1/OD2/OE1/OE2`, `LYS/ARG/HIS
  NZ/NH1/NH2/NE/ND1/NE2`); H-bond = polar N/O pair ≤ 3.5 Å; hydrophobic =
  C–C ≤ 4.0 Å. One closest pair per category + object + residue (ties keep
  first in PDB atom order); thresholds are applied to the unrounded distance,
  the display cell is rounded afterwards. Every category is reported as a
  candidate label (`Salt bridge candidate`, `H-bond candidate`, `Hydrophobic
  candidate`): the screen establishes neither formal charges nor protonation
  nor donor/acceptor geometry. Rows record `ligand_key` + `partner_key`, and the
  test recomputes the pair distance from the loaded coordinates. Result: 26
  contacts (`Salt bridge candidate: 4`, `H-bond candidate: 2`, `Hydrophobic
  candidate: 20`), overlay 45 atoms. Units Å; algorithm `contacts-heuristic`
  2.0.0; parameters `engine=geometric-screen`, `cutoffRequested=5`,
  `cutoffEffective=4`, `aggregation=…`, `scope=reference-objects`,
  `ligandAtoms=45`, `saltBridge=4.0`, `hbond=3.5`, `hydrophobic=4.0`.
- 1HSG has no hydrogen atoms, so production emits the two heuristic warnings
  (inferred H-bonds/salt bridges without hydrogens; no formal charge or angle
  assignment). Both are recorded in the oracle and matched exactly.

The oracle is pinned to this one fixture and these published thresholds. It
is not a PyMOL equivalence claim, not a scoring/charge model, and does not
cover `align`/Superpose (stage 6, P1).
