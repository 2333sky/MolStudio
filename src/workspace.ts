import { createMolStudio, type StudioBridge } from './sdk';
import { sha256Hex } from './tmol/sha256';
import type { Binding } from './tmol/workspace';

export interface Job {
  job_id: string;
  state: string;
  total: number | null;
  origin: string;
  error?: string;
}
export interface Snapshot {
  project: string;
  sha: string;
  name: string;
  revision: number;
  selection: string[];
  jobs: Job[];
  origin: string;
  pdb?: string;
}

class ResponseError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/**
 * A route that is not served answers with an empty body (404) or with the dev
 * server's own HTML page, never with a provider reply. The JSON parse error
 * that used to surface from here said nothing about the cause, so the request
 * is decoded defensively and the missing route is named.
 */
const NO_PROVIDER_ROUTE = (url: string, status: number) =>
  `The MolStudio provider route is not configured: ${url} answered HTTP ${status} without a provider ` +
  'response. Start the dev server with TMOL_DEV_PROXY=1 (integrations/pi-science/molstudio-proxy.ts) ' +
  'or pass a provider URL that serves /v1/projects.';

async function api<T>(url: string, method = 'GET', data?: unknown): Promise<T> {
  const response = await fetch(url, {
    method, headers: data ? { 'Content-Type': 'application/json' } : {},
    body: data ? JSON.stringify(data) : undefined, signal: AbortSignal.timeout(15000),
  });
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ResponseError(response.status, NO_PROVIDER_ROUTE(url, response.status));
  }
  if (!response.ok) throw new ResponseError(response.status, String((body as { detail?: unknown })?.detail ?? response.status));
  return body as T;
}

const signature = (keys: string[]) => JSON.stringify([...keys].sort());

export const CONFLICT =
  'The shared selection changed while you were editing; your selection was kept. ' +
  'Choose "keep mine" to share it, or "take shared" to adopt the shared selection.';

export const CONFLICT_SCORE =
  'The shared selection changed while you were editing; resolve the conflict before scoring, ' +
  'so the job records the selection you mean.';

export async function projectId(cwd: string) {
  if (!cwd.trim()) throw new Error('Missing pi-science workspace');
  return 'pi-' + await sha256Hex(cwd);
}

export async function openWorkspace(options: {
  container: HTMLElement;
  project: string;
  structure: { name: string; pdb: string } | { sha: string };
  url?: string;
  provider?: string;
  onState?: (state: Snapshot) => void;
  onError?: (error: string) => void;
  onConflict?: (conflict: boolean) => void;
}) {
  const { project, structure } = options;
  if (!/^[a-zA-Z0-9_-]{1,96}$/.test(project)) throw new Error('Invalid project');
  const provider = new URL(options.provider ?? '/compute', location.href).href.replace(/\/+$/, '');
  const root = provider + '/v1/projects/' + project;
  const origin = 'view-' + crypto.randomUUID();
  const sha = 'sha' in structure ? structure.sha :
    (await api<{ sha: string }>(root + '/structures', 'POST', { ...structure, origin })).sha;
  if (!/^[a-f0-9]{64}$/.test(sha)) throw new Error('Invalid structure');
  const path = root + '/structures/' + sha;
  const initial = await api<Snapshot>(path + '?include_pdb=true');
  if (!initial.pdb || await sha256Hex(initial.pdb) !== sha) throw new Error('Structure digest mismatch');
  const studio = await createMolStudio({ container: options.container, url: options.url, tmol: { provider } });
  try {
    // The studio keeps this object, so the loop below can hand it the flush it
    // has to run before a workspace score is submitted. Until then the flush
    // reports the revision the snapshot above was read at.
    const binding: Binding = { project, sha, origin, provider, flush: async () => initial.revision };
    studio.bindWorkspace(binding);
    const loaded = await studio.loadPdb(initial.pdb, initial.name);
    if (loaded.status !== 'ok') throw new Error(loaded.message);
    delete initial.pdb;
    return synchronize(studio, path, initial, origin, binding, options.onState, options.onError, options.onConflict);
  } catch (err) {
    studio.dispose();
    throw err;
  }
}

