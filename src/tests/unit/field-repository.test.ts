import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const idb = vi.hoisted(() => ({
  es: new Map<string, any>(),
  mlp: new Map<string, any>(),
  loadEsImpl: null as null | ((key: string) => Promise<any>),
  loadMlpImpl: null as null | ((key: string) => Promise<any>),
  saveEsImpl: null as null | ((key: string, grid: any, meta?: any) => Promise<boolean>),
  saveMlpImpl: null as null | ((key: string, field: any) => Promise<boolean>),
}));

vi.mock('@/persistence/surfaceGrids', () => ({
  saveEsGridToCache: vi.fn(async (key: string, grid: any, meta?: any) => {
    if (idb.saveEsImpl) return idb.saveEsImpl(key, grid, meta);
    idb.es.set(key, {
      key,
      savedAt: '2026-01-01T00:00:00.000Z',
      meta,
      grid: { ...grid, values: new Float32Array(Array.from(grid.values)) },
    });
    return true;
  }),
  loadEsGridFromCache: vi.fn(async (key: string) => {
    if (idb.loadEsImpl) return idb.loadEsImpl(key);
    const e = idb.es.get(key);
    return e ? { ...e, grid: { ...e.grid, values: new Float32Array(e.grid.values) } } : null;
  }),
  saveMlpGridToCache: vi.fn(async (key: string, field: any) => {
    if (idb.saveMlpImpl) return idb.saveMlpImpl(key, field);
    idb.mlp.set(key, {
      key,
      savedAt: '2026-01-01T00:00:00.000Z',
      origin: [...field.origin],
      spacing: field.spacing,
      dimensions: [...field.dimensions],
      values: new Float32Array(field.values),
    });
    return true;
  }),
  loadMlpGridFromCache: vi.fn(async (key: string) => {
    if (idb.loadMlpImpl) return idb.loadMlpImpl(key);
    const e = idb.mlp.get(key);
    return e
      ? { ...e, origin: [...e.origin], dimensions: [...e.dimensions], values: new Float32Array(e.values) }
      : null;
  }),
  deleteEsGridFromCache: vi.fn(async (key: string) => idb.es.delete(key)),
  deleteMlpGridFromCache: vi.fn(async (key: string) => idb.mlp.delete(key)),
}));

import {
  clearMlpGrids,
  getMlpGrid,
  mlpGridStorageKey,
  pinMlpGrid,
  unpinMlpGrid,
  type MlpField,
} from '@/domain/mlpField';
import type { ElectrostaticGridV1 } from '@/domain/electrostatics';
import { getSurfaceGridCacheStatus, resetSurfaceGridStatusForTests } from '@/persistence/surfaceGridStatus';
import { saveEsGridToCache } from '@/persistence/surfaceGrids';
import {
  FieldRepository,
  LEGACY_ES_PIN_OWNER,
  LEGACY_MLP_PIN_OWNER,
  VIEW_SURFACE_OWNER,
  fieldRepository,
} from '@/graphics/fields/fieldRepository';
import { electrostaticGridStore, gridStorageKey } from '@/graphics/electrostatics/sampling';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeEsGrid(seed: number, dims: [number, number, number] = [4, 4, 4]): ElectrostaticGridV1 {
  const n = dims[0] * dims[1] * dims[2];
  const values = new Float32Array(n);
  for (let i = 0; i < n; i++) values[i] = seed * 10 + i * 0.01;
  return {
    formatVersion: 1,
    origin: [-4, -4, -4],
    spacing: [1, 1, 1],
    dimensions: dims,
    units: 'kT/e',
    values,
    structureFingerprint: `sha256:fp-${seed}`,
    prepParams: { ph: 7 },
    solver: { name: 'APBS', version: '3.5.0', parameters: { pdie: 2 } },
    createdAt: '2026-01-01T00:00:00.000Z',
    cacheKey: `es-cache-${seed}`,
  };
}

function makeMlpField(seed: number): MlpField {
  const values = new Float32Array(5 * 5 * 5);
  values.fill(seed);
  return {
    origin: [-5, -5, -5],
    spacing: 1,
    dimensions: [5, 5, 5],
    values,
  };
}

beforeEach(() => {
  idb.es.clear();
  idb.mlp.clear();
  idb.loadEsImpl = null;
  idb.loadMlpImpl = null;
  idb.saveEsImpl = null;
  idb.saveMlpImpl = null;
  vi.mocked(saveEsGridToCache).mockClear();
  fieldRepository.resetForTests();
  resetSurfaceGridStatusForTests();
});

