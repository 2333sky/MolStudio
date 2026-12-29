/**
 * In-memory Zustand store for the Electrostatics surface rail panel (PR-E4b).
 *
 * Only settings and lightweight metadata live here. Grid arrays live solely in
 * `electrostaticGridStore` (bounded LRU <= 4 grids). Nothing multi-MB is written
 * to localStorage or domain scene JSON.
 */
import { create } from 'zustand';
import type { ElectrostaticCapabilities, ElectrostaticGridV1 } from '@/domain/electrostatics';
import { DEFAULT_ELECTROSTATICS_PALETTE, type PaletteId } from './palette';

export const DEFAULT_SOLVER_URL = 'http://127.0.0.1:8795';
export const SOLVER_URL_STORAGE_KEY = 'molstudio.electrostatics.solverUrl';

export type ForcefieldId = 'AMBER' | 'CHARMM' | 'PARSE';
export type SolverConnectionStatus = 'idle' | 'checking' | 'available' | 'unavailable' | 'unreachable';
export type EsJobStatus = 'idle' | 'submitting' | 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface AppliedElectrostatics {
  fieldKey: string;
  grid: ElectrostaticGridV1;
  /** Source structure fingerprint of the grid ('unassigned' for external OpenDX). */
  structureFingerprint: string;
  /** Fingerprint of the target structure this grid is mapped onto. */
  targetFingerprint?: string;
  targetObjectId: string;
  objectIds: string[];
  /** Compute scope of the attached layer (defaults to independent for legacy entries). */
  mode?: 'independent' | 'combined';
  sourceKind: 'solver' | 'external-dx';
  sourceLabel: string;
  fileName?: string;
  paletteId: PaletteId;
  /** Currently displayed symmetric range R (viewer domain is [-rangeR, +rangeR]). */
  rangeR: number;
  /** Symmetric auto range from actual grid min/max (never fabricated). */
  autoRangeR: number;
  requestKey: string | null;
  requestedPrep: Record<string, string | number | boolean>;
  requestedSolver: Record<string, unknown>;
  apbsVersion: string | null;
  pdb2pqrVersion: string | null;
  jobId?: string | null;
}

export interface ElectrostaticsStoreState {
  solverUrl: string;
  solverToken: string;
  solverStatus: SolverConnectionStatus;
  capabilities: ElectrostaticCapabilities | null;
  solverStatusMessage: string | null;

  targetObjectId: string | null;
  forcefield: ForcefieldId;
  ph: number;
  dropWater: boolean;
  pdie: number;
  sdie: number;
  ionicStrength: number;
  temperature: number;
  dimeText: string;
  fglenText: string;
  cglenText: string;

  paletteId: PaletteId;
  rangeMode: 'auto' | 'manual';
  manualR: number;
  showLegend: boolean;

  jobStatus: EsJobStatus;
  jobStage: string | null;
  jobMessage: string | null;
  jobId: string | null;
  jobError: { code: string; message: string } | null;

  applied: AppliedElectrostatics | null;
  /** Whether the ES colorTheme is currently attached on the viewer surface. */
  themeAttached: boolean;
  staleInfo: string | null;
  pendingExternal: {
    grid: ElectrostaticGridV1;
    fileName: string;
    targetObjectId: string;
    /** Fingerprint of the target structure at staging time. */
    targetFingerprint?: string;
    boxFraction: number;
    origin: [number, number, number];
    dimensions: [number, number, number];
    warning: string;
  } | null;
  setPendingExternal: (value: ElectrostaticsStoreState['pendingExternal']) => void;

  setSolverUrl: (url: string) => void;
  setSolverToken: (token: string) => void;
  setTargetObjectId: (id: string | null) => void;
  setForcefield: (ff: ForcefieldId) => void;
  setPh: (ph: number) => void;
  setDropWater: (drop: boolean) => void;
  setSolverNumber: (key: 'pdie' | 'sdie' | 'ionicStrength' | 'temperature', value: number) => void;
  setDimeText: (text: string) => void;
  setFglenText: (text: string) => void;
  setCglenText: (text: string) => void;
  setPaletteId: (id: PaletteId) => void;
  setRangeMode: (mode: 'auto' | 'manual') => void;
  setManualR: (r: number) => void;
  setShowLegend: (show: boolean) => void;
}

function readInitialSolverUrl(): string {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(SOLVER_URL_STORAGE_KEY);
      if (saved && saved.trim()) return saved;
    }
  } catch {
    // localStorage may be unavailable in non-browser contexts.
  }
  return DEFAULT_SOLVER_URL;
}

export function persistSolverUrl(url: string): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(SOLVER_URL_STORAGE_KEY, url);
    }
  } catch {
    // Ignore quota/security errors; URL still applies for this session.
  }
}

export const useElectrostaticsStore = create<ElectrostaticsStoreState>((set) => ({
  solverUrl: readInitialSolverUrl(),
  solverToken: '',
  solverStatus: 'idle',
  capabilities: null,
  solverStatusMessage: null,

  targetObjectId: null,
  forcefield: 'AMBER',
  ph: 7.0,
  dropWater: true,
  pdie: 2.0,
  sdie: 78.54,
  ionicStrength: 0.15,
  temperature: 298.15,
  dimeText: '65, 65, 65',
  fglenText: '',
  cglenText: '',

  paletteId: DEFAULT_ELECTROSTATICS_PALETTE,
  rangeMode: 'auto',
  manualR: 5,
  showLegend: true,

  jobStatus: 'idle',
  jobStage: null,
  jobMessage: null,
  jobId: null,
  jobError: null,

  applied: null,
  themeAttached: false,
  staleInfo: null,
  pendingExternal: null,
  setPendingExternal: (value) => set({ pendingExternal: value }),

  setSolverUrl: (url) => {
    persistSolverUrl(url);
    set({ solverUrl: url, solverStatus: 'idle', capabilities: null, solverStatusMessage: null });
  },
  setSolverToken: (token) => set({ solverToken: token }),
  setTargetObjectId: (id) => set({ targetObjectId: id }),
  setForcefield: (ff) => set({ forcefield: ff }),
  setPh: (ph) => set({ ph }),
  setDropWater: (drop) => set({ dropWater: drop }),
  setSolverNumber: (key, value) => set({ [key]: value }),
  setDimeText: (text) => set({ dimeText: text }),
  setFglenText: (text) => set({ fglenText: text }),
  setCglenText: (text) => set({ cglenText: text }),
  setPaletteId: (id) => set({ paletteId: id }),
  setRangeMode: (mode) => set({ rangeMode: mode }),
  setManualR: (r) => set({ manualR: r }),
  setShowLegend: (show) => {
    set({ showLegend: show });
    void import('@/stores/studioStore')
      .then(({ session }) => {
        session.setElectrostaticsSurfaceLegendVisible(show);
      })
      .catch(() => {});
  },
}));

export function effectiveRangeR(
  rangeMode: 'auto' | 'manual',
  manualR: number,
  autoRangeR: number | undefined,
): number {
  if (rangeMode === 'manual') {
    return Number.isFinite(manualR) && manualR > 0 ? manualR : 5;
  }
  return autoRangeR && Number.isFinite(autoRangeR) && autoRangeR > 0 ? autoRangeR : 5;
}
