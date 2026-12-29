import { electrostaticsSurfaceLayers } from '@/domain/surfaceColoring';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const saveEsMock = vi.hoisted(() => vi.fn(async (_key: string, _grid: unknown, _meta?: unknown) => true));

vi.mock('@/persistence/surfaceGrids', () => ({
  saveEsGridToCache: saveEsMock,
  loadEsGridFromCache: vi.fn(async () => null),
  saveMlpGridToCache: vi.fn(async () => true),
  loadMlpGridFromCache: vi.fn(async () => null),
}));

import {
  computeElectrostaticCacheKey,
  sampleTrilinear,
  type ElectrostaticGridV1,
  type ElectrostaticJobSnapshot,
} from '@/domain/electrostatics';
import {
  applyExternalDxImport,
  clearElectrostaticsSurface,
  getParameterValidationError,
  hasParameterDrift,
  prepareExternalDxImport,
  resetElectrostaticsStateForTests,
  runElectrostaticsCalculation,
} from '@/graphics/electrostatics/controller';
import { defaultElectrostaticsRuntime, type ElectrostaticsRuntime } from '@/graphics/electrostatics/runtime';
import {
  electrostaticGridStore,
  gridStorageKey,
} from '@/graphics/electrostatics/sampling';
import { electrostaticsColorThemeProvider } from '@/graphics/electrostatics/theme';
import { potentialToColor } from '@/graphics/electrostatics/palette';
import { useElectrostaticsStore, type ElectrostaticsStoreState } from '@/graphics/electrostatics/store';
import { session, useStudio } from '@/stores/studioStore';
import { addRecord, atom, makeAdapterFixture } from './adapter-harness';

const PREP_PARAMS = { forcefield: 'AMBER', ph: 7, dropWater: true, titrationStateMethod: 'propka' };
const CAPS = {
  available: true,
  missing: [] as string[],
  reasons: [] as string[],
  versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' },
};

function makeSolverParams(pdie: number) {
  return {
    method: 'mg-auto',
    dime: [65, 65, 65],
    pdie,
    sdie: 78.54,
    ionicStrength: 0.15,
    temperature: 298.15,
    bcfl: 'sdh',
    srad: 1.4,
  };
}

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

