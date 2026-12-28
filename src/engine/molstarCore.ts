/**
 * Headless Mol* scientific core (zero WebGL / DOM / React dependencies).
 *
 * Shared by both the 3D `MolstarAdapter` and pure-CPU/Node workflows:
 * - PDB & mmCIF parsing via Mol*'s own readers (`parsePDB`, `CIF.parseText`)
 * - Secondary structure via Mol*'s `SecondaryStructureProvider` (deposited
 *   records when present, Kabsch–Sander DSSP when absent) and named
 *   `SecondaryStructureType.Flag` constants
 * - Atom & bond extraction preserving Mol*'s formal `bond.order` and
 *   `BondType.Flag.Aromatic`
 * - Chemical valence (`ValenceModelProvider`: implicit H, formal charge,
 *   ideal hybridization geometry) for `h_add`
 * - Non-covalent interaction (NCI) provider configuration, threshold
 *   reporting and per-object headless contact computation
 */
import { Bond, Structure, StructureElement, StructureProperties, Unit } from 'molstar/lib/mol-model/structure.js';
import { BondType, SecondaryStructureType } from 'molstar/lib/mol-model/structure/model/types.js';
import { CIF } from 'molstar/lib/mol-io/reader/cif.js';
import { parsePDB } from 'molstar/lib/mol-io/reader/pdb/parser.js';
import { trajectoryFromMmCIF } from 'molstar/lib/mol-model-formats/structure/mmcif.js';
import { trajectoryFromPDB } from 'molstar/lib/mol-model-formats/structure/pdb.js';
import { ModelSecondaryStructure } from 'molstar/lib/mol-model-formats/structure/property/secondary-structure.js';
import { SecondaryStructureProvider } from 'molstar/lib/mol-model-props/computed/secondary-structure.js';
import { calcValenceModel } from 'molstar/lib/mol-model-props/computed/chemistry/valence-model.js';
import { AtomGeometry } from 'molstar/lib/mol-model-props/computed/chemistry/geometry.js';
import { computeInteractions, ContactProviderParams } from 'molstar/lib/mol-model-props/computed/interactions/interactions.js';
import { InteractionFlag, interactionTypeLabel } from 'molstar/lib/mol-model-props/computed/interactions/common.js';
import type { RuntimeContext } from 'molstar/lib/mol-task/index.js';
import { SyncRuntimeContext } from 'molstar/lib/mol-task/execution/synchronous.js';
import { AssetManager } from 'molstar/lib/mol-util/assets.js';

import {
  finalizeAtoms,
  type AtomTable,
  type RawAtom,
  type RawBond,
  type SecondaryStructureCode,
} from '../domain/atoms';
import type { AtomValenceHint } from '../tools/hydrogens';
import type { ViewerInteractionThreshold, ViewerNativeInteraction } from './types';

// Runtime bitmasks derived from Mol*'s `SecondaryStructureType` & `BondType`
// (avoiding direct ambient `const enum` reads under TS `isolatedModules`).
const HELIX_MASK =
  SecondaryStructureType.SecondaryStructureDssp.H |
  SecondaryStructureType.SecondaryStructureDssp.G |
  SecondaryStructureType.SecondaryStructureDssp.I |
  SecondaryStructureType.SecondaryStructureMmcif.helx_p |
  SecondaryStructureType.SecondaryStructureMmcif.helx_rh_al_p |
  SecondaryStructureType.SecondaryStructureMmcif.helx_rh_3t_p |
  SecondaryStructureType.SecondaryStructureMmcif.helx_rh_pi_p |
  SecondaryStructureType.SecondaryStructureMmcif.helx_rh_27_p |
  SecondaryStructureType.SecondaryStructureMmcif.helx_rh_ga_p |
  SecondaryStructureType.SecondaryStructureMmcif.helx_rh_om_p |
  SecondaryStructureType.SecondaryStructureMmcif.helx_rh_pp_p |
  SecondaryStructureType.SecondaryStructureMmcif.helx_rh_ot_p;

const BETA_MASK =
  SecondaryStructureType.SecondaryStructureDssp.E |
  SecondaryStructureType.SecondaryStructureDssp.B |
  SecondaryStructureType.SecondaryStructureMmcif.strn;

