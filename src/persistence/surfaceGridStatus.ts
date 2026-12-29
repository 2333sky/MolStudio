/**
 * Reactive cache-persistence / restoration status for surface grids (ES and MLP).
 *
 * Distinguishes grids that are displayable from memory right now but were not
 * persisted to browser storage (`unpersisted`), grids currently being restored
 * (`restoring`), and grids missing from every recovery path (`missing`).
 */
import { create } from 'zustand';
import type { ElectrostaticGridV1 } from '../domain/electrostatics';
import type { MlpField } from '../domain/mlpField';
import { saveEsGridToCache, saveMlpGridToCache } from './surfaceGrids';

export type SurfaceGridCacheState = 'persisted' | 'unpersisted' | 'restoring' | 'missing';

export interface SurfaceGridCacheEntry {
  state: SurfaceGridCacheState;
  message?: string;
  seq: number;
}

export const ES_UNPERSISTED_MESSAGE =
  'Electrostatic grid is displayed from memory but could not be saved to browser storage (quota or storage unavailable). After a reload it may need recalculation or .dx re-import.';
export const MLP_UNPERSISTED_MESSAGE =
  'MLP grid is displayed from memory but could not be saved to browser storage (quota or storage unavailable). After a reload it may need recalculation.';

interface SurfaceGridStatusState {
  byKey: Record<string, SurfaceGridCacheEntry>;
  seqCounter: number;
}

export const useSurfaceGridStatusStore = create<SurfaceGridStatusState>(() => ({
  byKey: {},
  seqCounter: 0,
}));

export function getSurfaceGridCacheStatus(key: string): SurfaceGridCacheEntry | undefined {
  if (!key) return undefined;
  return useSurfaceGridStatusStore.getState().byKey[key];
}

export function setSurfaceGridCacheStatus(
  key: string,
  state: SurfaceGridCacheState,
  message?: string,
): number {
  if (!key) return 0;
  const nextSeq = useSurfaceGridStatusStore.getState().seqCounter + 1;
  useSurfaceGridStatusStore.setState((s) => ({
    seqCounter: nextSeq,
    byKey: { ...s.byKey, [key]: { state, ...(message ? { message } : {}), seq: nextSeq } },
  }));
  return nextSeq;
}

/** Only writes if `seq` is still the latest entry for `key` (superseded async guard). */
export function setSurfaceGridCacheStatusIfCurrent(
  key: string,
  seq: number,
  state: SurfaceGridCacheState,
  message?: string,
): boolean {
  if (!key) return false;
  const cur = useSurfaceGridStatusStore.getState().byKey[key];
  if (!cur || cur.seq !== seq) return false;
  const nextSeq = useSurfaceGridStatusStore.getState().seqCounter + 1;
  useSurfaceGridStatusStore.setState((s) => ({
    seqCounter: nextSeq,
    byKey: { ...s.byKey, [key]: { state, ...(message ? { message } : {}), seq: nextSeq } },
  }));
  return true;
}

export function clearSurfaceGridCacheStatus(key?: string): void {
  if (!key) {
    useSurfaceGridStatusStore.setState({ byKey: {} });
    return;
  }
  useSurfaceGridStatusStore.setState((s) => {
    if (!(key in s.byKey)) return s;
    const next = { ...s.byKey };
    delete next[key];
    return { byKey: next };
  });
}

export function resetSurfaceGridStatusForTests(): void {
  useSurfaceGridStatusStore.setState({ byKey: {}, seqCounter: 0 });
}

/**
 * Persist an ES grid into IndexedDB, handling both `false` resolutions and thrown
 * errors. Never overwrites a newer status entry (`seq` guard).
 */
export async function persistEsGridCache(
  fieldKey: string,
  grid: ElectrostaticGridV1,
  meta?: { jobId?: string; solverUrl?: string },
): Promise<boolean> {
  if (!fieldKey) return false;
  const seq = setSurfaceGridCacheStatus(fieldKey, 'persisted');
  try {
    const ok = await saveEsGridToCache(fieldKey, grid, meta);
    if (ok) {
      setSurfaceGridCacheStatusIfCurrent(fieldKey, seq, 'persisted');
      return true;
    }
    setSurfaceGridCacheStatusIfCurrent(fieldKey, seq, 'unpersisted', ES_UNPERSISTED_MESSAGE);
    return false;
  } catch {
    setSurfaceGridCacheStatusIfCurrent(fieldKey, seq, 'unpersisted', ES_UNPERSISTED_MESSAGE);
    return false;
  }
}

/** Persist an MLP field into IndexedDB, handling `false` and thrown errors. */
export async function persistMlpGridCache(fieldKey: string, field: MlpField): Promise<boolean> {
  if (!fieldKey) return false;
  const seq = setSurfaceGridCacheStatus(fieldKey, 'persisted');
  try {
    const ok = await saveMlpGridToCache(fieldKey, {
      origin: field.origin,
      spacing: field.spacing,
      dimensions: field.dimensions,
      values: field.values,
    });
    if (ok) {
      setSurfaceGridCacheStatusIfCurrent(fieldKey, seq, 'persisted');
      return true;
    }
    setSurfaceGridCacheStatusIfCurrent(fieldKey, seq, 'unpersisted', MLP_UNPERSISTED_MESSAGE);
    return false;
  } catch {
    setSurfaceGridCacheStatusIfCurrent(fieldKey, seq, 'unpersisted', MLP_UNPERSISTED_MESSAGE);
    return false;
  }
}
