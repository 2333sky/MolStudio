import { describe, expect, it, vi } from 'vitest';
import {
  createHeadlessWorkerTaskRunner,
  estimateHeadlessLoadedBytes,
  type HeadlessWorkerTaskRunner,
} from '@/engine/headlessWorkerTasks';
import { loadHeadlessStructure } from '@/engine/molstarCore';
import type {
  HeadlessSourceSpec,
  HeadlessWorkerResponse,
} from '@/engine/headlessComputeProtocol';

// ---------------------------------------------------------------------------
// Worker cache byte-budget + LRU recency, invalidation, and failure cleanup.
// Small 4-atom PDBs padded with deterministic REMARK records control the exact
// source length (and therefore both pre-load and post-load byte estimates).
// ---------------------------------------------------------------------------

const SMALL_ATOM_LINES = [
  'ATOM      1  N   ALA A   1      11.104  13.207   9.996  1.00 20.00           N',
  'ATOM      2  CA  ALA A   1      12.560  13.130   9.900  1.00 20.00           C',
  'ATOM      3  C   ALA A   1      13.100  14.500  10.100  1.00 20.00           C',
  'ATOM      4  O   ALA A   1      12.400  15.500  10.400  1.00 20.00           O',
];

function makeSource(objectId: string, remarkLines: number, signature?: string): HeadlessSourceSpec {
  const remarks = Array.from(
    { length: remarkLines },
    (_, i) => `REMARK ${String(i).padStart(4, '0')} ${'x'.repeat(70)}`,
  );
  const sourceText = [...SMALL_ATOM_LINES, ...remarks, 'END'].join('\n') + '\n';
  return { objectId, format: 'pdb', sourceText, signature: signature ?? `sig:${objectId}:${sourceText.length}` };
}

let nextRequestId = 1;

function loadViaWorker(
  runner: HeadlessWorkerTaskRunner,
  source: HeadlessSourceSpec,
  includeTable = false,
): Promise<Extract<HeadlessWorkerResponse, { ok: true }>> {
  const id = nextRequestId++;
  return new Promise((resolve, reject) => {
    runner.handle({ type: 'headless-load', id, source, includeTable }, (res) => {
      if (res.type !== 'headless-response') {
        reject(new Error(`Unexpected response type ${res.type}`));
        return;
      }
      if (res.ok) resolve(res);
      else reject(Object.assign(new Error(res.error.message), { workerError: res.error }));
    });
  });
}

function loadSettled(
  runner: HeadlessWorkerTaskRunner,
  source: HeadlessSourceSpec,
): Promise<{ ok: boolean; message?: string }> {
  const id = nextRequestId++;
  return new Promise((resolve) => {
    runner.handle({ type: 'headless-load', id, source, includeTable: false }, (res) => {
      if (res.type === 'headless-response') {
        resolve(res.ok ? { ok: true } : { ok: false, message: res.error.message });
      }
    });
  });
}