const AROMATIC_BOND_FLAG = BondType.fromName('aromatic');
const METAL_COORDINATION_BOND_FLAG = BondType.fromName('metal-coordination');

export interface ExtractedUnitRange {
  unit: Unit;
  start: number;
  length: number;
}

export interface ExtractedStructureData {
  rawAtoms: RawAtom[];
  bonds: RawBond[];
  unitRanges: ExtractedUnitRange[];
}

export interface HeadlessLoadedStructure {
  objectId: string;
  structure: Structure;
  rawAtoms: RawAtom[];
  bonds: RawBond[];
  unitRanges: ExtractedUnitRange[];
  table: AtomTable;
  atomsByUnit: Map<Unit, string[]>;
  posByKey: Map<string, { x: number; y: number; z: number }>;
  valenceHints: Map<string, AtomValenceHint>;
}

/**
 * Mol* iterates every known contact provider, so each key must be present with
 * its full default params; only the distance cutoff is overridden. Weak
 * hydrogen bonds are disabled to match the Results table.
 */
export function buildInteractionProviders(
  cutoff: number,
): Record<string, { name: 'on' | 'off'; params: Record<string, unknown> }> {
  const providers: Record<string, { name: 'on' | 'off'; params: Record<string, unknown> }> = {};
  for (const key of Object.keys(ContactProviderParams)) {
    if (key === 'weak-hydrogen-bonds') {
      providers[key] = { name: 'off', params: {} };
      continue;
    }
    const paramDef = (ContactProviderParams as Record<string, any>)[key];
    const onParams = paramDef.map('on').defaultValue as Record<string, unknown>;
    const defaultMax =
      typeof onParams.distanceMax === 'number' && Number.isFinite(onParams.distanceMax)
        ? onParams.distanceMax
        : cutoff;
    providers[key] = {
      name: 'on',
      params: { ...onParams, distanceMax: Math.min(cutoff, defaultMax) },
    };
  }
  return providers;
}

/**
 * Per-provider distance thresholds Mol* will apply for `cutoff`, read from the
 * same table the computation uses, so results can record what was actually
 * applied instead of restating it.
 */
export function describeInteractionThresholds(cutoff: number): ViewerInteractionThreshold[] {
  const providers = buildInteractionProviders(cutoff);
  return Object.entries(providers).map(([provider, spec]) => {
    const raw = spec.params.distanceMax;
    return {
      provider,
      enabled: spec.name === 'on',
      distanceMax: typeof raw === 'number' && Number.isFinite(raw) ? raw : null,
    };
  });
}

function classifySecondaryStructureFlag(ssFlag: number): SecondaryStructureCode {
  if ((ssFlag & HELIX_MASK) !== 0) return 'H';
  if ((ssFlag & BETA_MASK) !== 0) return 'S';
  return '';
}

/**
 * Attach Mol*'s `SecondaryStructureProvider` in `auto` mode: preserves
 * deposited `HELIX`/`SHEET`/`_struct_conf` records when present and falls back
 * to Kabsch–Sander DSSP when the file has no secondary-structure annotations
 * (e.g. AlphaFold, ESMFold, Rosetta or TMol outputs).
 */
export async function attachStructureSecondaryStructure(
  structure: Structure,
  runtime: RuntimeContext = SyncRuntimeContext,
  assetManager?: AssetManager,
): Promise<void> {
  try {
    await SecondaryStructureProvider.attach(
      { runtime, assetManager: assetManager ?? new AssetManager() },
      structure,
      { type: { name: 'auto', params: {} } },
    );
  } catch {
    // Non-fatal: structures with non-standard backbones or minimal atoms simply keep empty SS.
  }
}

/**
 * Extract flat `RawAtom[]` and `RawBond[]` (including formal bond order and
 * aromaticity) from a Mol* `Structure`. Reads computed secondary structure
 * from `SecondaryStructureProvider` when attached, falling back to
 * `ModelSecondaryStructure`.
 */
