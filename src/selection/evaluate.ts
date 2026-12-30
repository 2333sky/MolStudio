import type { AtomBond, AtomRecord } from '../domain/atoms';
import {
  cloneSelection,
  emptySelection,
  isCovalentBond,
  type AtomSelection,
} from '../domain/atoms';
import type { BondTopologyStatus, DomainState } from '../domain/state';
import { inferCovalentBondPairs } from '../domain/bonds';
import { buildSpatialGridFromArrays } from '../domain/spatialGrid';
import type { ResiPoint, SelectionExpr, ResiTerm } from './expression';
import { parseSelection } from './expression';

import { SelectionError } from './errors';
export { SelectionError } from './errors';

export interface SelectionSourceObject {
  id: string;
  name?: string;
  atoms: AtomRecord[];
  /** 1:1 index of `obj.atoms` by unique `atom.key` (as produced by `finalizeAtoms`); optional. */
  byKey?: ReadonlyMap<string, AtomRecord>;
  /** Undirected bond graph keyed by AtomKey (includes metal coordination). Undefined means unavailable. */
  bondNeighbors?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Covalent-only adjacency (excludes `metal-coordination` edges). Undefined means not provided separately. */
  covalentNeighbors?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Provenance of the bond topology:
   * - `'unavailable'`: `bymolecule` infers a local temporary covalent graph (even if
   *   `bondNeighbors`/`covalentNeighbors` were passed); `createSelectionEvalContext`
   *   leaves both neighbor maps `undefined` so `neighbor`/`bound_to` throw.
   * - `'authoritative'` / `'inferred'` / `undefined`: a provided graph (including an
   *   explicitly empty `Map` or a size-0 graph from dangling-only bonds) is used
   *   as-is by `bymolecule`; geometric inference only runs when neither
   *   `covalentNeighbors` nor `bondNeighbors` is provided.
   */
  bondTopologyStatus?: BondTopologyStatus;
}

export interface SelectionEvalContext {
  objects: SelectionSourceObject[];
  currentSelection: AtomSelection;
  resolveNamed(name: string): AtomSelection | undefined;
}

class EvalContext implements SelectionEvalContext {
  readonly atomByObject = new Map<string, Map<string, AtomRecord>>();
  constructor(
    readonly objects: SelectionSourceObject[],
    readonly currentSelection: AtomSelection,
    readonly resolveNamed: (name: string) => AtomSelection | undefined,
  ) {
    for (const obj of objects) {
      const map = new Map<string, AtomRecord>();
      for (const atom of obj.atoms) map.set(atom.key, atom);
      this.atomByObject.set(obj.id, map);
    }
  }
}

const FLOAT_EPS = 1e-6;

function addAtom(out: AtomSelection, objectId: string, key: string): void {
  let set = out.get(objectId);
  if (!set) {
    set = new Set();
    out.set(objectId, set);
  }
  set.add(key);
}

function allAtoms(objects: SelectionSourceObject[], pred: (a: AtomRecord) => boolean): AtomSelection {
  const out: AtomSelection = new Map();
  for (const obj of objects) {
    const set = new Set<string>();
    for (const atom of obj.atoms) if (pred(atom)) set.add(atom.key);
    if (set.size) out.set(obj.id, set);
  }
  return out;
}

function resiMatches(atom: AtomRecord, term: ResiTerm): boolean {
  const pointMatch = (p: ResiPoint, strictEmptyIns: boolean) => {
    if (p.ins) return atom.insCode.toUpperCase() === p.ins;
    return strictEmptyIns ? atom.insCode === '' : true;
  };
  if (term.kind === 'single') {
    return atom.resSeq === term.start.seq && pointMatch(term.start, true);
  }
  if (atom.resSeq < term.start.seq || atom.resSeq > term.end.seq) return false;
  if (atom.resSeq === term.start.seq && !pointMatch(term.start, false)) return false;
  if (atom.resSeq === term.end.seq && !pointMatch(term.end, false)) return false;
  return true;
}