function smallDxText(valueOffset = 0): string {
  const values = Array.from({ length: 27 }, (_, i) => ((i % 3) - 1) * 3.5 + i * 0.05 + valueOffset);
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

function makeSolverGrid(
  structureFingerprint: string,
  pdie: number,
  valueOffset: number,
): ElectrostaticGridV1 {
  const solverParams = makeSolverParams(pdie);
  const values = Array.from({ length: 27 }, (_, i) => ((i * 7) % 13) - 6 + i * 0.125 + valueOffset);
  const cacheKey = computeElectrostaticCacheKey({
    structureFingerprint,
    prepParams: PREP_PARAMS,
    solverVersion: '3.5.0',
    solverParameters: solverParams,
  });
  return {
    formatVersion: 1,
    origin: [-12, -12, -12],
    spacing: [12, 12, 12],
    dimensions: [3, 3, 3],
    units: 'kT/e',
    values,
    structureFingerprint,
    prepParams: { ...PREP_PARAMS },
    solver: { name: 'APBS', version: '3.5.0', parameters: solverParams },
    createdAt: '2026-12-01T12:00:00.000Z',
    cacheKey,
    provenance: {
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

function makeSnapshot(
  jobId: string,
  status: ElectrostaticJobSnapshot['status'],
  grid: ElectrostaticGridV1,
): ElectrostaticJobSnapshot {
  const { values: _values, ...metaGrid } = grid;
  return {
    jobId,
    status,
    stage: status === 'succeeded' ? 'solve' : null,
    cacheKey: grid.cacheKey,
    structureFingerprint: grid.structureFingerprint,
    prepParams: grid.prepParams,
    solverParameters: grid.solver.parameters,
    createdAt: '2026-12-01T12:00:00.000Z',
    startedAt: '2026-12-01T12:00:01.000Z',
    finishedAt: '2026-12-01T12:00:05.000Z',
    error: null,
    grid: metaGrid as ElectrostaticJobSnapshot['grid'],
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

/** Deterministic solver HTTP stub keyed by requested solver.pdie; counts POST submissions. */
function installFetchRouter(gridsByPdie: Map<number, ElectrostaticGridV1>, postCounter: { count: number }) {
  const jobToGrid = new Map<string, ElectrostaticGridV1>();
  vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/capabilities')) {
      return jsonRes(CAPS);
    }
    if (url.endsWith('/v1/electrostatics/jobs') && method === 'POST') {
      postCounter.count++;
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { solver?: { pdie?: number } };
      const pdie = Number(parsed.solver?.pdie);
      const grid = gridsByPdie.get(pdie);
      if (!grid) throw new Error(`No stub grid for pdie ${pdie}`);
      const jobId = `job-pdie-${pdie}-${postCounter.count}`;
      jobToGrid.set(jobId, grid);
      return jsonRes(
        { jobId, status: 'succeeded', cacheKey: grid.cacheKey, cacheHit: true, job: makeSnapshot(jobId, 'succeeded', grid) },
        200,
      );
    }
    const valuesMatch = /\/v1\/electrostatics\/jobs\/([^/]+)\/values\.f32$/.exec(url);
    if (valuesMatch) {
      const grid = jobToGrid.get(decodeURIComponent(valuesMatch[1]!));
      if (!grid) return jsonRes({ message: 'not found' }, 404);
      return binRes(new Float32Array(grid.values as ArrayLike<number>).buffer);
    }
    throw new Error(`Unexpected fetch ${method} ${url}`);
  }));
}

function domainEsColoring() {
  const layer = electrostaticsSurfaceLayers(useStudio.getState().surfaceColoring)[0];
  if (!layer) throw new Error(`Expected electrostatics surfaceColoring layer`);
  return layer;
}

function domainObject(objectId: string) {
  const obj = (session as unknown as { domain: { objects: Array<{ id: string; atoms: any[] }> } }).domain.objects.find(
    (o) => o.id === objectId,
  );
  if (!obj) throw new Error(`Domain object ${objectId} missing`);
  return obj;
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

const SAMPLE_POINTS: Array<[number, number, number]> = [
  [0, 0, 0],
  [2, 1, 0.5],
  [-3, 2, -1],
  [4, -2, 3],
  [-1.5, -0.5, 1.5],
];

async function expectAdapterMatchesGrid(
  objectId: string,
  expectedGrid: ElectrostaticGridV1,
  expectedFieldKey: string,
) {
  const obj = domainObject(objectId);
  const { f, domainRepRef, coloringRepRef } = setupAdapterForObject(objectId, obj.atoms);
  await syncAdapterColoring(f, objectId);
  const repCell = f.plugin.state.data.cells.get(coloringRepRef);
  expect(repCell).toBeDefined();
  expect(repCell.transform.params.colorTheme.name).toBe('ms-electrostatics');
  expect(repCell.transform.params.colorTheme.params.fieldKey).toBe(expectedFieldKey);
  const sc = domainEsColoring();
  expect(sc.fieldKey).toBe(expectedFieldKey);
  expect(sc.domain).toEqual([-sc.domain[1], sc.domain[1]]);
  const theme = electrostaticsColorThemeProvider.factory({} as any, repCell.transform.params.colorTheme.params);
  const colors = SAMPLE_POINTS.map((p) => {
    const loc = { kind: 'position-location', position: p, normal: [0, 0, 0] } as any;
    const c = theme.color(loc, false);
    const val = sampleTrilinear(expectedGrid, p[0], p[1], p[2], { outside: 'clamp' });
    expect(c).toBe(potentialToColor(val, sc.paletteId, sc.domain));
    return c;
  });
  // Domain's own surface rep colorTheme is never touched by ES coloring.
  expect(f.plugin.state.data.cells.get(domainRepRef).transform.params.colorTheme).toEqual({
    name: 'uniform',
    params: { value: 0x336699 },
  });
  return colors;
}

async function expectNoEsSurface(objectId: string) {
  expect(electrostaticsSurfaceLayers(useStudio.getState().surfaceColoring)).toHaveLength(0);
  expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
  const obj = domainObject(objectId);
  const { f, domainRepRef, coloringRepRef } = setupAdapterForObject(objectId, obj.atoms);
  await syncAdapterColoring(f, objectId);
  expect(f.plugin.state.data.cells.get(coloringRepRef)).toBeUndefined();
  expect([...(f.adapter as any).coloringNodes.values()].some((n: any) => n.objectId === objectId)).toBe(false);
  expect(f.plugin.state.data.cells.get(domainRepRef).transform.params.colorTheme).toEqual({
    name: 'uniform',
    params: { value: 0x336699 },
  });
}

async function loadOneObject(): Promise<string> {
  await session.newProject();
  await session.openPdbText(makePdb(0, 'ALA'), 'protA');
  const objA = session.listElectrostaticsObjects().find((o) => o.name === 'protA')!;
  return objA.objectId;
}

function enableSolver(objA: string) {
  useElectrostaticsStore.setState({
    targetObjectId: objA,
    solverUrl: 'http://stub.local:8795',
    solverToken: '',
    solverStatus: 'available',
    capabilities: CAPS,
  });
}

function deferred() {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(async () => {
  resetElectrostaticsStateForTests();
  await session.newProject();
  saveEsMock.mockClear();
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

describe('generation-token ownership for memory cache-hit apply', () => {
  it('cache hit racing with a newer run never overwrites newer domain, applied state, pins or rep colors', async () => {
    const objA = await loadOneObject();
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    const g1 = makeSolverGrid(fpA, 2, 0);
    const g2 = makeSolverGrid(fpA, 4, 4);
    const g3 = makeSolverGrid(fpA, 6, -8);
    const postCounter = { count: 0 };
    installFetchRouter(new Map([[2, g1], [4, g2], [6, g3]]), postCounter);
    enableSolver(objA);

    // Solver applies G1 (pdie=2), then G2 (pdie=4). G1 becomes unpinned but stays in request cache.
    const r1 = await runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true });
    expect(r1.ok).toBe(true);
    const keyG1 = gridStorageKey(g1);
    expect(electrostaticGridStore.pinned.has(keyG1)).toBe(true);

    useElectrostaticsStore.setState({ pdie: 4 });
    const r2 = await runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true });
    expect(r2.ok).toBe(true);
    const keyG2 = gridStorageKey(g2);
    expect(electrostaticGridStore.pinned.has(keyG1)).toBe(false);
    expect(electrostaticGridStore.pinned.has(keyG2)).toBe(true);
    expect(electrostaticGridStore.has(keyG1)).toBe(true);
    expect(postCounter.count).toBe(2);

    // Draft pdie back to 2 -> memory cache hit (0 POST). Hold its applyTheme promise AFTER
    // session's synchronous domain mutation, so Clear/newer run interleave at a real async boundary.
    const gate = deferred();
    const reached = deferred();
    let holdNextApply = true;
    const wrappedRuntime: ElectrostaticsRuntime = {
      ...defaultElectrostaticsRuntime,
      applyTheme: async (opts) => {
        const res = await defaultElectrostaticsRuntime.applyTheme(opts);
        if (holdNextApply) {
          holdNextApply = false;
          reached.resolve();
          await gate.promise;
        }
        return res;
      },
    };
    useElectrostaticsStore.setState({ pdie: 2 });
    const cacheRunP = runElectrostaticsCalculation({ runtime: wrappedRuntime });
    await reached.promise;

    expect(useElectrostaticsStore.getState().jobStatus).toBe('running');
    expect(useElectrostaticsStore.getState().jobMessage).toContain('cached');
    expect(domainEsColoring().fieldKey).toBe(keyG1); // session mutated domain, store not yet committed
    expect(useElectrostaticsStore.getState().applied?.fieldKey).toBe(keyG2);

    // Newer solver run (pdie=6 -> G3) starts and completes while cache-hit apply is still awaiting.
    useElectrostaticsStore.setState({ pdie: 6 });
    const newerRun = await runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true });
    expect(newerRun.ok).toBe(true);
    expect(newerRun.fromCache).toBe(false);
    const keyG3 = gridStorageKey(g3);

    gate.resolve();
    const cacheRes = await cacheRunP;
    expect(cacheRes.ok).toBe(false);
    expect(cacheRes.error?.code).toBe('cancelled');

    const st = useElectrostaticsStore.getState();
    expect(st.applied?.fieldKey).toBe(keyG3);
    expect(st.applied?.grid.cacheKey).toBe(g3.cacheKey);
    expect(st.applied?.requestedSolver.pdie).toBe(6);
    expect(st.themeAttached).toBe(true);
    expect(st.jobStatus).toBe('succeeded');
    expect(st.jobError).toBeNull();
    expect(domainEsColoring().fieldKey).toBe(keyG3);
    expect(domainEsColoring().sourceKind).toBe('solver');

    expect(electrostaticGridStore.pinned.has(keyG3)).toBe(true);
    expect(electrostaticGridStore.pinned.has(keyG1)).toBe(false);
    expect(electrostaticGridStore.pinned.has(keyG2)).toBe(false);
    expect(postCounter.count).toBe(3); // cache hit itself issued 0 POSTs

    const colorsG3 = await expectAdapterMatchesGrid(objA, g3, keyG3);
    const colorsG1 = SAMPLE_POINTS.map((p) => {
      const val = sampleTrilinear(g1, p[0], p[1], p[2], { outside: 'clamp' });
      return potentialToColor(val, domainEsColoring().paletteId, domainEsColoring().domain);
    });
    expect(colorsG3).not.toEqual(colorsG1); // discriminator: G1 would paint visibly different colors
  });

  it('cache hit racing with Clear leaves surface cleared, candidate unpinned and no late rep or cache write', async () => {
    const objA = await loadOneObject();
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    const g1 = makeSolverGrid(fpA, 2, 0);
    const postCounter = { count: 0 };
    installFetchRouter(new Map([[2, g1]]), postCounter);
    enableSolver(objA);

    const first = await runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true });
    expect(first.ok).toBe(true);
    const keyG1 = gridStorageKey(g1);
    expect(postCounter.count).toBe(1);

    const gate = deferred();
    const reached = deferred();
    let holdNextApply = true;
    const wrappedRuntime: ElectrostaticsRuntime = {
      ...defaultElectrostaticsRuntime,
      applyTheme: async (opts) => {
        const res = await defaultElectrostaticsRuntime.applyTheme(opts);
        if (holdNextApply) {
          holdNextApply = false;
          reached.resolve();
          await gate.promise;
        }
        return res;
      },
    };

    // Default draft pdie=2 matches request cache from first run -> memory cache hit.
    const cacheRunP = runElectrostaticsCalculation({ runtime: wrappedRuntime });
    await reached.promise;
    expect(useElectrostaticsStore.getState().jobStatus).toBe('running');
    const savesAtClear = saveEsMock.mock.calls.length;

    await clearElectrostaticsSurface(defaultElectrostaticsRuntime);
    expect(electrostaticsSurfaceLayers(useStudio.getState().surfaceColoring)).toHaveLength(0);
    expect(useElectrostaticsStore.getState().applied).toBeNull();

    gate.resolve();
    const cacheRes = await cacheRunP;
    expect(cacheRes.ok).toBe(false);
    expect(cacheRes.error?.code).toBe('cancelled');

    await new Promise((r) => setTimeout(r, 20));
    const st = useElectrostaticsStore.getState();
    expect(st.applied).toBeNull();
    expect(st.themeAttached).toBe(false);
    expect(st.jobStatus).toBe('idle');
    expect(electrostaticsSurfaceLayers(useStudio.getState().surfaceColoring)).toHaveLength(0);
    expect(electrostaticGridStore.pinned.has(keyG1)).toBe(false);
    expect(postCounter.count).toBe(1); // cache hit never submitted a job
    expect(saveEsMock.mock.calls.length).toBe(savesAtClear); // superseded apply never persisted after Clear
    await expectNoEsSurface(objA);
  });

  it('cancellation during solver capability check before cache lookup prevents any apply or submit', async () => {
    const objA = await loadOneObject();
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    const g1 = makeSolverGrid(fpA, 2, 0);
    const capsGate = deferred();
    const capsReached = deferred();
    let posts = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/capabilities')) {
        capsReached.resolve();
        await capsGate.promise;
        return jsonRes(CAPS);
      }
      if (url.endsWith('/v1/electrostatics/jobs') && (init?.method ?? 'GET') === 'POST') {
        posts++;
      }
      throw new Error(`Unexpected fetch ${url}`);
    }));
    useElectrostaticsStore.setState({
      targetObjectId: objA,
      solverUrl: 'http://stub.local:8795',
      solverStatus: 'idle',
      capabilities: null,
    });

    const runP = runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime });
    await capsReached.promise;
    await clearElectrostaticsSurface(defaultElectrostaticsRuntime);
    capsGate.resolve();

    const res = await runP;
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('cancelled');
    expect(posts).toBe(0);
    expect(useElectrostaticsStore.getState().applied).toBeNull();
    expect(electrostaticGridStore.pinned.has(gridStorageKey(g1))).toBe(false);
    await expectNoEsSurface(objA);
  });
});