export function extractStructureData(structure: Structure, format?: 'pdb' | 'mmcif'): ExtractedStructureData {
  const raw: RawAtom[] = [];
  const unitRanges: ExtractedUnitRange[] = [];
  const rangeByUnit = new Map<Unit, { start: number; unit: Unit.Atomic }>();
  const computedSsMap = SecondaryStructureProvider.get(structure).value;
  const normalizeCode = (value: unknown): string => {
    const s = String(value ?? '');
    return s && s !== '.' && s !== '?' ? s : '';
  };

  for (const unit of structure.units) {
    if (!Unit.isAtomic(unit)) continue;
    const atomicUnit = unit as Unit.Atomic;
    const start = raw.length;
    rangeByUnit.set(unit, { start, unit: atomicUnit });
    const elements = unit.elements;
    unitRanges.push({ unit, start, length: elements.length });
    const unitSecondaryStructure =
      computedSsMap?.get(unit.invariantId) ?? ModelSecondaryStructure.Provider.get(unit.model);
    for (let i = 0; i < elements.length; i++) {
      const element = elements[i]!;
      const loc = StructureElement.Location.create(structure, unit, element);
      const chain = String(StructureProperties.chain.auth_asym_id(loc) ?? '');
      const segi = normalizeCode(StructureProperties.chain.label_asym_id(loc));
      const resSeqRaw = Number(StructureProperties.residue.auth_seq_id(loc));
      const resSeq = Number.isFinite(resSeqRaw) ? resSeqRaw : 0;
      const insCode = normalizeCode(StructureProperties.residue.pdbx_PDB_ins_code(loc));
      const resn = String(StructureProperties.atom.label_comp_id(loc) ?? '');
      const name = String(
        StructureProperties.atom.auth_atom_id(loc) || StructureProperties.atom.label_atom_id(loc) || '',
      );
      const altloc = normalizeCode(StructureProperties.atom.label_alt_id(loc));
      const elem = String(StructureProperties.atom.type_symbol(loc) ?? '');
      const x = Number(StructureProperties.atom.x(loc));
      const y = Number(StructureProperties.atom.y(loc));
      const z = Number(StructureProperties.atom.z(loc));
      const bRaw = Number(StructureProperties.atom.B_iso_or_equiv(loc));
      const bfactor = Number.isFinite(bRaw) ? bRaw : 0;
      const idRaw = Number(StructureProperties.atom.id(loc));
      const id = Number.isFinite(idRaw) ? idRaw : raw.length + 1;
      const occRaw = Number(StructureProperties.atom.occupancy(loc));
      const occupancy = Number.isFinite(occRaw) ? occRaw : 1;

      const rI = unit.residueIndex[element];
      const residueIndex = unitSecondaryStructure ? rI : undefined;
      const ssFlag = Number(
        unitSecondaryStructure && residueIndex !== undefined
          ? unitSecondaryStructure.type[unitSecondaryStructure.getIndex(residueIndex)]
          : 0,
      );
      const ss = classifySecondaryStructureFlag(ssFlag);
      const entityType = StructureProperties.entity.type(loc);
      let labelSeqId: number | undefined;
      if (format === 'mmcif' && entityType === 'polymer') {
        const v = Number(StructureProperties.residue.label_seq_id(loc));
        if (Number.isFinite(v) && v >= 1) labelSeqId = Math.trunc(v);
      }
      const mtRaw = unit.model.atomicHierarchy.derived.residue.moleculeType[rI];
      const moleculeType = typeof mtRaw === 'number' && Number.isFinite(mtRaw) ? mtRaw : undefined;
      // Use optional chaining on map lookup: StructureProperties.residue.chem_comp_type
      // dereferences `.get(compId).type` without a null check when a CCD entry is absent.
      const compTypeRaw = unit.model.properties.chemicalComponentMap.get(resn)?.type;
      const chemCompType = compTypeRaw ? String(compTypeRaw).trim().toLowerCase() : undefined;
      raw.push({
        id,
        chain,
        resSeq,
        insCode,
        resn,
        name,
        altloc,
        elem,
        x: Number.isFinite(x) ? x : 0,
        y: Number.isFinite(y) ? y : 0,
        z: Number.isFinite(z) ? z : 0,
        isPolymer: entityType === 'polymer',
        isSolvent: entityType === 'water',
        bfactor,
        occupancy,
        segi,
        labelAsymId: segi,
        ...(moleculeType !== undefined ? { moleculeType } : {}),
        ...(chemCompType ? { chemCompType } : {}),
        ss,
        ...(labelSeqId !== undefined ? { labelSeqId } : {}),
      });
    }
  }

  // Extract the runtime bond graph (intra-unit and inter-unit) preserving order & aromaticity.
  const bonds: RawBond[] = [];
  const seen = new Map<string, number>();
  for (const { start, unit } of rangeByUnit.values()) {
    const iter = new Bond.ElementBondIterator();
    const elements = unit.elements;
    for (let i = 0; i < elements.length; i++) {
      iter.setElement(structure, unit, i as StructureElement.UnitIndex);
      while (iter.hasNext) {
        const bond = iter.move();
        const otherRange = rangeByUnit.get(bond.otherUnit);
        if (!otherRange) continue;
        const a = start + i;
        const b = otherRange.start + bond.otherIndex;
        if (a === b) continue;
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        const key = `${lo}:${hi}`;
        const order = typeof bond.order === 'number' && bond.order > 0 ? bond.order : undefined;
        const aromatic = BondType.is(bond.type, AROMATIC_BOND_FLAG);
        const isCoordination = BondType.is(bond.type, METAL_COORDINATION_BOND_FLAG);
        const existingIdx = seen.get(key);
        if (existingIdx !== undefined) {
          const prev = bonds[existingIdx]!;
          if (!prev.aromatic && aromatic) prev.aromatic = true;
          if ((!prev.order || prev.order < (order ?? 0)) && order) prev.order = order;
          if (isCoordination) prev.kind = 'metal-coordination';
          continue;
        }
        seen.set(key, bonds.length);
        bonds.push({
          a: lo,
          b: hi,
          ...(order ? { order } : {}),
          ...(aromatic ? { aromatic: true } : {}),
          ...(isCoordination ? { kind: 'metal-coordination' as const } : {}),
        });
      }
    }
  }
  return { rawAtoms: raw, bonds, unitRanges };
}

