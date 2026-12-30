import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HeadlessComputeClient,
  headlessComputeClient,
  type HeadlessComputeObjectInput,
  type HeadlessWorkerLike,
} from '@/engine/headlessComputeClient';
import { createHeadlessWorkerTaskRunner } from '@/engine/headlessWorkerTasks';
import {
  HEADLESS_ATOM_CACHE_MISS_ERROR_NAME,
  type HeadlessComputeAtom,
  type HeadlessTaskPriority,
  type HeadlessWorkerRequest,
  type HeadlessWorkerResponse,
} from '@/engine/headlessComputeProtocol';
import { shrakeRupleyAreas } from '@/tools/colorThemes';
import { analyzePocket, type PocketOptions } from '@/tools/pocket';
import { StudioSession } from '@/stores/session';
import type { DomainState } from '@/domain/state';

function mkComputeAtom(
  key: string,
  x: number,
  y: number,
  z: number,
  overrides: Partial<HeadlessComputeAtom> = {},
): HeadlessComputeAtom {
  const [chain = 'A', resi = '1', resn = 'ALA'] = key.split(':');
  return {
    key,
    x,
    y,
    z,
    elem: (key.split(':')[3] ?? 'C')[0]!,
    chain,
    resi,
    resn,
    residueKey: `${chain}:${resi}`,
    isHydrogen: (key.split(':')[3] ?? 'C').startsWith('H'),
    isPolymer: true,
    ...overrides,
  };
}

function makeClusterAtoms(prefix: string, offsetX: number, count = 120): HeadlessComputeAtom[] {
  const out: HeadlessComputeAtom[] = [];
  let s = 12345;
  for (let i = 0; i < count; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const x = offsetX + ((s % 2000) / 100) - 10;
    s = (s * 1664525 + 1013904223) >>> 0;
    const y = ((s % 2000) / 100) - 10;
    s = (s * 1664525 + 1013904223) >>> 0;
    const z = ((s % 2000) / 100) - 10;
    const isH = i % 4 === 3;
    const elem = isH ? 'H' : i % 3 === 0 ? 'O' : i % 3 === 1 ? 'N' : 'C';
    const chain = i % 2 === 0 ? 'A' : 'B';
    const resi = String(Math.floor(i / 8) + 1);
    const resn = i % 10 < 8 ? 'ALA' : 'LIG';
    out.push(
      mkComputeAtom(`${prefix}:${chain}:${resi}:${resn}:${elem}${i}`, x, y, z, {
        elem,
        chain,
        resi,
        resn,
        residueKey: `${chain}:${resi}`,
        isHydrogen: isH,
        isPolymer: resn === 'ALA',
      }),
    );
  }
  return out;
}

function flushMacrotask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function selectionPairs(map: ReadonlyMap<string, ReadonlySet<string>>): Array<[string, string[]]> {
  return [...map.entries()]
    .map(([id, keys]): [string, string[]] => [id, [...keys].sort()])
    .sort((a, b) => a[0].localeCompare(b[0]));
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
    this.posted.push(structuredClone(message) as HeadlessWorkerRequest);
  }

  terminate(): void {
    this.terminated = true;
  }

  reply(response: HeadlessWorkerResponse): void {
    this.onmessage?.({ data: response });
  }

  crash(): void {
    this.onerror?.(new Error('worker crashed'));
  }
}