describe('worker headless cache byte budget and LRU eviction', () => {
  it('estimateHeadlessLoadedBytes applies the documented per-atom / per-bond / base formula independent of source length', async () => {
    const src = makeSource('est', 0);
    const loaded = await loadHeadlessStructure('est', 'pdb', src.sourceText);
    const a = loaded.table.atoms.length;
    const b = loaded.table.bonds.length;
    expect(estimateHeadlessLoadedBytes(loaded, 1000)).toBe(a * 800 + b * 64 + 768 * 1024);
    expect(estimateHeadlessLoadedBytes(loaded, 10_000_000)).toBe(estimateHeadlessLoadedBytes(loaded, 1000));
  });

  it('evicts the least-recently-used entry when maxCacheEntries is exceeded and refreshes recency on hit', async () => {
    const runner = createHeadlessWorkerTaskRunner({ maxCacheEntries: 3, maxCacheBytes: 1_000_000_000 });

    const rA = await loadViaWorker(runner, makeSource('A', 0), true);
    expect(rA.kind).toBe('load');
    if (rA.kind === 'load') expect(rA.result.table?.atoms.length).toBe(4);
    await loadViaWorker(runner, makeSource('B', 0));
    await loadViaWorker(runner, makeSource('C', 0));
    expect(runner.cachedObjectIds()).toEqual(['A', 'B', 'C']);

    // Cache hit on A moves it to the most-recent position without duplicating it.
    await loadViaWorker(runner, makeSource('A', 0));
    expect(runner.cachedObjectIds()).toEqual(['B', 'C', 'A']);

    // Adding D evicts B (now oldest).
    await loadViaWorker(runner, makeSource('D', 0));
    expect(runner.cachedObjectIds()).toEqual(['C', 'A', 'D']);

    // Signature change replaces A's entry and moves it to the end without growing size.
    await loadViaWorker(runner, makeSource('A', 0, 'sig:replaced'));
    expect(runner.cachedObjectIds()).toEqual(['C', 'D', 'A']);
  });

  it('enforces maxCacheBytes by evicting oldest non-protected entries after re-touching', async () => {
    // Every source has the same source length so post-load and pre-load estimates
    // are identical across A, B, C, D. 2,000 REMARK lines make the pre-load
    // estimate comfortably exceed 2*post, so `maxCacheBytes = post + pre` keeps
    // two post-load entries and evicts the oldest when a third touches the cache.
    const a = makeSource('A', 2000);
    const b = makeSource('B', 2000);
    const c = makeSource('C', 2000);
    const d = makeSource('D', 2000);
    const probe = await loadHeadlessStructure('probe', 'pdb', a.sourceText);
    const post = estimateHeadlessLoadedBytes(probe, a.sourceText.length);
    const pre = a.sourceText.length * 12 + 64 * 1024;
    const maxCacheBytes = post + pre;
    expect(pre).toBeGreaterThan(2 * post);
    expect(2 * post).toBeLessThan(maxCacheBytes);

    const runner = createHeadlessWorkerTaskRunner({ maxCacheEntries: 50, maxCacheBytes });
    await loadViaWorker(runner, a);
    await loadViaWorker(runner, b);
    expect(runner.cachedObjectIds()).toEqual(['A', 'B']);

    // Loading C pushes total estimate over budget -> evicts oldest (A), keeps B and C.
    await loadViaWorker(runner, c);
    expect(runner.cachedObjectIds()).toEqual(['B', 'C']);

    // Re-touch B so recency order is [C, B]; loading D must now evict C, not B.
    await loadViaWorker(runner, b);
    expect(runner.cachedObjectIds()).toEqual(['C', 'B']);
    await loadViaWorker(runner, d);
    expect(runner.cachedObjectIds()).toEqual(['B', 'D']);
  });

  it('never evicts the protected or last remaining entry even when it alone exceeds the byte budget', async () => {
    const runner = createHeadlessWorkerTaskRunner({ maxCacheEntries: 10, maxCacheBytes: 1024 });
    const x = makeSource('X', 50);
    const y = makeSource('Y', 50);

    await loadViaWorker(runner, x);
    expect(runner.cachedObjectIds()).toEqual(['X']);

    await loadViaWorker(runner, y);
    expect(runner.cachedObjectIds()).toEqual(['Y']);
  });

  it('supports headless-invalidate (single object and all) and clearCache synchronously without replies', async () => {
    const runner = createHeadlessWorkerTaskRunner({ maxCacheEntries: 6 });
    const postSpy = vi.fn();
    await loadViaWorker(runner, makeSource('A', 0));
    await loadViaWorker(runner, makeSource('B', 0));
    expect(runner.cachedObjectIds()).toEqual(['A', 'B']);

    runner.handle({ type: 'headless-invalidate', id: 900, objectId: 'A' }, postSpy);
    expect(runner.cachedObjectIds()).toEqual(['B']);
    expect(postSpy).not.toHaveBeenCalled();

    await loadViaWorker(runner, makeSource('A', 0));
    runner.handle({ type: 'headless-invalidate', id: 901 }, postSpy);
    expect(runner.cachedObjectIds()).toEqual([]);
    expect(postSpy).not.toHaveBeenCalled();

    await loadViaWorker(runner, makeSource('A', 0));
    runner.clearCache();
    expect(runner.cachedObjectIds()).toEqual([]);
  });

  it('removes failed loads from cache and allows a later valid load of the same objectId', async () => {
    const runner = createHeadlessWorkerTaskRunner({ maxCacheEntries: 3 });
    await loadViaWorker(runner, makeSource('GOOD', 0));

    const bad = makeSource('BAD', 0);
    const failed = await loadSettled(runner, {
      ...bad,
      sourceText: 'REMARK intentionally contains no atoms\nEND\n',
      signature: 'bad-sig',
    });
    expect(failed.ok).toBe(false);
    expect(failed.message).toBeTruthy();
    expect(runner.cachedObjectIds()).toEqual(['GOOD']);

    // Retry with valid content and a fresh signature succeeds and is cached.
    await loadViaWorker(runner, makeSource('BAD', 0, 'good-sig'));
    expect(runner.cachedObjectIds()).toEqual(['GOOD', 'BAD']);
  });
});