function mapAtomGeometry(geom: number): 'linear' | 'trigonal' | 'tetrahedral' | undefined {
  if (geom === AtomGeometry.Linear) return 'linear';
  if (geom === AtomGeometry.Trigonal) return 'trigonal';
  if (geom === AtomGeometry.Tetrahedral) return 'tetrahedral';
  return undefined;
}

/**
 * Compute per-atom chemical valence metadata (`implicitH`, `charge`,
 * `idealGeometry`) using Mol*'s `ValenceModelProvider` (`calcValenceModel`).
 */
export async function computeStructureValenceHints(
  structure: Structure,
  unitRanges: ReadonlyArray<ExtractedUnitRange>,
  table: AtomTable,
  runtime: RuntimeContext = SyncRuntimeContext,
): Promise<Map<string, AtomValenceHint>> {
  const hints = new Map<string, AtomValenceHint>();
  try {
    const valenceByUnit = await calcValenceModel(runtime, structure, {});
    for (const range of unitRanges) {
      if (!Unit.isAtomic(range.unit)) continue;
      const vm = valenceByUnit.get(range.unit.id);
      if (!vm) continue;
      for (let i = 0; i < range.length; i++) {
        const atom = table.atoms[range.start + i];
        if (!atom) continue;
        const implicitH = vm.implicitH[i];
        const charge = vm.charge[i];
        if (implicitH === undefined || charge === undefined) continue;
        const idealGeometry = mapAtomGeometry(vm.idealGeometry[i] ?? AtomGeometry.Unknown);
        hints.set(atom.key, {
          implicitH,
          charge,
          ...(idealGeometry ? { idealGeometry } : {}),
        });
      }
    }
  } catch {
    // Non-fatal: callers fall back to bond-order valence estimation.
  }
  return hints;
}

/**
 * Parse a PDB or mmCIF string into a Mol* `Structure` purely on CPU (no WebGL,
 * no DOM, no `PluginUIContext`), attach DSSP secondary structure, extract
 * atoms/bonds with formal bond orders, and compute Mol*'s `ValenceModel`.
 */