describe('headless worker stage-3 scheduling (priority, concurrency, dedupe, cancel)', () => {
  it('orders queued tasks by high > normal > low priority with FIFO within a priority', async () => {
    const started: string[] = [];
    const replies: HeadlessWorkerResponse[] = [];
    let releaseBlocker!: () => void;
    const blockerGate = new Promise<void>((r) => {
      releaseBlocker = r;
    });
    const runner = createHeadlessWorkerTaskRunner({
      maxConcurrency: 1,
      computeSasa: async (_atoms, _probe, targetKeys) => {
        const label = [...targetKeys][0]!;
        started.push(label);
        if (label === 'blocker') await blockerGate;
        return new Map([[label, 1]]);
      },
    });
    const atoms = [mkComputeAtom('A:1:ALA:C', 0, 0, 0)];
    const submit = (id: number, label: string, priority?: HeadlessTaskPriority) =>
      runner.handle(
        {
          type: 'headless-sasa',
          id,
          objects: [{ objectId: 'o', name: 'o', signature: 's', atoms }],
          targets: [['o', [label]]],
          probeRadius: 1.4,
          ...(priority ? { priority } : {}),
        },
        (r) => replies.push(r),
      );

    submit(1, 'blocker', 'high');
    submit(2, 'low1', 'low');
    submit(3, 'normal1', 'normal');
    submit(4, 'high1', 'high');
    submit(5, 'low2', 'low');
    submit(6, 'high2', 'high');
    submit(7, 'normal2'); // omitted priority defaults to 'normal'

    expect(started).toEqual(['blocker']);
    releaseBlocker();
    await vi.waitFor(() => expect(replies).toHaveLength(7));
    expect(started).toEqual([
      'blocker',
      'high1',
      'high2',
      'normal1',
      'normal2',
      'low1',
      'low2',
    ]);
  });

  it('never exceeds maxConcurrency running tasks at once', async () => {
    const gates: Array<() => void> = [];
    const replies: HeadlessWorkerResponse[] = [];
    let active = 0;
    let peak = 0;
    const runner = createHeadlessWorkerTaskRunner({
      maxConcurrency: 3,
      computeSasa: async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise<void>((r) => gates.push(r));
        active--;
        return new Map();
      },
    });
    const atoms = [mkComputeAtom('A:1:ALA:C', 0, 0, 0)];
    for (let i = 0; i < 8; i++) {
      runner.handle(
        {
          type: 'headless-sasa',
          id: i + 1,
          objects: [{ objectId: 'o', name: 'o', signature: 's', atoms }],
          targets: [['o', [`t${i}`]]],
          probeRadius: 1.4,
        },
        (r) => replies.push(r),
      );
    }
    expect(active).toBe(3);
    expect(gates).toHaveLength(3);

    for (let step = 0; step < 20 && replies.length < 8; step++) {
      const batch = gates.splice(0, gates.length);
      for (const release of batch) release();
      await flushMacrotask();
    }
    expect(replies).toHaveLength(8);
    expect(peak).toBe(3);
    expect(active).toBe(0);
  });

  it('deduplicates identical in-flight requests, replies per subscriber id, and avoids key/name collisions', async () => {
    const replies: HeadlessWorkerResponse[] = [];
    const computeCalls: Array<{ keys: string[] }> = [];
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => {
      releaseGate = r;
    });
    const runner = createHeadlessWorkerTaskRunner({
      maxConcurrency: 4,
      computeSasa: async (_atoms, _probe, targetKeys) => {
        computeCalls.push({ keys: [...targetKeys] });
        await gate;
        return new Map([...targetKeys].map((k) => [k, k.length]));
      },
    });
    const atoms = [
      mkComputeAtom('A:1:ALA:a,b', 0, 0, 0),
      mkComputeAtom('A:1:ALA:a', 1, 0, 0),
      mkComputeAtom('A:1:ALA:b', 2, 0, 0),
      mkComputeAtom('A:1:ALA:k1', 3, 0, 0),
    ];
    const base = {
      type: 'headless-sasa' as const,
      objects: [{ objectId: 'o', name: 'first', signature: 's', atoms }],
      probeRadius: 1.4,
    };
    runner.handle({ ...base, id: 1, targets: [['o', ['k1']]] }, (r) => replies.push(r));
    // Identical concurrent request joins task 1 (also boosts priority if still queued).
    runner.handle(
      { ...base, id: 2, priority: 'high', targets: [['o', ['k1']]] },
      (r) => replies.push(r),
    );
    // Same objectId/signature/targets but different `name` must not join pocket/dedupe blindly;
    // for SASA use delimiter-tricky target keys that joined with ',' would collide.
    runner.handle({ ...base, id: 3, targets: [['o', ['a,b']]] }, (r) => replies.push(r));
    runner.handle({ ...base, id: 4, targets: [['o', ['a', 'b']]] }, (r) => replies.push(r));

    expect(computeCalls).toHaveLength(3); // tasks for id 1+2, id 3, id 4
    releaseGate();
    await vi.waitFor(() => expect(replies).toHaveLength(4));
    expect(new Set(replies.map((r) => r.id))).toEqual(new Set([1, 2, 3, 4]));
    for (const r of replies) {
      expect(r.ok && r.kind === 'sasa').toBe(true);
      if (!r.ok || r.kind !== 'sasa') continue;
      const areas = new Map(r.result.areas).get('o')!;
      if (r.id === 1 || r.id === 2) expect([...areas.keys()]).toEqual(['k1']);
      if (r.id === 3) expect([...areas.keys()]).toEqual(['a,b']);
      if (r.id === 4) expect([...areas.keys()].sort()).toEqual(['a', 'b']);
    }
  });

  it('partial cancel keeps remaining subscribers; cancelling all subscribers stops cooperative compute and drops queued tasks', async () => {
    const replies: HeadlessWorkerResponse[] = [];
    const startedLabels: string[] = [];
    const iterationsByLabel = new Map<string, number>();
    let cooperativeCancelObserved = false;
    const runner = createHeadlessWorkerTaskRunner({
      maxConcurrency: 1,
      computeSasa: async (_atoms, _probe, targetKeys, isCancelled) => {
        const label = [...targetKeys][0]!;
        startedLabels.push(label);
        for (let i = 1; i <= 200; i++) {
          iterationsByLabel.set(label, i);
          if (isCancelled()) {
            cooperativeCancelObserved = true;
            return new Map();
          }
          await new Promise((r) => setTimeout(r, 1));
        }
        return new Map([[label, 1]]);
      },
    });
    const atoms = [mkComputeAtom('A:1:ALA:C', 0, 0, 0)];
    const send = (id: number, label: string, priority?: HeadlessTaskPriority) =>
      runner.handle(
        {
          type: 'headless-sasa',
          id,
          objects: [{ objectId: 'o', name: 'o', signature: 's', atoms }],
          targets: [['o', [label]]],
          probeRadius: 1.4,
          ...(priority ? { priority } : {}),
        },
        (r) => replies.push(r),
      );
    const cancel = (id: number, targetId: number) =>
      runner.handle({ type: 'headless-cancel', id, targetId }, () => {});

    // Task A (shared by subscribers 10 and 11): cancel only 10.
    send(10, 'shared-survivor');
    send(11, 'shared-survivor');
    cancel(100, 10);
    await vi.waitFor(() => expect(replies.map((r) => r.id)).toEqual([11]), { timeout: 5000 });
    expect(cooperativeCancelObserved).toBe(false);

    // Task B (shared by subscribers 20 and 21): cancel both while running -> cooperative stop.
    send(20, 'cancelled-running');
    send(21, 'cancelled-running');
    // Task C (id 30): still queued while B runs -> cancel before start removes it from the queue.
    send(30, 'cancelled-queued', 'low');
    cancel(101, 20);
    cancel(102, 21);
    cancel(103, 30);

    await vi.waitFor(() => expect(cooperativeCancelObserved).toBe(true), { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 40));
    expect(replies.map((r) => r.id)).toEqual([11]); // no replies for 10, 20, 21, 30
    expect(startedLabels).toEqual(['shared-survivor', 'cancelled-running']); // 'cancelled-queued' never started
    expect(iterationsByLabel.get('cancelled-running')!).toBeLessThan(50);
  });
});

