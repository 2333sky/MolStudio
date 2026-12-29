import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const idb = vi.hoisted(() => ({ es: new Map<string, unknown>() }));

vi.mock('@/persistence/surfaceGrids', () => ({
  saveEsGridToCache: vi.fn(async (key: string, grid: { values: ArrayLike<number> }, meta?: unknown) => {
    idb.es.set(key, { key, grid: { ...grid, values: Array.from(grid.values) }, meta });
    return true;
  }),
  loadEsGridFromCache: vi.fn(async (key: string) => idb.es.get(key) ?? null),
  saveMlpGridToCache: vi.fn(async () => true),
  loadMlpGridFromCache: vi.fn(async () => null),
}));

import {
  cloneFieldReports,
  computeElectrostaticCacheKey,
  createExternalDxReport,
  electrostaticsReportToJson,
  normalizeFieldReport,
  normalizeFieldReports,
  parseDxGrid,
  type ElectrostaticFieldReport,
  type ElectrostaticGridV1,
  type ElectrostaticJobSnapshot,
} from '@/domain/electrostatics';
import {
  STALE_PARAMS_MESSAGE,
  hasParameterDrift,
  recolorElectrostaticsDisplay,
  resetElectrostaticsStateForTests,
  runElectrostaticsCalculation,
} from '@/graphics/electrostatics/controller';
import { defaultElectrostaticsRuntime } from '@/graphics/electrostatics/runtime';
import { useElectrostaticsStore } from '@/graphics/electrostatics/store';
import {
  buildDomainFromProject,
  parseProjectJson,
} from '@/persistence/project';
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

function makeReport(seed = 0): ElectrostaticFieldReport {
  return {
    reportVersion: 1,
    sourceKind: 'solver',
    input: {
      sha256: `sha256-input-${seed}`,
      format: 'pdb',
      atomCount: 327,
      heavyAtomCount: 327,
      hydrogenCount: 0,
      residueCount: 46,
      chainCount: 1,
    },
    prepared: {
      atomCount: 650 + seed,
      heavyAtomCount: 327,
      hydrogenCount: 323,
      addedHydrogenCount: 323,
      droppedHeavyAtomCount: 2,
      unmatchedHeavyCount: 2,
      residueCount: 46,
    },
    tools: {
      pdb2pqr: { version: '3.8.0', argv: ['pdb2pqr', '--ff=AMBER', 'in.pdb', 'out.pqr'] },
      apbs: { version: '3.5.0', argv: ['apbs', 'in.apbs'] },
    },
    parameters: { prep: { ...PREP_PARAMS }, solver: { ...SOLVER_PARAMS, dime: [...SOLVER_PARAMS.dime] } },
    units: {
      length: 'angstrom',
      potential: 'kT/e',
      bohrToAngstrom: 0.529177210903,
      temperatureUnit: 'K',
      dxLengthUnits: 'angstrom',
      dxUnitsHeader: null,
      unitSource: 'solver',
    },
    grid: {
      origin: [-12.5, -12.5, -12.5],
      spacing: [0.5, 0.5, 0.5],
      dimensions: [65, 65, 65],
      voxelCount: 65 * 65 * 65,
      dtype: 'float32',
      byteOrder: 'little',
      valuesOrder: 'x-outer, y-middle, z-fastest ((i*ny + j)*nz + k)',
      units: 'kT/e',
      dxSha256: 'sha256-dx',
    },
    warnings: ['PDB2PQR warning: residue HIS protonation state assumed'],
    diff: {
      unmatched: [
        { chain: 'A', resSeq: 10, iCode: 'A', resName: 'HOH', atomName: 'O', atomClass: 'heavy', reason: 'drop-water' },
        { chain: 'B', resSeq: 4, iCode: '', resName: 'GLU', atomName: 'OE2', atomClass: 'heavy', reason: 'not-in-pqr' },
      ],
      unmatchedTotal: 2,
      unmatchedTruncated: false,
      renamed: [
        { chain: 'A', resSeq: 10, iCode: 'A', fromResName: 'HIS', toResName: 'HIE', fromAtomName: 'H', toAtomName: 'HE2' },
      ],
      renamedTotal: 1,
      renamedTruncated: false,
      added: [
        { chain: 'A', resSeq: 3, iCode: '', resName: 'ALA', atomName: 'HB1', isHydrogen: true },
      ],
      addedTotal: 1,
      addedHydrogenCount: 1,
      addedHeavyCount: 0,
      addedTruncated: false,
      unverified: [
        {
          chain: 'A', resSeq: 300, iCode: '', resName: 'ZN', componentClass: 'metal',
          status: 'unverified', outcome: 'retained', reason: 'non-polymer HETATM not parameter-verified',
        },
      ],
      unverifiedTotal: 1,
      unverifiedTruncated: false,
    },
  };
}