function compareValue(value: number, op: '<' | '<=' | '>' | '>=' | '=', target: number): boolean {
  switch (op) {
    case '<': return value < target - FLOAT_EPS;
    case '<=': return value <= target + FLOAT_EPS;
    case '>': return value > target + FLOAT_EPS;
    case '>=': return value >= target - FLOAT_EPS;
    case '=': return Math.abs(value - target) <= FLOAT_EPS;
  }
}

function objectMatches(obj: SelectionSourceObject, value: string): boolean {
  return obj.id === value || obj.name === value;
}

function collectTargetAtoms(sel: AtomSelection, ctx: EvalContext): AtomRecord[] {
  const out: AtomRecord[] = [];
  for (const [objectId, keys] of sel) {
    const map = ctx.atomByObject.get(objectId);
    if (!map) continue;
    for (const key of keys) {
      const atom = map.get(key);
      if (atom) out.push(atom);
    }
  }
  return out;
}

function filterWithin(
  leftSel: AtomSelection,
  targetSel: AtomSelection,
  distance: number,
  ctx: EvalContext,
): AtomSelection {
  if (!(distance >= 0) || !Number.isFinite(distance)) {
    throw new SelectionError(`Distance must be a non-negative finite number (got ${distance})`);
  }
  const targets = collectTargetAtoms(targetSel, ctx);
  const out: AtomSelection = new Map();
  if (!targets.length) return out;
  const queryRadius = Math.sqrt(distance * distance + 1e-9);
  const n = targets.length;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  const zs = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    xs[i] = targets[i]!.x;
    ys[i] = targets[i]!.y;
    zs[i] = targets[i]!.z;
  }
  const grid = buildSpatialGridFromArrays(xs, ys, zs, n, Math.max(distance, 1e-3));
  for (const [objectId, keys] of leftSel) {
    const map = ctx.atomByObject.get(objectId);
    if (!map) continue;
    const hit = new Set<string>();
    for (const key of keys) {
      const atom = map.get(key);
      if (!atom) continue;
      if (grid.check(atom.x, atom.y, atom.z, queryRadius)) hit.add(key);
    }
    if (hit.size) out.set(objectId, hit);
  }
  return out;
}

function unionSelection(a: AtomSelection, b: AtomSelection): AtomSelection {
  const out = cloneSelection(a);
  for (const [objectId, keys] of b) {
    const set = out.get(objectId) ?? new Set<string>();
    for (const key of keys) set.add(key);
    if (set.size) out.set(objectId, set);
  }
  return out;
}

function subtractSelection(a: AtomSelection, b: AtomSelection): AtomSelection {
  const out: AtomSelection = new Map();
  for (const [objectId, keys] of a) {
    const remove = b.get(objectId);
    const set = new Set<string>();
    for (const key of keys) if (!remove || !remove.has(key)) set.add(key);
    if (set.size) out.set(objectId, set);
  }
  return out;
}

function neighborsFor(expr: SelectionExpr, ctx: EvalContext, includeOperandBonded: boolean): AtomSelection {
  const selected = evaluate(expr, ctx);
  const out: AtomSelection = new Map();
  for (const [objectId, keys] of selected) {
    const obj = ctx.objects.find((o) => o.id === objectId);
    if (!obj) continue;
    if (!obj.bondNeighbors) {
      throw new SelectionError(
        `Bond connectivity is unavailable for object '${obj.id}' (neighbor/bound_to require a bond graph).`,
      );
    }
    for (const key of keys) {
      const neighbors = obj.bondNeighbors.get(key);
      if (!neighbors) continue;
      for (const other of neighbors) {
        if (includeOperandBonded) {
          // bound_to: every atom directly bonded to the operand, including
          // operand atoms that are bonded to another operand atom.
          addAtom(out, objectId, other);
        } else if (!keys.has(other)) {
          // neighbor: directly bonded atoms, excluding the whole operand.
          addAtom(out, objectId, other);
        }
      }
    }
  }
  return out;
}

