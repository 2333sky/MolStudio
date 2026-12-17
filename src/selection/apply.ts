import type { AtomRecord } from '../domain/atoms';
import {
  emptySelection,
  selectionSubtract,
  selectionToggle,
  selectionUnion,
  type AtomSelection,
} from '../domain/atoms';
import type { DomainObject, DomainState, LigandInstance } from '../domain/state';
import type { PickGranularity, SelectMode } from '../domain/types';

export function quoteSel(value: string): string {
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

export function selectionForObject(obj: Pick<DomainObject, 'id' | 'atoms'>): AtomSelection {
  const keys = new Set(obj.atoms.map((atom) => atom.key));
  return keys.size > 0 ? new Map([[obj.id, keys]]) : emptySelection();
}

export function selectionForChain(obj: Pick<DomainObject, 'id' | 'atoms'>, chain: string): AtomSelection {
  const keys = new Set<string>();
  for (const atom of obj.atoms) if (atom.chain === chain) keys.add(atom.key);
  return keys.size > 0 ? new Map([[obj.id, keys]]) : emptySelection();
}

export function selectionForResidue(obj: Pick<DomainObject, 'id' | 'atoms'>, residueKey: string): AtomSelection {
  const keys = new Set<string>();
  for (const atom of obj.atoms) if (atom.residueKey === residueKey) keys.add(atom.key);
  return keys.size > 0 ? new Map([[obj.id, keys]]) : emptySelection();
}

export function selectionForLigandInstance(
  obj: Pick<DomainObject, 'id' | 'atoms'>,
  ligand: Pick<LigandInstance, 'chain' | 'resi' | 'resn'>,
): AtomSelection {
  const keys = new Set<string>();
  for (const atom of obj.atoms) {
    if (atom.isOrganic && atom.chain === ligand.chain && atom.resi === ligand.resi && atom.resn === ligand.resn) {
      keys.add(atom.key);
    }
  }
  return keys.size > 0 ? new Map([[obj.id, keys]]) : emptySelection();
}

export function selectionForGranularity(
  obj: Pick<DomainObject, 'id' | 'atoms'>,
  atom: AtomRecord,
  granularity: PickGranularity,
): AtomSelection {
  switch (granularity) {
    case 'atom':
      return new Map([[obj.id, new Set([atom.key])]]);
    case 'chain':
      return selectionForChain(obj, atom.chain);
    case 'object':
      return selectionForObject(obj);
    case 'residue':
    default:
      return selectionForResidue(obj, atom.residueKey);
  }
}

export function allSelection(state: Pick<DomainState, 'objects'>): AtomSelection {
  const out: AtomSelection = new Map();
  for (const obj of state.objects) {
    const keys = new Set(obj.atoms.map((atom) => atom.key));
    if (keys.size > 0) out.set(obj.id, keys);
  }
  return out;
}

export function compactSelection(sel: AtomSelection): AtomSelection {
  const out: AtomSelection = new Map();
  for (const [objectId, keys] of sel) {
    if (keys.size > 0) out.set(objectId, new Set(keys));
  }
  return out;
}

export function mergeSelectionInPlace(target: AtomSelection, source: AtomSelection): void {
  for (const [objectId, keys] of source) {
    let set = target.get(objectId);
    if (!set) {
      set = new Set<string>();
      target.set(objectId, set);
    }
    for (const key of keys) set.add(key);
  }
}

export function applySelectMode(base: AtomSelection, delta: AtomSelection, mode: SelectMode): AtomSelection {
  switch (mode) {
    case 'add':
      return compactSelection(selectionUnion(base, delta));
    case 'subtract':
      return compactSelection(selectionSubtract(base, delta));
    case 'toggle':
      return compactSelection(selectionToggle(base, delta));
    case 'replace':
    default:
      return compactSelection(delta);
  }
}

export function unionResultRows(result: { rows: ReadonlyArray<{ members: AtomSelection }> }): AtomSelection {
  const out: AtomSelection = new Map();
  for (const row of result.rows) mergeSelectionInPlace(out, row.members);
  return out;
}
