/**
 * Ephemeral (non-undoable, non-domain) MLP worker progress status.
 *
 * Kept outside `DomainState` / `deriveView` so progress ticks never touch undo
 * history or project serialization and never trigger viewer re-projection.
 */
import { create } from 'zustand';

export type MlpComputePhase = 'idle' | 'running' | 'done';

export interface MlpComputeStatus {
  phase: MlpComputePhase;
  jobId: string | null;
  /** Monotonic 0..1 progress within the active job. */
  progress: number;
  objectId?: string;
  startedAt?: number;
}

export const IDLE_MLP_COMPUTE_STATUS: MlpComputeStatus = Object.freeze({
  phase: 'idle',
  jobId: null,
  progress: 0,
});

interface MlpComputeStatusState {
  status: MlpComputeStatus;
}

export const useMlpComputeStatusStore = create<MlpComputeStatusState>(() => ({
  status: IDLE_MLP_COMPUTE_STATUS,
}));

export function getMlpComputeStatus(): MlpComputeStatus {
  return useMlpComputeStatusStore.getState().status;
}

export function setMlpComputeStatus(status: MlpComputeStatus): void {
  useMlpComputeStatusStore.setState({ status });
}

export function resetMlpComputeStatusForTests(): void {
  useMlpComputeStatusStore.setState({ status: IDLE_MLP_COMPUTE_STATUS });
}