function byRes(selected: AtomSelection, ctx: EvalContext): AtomSelection {
  const out: AtomSelection = new Map();
  for (const [objectId, keys] of selected) {
    const obj = ctx.objects.find((o) => o.id === objectId);
    if (!obj) continue;
    const residueKeys = new Set<string>();
    for (const atom of obj.atoms) if (keys.has(atom.key)) residueKeys.add(atom.residueKey);
    const set = new Set<string>();
    for (const atom of obj.atoms) if (residueKeys.has(atom.residueKey)) set.add(atom.key);
    if (set.size) out.set(objectId, set);
  }
  return out;
}

function byChain(selected: AtomSelection, ctx: EvalContext): AtomSelection {
  const out: AtomSelection = new Map();
  for (const [objectId, keys] of selected) {
    const obj = ctx.objects.find((o) => o.id === objectId);
    if (!obj) continue;
    const groups = new Set<string>();
    for (const atom of obj.atoms) {
      if (keys.has(atom.key)) groups.add(`${atom.chain}\u0000${atom.segi}`);
    }
    const set = new Set<string>();
    for (const atom of obj.atoms) {
      if (groups.has(`${atom.chain}\u0000${atom.segi}`)) set.add(atom.key);
    }
    if (set.size) out.set(objectId, set);
  }
  return out;
}

function byObject(selected: AtomSelection, ctx: EvalContext): AtomSelection {
  const out: AtomSelection = new Map();
  for (const [objectId, keys] of selected) {
    if (!keys.size) continue;
    const obj = ctx.objects.find((o) => o.id === objectId);
    if (!obj) continue;
    const set = new Set<string>();
    for (const atom of obj.atoms) set.add(atom.key);
    if (set.size) out.set(objectId, set);
  }
  return out;
}

const PROTEIN_BACKBONE_ATOMS = new Set(['N', 'CA', 'C', 'O', 'OXT']);
// Heavy-atom sugar-phosphate backbone sets. DNA lacks the 2'-OH group (its 2'
// position carries hydrogens only), so O2' belongs to RNA backbone but never to
// DNA backbone. Modified nucleotides sharing this chemistry use the same sets;
// non-standard substituent/bridge atom names outside these sets stay in sidechain.
const RNA_BACKBONE_ATOMS = new Set([
  'P', 'OP1', 'OP2', 'O1P', 'O2P', "O5'", "C5'", "C4'", "C3'", "O3'", "O4'", "C1'", "C2'", "O2'",
]);
const DNA_BACKBONE_ATOMS = new Set([
  'P', 'OP1', 'OP2', 'O1P', 'O2P', "O5'", "C5'", "C4'", "C3'", "O3'", "O4'", "C1'", "C2'",
]);
const DNA_RESN = new Set(['DA', 'DC', 'DG', 'DT', 'DI', 'DU']);
const RNA_RESN = new Set(['A', 'C', 'G', 'U', 'I', 'ADE', 'CYT', 'GUA', 'URA']);

// Numeric Mol* MoleculeType values verified against molstar 5.14
// `mol-model/structure/model/types.js` (avoid ambient enum value imports under isolatedModules).
const MOL_TYPE_OTHER = 1;
const MOL_TYPE_RNA = 6;
const MOL_TYPE_DNA = 7;

// CCD `_chem_comp.type` values Mol* maps to MoleculeType.DNA / MoleculeType.RNA
// (`DNAComponentTypeNames` / `RNAComponentTypeNames` in Mol* 5.14 types.js).
const DNA_CHEM_COMP_TYPES = new Set([
  'dna linking', 'l-dna linking', 'dna oh 5 prime terminus', 'dna oh 3 prime terminus',
]);
const RNA_CHEM_COMP_TYPES = new Set([
  'rna linking', 'l-rna linking', 'rna oh 5 prime terminus', 'rna oh 3 prime terminus',
]);

export type PolymerChemKind = 'dna' | 'rna' | 'other';

