import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { sha256Hex } from '../../tmol/sha256';

/**
 * The shared-view synchronisation loop: a local edit is written with the
 * revision it was read at, a stale write keeps the local draft and reports a
 * conflict the user resolves explicitly, and a job an agent finished is
 * attached exactly once.
 */

const pdb = readFileSync('services/tmol/gly.pdb', 'utf8');

const bridge = vi.hoisted(() => {
  // A real bridge keeps whatever selection was last applied to the view, so a
  // read after a write returns the written keys instead of the stale ones, and
  // it notifies its subscribers on every change.
  const local = { keys: [] as string[] };
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of [...listeners]) listener(); };
  return {
    local,
    listeners,
    /** Applies a selection the way the studio does: store it, then notify. */
    edit(keys: string[]) { local.keys = keys; notify(); },
    loadPdb: vi.fn(async () => ({ status: 'ok', message: '' })),
    bindWorkspace: vi.fn(),
    selection: vi.fn((_id: string, keys?: string[]) => {
      if (keys) { local.keys = keys; notify(); }
      return local.keys;
    }),
    scoreState: vi.fn(() => ({ busy: false }) as { busy: boolean; attached?: string }),
    execute: vi.fn(),
    score: vi.fn(),
    attachScore: vi.fn(async () => ({ status: 'ok', message: '' })),
    view: vi.fn(() => ({ objects: [{ id: 'obj-1' }] })),
    subscribe: vi.fn((listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }),
    dispose: vi.fn(),
  };
});

vi.mock('../../sdk', () => ({ createMolStudio: vi.fn(async () => bridge) }));

import { CONFLICT, CONFLICT_SCORE, openWorkspace } from '../../workspace';
import { TmolClient } from '../../tmol/client';
import { bindWorkspace, type Binding } from '../../tmol/workspace';

interface Reply { status?: number; body: unknown }
type Script = (url: string, method: string, body: unknown) => Reply | Promise<Reply>;

function provider(script: Script) {
  const calls: { url: string; method: string; body?: unknown }[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ url: String(url), method, body });
    const reply = await script(String(url), method, body);
    const status = reply.status ?? 200;
    return {
      ok: status < 400, status,
      json: async () => reply.body,
      text: async () => JSON.stringify(reply.body),
    };
  });
  vi.stubGlobal('fetch', fetchImpl);
  vi.stubGlobal('location', { href: 'http://127.0.0.1:5173/inspector' });
  vi.stubGlobal('window', globalThis);
  return calls;
}