describe('generation-token ownership for external DX apply', () => {
  it('external DX apply racing with Clear never recreates domain, pins or coloring rep', async () => {
    const objA = await loadOneObject();
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    const g1 = makeSolverGrid(fpA, 2, 0);
    const postCounter = { count: 0 };
    installFetchRouter(new Map([[2, g1]]), postCounter);
    enableSolver(objA);
    const first = await runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true });
    expect(first.ok).toBe(true);
    const keyG1 = gridStorageKey(g1);

    useElectrostaticsStore.setState({ solverStatus: 'unavailable' });
    const prep = prepareExternalDxImport(smallDxText(7.5), 'race-clear.dx', defaultElectrostaticsRuntime);
    expect(prep.ok).toBe(true);
    const staged = useElectrostaticsStore.getState().pendingExternal!.grid;
    const dxKey = gridStorageKey(staged);
    expect(dxKey).not.toBe(keyG1);

    const gate = deferred();
    const reached = deferred();
    const wrappedRuntime: ElectrostaticsRuntime = {
      ...defaultElectrostaticsRuntime,
      applyTheme: async (opts) => {
        const res = await defaultElectrostaticsRuntime.applyTheme(opts);
        reached.resolve();
        await gate.promise;
        return res;
      },
    };

    const dxP = applyExternalDxImport(true, wrappedRuntime);
    await reached.promise;
    expect(domainEsColoring().fieldKey).toBe(dxKey);

    await clearElectrostaticsSurface(defaultElectrostaticsRuntime);
    gate.resolve();
    const res = await dxP;
    expect(res.ok).toBe(false);
    expect(res.error).toContain('superseded or cancelled');

    await new Promise((r) => setTimeout(r, 20));
    expect(useElectrostaticsStore.getState().applied).toBeNull();
    expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
    expect(useElectrostaticsStore.getState().jobStatus).toBe('idle');
    expect(electrostaticGridStore.pinned.has(dxKey)).toBe(false);
    expect(electrostaticGridStore.pinned.has(keyG1)).toBe(false);
    await expectNoEsSurface(objA);
  });

  it('external DX apply racing with a newer solver run never clobbers the newer applied grid or pins', async () => {
    const objA = await loadOneObject();
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    const g3 = makeSolverGrid(fpA, 6, -6);
    const postCounter = { count: 0 };
    installFetchRouter(new Map([[6, g3]]), postCounter);
    enableSolver(objA);
    useElectrostaticsStore.setState({ solverStatus: 'unavailable' });

    expect(prepareExternalDxImport(smallDxText(3.25), 'race-newer.dx', defaultElectrostaticsRuntime).ok).toBe(true);
    const dxKey = gridStorageKey(useElectrostaticsStore.getState().pendingExternal!.grid);

    const gate = deferred();
    const reached = deferred();
    const wrappedRuntime: ElectrostaticsRuntime = {
      ...defaultElectrostaticsRuntime,
      applyTheme: async (opts) => {
        const res = await defaultElectrostaticsRuntime.applyTheme(opts);
        reached.resolve();
        await gate.promise;
        return res;
      },
    };
    const dxP = applyExternalDxImport(true, wrappedRuntime);
    await reached.promise;
    expect(domainEsColoring().fieldKey).toBe(dxKey);

    enableSolver(objA);
    useElectrostaticsStore.setState({ pdie: 6 });
    const newer = await runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true });
    expect(newer.ok).toBe(true);
    const keyG3 = gridStorageKey(g3);

    gate.resolve();
    const dxRes = await dxP;
    expect(dxRes.ok).toBe(false);
    expect(dxRes.error).toContain('superseded or cancelled');

    const st = useElectrostaticsStore.getState();
    expect(st.applied?.fieldKey).toBe(keyG3);
    expect(st.applied?.sourceKind).toBe('solver');
    expect(st.themeAttached).toBe(true);
    expect(domainEsColoring().fieldKey).toBe(keyG3);
    expect(electrostaticGridStore.pinned.has(keyG3)).toBe(true);
    expect(electrostaticGridStore.pinned.has(dxKey)).toBe(false);
    await expectAdapterMatchesGrid(objA, g3, keyG3);
  });

  it('external DX applyTheme rejection rolls back candidate pin and keeps previous field/domain/colors', async () => {
    const objA = await loadOneObject();
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    const g1 = makeSolverGrid(fpA, 2, 0);
    const postCounter = { count: 0 };
    installFetchRouter(new Map([[2, g1]]), postCounter);
    enableSolver(objA);
    const first = await runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true });
    expect(first.ok).toBe(true);
    const keyG1 = gridStorageKey(g1);
    const beforeApplied = useElectrostaticsStore.getState().applied;
    const beforeSc = domainEsColoring();
    const beforeColors = await expectAdapterMatchesGrid(objA, g1, keyG1);

    useElectrostaticsStore.setState({ solverStatus: 'unavailable' });
    expect(prepareExternalDxImport(smallDxText(5.5), 'reject.dx', defaultElectrostaticsRuntime).ok).toBe(true);
    const dxKey = gridStorageKey(useElectrostaticsStore.getState().pendingExternal!.grid);

    const gate = deferred();
    const reached = deferred();
    const wrappedRuntime: ElectrostaticsRuntime = {
      ...defaultElectrostaticsRuntime,
      applyTheme: async () => {
        reached.resolve();
        await gate.promise;
        throw new Error('Simulated DX theme apply failure');
      },
    };

    const dxP = applyExternalDxImport(true, wrappedRuntime);
    await reached.promise;
    // While applyTheme is pending, old field stays pinned (ownership not committed early).
    expect(electrostaticGridStore.pinned.has(keyG1)).toBe(true);
    expect(electrostaticGridStore.pinned.has(dxKey)).toBe(true);
    gate.resolve();

    const res = await dxP;
    expect(res.ok).toBe(false);
    expect(res.error).toContain('Simulated DX theme apply failure');

    expect(electrostaticGridStore.pinned.has(dxKey)).toBe(false); // candidate pin rolled back
    expect(electrostaticGridStore.pinned.has(keyG1)).toBe(true); // previous field pin intact
    expect(useElectrostaticsStore.getState().applied).toBe(beforeApplied);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(true);
    expect(useElectrostaticsStore.getState().jobStatus).toBe('failed');
    expect(domainEsColoring()).toEqual(beforeSc);

    const afterColors = await expectAdapterMatchesGrid(objA, g1, keyG1);
    expect(afterColors).toEqual(beforeColors);
  });
});

