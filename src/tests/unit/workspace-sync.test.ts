import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { sha256Hex } from '../../tmol/sha256';

/**
 * The shared-view synchronisation loop: a local edit is written with the
 * revision it was read at, a stale revision is refused and the provider's
 * selection wins, and a job an agent finished is attached exactly once.
 */

const pdb = readFileSync('services/tmol/gly.pdb', 'utf8');

const bridge = vi.hoisted(() => {
  // A real bridge keeps whatever selection was last applied to the view, so a
  // read after a write returns the written keys instead of the stale ones.
  const local = { keys: [] as string[] };
  return {
    local,
    loadPdb: vi.fn(async () => ({ status: 'ok', message: '' })),
    bindWorkspace: vi.fn(),
    selection: vi.fn((_id: string, keys?: string[]) => {
      if (keys) local.keys = keys;
      return local.keys;
    }),
    scoreState: vi.fn(() => ({ busy: false }) as { busy: boolean; attached?: string }),
    execute: vi.fn(),
    score: vi.fn(),
    attachScore: vi.fn(async () => ({ status: 'ok', message: '' })),
    view: vi.fn(() => ({ objects: [{ id: 'obj-1' }] })),
    subscribe: vi.fn(() => () => {}),
    dispose: vi.fn(),
  };
});

vi.mock('../../sdk', () => ({ createMolStudio: vi.fn(async () => bridge) }));

import { openWorkspace } from '../../workspace';

interface Reply { status?: number; body: unknown }

function provider(script: (url: string, method: string) => Reply) {
  const calls: { url: string; method: string; body?: unknown }[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET';
    calls.push({ url: String(url), method, body: init?.body ? JSON.parse(init.body) : undefined });
    const { status = 200, body } = script(String(url), method);
    return { ok: status < 400, status, json: async () => body };
  });
  vi.stubGlobal('fetch', fetchImpl);
  vi.stubGlobal('location', { href: 'http://127.0.0.1:5173/inspector' });
  vi.stubGlobal('window', globalThis);
  return calls;
}

async function open(options: { onState?: (state: unknown) => void; onError?: (message: string) => void }) {
  return openWorkspace({
    project: 'lab',
    container: {} as HTMLElement,
    structure: { name: 'gly.pdb', pdb },
    ...options,
  });
}

describe('shared workspace synchronisation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bridge.local.keys = [];
  });

  it('writes a local selection with the revision it was read at', async () => {
    const sha = await sha256Hex(pdb);
    const snapshot = { project: 'lab', sha, name: 'gly.pdb', revision: 0, selection: [], jobs: [], origin: 'viewer' };
    const calls = provider((url, method) => {
      if (method === 'POST') return { body: { sha } };
      if (method === 'PUT') return { body: { revision: 1, selection: ['A:2:GLY:CA'] } };
      return { body: url.includes('include_pdb=true') ? { ...snapshot, pdb } : snapshot };
    });
    try {
      const shared = await open({});
      bridge.local.keys = ['A:2:GLY:CA'];
      await shared.flush();
      const write = calls.find((call) => call.method === 'PUT');
      expect(write?.body).toEqual({ revision: 0, origin: expect.stringMatching(/^view-/), keys: ['A:2:GLY:CA'] });
      await shared.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('restores the shared selection when the revision it wrote is stale', async () => {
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
    try {
      const shared = await open({ onError });
      bridge.local.keys = ['A:2:GLY:CA'];
      await shared.flush();
      expect(onError).toHaveBeenCalledWith('Selection changed elsewhere. Restored the shared selection.');
      // The provider's selection wins; the viewer's stale keys are not re-sent.
      expect(bridge.selection).toHaveBeenCalledWith('obj-1', ['A:1:GLY:CA']);
      expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
      await shared.flush();
      expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
      await shared.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('attaches a job an agent finished exactly once', async () => {
    const sha = await sha256Hex(pdb);
    const job = { job_id: 'a'.repeat(32), state: 'succeeded', total: 7.46, origin: 'agent' };
    const snapshot = { project: 'lab', sha, name: 'gly.pdb', revision: 0, selection: [], jobs: [job], origin: 'agent' };
    provider((url, method) => {
      if (method === 'POST') return { body: { sha } };
      return { body: url.includes('include_pdb=true') ? { ...snapshot, pdb } : snapshot };
    });
    try {
      const shared = await open({});
      await shared.flush();
      await shared.flush();
      expect(bridge.attachScore).toHaveBeenCalledTimes(1);
      expect(bridge.attachScore).toHaveBeenCalledWith(job.job_id);
      await shared.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