export async function loadHeadlessStructure(
  objectId: string,
  format: 'pdb' | 'mmcif',
  sourceText: string,
): Promise<HeadlessLoadedStructure> {
  let trajectory;
  if (format === 'mmcif') {
    const parsed = await CIF.parseText(sourceText).run();
    if (parsed.isError) throw new Error(`Failed to parse mmCIF: ${parsed.message}`);
    const frame = parsed.result.blocks[0];
    if (!frame) throw new Error('mmCIF contains no data blocks.');
    trajectory = await trajectoryFromMmCIF(frame, parsed.result).run();
  } else {
    const parsed = await parsePDB(sourceText, objectId).run();
    if (parsed.isError) throw new Error(`Failed to parse PDB: ${parsed.message}`);
    trajectory = await trajectoryFromPDB(parsed.result).run();
  }
  const model = trajectory.representative;
  if (!model) throw new Error('No model was found in the structure.');
  const structure = Structure.ofModel(model);
  await attachStructureSecondaryStructure(structure, SyncRuntimeContext);
  const { rawAtoms, bonds, unitRanges } = extractStructureData(structure, format);
  if (rawAtoms.length === 0) throw new Error('No atoms were found in the structure.');
  const table = finalizeAtoms(objectId, rawAtoms, bonds);
  const posByKey = new Map<string, { x: number; y: number; z: number }>();
  for (const atom of table.atoms) {
    posByKey.set(atom.key, { x: atom.x, y: atom.y, z: atom.z });
  }
  const atomsByUnit = new Map<Unit, string[]>();
  for (const range of unitRanges) {
    atomsByUnit.set(
      range.unit,
      table.atoms.slice(range.start, range.start + range.length).map((atom) => atom.key),
    );
  }
  const valenceHints = await computeStructureValenceHints(structure, unitRanges, table, SyncRuntimeContext);
  return {
    objectId,
    structure,
    rawAtoms,
    bonds,
    unitRanges,
    table,
    atomsByUnit,
    posByKey,
    valenceHints,
  };
}

export interface RawInteractionsGraph {
  unitsFeatures: { get(id: number): { count: number; offsets: ArrayLike<number>; members: ArrayLike<number> } | undefined };
  unitsContacts: {
    get(
      id: number,
    ):
      | {
          a: ArrayLike<number>;
          b: ArrayLike<number>;
          edgeProps: { type: ArrayLike<number>; flag: ArrayLike<number> };
        }
      | undefined;
  };
  contacts: {
    edges: ReadonlyArray<{
      unitA: number;
      unitB: number;
      indexA: number;
      indexB: number;
      props: { type: number; flag: number };
    }>;
  };
}

export interface CollectedFocusInteraction {
  category: string;
  aKey: string;
  bKey: string;
  distance: number;
}

/** Domain atom keys behind one Mol* interaction feature inside `unit`. */
export function extractInteractionFeatureKeys(
  interactions: Pick<RawInteractionsGraph, 'unitsFeatures'>,
  atomsByUnit: ReadonlyMap<Unit, readonly string[]>,
  unit: Unit,
  feature: number,
): string[] {
  const features = interactions.unitsFeatures.get(unit.id);
  const keys = atomsByUnit.get(unit);
  if (!features || !keys || feature < 0 || feature >= features.count) return [];
  const result: string[] = [];
  for (let i = features.offsets[feature]!; i < features.offsets[feature + 1]!; i++) {
    const key = keys[features.members[i]!];
    if (key) result.push(key);
  }
  return result;
}

/** Closest atom pair between two Mol* interaction features (the representative pair). */
export function findClosestAtomPair(
  posByKey: ReadonlyMap<string, { x: number; y: number; z: number }>,
  aKeys: readonly string[],
  bKeys: readonly string[],
): { aKey: string; bKey: string; distance: number } | undefined {
  let best: { aKey: string; bKey: string; distance: number } | undefined;
  for (const aKey of aKeys) {
    const a = posByKey.get(aKey);
    if (!a) continue;
    for (const bKey of bKeys) {
      const b = posByKey.get(bKey);
      if (!b) continue;
      const d = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
      if (!best || d < best.distance) best = { aKey, bKey, distance: d };
    }
  }
  return best;
}