describe('transactional pin/unpin ownership when applyTheme rejects during field-key transition', () => {
  it('applyTheme() rejecting G1 -> G2 transition restores candidate pin state and preserves G1 domain, pins and rep colors', async () => {
    const objA = await loadOneObject();
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    const g1 = makeSolverGrid(fpA, 2, 0);
    const g2 = makeSolverGrid(fpA, 4, 5);
    const postCounter = { count: 0 };
    installFetchRouter(new Map([[2, g1], [4, g2]]), postCounter);
    enableSolver(objA);

    const first = await runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true });
    expect(first.ok).toBe(true);
    const keyA = gridStorageKey(g1);
    const keyB = gridStorageKey(g2);
    expect(keyB).not.toBe(keyA);
    const beforeApplied = useElectrostaticsStore.getState().applied;
    const beforeSc = domainEsColoring();
    const beforeColors = await expectAdapterMatchesGrid(objA, g1, keyA);

    const clearThemeSpy = vi.fn(defaultElectrostaticsRuntime.clearTheme);
    const gate = deferred();
    const reached = deferred();
    const failingRuntime: ElectrostaticsRuntime = {
      ...defaultElectrostaticsRuntime,
      applyTheme: async () => {
        reached.resolve();
        await gate.promise;
        throw new Error('Theme backend failed during field-key transition');
      },
      clearTheme: clearThemeSpy,
    };

    useElectrostaticsStore.setState({ pdie: 4 });
    const runP = runElectrostaticsCalculation({ runtime: failingRuntime, forceSolver: true });
    await reached.promise;

    // Mid-transition: previous field still pinned and still mounted; candidate pinned only as eviction guard.
    expect(electrostaticGridStore.pinned.has(keyA)).toBe(true);
    expect(electrostaticGridStore.pinned.has(keyB)).toBe(true);
    expect(domainEsColoring().fieldKey).toBe(keyA);
    expect(useElectrostaticsStore.getState().applied?.fieldKey).toBe(keyA);

    gate.resolve();
    const res = await runP;
    expect(res.ok).toBe(false);
    expect(res.error?.code).not.toBe('cancelled');

    expect(electrostaticGridStore.pinned.has(keyB)).toBe(false); // candidate pin undone
    expect(electrostaticGridStore.pinned.has(keyA)).toBe(true); // old field never unpinned
    expect(useElectrostaticsStore.getState().applied).toBe(beforeApplied);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(true);
    expect(useElectrostaticsStore.getState().jobStatus).toBe('failed');
    expect(domainEsColoring()).toEqual(beforeSc);
    expect(clearThemeSpy).not.toHaveBeenCalled();

    const afterColors = await expectAdapterMatchesGrid(objA, g1, keyA);
    expect(afterColors).toEqual(beforeColors);
    const obj = domainObject(objA);
    const { f, domainRepRef } = setupAdapterForObject(objA, obj.atoms);
    await syncAdapterColoring(f, objA);
    expect(f.plugin.state.data.cells.get(domainRepRef).transform.params.colorTheme).toEqual({
      name: 'uniform',
      params: { value: 0x336699 },
    });
  });

  it('keeps candidate pinned after failed apply when candidate field was ALREADY pinned before the run', async () => {
    const objA = await loadOneObject();
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    const g1 = makeSolverGrid(fpA, 2, 0);
    const g2 = makeSolverGrid(fpA, 4, 3);
    const postCounter = { count: 0 };
    installFetchRouter(new Map([[2, g1], [4, g2]]), postCounter);
    enableSolver(objA);

    expect((await runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true })).ok).toBe(true);
    const keyA = gridStorageKey(g1);
    const keyB = gridStorageKey(g2);
    // Candidate already pinned by an independent owner before this run starts.
    electrostaticGridStore.put(g2);
    electrostaticGridStore.pin(keyB);

    const failingRuntime: ElectrostaticsRuntime = {
      ...defaultElectrostaticsRuntime,
      applyTheme: async () => {
        throw new Error('Immediate apply failure');
      },
    };
    useElectrostaticsStore.setState({ pdie: 4 });
    const res = await runElectrostaticsCalculation({ runtime: failingRuntime, forceSolver: true });
    expect(res.ok).toBe(false);

    expect(electrostaticGridStore.pinned.has(keyA)).toBe(true);
    expect(electrostaticGridStore.pinned.has(keyB)).toBe(true); // pre-existing pin restored/preserved
    expect(useElectrostaticsStore.getState().applied?.fieldKey).toBe(keyA);
    expect(domainEsColoring().fieldKey).toBe(keyA);
  });
});

