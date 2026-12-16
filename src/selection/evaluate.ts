import type { AtomRecord } from '../domain/atoms';
import { addKeys, cloneSelection, emptySelection, type AtomSelection } from '../domain/atoms';
import type { ResiPoint, SelectionExpr, ResiTerm } from './expression';
import { parseSelection } from './expression';

export class SelectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SelectionError';
  }
}

export interface SelectionSourceObject {
  id: string;
  name?: string;
  atoms: AtomRecord[];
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

type Coords = Map<string, Map<string, AtomRecord>>;

function allAtoms(objects: SelectionSourceObject[], coords: Coords, pred: (a: AtomRecord) => boolean): AtomSelection {
  const out: AtomSelection = new Map();
  for (const obj of objects) {
    const set = new Set<string>();
    for (const atom of obj.atoms) if (pred(atom)) set.add(atom.key);
    if (set.size) out.set(obj.id, set);
  }
  void coords;
  return out;
}

function resiMatches(atom: AtomRecord, term: ResiTerm): boolean {
  const pointMatch = (p: ResiPoint) => p.ins ? atom.insCode.toUpperCase() === p.ins : true;
  if (term.kind === 'single') {
    return atom.resSeq === term.start.seq && pointMatch(term.start);
  }
  if (atom.resSeq < term.start.seq || atom.resSeq > term.end.seq) return false;
  if (atom.resSeq === term.start.seq && !pointMatch(term.start)) return false;
  if (atom.resSeq === term.end.seq && !pointMatch(term.end)) return false;
  return true;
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

function withinRadius(
  left: SelectionExpr,
  target: SelectionExpr,
  distance: number,
  ctx: EvalContext,
  coords: Coords,
): AtomSelection {
  if (!(distance >= 0) || !Number.isFinite(distance)) {
    throw new SelectionError(`Distance must be a non-negative finite number (got ${distance})`);
  }
  const leftSel = evaluate(left, ctx, coords);
  const targetSel = evaluate(target, ctx, coords);
  return filterWithin(leftSel, targetSel, distance, ctx);
}

function filterWithin(leftSel: AtomSelection, targetSel: AtomSelection, distance: number, ctx: EvalContext): AtomSelection {
  const targets = collectCoords(targetSel, ctx);
  const out: AtomSelection = new Map();
  if (!targets.length) return out;
  const d2 = distance * distance;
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
      const a = map.get(key);
      if (!a) continue;
      let found = false;
      const cx = Math.floor(a.x / cell);
      const cy = Math.floor(a.y / cell);
      const cz = Math.floor(a.z / cell);
      for (let dx = -1; dx <= 1 && !found; dx++) {
        for (let dy = -1; dy <= 1 && !found; dy++) {
          for (let dz = -1; dz <= 1 && !found; dz++) {
            const bucket = grid.get(`${cx + dx},${cy + dy},${cz + dz}`);
            if (!bucket) continue;
            for (const t of bucket) {
              const ddx = a.x - t.x;
              const ddy = a.y - t.y;
              const ddz = a.z - t.z;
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

function evaluate(expr: SelectionExpr, ctx: EvalContext, coords: Coords): AtomSelection {
  switch (expr.kind) {
    case 'all': return allAtoms(ctx.objects, coords, () => true);
    case 'polymer': return allAtoms(ctx.objects, coords, (a) => a.isPolymer);
    case 'organic': return allAtoms(ctx.objects, coords, (a) => a.isOrganic);
    case 'solvent': return allAtoms(ctx.objects, coords, (a) => a.isSolvent);
    case 'chain': {
      const values = new Set(expr.values.map((v) => v.trim()));
      return allAtoms(ctx.objects, coords, (a) => values.has(a.chain));
    }
    case 'resn': {
      const values = new Set(expr.values.map((v) => v.trim().toUpperCase()));
      return allAtoms(ctx.objects, coords, (a) => values.has(a.resn.toUpperCase()));
    }
    case 'name': {
      const values = new Set(expr.values.map((v) => v.trim().toUpperCase()));
      return allAtoms(ctx.objects, coords, (a) => values.has(a.name.toUpperCase()));
    }
    case 'elem': {
      const values = new Set(expr.values.map((v) => v.trim().toUpperCase()));
      return allAtoms(ctx.objects, coords, (a) => values.has(a.elem.toUpperCase()));
    }
    case 'object': {
      const values = new Set(expr.values.map((v) => v.trim().toLowerCase()));
      const match = ctx.objects.filter((o) => values.has(o.id.toLowerCase()) || (o.name !== undefined && values.has(o.name.toLowerCase())));
      const out: AtomSelection = new Map();
      for (const obj of match) out.set(obj.id, new Set(obj.atoms.map((a) => a.key)));
      return out;
    }
    case 'resi':
      return allAtoms(ctx.objects, coords, (a) => expr.terms.some((t) => resiMatches(a, t)));
    case 'named': {
      const lower = expr.name.toLowerCase();
      if (lower === 'sele' || lower === 'selection') {
        return cloneSelection(ctx.currentSelection);
      }
      const resolved = ctx.resolveNamed(expr.name);
      if (!resolved) throw new SelectionError(`Unknown selection name '${expr.name}'`);
      return cloneSelection(resolved);
    }
    case 'not': {
      const all = allAtoms(ctx.objects, coords, () => true);
      const inner = evaluate(expr.expr, ctx, coords);
      for (const [obj, keys] of inner) {
        const allSet = all.get(obj);
        if (!allSet) continue;
        for (const k of keys) allSet.delete(k);
        if (!allSet.size) all.delete(obj);
      }
      return all;
    }
    case 'and': {
      const left = evaluate(expr.left, ctx, coords);
      const right = evaluate(expr.right, ctx, coords);
      const out: AtomSelection = new Map();
      for (const [obj, keys] of left) {
        const other = right.get(obj);
        if (!other) continue;
        const hit = new Set<string>();
        for (const k of keys) if (other.has(k)) hit.add(k);
        if (hit.size) out.set(obj, hit);
      }
      return out;
    }
    case 'or': {
      const left = evaluate(expr.left, ctx, coords);
      const right = evaluate(expr.right, ctx, coords);
      for (const [obj, keys] of right) addKeys(left, obj, keys);
      return left;
    }
    case 'byres': {
      const inner = evaluate(expr.expr, ctx, coords);
      const out: AtomSelection = new Map();
      for (const [objectId, keys] of inner) {
        const map = ctx.atomByObject.get(objectId);
        const obj = ctx.objects.find((o) => o.id === objectId);
        if (!map || !obj) continue;
        const residueKeys = new Set<string>();
        for (const k of keys) {
          const a = map.get(k);
          if (a) residueKeys.add(a.residueKey);
        }
        if (!residueKeys.size) continue;
        const hit = new Set<string>();
        for (const atom of obj.atoms) {
          if (residueKeys.has(atom.residueKey)) hit.add(atom.key);
        }
        if (hit.size) out.set(objectId, hit);
      }
      return out;
    }
    case 'around': {
      if (!(expr.distance >= 0) || !Number.isFinite(expr.distance)) {
        throw new SelectionError(`Distance must be a non-negative finite number (got ${expr.distance})`);
      }
      const target = evaluate(expr.target, ctx, coords);
      const all = allAtoms(ctx.objects, coords, () => true);
      const near = filterWithin(all, target, expr.distance, ctx);
      // around excludes the target atoms themselves.
      for (const [obj, keys] of target) {
        const set = near.get(obj);
        if (!set) continue;
        for (const k of keys) set.delete(k);
        if (!set.size) near.delete(obj);
      }
      return near;
    }
    case 'within':
      return withinRadius(expr.selection, expr.target, expr.distance, ctx, coords);
  }
}

export function evaluateSelection(expr: SelectionExpr, ctx: SelectionEvalContext): AtomSelection {
  const ectx = new EvalContext(ctx.objects, ctx.currentSelection, ctx.resolveNamed);
  return evaluate(expr, ectx, ectx.atomByObject);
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
