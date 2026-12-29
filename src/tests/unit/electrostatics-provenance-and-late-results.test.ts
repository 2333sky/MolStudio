import { electrostaticsSurfaceLayers } from '@/domain/surfaceColoring';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const idb = vi.hoisted(() => ({
  es: new Map<string, any>(),
  esSaveResult: true,
  esSaveError: null as Error | null,
}));

vi.mock('@/persistence/surfaceGrids', () => ({
  saveEsGridToCache: vi.fn(async (key: string, grid: any, meta?: any) => {
    if (idb.esSaveError) throw idb.esSaveError;
    if (!idb.esSaveResult) return false;
    idb.es.set(key, {
      key,
      grid: { ...grid, values: Array.from(grid.values as ArrayLike<number>) },
      savedAt: '2026-12-01T00:00:00.000Z',
      meta,
    });
    return true;
  }),
  loadEsGridFromCache: vi.fn(async (key: string) => idb.es.get(key) ?? null),
  saveMlpGridToCache: vi.fn(async () => true),
  loadMlpGridFromCache: vi.fn(async () => null),
}));

import {
  ElectrostaticGridError,
  computeElectrostaticCacheKey,
  sampleTrilinear,
  type ElectrostaticGridV1,
  type ElectrostaticJobSnapshot,
} from '@/domain/electrostatics';
import {
  EXTERNAL_DX_PROVENANCE,
  STALE_CACHE_MESSAGE,
  STALE_PARAMS_MESSAGE,
  applyExternalDxImport,
  clearElectrostaticsSurface,
  handleElectrostaticsSceneRecall,
  prepareExternalDxImport,
  resetElectrostaticsStateForTests,
  runElectrostaticsCalculation,
  watchElectrostaticsStructureChanges,
} from '@/graphics/electrostatics/controller';
import { defaultElectrostaticsRuntime, type ElectrostaticsRuntime } from '@/graphics/electrostatics/runtime';
import {
  electrostaticGridStore,
  electrostaticRequestCache,
  gridStorageKey,
  isEsGridValidForSurfaceColoring,
} from '@/graphics/electrostatics/sampling';
import { electrostaticsColorThemeProvider } from '@/graphics/electrostatics/theme';
import { potentialToColor } from '@/graphics/electrostatics/palette';
import { useElectrostaticsStore } from '@/graphics/electrostatics/store';
import { getSurfaceGridCacheStatus } from '@/persistence/surfaceGridStatus';
import { session, useStudio } from '@/stores/studioStore';
import { SurfaceColorKey } from '@/components/viewport/SurfaceColorKey';
import { addRecord, atom, makeAdapterFixture } from './adapter-harness';

const PREP_PARAMS = { forcefield: 'AMBER', ph: 7, dropWater: true, titrationStateMethod: 'propka' };
const SOLVER_PARAMS = {
  method: 'mg-auto',
  dime: [65, 65, 65],
  pdie: 2,
  sdie: 78.54,
  ionicStrength: 0.15,
  temperature: 298.15,
  bcfl: 'sdh',
  srad: 1.4,
};

function makePdb(xShift: number, resn: string): string {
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
  ] as const) {
    for (const [name, ox, oy, oz, elem] of atomDefs) {
      rows.push(
        `ATOM  ${String(serial++).padStart(5)}  ${name.padEnd(3)} ${resn} A${resi.padStart(4)}    ${(xShift + dx + ox).toFixed(3).padStart(8)}${oy.toFixed(3).padStart(8)}${oz.toFixed(3).padStart(8)}  1.00 20.00          ${elem}  `,
      );
    }
  }
  return rows.join('\n') + '\nEND\n';
}

function smallDxText(): string {
  const values = Array.from({ length: 27 }, (_, i) => ((i % 3) - 1) * 3.5 + i * 0.05);
  return [
    'object 1 class gridpositions counts 3 3 3',
    'origin -12 -12 -12',
    'delta 12 0 0',
    'delta 0 12 0',
    'delta 0 0 12',
    'object 2 class gridconnections counts 3 3 3',
    `object 3 class array type double rank 0 items ${values.length} data follows`,
    values.slice(0, 9).join(' '),
    values.slice(9, 18).join(' '),
    values.slice(18, 27).join(' '),
    'attribute "units" string "kT/e"',
    'object "field" class field',
    'end',
  ].join('\n');
}