describe('invalid current parameters while an older result is applied', () => {
  it('treats invalid draft parameters as drift (not drift-free), preserves applied theme/domain/adapter colors and refuses run', async () => {
    const objA = await loadOneObject();
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    const g1 = makeSolverGrid(fpA, 2, 0);
    const postCounter = { count: 0 };
    installFetchRouter(new Map([[2, g1]]), postCounter);
    enableSolver(objA);

    const first = await runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true });
    expect(first.ok).toBe(true);
    const keyA = gridStorageKey(g1);
    const beforeApplied = useElectrostaticsStore.getState().applied!;
    const beforeSc = domainEsColoring();
    const beforeColors = await expectAdapterMatchesGrid(objA, g1, keyA);
    expect(hasParameterDrift(beforeApplied)).toBe(false);
    expect(getParameterValidationError()).toBeNull();

    const baseline: Partial<ElectrostaticsStoreState> = {
      forcefield: 'AMBER',
      ph: 7,
      dropWater: true,
      pdie: 2,
      sdie: 78.54,
      ionicStrength: 0.15,
      temperature: 298.15,
      dimeText: '65, 65, 65',
      fglenText: '',
      cglenText: '',
    };
    const invalidDrafts: Array<Partial<ElectrostaticsStoreState>> = [
      { dimeText: '65, nope, 65' },
      { dimeText: '65, 65' },
      { dimeText: '5, 65, 65' },
      { dimeText: '1000, 65, 65' },
      { pdie: 0 },
      { pdie: -2 },
      { pdie: Number.NaN },
      { ionicStrength: -0.1 },
      { ionicStrength: 11 },
      { ph: 15 },
      { ph: -1 },
      { ph: Number.NaN },
      { fglenText: '10, 0, 10' },
      { cglenText: '20, -5, 20' },
      { temperature: 0 },
    ];

    const applySpy = vi.spyOn(defaultElectrostaticsRuntime, 'applyTheme');
    for (const patch of invalidDrafts) {
      useElectrostaticsStore.setState({ ...baseline, ...patch });
      expect(getParameterValidationError(), JSON.stringify(patch)).toEqual(expect.any(String));
      expect(hasParameterDrift(useElectrostaticsStore.getState().applied!), JSON.stringify(patch)).toBe(true);

      // Neither memory-cache path nor forced solver path may apply or submit with invalid inputs.
      const fromCachePath = await runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime });
      expect(fromCachePath.ok).toBe(false);
      expect(fromCachePath.error?.code).toBe('invalid_parameters');

      const forced = await runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true });
      expect(forced.ok).toBe(false);
      expect(forced.error?.code).toBe('invalid_parameters');

      expect(useElectrostaticsStore.getState().applied).toBe(beforeApplied);
      expect(useElectrostaticsStore.getState().themeAttached).toBe(true);
      expect(domainEsColoring()).toEqual(beforeSc);
      expect(domainEsColoring().fieldKey).toBe(keyA);
      expect(electrostaticGridStore.pinned.has(keyA)).toBe(true);
    }

    expect(applySpy).not.toHaveBeenCalled();
    expect(postCounter.count).toBe(1); // zero new solver POSTs for any invalid draft
    const afterColors = await expectAdapterMatchesGrid(objA, g1, keyA);
    expect(afterColors).toEqual(beforeColors);

    // Restoring valid, matching parameters clears both validation error and drift.
    useElectrostaticsStore.setState(baseline);
    expect(getParameterValidationError()).toBeNull();
    expect(hasParameterDrift(useElectrostaticsStore.getState().applied!)).toBe(false);

    // Valid non-matching parameter change is still plain parameter drift (not invalid).
    useElectrostaticsStore.setState({ pdie: 4 });
    expect(getParameterValidationError()).toBeNull();
    expect(hasParameterDrift(useElectrostaticsStore.getState().applied!)).toBe(true);
  });
});
