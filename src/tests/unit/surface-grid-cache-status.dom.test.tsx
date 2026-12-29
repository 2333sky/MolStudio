/** @vitest-environment jsdom */
import { electrostaticsSurfaceLayers, hydrophobicitySurfaceLayers } from '@/domain/surfaceColoring';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const idb = vi.hoisted(() => ({
  es: new Map<string, any>(),
  mlp: new Map<string, any>(),
  esSaveResult: true,
  mlpSaveResult: true,
  esSaveError: null as Error | null,
  mlpSaveError: null as Error | null,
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
  loadEsGridFromCache: vi.fn(async (key: string) => {
    const entry = idb.es.get(key);
    return entry ? { ...entry, grid: { ...entry.grid, values: new Float32Array(entry.grid.values) } } : null;
  }),
  saveMlpGridToCache: vi.fn(async (key: string, field: any) => {
    if (idb.mlpSaveError) throw idb.mlpSaveError;
    if (!idb.mlpSaveResult) return false;
    idb.mlp.set(key, {
      key,
      origin: [...field.origin],
      spacing: field.spacing,
      dimensions: [...field.dimensions],
      values: Array.from(field.values as ArrayLike<number>),
      savedAt: '2026-12-01T00:00:00.000Z',
    });
    return true;
  }),
  loadMlpGridFromCache: vi.fn(async (key: string) => {
    const entry = idb.mlp.get(key);
    return entry ? { ...entry, values: new Float32Array(entry.values) } : null;
  }),
}));

import {
  computeElectrostaticCacheKey,
  sampleTrilinear,
  type ElectrostaticGridV1,
  type ElectrostaticJobSnapshot,
} from '@/domain/electrostatics';
import {
  clearMlpGrids,
  getMlpGrid,
  isMlpFieldConsistentWithKey,
  mlpGridStorageKey,
  sampleMlpField,
} from '@/domain/mlpField';
import ElectrostaticsPanel from '@/graphics/electrostatics/ElectrostaticsPanel';
import HydrophobicityPanel from '@/graphics/surfaceProperties/hydrophobicity/HydrophobicityPanel';
import { SurfaceColorKey } from '@/components/viewport/SurfaceColorKey';
import {
  STALE_CACHE_MESSAGE,
  applyExternalDxImport,
  handleElectrostaticsSceneRecall,
  prepareExternalDxImport,
  resetElectrostaticsStateForTests,
} from '@/graphics/electrostatics/controller';
import { defaultElectrostaticsRuntime } from '@/graphics/electrostatics/runtime';
import { electrostaticGridStore } from '@/graphics/electrostatics/sampling';
import { useElectrostaticsStore } from '@/graphics/electrostatics/store';
import {
  persistEsGridCache,
  persistMlpGridCache,
  resetSurfaceGridStatusForTests,
  setSurfaceGridCacheStatus,
} from '@/persistence/surfaceGridStatus';
import { getSurfaceGridCacheStatus } from '@/persistence/surfaceGridStatus';
import { saveEsGridToCache, saveMlpGridToCache } from '@/persistence/surfaceGrids';
import { session, useStudio } from '@/stores/studioStore';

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

function makeSolverGrid(
  structureFingerprint: string,
  prepSummary?: NonNullable<NonNullable<ElectrostaticGridV1['provenance']>['prepSummary']>,
): ElectrostaticGridV1 {
  const prepParams = { ...PREP_PARAMS };
  const solverParams = { ...SOLVER_PARAMS };
  return {
    formatVersion: 1,
    origin: [-12, -12, -12],
    spacing: [12, 12, 12],
    dimensions: [3, 3, 3],
    units: 'kT/e',
    values: Array.from({ length: 27 }, (_, i) => ((i * 7) % 19) - 9 + i * 0.125),
    structureFingerprint,
    prepParams,
    solver: { name: 'APBS', version: '3.5.0', parameters: solverParams },
    createdAt: '2026-12-01T12:00:00.000Z',
    cacheKey: computeElectrostaticCacheKey({
      structureFingerprint,
      prepParams,
      solverVersion: '3.5.0',
      solverParameters: solverParams,
    }),
    provenance: {
      generator: 'apbs-solver',
      pdb2pqrVersion: '3.8.0',
      ...(prepSummary ? { prepSummary } : {}),
    },
  };
}

