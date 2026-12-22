import { createMolStudio, type StudioBridge } from './sdk';
import { sha256Hex } from './tmol/sha256';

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

async function api<T>(url: string, method = 'GET', data?: unknown): Promise<T> {
  const response = await fetch(url, {
    method, headers: data ? { 'Content-Type': 'application/json' } : {},
    body: data ? JSON.stringify(data) : undefined, signal: AbortSignal.timeout(15000),
  });
  const body = await response.json();
  if (!response.ok) throw new ResponseError(response.status, String(body.detail ?? response.status));
  return body;
}

const signature = (keys: string[]) => JSON.stringify([...keys].sort());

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
    studio.bindWorkspace({ project, sha, origin, provider });
    const loaded = await studio.loadPdb(initial.pdb, initial.name);
    if (loaded.status !== 'ok') throw new Error(loaded.message);
    delete initial.pdb;
    return synchronize(studio, path, initial, origin, options.onState, options.onError);
  } catch (err) {
    studio.dispose();
    throw err;
  }
}

function synchronize(studio: StudioBridge, path: string, initial: Snapshot, origin: string,
                     onState?: (s: Snapshot) => void, onError?: (e: string) => void) {
  const id = studio.view().objects[0].id;
  let revision = initial.revision;
  let baseline = signature(studio.selection(id, initial.selection));
  let disposed = false;
  let applied = '';
  let conflict = false;
  let pending: Promise<void> | undefined;
  let lastState = '';
  let dirty = false;
  let applying = false;
  const publish = (s: Snapshot) => {
    const json = JSON.stringify(s);
    if (lastState !== json) { lastState = json; onState?.(s); }
  };
  publish(initial);

  async function sync() {
    if (disposed) return;
    const selection = studio.selection(id);
    if (signature(selection) !== baseline && !conflict) {
      try {
        const written = await api<{ revision: number }>(path + '/selection', 'PUT', {
          revision, origin, keys: selection,
        });
        revision = written.revision;
        baseline = signature(selection);
      } catch (e) {
        if (!(e instanceof ResponseError && e.status === 409)) throw e;
        conflict = true;
        onError?.('Selection changed elsewhere. Restored the shared selection.');
      }
    }
    if (disposed) return;
    const state = await api<Snapshot>(path);
    if (disposed) return;
    // A local edit may have arrived while this GET was in flight.
    if (conflict || (state.revision > revision && signature(studio.selection(id)) === baseline)) {
      applying = true;
      try {
        baseline = signature(studio.selection(id, state.selection));
        revision = state.revision;
        conflict = false;
      } finally { applying = false; }
    }
    publish(state);
    const latest = state.jobs.find(job => job.state === 'succeeded');
    const score = studio.scoreState(id);
    if (latest && latest.job_id !== applied && !score.busy) {
      if (score.attached !== latest.job_id) {
        const result = await studio.attachScore(latest.job_id);
        if (result.status !== 'ok') throw new Error(result.message);
      }
      applied = latest.job_id;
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
      if (signature(studio.selection(id)) !== baseline) tick();
    } catch (error) { onError?.(String(error)); }
  });
  // Do not starve a waiting flush/dispose on a slow provider.
  const timer = window.setInterval(() => { if (!pending) tick(); }, 1000);
  tick();
  return {
    studio, flush,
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