afterEach(() => {
  fieldRepository.resetForTests();
  resetSurfaceGridStatusForTests();
});

describe('FieldRepository registration, metadata and validation', () => {
  it('validates ES and MLP grids, stores normalized metadata and exact byteLength formula', () => {
    const es = makeEsGrid(1, [3, 4, 5]);
    const esRes = fieldRepository.register({
      kind: 'es',
      grid: es,
      structureRevision: 12,
      targetFingerprint: 'target-fp-1',
    });
    expect(esRes.fieldKey).toBe(gridStorageKey(es));
    expect(esRes.fieldKey).toMatch(/^esg:/);
    expect(esRes.meta.kind).toBe('es');
    expect(esRes.meta.byteLength).toBe((es.values as Float32Array).byteLength);
    expect(esRes.meta.byteLength).toBe(3 * 4 * 5 * 4);
    expect(esRes.meta.dims).toEqual([3, 4, 5]);
    expect(esRes.meta.origin).toEqual([-4, -4, -4]);
    expect(esRes.meta.spacing).toEqual([1, 1, 1]);
    expect(esRes.meta.dtype).toBe('float32');
    expect(esRes.meta.structureRevision).toBe(12);
    expect(esRes.meta.targetFingerprint).toBe('target-fp-1');
    expect(esRes.meta.structureFingerprint).toBe('sha256:fp-1');

    const mlp = makeMlpField(2);
    const mlpRes = fieldRepository.register({ kind: 'mlp', field: mlp, structureRevision: 'rev-7' });
    expect(mlpRes.fieldKey).toBe(mlpGridStorageKey(mlp));
    expect(mlpRes.meta.byteLength).toBe(mlp.values.byteLength);
    expect(mlpRes.meta.dims).toEqual([5, 5, 5]);
    expect(mlpRes.meta.spacing).toEqual([1, 1, 1]);
    expect(mlpRes.meta.structureRevision).toBe('rev-7');
    expect(fieldRepository.getMeta(mlpRes.fieldKey)?.byteLength).toBe(5 * 5 * 5 * 4);

    expect(() =>
      fieldRepository.register({ kind: 'es', grid: { ...es, values: new Float32Array(3) } }),
    ).toThrow();
    expect(() =>
      fieldRepository.register({
        kind: 'es',
        grid: { ...es, values: new Float32Array(es.values.length).fill(Number.NaN) },
      }),
    ).toThrow();
    expect(() =>
      fieldRepository.register({ kind: 'mlp', field: { ...mlp, spacing: -1 } }),
    ).toThrow();
    expect(() =>
      fieldRepository.register({ kind: 'mlp', field: { ...mlp, values: new Float32Array(10) } }),
    ).toThrow();
    expect(fieldRepository.size).toBe(2); // invalid registrations never added
  });
});