function makeSnapshot(jobId: string, grid: ElectrostaticGridV1): ElectrostaticJobSnapshot {
  return {
    jobId,
    status: 'succeeded',
    stage: 'solve',
    cacheKey: grid.cacheKey,
    structureFingerprint: grid.structureFingerprint,
    prepParams: grid.prepParams,
    solverParameters: grid.solver.parameters,
    createdAt: '2026-12-01T12:00:00.000Z',
    startedAt: '2026-12-01T12:00:01.000Z',
    finishedAt: '2026-12-01T12:00:05.000Z',
    error: null,
    grid: grid as unknown as ElectrostaticJobSnapshot['grid'],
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

function domainEs() {
  const layer = electrostaticsSurfaceLayers(useStudio.getState().surfaceColoring)[0];
  if (!layer) throw new Error('Expected ES surfaceColoring layer');
  return layer;
}

function domainMlp() {
  const layer = hydrophobicitySurfaceLayers(useStudio.getState().surfaceColoring).find(
    (l) => l.scaleId === 'mlp' && l.fieldKey,
  );
  if (!layer || !layer.fieldKey) {
    throw new Error('Expected MLP hydrophobicity surfaceColoring layer');
  }
  return layer as typeof layer & { fieldKey: string };
}

beforeEach(async () => {
  window.localStorage.clear();
  cleanup();
  resetElectrostaticsStateForTests();
  resetSurfaceGridStatusForTests();
  electrostaticGridStore.clear();
  clearMlpGrids();
  idb.es.clear();
  idb.mlp.clear();
  idb.esSaveResult = true;
  idb.mlpSaveResult = true;
  idb.esSaveError = null;
  idb.mlpSaveError = null;
  vi.mocked(saveEsGridToCache).mockClear();
  vi.mocked(saveMlpGridToCache).mockClear();
  await session.newProject();
  useElectrostaticsStore.setState({ solverUrl: 'http://127.0.0.1:8795', solverToken: '' });
  vi.stubGlobal('fetch', vi.fn(async () => {
    throw new Error('Unexpected network call in test');
  }));
});

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetElectrostaticsStateForTests();
  resetSurfaceGridStatusForTests();
  electrostaticGridStore.clear();
  clearMlpGrids();
  await session.newProject();
});

describe('P1-8 surface grid persistence failure handling and superseded-write guard', () => {
  it('handles false and thrown QuotaExceededError for ES and MLP without throwing, and stale async writes never overwrite newer restoring/missing state', async () => {
    const grid = makeSolverGrid('sha256:' + '1'.repeat(64));
    const field = { origin: [0, 0, 0] as [number, number, number], spacing: 1, dimensions: [2, 2, 2] as [number, number, number], values: new Float32Array(8).fill(0.5) };

    // false resolution -> unpersisted
    idb.esSaveResult = false;
    expect(await persistEsGridCache('es-k1', grid)).toBe(false);
    expect(getSurfaceGridCacheStatus('es-k1')?.state).toBe('unpersisted');
    idb.mlpSaveResult = false;
    expect(await persistMlpGridCache('mlp-k1', field)).toBe(false);
    expect(getSurfaceGridCacheStatus('mlp-k1')?.state).toBe('unpersisted');

    // thrown QuotaExceededError -> unpersisted (caught, never rethrown)
    idb.esSaveError = new DOMException('Quota exceeded', 'QuotaExceededError');
    expect(await persistEsGridCache('es-k2', grid)).toBe(false);
    expect(getSurfaceGridCacheStatus('es-k2')?.state).toBe('unpersisted');
    idb.mlpSaveError = new DOMException('Quota exceeded', 'QuotaExceededError');
    expect(await persistMlpGridCache('mlp-k2', field)).toBe(false);
    expect(getSurfaceGridCacheStatus('mlp-k2')?.state).toBe('unpersisted');

    // true resolution -> persisted, IDB payload holds real values
    idb.esSaveResult = true;
    idb.esSaveError = null;
    expect(await persistEsGridCache('es-k3', grid)).toBe(true);
    expect(getSurfaceGridCacheStatus('es-k3')?.state).toBe('persisted');
    idb.mlpSaveResult = true;
    idb.mlpSaveError = null;
    expect(await persistMlpGridCache('mlp-k3', field)).toBe(true);
    expect(getSurfaceGridCacheStatus('mlp-k3')?.state).toBe('persisted');

    // Superseded slow write finishing false after status moved to 'restoring'/'missing'.
    let releaseSave!: (ok: boolean) => void;
    vi.mocked(saveEsGridToCache).mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { releaseSave = resolve; }),
    );
    const pending = persistEsGridCache('es-race', grid);
    setSurfaceGridCacheStatus('es-race', 'missing', 'later recall failed');
    releaseSave(false);
    expect(await pending).toBe(false);
    expect(getSurfaceGridCacheStatus('es-race')?.state).toBe('missing');
  });
});

