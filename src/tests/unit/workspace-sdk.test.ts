import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { sha256Hex } from '../../tmol/sha256';

const bridge = vi.hoisted(() => ({
  loadPdb: vi.fn(async () => ({ status: 'ok', message: '' })),
  bindWorkspace: vi.fn(),
  selection: vi.fn(() => [] as string[]),
  scoreState: vi.fn(() => ({ busy: false })),
  execute: vi.fn(),
  score: vi.fn(),
  attachScore: vi.fn(),
  view: vi.fn(() => ({ objects: [{ id: 'obj-1' }] })),
  subscribe: vi.fn(() => () => {}),
  dispose: vi.fn(),
}));

vi.mock('../../sdk', () => ({ createMolStudio: vi.fn(async () => bridge) }));

import { openWorkspace } from '../../workspace';

const reply = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });

describe('shared workspace bridge', () => {
  it('loads the provider structure under the name the project already uses', async () => {
    const pdb = readFileSync('services/tmol/gly.pdb', 'utf8');
    const sha = await sha256Hex(pdb);
    const calls: { url: string; method: string; body?: unknown }[] = [];
    // The same bytes were registered earlier under another name; the provider
    // keeps the original name and the viewer has to show that one.
    const snapshot = {
      project: 'lab', sha, name: 'registered-earlier.pdb', revision: 3,
      selection: [], jobs: [], origin: 'agent',
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      calls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(init.body) : undefined,
      });
      if (init?.method === 'POST') return reply({ sha });
      return reply(String(url).includes('include_pdb=true') ? { ...snapshot, pdb } : snapshot);
    }));
    vi.stubGlobal('location', { href: 'http://127.0.0.1:5173/inspector' });
    vi.stubGlobal('window', globalThis);

    try {
      const shared = await openWorkspace({
        project: 'lab',
        container: {} as HTMLElement,
        structure: { name: 'gly.pdb', pdb },
      });
      expect(bridge.loadPdb).toHaveBeenCalledWith(pdb, 'registered-earlier.pdb');
      expect(bridge.bindWorkspace).toHaveBeenCalledWith(expect.objectContaining({ project: 'lab', sha }));
      expect(calls[0]).toMatchObject({ method: 'POST', body: { name: 'gly.pdb', pdb } });
      // No local edit happened, so the shared selection must not be rewritten.
      expect(calls.some(call => call.method === 'PUT')).toBe(false);
      await shared.dispose();
      expect(bridge.dispose).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