describe('FieldRepository ownership lifecycle (AC: sharing, idempotency, last release)', () => {
  it('two consumers share a grid; releasing one does not affect the other; last release makes it evictable', () => {
    const es = makeEsGrid(3);
    const { fieldKey } = fieldRepository.register({ kind: 'es', grid: es });

    expect(fieldRepository.acquire(fieldKey, 'view:surface')).toBe(true);
    expect(fieldRepository.acquire(fieldKey, 'scene:scene-1')).toBe(true);
    // Duplicate acquire is idempotent per ownerId.
    fieldRepository.acquire(fieldKey, 'view:surface');
    expect(fieldRepository.getRefCount(fieldKey)).toBe(2);

    // Configure zero-byte budget: referenced grid must never be evicted.
    fieldRepository.configure({ maxBytes: 0, maxUnreferencedCount: 0 });
    expect(fieldRepository.has(fieldKey)).toBe(true);

    // Close consumer 1 -> consumer 2 unaffected.
    expect(fieldRepository.release(fieldKey, 'view:surface')).toBe(true);
    expect(fieldRepository.release(fieldKey, 'view:surface')).toBe(false); // idempotent no-op
    expect(fieldRepository.getRefCount(fieldKey)).toBe(1);
    expect(fieldRepository.isHeldBy(fieldKey, 'scene:scene-1')).toBe(true);
    expect(fieldRepository.has(fieldKey)).toBe(true);

    // Close last consumer -> unreferenced -> evicted under zero-byte budget.
    expect(fieldRepository.release(fieldKey, 'scene:scene-1')).toBe(true);
    expect(fieldRepository.getRefCount(fieldKey)).toBe(0);
    expect(fieldRepository.has(fieldKey)).toBe(false);
    expect(fieldRepository.getDebugCounters().evictions).toBe(1);
  });

  it('tracks refs by ownerId namespaces and releases all refs of a single owner without touching others', () => {
    const a = fieldRepository.register({ kind: 'es', grid: makeEsGrid(10) }).fieldKey;
    const b = fieldRepository.register({ kind: 'mlp', field: makeMlpField(11) }).fieldKey;

    fieldRepository.acquire(a, 'history:h1');
    fieldRepository.acquire(b, 'history:h1');
    fieldRepository.acquire(a, 'view:surface');
    fieldRepository.acquire(a, 'scene:s1');

    const c = fieldRepository.getDebugCounters();
    expect(c.refCountByOwner['history:h1']).toBe(2);
    expect(c.refCountByOwner['view:surface']).toBe(1);
    expect(c.refCountByOwner['scene:s1']).toBe(1);
    expect(c.totalRefCount).toBe(4);
    expect(c.referencedFieldCount).toBe(2);

    expect(fieldRepository.releaseOwner('history:h1')).toBe(2);
    expect(fieldRepository.getRefCount(a)).toBe(2);
    expect(fieldRepository.getRefCount(b)).toBe(0);
    expect(fieldRepository.releaseOwner('history:h1')).toBe(0); // idempotent

    // Legacy isActivePinned ignores history/scene owners only.
    expect(fieldRepository.isActivePinned(a)).toBe(true); // view:surface + scene:s1
    fieldRepository.release(a, 'view:surface');
    expect(fieldRepository.isActivePinned(a)).toBe(false); // only scene:s1 left (passive)
    expect(fieldRepository.getRefCount(a)).toBe(1);
  });
});

describe('FieldRepository byte accounting & LRU budget eviction (AC: small budget)', () => {
  it('computes usedBytes/unreferencedBytes exactly and evicts only LRU refcount-0 grids', () => {
    // 64 voxels * 4 bytes = 256 bytes per grid.
    const a = fieldRepository.register({ kind: 'es', grid: makeEsGrid(20, [4, 4, 4]) }).fieldKey;
    const b = fieldRepository.register({ kind: 'es', grid: makeEsGrid(21, [4, 4, 4]) }).fieldKey;
    const c = fieldRepository.register({ kind: 'es', grid: makeEsGrid(22, [4, 4, 4]) }).fieldKey;

    fieldRepository.acquire(a, 'view:surface');
    const stats0 = fieldRepository.getDebugCounters();
    expect(stats0.usedBytes).toBe(256 * 3);
    expect(stats0.unreferencedBytes).toBe(256 * 2);
    expect(stats0.unreferencedCount).toBe(2);

    // Budget allows 2 unreferenced grids (512 bytes); referenced A never counted toward unref budget.
    fieldRepository.configure({ maxBytes: 512, maxUnreferencedCount: 10 });
    expect(fieldRepository.has(a)).toBe(true);
    expect(fieldRepository.has(b)).toBe(true);
    expect(fieldRepository.has(c)).toBe(true);

    // Register D unreferenced -> 3 unreferenced (768B > 512B) -> evict oldest unreferenced B (not A!).
    const d = fieldRepository.register({ kind: 'es', grid: makeEsGrid(23, [4, 4, 4]) }).fieldKey;
    expect(fieldRepository.has(a)).toBe(true);
    expect(fieldRepository.has(b)).toBe(false); // oldest unreferenced victim
    expect(fieldRepository.has(c)).toBe(true);
    expect(fieldRepository.has(d)).toBe(true);
    expect(fieldRepository.getDebugCounters().unreferencedBytes).toBe(512);
    expect(fieldRepository.getDebugCounters().unreferencedBytes).toBeLessThanOrEqual(512);

    // maxUnreferencedCount budget enforcement on top of bytes.
    fieldRepository.configure({ maxBytes: 10_000, maxUnreferencedCount: 1 });
    const afterCount = fieldRepository.getDebugCounters();
    expect(afterCount.unreferencedCount).toBeLessThanOrEqual(1);
    expect(afterCount.unreferencedCount).toBe(1);
    expect(fieldRepository.has(a)).toBe(true); // referenced still survives
    expect(fieldRepository.getDebugCounters().usedBytes).toBe(afterCount.usedBytes);
  });

  it('50 alternating ES/MLP churn under tiny budget keeps unreferenced cache within budget and refs return to baseline', () => {
    fieldRepository.configure({ maxBytes: 600, maxUnreferencedCount: 3 });
    const baselineRefs = fieldRepository.getDebugCounters().totalRefCount;
    let peakEvictions = 0;

    for (let i = 0; i < 50; i++) {
      const owner = `scene:cycle-${i % 4}`;
      if (i % 2 === 0) {
        const es = fieldRepository.register({
          kind: 'es',
          grid: makeEsGrid(100 + i, [4, 4, 4]), // 256B
          ownerId: 'view:surface',
        }).fieldKey;
        fieldRepository.acquire(es, owner);
        fieldRepository.releaseOwnerExcept(owner, es);
        fieldRepository.releaseOwnerExcept('view:surface', es);
      } else {
        const mlp = fieldRepository.register({
          kind: 'mlp',
          field: makeMlpField(200 + i), // 2500B > 600B budget when unreferenced!
          ownerId: 'view:surface',
        }).fieldKey;
        fieldRepository.releaseOwnerExcept('view:surface', mlp);
      }
      const stats = fieldRepository.getDebugCounters();
      expect(stats.unreferencedBytes).toBeLessThanOrEqual(600);
      expect(stats.unreferencedCount).toBeLessThanOrEqual(3);
      peakEvictions = Math.max(peakEvictions, stats.evictions);
    }

    expect(peakEvictions).toBeGreaterThan(0);
    fieldRepository.releaseOwner('view:surface');
    for (const k of fieldRepository.listFieldKeys()) {
      for (const owner of fieldRepository.getOwners(k)) fieldRepository.release(k, owner);
    }
    fieldRepository.configure({ maxBytes: 0, maxUnreferencedCount: 0 });
    const end = fieldRepository.getDebugCounters();
    expect(end.totalRefCount).toBe(baselineRefs);
    expect(end.unreferencedBytes).toBe(0);
    expect(end.activeFieldCount).toBe(0);
  });
});