function forEachRawContact(
  units: readonly Unit[],
  interactions: RawInteractionsGraph,
  visit: (type: number, flag: number, unitA: Unit, featureA: number, unitB: Unit, featureB: number) => void,
): void {
  const unitById = new Map<number, Unit>();
  for (const unit of units) unitById.set(unit.id, unit);
  // Intra-unit contacts (each edge appears twice in a/b; callers dedupe).
  for (const unit of units) {
    const graph = interactions.unitsContacts.get(unit.id);
    if (!graph) continue;
    for (let e = 0; e < graph.a.length; e++) {
      visit(
        graph.edgeProps.type[e]!,
        graph.edgeProps.flag[e]!,
        unit,
        graph.a[e]!,
        unit,
        graph.b[e]!,
      );
    }
  }
  // Inter-unit contacts.
  for (const edge of interactions.contacts.edges) {
    const unitA = unitById.get(edge.unitA);
    const unitB = unitById.get(edge.unitB);
    if (!unitA || !unitB) continue;
    visit(edge.props.type, edge.props.flag, unitA, edge.indexA, unitB, edge.indexB);
  }
}

function sortUniqueKeys(keys: readonly string[]): string[] {
  return [...new Set(keys)].sort();
}

function compareNativeInteractions(a: ViewerNativeInteraction, b: ViewerNativeInteraction): number {
  if (a.distance !== b.distance) return a.distance - b.distance;
  if (a.category !== b.category) return a.category.localeCompare(b.category);
  if (a.ligandObjectId !== b.ligandObjectId) return a.ligandObjectId.localeCompare(b.ligandObjectId);
  if (a.ligandKey !== b.ligandKey) return a.ligandKey.localeCompare(b.ligandKey);
  if (a.partnerObjectId !== b.partnerObjectId) return a.partnerObjectId.localeCompare(b.partnerObjectId);
  return a.partnerKey.localeCompare(b.partnerKey);
}

/**
 * Shared per-object extractor for Mol* native ligand–environment interactions.
 *
 * Preserves Mol*'s complete chemical feature semantics (e.g. full aromatic
 * ring centroid/normal and closest representative atom pair) while explicitly
 * tracking which atoms belonged to the caller's selection so partial feature
 * matches are never silently misrepresented as exact atom selections.
 */
export function collectObjectInteractions(
  objectId: string,
  units: readonly Unit[],
  atomsByUnit: ReadonlyMap<Unit, readonly string[]>,
  posByKey: ReadonlyMap<string, { x: number; y: number; z: number }>,
  interactions: RawInteractionsGraph,
  ligandKeys: ReadonlySet<string>,
): ViewerNativeInteraction[] {
  const byKey = new Map<string, ViewerNativeInteraction>();
  forEachRawContact(units, interactions, (type, flag, unitA, featureA, unitB, featureB) => {
    if (flag & InteractionFlag.Filtered) return;
    const aKeys = extractInteractionFeatureKeys(interactions, atomsByUnit, unitA, featureA);
    const bKeys = extractInteractionFeatureKeys(interactions, atomsByUnit, unitB, featureB);
    const aSelected = aKeys.filter((key) => ligandKeys.has(key));
    const bSelected = bKeys.filter((key) => ligandKeys.has(key));
    const aLigand = aSelected.length > 0;
    const bLigand = bSelected.length > 0;
    if (aLigand === bLigand) return;

    const ligandFeatureKeys = sortUniqueKeys(aLigand ? aKeys : bKeys);
    const partnerFeatureKeys = sortUniqueKeys(aLigand ? bKeys : aKeys);
    const ligandSelectedKeys = sortUniqueKeys(aLigand ? aSelected : bSelected);
    const pair = findClosestAtomPair(posByKey, ligandFeatureKeys, partnerFeatureKeys);
    if (!pair) return;

    const category = interactionTypeLabel(type as any);
    const dedupe = `${category}|${pair.aKey}|${pair.bKey}`;
    const existing = byKey.get(dedupe);
    if (existing) {
      // Merge union of selected keys / feature keys so deduplication is order-independent.
      const mergedLigand = sortUniqueKeys([...(existing.ligandFeatureKeys ?? []), ...ligandFeatureKeys]);
      const mergedPartner = sortUniqueKeys([...(existing.partnerFeatureKeys ?? []), ...partnerFeatureKeys]);
      const mergedSelected = sortUniqueKeys([...(existing.ligandSelectedKeys ?? []), ...ligandSelectedKeys]);
      existing.ligandFeatureKeys = mergedLigand;
      existing.partnerFeatureKeys = mergedPartner;
      existing.ligandSelectedKeys = mergedSelected;
      existing.partialFeatureMatch = mergedSelected.length < mergedLigand.length;
      existing.representativeSelected = ligandKeys.has(existing.ligandKey);
      return;
    }

    byKey.set(dedupe, {
      category,
      ligandObjectId: objectId,
      ligandKey: pair.aKey,
      partnerObjectId: objectId,
      partnerKey: pair.bKey,
      distance: pair.distance,
      ligandFeatureKeys,
      partnerFeatureKeys,
      ligandSelectedKeys,
      partialFeatureMatch: ligandSelectedKeys.length < ligandFeatureKeys.length,
      representativeSelected: ligandKeys.has(pair.aKey),
    });
  });
  return [...byKey.values()].sort(compareNativeInteractions);
}

