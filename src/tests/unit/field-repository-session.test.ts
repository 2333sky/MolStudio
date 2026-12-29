import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const idb = vi.hoisted(() => ({
  es: new Map<string, any>(),
  mlp: new Map<string, any>(),
  loadEsImpl: null as null | ((key: string) => Promise<any>),
  loadMlpImpl: null as null | ((key: string) => Promise<any>),
}));

vi.mock('@/persistence/surfaceGrids', () => ({
  saveEsGridToCache: vi.fn(async (key: string, grid: any, meta?: any) => {
    idb.es.set(key, {
      key,
      savedAt: '2026-01-01T00:00:00.000Z',
      meta,
      grid: { ...grid, values: Array.from(grid.values as ArrayLike<number>) },
    });
    return true;
  }),
  loadEsGridFromCache: vi.fn(async (key: string) => {
    if (idb.loadEsImpl) return idb.loadEsImpl(key);
    const e = idb.es.get(key);
    return e ? { ...e, grid: { ...e.grid, values: new Float32Array(e.grid.values) } } : null;
  }),
  saveMlpGridToCache: vi.fn(async (key: string, field: any) => {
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

import { computeElectrostaticCacheKey, type ElectrostaticGridV1 } from '@/domain/electrostatics';
import { clearMlpGrids, getMlpGrid } from '@/domain/mlpField';
import {
  electrostaticsSurfaceLayers,
  hydrophobicitySurfaceLayers,
  normalizeSurfaceColoring,
  surfaceLayerFieldOwner,
  type SurfaceColoringState,
} from '@/domain/surfaceColoring';
import {
  ES_CONTROLLER_APPLIED_OWNER,
  VIEW_ADAPTER_SURFACE_OWNER,
  VIEW_SURFACE_OWNER,
  fieldRepository,
  sceneFieldOwner,
} from '@/graphics/fields/fieldRepository';
import {
  handleElectrostaticsSceneRecall,
  resetElectrostaticsStateForTests,
} from '@/graphics/electrostatics/controller';
import { defaultElectrostaticsRuntime } from '@/graphics/electrostatics/runtime';
import { gridStorageKey } from '@/graphics/electrostatics/sampling';
import { useElectrostaticsStore } from '@/graphics/electrostatics/store';
import { getSurfaceGridCacheStatus, resetSurfaceGridStatusForTests } from '@/persistence/surfaceGridStatus';
import { session, useStudio } from '@/stores/studioStore';
import { addRecord, atom, makeAdapterFixture } from './adapter-harness';

const PREP_PARAMS = { forcefield: 'AMBER', ph: 7, dropWater: true, titrationStateMethod: 'propka' };
const SOLVER_PARAMS = {
  method: 'mg-auto',
  dime: [33, 33, 33],
  pdie: 2,
  sdie: 78.54,
  ionicStrength: 0.15,
  temperature: 298.15,
  bcfl: 'sdh',
  srad: 1.4,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePdb(xShift: number, resn = 'ALA'): string {
  const rows: string[] = [];
  let serial = 1;
  const atomDefs = [
    ['N', 0, 0, 0, 'N'],
    ['CA', 1.5, 0, 0, 'C'],
    ['C', 2.5, 1.2, 0, 'C'],
    ['O', 3.5, 1.0, 0.4, 'O'],
    ['CB', 1.2, -1.5, 0.8, 'C'],
  ] as const;
  for (const [resi, dx] of [
    ['1', 0],
    ['2', 3.8],
    ['3', 7.6],
  ] as const) {
    for (const [name, ox, oy, oz, elem] of atomDefs) {
      rows.push(
        `ATOM  ${String(serial++).padStart(5)}  ${name.padEnd(3)} ${resn} A${resi.padStart(4)}    ${(xShift + dx + ox).toFixed(3).padStart(8)}${oy.toFixed(3).padStart(8)}${oz.toFixed(3).padStart(8)}  1.00 20.00          ${elem}  `,
      );
    }
  }
  return rows.join('\n') + '\nEND\n';
}

function makeSolverGrid(structureFingerprint: string, seed = 0): ElectrostaticGridV1 {
  const dims: [number, number, number] = [5, 5, 5];
  const n = dims[0] * dims[1] * dims[2];
  const values = new Float32Array(n);
  for (let i = 0; i < n; i++) values[i] = ((i * 7 + seed * 11) % 19) - 9 + i * 0.05;
  return {
    formatVersion: 1,
    origin: [-20, -20, -20],
    spacing: [10, 10, 10],
    dimensions: dims,
    units: 'kT/e',
    values,
    structureFingerprint,
    prepParams: { ...PREP_PARAMS },
    solver: { name: 'APBS', version: '3.5.0', parameters: { ...SOLVER_PARAMS } },
    createdAt: '2026-01-01T00:00:00.000Z',
    cacheKey: computeElectrostaticCacheKey({
      structureFingerprint,
      prepParams: PREP_PARAMS,
      solverVersion: '3.5.0',
      solverParameters: { ...SOLVER_PARAMS, dime: [33 + seed, 33, 33] },
    }),
    provenance: {
      generator: 'apbs-solver',
      pdb2pqrVersion: '3.8.0',
      prepSummary: {
        inputAtomCount: 45,
        pqrAtomCount: 45,
        inputHeavyAtomCount: 30,
        pqrHeavyAtomCount: 30,
        droppedAtomCount: 0,
        atomRetentionVerified: true,
        warnings: [],
      },
    },
  };
}

function activeColoring(): SurfaceColoringState {
  return useStudio.getState().surfaceColoring;
}

function activeMlpLayer() {
  const layer = hydrophobicitySurfaceLayers(activeColoring()).find((l) => l.scaleId === 'mlp' && l.fieldKey);
  if (!layer || !layer.fieldKey) throw new Error(`Expected MLP coloring, got ${JSON.stringify(activeColoring())}`);
  return layer;
}

function activeMlpKey(): string {
  return activeMlpLayer().fieldKey!;
}

function activeEsKey(): string {
  const layer = electrostaticsSurfaceLayers(activeColoring())[0];
  if (!layer) throw new Error(`Expected ES coloring, got ${JSON.stringify(activeColoring())}`);
  return layer.fieldKey;
}

function hydroOrAnyLayers(raw: unknown) {
  return normalizeSurfaceColoring(raw).layers;
}

function activeLayerHolds(key: string): boolean {
  const sc = normalizeSurfaceColoring(activeColoring());
  return Object.values(sc.layers).some((l) =>
    fieldRepository.isHeldBy(key, surfaceLayerFieldOwner(l.layerId)),
  );
}

function activeLayerOwnerRefCount(): number {
  const stats = fieldRepository.getDebugCounters();
  return Object.entries(stats.refCountByOwner)
    .filter(([owner]) => owner.startsWith('surface-layer:'))
    .reduce((sum, [, n]) => sum + (n ?? 0), 0);
}

beforeEach(async () => {
  resetElectrostaticsStateForTests();
  await session.newProject();
  fieldRepository.resetForTests();
  resetSurfaceGridStatusForTests();
  idb.es.clear();
  idb.mlp.clear();
  idb.loadEsImpl = null;
  idb.loadMlpImpl = null;
  clearMlpGrids();
  vi.stubGlobal('fetch', vi.fn(async () => {
    throw new Error('Unexpected network call in field-repository session test');
  }));
});

afterEach(async () => {
  fieldRepository.resetForTests();
  resetElectrostaticsStateForTests();
  await session.newProject();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Session FieldRepository ownership: active view, scenes and history (AC)', () => {
  it('scene and view share a grid; clearing the view leaves scene ref; deleting scene releases it', async () => {
    await session.openPdbText(makePdb(0), 'protA');
    const objId = session.listElectrostaticsObjects()[0]!.objectId;
    const fp = session.getElectrostaticsFingerprintForObject(objId)!;

    await session.applyElectrostaticsSurfaceTheme({
      grid: makeSolverGrid(fp, 1),
      objectIds: [objId],
      paletteId: 'red-white-blue',
      rangeR: 10,
    });
    const keyA = activeEsKey();
    expect(activeLayerHolds(keyA)).toBe(true);

    const sceneId = await session.captureScene('ES snapshot');
    expect(fieldRepository.isHeldBy(keyA, sceneFieldOwner(sceneId))).toBe(true);

    // Replace active surface with another ES grid; old grid remains held by scene + history.
    await session.applyElectrostaticsSurfaceTheme({
      grid: makeSolverGrid(fp, 2),
      objectIds: [objId],
      paletteId: 'blue-white-red',
      rangeR: 12,
    });
    const keyB = activeEsKey();
    expect(keyB).not.toBe(keyA);
    expect(activeLayerHolds(keyB)).toBe(true);
    expect(activeLayerHolds(keyA)).toBe(false);
    expect(fieldRepository.isHeldBy(keyA, sceneFieldOwner(sceneId))).toBe(true);
    expect(fieldRepository.getOwners(keyA).some((o) => o.startsWith('history:'))).toBe(true);

    // Deleting the scene releases scene:<id> refs (grid stays via history refs).
    await session.deleteScene(sceneId);
    expect(fieldRepository.isHeldBy(keyA, sceneFieldOwner(sceneId))).toBe(false);
    expect(fieldRepository.getDebugCounters().refCountByOwner[sceneFieldOwner(sceneId)]).toBeUndefined();

    // Clear active coloring: view ref dropped.
    await session.clearElectrostaticsSurfaceTheme();
    expect(electrostaticsSurfaceLayers(activeColoring())).toHaveLength(0);
    expect(hydrophobicitySurfaceLayers(activeColoring())).toHaveLength(0);
    expect(fieldRepository.getDebugCounters().refCountByOwner[VIEW_SURFACE_OWNER] ?? 0).toBe(0);
    expect(ES_CONTROLLER_APPLIED_OWNER).toBe('es:controller:applied');
  });

  it('recalls scene MLP coloring from IndexedDB after memory cache clear without network calls', async () => {
    await session.openPdbText(makePdb(0), 'protA');
    await session.setHydrophobicitySurface({ scaleId: 'mlp', target: 'all' });
    const key = activeMlpKey();
    await vi.waitFor(() => expect(idb.mlp.has(key)).toBe(true));

    const sceneId = await session.captureScene('MLP scene');
    await session.clearHydrophobicitySurface();
    expect(activeLayerHolds(key)).toBe(false);
    expect(fieldRepository.isHeldBy(key, sceneFieldOwner(sceneId))).toBe(true);

    clearMlpGrids();
    expect(fieldRepository.has(key)).toBe(false);

    await session.recallScene(sceneId);
    expect(activeMlpKey()).toBe(key);
    expect(activeLayerHolds(key)).toBe(true);
    expect(getMlpGrid(key)).toBeDefined();
    expect(getSurfaceGridCacheStatus(key)?.state).toBe('persisted');
  });

  it('slider moves never leak refs; 50 alternating ES/MLP switches keep unref bytes bounded and reset refs on project switch', async () => {
    await session.openPdbText(makePdb(0), 'protA');
    const objId = session.listElectrostaticsObjects()[0]!.objectId;
    const fp = session.getElectrostaticsFingerprintForObject(objId)!;

    fieldRepository.configure({ maxBytes: 200_000, maxUnreferencedCount: 6 });
    const keysSeen = new Set<string>();

    for (let i = 0; i < 50; i++) {
      if (i % 2 === 0) {
        await session.applyElectrostaticsSurfaceTheme({
          grid: makeSolverGrid(fp, i),
          objectIds: [objId],
          paletteId: 'red-white-blue',
          rangeR: 10,
        });
        const k = activeEsKey();
        keysSeen.add(k);
        const beforeSliderRefs = fieldRepository.getDebugCounters().totalRefCount;
        await session.recolorElectrostaticsSurfaceTheme({ paletteId: 'blue-white-red', rangeR: 6 });
        await session.recolorElectrostaticsSurfaceTheme({ paletteId: 'red-white-blue', rangeR: 10 });
        expect(fieldRepository.getDebugCounters().totalRefCount).toBe(beforeSliderRefs);
        expect(activeLayerHolds(k)).toBe(true);
      } else {
        await session.setHydrophobicitySurface({ scaleId: 'mlp', target: 'all' });
        const k = activeMlpKey();
        keysSeen.add(k);
        const beforeSliderRefs = fieldRepository.getDebugCounters().totalRefCount;
        await session.recolorHydrophobicitySurface({ range: [-1.5 + (i % 3) * 0.1, 1.5], showLegend: true });
        await session.recolorHydrophobicitySurface({ range: [-1.5, 1.5], showLegend: true });
        expect(fieldRepository.getDebugCounters().totalRefCount).toBe(beforeSliderRefs);
        expect(activeLayerHolds(k)).toBe(true);
      }

      const stats = fieldRepository.getDebugCounters();
      expect(activeLayerOwnerRefCount()).toBe(i === 0 ? 1 : 2); // ES and MLP layers coexist per layerId after both applied
      expect(stats.unreferencedBytes).toBeLessThanOrEqual(200_000);
      expect(stats.unreferencedCount).toBeLessThanOrEqual(6);
    }

    expect(keysSeen.size).toBeGreaterThan(20);
    // Referenced (active view + scene/history) grids are never budget-evicted.
    const activeKey = activeEsKey();
    expect(activeLayerHolds(activeKey)).toBe(true);

    await session.newProject();
    const end = fieldRepository.getDebugCounters();
    expect(end.totalRefCount).toBe(0);
    expect(end.refCountByOwner[VIEW_SURFACE_OWNER] ?? 0).toBe(0);
    expect(fieldRepository.getOwners(activeKey)).toEqual([]);
  }, 30000);

  it('retains superseded fields via history owners and restores MLP across undo/redo after cache clear', async () => {
    await session.openPdbText(makePdb(0), 'protA');
    const objId = session.listElectrostaticsObjects()[0]!.objectId;
    const fp = session.getElectrostaticsFingerprintForObject(objId)!;

    await session.setHydrophobicitySurface({ scaleId: 'mlp', target: 'all' });
    const mlpKey = activeMlpKey();
    await vi.waitFor(() => expect(idb.mlp.has(mlpKey)).toBe(true));

    await session.applyElectrostaticsSurfaceTheme({
      grid: makeSolverGrid(fp, 77),
      objectIds: [objId],
      paletteId: 'red-white-blue',
      rangeR: 10,
    });
    const esKey = activeEsKey();
    expect(fieldRepository.getOwners(mlpKey).some((o) => o.startsWith('history:'))).toBe(true);

    // Clear memory cache: active ES view is also cleared from memory? clearMlpGrids only clears MLP kind.
    clearMlpGrids();
    expect(getMlpGrid(mlpKey)).toBeUndefined();
    expect(fieldRepository.has(esKey, 'es')).toBe(true);

    await session.undo();
    expect(activeMlpKey()).toBe(mlpKey);
    expect(activeLayerHolds(mlpKey)).toBe(true);
    expect(getMlpGrid(mlpKey)).toBeDefined();

    await session.redo();
    expect(activeEsKey()).toBe(esKey);
  });
});

describe('Session read failures, late async results and cross-project guards (AC)', () => {
  it('read failure marks cache status missing, does not populate memory, and restores no colors', async () => {
    await session.openPdbText(makePdb(0), 'protA');
    await session.setHydrophobicitySurface({ scaleId: 'mlp', target: 'all' });
    const key = activeMlpKey();
    await vi.waitFor(() => expect(idb.mlp.has(key)).toBe(true));

    clearMlpGrids();
    idb.loadMlpImpl = async () => {
      throw new Error('IndexedDB read failure');
    };
    await session.restoreMlpSurfaceGridForCurrentDomain();
    expect(getSurfaceGridCacheStatus(key)?.state).toBe('missing');
    expect(fieldRepository.has(key)).toBe(false);
    expect(activeLayerHolds(key)).toBe(false);

    // Missing record (null) likewise -> missing.
    idb.loadMlpImpl = async () => null;
    await session.restoreMlpSurfaceGridForCurrentDomain();
    expect(getSurfaceGridCacheStatus(key)?.state).toBe('missing');
    expect(fieldRepository.has(key)).toBe(false);
  });

  it('late MLP restore resolving after Clear coloring neither re-attaches nor populates memory', async () => {
    await session.openPdbText(makePdb(0), 'protA');
    await session.setHydrophobicitySurface({ scaleId: 'mlp', target: 'all' });
    const key = activeMlpKey();
    await vi.waitFor(() => expect(idb.mlp.has(key)).toBe(true));

    clearMlpGrids();
    const gate = deferred<any>();
    idb.loadMlpImpl = async (k) => {
      await gate.promise;
      const e = idb.mlp.get(k);
      return e ? { ...e, values: new Float32Array(e.values) } : null;
    };

    const restoreP = session.restoreMlpSurfaceGridForCurrentDomain();
    await Promise.resolve();
    expect(getSurfaceGridCacheStatus(key)?.state).toBe('restoring');

    await session.clearHydrophobicitySurface();
    gate.resolve(null);
    await restoreP;

    expect(electrostaticsSurfaceLayers(activeColoring())).toHaveLength(0);
    expect(hydrophobicitySurfaceLayers(activeColoring())).toHaveLength(0);
    expect(fieldRepository.has(key)).toBe(false);
    expect(activeLayerHolds(key)).toBe(false);
    expect(fieldRepository.getDebugCounters().staleResultsDropped).toBeGreaterThanOrEqual(1);
  });

  it('late ES rehydrate resolving after Clear theme does not attach or claim ES_CONTROLLER_APPLIED_OWNER', async () => {
    await session.openPdbText(makePdb(0), 'protA');
    const objId = session.listElectrostaticsObjects()[0]!.objectId;
    const fp = session.getElectrostaticsFingerprintForObject(objId)!;
    const grid = makeSolverGrid(fp, 90);
    const key = gridStorageKey(grid);

    // Persist into IDB but NOT memory.
    idb.es.set(key, {
      key,
      savedAt: '2026-01-01T00:00:00.000Z',
      grid: { ...grid, values: Array.from(grid.values) },
    });

    await session.applyElectrostaticsSurfaceTheme({
      grid,
      objectIds: [objId],
      paletteId: 'red-white-blue',
      rangeR: 10,
    });
    fieldRepository.releaseOwner(ES_CONTROLLER_APPLIED_OWNER);
    fieldRepository.removeFromMemory('es', key);
    expect(fieldRepository.has(key)).toBe(false);

    const gate = deferred<void>();
    idb.loadEsImpl = async (k) => {
      await gate.promise;
      const e = idb.es.get(k);
      return e ? { ...e, grid: { ...e.grid, values: new Float32Array(e.grid.values) } } : null;
    };

    const recallP = handleElectrostaticsSceneRecall(defaultElectrostaticsRuntime);
    await Promise.resolve();
    await session.clearElectrostaticsSurfaceTheme();
    gate.resolve();
    await recallP;

    expect(electrostaticsSurfaceLayers(activeColoring())).toHaveLength(0);
    expect(hydrophobicitySurfaceLayers(activeColoring())).toHaveLength(0);
    expect(fieldRepository.has(key)).toBe(false);
    expect(fieldRepository.isHeldBy(key, ES_CONTROLLER_APPLIED_OWNER)).toBe(false);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
  });

  it('cross-project same-named object with shifted coordinates never restores old MLP colors', async () => {
    await session.openPdbText(makePdb(0), 'protA');
    await session.setHydrophobicitySurface({ scaleId: 'mlp', target: 'all' });
    const mlpKey = activeMlpKey();
    await vi.waitFor(() => expect(idb.mlp.has(mlpKey)).toBe(true));

    const saved = session.serializeCurrentProjectJson();
    const parsed = JSON.parse(saved.json);
    expect(Object.values(hydroOrAnyLayers(parsed.surfaceColoring))[0]?.targetFingerprint).toBeTruthy();
    // Same object id & name 'protA', shifted coordinates -> different targetFingerprint.
    const shiftedPdb = makePdb(6.25);
    parsed.objects = parsed.objects.map((o: any) => ({ ...o, sourceText: shiftedPdb }));

    clearMlpGrids();
    const epochBefore = fieldRepository.getProjectEpoch();
    await session.openProjectText(JSON.stringify(parsed));

    expect(fieldRepository.getProjectEpoch()).toBe(epochBefore + 1);
    expect(hydrophobicitySurfaceLayers(activeColoring()).length).toBeGreaterThan(0);
    expect(activeLayerHolds(mlpKey)).toBe(false);

    await session.restoreMlpSurfaceGridForCurrentDomain();
    expect(getSurfaceGridCacheStatus(mlpKey)?.state).toBe('missing');
    expect(activeLayerHolds(mlpKey)).toBe(false);
    expect(fieldRepository.has(mlpKey)).toBe(false);
  });

  it('cross-project same-named object with shifted coordinates never re-attaches old ES grid', async () => {
    await session.openPdbText(makePdb(0), 'protA');
    const objId = session.listElectrostaticsObjects()[0]!.objectId;
    const fp = session.getElectrostaticsFingerprintForObject(objId)!;
    const grid = makeSolverGrid(fp, 101);
    const key = gridStorageKey(grid);
    await session.applyElectrostaticsSurfaceTheme({
      grid,
      objectIds: [objId],
      paletteId: 'red-white-blue',
      rangeR: 10,
    });
    await vi.waitFor(() => expect(idb.es.has(key)).toBe(true));

    // Positive control: reopening the identical project rehydrates the same ES grid.
    const identicalJson = session.serializeCurrentProjectJson().json;
    fieldRepository.clearMemory({ kind: 'es' });
    await session.openProjectText(identicalJson);
    await handleElectrostaticsSceneRecall(defaultElectrostaticsRuntime);
    expect(fieldRepository.isHeldBy(key, ES_CONTROLLER_APPLIED_OWNER)).toBe(true);

    // Now mutate sourceText to same-named, shifted-coordinate structure -> fingerprint differs.
    const parsed = JSON.parse(identicalJson);
    parsed.objects = parsed.objects.map((o: any) => ({ ...o, sourceText: makePdb(9.5) }));
    fieldRepository.clearMemory({ kind: 'es' });
    resetElectrostaticsStateForTests();
    fieldRepository.releaseOwner(ES_CONTROLLER_APPLIED_OWNER);

    await session.openProjectText(JSON.stringify(parsed));
    expect(activeLayerHolds(key)).toBe(false);

    await handleElectrostaticsSceneRecall(defaultElectrostaticsRuntime);
    expect(fieldRepository.isHeldBy(key, ES_CONTROLLER_APPLIED_OWNER)).toBe(false);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
    expect(getSurfaceGridCacheStatus(key)?.state).toBe('missing');
  });
});

describe('MolstarAdapter reload ownership and staleness guards', () => {
  it('MLP reload populates repository and pins view:adapter-surface on success, drops late result after switch', async () => {
    const field = {
      origin: [-5, -5, -5] as [number, number, number],
      spacing: 1,
      dimensions: [4, 4, 4] as [number, number, number],
      values: new Float32Array(64).fill(0.7),
    };
    const { mlpGridStorageKey } = await import('@/domain/mlpField');
    const mkey = mlpGridStorageKey(field);
    idb.mlp.set(mkey, {
      key: mkey,
      savedAt: '2026-01-01T00:00:00.000Z',
      origin: [...field.origin],
      spacing: field.spacing,
      dimensions: [...field.dimensions],
      values: new Float32Array(field.values),
    });

    const f = makeAdapterFixture();
    addRecord(f.adapter, 'obj1', [atom('k1', '1', 0, 0, 0)]);
    const makeColoring = (fieldKey: string) => ({
      kind: 'hydrophobicity' as const,
      scaleId: 'mlp' as const,
      paletteId: 'lipophilicity',
      domain: [-1, 1] as [number, number],
      objectIds: ['obj1'],
      target: 'all' as const,
      targetKeys: { obj1: ['k1'] },
      fieldKey,
    });
    (f.adapter as any).surfaceColoring = makeColoring(mkey);

    // 1) Late result after domain switched away -> dropped before register.
    const gate = deferred<void>();
    idb.loadMlpImpl = async (k) => {
      await gate.promise;
      const e = idb.mlp.get(k);
      return e ? { ...e, values: new Float32Array(e.values) } : null;
    };
    (f.adapter as any).requestMlpGridReload(mkey);
    expect(getSurfaceGridCacheStatus(mkey)?.state).toBe('restoring');
    (f.adapter as any).surfaceColoring = makeColoring(`${mkey}:other`);
    gate.resolve();
    await vi.waitFor(() => expect((f.adapter as any).mlpGridReloadInFlight.size).toBe(0));

    expect(fieldRepository.has(mkey, 'mlp')).toBe(false);
    expect(fieldRepository.isHeldBy(mkey, VIEW_ADAPTER_SURFACE_OWNER)).toBe(false);
    expect(getSurfaceGridCacheStatus(mkey)?.state).not.toBe('persisted');

    // 2) Current reload -> loads once, pins adapter owner, marks persisted.
    (f.adapter as any).surfaceColoring = makeColoring(mkey);
    (f.adapter as any).requestMlpGridReload(mkey);
    await vi.waitFor(() => expect(getSurfaceGridCacheStatus(mkey)?.state).toBe('persisted'));
    expect(fieldRepository.has(mkey, 'mlp')).toBe(true);
    expect(fieldRepository.isHeldBy(mkey, VIEW_ADAPTER_SURFACE_OWNER)).toBe(true);

    // Clearing adapter surfaceColoring releases view:adapter-surface without touching others.
    (f.adapter as any).surfaceColoring = { kind: 'none' };
    (f.adapter as any).syncAdapterFieldOwnership();
    expect(fieldRepository.isHeldBy(mkey, VIEW_ADAPTER_SURFACE_OWNER)).toBe(false);
    expect(fieldRepository.isHeldBy(mkey, VIEW_SURFACE_OWNER)).toBe(false);

    fieldRepository.releaseOwner(VIEW_ADAPTER_SURFACE_OWNER);
    expect(fieldRepository.isHeldBy(mkey, VIEW_ADAPTER_SURFACE_OWNER)).toBe(false);
  });

  it('ES reload drops late result after Clear (surfaceColoring none) without claiming adapter owner', async () => {
    const es = makeSolverGrid('sha256:adapter-fp-1', 5);
    const key = gridStorageKey(es);
    idb.es.set(key, {
      key,
      savedAt: '2026-01-01T00:00:00.000Z',
      grid: { ...es, values: Array.from(es.values) },
    });

    const f = makeAdapterFixture();
    addRecord(f.adapter, 'obj1', [atom('k1', '1', 0, 0, 0)]);
    (f.adapter as any).surfaceColoring = {
      kind: 'electrostatics',
      fieldKey: key,
      objectIds: ['obj1'],
      targetObjectId: 'obj1',
      paletteId: 'red-white-blue',
      domain: [-10, 10],
      offset: 1.4,
      surfaceType: 'molecular-surface',
      probeRadius: 1.4,
      opacity: 1,
      showLegend: true,
      structureFingerprint: es.structureFingerprint,
      sourceKind: 'solver',
    };

    const gate = deferred<void>();
    idb.loadEsImpl = async (k) => {
      await gate.promise;
      const e = idb.es.get(k);
      return e ? { ...e, grid: { ...e.grid, values: new Float32Array(e.grid.values) } } : null;
    };
    (f.adapter as any).requestEsGridReload(key);
    (f.adapter as any).surfaceColoring = { kind: 'none' };
    gate.resolve();
    await vi.waitFor(() => expect((f.adapter as any).esGridReloadInFlight.size).toBe(0));

    expect(fieldRepository.has(key, 'es')).toBe(false);
    expect(fieldRepository.isHeldBy(key, VIEW_ADAPTER_SURFACE_OWNER)).toBe(false);
    expect(getSurfaceGridCacheStatus(key)?.state).not.toBe('persisted');
  });
});