describe('FieldRepository single-flight loads & deduplicated persistence (AC: one read, one persist)', () => {
  it('merges N concurrent loadFromCache calls into exactly one IndexedDB read', async () => {
    const es = makeEsGrid(30);
    const key = gridStorageKey(es);
    idb.es.set(key, { key, savedAt: '2026-01-01T00:00:00.000Z', grid: es });

    const gate = deferred<void>();
    let startedReads = 0;
    idb.loadEsImpl = async (k) => {
      startedReads++;
      await gate.promise;
      const e = idb.es.get(k);
      return e ? { ...e, grid: { ...e.grid, values: new Float32Array(e.grid.values) } } : null;
    };

    const loads = Array.from({ length: 12 }, () => fieldRepository.loadFromCache('es', key));
    await Promise.resolve();
    expect(startedReads).toBe(1);
    gate.resolve();

    const results = await Promise.all(loads);
    expect(results.every((r) => r !== null && r.fieldKey === key)).toBe(true);
    expect(fieldRepository.getDebugCounters().indexedDbReads).toBe(1);
    expect(fieldRepository.getDebugCounters().loadsStarted).toBe(12);
    expect(fieldRepository.getDebugCounters().dedupHits).toBe(11);
    expect(fieldRepository.getDebugCounters().activeFieldCount).toBe(1);

    // preferMemory consumes validated cached grid without new IndexedDB read.
    const fromMem = await fieldRepository.loadFromCache('es', key, { preferMemory: true });
    expect(fromMem?.fieldKey).toBe(key);
    expect(startedReads).toBe(1);

    // Concurrent MLP single-flight too.
    const mlp = makeMlpField(31);
    const mkey = mlpGridStorageKey(mlp);
    idb.mlp.set(mkey, { key: mkey, ...mlp });
    const mGate = deferred<void>();
    let mReads = 0;
    idb.loadMlpImpl = async (k) => {
      mReads++;
      await mGate.promise;
      const e = idb.mlp.get(k);
      return e ? { ...e, values: new Float32Array(e.values) } : null;
    };
    const mLoads = Array.from({ length: 8 }, () => fieldRepository.loadFromCache('mlp', mkey));
    await Promise.resolve();
    mGate.resolve();
    const mResults = await Promise.all(mLoads);
    expect(mResults.every((r) => r !== null)).toBe(true);
    expect(mReads).toBe(1);
    expect(fieldRepository.getDebugCounters().indexedDbReads).toBe(2);
  });

  it('persists the same grid once across concurrent and repeated registrations (session + controller paths)', async () => {
    const es = makeEsGrid(40);
    const key = gridStorageKey(es);
    const saveGate = deferred<boolean>();
    vi.mocked(saveEsGridToCache).mockClear();
    idb.saveEsImpl = async (k, grid, meta) => {
      const ok = await saveGate.promise;
      if (ok) idb.es.set(k, { key: k, savedAt: '2026-01-01T00:00:00.000Z', meta, grid });
      return ok;
    };

    const r1 = fieldRepository.register({ kind: 'es', grid: es, persist: true, persistMeta: { jobId: 'j1' } });
    const r2 = fieldRepository.register({ kind: 'es', grid: es, persist: true });
    const p3 = fieldRepository.persist('es', key);

    expect(vi.mocked(saveEsGridToCache).mock.calls.length).toBe(1);
    expect(fieldRepository.getDebugCounters().persistWrites).toBe(1);

    saveGate.resolve(true);
    const [p1Res, p2Res, p3Res] = await Promise.all([r1.persisted, r2.persisted, p3]);
    expect(p1Res && p2Res && p3Res).toBe(true);

    // Repeat after completion -> dirty check skips write; next persist still resolves true.
    await fieldRepository.register({ kind: 'es', grid: es, persist: true }).persisted;
    expect(await fieldRepository.persist('es', key)).toBe(true);
    expect(vi.mocked(saveEsGridToCache).mock.calls.length).toBe(1);
    expect(fieldRepository.getDebugCounters().persistWrites).toBe(1);
    expect(getSurfaceGridCacheStatus(key)?.state).toBe('persisted');
  });
});