function synchronize(studio: StudioBridge, path: string, initial: Snapshot, origin: string,
                     binding: Binding,
                     onState?: (s: Snapshot) => void, onError?: (e: string) => void,
                     onConflict?: (conflict: boolean) => void) {
  const id = studio.view().objects[0].id;
  let revision = initial.revision;
  let baseline = signature(studio.selection(id, initial.selection));
  let seen = baseline;
  let generation = 0;
  let disposed = false;
  let applied = '';
  let conflict = false;
  let pending: Promise<void> | undefined;
  let lastState = '';
  let dirty = false;
  let applying = false;
  let latest = initial;
  const publish = (s: Snapshot) => {
    const json = JSON.stringify(s);
    if (lastState !== json) { lastState = json; onState?.(s); }
  };
  publish(initial);

  /**
   * Reads the local selection and counts an edit whenever it differs from the
   * value this loop last accounted for. Comparing generations across an await
   * therefore also catches an edit that was made and undone again while the
   * provider was answering, which comparing values alone cannot see.
   */
  const observe = () => {
    const now = signature(studio.selection(id));
    if (now !== seen) { seen = now; generation += 1; }
    return now;
  };
  const setConflict = (next: boolean) => {
    if (conflict === next) return;
    conflict = next;
    onConflict?.(next);
  };
  const adopt = (state: Snapshot) => {
    applying = true;
    try {
      baseline = signature(studio.selection(id, state.selection));
      seen = baseline;
      revision = state.revision;
      setConflict(false);
    } finally { applying = false; }
  };

  async function sync() {
    if (disposed) return;
    const draft = observe();
    const before = generation;
    let stale = false;
    if (draft !== baseline && !conflict) {
      try {
        const written = await api<{ revision: number }>(path + '/selection', 'PUT', {
          revision, origin, keys: studio.selection(id),
        });
        revision = written.revision;
        baseline = draft;
      } catch (e) {
        if (!(e instanceof ResponseError && e.status === 409)) throw e;
        stale = true;
      }
    }
    if (disposed) return;
    const state = await api<Snapshot>(path);
    if (disposed) return;
    latest = state;
    const after = observe();
    const moved = generation !== before;
    const remote = signature(state.selection);
    if (after === remote) {
      // The view already shows what the provider reports, so nothing local can
      // be lost by recording the shared revision.
      baseline = remote;
      revision = state.revision;
      setConflict(false);
    } else if (stale || conflict) {
      // The write lost the race while the view holds a selection this loop has
      // not written. Keep the draft and let the user resolve it explicitly
      // instead of applying the snapshot over a newer edit.
      if (stale && !conflict) onError?.(CONFLICT);
      setConflict(true);
    } else if (!moved && after === baseline && state.revision > revision) {
      adopt(state);
    }
    publish(state);
    const latestJob = state.jobs.find(job => job.state === 'succeeded');
    const score = studio.scoreState(id);
    if (latestJob && latestJob.job_id !== applied && !score.busy) {
      // Applied either way: a result this view cannot attach (a transformed
      // object, a digest mismatch) is reported once instead of failing every
      // tick, and it must not keep a later Score from being submitted.
      applied = latestJob.job_id;
      if (score.attached !== latestJob.job_id) {
        try {
          const result = await studio.attachScore(latestJob.job_id);
          if (result.status !== 'ok') throw new Error(result.message);
        } catch (error) {
          if (!disposed) onError?.(String(error));
        }
      }
    }
  }
  const flush = () => {
    dirty = true;
    if (!pending) {
      pending = (async () => {
        while (!disposed && dirty) {
          dirty = false;
          await sync();
        }
      })().finally(() => { pending = undefined; });
    }
    return pending;
  };
  const tick = () => void flush().catch(error => {
    if (!disposed) onError?.(String(error));
  });
  const unsubscribe = studio.subscribe(() => {
    if (applying || disposed) return;
    try {
      if (observe() !== baseline) tick();
    } catch (error) { onError?.(String(error)); }
  });
  // Do not starve a waiting flush/dispose on a slow provider.
  const timer = window.setInterval(() => { if (!pending) tick(); }, 1000);
  // A workspace score records the shared selection and revision, so the view's
  // own selection has to be shared first. A draft that lost a write race stays
  // local, and scoring it would attribute the job to a selection the viewer
  // does not hold. The revision the provider acknowledged for what this view
  // holds goes back to the client, which sends it with the Score.
  binding.flush = async () => {
    await flush();
    if (conflict) throw new Error(CONFLICT_SCORE);
    return revision;
  };
  tick();
  return {
    studio, flush,
    get conflict() { return conflict; },
    /** Shares the selection the view holds now at the newest revision read. */
    async keepLocal() {
      if (disposed) return;
      const keys = [...studio.selection(id)];
      try {
        const written = await api<{ revision: number }>(path + '/selection', 'PUT', {
          revision: latest.revision, origin, keys,
        });
        revision = written.revision;
        baseline = signature(keys);
        setConflict(false);
      } catch (e) {
        if (!(e instanceof ResponseError && e.status === 409)) throw e;
        // Somebody wrote again while the user was deciding; keep the draft.
        onError?.(CONFLICT);
      }
      await flush();
    },
    /** Adopts the shared selection, discarding the local draft on request. */
    async takeShared() {
      if (disposed) return;
      const state = await api<Snapshot>(path);
      if (disposed) return;
      latest = state;
      adopt(state);
      publish(state);
    },
    async list() {
      const url = path.slice(0, path.lastIndexOf('/structures/'));
      return (await api<{ structures: {name: string; sha: string}[] }>(url)).structures;
    },
    async dispose() {
      clearInterval(timer);
      unsubscribe();
      try { await flush(); } finally { disposed = true; studio.dispose(); }
    },
  };
}
