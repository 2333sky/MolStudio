import type { AtomBond, AtomRecord } from '../domain/atoms';
import {
  cloneSelection,
  emptySelection,
  type AtomSelection,
} from '../domain/atoms';
import type { DomainState } from '../domain/state';
import type { ResiPoint, SelectionExpr, ResiTerm } from './expression';
import { parseSelection } from './expression';

import { SelectionError } from './errors';
export { SelectionError } from './errors';

export interface SelectionSourceObject {
  id: string;
  name?: string;
  atoms: AtomRecord[];
  /** Undirected bond graph keyed by AtomKey. Undefined means unavailable. */
  bondNeighbors?: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface SelectionEvalContext {
  objects: SelectionSourceObject[];
  currentSelection: AtomSelection;
  resolveNamed(name: string): AtomSelection | undefined;
}

interface AtomCoord {
  objectId: string;
  key: string;
  x: number;
  y: number;
  z: number;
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

function collectCoords(sel: AtomSelection, ctx: EvalContext): AtomCoord[] {
  const out: AtomCoord[] = [];
  for (const [objectId, keys] of sel) {
    const map = ctx.atomByObject.get(objectId);
    if (!map) continue;
    for (const key of keys) {
      const atom = map.get(key);
      if (atom) out.push({ objectId, key, x: atom.x, y: atom.y, z: atom.z });
    }
  }
  return out;
}

function cellKey(x: number, y: number, z: number, cell: number): string {
  return `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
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
  const targets = collectCoords(targetSel, ctx);
  const out: AtomSelection = new Map();
  if (!targets.length) return out;
  const d2 = distance * distance + 1e-9;
  const cell = Math.max(distance, 1e-6);
  const grid = new Map<string, AtomCoord[]>();
  for (const t of targets) {
    const k = cellKey(t.x, t.y, t.z, cell);
    const bucket = grid.get(k);
    if (bucket) bucket.push(t);
    else grid.set(k, [t]);
  }
  for (const [objectId, keys] of leftSel) {
    const map = ctx.atomByObject.get(objectId);
    if (!map) continue;
    const hit = new Set<string>();
    for (const key of keys) {
      const atom = map.get(key);
      if (!atom) continue;
      const cx = Math.floor(atom.x / cell);
      const cy = Math.floor(atom.y / cell);
      const cz = Math.floor(atom.z / cell);
      let found = false;
      for (let dx = -1; dx <= 1 && !found; dx++) {
        for (let dy = -1; dy <= 1 && !found; dy++) {
          for (let dz = -1; dz <= 1 && !found; dz++) {
            const bucket = grid.get(`${cx + dx},${cy + dy},${cz + dz}`);
            if (!bucket) continue;
            for (const t of bucket) {
              const ddx = atom.x - t.x;
              const ddy = atom.y - t.y;
              const ddz = atom.z - t.z;
              if (ddx * ddx + ddy * ddy + ddz * ddz <= d2) {
                found = true;
                break;
              }
            }
          }
        }
      }
      if (found) hit.add(key);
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
    case 'organic':
      return allAtoms(ctx.objects, (a) => a.isOrganic);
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

/** Count distinct residues (object + chain + resi) touched by a selection. */
export function countSelectionResidues(sel: AtomSelection, objects: SelectionSourceObject[]): number {
  let count = 0;
  for (const [objectId, keys] of sel) {
    const obj = objects.find((o) => o.id === objectId);
    if (!obj) continue;
    const residueKeys = new Set<string>();
    for (const atom of obj.atoms) if (keys.has(atom.key)) residueKeys.add(atom.residueKey);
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
    for (const atom of obj.atoms) if (keys.has(atom.key)) alive.add(atom.key);
    if (alive.size) out.set(obj.id, alive);
  }
  return out;
}

export function selectionEmpty(): AtomSelection {
  return emptySelection();
}

function buildBondGraph(
  atoms: AtomRecord[],
  bonds: ReadonlyArray<AtomBond> | undefined,
): Map<string, Set<string>> | undefined {
  if (!bonds) return undefined;
  const known = new Set(atoms.map((a) => a.key));
  const graph = new Map<string, Set<string>>();
  for (const bond of bonds) {
    if (!known.has(bond.a) || !known.has(bond.b)) continue;
    let a = graph.get(bond.a);
    if (!a) {
      a = new Set();
      graph.set(bond.a, a);
    }
    a.add(bond.b);
    let b = graph.get(bond.b);
    if (!b) {
      b = new Set();
      graph.set(bond.b, b);
    }
    b.add(bond.a);
  }
  return graph;
}

/**
 * Build the shared evaluation context used by the session, commands and
 * selection builder. Named lookups resolve case-insensitively as:
 * named selection (name or id) -> object (id or name) -> undefined.
 */
export function createSelectionEvalContext(
  state: Pick<DomainState, 'objects' | 'currentSelection' | 'selections'>,
): SelectionEvalContext {
  const objects: SelectionSourceObject[] = state.objects.map((obj) => ({
    id: obj.id,
    name: obj.name,
    atoms: obj.atoms,
    bondNeighbors: buildBondGraph(obj.atoms, obj.bonds),
  }));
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
