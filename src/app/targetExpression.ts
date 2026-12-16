import type { StudioViewState, TargetRef } from '@/domain/types';

/**
 * Best-effort translation of a contract TargetRef into a PyMOL-style
 * selection expression. Used only where the StudioApi has no direct method
 * (currently label actions), so the command layer remains the single
 * execution path. Returns null when no stable expression exists.
 */
export function targetToExpression(
  target: TargetRef,
  state: Pick<StudioViewState, 'outliner' | 'results'>,
  depth = 0,
): string | null {
  if (depth > 4) return null;
  switch (target.kind) {
    case 'all':
      return 'all';
    case 'current-selection':
      return 'sele';
    case 'object':
      return `(${target.objectId})`;
    case 'chain':
      return `(${target.objectId} and chain ${target.chain})`;
    case 'ligand':
      return `(${target.objectId} and resn ${target.ligandId})`;
    case 'named-selection': {
      const row = state.outliner.find(
        (candidate) =>
          candidate.kind === 'named-selection' &&
          candidate.target.kind === 'named-selection' &&
          candidate.target.selectionId === target.selectionId,
      );
      const label = row && row.kind === 'named-selection' ? row.label : target.selectionId;
      return `(${label})`;
    }
    case 'result-row': {
      const result = state.results.find((candidate) => candidate.id === target.resultId);
      const row = result?.rows.find((candidate) => candidate.id === target.rowId);
      if (!row?.target) return null;
      return targetToExpression(row.target, state, depth + 1);
    }
    default:
      return null;
  }
}