describe('P1-8 ES cache status feedback, legend consistency and recovery entry points', () => {
  function stubSolverAndRecoverability(grid: ElectrostaticGridV1) {
    let jobAvailable = true;
    let postCount = 0;
    let jobGetCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/capabilities')) {
        return jsonRes({ available: true, missing: [], reasons: [], versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' } });
      }
      if (url.endsWith('/v1/electrostatics/jobs') && method === 'POST') {
        postCount++;
        const jobId = `job-p18-${postCount}`;
        return jsonRes({ jobId, status: 'succeeded', cacheKey: grid.cacheKey, cacheHit: false, job: makeSnapshot(jobId, grid) }, 200);
      }
      if (url.endsWith('/values.f32')) {
        return binRes(new Float32Array(grid.values as number[]).buffer);
      }
      if (url.includes('/v1/electrostatics/jobs/') && method === 'GET') {
        jobGetCount++;
        if (!jobAvailable) return jsonRes({ code: 'job_not_found', message: 'Job result expired' }, 404);
        return jsonRes(makeSnapshot('job-p18-old', grid));
      }
      throw new Error(`Unexpected fetch ${method} ${url}`);
    }));
    return {
      setJobAvailable: (v: boolean) => { jobAvailable = v; },
      getPostCount: () => postCount,
      getJobGetCount: () => jobGetCount,
    };
  }

  it('unpersisted (save false) stays displayable from memory with matching legend/cache state; missing after memory+IDB loss and unavailable Job hides legend and recovers via Recalculate', async () => {
    await session.openPdbText(makePdb(0, 'ALA'), 'protA');
    const objA = session.listElectrostaticsObjects()[0]!.objectId;
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    const grid = makeSolverGrid(fpA);
    const net = stubSolverAndRecoverability(grid);

    idb.esSaveResult = false; // quota / storage full: IndexedDB write resolves false
    render(
      <>
        <ElectrostaticsPanel />
        <SurfaceColorKey />
      </>,
    );

    await waitFor(() => expect((screen.getByTestId('es-calculate') as HTMLButtonElement).disabled).toBe(false), { timeout: 5000 });
    fireEvent.click(screen.getByTestId('es-calculate'));

    const legend = await screen.findByTestId('electrostatics-legend');
    const sc = domainEs();
    const key = sc.fieldKey;
    expect(key).toMatch(/^esg:/);
    expect(sc.targetObjectId).toBe(objA);
    expect(sc.structureFingerprint).toBe(fpA);

    // Legend and cache banner both reflect 'unpersisted' while actual grid is displayable from memory.
    await screen.findByTestId('es-cache-status');
    await waitFor(() => {
      expect(screen.getByTestId('es-cache-status').getAttribute('data-state')).toBe('unpersisted');
      expect(screen.getByTestId('electrostatics-legend').getAttribute('data-cache-state')).toBe('unpersisted');
    });
    expect(idb.es.size).toBe(0); // never persisted to browser storage
    expect(screen.getByTestId('es-cache-status').textContent).toContain('displayable from memory');
    expect(legend.getAttribute('data-source-verified')).toBe('true');
    expect(useElectrostaticsStore.getState().themeAttached).toBe(true);
    const sampler = electrostaticGridStore.peek(key)!;
    expect(sampler).toBeDefined();
    for (const p of [[0, 0, 0], [1.5, 0.5, 0.2], [-4, 3, 2]] as Array<[number, number, number]>) {
      expect(sampler.sample(p[0], p[1], p[2])).toBeCloseTo(sampleTrilinear(grid, p[0], p[1], p[2], { outside: 'clamp' }), 8);
    }

    // Now memory is evicted, IndexedDB is cleared/empty, and the solver Job result is gone (404).
    net.setJobAvailable(false);
    electrostaticGridStore.clear();
    idb.es.clear();
    await act(async () => {
      await handleElectrostaticsSceneRecall(defaultElectrostaticsRuntime);
    });

    expect(getSurfaceGridCacheStatus(key)?.state).toBe('missing');
    expect(net.getJobGetCount()).toBeGreaterThan(0); // Job recovery path actually attempted
    expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
    expect(useElectrostaticsStore.getState().staleInfo).toBe(STALE_CACHE_MESSAGE);
    expect(electrostaticGridStore.has(key)).toBe(false);
    expect(screen.queryByTestId('electrostatics-legend')).toBeNull();
    const cacheBanner = await screen.findByTestId('es-cache-status');
    expect(cacheBanner.getAttribute('data-state')).toBe('missing');
    expect(cacheBanner.textContent).toContain('could not be restored');
    expect(screen.getByTestId('es-stale').textContent).toContain(STALE_CACHE_MESSAGE);
    // Recovery entries exist and are interactive: Recalculate button + Import .dx input.
    const recalcBtn = screen.getByTestId('es-calculate') as HTMLButtonElement;
    expect(recalcBtn.disabled).toBe(false);
    expect(screen.getByTestId('es-dx-input')).toBeTruthy();

    // Click Recalculate -> real solver request restores grid, theme and legend with exact values.
    idb.esSaveResult = true;
    fireEvent.click(recalcBtn);
    await waitFor(() => expect(screen.getByTestId('electrostatics-legend').getAttribute('data-cache-state')).toBe('persisted'), { timeout: 5000 });
    expect(net.getPostCount()).toBeGreaterThanOrEqual(2);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(true);
    expect(useElectrostaticsStore.getState().staleInfo).toBeNull();
    expect(screen.queryByTestId('es-cache-status')).toBeNull(); // persisted state needs no warning banner
    const restoredKey = domainEs().fieldKey;
    const restoredSampler = electrostaticGridStore.peek(restoredKey)!;
    for (const p of [[0, 0, 0], [1.5, 0.5, 0.2], [3, -2, 1]] as Array<[number, number, number]>) {
      expect(restoredSampler.sample(p[0], p[1], p[2])).toBeCloseTo(sampleTrilinear(grid, p[0], p[1], p[2], { outside: 'clamp' }), 8);
    }
  });

  it('ES save throwing QuotaExceededError also produces unpersisted (not missing) and keeps domain coloring and legend aligned', async () => {
    await session.openPdbText(makePdb(0, 'ALA'), 'protA');
    const objA = session.listElectrostaticsObjects()[0]!.objectId;
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    const grid = makeSolverGrid(fpA);
    stubSolverAndRecoverability(grid);
    idb.esSaveError = new DOMException('QuotaExceededError', 'QuotaExceededError');

    render(
      <>
        <ElectrostaticsPanel />
        <SurfaceColorKey />
      </>,
    );
    await waitFor(() => expect((screen.getByTestId('es-calculate') as HTMLButtonElement).disabled).toBe(false), { timeout: 5000 });
    fireEvent.click(screen.getByTestId('es-calculate'));

    await screen.findByTestId('electrostatics-legend');
    const sc = domainEs();
    await waitFor(() => expect(getSurfaceGridCacheStatus(sc.fieldKey)?.state).toBe('unpersisted'));
    expect(screen.getByTestId('es-cache-status').getAttribute('data-state')).toBe('unpersisted');
    expect(screen.getByTestId('electrostatics-legend').getAttribute('data-cache-state')).toBe('unpersisted');
    expect(useElectrostaticsStore.getState().themeAttached).toBe(true);
    expect(electrostaticGridStore.has(sc.fieldKey)).toBe(true);
  });

  it('external OpenDX legend marks source unverified and prepSummary distinguishes verified heavy-atom matching from unverified retention', async () => {
    await session.openPdbText(makePdb(0, 'ALA'), 'protA');
    const objA = session.listElectrostaticsObjects()[0]!.objectId;
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    useElectrostaticsStore.setState({ targetObjectId: objA, solverStatus: 'unavailable' });

    render(<SurfaceColorKey />);
    const prep = prepareExternalDxImport(smallDxText(), 'user-grid.dx', defaultElectrostaticsRuntime);
    expect(prep.ok).toBe(true);
    let appliedOk = false;
    await act(async () => {
      const res = await applyExternalDxImport(true, defaultElectrostaticsRuntime);
      appliedOk = res.ok;
    });
    expect(appliedOk).toBe(true);

    const legend = await screen.findByTestId('electrostatics-legend');
    expect(legend.getAttribute('data-source-kind')).toBe('external-dx');
    expect(legend.getAttribute('data-source-verified')).toBe('false');
    const extProv = screen.getByTestId('electrostatics-legend-provenance').textContent ?? '';
    expect(extProv).toContain('External OpenDX grid (user-imported)');
    expect(extProv).toContain('Source structure unverified (external OpenDX)');
    expect(extProv).toContain('user-grid.dx');
    expect(domainEs().structureFingerprint).toBe('unassigned');
    expect(domainEs().targetFingerprint).toBe(fpA);

    // Verified heavy-atom prep summary vs unverified prep summary.
    const verifiedGrid = makeSolverGrid(fpA, {
      inputAtomCount: 20,
      pqrAtomCount: 19,
      inputHeavyAtomCount: 10,
      pqrHeavyAtomCount: 8,
      droppedAtomCount: 2,
      atomRetentionVerified: true,
      warnings: [],
    });
    await act(async () => {
      await session.applyElectrostaticsSurfaceTheme({
        grid: verifiedGrid,
        objectIds: [objA],
        paletteId: 'red-white-blue',
        rangeR: 12,
        sourceKind: 'solver',
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('electrostatics-legend-provenance').textContent).toContain('PDB2PQR heavy atoms: 2 dropped (verified');
    });
    expect(screen.getByTestId('electrostatics-legend').getAttribute('data-source-verified')).toBe('true');

    const unverifiedGrid = makeSolverGrid(fpA, {
      inputAtomCount: 20,
      pqrAtomCount: 19,
      droppedAtomCount: null,
      atomRetentionVerified: false,
      warnings: ['Atom correspondence ambiguous after residue renaming'],
    });
    await act(async () => {
      await session.applyElectrostaticsSurfaceTheme({
        grid: unverifiedGrid,
        objectIds: [objA],
        paletteId: 'red-white-blue',
        rangeR: 12,
        sourceKind: 'solver',
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('electrostatics-legend-provenance').textContent).toContain('PDB2PQR atom retention unverified (19/20 total atoms)');
    });
    expect(screen.getByTestId('electrostatics-legend-provenance').textContent).toContain('Warning: Atom correspondence ambiguous after residue renaming');
    expect(screen.getByTestId('electrostatics-legend-provenance').textContent).not.toContain('(verified');
  });
});