function makePdb(): string {
  const rows: string[] = [];
  let serial = 1;
  for (const [resi, dx] of [['1', 0], ['2', 3.8]] as const) {
    for (const [name, ox, oy, oz, elem] of [
      ['N', 0, 0, 0, 'N'],
      ['CA', 1.5, 0, 0, 'C'],
      ['C', 2.5, 1.2, 0, 'C'],
      ['O', 3.5, 1.0, 0.4, 'O'],
      ['CB', 1.2, -1.5, 0.8, 'C'],
    ] as const) {
      rows.push(
        `ATOM  ${String(serial++).padStart(5)}  ${name.padEnd(3)} ALA A${resi.padStart(4)}    ${(dx + ox).toFixed(3).padStart(8)}${oy.toFixed(3).padStart(8)}${oz.toFixed(3).padStart(8)}  1.00 20.00          ${elem}  `,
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

function makeSolverGrid(structureFingerprint: string, report: ElectrostaticFieldReport, seed = 0): ElectrostaticGridV1 {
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
    provenance: {
      generator: 'apbs-solver',
      pdb2pqrVersion: '3.8.0',
      report,
    },
  };
}

function makeSnapshot(jobId: string, grid: ElectrostaticGridV1, fp: string, includeInlineReport = true): ElectrostaticJobSnapshot {
  const { values: _values, ...metaGrid } = grid;
  const snap: ElectrostaticJobSnapshot = {
    jobId,
    status: 'succeeded',
    stage: 'solve',
    cacheKey: grid.cacheKey,
    structureFingerprint: grid.structureFingerprint || fp,
    prepParams: grid.prepParams ?? PREP_PARAMS,
    solverParameters: grid.solver.parameters ?? SOLVER_PARAMS,
    createdAt: '2026-12-01T12:00:00.000Z',
    startedAt: '2026-12-01T12:00:01.000Z',
    finishedAt: '2026-12-01T12:00:05.000Z',
    error: null,
    grid: includeInlineReport ? (metaGrid as ElectrostaticJobSnapshot['grid']) : ({ ...(metaGrid as Record<string, unknown>), provenance: undefined } as ElectrostaticJobSnapshot['grid']),
    report: grid.provenance?.report ?? null,
  };
  return snap;
}

function jsonRes(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, statusText: 'OK', json: async () => body, text: async () => JSON.stringify(body) } as unknown as Response;
}

function binRes(buf: ArrayBuffer): Response {
  return { ok: true, status: 200, statusText: 'OK', arrayBuffer: async () => buf } as unknown as Response;
}

function activeFieldKey(): string {
  const sc = useStudio.getState().surfaceColoring as { layers?: Record<string, { kind: string; layerId: string; fieldKey?: string }>; activeLayerId?: string | null };
  const list = Object.values(sc?.layers ?? {}).filter((l) => l.kind === 'electrostatics');
  const layer = list.find((l) => l.layerId === sc.activeLayerId) ?? list[0];
  if (!layer?.fieldKey) throw new Error(`Expected electrostatics surface layer, got ${JSON.stringify(sc)}`);
  return layer.fieldKey;
}

beforeEach(async () => {
  resetElectrostaticsStateForTests();
  await session.newProject();
  idb.es.clear();
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected network call'); }));
  useElectrostaticsStore.setState({ solverUrl: 'http://stub.local:8795', solverToken: '' });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetElectrostaticsStateForTests();
  await session.newProject();
});

describe('Electrostatic field report helpers and schema', () => {
  it('normalizes v1 solver reports without losing fields and rejects malformed versions', () => {
    const report = makeReport(1);
    const norm = normalizeFieldReport(JSON.parse(JSON.stringify(report)))!;
    expect(norm).toEqual(report);
    norm.diff.unmatched[0]!.resSeq = 999;
    expect(report.diff.unmatched[0]!.resSeq).toBe(10);

    expect(normalizeFieldReport({ ...report, reportVersion: 2 })).toBeNull();
    expect(normalizeFieldReport({ ...report, sourceKind: 'guess' })).toBeNull();
    expect(normalizeFieldReport({ ...report, grid: { ...report.grid, origin: [1, 2] } })).toBeNull();
    expect(normalizeFieldReport(null)).toBeNull();

    const json = electrostaticsReportToJson(report);
    expect(json.endsWith('\n')).toBe(true);
    expect(normalizeFieldReport(JSON.parse(json))).toEqual(report);
  });

  it('createExternalDxReport never fabricates solver provenance, hashes or counts', () => {
    const grid = parseDxGrid(smallDxText(), { lengthUnits: 'angstrom', structureFingerprint: 'sha256:ext' });
    const rep = createExternalDxReport(grid, { fileName: 'user.dx' });
    expect(rep.reportVersion).toBe(1);
    expect(rep.sourceKind).toBe('external-dx');
    expect(rep.tools.pdb2pqr).toEqual({ version: null, argv: null });
    expect(rep.tools.apbs).toEqual({ version: null, argv: null });
    expect(rep.parameters).toEqual({ prep: null, solver: null });
    expect(rep.input).toEqual({
      sha256: null, format: null, atomCount: null, heavyAtomCount: null,
      hydrogenCount: null, residueCount: null, chainCount: null,
    });
    for (const v of Object.values(rep.prepared)) expect(v).toBeNull();
    expect(rep.grid.origin).toEqual(grid.origin);
    expect(rep.grid.spacing).toEqual(grid.spacing);
    expect(rep.grid.dimensions).toEqual([3, 3, 3]);
    expect(rep.grid.voxelCount).toBe(27);
    expect(rep.units.unitSource).toBe('dx-header');
    expect(rep.units.note).toBeTruthy();
    expect(normalizeFieldReport(JSON.parse(electrostaticsReportToJson(rep)))).toEqual(rep);

    const noUnits = createExternalDxReport({ ...grid, provenance: { ...grid.provenance, dxUnitsHeader: null } });
    expect(noUnits.units.unitSource).toBe('default-assumed');
  });

  it('normalizeFieldReports filters invalid entries and cloneFieldReports deep-clones', () => {
    const good = makeReport(2);
    const map = normalizeFieldReports({ k1: good, bad: { reportVersion: 99 }, '': good });
    expect(Object.keys(map)).toEqual(['k1']);
    const cloned = cloneFieldReports(map);
    cloned.k1!.warnings.push('mutated');
    expect(map.k1!.warnings).toEqual(good.warnings);
  });
});

function domainOf() {
  return (session as unknown as { domain: import('@/domain/state').DomainState }).domain;
}

describe('DomainState.fieldReports persistence, undo and project roundtrip', () => {
  it('roundtrips verbatim through ProjectFile JSON and does not alias across undo clones', async () => {
    await session.openPdbText(makePdb(), 'protA');
    const objId = session.listElectrostaticsObjects()[0]!.objectId;
    const fp = session.getElectrostaticsFingerprintForObject(objId)!;
    const repA = makeReport(3);
    const gridA = makeSolverGrid(fp, repA);
    await session.applyElectrostaticsSurfaceTheme({
      grid: gridA, objectIds: [objId], paletteId: 'red-white-blue', rangeR: 10, sourceKind: 'solver',
    });
    const keyA = activeFieldKey();
    expect(session.getFieldReport(keyA)).toEqual(repA);

    // Project roundtrip preserves reports verbatim.
    const { json } = session.serializeCurrentProjectJson();
    const parsed = parseProjectJson(json);
    expect(parsed.fieldReports?.[keyA]).toEqual(repA);
    const rebuilt = buildDomainFromProject(parsed, domainOf().objects);
    expect(rebuilt.state.fieldReports).toEqual(domainOf().fieldReports);

    // Project without fieldReports yields empty map.
    const legacyRaw = JSON.parse(json) as Record<string, unknown>;
    delete legacyRaw.fieldReports;
    expect(parseProjectJson(JSON.stringify(legacyRaw)).fieldReports).toBeUndefined();

    // A second undoable theme application snapshots fieldReports by clone; undo restores prior map and they never alias.
    const repB = makeReport(4);
    const gridB = { ...makeSolverGrid(fp, repB, 9), origin: [-20, -20, -20] as [number, number, number] };
    await session.applyElectrostaticsSurfaceTheme({
      grid: gridB, objectIds: [objId], paletteId: 'red-white-blue', rangeR: 10, sourceKind: 'solver',
    });
    const mapBeforeUndo = domainOf().fieldReports;
    expect(Object.keys(mapBeforeUndo)).toHaveLength(2);
    await session.undo();
    const mapAfterUndo = domainOf().fieldReports;
    expect(mapAfterUndo).toEqual({ [keyA]: repA });
    expect(mapAfterUndo).not.toBe(mapBeforeUndo);
    (mapAfterUndo as Record<string, unknown>)['esg:extra'] = repB;
    expect(mapBeforeUndo).not.toHaveProperty('esg:extra');

    // Rebind migrates stored report to new fieldKey.
    session.rebindElectrostaticsSurfaceFieldKey(keyA, 'esg:rebound');
    expect(session.getFieldReport('esg:rebound')).toEqual(repA);
    expect(session.getFieldReport(keyA)).toEqual(repA);
  });
});

describe('Solver report through values.f32, /dx fallback and cacheHit', () => {
  async function setupLoaded() {
    await session.openPdbText(makePdb(), 'protA');
    const objId = session.listElectrostaticsObjects()[0]!.objectId;
    const fp = session.getElectrostaticsFingerprintForObject(objId)!;
    useElectrostaticsStore.setState({
      targetObjectId: objId,
      solverStatus: 'available',
      capabilities: { available: true, missing: [], reasons: [], versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' } },
    });
    return { objId, fp };
  }

  it('values.f32 path preserves provenance.report and snapshot.report on apply and cacheHit', async () => {
    const { fp } = await setupLoaded();
    const report = makeReport(10);
    const grid = makeSolverGrid(fp, report, 3);
    let posts = 0;
    let getHits = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/v1/electrostatics/jobs') && method === 'POST') {
        posts++;
        // cacheHit simulation after first POST: report must still be attached.
        return jsonRes({
          jobId: 'job-f32', status: 'succeeded', cacheKey: grid.cacheKey, cacheHit: posts > 1,
          job: makeSnapshot('job-f32', grid, fp), report,
        }, 200);
      }
      if (url.endsWith('/values.f32')) return binRes(new Float32Array(grid.values as number[]).buffer);
      if (url.includes('/v1/electrostatics/jobs/job-f32') && method === 'GET') {
        getHits++;
        return jsonRes(makeSnapshot('job-f32', grid, fp));
      }
      throw new Error(`Unexpected fetch ${method} ${url}`);
    }));

    const r1 = await runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true });
    if (!r1.ok) throw new Error('calc failed: ' + JSON.stringify(r1));
    expect(r1.ok).toBe(true);
    expect(posts).toBe(1);
    const key = activeFieldKey();
    const stored = session.getFieldReport(key)!;
    expect(stored).toEqual(report);
    expect(stored.parameters.solver).not.toHaveProperty('palette');
    expect(stored.parameters.solver).not.toHaveProperty('opacity');
    expect(stored.parameters.solver).not.toHaveProperty('domain');

    // Palette + manual range changes trigger 0 new POSTs and leave report parameters untouched.
    const paramsBefore = JSON.stringify(session.getFieldReport(key)!.parameters);
    expect(await recolorElectrostaticsDisplay({ paletteId: 'blue-white-red' }, defaultElectrostaticsRuntime)).toBe(true);
    expect(await recolorElectrostaticsDisplay({ rangeMode: 'manual', manualR: 12 }, defaultElectrostaticsRuntime)).toBe(true);
    expect(posts).toBe(1);
    expect(JSON.stringify(session.getFieldReport(key)!.parameters)).toBe(paramsBefore);
    expect(session.getFieldReport(key)).toEqual(report);
    expect(getHits).toBeLessThan(3); // no polling loop leak

    // Force re-submit returning server-side cacheHit: true still carries and stores the report.
    const r2 = await runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true });
    expect(r2.ok).toBe(true);
    expect(posts).toBe(2);
    expect(session.getFieldReport(activeFieldKey())).toEqual(report);

    // Compute parameter edit marks existing applied result stale; report parameters remain canonical solve params.
    useElectrostaticsStore.getState().setSolverNumber('pdie', 4);
    expect(hasParameterDrift(useElectrostaticsStore.getState().applied!)).toBe(true);
    expect(useElectrostaticsStore.getState().staleInfo ?? STALE_PARAMS_MESSAGE).toBe(STALE_PARAMS_MESSAGE);
    expect(JSON.stringify(session.getFieldReport(key)!.parameters)).toBe(paramsBefore);
  });

  it('/dx OpenDX fallback preserves provenance.report', async () => {
    const { fp } = await setupLoaded();
    const report = makeReport(11);
    const grid = makeSolverGrid(fp, report, 5);
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/v1/electrostatics/jobs') && method === 'POST') {
        return jsonRes({ jobId: 'job-dx', status: 'succeeded', cacheKey: grid.cacheKey, cacheHit: false, job: makeSnapshot('job-dx', grid, fp) }, 200);
      }
      if (url.endsWith('/values.f32')) {
        return { ok: false, status: 500, statusText: 'err', json: async () => ({ message: 'f32 unavailable' }) } as unknown as Response;
      }
      if (url.endsWith('/dx')) {
        return { ok: true, status: 200, statusText: 'OK', text: async () => smallDxText(), json: async () => ({}) } as unknown as Response;
      }
      throw new Error(`Unexpected fetch ${method} ${url}`);
    }));

    const res = await runElectrostaticsCalculation({ runtime: defaultElectrostaticsRuntime, forceSolver: true });
    if (!res.ok) throw new Error('calc failed: ' + JSON.stringify(res));
    expect(res.ok).toBe(true);
    const key = activeFieldKey();
    const stored = session.getFieldReport(key)!;
    expect(stored).toEqual(report);
    expect(stored.grid.voxelCount).toBe(report.grid.voxelCount);
  });

  it('external-dx apply stores explicit Unknown/null report under fieldKey and never solver versions', async () => {
    await session.openPdbText(makePdb(), 'protA');
    const objId = session.listElectrostaticsObjects()[0]!.objectId;
    const grid = parseDxGrid(smallDxText(), { lengthUnits: 'angstrom', structureFingerprint: 'sha256:unverified' });
    await session.applyElectrostaticsSurfaceTheme({
      grid, objectIds: [objId], paletteId: 'red-white-blue', rangeR: 10, sourceKind: 'external-dx',
    });
    const rep = session.getFieldReport(activeFieldKey())!;
    expect(rep.sourceKind).toBe('external-dx');
    expect(rep.tools.apbs.version).toBeNull();
    expect(rep.tools.pdb2pqr.version).toBeNull();
    expect(rep.parameters.prep).toBeNull();
    expect(rep.parameters.solver).toBeNull();
    expect(rep.input.atomCount).toBeNull();
    expect(rep.input.sha256).toBeNull();
  });
});
