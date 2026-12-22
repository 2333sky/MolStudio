/**
 * UI/session state of the TMol tool.
 *
 * Kept outside the domain store on purpose: backend configuration, capability
 * discovery, job progress and the revision history are tool state, not
 * molecular state. The command handler and the panel both read and write it,
 * so it must work outside React (`useTmolStore.getState()`).
 */

import { embedded } from '../app/extensionHost';
import { create } from 'zustand';
import { TmolClient } from './client';
import { readStoredBackendUrl, writeStoredBackendUrl } from './backend';
import { DEFAULT_TMOL_SEED } from './params';
import type {
  TmolCapabilities,
  TmolCompareRequest,
  TmolInspectReport,
  TmolJobPage,
  TmolJobProgress,
  TmolOutputFormat,
  TmolRevisionHistory,
  TmolScoreSnapshot,
  TmolSettings,
} from './types';

const SETTINGS_KEY = 'molstudio.tmol.settings';

/** Results kept per object, so two revisions of one object stay comparable. */
export const TMOL_RESULT_LIMIT = 8;

/** Key of one kept result; the revision number is the suffix after the last `#`. */
export function resultKey(objectId: string, revision: number): string {
  return `${objectId}#${revision}`;
}

function resultRevision(key: string): number {
  return Number(key.slice(key.lastIndexOf('#') + 1));
}

export type TmolCapabilityState = 'idle' | 'checking' | 'ready' | 'error';

export interface TmolMutationDraft {
  objectId: string;
  objectName: string;
  chain: string;
  resi: string;
  resn: string;
}

interface PersistedSettings {
  settings: TmolSettings;
  /** '' means "follow the input format". */
  outputFormat: TmolOutputFormat | '';
}

function readPersisted(): PersistedSettings {
  const fallback: PersistedSettings = { settings: { seed: DEFAULT_TMOL_SEED }, outputFormat: '' };
  if (embedded || typeof localStorage === 'undefined') return fallback;
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PersistedSettings>;
    const settings: TmolSettings = { ...fallback.settings, ...(parsed.settings ?? {}) };
    const outputFormat = parsed.outputFormat === 'cif' || parsed.outputFormat === 'pdb' ? parsed.outputFormat : '';
    return { settings, outputFormat };
  } catch {
    return fallback;
  }
}

function writePersisted(value: PersistedSettings): void {
  if (embedded) return;
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(value));
  } catch {
    /* private mode: settings stay in memory for this session */
  }
}

export interface TmolState {
  backendUrl: string;
  capabilities: TmolCapabilities | null;
  capabilityState: TmolCapabilityState;
  capabilityError: string | null;
  /** Last pre-flight report and the object it belongs to. */
  inspect: TmolInspectReport | null;
  inspectObjectId: string | null;
  job: TmolJobProgress | null;
  revisions: Record<string, TmolRevisionHistory>;
  scores: Record<string, TmolScoreSnapshot>;
  /** Results per object revision (`resultKey`), for comparing two revisions. */
  results: Record<string, TmolScoreSnapshot>;
  /** Second viewport request; null means no comparison is shown. */
  compare: TmolCompareRequest | null;
  /** Last page of the provider's job history the tool read. */
  jobPage: TmolJobPage | null;
  /** Atom colours replaced by the last `tmol color` (null = there was none). */
  colorRestore: Record<string, Record<string, string | null>>;
  settings: TmolSettings;
  outputFormat: TmolOutputFormat | '';
  /** Residue handed over by the radial wheel for a mutation. */
  mutationDraft: TmolMutationDraft | null;
  error: string | null;

  setBackendUrl(url: string): void;
  setCapabilities(capabilities: TmolCapabilities | null, error?: string | null): void;
  setCapabilityState(state: TmolCapabilityState): void;
  setInspect(objectId: string | null, report: TmolInspectReport | null): void;
  setJob(job: TmolJobProgress | null): void;
  setRevisions(objectId: string, history: TmolRevisionHistory | null): void;
  setScores(objectId: string, snapshot: TmolScoreSnapshot | null): void;
  setResult(objectId: string, revision: number, snapshot: TmolScoreSnapshot | null): void;
  setCompare(request: TmolCompareRequest | null): void;
  setJobPage(page: TmolJobPage | null): void;
  setColorRestore(objectId: string, previous: Record<string, string | null> | null): void;
  setSettings(patch: Partial<TmolSettings>): void;
  setOutputFormat(format: TmolOutputFormat | ''): void;
  setMutationDraft(draft: TmolMutationDraft | null): void;
  setError(message: string | null): void;
  reset(): void;
  /** Asks the configured backend what it supports; never throws. */
  checkCapabilities(): Promise<void>;
}