function makeSolverGrid(structureFingerprint: string, seed = 0, external = false): ElectrostaticGridV1 {
  const origin: [number, number, number] = [-12, -12, -12];
  const spacing: [number, number, number] = [12, 12, 12];
  const dimensions: [number, number, number] = [3, 3, 3];
  const values = Array.from({ length: 27 }, (_, i) => ((i * 7 + seed * 11) % 19) - 9 + i * 0.125);
  const cacheKey = computeElectrostaticCacheKey({
    structureFingerprint,
    prepParams: PREP_PARAMS,
    solverVersion: '3.5.0',
    solverParameters: SOLVER_PARAMS,
  });
  return {
    formatVersion: 1,
    origin,
    spacing,
    dimensions,
    units: 'kT/e',
    values,
    structureFingerprint,
    prepParams: { ...PREP_PARAMS },
    solver: { name: 'APBS', version: '3.5.0', parameters: { ...SOLVER_PARAMS } },
    createdAt: '2026-12-01T12:00:00.000Z',
    cacheKey,
    provenance: external
      ? { generator: 'external-openDx-import', sourceUnverified: true }
      : {
          generator: 'apbs-solver',
          pdb2pqrVersion: '3.8.0',
          prepSummary: {
            inputAtomCount: 10,
            pqrAtomCount: 9,
            inputHeavyAtomCount: 10,
            pqrHeavyAtomCount: 8,
            droppedAtomCount: 2,
            atomRetentionVerified: true,
            warnings: [],
          },
        },
  };
}

function makeSnapshot(jobId: string, status: ElectrostaticJobSnapshot['status'], grid: ElectrostaticGridV1 | null, fp: string): ElectrostaticJobSnapshot {
  const { values: _values, ...metaGrid } = (grid ?? {}) as ElectrostaticGridV1;
  return {
    jobId,
    status,
    stage: status === 'succeeded' ? 'solve' : null,
    cacheKey: grid?.cacheKey ?? 'ck-pending',
    structureFingerprint: grid?.structureFingerprint ?? fp,
    prepParams: grid?.prepParams ?? PREP_PARAMS,
    solverParameters: grid?.solver.parameters ?? SOLVER_PARAMS,
    createdAt: '2026-12-01T12:00:00.000Z',
    startedAt: '2026-12-01T12:00:01.000Z',
    finishedAt: status === 'succeeded' ? '2026-12-01T12:00:05.000Z' : null,
    error: null,
    grid: grid ? (metaGrid as ElectrostaticJobSnapshot['grid']) : null,
  };
}