describe('headless worker compute-atom cache and compute equivalence', () => {
  it('maintains bounded compute-atom LRU by signature and entry count, renames live, honors invalidate', async () => {
    const runner = createHeadlessWorkerTaskRunner({
      maxComputeObjectEntries: 2,
      computeSasa: async (atoms) => new Map(atoms.map((a) => [a.key, a.x])),
    });
    const run = (req: HeadlessWorkerRequest): Promise<HeadlessWorkerResponse> =>
      new Promise((resolve) => runner.handle(req, resolve));

    const atomsA1 = [mkComputeAtom('A:1:ALA:C1', 1, 0, 0), mkComputeAtom('A:1:ALA:H1', 5, 0, 0, { elem: 'H', isHydrogen: true })];
    const atomsB = [mkComputeAtom('B:1:ALA:C1', 2, 0, 0)];
    const atomsC = [mkComputeAtom('C:1:ALA:C1', 3, 0, 0)];

    const upload = (objectId: string, signature: string, atoms: HeadlessComputeAtom[], id = 1) =>
      run({
        type: 'headless-sasa',
        id,
        objects: [{ objectId, name: objectId, signature, atoms }],
        targets: [[objectId, atoms.map((a) => a.key)]],
        probeRadius: 1.4,
      });
    const cacheOnly = (objectId: string, signature: string, id = 1) =>
      run({
        type: 'headless-sasa',
        id,
        objects: [{ objectId, name: objectId, signature }],
        targets: [[objectId, ['A:1:ALA:C1', 'B:1:ALA:C1', 'C:1:ALA:C1']]],
        probeRadius: 1.4,
      });

    expect((await upload('a', '1', atomsA1)).ok).toBe(true);
    expect((await upload('b', '1', atomsB)).ok).toBe(true);
    expect((await cacheOnly('a', '1', 2)).ok).toBe(true); // touch 'a' -> 'b' is LRU oldest
    expect((await upload('c', '1', atomsC)).ok).toBe(true);
    expect(runner.cachedComputeObjectIds().sort()).toEqual(['a', 'c']);

    // 'b' was evicted -> cache-only request reports HeadlessAtomCacheMissError.
    const missB = await cacheOnly('b', '1', 3);
    expect(missB.ok).toBe(false);
    if (!missB.ok) expect(missB.error.name).toBe(HEADLESS_ATOM_CACHE_MISS_ERROR_NAME);

    // Signature mismatch on cache-only also reports cache miss (never stale atoms).
    const missSig = await cacheOnly('a', '2', 4);
    expect(missSig.ok).toBe(false);
    if (!missSig.ok) expect(missSig.error.name).toBe(HEADLESS_ATOM_CACHE_MISS_ERROR_NAME);

    // Rename with same signature: cached atoms reused, current spec.name wins in pocket warnings.
    const renamedPocket = await run({
      type: 'headless-pocket',
      id: 5,
      objects: [{ objectId: 'a', name: 'renamed-a', signature: '1' }],
      reference: [['a', ['A:1:ALA:H1']]],
      cutoff: 4,
      heavyOnly: true,
      byres: true,
      scope: 'reference-objects',
    });
    expect(renamedPocket.ok && renamedPocket.kind === 'pocket').toBe(true);
    if (renamedPocket.ok && renamedPocket.kind === 'pocket') {
      expect(renamedPocket.result.analysis.rows.length).toBeGreaterThan(0);
      expect(renamedPocket.result.analysis.rows.every((r) => r.objectName === 'renamed-a')).toBe(true);
    }
    // Make sure cache-only SASA for 'a' also works and reads cached coordinates.
    const hitA = await cacheOnly('a', '1', 6);
    expect(hitA.ok).toBe(true);

    // Re-upload 'a' with new signature '2' and different coordinates replaces cached entry.
    const atomsA2 = [mkComputeAtom('A:1:ALA:C1', 99, 0, 0)];
    expect((await upload('a', '2', atomsA2)).ok).toBe(true);
    const hitA2 = await cacheOnly('a', '2', 7);
    expect(hitA2.ok && hitA2.kind === 'sasa').toBe(true);
    if (hitA2.ok && hitA2.kind === 'sasa') {
      expect(new Map(hitA2.result.areas[0]![1]).get('A:1:ALA:C1')).toBe(99);
    }
    expect((await cacheOnly('a', '1', 8)).ok).toBe(false);

    // Per-object and global invalidation clear computeAtomCache.
    runner.handle({ type: 'headless-invalidate', id: 9, objectId: 'c' }, () => {});
    expect(runner.cachedComputeObjectIds()).toEqual(['a']);
    runner.handle({ type: 'headless-invalidate', id: 10 }, () => {});
    expect(runner.cachedComputeObjectIds()).toEqual([]);
  });

  it('evicts compute-atom entries when over byte budget', async () => {
    const runner = createHeadlessWorkerTaskRunner({
      maxComputeObjectEntries: 10,
      maxComputeObjectBytes: 150_000,
      computeSasa: async () => new Map(),
    });
    const big = makeClusterAtoms('x', 0, 200); // 200 * 448 = 89,600 B per object
    const send = (objectId: string) =>
      new Promise<HeadlessWorkerResponse>((resolve) =>
        runner.handle(
          {
            type: 'headless-sasa',
            id: objectId === 'x' ? 1 : 2,
            objects: [{ objectId, name: objectId, signature: 's', atoms: big.map((a) => ({ ...a })) }],
            targets: [[objectId, []]],
            probeRadius: 1.4,
          },
          resolve,
        ),
      );
    await send('x');
    await send('y');
    expect(runner.cachedComputeObjectIds()).toEqual(['y']);
  });

  it('produces bit-identical SASA and identical pocket analyses to synchronous pure functions', async () => {
    const atomsA = makeClusterAtoms('o1', 0, 160);
    const atomsB = makeClusterAtoms('o2', 2.5, 140);
    const objects = [
      { id: 'o1', name: 'obj-one', atoms: atomsA },
      { id: 'o2', name: 'obj-two', atoms: atomsB },
    ];
    const runner = createHeadlessWorkerTaskRunner({ yieldEvery: 16 });
    const sasaReply = await new Promise<HeadlessWorkerResponse>((resolve) =>
      runner.handle(
        {
          type: 'headless-sasa',
          id: 1,
          objects: [
            { objectId: 'o1', name: 'obj-one', signature: 's1', atoms: atomsA },
            { objectId: 'o2', name: 'obj-two', signature: 's1', atoms: atomsB },
          ],
          targets: [
            ['o1', atomsA.filter((_, i) => i % 2 === 0).map((a) => a.key)],
            ['o2', atomsB.map((a) => a.key)],
          ],
          probeRadius: 1.4,
        },
        resolve,
      ),
    );
    expect(sasaReply.ok && sasaReply.kind === 'sasa').toBe(true);
    if (sasaReply.ok && sasaReply.kind === 'sasa') {
      const byId = new Map(sasaReply.result.areas);
      const keysA = new Set(atomsA.filter((_, i) => i % 2 === 0).map((a) => a.key));
      const expectedA = shrakeRupleyAreas(atomsA, 1.4, keysA);
      const expectedB = shrakeRupleyAreas(atomsB, 1.4);
      expect(byId.get('o1')!.size).toBe(keysA.size);
      for (const [k, v] of expectedA) expect(Object.is(byId.get('o1')!.get(k), v)).toBe(true);
      for (const [k, v] of expectedB) expect(Object.is(byId.get('o2')!.get(k), v)).toBe(true);
    }

    const refMap = new Map([
      ['o1', new Set(atomsA.filter((a) => a.resn === 'LIG' && !a.isHydrogen).map((a) => a.key))],
    ]);
    for (const scope of ['reference-objects', 'all-objects'] as const) {
      for (const byres of [true, false]) {
        const opts: PocketOptions = { cutoff: 4.5, heavyOnly: true, byres, scope };
        const pocketReply = await new Promise<HeadlessWorkerResponse>((resolve) =>
          runner.handle(
            {
              type: 'headless-pocket',
              id: 2,
              objects: [
                { objectId: 'o1', name: 'obj-one', signature: 's1' }, // cache-only hit from prior upload
                { objectId: 'o2', name: 'obj-two', signature: 's1' },
              ],
              reference: [...refMap].map(([id, keys]): [string, string[]] => [id, [...keys]]),
              cutoff: opts.cutoff,
              heavyOnly: opts.heavyOnly,
              byres: opts.byres,
              scope: opts.scope,
            },
            resolve,
          ),
        );
        expect(pocketReply.ok && pocketReply.kind === 'pocket').toBe(true);
        if (pocketReply.ok && pocketReply.kind === 'pocket') {
          expect(pocketReply.result.analysis).toEqual(analyzePocket(objects, refMap, opts));
        }
      }
    }
  });
});

