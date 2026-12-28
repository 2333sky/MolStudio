import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HeadlessComputeClient,
  headlessComputeClient,
  type HeadlessWorkerLike,
} from '@/engine/headlessComputeClient';
import { createHeadlessWorkerTaskRunner } from '@/engine/headlessWorkerTasks';
import {
  serializeWorkerError,
  deserializeWorkerError,
  type HeadlessWorkerRequest,
  type HeadlessWorkerResponse,
} from '@/engine/headlessComputeProtocol';
import {
  computeHeadlessInteractions,
  loadHeadlessStructure,
  type HeadlessLoadedStructure,
} from '@/engine/molstarCore';
import type { AtomValenceHint } from '@/tools/hydrogens';
import { StudioSession } from '@/stores/session';
import type { DomainState } from '@/domain/state';

const HSG_PDB_RAW = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');
/** Strip deposited HELIX/SHEET so Mol* must run Kabsch–Sander DSSP (`ss` computed). */
const HSG_PDB_NO_SS = HSG_PDB_RAW.split('\n')
  .filter((line) => !line.startsWith('HELIX') && !line.startsWith('SHEET'))
  .join('\n');

const SMALL_PDB = [
  'ATOM      1  N   ALA A   1      11.104  13.207   9.996  1.00 20.00           N',
  'ATOM      2  CA  ALA A   1      12.560  13.130   9.900  1.00 20.00           C',
  'ATOM      3  C   ALA A   1      13.100  14.500  10.100  1.00 20.00           C',
  'ATOM      4  O   ALA A   1      12.400  15.500  10.400  1.00 20.00           O',
  'END',
].join('\n');