function jsonRes(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: 'OK',
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function binRes(buf: ArrayBuffer): Response {
  return { ok: true, status: 200, statusText: 'OK', arrayBuffer: async () => buf } as unknown as Response;
}

function domainEsColoring() {
  const layer = electrostaticsSurfaceLayers(useStudio.getState().surfaceColoring)[0];
  if (!layer) throw new Error(`Expected electrostatics surfaceColoring layer`);
  return layer;
}

function setupAdapterForObject(objectId: string, atoms: Array<{ key: string; resi: string; x: number; y: number; z: number; resn: string }>) {
  const f = makeAdapterFixture();
  addRecord(
    f.adapter,
    objectId,
    atoms.map((a) => ({ ...atom(a.key, a.resi, a.x, a.y, a.z), resn: a.resn, isPolymer: true, isSolvent: false })),
  );
  const domainRepRef = `ms/proj/${objectId}/rep/surface`;
  f.plugin.state.data.cells.set(domainRepRef, {
    transform: {
      ref: domainRepRef,
      params: {
        type: { name: 'molecular-surface', params: { alpha: 1, probeRadius: 1.4 } },
        colorTheme: { name: 'uniform', params: { value: 0x336699 } },
      },
    },
  });
  (f.adapter as any).objectNodes.set(objectId, {
    visible: true,
    kinds: {
      surface: { refs: [domainRepRef], signature: 'sig', colorSignature: 'csig' },
    },
  });
  return { f, domainRepRef, coloringRepRef: `ms/proj/${objectId}/surface-coloring/${encodeURIComponent('es:' + objectId)}/rep` };
}

async function syncAdapterColoring(f: ReturnType<typeof makeAdapterFixture>, objectId: string) {
  (f.adapter as any).surfaceColoring = useStudio.getState().surfaceColoring;
  await (f.adapter as any).syncSurfaceColoring({
    objects: [{ objectId, visible: true }],
    overlays: [],
    measurements: [],
  });
}

async function loadTwoObjects() {
  await session.newProject();
  await session.openPdbText(makePdb(0, 'ALA'), 'protA');
  await session.openPdbText(makePdb(20, 'GLU'), 'protB');
  const list = session.listElectrostaticsObjects();
  const objA = list.find((o) => o.name === 'protA')!;
  const objB = list.find((o) => o.name === 'protB')!;
  return { objA: objA.objectId, objB: objB.objectId };
}

beforeEach(async () => {
  resetElectrostaticsStateForTests();
  await session.newProject();
  idb.es.clear();
  idb.esSaveResult = true;
  idb.esSaveError = null;
  vi.stubGlobal('fetch', vi.fn(async () => {
    throw new Error('Unexpected network call in test');
  }));
  useElectrostaticsStore.setState({ solverUrl: 'http://stub.local:8795', solverToken: '' });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetElectrostaticsStateForTests();
  await session.newProject();
});

describe('P0-3 ES provenance: source vs target fingerprint, grid content and coordinate checks', () => {
  it('A->A apply mounts real ms-electrostatics rep with exact sampled colors and keeps domain rep untouched; A->B and targetFp mismatch rejected preserving prior display', async () => {
    const { objA, objB } = await loadTwoObjects();
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    const fpB = session.getElectrostaticsFingerprintForObject(objB)!;
    expect(fpA).toMatch(/^sha256:/);
    expect(fpB).not.toBe(fpA);

    const gridA = makeSolverGrid(fpA, 1);
    let posts = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/v1/electrostatics/jobs') && method === 'POST') {
        posts++;
        return jsonRes({ jobId: 'job-AA', status: 'succeeded', cacheKey: gridA.cacheKey, cacheHit: true, job: makeSnapshot('job-AA', 'succeeded', gridA, fpA) }, 200);
      }
      if (url.endsWith('/v1/electrostatics/jobs/job-AA/values.f32')) {
        return binRes(new Float32Array(gridA.values as number[]).buffer);
      }
      throw new Error(`Unexpected fetch ${method} ${url}`);
    }));
    useElectrostaticsStore.setState({
      targetObjectId: objA,
      solverStatus: 'available',
      capabilities: { available: true, missing: [], reasons: [], versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' } },
    });

    const res = await runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true });
    expect(res.ok).toBe(true);
    expect(posts).toBe(1);
    const sc = domainEsColoring();
    expect(sc.structureFingerprint).toBe(fpA); // source fingerprint preserved
    expect(sc.targetFingerprint).toBe(fpA); // target fingerprint tracked separately
    expect(sc.sourceKind).toBe('solver');
    const keyA = sc.fieldKey;
    expect(keyA).toMatch(/^esg:/);
    expect(electrostaticGridStore.peek(keyA)!.sample(0, 0, 0)).toBeCloseTo(
      sampleTrilinear(gridA, 0, 0, 0, { outside: 'clamp' }),
      10,
    );

    const objADomain = (session as unknown as { domain: { objects: Array<{ id: string; atoms: any[] }> } }).domain.objects.find((o) => o.id === objA)!;
    const { f, domainRepRef, coloringRepRef } = setupAdapterForObject(objA, objADomain.atoms);
    await syncAdapterColoring(f, objA);
    const repCell = f.plugin.state.data.cells.get(coloringRepRef);
    expect(repCell).toBeDefined();
    expect(repCell.transform.params.colorTheme.name).toBe('ms-electrostatics');
    expect(repCell.transform.params.colorTheme.params.fieldKey).toBe(keyA);
    expect(repCell.transform.params.colorTheme.params.domain).toEqual(sc.domain);
    expect(f.plugin.state.data.cells.get(domainRepRef).transform.params.colorTheme).toEqual({
      name: 'uniform',
      params: { value: 0x336699 },
    });

    // Actual color theme factory samples trilinear potentials with normal offset matching reference colors.
    const theme = electrostaticsColorThemeProvider.factory({} as any, repCell.transform.params.colorTheme.params);
    for (const p of [[0, 0, 0], [2, 1, 0.5], [-3, 2, -1]] as Array<[number, number, number]>) {
      const loc = { kind: 'position-location', position: p, normal: [0, 0, 0] } as any;
      const c = theme.color(loc, false);
      const val = sampleTrilinear(gridA, p[0], p[1], p[2], { outside: 'clamp' });
      expect(c).toBe(potentialToColor(val, 'red-white-blue', sc.domain));
    }

    // Memory cache hit path reuses grid with 0 additional POSTs and validates A->A.
    const r2 = await runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime });
    expect(r2.ok).toBe(true);
    expect(r2.fromCache).toBe(true);
    expect(posts).toBe(1);
    expect(domainEsColoring().fieldKey).toBe(keyA);

    // A->B: grid computed from A must never apply to B.
    await expect(
      session.applyElectrostaticsSurfaceTheme({
        grid: gridA,
        objectIds: [objB],
        paletteId: 'red-white-blue',
        rangeR: 10,
        targetFingerprint: fpB,
        sourceKind: 'solver',
      }),
    ).rejects.toMatchObject({ code: 'FINGERPRINT_MISMATCH' });
    // options.targetFingerprint mismatching current target A is also rejected.
    await expect(
      session.applyElectrostaticsSurfaceTheme({
        grid: gridA,
        objectIds: [objA],
        paletteId: 'red-white-blue',
        rangeR: 10,
        targetFingerprint: fpB,
        sourceKind: 'solver',
      }),
    ).rejects.toBeInstanceOf(ElectrostaticGridError);
    // Prior ES domain coloring and mounted rep remain intact.
    expect(domainEsColoring().fieldKey).toBe(keyA);
    expect(domainEsColoring().targetObjectId).toBe(objA);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(true);
  });

  it('same ID in-place coordinate edit without revision bump changes fingerprint, rejects re-apply/recall and detaches via watcher', async () => {
    const { objA } = await loadTwoObjects();
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    const gridA = makeSolverGrid(fpA, 2);
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/v1/electrostatics/jobs') && method === 'POST') {
        return jsonRes({ jobId: 'job-edit', status: 'succeeded', cacheKey: gridA.cacheKey, cacheHit: true, job: makeSnapshot('job-edit', 'succeeded', gridA, fpA) }, 200);
      }
      if (url.endsWith('/v1/electrostatics/jobs/job-edit/values.f32')) {
        return binRes(new Float32Array(gridA.values as number[]).buffer);
      }
      throw new Error(`Unexpected fetch ${method} ${url}`);
    }));
    useElectrostaticsStore.setState({
      targetObjectId: objA,
      solverStatus: 'available',
      capabilities: { available: true, missing: [], reasons: [], versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' } },
    });
    const calc = await runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true });
    expect(calc.ok).toBe(true);
    expect(useElectrostaticsStore.getState().applied?.targetObjectId).toBe(objA);
    const beforeSc = domainEsColoring();
    expect(beforeSc.targetFingerprint).toBe(fpA);
    expect(electrostaticGridStore.peek(beforeSc.fieldKey)).toBeDefined();

    const obj = (session as unknown as { domain: { objects: Array<{ id: string; revision: number; atoms: Array<{ x: number }> }> } }).domain.objects.find((o) => o.id === objA)!;
    const revBefore = obj.revision;

    // Start watcher before the coordinate edit (uses real useStudio subscription).
    const runtime: ElectrostaticsRuntime = {
      ...defaultElectrostaticsRuntime,
      subscribeObjects: (cb) => useStudio.subscribe(cb),
    };
    const unwatch = watchElectrostaticsStructureChanges(runtime);
    try {
      // In-place edit without bumping revision (e.g. raw atom mutation).
      obj.atoms[0]!.x += 2.375;
      const fpEdited = session.getElectrostaticsFingerprintForObject(objA)!;
      expect(obj.revision).toBe(revBefore); // revision unchanged
      expect(fpEdited).not.toBe(fpA); // fingerprint still detects coordinate change

      await expect(
        session.applyElectrostaticsSurfaceTheme({
          grid: gridA,
          objectIds: [objA],
          paletteId: 'red-white-blue',
          rangeR: 12,
          targetFingerprint: beforeSc.targetFingerprint,
          sourceKind: 'solver',
        }),
      ).rejects.toMatchObject({ code: 'FINGERPRINT_MISMATCH' });
      expect(domainEsColoring().fieldKey).toBe(beforeSc.fieldKey); // failed apply left domain untouched

      // Trigger useStudio publication -> watcher signature (now including fingerprint) detects edit.
      session.setElectrostaticsSurfaceLegendVisible(false);
      await vi.waitFor(() => {
        expect(electrostaticsSurfaceLayers(useStudio.getState().surfaceColoring)).toHaveLength(0);
        expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
        expect(useElectrostaticsStore.getState().staleInfo).toBe(STALE_PARAMS_MESSAGE);
      });
      expect(obj.revision).toBe(revBefore);
      // Adapter removes the dedicated coloring rep when domain surfaceColoring becomes none.
      const { f, coloringRepRef } = setupAdapterForObject(objA, obj.atoms as any);
      await syncAdapterColoring(f, objA);
      expect(f.plugin.state.data.cells.get(coloringRepRef)).toBeUndefined();
    } finally {
      unwatch();
    }
  });

  it('rejects cache content mismatch in memory, request-cache lookup, IDB rehydration, Job rehydration and adapter/legend; valid IDB and Job restore exact values', async () => {
    const { objA } = await loadTwoObjects();
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    const gridA = makeSolverGrid(fpA, 3);
    await session.applyElectrostaticsSurfaceTheme({
      grid: gridA,
      objectIds: [objA],
      paletteId: 'red-white-blue',
      rangeR: 12,
      jobId: 'job-recover',
      solverUrl: 'http://stub.local:8795',
      sourceKind: 'solver',
    });
    const sc = domainEsColoring();
    const keyA = sc.fieldKey;
    expect(keyA).toBe(gridStorageKey(gridA));

    const tamperedGrid: ElectrostaticGridV1 = {
      ...gridA,
      values: (gridA.values as number[]).map((v, i) => (i === 4 ? v + 40 : v)),
    };
    expect(gridStorageKey(tamperedGrid)).not.toBe(keyA);

    const objADomain = (session as unknown as { domain: { objects: Array<{ id: string; atoms: any[] }> } }).domain.objects.find((o) => o.id === objA)!;
    const { f, coloringRepRef } = setupAdapterForObject(objA, objADomain.atoms);

    // 1) In-memory tamper under keyA: rejected everywhere.
    electrostaticGridStore.putAs(keyA, tamperedGrid);
    expect(isEsGridValidForSurfaceColoring(tamperedGrid, sc, fpA)).toBe(false);
    electrostaticRequestCache.put('req-tamper', keyA, tamperedGrid.cacheKey);
    expect(electrostaticRequestCache.lookup('req-tamper', electrostaticGridStore)).toBeUndefined();

    await syncAdapterColoring(f, objA);
    expect(f.plugin.state.data.cells.get(coloringRepRef)).toBeUndefined();
    expect([...(f.adapter as any).coloringNodes.values()].some((n: any) => n.objectId === objA)).toBe(false);
    expect(isEsGridValidForSurfaceColoring(electrostaticGridStore.peek(keyA)!.grid, sc, fpA)).toBe(false);

    // Recall does not trust tampered memory; with IndexedDB also empty, recall marks missing.
    idb.es.clear();
    await handleElectrostaticsSceneRecall(defaultElectrostaticsRuntime);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
    expect(useElectrostaticsStore.getState().staleInfo).toBe(STALE_CACHE_MESSAGE);
    expect(getSurfaceGridCacheStatus(keyA)?.state).toBe('missing');

    // 2) Tampered IndexedDB content under keyA: rejected and never inserted into memory.
    electrostaticGridStore.clear();
    idb.es.set(keyA, { key: keyA, grid: tamperedGrid, savedAt: '2026-12-01T00:00:00.000Z' });
    await handleElectrostaticsSceneRecall(defaultElectrostaticsRuntime);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
    expect(electrostaticGridStore.has(keyA)).toBe(false); // tampered IDB grid never putAs'd into store
    expect(getSurfaceGridCacheStatus(keyA)?.state).toBe('missing');

    // 3) Positive IDB restore: exact content-matching grid restores and pins with correct values.
    idb.es.set(keyA, { key: keyA, grid: gridA, savedAt: '2026-12-01T00:00:00.000Z' });
    await handleElectrostaticsSceneRecall(defaultElectrostaticsRuntime);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(true);
    expect(useElectrostaticsStore.getState().staleInfo).toBeNull();
    const fromIdb = electrostaticGridStore.peek(keyA);
    expect(fromIdb).toBeDefined();
    expect(Array.from(fromIdb!.grid.values)).toEqual(Array.from(gridA.values));
    expect(electrostaticGridStore.pinned.has(keyA)).toBe(true);

    // 4) Tampered Job recovery values.f32 under keyA: rejected, never putAs'd.
    electrostaticGridStore.clear();
    idb.es.clear();
    const tamperedBuf = new Float32Array(tamperedGrid.values as number[]).buffer;
    const goodBuf = new Float32Array(gridA.values as number[]).buffer;
    let serveTampered = true;
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const url = String(input);
      if (url.endsWith('/v1/electrostatics/jobs/job-recover/values.f32')) {
        return binRes(serveTampered ? tamperedBuf : goodBuf);
      }
      if (url.endsWith('/v1/electrostatics/jobs/job-recover')) {
        return jsonRes(makeSnapshot('job-recover', 'succeeded', gridA, fpA));
      }
      throw new Error('Unexpected fetch ' + url);
    }));
    useElectrostaticsStore.setState({ themeAttached: false, staleInfo: null });
    await handleElectrostaticsSceneRecall(defaultElectrostaticsRuntime);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
    expect(getSurfaceGridCacheStatus(keyA)?.state).toBe('missing');
    expect(electrostaticGridStore.has(keyA)).toBe(false);

    // Positive Job recovery with matching content: restores and re-mounts ES rep.
    serveTampered = false;
    await handleElectrostaticsSceneRecall(defaultElectrostaticsRuntime);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(true);
    expect(electrostaticGridStore.has(keyA)).toBe(true);
    expect(Array.from(electrostaticGridStore.peek(keyA)!.grid.values)).toEqual(Array.from(gridA.values));
    await syncAdapterColoring(f, objA);
    expect(f.plugin.state.data.cells.get(coloringRepRef).transform.params.colorTheme.name).toBe('ms-electrostatics');
    expect(isEsGridValidForSurfaceColoring(electrostaticGridStore.peek(keyA)!.grid, sc, fpA)).toBe(true);
  });

  it('external OpenDX without source fingerprint is explicitly unverified (unassigned source kept separate from target fp)', async () => {
    const { objA } = await loadTwoObjects();
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    useElectrostaticsStore.setState({ targetObjectId: objA, solverStatus: 'unavailable' });

    const prep = prepareExternalDxImport(smallDxText(), 'external-provenance.dx', defaultElectrostaticsRuntime);
    expect(prep.ok).toBe(true);
    const applied = await applyExternalDxImport(true, defaultElectrostaticsRuntime);
    expect(applied.ok).toBe(true);

    const sc = domainEsColoring();
    expect(sc.sourceKind).toBe('external-dx');
    expect(sc.structureFingerprint).toBe('unassigned'); // source NOT substituted with target fingerprint
    expect(sc.targetFingerprint).toBe(fpA); // mapped target fingerprint recorded separately
    expect(sc.structureFingerprint).not.toBe(fpA);

    const grid = electrostaticGridStore.peek(sc.fieldKey)!.grid;
    expect(isEsGridValidForSurfaceColoring(grid, sc, fpA)).toBe(true);
    // If the mapped structure changes, external grid provenance for target is no longer current.
    expect(isEsGridValidForSurfaceColoring(grid, sc, 'sha256:other-target')).toBe(false);
    // A grid that falsely claims a source fingerprint while domain marks unassigned is rejected.
    const forged: ElectrostaticGridV1 = { ...grid, structureFingerprint: fpA };
    expect(isEsGridValidForSurfaceColoring(forged, { ...sc, fieldKey: gridStorageKey(forged) }, fpA)).toBe(false);

    // Legend-level DOM checks (data-source-verified / provenance text) live in surface-grid-cache-status.dom.test.tsx.
    expect(isEsGridValidForSurfaceColoring(grid, sc, undefined)).toBe(true);
    expect(sc.structureFingerprint).not.toBe(sc.targetFingerprint);
    expect(useElectrostaticsStore.getState().applied?.sourceLabel).toBe(EXTERNAL_DX_PROVENANCE);
  });
});