describe('HeadlessComputeClient SASA/pocket upload, cache-miss retry, inline fallback, abort', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function setupClient(extra: { timeoutMs?: number } = {}) {
    const worker = new MockWorker();
    const coreLoader = vi.fn(async () => {
      throw new Error('coreLoader must not be called for SASA/pocket fallback');
    });
    const client = new HeadlessComputeClient({
      workerFactory: () => worker,
      coreLoader: coreLoader as unknown as () => Promise<never>,
      ...extra,
    });
    return { client, worker, coreLoader };
  }

  function makeItems(atoms: HeadlessComputeAtom[], signature = 'sig-1') {
    const loadAtoms = vi.fn(() => atoms.map((a) => ({ ...a })));
    const items: HeadlessComputeObjectInput[] = [
      { objectId: 'o1', name: 'obj1', signature, loadAtoms },
    ];
    return { items, loadAtoms };
  }

  it('uploads atoms once per signature, reuses across sasa/pocket, and re-uploads on signature change/invalidate', async () => {
    const { client, worker, coreLoader } = setupClient();
    const atoms = makeClusterAtoms('o', 0, 40);
    const { items, loadAtoms } = makeItems(atoms);
    const targets = new Map([['o1', new Set([atoms[0]!.key])]]);
    const reference = new Map([['o1', new Set([atoms[1]!.key])]]);

    const p1 = client.sasa(items, targets, 1.4);
    const req1 = worker.posted[0]!;
    expect(req1.type).toBe('headless-sasa');
    if (req1.type === 'headless-sasa') {
      expect(req1.priority).toBe('high');
      expect(req1.objects[0]!.atoms).toHaveLength(atoms.length);
    }
    const areas1 = new Map([['k0', 12.25]]);
    worker.reply({ type: 'headless-response', id: req1.id, ok: true, kind: 'sasa', result: { areas: [['o1', areas1]] } });
    expect((await p1).get('o1')).toEqual(areas1);
    expect(loadAtoms).toHaveBeenCalledTimes(1);

    // Pocket right after SASA with same signature omits atoms (shared worker atom cache).
    const pocketOpts: PocketOptions = { cutoff: 4, heavyOnly: true, byres: true };
    const p2 = client.pocket(items, reference, pocketOpts);
    const req2 = worker.posted[1]!;
    expect(req2.type).toBe('headless-pocket');
    if (req2.type === 'headless-pocket') {
      expect(req2.objects[0]!.atoms).toBeUndefined();
      expect(req2.priority).toBe('high');
    }
    const analysisStub = {
      rows: [],
      pocket: new Map(),
      warnings: [],
      referenceCount: 1,
      searchedObjectIds: ['o1'],
    };
    worker.reply({
      type: 'headless-response',
      id: req2.id,
      ok: true,
      kind: 'pocket',
      result: { analysis: analysisStub },
    });
    expect(await p2).toEqual(analysisStub);
    expect(loadAtoms).toHaveBeenCalledTimes(1);

    // Signature change re-uploads atoms.
    const changed = makeItems(atoms, 'sig-2');
    const p3 = client.sasa(changed.items, targets, 1.4);
    const req3 = worker.posted[2]!;
    if (req3.type === 'headless-sasa') expect(req3.objects[0]!.atoms).toHaveLength(atoms.length);
    worker.reply({
      type: 'headless-response',
      id: req3.id,
      ok: true,
      kind: 'sasa',
      result: { areas: [['o1', new Map()]] },
    });
    await p3;

    // invalidate(objectId) clears known signature so next call uploads again.
    client.invalidate('o1');
    expect(worker.posted.at(-1)).toMatchObject({ type: 'headless-invalidate', objectId: 'o1' });
    const p4 = client.pocket(changed.items, reference, pocketOpts);
    const req4 = worker.posted.at(-1)!;
    if (req4.type === 'headless-pocket') expect(req4.objects[0]!.atoms).toHaveLength(atoms.length);
    worker.reply({
      type: 'headless-response',
      id: req4.id,
      ok: true,
      kind: 'pocket',
      result: { analysis: analysisStub },
    });
    await p4;

    // load() caching a Mol* structure does NOT mark compute atoms as cached.
    const loadPromise = client.load('o-load', 'pdb', 'ATOM\nEND', 'load-sig');
    const loadReq = worker.posted.at(-1)!;
    worker.reply({
      type: 'headless-response',
      id: loadReq.id,
      ok: true,
      kind: 'load',
      result: { objectId: 'o-load', valenceHints: new Map() },
    });
    await loadPromise;
    const loadOnlyItems: HeadlessComputeObjectInput[] = [
      { objectId: 'o-load', name: 'o-load', signature: 'load-sig', loadAtoms: () => atoms.map((a) => ({ ...a })) },
    ];
    const p5 = client.sasa(loadOnlyItems, new Map([['o-load', targets.get('o1')!]]), 1.4);
    const req5 = worker.posted.at(-1)!;
    if (req5.type === 'headless-sasa') expect(req5.objects[0]!.atoms).toHaveLength(atoms.length);
    worker.reply({
      type: 'headless-response',
      id: req5.id,
      ok: true,
      kind: 'sasa',
      result: { areas: [['o-load', new Map()]] },
    });
    await p5;
    expect(coreLoader).not.toHaveBeenCalled();
    client.dispose();
  });

  it('retries cache-miss exactly once with same request id, full atoms, no worker restart and no coreLoader', async () => {
    for (const mode of ['sasa', 'pocket'] as const) {
      const { client, worker, coreLoader } = setupClient();
      const atoms = makeClusterAtoms('o', 0, 40);
      const { items, loadAtoms } = makeItems(atoms);
      const targets = new Map([['o1', new Set([atoms[0]!.key])]]);
      const pocketOpts: PocketOptions = { cutoff: 4, heavyOnly: true, byres: true, scope: 'all-objects' };

      const call = () =>
        mode === 'sasa'
          ? client.sasa(items, targets, 1.4)
          : client.pocket(items, new Map([['o1', new Set([atoms[1]!.key])]]), pocketOpts);

      // Warm-up: upload once so subsequent calls are cache-only.
      const warm = call();
      const warmReq = worker.posted.at(-1)!;
      if (mode === 'sasa') {
        worker.reply({
          type: 'headless-response',
          id: warmReq.id,
          ok: true,
          kind: 'sasa',
          result: { areas: [['o1', new Map()]] },
        });
      } else {
        worker.reply({
          type: 'headless-response',
          id: warmReq.id,
          ok: true,
          kind: 'pocket',
          result: { analysis: { rows: [], pocket: new Map(), warnings: [], referenceCount: 1, searchedObjectIds: ['o1'] } },
        });
      }
      await warm;
      expect(loadAtoms).toHaveBeenCalledTimes(1);

      // Cache-only request hits a worker-side LRU eviction -> cache miss.
      const pending = call();
      const missReq = worker.posted.at(-1)!;
      if (mode === 'sasa') {
        if (missReq.type === 'headless-sasa') expect(missReq.objects[0]!.atoms).toBeUndefined();
        worker.reply({
          type: 'headless-response',
          id: missReq.id,
          ok: false,
          error: { name: HEADLESS_ATOM_CACHE_MISS_ERROR_NAME, message: 'evicted' },
        });
      } else {
        if (missReq.type === 'headless-pocket') expect(missReq.objects[0]!.atoms).toBeUndefined();
        worker.reply({
          type: 'headless-response',
          id: missReq.id,
          ok: false,
          error: { name: HEADLESS_ATOM_CACHE_MISS_ERROR_NAME, message: 'evicted' },
        });
      }

      // Retry posted with the SAME id and full atoms reloaded via loadAtoms.
      expect(client.pendingCount()).toBe(1);
      expect(worker.terminated).toBe(false);
      const retryReq = worker.posted.at(-1)!;
      expect(retryReq.id).toBe(missReq.id);
      expect(retryReq.type).toBe(mode === 'sasa' ? 'headless-sasa' : 'headless-pocket');
      if (retryReq.type === 'headless-sasa' || retryReq.type === 'headless-pocket') {
        expect(retryReq.objects[0]!.atoms).toHaveLength(atoms.length);
      }
      expect(loadAtoms).toHaveBeenCalledTimes(2);

      const okReply: HeadlessWorkerResponse =
        mode === 'sasa'
          ? {
              type: 'headless-response',
              id: retryReq.id,
              ok: true,
              kind: 'sasa',
              result: { areas: [['o1', new Map([[atoms[0]!.key, 7.5]])]] },
            }
          : {
              type: 'headless-response',
              id: retryReq.id,
              ok: true,
              kind: 'pocket',
              result: {
                analysis: {
                  rows: [],
                  pocket: new Map<string, Set<string>>([['o1', new Set<string>(['x'])]]),
                  warnings: [],
                  referenceCount: 1,
                  searchedObjectIds: ['o1'],
                },
              },
            };
      worker.reply(okReply);
      const resolved = await pending;
      if (mode === 'sasa') expect((resolved as Map<string, Map<string, number>>).get('o1')?.get(atoms[0]!.key)).toBe(7.5);
      else expect((resolved as { referenceCount: number }).referenceCount).toBe(1);
      expect(client.pendingCount()).toBe(0);
      expect(coreLoader).not.toHaveBeenCalled();

      // A subsequent request gets ONE retry only: second consecutive cache miss rejects cleanly.
      const second = call();
      const secondMissReq = worker.posted.at(-1)!;
      expect(secondMissReq.id).not.toBe(retryReq.id);
      const postedBeforeMiss = worker.posted.length;
      worker.reply({
        type: 'headless-response',
        id: secondMissReq.id,
        ok: false,
        error: { name: HEADLESS_ATOM_CACHE_MISS_ERROR_NAME, message: 'miss 1' },
      });
      const secondRetryReq = worker.posted.at(-1)!;
      expect(worker.posted.length).toBe(postedBeforeMiss + 1);
      expect(secondRetryReq.id).toBe(secondMissReq.id);
      worker.reply({
        type: 'headless-response',
        id: secondRetryReq.id,
        ok: false,
        error: { name: HEADLESS_ATOM_CACHE_MISS_ERROR_NAME, message: 'miss 2' },
      });
      await expect(second).rejects.toMatchObject({ name: HEADLESS_ATOM_CACHE_MISS_ERROR_NAME, message: 'miss 2' });
      expect(worker.terminated).toBe(false);
      expect(client.canUseWorker()).toBe(true);
      expect(client.pendingCount()).toBe(0);
      expect(coreLoader).not.toHaveBeenCalled();
      client.dispose();
    }
  });

  it('non-cache-miss ok:false on SASA/pocket rejects without retry, restart or inline compute', async () => {
    const { client, worker, coreLoader } = setupClient();
    const atoms = makeClusterAtoms('o', 0, 20);
    const { items } = makeItems(atoms);
    const p = client.pocket(
      items,
      new Map([['o1', new Set(['x'])]]),
      { cutoff: 101, heavyOnly: true, byres: true },
    );
    const req = worker.posted[0]!;
    worker.reply({
      type: 'headless-response',
      id: req.id,
      ok: false,
      error: { name: 'Error', message: 'Pocket cutoff must be at most 100 Å (got 101).' },
    });
    await expect(p).rejects.toThrow('Pocket cutoff must be at most 100 Å');
    expect(worker.posted).toHaveLength(1);
    expect(worker.terminated).toBe(false);
    expect(client.canUseWorker()).toBe(true);
    expect(coreLoader).not.toHaveBeenCalled();
    client.dispose();
  });

  it('answers SASA and pocket inline (without coreLoader) on crash, postMessage throw, timeout and malformed reply', async () => {
    const atomsA = makeClusterAtoms('o1', 0, 60);
    const atomsB = makeClusterAtoms('o2', 1.5, 50);
    const items: HeadlessComputeObjectInput[] = [
      { objectId: 'o1', name: 'one', signature: 's', loadAtoms: () => atomsA.map((a) => ({ ...a })) },
      { objectId: 'o2', name: 'two', signature: 's', loadAtoms: () => atomsB.map((a) => ({ ...a })) },
    ];
    const targetKeys1 = new Set(atomsA.slice(0, 25).map((a) => a.key));
    const targetKeys2 = new Set(atomsB.map((a) => a.key));
    const targets = new Map([
      ['o1', targetKeys1],
      ['o2', targetKeys2],
    ]);
    const reference = new Map([['o1', new Set(atomsA.filter((a) => a.resn === 'LIG' && !a.isHydrogen).map((a) => a.key))]]);
    const pocketOpts: PocketOptions = { cutoff: 4, heavyOnly: true, byres: true, scope: 'all-objects' };

    const expectedAreas1 = shrakeRupleyAreas(atomsA, 1.4, targetKeys1);
    const expectedAreas2 = shrakeRupleyAreas(atomsB, 1.4, targetKeys2);
    const expectedPocket = analyzePocket(
      [
        { id: 'o1', name: 'one', atoms: atomsA },
        { id: 'o2', name: 'two', atoms: atomsB },
      ],
      reference,
      pocketOpts,
    );

    const assertSasaEqual = (actual: Map<string, Map<string, number>>) => {
      expect([...actual.keys()]).toEqual(['o1', 'o2']);
      for (const [k, v] of expectedAreas1) expect(Object.is(actual.get('o1')!.get(k), v)).toBe(true);
      for (const [k, v] of expectedAreas2) expect(Object.is(actual.get('o2')!.get(k), v)).toBe(true);
    };

    // 1) crash -> inline SASA
    {
      const { client, worker, coreLoader } = setupClient();
      const p = client.sasa(items, targets, 1.4);
      worker.crash();
      assertSasaEqual(await p);
      expect(worker.terminated).toBe(true);
      expect(coreLoader).not.toHaveBeenCalled();
      client.dispose();
    }

    // 2) postMessage throw -> inline pocket
    {
      const { client, worker, coreLoader } = setupClient();
      worker.throwOnPost = true;
      const p = client.pocket(items, reference, pocketOpts);
      expect(await p).toEqual(expectedPocket);
      expect(worker.terminated).toBe(true);
      expect(coreLoader).not.toHaveBeenCalled();
      client.dispose();
    }

    // 3) timeout -> inline SASA
    {
      const { client, worker, coreLoader } = setupClient({ timeoutMs: 40 });
      const res = await client.sasa(items, targets, 1.4);
      assertSasaEqual(res);
      expect(worker.terminated).toBe(true);
      expect(coreLoader).not.toHaveBeenCalled();
      client.dispose();
    }

    // 4) malformed reply -> inline pocket
    {
      const { client, worker, coreLoader } = setupClient();
      const p = client.pocket(items, reference, pocketOpts);
      const req = worker.posted[0]!;
      worker.reply({
        type: 'headless-response',
        id: req.id,
        ok: true,
        kind: 'sasa', // wrong kind for a pocket request
        result: { areas: [] },
      });
      expect(await p).toEqual(expectedPocket);
      expect(worker.terminated).toBe(true);
      expect(coreLoader).not.toHaveBeenCalled();
      client.dispose();
    }
  });

  it('abort on SASA/pocket posts headless-cancel and rejects AbortError; pre-aborted never posts', async () => {
    const { client, worker } = setupClient();
    const atoms = makeClusterAtoms('o', 0, 30);
    const { items } = makeItems(atoms);
    const targets = new Map([['o1', new Set(atoms.map((a) => a.key))]]);

    const pre = new AbortController();
    pre.abort();
    await expect(client.sasa(items, targets, 1.4, { signal: pre.signal })).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      client.pocket(items, targets, { cutoff: 4, heavyOnly: true, byres: true }, { signal: pre.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(worker.posted).toHaveLength(0);

    for (const mode of ['sasa', 'pocket'] as const) {
      const controller = new AbortController();
      const p =
        mode === 'sasa'
          ? client.sasa(items, targets, 1.4, { signal: controller.signal })
          : client.pocket(items, targets, { cutoff: 4, heavyOnly: true, byres: true }, { signal: controller.signal });
      const req = worker.posted.at(-1)!;
      const before = worker.posted.length;
      controller.abort();
      await expect(p).rejects.toMatchObject({ name: 'AbortError' });
      expect(worker.posted.length).toBe(before + 1);
      expect(worker.posted.at(-1)).toMatchObject({ type: 'headless-cancel', targetId: req.id });
      expect(client.pendingCount()).toBe(0);
      expect(worker.terminated).toBe(false);

      // Late worker reply after abort is ignored.
      worker.reply({
        type: 'headless-response',
        id: req.id,
        ok: true,
        kind: mode === 'sasa' ? 'sasa' : 'pocket',
        result: mode === 'sasa' ? { areas: [] } : { analysis: { rows: [], pocket: new Map(), warnings: [], referenceCount: 0, searchedObjectIds: [] } },
      } as HeadlessWorkerResponse);
      expect(client.pendingCount()).toBe(0);
    }
    client.dispose();
  });
});

/**
 * Loopback `Worker` bridge running the real `createHeadlessWorkerTaskRunner`
 * with `structuredClone` on both directions and macrotask delivery.
 */
function createLoopbackWorker(): HeadlessWorkerLike & { workerMessages: HeadlessWorkerRequest[] } {
  const runner = createHeadlessWorkerTaskRunner();
  const workerMessages: HeadlessWorkerRequest[] = [];
  let alive = true;
  const bridge: HeadlessWorkerLike & { workerMessages: HeadlessWorkerRequest[] } = {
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

const HSG_PDB = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');
const SMALL_PDB = [
  'ATOM      1  N   ALA A   1      11.104  13.207   9.996  1.00 20.00           N',
  'ATOM      2  CA  ALA A   1      12.560  13.130   9.900  1.00 20.00           C',
  'ATOM      3  C   ALA A   1      13.100  14.500  10.100  1.00 20.00           C',
  'ATOM      4  O   ALA A   1      12.400  15.500  10.400  1.00 20.00           O',
  'ATOM      5  N   LIG B  10      14.000  14.200  10.300  1.00 20.00           N',
  'ATOM      6  C1  LIG B  10      15.400  14.600  10.800  1.00 20.00           C',
  'END',
].join('\n');

describe('StudioSession SASA / pocket worker vs inline equivalence (loopback real compute)', () => {
  it('produces identical get_area and pocket outputs across scopes and omits cached atoms on repeat', async () => {
    const runMode = async (useWorker: boolean) => {
      const loopback = createLoopbackWorker();
      headlessComputeClient.setWorkerForTests(useWorker ? loopback : null);
      try {
        const session = new StudioSession();
        expect((await session.openPdbText(HSG_PDB, 'hsg')).status).toBe('ok');
        expect((await session.openPdbText(SMALL_PDB, 'fragA')).status).toBe('ok');
        expect((await session.openPdbText(SMALL_PDB, 'fragB')).status).toBe('ok');

        const getAreas: Array<{ message: string; warnings: string[] }> = [];
        for (const cmd of [
          'get_area resn MK1, solvent',
          'get_area resn MK1, molecular',
          'get_area resn ALA, solvent',
        ]) {
          const outcome = await session.executeCommand(cmd);
          expect(outcome.status).toBe('ok');
          getAreas.push({ message: outcome.message, warnings: outcome.warnings });
        }

        const pockets: Array<{
          message: string;
          warnings: string[];
          rows: unknown;
          resultWarnings: string[];
          overlayMembers: Array<[string, string[]]>;
          subtitle: string;
        }> = [];
        for (const cmd of [
          'pocket resn MK1, 4',
          'pocket resn MK1, 4, scope=all-objects',
          'pocket resn LIG, 5, scope=all-objects',
          'pocket resn ALA, 3, scope=all-objects',
        ]) {
          const outcome = await session.executeCommand(cmd);
          expect(outcome.status).toBe('ok');
          const domain = (session as unknown as { domain: DomainState }).domain;
          const result = domain.results.at(-1)!;
          const overlay = domain.overlays.at(-1)!;
          pockets.push({
            message: outcome.message,
            warnings: outcome.warnings,
            rows: result.rows.map((r) => ({
              values: r.values,
              members: selectionPairs(r.members),
              identity: r.identity,
            })),
            resultWarnings: result.warnings,
            overlayMembers: selectionPairs(overlay.members),
            subtitle: result.subtitle,
          });
        }

        return {
          getAreas,
          pockets,
          messages: loopback.workerMessages,
        };
      } finally {
        headlessComputeClient.setWorkerForTests(undefined);
      }
    };

    const inline = await runMode(false);
    const viaWorker = await runMode(true);

    expect(viaWorker.getAreas).toEqual(inline.getAreas);
    expect(viaWorker.pockets).toEqual(inline.pockets);
    expect(viaWorker.pockets[0]!.rows).not.toEqual([]);
    expect(inline.messages).toHaveLength(0);

    const workerTypes = viaWorker.messages.map((m) => m.type);
    expect(workerTypes.filter((t) => t === 'headless-sasa')).toHaveLength(3);
    expect(workerTypes.filter((t) => t === 'headless-pocket')).toHaveLength(4);

    const sasaReqs = viaWorker.messages.filter(
      (m): m is Extract<HeadlessWorkerRequest, { type: 'headless-sasa' }> => m.type === 'headless-sasa',
    );
    // First get_area uploads MK1's object atoms; second get_area on same object omits them.
    expect(sasaReqs[0]!.objects.every((o) => Array.isArray(o.atoms))).toBe(true);
    expect(sasaReqs[1]!.objects.every((o) => o.atoms === undefined)).toBe(true);
    // Third get_area selects ALA across all 3 objects: only the previously cached object omits atoms.
    expect(sasaReqs[2]!.objects.length).toBeGreaterThan(1);
    const cachedCount = sasaReqs[2]!.objects.filter((o) => o.atoms === undefined).length;
    const uploadedCount = sasaReqs[2]!.objects.filter((o) => Array.isArray(o.atoms)).length;
    expect(cachedCount).toBe(1);
    expect(uploadedCount).toBe(sasaReqs[2]!.objects.length - 1);
  }, 60_000);
});