describe('FieldRepository invalidation, project epochs and stale async guards (AC)', () => {
  it('drops a late load resolving after invalidate(key) and never re-populates memory or restores status', async () => {
    const es = makeEsGrid(50);
    const key = gridStorageKey(es);
    const gate = deferred<ElectrostaticGridV1 | null>();
    idb.loadEsImpl = async () => {
      const g = await gate.promise;
      return g ? { key, savedAt: '2026-01-01T00:00:00.000Z', grid: g } : null;
    };

    const loadP = fieldRepository.loadFromCache('es', key);
    await Promise.resolve();
    expect(fieldRepository.invalidate(key)).toBe(1);
    gate.resolve(es);

    expect(await loadP).toBeNull();
    expect(fieldRepository.has(key)).toBe(false);
    expect(fieldRepository.getDebugCounters().staleResultsDropped).toBeGreaterThanOrEqual(1);
    expect(getSurfaceGridCacheStatus(key)).toBeUndefined();
  });

  it('drops late IDB results and late persist bookkeeping after project epoch switch or clearMemory', async () => {
    const es = makeEsGrid(51);
    const key = gridStorageKey(es);
    const gate = deferred<ElectrostaticGridV1 | null>();
    idb.loadEsImpl = async () => {
      const g = await gate.promise;
      return g ? { key, savedAt: '2026-01-01T00:00:00.000Z', grid: g } : null;
    };
    const epoch0 = fieldRepository.getProjectEpoch();
    const loadP = fieldRepository.loadFromCache('es', key);
    await Promise.resolve();
    fieldRepository.beginProjectEpoch();
    expect(fieldRepository.getProjectEpoch()).toBe(epoch0 + 1);
    gate.resolve(es);
    expect(await loadP).toBeNull();
    expect(fieldRepository.has(key)).toBe(false);

    // clearMemory on an existing key also invalidates subsequent in-flight load tokens for it.
    fieldRepository.register({ kind: 'es', grid: es, persist: false });
    fieldRepository.clearMemory({ kind: 'es' });
    expect(fieldRepository.has(key)).toBe(false);
    // IDB still holds record (clearMemory does not wipe IndexedDB).
    expect(idb.es.size).toBe(0); // never persisted above
  });

  it('invalidate(predicate) removes only matching kind/fingerprint entries and can delete persisted records', async () => {
    const a = fieldRepository.register({ kind: 'es', grid: makeEsGrid(60), persist: true }).fieldKey;
    const b = fieldRepository.register({ kind: 'es', grid: makeEsGrid(61), persist: true }).fieldKey;
    const m = fieldRepository.register({ kind: 'mlp', field: makeMlpField(62), persist: true }).fieldKey;
    await Promise.resolve();
    await Promise.resolve();
    await fieldRepository.persist('es', a);
    expect(idb.es.size).toBeGreaterThanOrEqual(2);

    const removed = fieldRepository.invalidate(
      (meta) => meta.kind === 'es' && meta.structureFingerprint === 'sha256:fp-60',
      { deletePersisted: true },
    );
    expect(removed).toBe(1);
    expect(fieldRepository.has(a)).toBe(false);
    expect(fieldRepository.has(b)).toBe(true);
    expect(fieldRepository.has(m)).toBe(true);
    await vi.waitFor(() => expect(idb.es.has(a)).toBe(false));
    expect(idb.es.has(b)).toBe(true);
  });

  it('rejects tampered IndexedDB ES grid under an esg: content key (never enters live cache)', async () => {
    const es = makeEsGrid(63);
    const key = gridStorageKey(es);
    idb.es.set(key, {
      key,
      savedAt: '2026-01-01T00:00:00.000Z',
      grid: { ...es, values: new Float32Array(es.values.length).fill(999) },
    });
    const res = await fieldRepository.loadFromCache('es', key);
    expect(res).toBeNull();
    expect(fieldRepository.has(key)).toBe(false);
  });

  it('debug counters are pure read snapshots and resetDebugCounters leaves live cache/owners intact', () => {
    const key = fieldRepository.register({ kind: 'mlp', field: makeMlpField(70), ownerId: 'view:surface' }).fieldKey;
    const s1 = fieldRepository.getDebugCounters();
    s1.refCountByOwner['view:surface'] = 999;
    const s2 = fieldRepository.getDebugCounters();
    expect(s2.refCountByOwner['view:surface']).toBe(1);

    fieldRepository.resetDebugCounters();
    const s3 = fieldRepository.getDebugCounters();
    expect(s3.loadsStarted).toBe(0);
    expect(s3.persistWrites).toBe(0);
    expect(s3.totalRefCount).toBe(1);
    expect(s3.usedBytes).toBe(fieldRepository.getMeta(key)!.byteLength);
  });
});