const initial = readPersisted();

export const useTmolStore = create<TmolState>((set, get) => ({
  backendUrl: readStoredBackendUrl(),
  capabilities: null,
  capabilityState: 'idle',
  capabilityError: null,
  inspect: null,
  inspectObjectId: null,
  job: null,
  revisions: {},
  scores: {},
  results: {},
  compare: null,
  jobPage: null,
  colorRestore: {},
  settings: initial.settings,
  outputFormat: initial.outputFormat,
  mutationDraft: null,
  error: null,

  setBackendUrl(url) {
    const stored = writeStoredBackendUrl(url.trim() ? url : null);
    set({
      backendUrl: stored,
      capabilities: null,
      capabilityState: 'idle',
      capabilityError: null,
      inspect: null,
      inspectObjectId: null,
      error: null,
    });
  },

  setCapabilities(capabilities, error = null) {
    set({
      capabilities,
      capabilityState: capabilities ? 'ready' : error ? 'error' : 'idle',
      capabilityError: error,
    });
  },

  setCapabilityState(capabilityState) {
    set({ capabilityState });
  },

  setInspect(objectId, report) {
    set({ inspect: report, inspectObjectId: objectId });
  },

  setJob(job) {
    set({ job });
  },

  setRevisions(objectId, history) {
    const revisions = { ...get().revisions };
    if (history) revisions[objectId] = history;
    else delete revisions[objectId];
    set({ revisions });
  },

  setScores(objectId, snapshot) {
    const scores = { ...get().scores };
    if (snapshot) scores[objectId] = snapshot;
    else delete scores[objectId];
    set({ scores });
  },

  setResult(objectId, revision, snapshot) {
    const results = { ...get().results };
    const key = resultKey(objectId, revision);
    if (!snapshot) {
      delete results[key];
      set({ results });
      return;
    }
    results[key] = snapshot;
    // The oldest revisions go first, so memory stays bounded whatever the user
    // does; a dropped result simply stops being comparable.
    const own = Object.keys(results)
      .filter((candidate) => candidate.slice(0, candidate.lastIndexOf('#')) === objectId)
      .sort((left, right) => resultRevision(left) - resultRevision(right));
    for (const stale of own.slice(0, Math.max(0, own.length - TMOL_RESULT_LIMIT))) {
      delete results[stale];
    }
    set({ results });
  },

  setCompare(compare) {
    set({ compare });
  },

  setJobPage(jobPage) {
    set({ jobPage });
  },

  setColorRestore(objectId, previous) {
    const colorRestore = { ...get().colorRestore };
    if (previous) colorRestore[objectId] = previous;
    else delete colorRestore[objectId];
    set({ colorRestore });
  },

  setSettings(patch) {
    const settings = { ...get().settings, ...patch };
    writePersisted({ settings, outputFormat: get().outputFormat });
    set({ settings });
  },

  setOutputFormat(outputFormat) {
    writePersisted({ settings: get().settings, outputFormat });
    set({ outputFormat });
  },

  setMutationDraft(mutationDraft) {
    set({ mutationDraft });
  },

  setError(error) {
    set({ error });
  },

  reset() {
    set({
      capabilities: null,
      capabilityState: 'idle',
      capabilityError: null,
      inspect: null,
      inspectObjectId: null,
      job: null,
      revisions: {},
      scores: {},
      results: {},
      compare: null,
      jobPage: null,
      colorRestore: {},
      mutationDraft: null,
      error: null,
    });
  },

  async checkCapabilities() {
    const { backendUrl } = get();
    if (!backendUrl) {
      set({ capabilities: null, capabilityState: 'idle', capabilityError: null });
      return;
    }
    set({ capabilityState: 'checking', capabilityError: null });
    try {
      const capabilities = await new TmolClient({ baseUrl: backendUrl }).capabilities();
      if (get().backendUrl !== backendUrl) return;
      set({ capabilities, capabilityState: 'ready', capabilityError: null });
    } catch (error) {
      if (get().backendUrl !== backendUrl) return;
      set({
        capabilities: null,
        capabilityState: 'error',
        capabilityError: error instanceof Error ? error.message : String(error),
      });
    }
  },
}));

/** Test helper: drops every transient value and the stored backend URL. */
export function resetTmolStore(): void {
  writeStoredBackendUrl(null);
  useTmolStore.setState({
    backendUrl: '',
    capabilities: null,
    capabilityState: 'idle',
    capabilityError: null,
    inspect: null,
    inspectObjectId: null,
    job: null,
    revisions: {},
    scores: {},
    results: {},
    compare: null,
    jobPage: null,
    colorRestore: {},
    mutationDraft: null,
    error: null,
  });
}