describe('P1-8 MLP cache status feedback and Recalculate recovery', () => {
  const samplePoints: Array<[number, number, number]> = [
    [1.2, -1.5, 0.8],
    [1.5, 0, 0],
    [5.0, -1.5, 0.8],
    [0.4, 0.3, 0.2],
  ];

  it('MLP save false marks unpersisted with legend still shown; after memory + IDB loss marks missing with recovery button, which recomputes exact MLP values and restores legend', async () => {
    await session.openPdbText(makePdb(0, 'ALA'), 'protA');
    idb.mlpSaveResult = false;

    render(
      <>
        <HydrophobicityPanel />
        <SurfaceColorKey />
      </>,
    );

    await act(async () => {
      await session.setHydrophobicitySurface({ scaleId: 'mlp', target: 'all' });
    });
    const sc = domainMlp();
    const fieldKey = sc.fieldKey;
    expect(fieldKey).toMatch(/^mlp:v2:/);
    const originalField = getMlpGrid(fieldKey)!;
    expect(originalField).toBeDefined();
    const expectedSamples = samplePoints.map(([x, y, z]) => sampleMlpField(originalField, x, y, z));
    expect(expectedSamples.some((v) => Math.abs(v) > 1e-4)).toBe(true);

    await waitFor(() => expect(getSurfaceGridCacheStatus(fieldKey)?.state).toBe('unpersisted'));
    expect(idb.mlp.size).toBe(0);
    const unpersistedBanner = await screen.findByTestId('hydrophob-cache-status');
    expect(unpersistedBanner.getAttribute('data-state')).toBe('unpersisted');
    expect(unpersistedBanner.textContent).toContain('currently displayed from memory');
    expect(screen.getByTestId('hydrophobicity-legend').getAttribute('data-cache-state')).toBe('unpersisted');
    expect(screen.getByTestId('hydrophobicity-legend').getAttribute('data-scale-id')).toBe('mlp');
    expect(screen.queryByTestId('hydrophob-recalculate')).toBeNull();

    // Simulate browser storage cleared + in-memory MLP cache evicted.
    clearMlpGrids();
    idb.mlp.clear();
    await act(async () => {
      await session.restoreMlpSurfaceGridForCurrentDomain();
    });

    expect(getMlpGrid(fieldKey)).toBeUndefined();
    expect(getSurfaceGridCacheStatus(fieldKey)?.state).toBe('missing');
    expect(screen.queryByTestId('hydrophobicity-legend')).toBeNull();
    const missingBanner = await screen.findByTestId('hydrophob-cache-status');
    expect(missingBanner.getAttribute('data-state')).toBe('missing');
    expect(missingBanner.textContent).toContain('could not be restored');
    const recalc = screen.getByTestId('hydrophob-recalculate') as HTMLButtonElement;
    expect(recalc.disabled).toBe(false);
    // Domain hydrophobicity surface state stays active so recovery repaints the same surface.
    expect(domainMlp().fieldKey).toBe(fieldKey);

    // Recovery via the panel's Recalculate MLP button.
    idb.mlpSaveResult = true;
    fireEvent.click(recalc);
    await waitFor(() => expect(screen.queryByTestId('hydrophobicity-legend')).not.toBeNull(), { timeout: 5000 });
    await waitFor(() => expect(screen.queryByTestId('hydrophob-cache-status')).toBeNull());
    expect(screen.getByTestId('hydrophobicity-legend').getAttribute('data-cache-state')).toBe('persisted');

    const restoredKey = domainMlp().fieldKey;
    expect(restoredKey).toBe(fieldKey); // deterministic content-addressed key for identical atoms
    const restored = getMlpGrid(restoredKey)!;
    expect(isMlpFieldConsistentWithKey(restored, restoredKey)).toBe(true);
    expect(mlpGridStorageKey(restored)).toBe(fieldKey);
    samplePoints.forEach(([x, y, z], i) => {
      expect(sampleMlpField(restored, x, y, z)).toBeCloseTo(expectedSamples[i]!, 5);
    });
    // And now persisted into browser storage for future reloads.
    await waitFor(() => expect(idb.mlp.has(restoredKey)).toBe(true));
  });

  it('MLP save throwing QuotaExceededError is caught and surfaced as unpersisted while legend and field remain available', async () => {
    await session.openPdbText(makePdb(0, 'ALA'), 'protA');
    idb.mlpSaveError = new DOMException('QuotaExceededError', 'QuotaExceededError');

    render(
      <>
        <HydrophobicityPanel />
        <SurfaceColorKey />
      </>,
    );
    await act(async () => {
      await session.setHydrophobicitySurface({ scaleId: 'mlp', target: 'all' });
    });
    const fieldKey = domainMlp().fieldKey;
    await waitFor(() => expect(getSurfaceGridCacheStatus(fieldKey)?.state).toBe('unpersisted'));
    expect(screen.getByTestId('hydrophob-cache-status').getAttribute('data-state')).toBe('unpersisted');
    expect(screen.getByTestId('hydrophobicity-legend').getAttribute('data-cache-state')).toBe('unpersisted');
    expect(isMlpFieldConsistentWithKey(getMlpGrid(fieldKey), fieldKey)).toBe(true);
  });
});