function hintsToEntries(map: Map<string, AtomValenceHint>): Array<[string, AtomValenceHint]> {
  return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

function mk1Keys(table: HeadlessLoadedStructure['table']): string[] {
  return table.atoms.filter((a) => a.resn === 'MK1').map((a) => a.key);
}

class MockWorker implements HeadlessWorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessageerror: ((event: unknown) => void) | null = null;
  posted: HeadlessWorkerRequest[] = [];
  terminated = false;
  throwOnPost = false;

  postMessage(message: unknown): void {
    if (this.throwOnPost) throw new Error('postMessage failed');
    this.posted.push(message as HeadlessWorkerRequest);
  }

  terminate(): void {
    this.terminated = true;
  }

  reply(response: HeadlessWorkerResponse | Record<string, unknown>): void {
    this.onmessage?.({ data: response });
  }

  crash(): void {
    this.onerror?.(new Error('worker crashed'));
  }
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('error serialization helpers', () => {
  it('round-trips Error name, message and stack and handles non-Error values', () => {
    const original = new TypeError('bad input');
    const roundTrip = deserializeWorkerError(serializeWorkerError(original));
    expect(roundTrip).toBeInstanceOf(Error);
    expect(roundTrip.name).toBe('TypeError');
    expect(roundTrip.message).toBe('bad input');
    expect(roundTrip.stack).toBe(original.stack);
    expect(serializeWorkerError('plain string').message).toBe('plain string');
    expect(deserializeWorkerError(undefined).message).toMatch(/failed/i);
  });
});

describe('createHeadlessWorkerTaskRunner (worker-side execution)', () => {
  it('computes DSSP ss, valence hints and NCI identical to the sync Mol* path', async () => {
    const runner = createHeadlessWorkerTaskRunner();
    const syncRec = await loadHeadlessStructure('hsg', 'pdb', HSG_PDB_NO_SS);
    const ligandKeys = mk1Keys(syncRec.table);
    expect(ligandKeys.length).toBeGreaterThan(0);

    const replies: HeadlessWorkerResponse[] = [];
    runner.handle(
      {
        type: 'headless-load',
        id: 1,
        source: { objectId: 'hsg', format: 'pdb', sourceText: HSG_PDB_NO_SS, signature: 'sig1' },
        includeTable: true,
      },
      (r) => replies.push(r),
    );
    runner.handle(
      {
        type: 'headless-interactions',
        id: 2,
        sources: [{ objectId: 'hsg', format: 'pdb', sourceText: HSG_PDB_NO_SS, signature: 'sig1' }],
        ligand: [['hsg', ligandKeys]],
        cutoff: 5,
      },
      (r) => replies.push(r),
    );
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(runner.cachedObjectIds()).toEqual(['hsg']);

    const loadReply = replies.find((r) => r.id === 1)!;
    expect(loadReply.ok).toBe(true);
    if (!loadReply.ok || loadReply.kind !== 'load') throw new Error('unexpected reply');
    expect(loadReply.result.table!.atoms.map((a) => a.ss)).toEqual(syncRec.table.atoms.map((a) => a.ss));
    expect(loadReply.result.table!.atoms.some((a) => a.ss === 'H' || a.ss === 'S')).toBe(true);
    expect(loadReply.result.table!.bonds).toEqual(syncRec.table.bonds);
    expect(hintsToEntries(loadReply.result.valenceHints)).toEqual(hintsToEntries(syncRec.valenceHints));

    const nciReply = replies.find((r) => r.id === 2)!;
    expect(nciReply.ok && nciReply.kind === 'interactions').toBe(true);
    if (!nciReply.ok || nciReply.kind !== 'interactions') throw new Error('unexpected nci reply');
    const syncNci = await computeHeadlessInteractions(
      new Map([['hsg', syncRec]]),
      new Map([['hsg', new Set(ligandKeys)]]),
      5,
    );
    expect(syncNci.length).toBeGreaterThan(0);
    expect(nciReply.result.interactions).toEqual(syncNci);

    // includeTable: false omits the table.
    const slim: HeadlessWorkerResponse[] = [];
    runner.handle(
      {
        type: 'headless-load',
        id: 3,
        source: { objectId: 'hsg', format: 'pdb', sourceText: HSG_PDB_NO_SS, signature: 'sig1' },
        includeTable: false,
      },
      (r) => slim.push(r),
    );
    await vi.waitFor(() => expect(slim).toHaveLength(1));
    expect(slim[0]!.ok && slim[0]!.kind === 'load' && slim[0]!.result.table).toBeUndefined();
  }, 30_000);

  it('bounds the LRU cache by entry count and refreshes recency on reuse', async () => {
    const runner = createHeadlessWorkerTaskRunner({ maxCacheEntries: 2 });
    const load = (id: number, objectId: string) => {
      runner.handle(
        {
          type: 'headless-load',
          id,
          source: { objectId, format: 'pdb', sourceText: SMALL_PDB, signature: 's' },
          includeTable: false,
        },
        () => {},
      );
    };
    load(1, 'a');
    load(2, 'b');
    await flushMicrotasks();
    expect(new Set(runner.cachedObjectIds())).toEqual(new Set(['a', 'b']));
    load(3, 'a'); // touch 'a' so 'b' becomes oldest
    load(4, 'c');
    await flushMicrotasks();
    expect(runner.cachedObjectIds()).toEqual(['a', 'c']);

    runner.handle({ type: 'headless-invalidate', id: 5, objectId: 'a' }, () => {});
    expect(runner.cachedObjectIds()).toEqual(['c']);
    runner.handle({ type: 'headless-invalidate', id: 6 }, () => {});
    expect(runner.cachedObjectIds()).toEqual([]);
  });

  it('evicts rejected loads from cache, posts serialized error, and allows retry', async () => {
    const runner = createHeadlessWorkerTaskRunner();
    const replies: HeadlessWorkerResponse[] = [];
    const badSource = { objectId: 'bad', format: 'pdb' as const, sourceText: 'definitely not a pdb', signature: 's1' };
    runner.handle({ type: 'headless-load', id: 10, source: badSource, includeTable: true }, (r) => replies.push(r));
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    expect(replies[0]!.ok).toBe(false);
    if (!replies[0]!.ok) {
      expect(typeof replies[0]!.error.message).toBe('string');
      expect(replies[0]!.error.message.length).toBeGreaterThan(0);
    }
    expect(runner.cachedObjectIds()).toEqual([]);

    // Retry the same objectId with valid text + new signature succeeds.
    runner.handle(
      {
        type: 'headless-load',
        id: 11,
        source: { objectId: 'bad', format: 'pdb', sourceText: SMALL_PDB, signature: 's2' },
        includeTable: false,
      },
      (r) => replies.push(r),
    );
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(replies[1]!.ok).toBe(true);
  });

  it('suppresses replies for cancelled requests and ignores late cancels', async () => {
    const runner = createHeadlessWorkerTaskRunner();
    const replies: HeadlessWorkerResponse[] = [];
    runner.handle(
      {
        type: 'headless-load',
        id: 50,
        source: { objectId: 'c', format: 'pdb', sourceText: SMALL_PDB, signature: 's' },
        includeTable: false,
      },
      (r) => replies.push(r),
    );
    runner.handle({ type: 'headless-cancel', id: 51, targetId: 50 }, (r) => replies.push(r));
    await flushMicrotasks();
    expect(replies).toEqual([]);

    // Late cancel after completion is a no-op.
    runner.handle(
      {
        type: 'headless-load',
        id: 52,
        source: { objectId: 'd', format: 'pdb', sourceText: SMALL_PDB, signature: 's' },
        includeTable: false,
      },
      (r) => replies.push(r),
    );
    await vi.waitFor(() => expect(replies).toHaveLength(1));
    runner.handle({ type: 'headless-cancel', id: 53, targetId: 52 }, (r) => replies.push(r));
    await flushMicrotasks();
    expect(replies).toHaveLength(1);
  });
});

describe('HeadlessComputeClient protocol with mocked Worker', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('pairs out-of-order replies by request id and posts only clone-safe payloads', async () => {
    const worker = new MockWorker();
    const factory = vi.fn(() => worker);
    const client = new HeadlessComputeClient({ workerFactory: factory });

    const p1 = client.load('objA', 'pdb', SMALL_PDB, 'sigA', { includeTable: true });
    const p2 = client.load('objB', 'pdb', SMALL_PDB, 'sigB', { includeTable: false });
    expect(client.pendingCount()).toBe(2);
    expect(factory).toHaveBeenCalledTimes(1);
    for (const msg of worker.posted) structuredClone(msg);

    const r1 = worker.posted[0]!;
    const r2 = worker.posted[1]!;
    expect(r1.id).not.toBe(r2.id);

    const hintMap = new Map<string, AtomValenceHint>([['k', { implicitH: 2, charge: 0, idealGeometry: 'tetrahedral' }]]);
    // Reply to the second request first.
    worker.reply({ type: 'headless-response', id: r2.id, ok: true, kind: 'load', result: { objectId: 'objB', valenceHints: hintMap } });
    worker.reply({ type: 'headless-response', id: r1.id, ok: true, kind: 'load', result: { objectId: 'objA', valenceHints: hintMap, table: undefined } });

    const [res1, res2] = await Promise.all([p1, p2]);
    expect(res1.objectId).toBe('objA');
    expect(res2.objectId).toBe('objB');
    expect(res1.valenceHints.get('k')?.implicitH).toBe(2);
    expect(client.pendingCount()).toBe(0);

    // Late duplicate and unknown-id replies are ignored without side effects.
    worker.reply({ type: 'headless-response', id: r1.id, ok: true, kind: 'load', result: { objectId: 'stale', valenceHints: new Map() } });
    worker.reply({ type: 'headless-response', id: 99999, ok: true, kind: 'load', result: { objectId: 'unknown', valenceHints: new Map() } });
    worker.reply({ type: 'something-else', id: r2.id });
    expect(client.pendingCount()).toBe(0);
    expect(worker.terminated).toBe(false);
    client.dispose();
  });

  it('propagates compute errors (ok:false) without inline retry or worker restart', async () => {
    const worker = new MockWorker();
    const coreLoader = vi.fn();
    const client = new HeadlessComputeClient({ workerFactory: () => worker, coreLoader });
    const p = client.load('obj', 'pdb', SMALL_PDB, 's');
    const req = worker.posted[0]!;
    worker.reply({
      type: 'headless-response',
      id: req.id,
      ok: false,
      error: { name: 'RangeError', message: 'bad coordinates', stack: 'stack-trace' },
    });
    await expect(p).rejects.toMatchObject({ name: 'RangeError', message: 'bad coordinates', stack: 'stack-trace' });
    expect(worker.terminated).toBe(false);
    expect(client.canUseWorker()).toBe(true);
    expect(coreLoader).not.toHaveBeenCalled();
    expect(client.pendingCount()).toBe(0);
  });

  it('rejects on AbortSignal, posts cancel, and ignores the late worker reply', async () => {
    const worker = new MockWorker();
    const client = new HeadlessComputeClient({ workerFactory: () => worker });
    const controller = new AbortController();

    const preAborted = controllerAbortPromise();
    async function controllerAbortPromise() {
      const c = new AbortController();
      c.abort();
      return client.load('pre', 'pdb', SMALL_PDB, 's', { signal: c.signal }).catch((e) => e);
    }
    expect((await preAborted).name).toBe('AbortError');
    expect(worker.posted).toHaveLength(0);

    const p = client.load('obj', 'pdb', SMALL_PDB, 's', { signal: controller.signal });
    const loadReq = worker.posted[0]!;
    controller.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(client.pendingCount()).toBe(0);
    expect(worker.posted).toHaveLength(2);
    expect(worker.posted[1]).toMatchObject({ type: 'headless-cancel', targetId: loadReq.id });

    // Late reply after cancellation must not trigger fallback or resolve anything.
    worker.reply({
      type: 'headless-response',
      id: loadReq.id,
      ok: true,
      kind: 'load',
      result: { objectId: 'obj', valenceHints: new Map() },
    });
    expect(client.pendingCount()).toBe(0);
    expect(worker.terminated).toBe(false);
  });

  it('falls back inline when the worker crashes, and keeps serving subsequent calls inline', async () => {
    const worker = new MockWorker();
    const inlineValence = new Map<string, AtomValenceHint>([['k1', { implicitH: 1, charge: -1, idealGeometry: 'tetrahedral' }]]);
    const fakeRecord = {
      objectId: 'obj',
      valenceHints: inlineValence,
      table: { atoms: [], bonds: [], byKey: new Map(), chains: [], residueCount: 0 },
      structure: {} as never,
      rawAtoms: [],
      bonds: [],
      unitRanges: [],
      atomsByUnit: new Map(),
      posByKey: new Map(),
    } as unknown as HeadlessLoadedStructure;
    const coreLoader = vi.fn(async () => ({
      loadHeadlessStructure: vi.fn(async () => fakeRecord),
      computeHeadlessInteractions: vi.fn(async () => []),
    }));
    const factory = vi.fn(() => worker);
    const client = new HeadlessComputeClient({ workerFactory: factory, coreLoader });

    const loadPromise = client.load('obj', 'pdb', SMALL_PDB, 's', { includeTable: true });
    const nciPromise = client.interactions(
      [{ objectId: 'obj', format: 'pdb', sourceText: SMALL_PDB, signature: 's' }],
      new Map([['obj', new Set(['k1'])]]),
      5,
    );
    expect(client.pendingCount()).toBe(2);
    worker.crash();

    const loadRes = await loadPromise;
    const nciRes = await nciPromise;
    expect(loadRes.inlineRecord).toBe(fakeRecord);
    expect(loadRes.table).toBe(fakeRecord.table);
    expect(loadRes.valenceHints.get('k1')?.charge).toBe(-1);
    expect(nciRes).toEqual([]);
    expect(worker.terminated).toBe(true);
    expect(client.pendingCount()).toBe(0);

    // Subsequent call must NOT respawn a worker (factory still called once).
    await client.load('obj2', 'pdb', SMALL_PDB, 's');
    expect(factory).toHaveBeenCalledTimes(1);
    expect(client.canUseWorker()).toBe(false);
  });

  it('falls back inline on postMessage throw and on mismatched/malformed replies', async () => {
    const inlineValence = new Map<string, AtomValenceHint>([['k1', { implicitH: 0, charge: 0, idealGeometry: 'linear' }]]);
    const makeCore = () => ({
      loadHeadlessStructure: vi.fn(async (objectId: string) => ({ objectId, valenceHints: inlineValence }) as unknown as HeadlessLoadedStructure),
      computeHeadlessInteractions: vi.fn(async () => []),
    });

    const thrower = new MockWorker();
    thrower.throwOnPost = true;
    const client1 = new HeadlessComputeClient({ workerFactory: () => thrower, coreLoader: async () => makeCore() });
    const res1 = await client1.load('o1', 'pdb', SMALL_PDB, 's');
    expect(res1.objectId).toBe('o1');
    expect(res1.inlineRecord).toBeDefined();
    expect(thrower.terminated).toBe(true);

    const mismatch = new MockWorker();
    const client2 = new HeadlessComputeClient({ workerFactory: () => mismatch, coreLoader: async () => makeCore() });
    const p = client2.interactions(
      [{ objectId: 'o2', format: 'pdb', sourceText: SMALL_PDB, signature: 's' }],
      new Map(),
      4,
    );
    const reqId = mismatch.posted[0]!.id;
    // Reply claims kind 'load' for an interactions request -> malformed/mismatched.
    mismatch.reply({
      type: 'headless-response',
      id: reqId,
      ok: true,
      kind: 'load',
      result: { objectId: 'o2', valenceHints: inlineValence },
    });
    await expect(p).resolves.toEqual([]);
    expect(mismatch.terminated).toBe(true);
    expect(client2.canUseWorker()).toBe(false);
  });

  it('handles worker timeout via inline fallback, and never times out already-settled/aborted requests', async () => {
    vi.useFakeTimers();
    const worker = new MockWorker();
    const coreLoader = vi.fn(async () => ({
      loadHeadlessStructure: vi.fn(async (objectId: string) => ({ objectId, valenceHints: new Map() }) as unknown as HeadlessLoadedStructure),
      computeHeadlessInteractions: vi.fn(async () => []),
    }));
    const client = new HeadlessComputeClient({ workerFactory: () => worker, timeoutMs: 1000, coreLoader });

    const hanging = client.load('hang', 'pdb', SMALL_PDB, 's');
    const settled = client.load('ok', 'pdb', SMALL_PDB, 's');

    // Settle one immediately; abort the third via signal.
    const controller = new AbortController();
    const abortable = client.load('abort', 'pdb', SMALL_PDB, 's', { signal: controller.signal });
    worker.reply({
      type: 'headless-response',
      id: worker.posted[1]!.id,
      ok: true,
      kind: 'load',
      result: { objectId: 'ok', valenceHints: new Map() },
    });
    controller.abort();
    await expect(abortable).rejects.toMatchObject({ name: 'AbortError' });

    await vi.advanceTimersByTimeAsync(1001);
    const res = await hanging;
    expect(res.objectId).toBe('hang');
    expect(res.inlineRecord).toBeDefined();
    expect((await settled).objectId).toBe('ok');
    expect(worker.terminated).toBe(true);
    expect(client.pendingCount()).toBe(0);
    vi.useRealTimers();
  });

  it('cancels a timeout timer on abort so no late inline fallback runs', async () => {
    vi.useFakeTimers();
    const worker = new MockWorker();
    const coreLoader = vi.fn(async () => ({
      loadHeadlessStructure: vi.fn(async () => ({}) as HeadlessLoadedStructure),
      computeHeadlessInteractions: vi.fn(async () => []),
    }));
    const client = new HeadlessComputeClient({ workerFactory: () => worker, timeoutMs: 1000, coreLoader });
    const controller = new AbortController();
    const p = client.load('x', 'pdb', SMALL_PDB, 's', { signal: controller.signal });
    controller.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(worker.terminated).toBe(false);
    expect(coreLoader).not.toHaveBeenCalled();
    expect(client.pendingCount()).toBe(0);
    vi.useRealTimers();
  });

  it('runs inline when no Worker is available or workerFactory throws, and setWorkerForTests toggles modes', async () => {
    const coreLoader = vi.fn(async () => ({
      loadHeadlessStructure: vi.fn(async (objectId: string) => ({ objectId, valenceHints: new Map() }) as unknown as HeadlessLoadedStructure),
      computeHeadlessInteractions: vi.fn(async () => []),
    }));
    const factory = vi.fn(() => { throw new Error('Worker constructor blocked'); });
    const client = new HeadlessComputeClient({ workerFactory: factory, coreLoader });
    expect(client.canUseWorker()).toBe(false);
    const res = await client.load('inline1', 'pdb', SMALL_PDB, 's');
    expect(res.inlineRecord).toBeDefined();

    // setWorkerForTests(null) forces inline even with a working factory; setWorkerForTests() restores lazy default.
    const worker = new MockWorker();
    const client2 = new HeadlessComputeClient({ workerFactory: () => worker, coreLoader });
    client2.setWorkerForTests(null);
    expect(client2.canUseWorker()).toBe(false);
    const r2 = await client2.load('inline2', 'pdb', SMALL_PDB, 's');
    expect(r2.inlineRecord).toBeDefined();
    client2.setWorkerForTests(worker);
    expect(client2.canUseWorker()).toBe(true);
    client2.setWorkerForTests(undefined);
    client2.dispose();
  });
});