/**
 * Classify a polymer atom's nucleic-acid chemistry (`'dna'`, `'rna'`, or `'other'`).
 * Callers (`isBackboneAtom`, `nucleic`/`dna`/`rna`) additionally gate on `a.isPolymer`.
 *
 * Evidence priority:
 * 1. Explicit CCD `chemCompType` (lowercased/trimmed `_chem_comp.type`) matching the
 *    Mol* DNA/RNA linking or terminus sets -> `'dna'` / `'rna'`.
 * 2. Mol*-derived `moleculeType`: 7 -> `'dna'`, 6 -> `'rna'`; any other defined value
 *    outside `{0 Unknown, 1 Other}` (e.g. 5 protein, 2 water) -> `'other'`, preventing
 *    residue-name fallback guessing on known non-nucleic components.
 * 3. Name-set fallback (`DNA_RESN` / `RNA_RESN`) only when `moleculeType` is absent
 *    (`undefined`) or uninformative (`0` Unknown / `1` Other): preserves legacy
 *    behavior for pure PDB fallback and metadata-free AtomRecords.
 */
export function polymerChemKindOf(a: AtomRecord): PolymerChemKind {
  const compType = a.chemCompType?.trim().toLowerCase();
  if (compType) {
    if (DNA_CHEM_COMP_TYPES.has(compType)) return 'dna';
    if (RNA_CHEM_COMP_TYPES.has(compType)) return 'rna';
  }
  if (a.moleculeType !== undefined) {
    if (a.moleculeType === MOL_TYPE_DNA) return 'dna';
    if (a.moleculeType === MOL_TYPE_RNA) return 'rna';
    if (a.moleculeType !== MOL_TYPE_OTHER && a.moleculeType !== 0) return 'other';
  }
  if (DNA_RESN.has(a.resn)) return 'dna';
  if (RNA_RESN.has(a.resn)) return 'rna';
  return 'other';
}

const METAL_ELEMENTS = new Set([
  'LI', 'NA', 'K', 'RB', 'CS', 'BE', 'MG', 'CA', 'SR', 'BA',
  'SC', 'TI', 'V', 'CR', 'MN', 'FE', 'CO', 'NI', 'CU', 'ZN',
  'Y', 'ZR', 'NB', 'MO', 'TC', 'RU', 'RH', 'PD', 'AG', 'CD',
  'AL', 'GA', 'IN', 'SN', 'TL', 'PB', 'BI',
  'LA', 'CE', 'PR', 'ND', 'SM', 'EU', 'GD', 'TB', 'DY', 'HO', 'ER', 'TM', 'YB', 'LU',
  'HF', 'TA', 'W', 'RE', 'OS', 'IR', 'PT', 'AU', 'HG', 'U',
]);

export function isBackboneAtom(a: AtomRecord): boolean {
  if (!a.isPolymer) return false;
  const kind = polymerChemKindOf(a);
  if (kind === 'dna') return DNA_BACKBONE_ATOMS.has(a.name);
  if (kind === 'rna') return RNA_BACKBONE_ATOMS.has(a.name);
  return PROTEIN_BACKBONE_ATOMS.has(a.name);
}

/**
 * Build a temporary covalent adjacency graph from atom geometry. Used strictly
 * inside `byMolecule` (never cached or written back to `bondNeighbors` /
 * `covalentNeighbors`) so `neighbor`/`bound_to` missing-graph semantics stay intact.
 */
function inferBondGraphForAtoms(atoms: AtomRecord[]): Map<string, Set<string>> {
  const inferred = inferCovalentBondPairs(atoms);
  const built = new Map<string, Set<string>>();
  for (const pair of inferred) {
    const a = atoms[pair.a]!;
    const b = atoms[pair.b]!;
    let sa = built.get(a.key);
    if (!sa) {
      sa = new Set();
      built.set(a.key, sa);
    }
    sa.add(b.key);
    let sb = built.get(b.key);
    if (!sb) {
      sb = new Set();
      built.set(b.key, sb);
    }
    sb.add(a.key);
  }
  return built;
}