/**
 * Shared extractor for click-to-focus non-covalent interactions touching at
 * least one atom in `focusedKeys`, with order-independent deduplication.
 */
export function collectFocusInteractions(
  units: readonly Unit[],
  atomsByUnit: ReadonlyMap<Unit, readonly string[]>,
  posByKey: ReadonlyMap<string, { x: number; y: number; z: number }>,
  interactions: RawInteractionsGraph,
  focusedKeys: ReadonlySet<string>,
): CollectedFocusInteraction[] {
  const out: CollectedFocusInteraction[] = [];
  const seen = new Set<string>();
  forEachRawContact(units, interactions, (type, flag, unitA, featureA, unitB, featureB) => {
    if (flag & InteractionFlag.Filtered) return;
    const aKeys = extractInteractionFeatureKeys(interactions, atomsByUnit, unitA, featureA);
    const bKeys = extractInteractionFeatureKeys(interactions, atomsByUnit, unitB, featureB);
    if (!aKeys.some((key) => focusedKeys.has(key)) && !bKeys.some((key) => focusedKeys.has(key))) return;
    const pair = findClosestAtomPair(posByKey, aKeys, bKeys);
    if (!pair) return;
    const category = interactionTypeLabel(type as any);
    const [first, second] = pair.aKey < pair.bKey ? [pair.aKey, pair.bKey] : [pair.bKey, pair.aKey];
    const dedupe = `${category}|${first}|${second}`;
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    out.push({ category, aKey: pair.aKey, bKey: pair.bKey, distance: pair.distance });
  });
  out.sort((a, b) => a.distance - b.distance);
  return out;
}

/**
 * Compute per-object Mol* native non-covalent interactions purely on CPU (no
 * WebGL viewer required), using the exact same `collectObjectInteractions`
 * pipeline as `MolstarAdapter`.
 */
export async function computeHeadlessInteractions(
  loaded: ReadonlyMap<string, HeadlessLoadedStructure>,
  ligand: ReadonlyMap<string, ReadonlySet<string>>,
  cutoff: number,
): Promise<ViewerNativeInteraction[]> {
  const out: ViewerNativeInteraction[] = [];
  const providers = buildInteractionProviders(cutoff);
  const assetManager = new AssetManager();

  for (const [objId, ligandKeys] of ligand) {
    const record = loaded.get(objId);
    if (!record || ligandKeys.size === 0) continue;
    const interactions = await computeInteractions(
      { runtime: SyncRuntimeContext, assetManager } as any,
      record.structure,
      { providers } as any,
    );
    out.push(
      ...collectObjectInteractions(
        objId,
        record.structure.units,
        record.atomsByUnit,
        record.posByKey,
        interactions as unknown as RawInteractionsGraph,
        ligandKeys,
      ),
    );
  }
  out.sort(compareNativeInteractions);
  return out;
}