/**
 * Loopback `Worker` bridge running the real `createHeadlessWorkerTaskRunner` on
 * microtasks with `structuredClone` on every hop — verifies end-to-end session
 * scheduling and structured-clone safety of payloads.
 */
function createLoopbackWorker(runner = createHeadlessWorkerTaskRunner()): HeadlessWorkerLike & { workerMessages: unknown[] } {
  const workerMessages: unknown[] = [];
  let alive = true;
  const bridge: HeadlessWorkerLike & { workerMessages: unknown[] } = {
    onmessage: null,
    onerror: null,
    workerMessages,
    postMessage(message: unknown) {
      if (!alive) throw new Error('worker terminated');
      const cloned = structuredClone(message) as HeadlessWorkerRequest;
      workerMessages.push(cloned);
      setTimeout(() => {
        if (!alive) return;
        runner.handle(cloned, (response) => {
          if (!alive) return;
          const out = structuredClone(response);
          queueMicrotask(() => bridge.onmessage?.({ data: out }));
        });
      }, 0);
    },
    terminate() {
      alive = false;
    },
  };
  return bridge;
}

describe('StudioSession headless worker integration (loopback real compute)', () => {
  it('produces identical interactions and h_add results with worker vs forced-inline client', async () => {
    const runForMode = async (useWorker: boolean) => {
      const loopback = createLoopbackWorker();
      if (useWorker) {
        headlessComputeClient.setWorkerForTests(loopback);
      } else {
        headlessComputeClient.setWorkerForTests(null);
      }
      try {
        const session = new StudioSession();
        const opened = await session.openPdbText(HSG_PDB_NO_SS, 'hsg');
        expect(opened.status).toBe('ok');
        const nciOutcome = await session.executeCommand('interactions resn MK1, 5');
        expect(nciOutcome.status).toBe('ok');
        const domain = (session as unknown as { domain: DomainState }).domain;
        const result = domain.results.at(-1)!;
        const interactionSummary = result.rows.map((row) => ({
          cells: Object.entries(row.values).filter(([k]) => k !== 'id' && k !== 'result_id').sort(),
        }));

        // h_add on the full polymer uses computeValenceHints through session headless path.
        const hOutcome = await session.executeCommand('h_add');
        expect(hOutcome.status).toBe('ok');
        const atomSummary = domain.objects.flatMap((obj) =>
          obj.atoms.map((a) => `${a.key}:${a.elem}:${a.x.toFixed(3)},${a.y.toFixed(3)},${a.z.toFixed(3)}`),
        );
        return {
          interactionSummary,
          atomSummary,
          workerMessages: loopback.workerMessages.map((m) => (m as HeadlessWorkerRequest).type),
          messageCount: loopback.workerMessages.length,
        };
      } finally {
        headlessComputeClient.setWorkerForTests(undefined);
      }
    };

    const inline = await runForMode(false);
    const viaWorker = await runForMode(true);

    expect(viaWorker.interactionSummary).toHaveLength(inline.interactionSummary.length);
    expect(viaWorker.interactionSummary.length).toBeGreaterThan(0);
    expect(viaWorker.interactionSummary).toEqual(inline.interactionSummary);
    expect(viaWorker.atomSummary).toEqual(inline.atomSummary);
    expect(viaWorker.workerMessages).toContain('headless-interactions');
    expect(viaWorker.workerMessages).toContain('headless-load');
    expect(inline.messageCount).toBe(0); // forced-inline never posted to worker
  }, 60_000);
});