function byMolecule(selection: AtomSelection, ctx: EvalContext): AtomSelection {
  const out: AtomSelection = new Map();
  for (const obj of ctx.objects) {
    const seed = selection.get(obj.id);
    if (!seed || seed.size === 0) continue;
    // `bymolecule` walks covalent connectivity only (AC4), never crossing metal
    // coordination edges; `neighbor`/`bound_to` keep the full `bondNeighbors` graph.
    const provided = obj.covalentNeighbors ?? obj.bondNeighbors;
    // Only infer when topology is explicitly 'unavailable' or no graph was provided.
    // A provided graph (even an empty Map) is never replaced or augmented by inference.
    const graph =
      obj.bondTopologyStatus === 'unavailable' || provided === undefined
        ? inferBondGraphForAtoms(obj.atoms)
        : provided;
    const visited = new Set<string>(seed);
    const queue: string[] = [...seed];
    while (queue.length > 0) {
      const curr = queue.pop()!;
      const neighbors = graph.get(curr);
      if (!neighbors) continue;
      for (const next of neighbors) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    if (visited.size > 0) out.set(obj.id, visited);
  }
  return out;
}

function evaluate(expr: SelectionExpr, ctx: EvalContext): AtomSelection {
  switch (expr.kind) {
    case 'all':
      return allAtoms(ctx.objects, () => true);
    case 'polymer':
      return allAtoms(ctx.objects, (a) => a.isPolymer);
    case 'protein': {
      // PyMOL `protein` = polymer.protein: only amino-acid residues, not the
      // whole polymer. Detect peptide residues by the backbone CA atom.
      const out: AtomSelection = new Map();
      for (const obj of ctx.objects) {
        const proteinResidues = new Set<string>();
        for (const a of obj.atoms) {
          if (a.isPolymer && a.name === 'CA') proteinResidues.add(a.residueKey);
        }
        const keys = new Set<string>();
        for (const a of obj.atoms) {
          if (a.isPolymer && proteinResidues.has(a.residueKey)) keys.add(a.key);
        }
        if (keys.size > 0) out.set(obj.id, keys);
      }
      return out;
    }
    case 'nucleic':
      return allAtoms(ctx.objects, (a) => a.isPolymer && polymerChemKindOf(a) !== 'other');
    case 'dna':
      return allAtoms(ctx.objects, (a) => a.isPolymer && polymerChemKindOf(a) === 'dna');
    case 'rna':
      return allAtoms(ctx.objects, (a) => a.isPolymer && polymerChemKindOf(a) === 'rna');
    case 'backbone':
      return allAtoms(ctx.objects, isBackboneAtom);
    case 'sidechain':
      return allAtoms(ctx.objects, (a) => a.isPolymer && !isBackboneAtom(a));
    case 'organic':
      return allAtoms(ctx.objects, (a) => a.isOrganic);
    case 'inorganic':
      return allAtoms(ctx.objects, (a) => !a.isPolymer && !a.isSolvent && !a.isOrganic);
    case 'metals':
      return allAtoms(ctx.objects, (a) => METAL_ELEMENTS.has(a.elem.toUpperCase()));
    case 'hetatm':
      return allAtoms(ctx.objects, (a) => !a.isPolymer);
    case 'hydro':
      return allAtoms(ctx.objects, (a) => a.isHydrogen);
    case 'solvent':
      return allAtoms(ctx.objects, (a) => a.isSolvent);
    case 'chain': {
      const values = new Set(expr.values);
      return allAtoms(ctx.objects, (a) => values.has(a.chain));
    }
    case 'segi': {
      const values = new Set(expr.values);
      return allAtoms(ctx.objects, (a) => values.has(a.segi));
    }
    case 'alt': {
      const values = new Set(expr.values);
      return allAtoms(ctx.objects, (a) => values.has(a.altloc));
    }
    case 'ss': {
      const values = new Set(expr.values);
      return allAtoms(ctx.objects, (a) => values.has(a.ss));
    }
    case 'resi':
      return allAtoms(ctx.objects, (a) => expr.terms.some((t) => resiMatches(a, t)));
    case 'resn': {
      const values = new Set(expr.values);
      return allAtoms(ctx.objects, (a) => values.has(a.resn));
    }
    case 'name': {
      const values = new Set(expr.values);
      return allAtoms(ctx.objects, (a) => values.has(a.name));
    }
    case 'elem': {
      const values = new Set(expr.values);
      return allAtoms(ctx.objects, (a) => values.has(a.elem));
    }
    case 'object': {
      const out: AtomSelection = new Map();
      for (const obj of ctx.objects) {
        if (!expr.values.some((v) => objectMatches(obj, v))) continue;
        const set = new Set<string>();
        for (const atom of obj.atoms) set.add(atom.key);
        if (set.size) out.set(obj.id, set);
      }
      return out;
    }
    case 'id':
      return allAtoms(ctx.objects, (a) =>
        expr.terms.some((t) => t.kind === 'single' ? a.id === t.start : a.id >= t.start && a.id <= t.end));
    case 'b':
      return allAtoms(ctx.objects, (a) => compareValue(a.bfactor, expr.op, expr.value));
    case 'q':
      return allAtoms(ctx.objects, (a) => compareValue(a.occupancy, expr.op, expr.value));
    case 'path': {
      const out: AtomSelection = new Map();
      for (const obj of ctx.objects) {
        if (expr.object !== undefined && !objectMatches(obj, expr.object)) continue;
        const set = new Set<string>();
        for (const atom of obj.atoms) {
          if (expr.segi !== undefined && atom.segi !== expr.segi) continue;
          if (expr.chain !== undefined && atom.chain !== expr.chain) continue;
          if (expr.resi !== undefined && !resiMatches(atom, expr.resi)) continue;
          if (expr.name !== undefined && atom.name !== expr.name) continue;
          set.add(atom.key);
        }
        if (set.size) out.set(obj.id, set);
      }
      return out;
    }
    case 'named': {
      const lower = expr.name.toLowerCase();
      if (lower === 'sele' || lower === 'selection') {
        return cloneSelection(ctx.currentSelection);
      }
      const resolved = ctx.resolveNamed(expr.name);
      if (!resolved) throw new SelectionError(`Unknown selection name '${expr.name}'`);
      return cloneSelection(resolved);
    }
    case 'and': {
      const left = evaluate(expr.left, ctx);
      const right = evaluate(expr.right, ctx);
      const out: AtomSelection = new Map();
      for (const [objectId, keys] of left) {
        const r = right.get(objectId);
        if (!r) continue;
        const set = new Set<string>();
        for (const key of keys) if (r.has(key)) set.add(key);
        if (set.size) out.set(objectId, set);
      }
      return out;
    }
    case 'or': {
      const left = evaluate(expr.left, ctx);
      const right = evaluate(expr.right, ctx);
      return unionSelection(left, right);
    }
    case 'not': {
      const inner = evaluate(expr.expr, ctx);
      const all = allAtoms(ctx.objects, () => true);
      return subtractSelection(all, inner);
    }
    case 'byres':
      return byRes(evaluate(expr.expr, ctx), ctx);
    case 'bychain':
      return byChain(evaluate(expr.expr, ctx), ctx);
    case 'byobject':
      return byObject(evaluate(expr.expr, ctx), ctx);
    case 'bymolecule':
      return byMolecule(evaluate(expr.expr, ctx), ctx);
    case 'around': {
      const target = evaluate(expr.expr, ctx);
      const near = filterWithin(allAtoms(ctx.objects, () => true), target, expr.distance, ctx);
      return subtractSelection(near, target);
    }
    case 'expand': {
      const target = evaluate(expr.expr, ctx);
      const near = filterWithin(allAtoms(ctx.objects, () => true), target, expr.distance, ctx);
      return unionSelection(near, target);
    }
    case 'within': {
      const left = evaluate(expr.selection, ctx);
      const target = evaluate(expr.target, ctx);
      return filterWithin(left, target, expr.distance, ctx);
    }
    case 'near_to': {
      const left = evaluate(expr.selection, ctx);
      const target = evaluate(expr.target, ctx);
      return subtractSelection(filterWithin(left, target, expr.distance, ctx), target);
    }
    case 'neighbor':
      return neighborsFor(expr.expr, ctx, false);
    case 'bound_to':
      return neighborsFor(expr.expr, ctx, true);
  }
}

export function evaluateSelection(expr: SelectionExpr, ctx: SelectionEvalContext): AtomSelection {
  const ectx = new EvalContext(ctx.objects, ctx.currentSelection, ctx.resolveNamed);
  const result = evaluate(expr, ectx);
  return filterSelectionToObjects(result, ctx.objects);
}

export function evaluateSelectionText(source: string, ctx: SelectionEvalContext): AtomSelection {
  return evaluateSelection(parseSelection(source), ctx);
}

// Atom arrays are copy-on-write immutable (same contract as `bondGraphCache`
// below). Reuse the existing `obj.byKey` index for sparse selections instead of
// retaining an extra N-entry Map/Set per object: verify once per `(atoms, byKey)`
// pair that it is a 1:1 index of `atoms` (so duplicate keys or stale `byKey`
// maps safely fall back to the exact `obj.atoms` scan). Only one tiny record per
// `atoms` array is retained — zero additional per-atom memory.
const verifiedUniqueIndexCache = new WeakMap<
  AtomRecord[],
  { byKey: ReadonlyMap<string, AtomRecord>; usable: boolean }
>();

function uniqueIndexFor(
  atoms: AtomRecord[],
  byKey: ReadonlyMap<string, AtomRecord> | undefined,
): ReadonlyMap<string, AtomRecord> | null {
  if (!byKey || byKey.size !== atoms.length) return null;
  const cached = verifiedUniqueIndexCache.get(atoms);
  if (cached && cached.byKey === byKey) return cached.usable ? byKey : null;
  let usable = true;
  for (let i = 0; i < atoms.length; i++) {
    if (byKey.get(atoms[i]!.key) !== atoms[i]) {
      usable = false;
      break;
    }
  }
  verifiedUniqueIndexCache.set(atoms, { byKey, usable });
  return usable ? byKey : null;
}

/** Count distinct residues (object + chain + resi) touched by a selection. */
export function countSelectionResidues(sel: AtomSelection, objects: SelectionSourceObject[]): number {
  let count = 0;
  for (const [objectId, keys] of sel) {
    if (!keys || keys.size === 0) continue;
    const obj = objects.find((o) => o.id === objectId);
    if (!obj) continue;
    const residueKeys = new Set<string>();
    const index = keys.size * 2 < obj.atoms.length ? uniqueIndexFor(obj.atoms, obj.byKey) : null;
    if (index) {
      for (const key of keys) {
        const atom = index.get(key);
        if (atom !== undefined) residueKeys.add(atom.residueKey);
      }
    } else {
      for (const atom of obj.atoms) if (keys.has(atom.key)) residueKeys.add(atom.residueKey);
    }
    count += residueKeys.size;
  }
  return count;
}

/** Drop keys that no longer exist in any object (e.g. stale project data). */
export function filterSelectionToObjects(sel: AtomSelection, objects: SelectionSourceObject[]): AtomSelection {
  const out: AtomSelection = new Map();
  for (const obj of objects) {
    const keys = sel.get(obj.id);
    if (!keys || !keys.size) continue;
    const alive = new Set<string>();
    const index = keys.size * 2 < obj.atoms.length ? uniqueIndexFor(obj.atoms, obj.byKey) : null;
    if (index) {
      for (const key of keys) if (index.has(key)) alive.add(key);
    } else {
      for (const atom of obj.atoms) if (keys.has(atom.key)) alive.add(atom.key);
    }
    if (alive.size) out.set(obj.id, alive);
  }
  return out;
}

export function selectionEmpty(): AtomSelection {
  return emptySelection();
}

interface BondGraphCacheEntry {
  bonds: ReadonlyArray<AtomBond>;
  length: number;
  all: Map<string, Set<string>>;
  covalent: Map<string, Set<string>>;
}

interface BondGraphs {
  all: Map<string, Set<string>>;
  covalent: Map<string, Set<string>>;
}

const bondGraphCache = new WeakMap<AtomRecord[], BondGraphCacheEntry>();

/**
 * Topology graph cache keyed by `atoms` array identity and validated by
 * immutable topology identity (`bonds` array reference plus its length when
 * cached), matching the ReadonlyArray<AtomBond> copy-on-write contract used by
 * finalizeAtoms and structureSignature (state.ts). Callers must pass a new
 * bonds array reference when connectivity changes; recording length also
 * catches push/pop length changes on the same reference, whereas in-place
 * same-length edits of a bonds array are outside the topology contract.
 * Builds `all` (covalent + metal coordination) and `covalent` graphs together.
 */
function buildBondGraph(
  atoms: AtomRecord[],
  bonds: ReadonlyArray<AtomBond> | undefined,
): BondGraphs | undefined {
  if (!bonds) return undefined;
  const cached = bondGraphCache.get(atoms);
  if (cached && cached.bonds === bonds && cached.length === bonds.length) {
    return { all: cached.all, covalent: cached.covalent };
  }
  const known = new Set(atoms.map((a) => a.key));
  const all = new Map<string, Set<string>>();
  const covalent = new Map<string, Set<string>>();
  const addEdge = (map: Map<string, Set<string>>, from: string, to: string) => {
    let set = map.get(from);
    if (!set) {
      set = new Set();
      map.set(from, set);
    }
    set.add(to);
  };
  for (const bond of bonds) {
    if (!known.has(bond.a) || !known.has(bond.b)) continue;
    addEdge(all, bond.a, bond.b);
    addEdge(all, bond.b, bond.a);
    if (isCovalentBond(bond)) {
      addEdge(covalent, bond.a, bond.b);
      addEdge(covalent, bond.b, bond.a);
    }
  }
  bondGraphCache.set(atoms, { bonds, length: bonds.length, all, covalent });
  return { all, covalent };
}

/**
 * Build the shared evaluation context used by the session, commands and
 * selection builder. Named lookups resolve case-insensitively as:
 * named selection (name or id) -> object (id or name) -> undefined.
 */
export function createSelectionEvalContext(
  state: Pick<DomainState, 'objects' | 'currentSelection' | 'selections'>,
): SelectionEvalContext {
  const objects: SelectionSourceObject[] = state.objects.map((obj) => {
    const bondTopologyStatus = obj.bondTopologyStatus ?? 'authoritative';
    const graphs = buildBondGraph(
      obj.atoms,
      bondTopologyStatus === 'unavailable' ? undefined : obj.bonds,
    );
    return {
      id: obj.id,
      name: obj.name,
      atoms: obj.atoms,
      byKey: obj.byKey,
      bondNeighbors: graphs?.all,
      covalentNeighbors: graphs?.covalent,
      bondTopologyStatus,
    };
  });
  const resolveNamed = (name: string): AtomSelection | undefined => {
    const lower = name.toLowerCase();
    const named = state.selections.find(
      (sel) => sel.name.toLowerCase() === lower || sel.id.toLowerCase() === lower,
    );
    if (named) return filterSelectionToObjects(cloneSelection(named.members), objects);
    const object = state.objects.find(
      (obj) => obj.id.toLowerCase() === lower || obj.name.toLowerCase() === lower,
    );
    if (object) {
      const set = new Set<string>();
      for (const atom of object.atoms) set.add(atom.key);
      const out: AtomSelection = new Map();
      if (set.size) out.set(object.id, set);
      return out;
    }
    return undefined;
  };
  return { objects, currentSelection: state.currentSelection, resolveNamed };
}

export function selectionCounts(
  sel: AtomSelection,
  objects: SelectionSourceObject[],
): { atomCount: number; residueCount: number; objectCount: number } {
  let atomCount = 0;
  let objectCount = 0;
  for (const [, keys] of sel) {
    if (keys.size) {
      atomCount += keys.size;
      objectCount++;
    }
  }
  return { atomCount, residueCount: countSelectionResidues(sel, objects), objectCount };
}
