import {
  cloneSelection,
  emptySelection,
  type AtomRecord,
  type AtomSelection,
} from '../domain/atoms';
import type { DomainObject, DomainState } from '../domain/state';
import type {
  AnalysisResultView,
  NamedSelectionView,
  OutlinerRow,
  StudioObject,
  TargetRef,
} from '../domain/types';
import { allSelection, quoteSel, selectionForObject } from './apply';
import {
  createSelectionEvalContext,
  evaluateSelectionText,
  filterSelectionToObjects,
} from './evaluate';

export type TargetResolutionState = Pick<
  DomainState,
  'objects' | 'selections' | 'currentSelection' | 'results'
>;

/** A permissive state shape accepted by the UI-facing expression helper. */
export interface TargetExpressionState {
  objects?: ReadonlyArray<Pick<StudioObject, 'id' | 'name'> | Pick<DomainObject, 'id' | 'name'>>;
  selections?: ReadonlyArray<Pick<NamedSelectionView, 'id' | 'name'>>;
  outliner?: ReadonlyArray<Pick<OutlinerRow, 'kind' | 'label' | 'target'>>;
  results?: ReadonlyArray<
    | Pick<AnalysisResultView, 'id' | 'rows'>
    | { id: string; rows: ReadonlyArray<{ id: string; target?: TargetRef | null; members?: AtomSelection }> }
  >;
}

type ExpressionObject = Pick<DomainObject, 'id' | 'name' | 'atoms'> | Pick<StudioObject, 'id' | 'name'>;

function hasAtoms(obj: ExpressionObject): obj is Pick<DomainObject, 'id' | 'name' | 'atoms'> {
  return Array.isArray((obj as { atoms?: unknown }).atoms);
}

/**
 * Render an atom selection as a PyMOL-style expression that resolves back to
 * the same atoms within the given objects.
 */
export function selectionToExpression(
  sel: AtomSelection,
  objects: ReadonlyArray<Pick<DomainObject, 'id' | 'name' | 'atoms'>>,
): string {
  const objectParts: string[] = [];
  for (const [objectId, keySet] of sel) {
    if (keySet.size === 0) continue;
    const obj = objects.find((candidate) => candidate.id === objectId);
    if (!obj) continue;
    interface Group {
      atoms: AtomRecord[];
      selected: Set<string>;
    }
    const groups = new Map<string, Group>();
    for (const atom of obj.atoms) {
      let group = groups.get(atom.residueKey);
      if (!group) {
        group = { atoms: [], selected: new Set() };
        groups.set(atom.residueKey, group);
      }
      group.atoms.push(atom);
      if (keySet.has(atom.key)) group.selected.add(atom.key);
    }
    const residueTerms: string[] = [];
    for (const group of groups.values()) {
      if (group.selected.size === 0) continue;
      const rep = group.atoms[0];
      const terms: string[] = [];
      if (rep.chain) terms.push(`chain ${quoteSel(rep.chain)}`);
      if (/^-?\d+[A-Za-z]?$/.test(rep.resi)) terms.push(`resi ${rep.resi}`);
      terms.push(`resn ${quoteSel(rep.resn)}`);
      if (group.selected.size < group.atoms.length) {
        const names = Array.from(
          new Set(group.atoms.filter((atom) => group.selected.has(atom.key)).map((atom) => atom.name)),
        ).sort();
        if (names.length > 0) terms.push(`name ${names.map(quoteSel).join('+')}`);
      }
      if (terms.length > 0) residueTerms.push(`(${terms.join(' and ')})`);
    }
    if (residueTerms.length === 0) continue;
    objectParts.push(`(object ${quoteSel(obj.id)} and (${residueTerms.join(' or ')}))`);
  }
  return objectParts.length > 0 ? objectParts.join(' or ') : 'none';
}

/** Resolve a contract TargetRef to concrete atom keys. */
export function resolveTargetSelection(
  target: TargetRef,
  state: TargetResolutionState,
): AtomSelection {
  switch (target.kind) {
    case 'all':
      return allSelection(state);
    case 'current-selection':
      return cloneSelection(state.currentSelection);
    case 'object': {
      const obj = state.objects.find((candidate) => candidate.id === target.objectId);
      return obj ? selectionForObject(obj) : emptySelection();
    }
    case 'named-selection': {
      const named = state.selections.find((sel) => sel.id === target.selectionId);
      return named ? cloneSelection(named.members) : emptySelection();
    }
    case 'expression':
      return evaluateSelectionText(target.expression, createSelectionEvalContext(state));
    case 'result-row': {
      const result = state.results.find((r) => r.id === target.resultId);
      const row = result?.rows.find((r) => r.id === target.rowId);
      return row ? cloneSelection(row.members) : emptySelection();
    }
    default:
      return emptySelection();
  }
}

/** Alias kept for callers that use the shorter name. */
export const resolveTargetRef = resolveTargetSelection;

/**
 * Pure translation of a TargetRef into a selection expression. Returns null
 * when no stable expression exists (e.g. removed chain/ligand targets or a
 * missing result row).
 */
export function targetToExpression(
  target: TargetRef,
  state?: TargetExpressionState,
  depth = 0,
): string | null {
  if (depth > 4) return null;
  switch (target.kind) {
    case 'all':
      return 'all';
    case 'current-selection':
      return 'sele';
    case 'object': {
      const obj = state?.objects?.find((candidate) => candidate.id === target.objectId);
      if (obj) {
        const sameName = state!.objects!.filter((candidate) => candidate.name === obj.name).length;
        const chosen = sameName === 1 && obj.name ? obj.name : obj.id;
        return `object ${quoteSel(chosen)}`;
      }
      return `object ${quoteSel(target.objectId)}`;
    }
    case 'named-selection': {
      const named = state?.selections?.find((candidate) => candidate.id === target.selectionId);
      if (named) return `(${quoteSel(named.name)})`;
      const row = state?.outliner?.find(
        (candidate) =>
          candidate.kind === 'named-selection' &&
          candidate.target.kind === 'named-selection' &&
          candidate.target.selectionId === target.selectionId,
      );
      const label = row?.label ?? target.selectionId;
      return `(${quoteSel(label)})`;
    }
    case 'expression':
      return target.expression;
    case 'result-row': {
      const results = state?.results as
        | ReadonlyArray<{ id: string; rows: ReadonlyArray<{ id: string; target?: TargetRef | null; members?: AtomSelection }> }>
        | undefined;
      const result = results?.find((candidate) => candidate.id === target.resultId);
      const row = result?.rows.find((candidate) => candidate.id === target.rowId);
      if (!row) return null;
      if (row.target) return targetToExpression(row.target, state, depth + 1);
      if (row.members) {
        const objects = (state?.objects ?? []).filter(hasAtoms);
        return selectionToExpression(row.members, objects);
      }
      return null;
    }
    default:
      return null;
  }
}

export function pruneTargetSelection(
  sel: AtomSelection,
  state: Pick<DomainState, 'objects'>,
): AtomSelection {
  return filterSelectionToObjects(sel, state.objects);
}

