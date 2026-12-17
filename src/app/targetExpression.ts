import { targetToExpression as translateTarget } from '@/selection/targets';
import type { StudioViewState, TargetRef } from '@/domain/types';

/**
 * Thin app-layer wrapper around the selection target translator. Kept for
 * panel callers that only have the derived outliner/results view state.
 */
export function targetToExpression(
  target: TargetRef,
  state: Pick<StudioViewState, 'outliner' | 'results'>,
  depth = 0,
): string | null {
  return translateTarget(target, state, depth);
}