describe('P0-3 late results after object deletion or Clear never recreate surface', () => {
  function stubDeferredJob(jobId: string, grid: ElectrostaticGridV1, fp: string) {
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const startedP = new Promise<void>((r) => { started = r; });
    const buf = new Float32Array(grid.values as number[]).buffer;
    const fetchMock = vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/capabilities')) {
        return jsonRes({ available: true, missing: [], reasons: [], versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' } });
      }
      if (url.endsWith('/v1/electrostatics/jobs') && method === 'POST') {
        return jsonRes({ jobId, status: 'queued', cacheKey: grid.cacheKey, cacheHit: false }, 202);
      }
      if (url.endsWith(`/v1/electrostatics/jobs/${jobId}/values.f32`)) {
        return binRes(buf);
      }
      if (url.endsWith(`/v1/electrostatics/jobs/${jobId}/cancel`)) {
        return jsonRes(makeSnapshot(jobId, 'cancelled', null, fp));
      }
      if (url.endsWith(`/v1/electrostatics/jobs/${jobId}`)) {
        started();
        await gate;
        return jsonRes(makeSnapshot(jobId, 'succeeded', grid, fp));
      }
      throw new Error(`Unexpected fetch ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    return { fetchMock, release, startedP };
  }

  async function expectNoEsSurface(objectId: string, bannedFieldKey?: string) {
    expect(electrostaticsSurfaceLayers(useStudio.getState().surfaceColoring)).toHaveLength(0);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
    if (bannedFieldKey) {
      expect(electrostaticGridStore.pinned.has(bannedFieldKey)).toBe(false);
    }
    const obj = (session as unknown as { domain: { objects: Array<{ id: string; atoms: any[] }> } }).domain.objects.find((o) => o.id === objectId);
    if (obj) {
      const { f, coloringRepRef } = setupAdapterForObject(objectId, obj.atoms);
      await syncAdapterColoring(f, objectId);
      expect(f.plugin.state.data.cells.get(coloringRepRef)).toBeUndefined();
    }
  }

  it('late solver completion after target object deletion does not recreate domain, theme or rep', async () => {
    const { objA } = await loadTwoObjects();
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    const gridA = makeSolverGrid(fpA, 4);
    useElectrostaticsStore.setState({
      targetObjectId: objA,
      solverUrl: 'http://stub.local:8795',
      solverStatus: 'available',
      capabilities: { available: true, missing: [], reasons: [], versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' } },
    });
    const { release, startedP } = stubDeferredJob('job-del-late', gridA, fpA);

    const runP = runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true });
    await startedP;
    expect(useElectrostaticsStore.getState().jobId).toBe('job-del-late');

    // Delete target object while solver job is running.
    await session.deleteTarget({ kind: 'object', objectId: objA });
    expect(electrostaticsSurfaceLayers(useStudio.getState().surfaceColoring)).toHaveLength(0);
    expect(session.getElectrostaticsFingerprintForObject(objA)).toBeNull();

    release();
    const res = await runP;
    expect(res.ok).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(useElectrostaticsStore.getState().applied).toBeNull();
    await expectNoEsSurface(objA, gridStorageKey(gridA));
  });

  it('late solver completion after Clear (controller Clear and session clearTheme before first surface) does not recreate surface', async () => {
    for (const mode of ['controller-clear', 'session-clear'] as const) {
      const { objA } = await loadTwoObjects();
      const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
      const gridA = makeSolverGrid(fpA, mode === 'controller-clear' ? 5 : 6);
      useElectrostaticsStore.setState({
        targetObjectId: objA,
        solverUrl: 'http://stub.local:8795',
        solverStatus: 'available',
        capabilities: { available: true, missing: [], reasons: [], versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' } },
      });
      const jobId = `job-clear-${mode}`;
      const { release, startedP } = stubDeferredJob(jobId, gridA, fpA);

      const runP = runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true });
      await startedP;
      expect(electrostaticsSurfaceLayers(useStudio.getState().surfaceColoring)).toHaveLength(0); // first run not applied yet

      if (mode === 'controller-clear') await clearElectrostaticsSurface(defaultElectrostaticsRuntime);
      else await session.clearElectrostaticsSurfaceTheme();

      release();
      const res = await runP;
      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe('cancelled');
      await new Promise((r) => setTimeout(r, 20));
      expect(useElectrostaticsStore.getState().applied).toBeNull();
      expect(useElectrostaticsStore.getState().jobStatus).not.toBe('succeeded');
      await expectNoEsSurface(objA, gridStorageKey(gridA));
    }
  });

  it('late recall (Job rehydration) after target deletion or Clear never restores grid into store, pins or recolors', async () => {
    for (const action of ['delete-object', 'clear-controller', 'clear-session'] as const) {
      const { objA } = await loadTwoObjects();
      const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
      const gridA = makeSolverGrid(fpA, action.length);
      await session.applyElectrostaticsSurfaceTheme({
        grid: gridA,
        objectIds: [objA],
        paletteId: 'red-white-blue',
        rangeR: 12,
        jobId: 'job-late-recall',
        solverUrl: 'http://stub.local:8795',
        sourceKind: 'solver',
      });
      const keyA = domainEsColoring().fieldKey;
      electrostaticGridStore.clear(); // force recall to go to Job rehydration
      idb.es.clear();
      expect(electrostaticGridStore.has(keyA)).toBe(false);

      const { release, startedP } = stubDeferredJob('job-late-recall', gridA, fpA);
      const recolorSpy = vi.spyOn(session, 'recolorElectrostaticsSurfaceTheme');

      const recallP = handleElectrostaticsSceneRecall(defaultElectrostaticsRuntime);
      await startedP;
      expect(getSurfaceGridCacheStatus(keyA)?.state).toBe('restoring');

      if (action === 'delete-object') {
        await session.deleteTarget({ kind: 'object', objectId: objA });
      } else if (action === 'clear-controller') {
        await clearElectrostaticsSurface(defaultElectrostaticsRuntime);
      } else {
        await session.clearElectrostaticsSurfaceTheme();
      }
      expect(electrostaticsSurfaceLayers(useStudio.getState().surfaceColoring)).toHaveLength(0);

      release();
      await recallP;
      await new Promise((r) => setTimeout(r, 10));

      expect(recolorSpy).not.toHaveBeenCalled();
      expect(electrostaticGridStore.has(keyA)).toBe(false); // stale recall never inserted/pinned grid
      expect(electrostaticGridStore.pinned.has(keyA)).toBe(false);
      expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
      expect(useElectrostaticsStore.getState().applied).toBeNull();
      await expectNoEsSurface(objA, keyA);
      recolorSpy.mockRestore();
    }
  });

  it('delete all clears surfaceColoring immediately and suppresses late solver results', async () => {
    const { objA } = await loadTwoObjects();
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    const gridA = makeSolverGrid(fpA, 9);
    await session.applyElectrostaticsSurfaceTheme({
      grid: gridA,
      objectIds: [objA],
      paletteId: 'red-white-blue',
      rangeR: 12,
      sourceKind: 'solver',
    });
    expect(domainEsColoring().kind).toBe('electrostatics');

    // Launch a second Recalculate, then `delete all` while it is in flight.
    useElectrostaticsStore.setState({
      targetObjectId: objA,
      solverUrl: 'http://stub.local:8795',
      solverStatus: 'available',
      capabilities: { available: true, missing: [], reasons: [], versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' } },
    });
    const lateGrid = makeSolverGrid(fpA, 10);
    const { release, startedP } = stubDeferredJob('job-delete-all-late', lateGrid, fpA);
    const runP = runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true });
    await startedP;

    await session.executeCommand('delete all');
    expect(electrostaticsSurfaceLayers(useStudio.getState().surfaceColoring)).toHaveLength(0);
    expect(session.listElectrostaticsObjects()).toHaveLength(0);

    release();
    const res = await runP;
    expect(res.ok).toBe(false);
    expect(electrostaticsSurfaceLayers(useStudio.getState().surfaceColoring)).toHaveLength(0);
    expect(electrostaticGridStore.pinned.has(gridStorageKey(lateGrid))).toBe(false);
  });
});