describe('Legacy facades bridge to FieldRepository (one source of truth)', () => {
  it('electrostaticGridStore methods delegate to fieldRepository', () => {
    const es = makeEsGrid(80);
    const key = electrostaticGridStore.put(es);
    expect(key).toBe(gridStorageKey(es));
    expect(fieldRepository.peekSampler(key)?.grid).toBeDefined();
    expect(electrostaticGridStore.peek(key)).toBe(fieldRepository.peekSampler(key));

    electrostaticGridStore.pin(key);
    expect(fieldRepository.isHeldBy(key, LEGACY_ES_PIN_OWNER)).toBe(true);
    expect(electrostaticGridStore.pinned.has(key)).toBe(true);

    // Overwrite under an explicit key via putAs -> same repository entry updated in place.
    const tampered = { ...es, values: new Float32Array(es.values.length).fill(7) };
    electrostaticGridStore.putAs(key, tampered);
    expect(fieldRepository.has(key)).toBe(true);
    expect(electrostaticGridStore.peek(key)!.grid.values[0]).toBe(7);

    electrostaticGridStore.unpin(key);
    expect(fieldRepository.isHeldBy(key, LEGACY_ES_PIN_OWNER)).toBe(false);
    expect(electrostaticGridStore.pinned.has(key)).toBe(false);

    electrostaticGridStore.pin(key);
    expect(electrostaticGridStore.delete(key)).toBe(true);
    expect(fieldRepository.has(key)).toBe(false);
  });

  it('putMlpGrid/getMlpGrid/pin/unpin/clearMlpGrids delegate to fieldRepository without touching ES entries', () => {
    const esKey = electrostaticGridStore.put(makeEsGrid(81));
    const field = makeMlpField(82);
    const key = fieldRepository.register({ kind: 'mlp', field }).fieldKey;
    expect(mlpGridStorageKey(field)).toBe(key);

    expect(getMlpGrid(key)).toEqual(field);
    pinMlpGrid(key);
    expect(fieldRepository.isHeldBy(key, LEGACY_MLP_PIN_OWNER)).toBe(true);
    unpinMlpGrid(key);
    expect(fieldRepository.isHeldBy(key, LEGACY_MLP_PIN_OWNER)).toBe(false);

    pinMlpGrid(key);
    clearMlpGrids();
    expect(getMlpGrid(key)).toBeUndefined();
    expect(fieldRepository.has(key)).toBe(false);
    expect(fieldRepository.has(esKey, 'es')).toBe(true);
    expect(VIEW_SURFACE_OWNER).toBe('view:surface');
  });
});