/** A response the test releases by hand, so a local edit can land mid-request. */
function gate() {
  let arrive!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>(resolve => { arrive = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  return { arrived, waiting, arrive, release };
}

async function open(options: {
  onState?: (state: unknown) => void;
  onError?: (message: string) => void;
  onConflict?: (conflict: boolean) => void;
}) {
  return openWorkspace({
    project: 'lab',
    container: {} as HTMLElement,
    structure: { name: 'gly.pdb', pdb },
    ...options,
  });
}

const puts = (calls: { method: string; body?: unknown }[]) => calls.filter(call => call.method === 'PUT');

describe('shared workspace synchronisation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bridge.local.keys = [];
    bridge.listeners.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    bindWorkspace(undefined);
  });

  it('writes a local selection with the revision it was read at', async () => {
    const sha = await sha256Hex(pdb);
    const snapshot = { project: 'lab', sha, name: 'gly.pdb', revision: 0, selection: [], jobs: [], origin: 'viewer' };
    const calls = provider((url, method) => {
      if (method === 'POST') return { body: { sha } };
      if (method === 'PUT') return { body: { revision: 1, selection: ['A:2:GLY:CA'] } };
      return { body: url.includes('include_pdb=true') ? { ...snapshot, pdb } : snapshot };
    });
    const shared = await open({});
    bridge.edit(['A:2:GLY:CA']);
    await shared.flush();
    const write = puts(calls)[0];
    expect(write?.body).toEqual({ revision: 0, origin: expect.stringMatching(/^view-/), keys: ['A:2:GLY:CA'] });
    await shared.dispose();
  });

  it('keeps the local selection and reports the conflict when the write is stale', async () => {
    const sha = await sha256Hex(pdb);
    const agent = { project: 'lab', sha, name: 'gly.pdb', revision: 3, selection: ['A:1:GLY:CA'], jobs: [], origin: 'agent' };
    let refused = false;
    const calls = provider((url, method) => {
      if (method === 'POST') return { body: { sha } };
      if (method === 'PUT') {
        // The agent's write lands between the viewer's read and its write.
        refused = true;
        return { status: 409, body: { detail: 'Selection changed. Read the current revision before retrying.' } };
      }
      const state = refused ? agent : { ...agent, revision: 0, selection: [] };
      return { body: url.includes('include_pdb=true') ? { ...state, pdb } : state };
    });
    const onError = vi.fn();
    const onConflict = vi.fn();
    const shared = await open({ onError, onConflict });
    bridge.edit(['A:2:GLY:CA']);
    await shared.flush();
    expect(shared.conflict).toBe(true);
    expect(onError).toHaveBeenCalledWith(CONFLICT);
    expect(onConflict).toHaveBeenCalledWith(true);
    // The snapshot is not applied over the draft, and the draft is not re-sent
    // while the user has not decided.
    expect(bridge.selection).not.toHaveBeenCalledWith('obj-1', ['A:1:GLY:CA']);
    expect(bridge.local.keys).toEqual(['A:2:GLY:CA']);
    await shared.flush();
    expect(puts(calls)).toHaveLength(1);
    await shared.dispose();
  });

  it('keeps a newer local selection made while a stale write was being resolved', async () => {
    vi.useFakeTimers();
    const sha = await sha256Hex(pdb);
    const state = { project: 'lab', sha, name: 'gly.pdb', revision: 0, selection: [] as string[], jobs: [], origin: 'viewer' };
    const gates: ReturnType<typeof gate>[] = [];
    let writes = 0;
    const calls = provider(async (url, method, body) => {
      if (method === 'POST') return { body: { sha } };
      if (method === 'PUT') {
        writes += 1;
        if (writes === 1) {
          // An agent wrote between this viewer's read and its write.
          state.revision = 3;
          state.selection = ['A:1:GLY:CA'];
          state.origin = 'agent';
          return { status: 409, body: { detail: 'Selection changed. Read the current revision before retrying.' } };
        }
        const keys = (body as { keys: string[] }).keys;
        state.revision = 4;
        state.selection = keys;
        state.origin = (body as { origin: string }).origin;
        return { body: { revision: state.revision, selection: keys } };
      }
      if (url.includes('include_pdb=true')) return { body: { ...state, pdb } };
      const next = gates.shift();
      if (next) { next.arrive(); await next.waiting; }
      return { body: { ...state } };
    });
    const onError = vi.fn();
    const onConflict = vi.fn();
    const shared = await open({ onError, onConflict });
    await shared.flush();
    // Stale PUT -> 409 -> a new local selection while the GET is pending ->
    // the remote response arrives.
    bridge.edit(['A:2:GLY:CA']);
    const pendingGet = gate();
    gates.push(pendingGet);
    const flushing = shared.flush();
    await pendingGet.arrived;
    bridge.edit(['A:3:GLY:CA']);
    pendingGet.release();
    await flushing;
    expect(shared.conflict).toBe(true);
    expect(onError).toHaveBeenCalledWith(CONFLICT);
    // The newest edit survives; the agent's snapshot is not applied over it.
    expect(bridge.local.keys).toEqual(['A:3:GLY:CA']);
    expect(bridge.selection).not.toHaveBeenCalledWith('obj-1', ['A:1:GLY:CA']);
    expect(puts(calls)).toHaveLength(1);
    // The user resolves it by sharing the kept selection at the newest revision.
    await shared.keepLocal();
    expect(puts(calls)[1].body).toEqual({
      revision: 3, origin: expect.stringMatching(/^view-/), keys: ['A:3:GLY:CA'],
    });
    expect(shared.conflict).toBe(false);
    expect(onConflict).toHaveBeenLastCalledWith(false);
    expect(bridge.local.keys).toEqual(['A:3:GLY:CA']);
    await shared.dispose();
  });

  it('does not apply a snapshot over an edit that was made and undone while it answered', async () => {
    vi.useFakeTimers();
    const sha = await sha256Hex(pdb);
    const state = { project: 'lab', sha, name: 'gly.pdb', revision: 0, selection: [] as string[], jobs: [], origin: 'viewer' };
    const gates: ReturnType<typeof gate>[] = [];
    provider(async (url, method) => {
      if (method === 'POST') return { body: { sha } };
      if (url.includes('include_pdb=true')) return { body: { ...state, pdb } };
      const next = gates.shift();
      if (next) { next.arrive(); await next.waiting; }
      return { body: { ...state } };
    });
    const shared = await open({});
    await shared.flush();
    const first = gate();
    gates.push(first);
    const flushing = shared.flush();
    await first.arrived;
    // An agent writes, and the user selects and deselects again while the
    // snapshot is on its way: the view moved, so the generation advanced.
    state.revision = 3;
    state.selection = ['A:1:GLY:CA'];
    state.origin = 'agent';
    bridge.edit(['A:2:GLY:CA']);
    bridge.edit([]);
    const second = gate();
    gates.push(second);
    first.release();
    await second.arrived;
    expect(bridge.local.keys).toEqual([]);
    expect(bridge.selection).not.toHaveBeenCalledWith('obj-1', ['A:1:GLY:CA']);
    // Once the view settles, the shared selection is adopted.
    second.release();
    await flushing;
    expect(bridge.local.keys).toEqual(['A:1:GLY:CA']);
    expect(shared.conflict).toBe(false);
    await shared.dispose();
  });

  it('adopts the shared selection when the user takes it', async () => {
    const sha = await sha256Hex(pdb);
    const agent = { project: 'lab', sha, name: 'gly.pdb', revision: 3, selection: ['A:1:GLY:CA'], jobs: [], origin: 'agent' };
    let refused = false;
    const calls = provider((url, method) => {
      if (method === 'POST') return { body: { sha } };
      if (method === 'PUT') {
        refused = true;
        return { status: 409, body: { detail: 'Selection changed. Read the current revision before retrying.' } };
      }
      const state = refused ? agent : { ...agent, revision: 0, selection: [] };
      return { body: url.includes('include_pdb=true') ? { ...state, pdb } : state };
    });
    const onConflict = vi.fn();
    const shared = await open({ onConflict });
    bridge.edit(['A:2:GLY:CA']);
    await shared.flush();
    expect(shared.conflict).toBe(true);
    await shared.takeShared();
    expect(bridge.local.keys).toEqual(['A:1:GLY:CA']);
    expect(shared.conflict).toBe(false);
    expect(onConflict).toHaveBeenLastCalledWith(false);
    // The adopted selection is not rewritten back to the provider.
    await shared.flush();
    expect(puts(calls)).toHaveLength(1);
    await shared.dispose();
  });

  it('shares the view selection before a score, and refuses while a conflict is open', async () => {
    const sha = await sha256Hex(pdb);
    const agent = { project: 'lab', sha, name: 'gly.pdb', revision: 3, selection: ['A:1:GLY:CA'], jobs: [], origin: 'agent' };
    let refused = false;
    let writes = 0;
    const calls = provider((url, method) => {
      if (method === 'POST') return { body: { sha } };
      if (method === 'PUT') {
        writes += 1;
        if (writes === 1) return { body: { revision: 1, selection: ['A:2:GLY:CA'] } };
        refused = true;
        return { status: 409, body: { detail: 'Selection changed. Read the current revision before retrying.' } };
      }
      const state = refused ? agent : { ...agent, revision: 0, selection: [] };
      return { body: url.includes('include_pdb=true') ? { ...state, pdb } : state };
    });
    const shared = await open({});
    const bound = bridge.bindWorkspace.mock.calls[0][0] as Binding;
    // The studio asks for the pending selection before it submits a score.
    bridge.edit(['A:2:GLY:CA']);
    await expect(bound.flush()).resolves.toBe(1);
    expect(puts(calls)[0].body).toMatchObject({ revision: 0, keys: ['A:2:GLY:CA'] });
    // A draft that lost the race is not shared, so a score must not record the
    // shared selection the viewer no longer holds.
    bridge.edit(['A:3:GLY:CA']);
    await shared.flush();
    expect(shared.conflict).toBe(true);
    await expect(bound.flush()).rejects.toThrow(CONFLICT_SCORE);
    await shared.dispose();
  });

  it('attaches a job an agent finished exactly once', async () => {
    const sha = await sha256Hex(pdb);
    const job = { job_id: 'a'.repeat(32), state: 'succeeded', total: 7.46, origin: 'agent' };
    const snapshot = { project: 'lab', sha, name: 'gly.pdb', revision: 0, selection: [], jobs: [job], origin: 'agent' };
    provider((url, method) => {
      if (method === 'POST') return { body: { sha } };
      return { body: url.includes('include_pdb=true') ? { ...snapshot, pdb } : snapshot };
    });
    const shared = await open({});
    await shared.flush();
    await shared.flush();
    expect(bridge.attachScore).toHaveBeenCalledTimes(1);
    expect(bridge.attachScore).toHaveBeenCalledWith(job.job_id);
    await shared.dispose();
  });

  it('reports a refused attach once instead of retrying it every tick', async () => {
    const sha = await sha256Hex(pdb);
    const job = { job_id: 'a'.repeat(32), state: 'succeeded', total: 7.46, origin: 'agent' };
    const snapshot = { project: 'lab', sha, name: 'gly.pdb', revision: 0, selection: [], jobs: [job], origin: 'agent' };
    provider((url, method) => {
      if (method === 'POST') return { body: { sha } };
      return { body: url.includes('include_pdb=true') ? { ...snapshot, pdb } : snapshot };
    });
    const onError = vi.fn();
    bridge.attachScore.mockResolvedValueOnce({ status: 'error', message: 'Score input mismatch' });
    const shared = await open({ onError });
    await shared.flush();
    await shared.flush();
    expect(bridge.attachScore).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0][0])).toMatch(/Score input mismatch/);
    await shared.dispose();
  });

  it('reports a throwing attach once and still submits a later score', async () => {
    const sha = await sha256Hex(pdb);
    const job = { job_id: 'a'.repeat(32), state: 'succeeded', total: 7.46, origin: 'agent' };
    const snapshot = { project: 'lab', sha, name: 'gly.pdb', revision: 0, selection: [], jobs: [job], origin: 'agent' };
    const calls = provider((url, method) => {
      if (url.endsWith('/score')) return { body: { job_id: 'b'.repeat(32) } };
      if (method === 'POST') return { body: { sha } };
      return { body: url.includes('include_pdb=true') ? { ...snapshot, pdb } : snapshot };
    });
    const onError = vi.fn();
    // A superposed or transformed object makes the attach throw outright.
    bridge.attachScore.mockRejectedValueOnce(
      new Error('Score requires an untransformed PDB input for exact identity mapping.'),
    );
    const shared = await open({ onError });
    await shared.flush();
    await shared.flush();
    expect(bridge.attachScore).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0][0])).toMatch(/untransformed/);

    // The failed attach must not keep the view from scoring: the flush the
    // client awaits before a Score resolves with the confirmed revision.
    bindWorkspace(bridge.bindWorkspace.mock.calls[0][0] as Binding);
    const client = new TmolClient({ baseUrl: 'http://127.0.0.1:5173/compute' });
    const jobId = await client.submit(
      { operation: 'tmol.score', structure: pdb, input_format: 'pdb', seed: 3, output_format: 'pdb' },
      'request-1',
    );
    expect(jobId).toBe('b'.repeat(32));
    const score = calls.find((call) => call.url.endsWith('/score'));
    expect(score?.url).toBe(`http://127.0.0.1:5173/compute/v1/projects/lab/structures/${sha}/score`);
    expect(score?.body).toEqual({
      seed: 3, origin: expect.stringMatching(/^view-/), request_id: 'request-1', revision: 0,
    });
    await shared.dispose();
  });

  it('names the missing provider route instead of failing on an unreadable body', async () => {
    // An unconfigured dev route answers a POST with an empty 404 and a GET
    // with the dev server's own HTML page; neither is a provider response.
    for (const status of [404, 200]) {
      vi.stubGlobal('fetch', vi.fn(async () => ({
        ok: status < 400,
        status,
        json: async () => { throw new SyntaxError('Unexpected end of JSON input'); },
      })));
      vi.stubGlobal('location', { href: 'http://127.0.0.1:5173/inspector' });
      vi.stubGlobal('window', globalThis);
      await expect(open({})).rejects.toThrow(/provider route is not configured/i);
      await expect(open({})).rejects.toThrow(/TMOL_DEV_PROXY=1/);
    }
  });

  it('still reports the provider message when the route is configured', async () => {
    provider((url, method) => {
      if (method === 'POST') return { status: 422, body: { detail: 'Expected ASCII PDB' } };
      return { body: { sha: 'a'.repeat(64) } };
    });
    await expect(open({})).rejects.toThrow('Expected ASCII PDB');
  });
});
