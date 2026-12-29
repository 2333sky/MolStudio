import { electrostaticsSurfaceLayers } from '@/domain/surfaceColoring';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BOHR_TO_ANGSTROM,
  ElectrostaticGridError,
  parseDxGrid,
  sampleTrilinear,
  sha256Hex,
  validateElectrostaticGrid,
  type ElectrostaticGridV1,
} from '../../domain/electrostatics';
import {
  DEFAULT_ELECTROSTATICS_PALETTE,
  FALLBACK_POTENTIAL_COLOR,
  createPaletteColorFn,
  legendTickLabels,
  paletteCssGradient,
  palettePolarityText,
  potentialToColor,
  potentialToHexString,
} from '../../graphics/electrostatics/palette';
import {
  ElectrostaticGridStore,
  ElectrostaticRequestCache,
  MAX_ELECTROSTATIC_GRIDS,
  atomsBoundingBox,
  createPreparedGridSampler,
  electrostaticGridStore,
  electrostaticRequestCache,
  electrostaticRequestCacheKey,
  gridBoundingBox,
  gridCoversBoxFraction,
  gridStorageKey,
} from '../../graphics/electrostatics/sampling';
import { electrostaticsColorThemeProvider } from '../../graphics/electrostatics/theme';
import {
  EXTERNAL_DX_PROVENANCE,
  STALE_CACHE_MESSAGE,
  STALE_PARAMS_MESSAGE,
  buildPrepInput,
  checkElectrostaticsSolver,
  handleElectrostaticsSceneRecall,
  hasParameterDrift,
  prepareExternalDxImport,
  recolorElectrostaticsDisplay,
  resetElectrostaticsStateForTests,
  runElectrostaticsCalculation,
  scheduleElectrostaticsSolverAutoCheck,
} from '../../graphics/electrostatics/controller';
import { useElectrostaticsStore } from '../../graphics/electrostatics/store';
import type { ElectrostaticsRuntime } from '../../graphics/electrostatics/runtime';
import { normalizeSurfaceColoring } from '../../domain/surfaceColoring';
import { useStudio } from '../../stores/studioStore';

const FIXTURE_DIR = resolve(process.cwd(), 'services/electrostatics/fixtures');
const dxText = gunzipSync(readFileSync(resolve(FIXTURE_DIR, 'pot.dx.gz'))).toString('utf8');
const ref = JSON.parse(readFileSync(resolve(FIXTURE_DIR, 'reference_apbs.json'), 'utf8'));

function parseReferenceGrid(): ElectrostaticGridV1 {
  return parseDxGrid(dxText, {
    lengthUnits: 'angstrom',
    structureFingerprint: ref.structureFingerprint,
    prepParams: ref.prepParams,
    solverVersion: ref.environment.apbsVersion,
    solverParameters: ref.solverParameters,
    cacheKey: ref.cacheKey,
    provenance: {
      pdb2pqrVersion: ref.environment.pdb2pqrVersion,
      apbsInput: ref.commands.apbsInput,
      apbsArgv: ref.commands.apbsArgv,
      pdb2pqrArgv: ref.commands.pdb2pqrArgv,
    },
  });
}

describe('electrostatic potential surface grid parsing, sampling and cache keys', () => {
  it('parses the real APBS pot.dx.gz reference grid in kT/e and Angstrom with matching cacheKey', () => {
    const grid = parseReferenceGrid();
    expect(validateElectrostaticGrid(grid, ref.structureFingerprint)).toBe(grid);
    expect(grid.units).toBe('kT/e');
    expect(grid.dimensions).toEqual(ref.dx.dimensions);
    expect(grid.origin[0]).toBeCloseTo(ref.dx.origin[0], 8);
    expect(grid.origin[1]).toBeCloseTo(ref.dx.origin[1], 8);
    expect(grid.origin[2]).toBeCloseTo(ref.dx.origin[2], 8);
    expect(grid.spacing).toEqual(ref.dx.spacing);
    expect(grid.cacheKey).toBe(ref.cacheKey);
    expect(grid.values.length).toBe(49 * 49 * 49);
    expect(grid.solver.version).toBe('3.5.0');
    expect(grid.provenance?.pdb2pqrVersion).toBe('3.8.0');
  });

  it('matches every reference probe and node probe within crossLanguageAbs and agrees bit-for-bit with sampleTrilinear(clamp)', () => {
    const grid = parseReferenceGrid();
    const sampler = createPreparedGridSampler(grid);
    const tol = ref.tolerance.crossLanguageAbs as number;
    expect(tol).toBe(1e-5);

    let maxAbsDiff = 0;
    for (const probe of ref.probes as { point: [number, number, number]; potential: number }[]) {
      const expected = probe.potential;
      const domainVal = sampleTrilinear(grid, probe.point[0], probe.point[1], probe.point[2], { outside: 'clamp' });
      const fastVal = sampler.sampleClamped(probe.point[0], probe.point[1], probe.point[2]);
      maxAbsDiff = Math.max(maxAbsDiff, Math.abs(domainVal - expected));
      expect(Math.abs(fastVal - expected)).toBeLessThanOrEqual(tol);
      expect(fastVal).toBe(domainVal);
    }
    for (const probe of ref.nodeProbes as { point: [number, number, number]; potential: number }[]) {
      const fastVal = sampler.sampleClamped(probe.point[0], probe.point[1], probe.point[2]);
      const domainVal = sampleTrilinear(grid, probe.point[0], probe.point[1], probe.point[2], { outside: 'clamp' });
      expect(Math.abs(fastVal - probe.potential)).toBeLessThanOrEqual(tol);
      expect(fastVal).toBe(domainVal);
    }
    expect(sampler.min).toBeCloseTo(ref.dx.statistics.min, 5);
    expect(sampler.max).toBeCloseTo(ref.dx.statistics.max, 5);
    expect(sampler.absmax).toBeCloseTo(ref.dx.statistics.absmax, 5);
    expect(Number.isFinite(maxAbsDiff)).toBe(true);
  });

  it('clamps out-of-bounds surface vertices to grid extents and rejects non-finite values', () => {
    const grid = parseReferenceGrid();
    const sampler = createPreparedGridSampler(grid);
    // Corner node 0 value.
    const cornerVal = grid.values[0] as number;
    expect(sampler.sampleClamped(grid.origin[0] - 50, grid.origin[1] - 50, grid.origin[2] - 50)).toBe(cornerVal);
    expect(sampleTrilinear(grid, grid.origin[0] - 50, grid.origin[1], grid.origin[2], { outside: 'clamp' })).toBe(
      sampleTrilinear(grid, grid.origin[0], grid.origin[1], grid.origin[2]),
    );
    expect(() => sampleTrilinear(grid, grid.origin[0] - 50, grid.origin[1], grid.origin[2])).toThrow(RangeError);
    expect(() => sampler.sampleClamped(Number.NaN, 0, 0)).not.toThrow();
  });

  it('rejects wrong fingerprint, NaN values, wrong value counts, bad spacing and non-kT/e unit headers', () => {
    const grid = parseReferenceGrid();
    expect(() => validateElectrostaticGrid(grid, 'sha256:deadbeef')).toThrow(ElectrostaticGridError);
    try {
      validateElectrostaticGrid(grid, 'sha256:deadbeef');
    } catch (err) {
      expect((err as ElectrostaticGridError).code).toBe('FINGERPRINT_MISMATCH');
    }

    const badValues = { ...grid, values: [...Array.from(grid.values)].map((v, i) => (i === 5 ? Number.NaN : v)) };
    expect(() => validateElectrostaticGrid(badValues)).toThrow(ElectrostaticGridError);
    expect(() => validateElectrostaticGrid({ ...grid, values: [1, 2, 3] })).toThrow(ElectrostaticGridError);
    expect(() => validateElectrostaticGrid({ ...grid, spacing: [0, 1, 1] })).toThrow(ElectrostaticGridError);
    expect(() => parseDxGrid(dxText.replace(/attribute\s+"units"[^\n]*/i, '') + '\nattribute "units" string "eV"\n')).toThrow(
      /units/i,
    );
    // Also explicit units attribute in volts fails normalizeUnits.
    expect(() => parseDxGrid('attribute "units" string "volts"\n' + dxText)).toThrow(ElectrostaticGridError);
  });

  it('converts Bohr OpenDX origin and spacing to Angstrom exactly once', () => {
    const small = [
      'object 1 class gridpositions counts 2 2 2',
      'origin 1 2 3',
      'delta 1 0 0',
      'delta 0 0.5 0',
      'delta 0 0 0.25',
      'object 2 class gridconnections counts 2 2 2',
      'object 3 class array type double rank 0 items 8 data follows',
      '1 2 3 4 5 6 7 8',
      'object "regular positions regular connections" modulename "electrostatics"',
      'attribute "field" string "pot"',
      'end',
    ].join('\n');
    const bohrGrid = parseDxGrid(small, { lengthUnits: 'bohr', structureFingerprint: 'sha256:abc' });
    expect(bohrGrid.origin[0]).toBeCloseTo(BOHR_TO_ANGSTROM, 12);
    expect(bohrGrid.origin[1]).toBeCloseTo(2 * BOHR_TO_ANGSTROM, 12);
    expect(bohrGrid.spacing[2]).toBeCloseTo(0.25 * BOHR_TO_ANGSTROM, 12);
    expect(bohrGrid.units).toBe('kT/e');
  });

  it('keeps bounded LRU grids (<= 4) with recency updates and drops request-cache entries when grids are evicted', () => {
    const base = parseReferenceGrid();
    const store = new ElectrostaticGridStore(MAX_ELECTROSTATIC_GRIDS);
    const reqCache = new ElectrostaticRequestCache(4);
    const keys: string[] = [];
    for (let i = 0; i < 5; i++) {
      const g: ElectrostaticGridV1 = { ...base, cacheKey: `ck-${i}`, dimensions: [2, 2, 2], origin: [0, 0, 0], spacing: [1, 1, 1], values: [i, i + 1, i + 2, i + 3, i + 4, i + 5, i + 6, i + 7] };
      const fk = store.put(g);
      keys.push(fk);
      reqCache.put(`req-${i}`, fk, g.cacheKey);
    }
    expect(store.size).toBe(4);
    expect(keys[0]).toBeDefined();
    expect(store.has(keys[0]!)).toBe(false); // oldest evicted
    expect(reqCache.lookup('req-0', store)).toBeUndefined(); // stale index dropped automatically
    expect(store.has(keys[4]!)).toBe(true);

    // Touch keys[1] via get -> becomes most recently used, so keys[2] is evicted next.
    expect(store.get(keys[1]!)).toBeDefined();
    const g5: ElectrostaticGridV1 = { ...base, cacheKey: 'ck-5', dimensions: [2, 2, 2], origin: [0, 0, 0], spacing: [1, 1, 1], values: Array(8).fill(0) };
    store.put(g5);
    expect(store.has(keys[2]!)).toBe(false);
    expect(store.has(keys[1]!)).toBe(true);
  });

  it('produces deterministic request cache keys sensitive to every relevant parameter', () => {
    const grid = parseReferenceGrid();
    const reqBase = {
      structureFingerprint: grid.structureFingerprint,
      prepParams: { ...ref.prepParams },
      solverParameters: { ...ref.solverParameters },
      solverVersion: '3.5.0',
    };
    const reqKey = electrostaticRequestCacheKey(reqBase);
    expect(electrostaticRequestCacheKey({ ...reqBase })).toBe(reqKey);
    expect(
      electrostaticRequestCacheKey({
        ...reqBase,
        solverParameters: { ...reqBase.solverParameters, pdie: 4 },
      }),
    ).not.toBe(reqKey);
    expect(
      electrostaticRequestCacheKey({
        ...reqBase,
        prepParams: { ...reqBase.prepParams, ph: 6 },
      }),
    ).not.toBe(reqKey);
    expect(electrostaticRequestCacheKey({ ...reqBase, solverVersion: '3.4.0' })).not.toBe(reqKey);
    expect(electrostaticRequestCacheKey({ ...reqBase, structureFingerprint: 'sha256:x' })).not.toBe(reqKey);
  });

  it('computes grid bounding boxes and structure coverage fractions for external import warnings', () => {
    const grid = parseReferenceGrid();
    const box = gridBoundingBox(grid);
    expect(box.min[0]).toBeCloseTo(ref.dx.origin[0], 8);
    expect(box.max[0]).toBeCloseTo(ref.dx.origin[0] + 48 * 1.25, 8);
    const inner = atomsBoundingBox([
      { x: -5, y: -5, z: -5 },
      { x: 5, y: 5, z: 5 },
    ]);
    expect(gridCoversBoxFraction(box, inner)).toBeCloseTo(1, 6);
    const far = atomsBoundingBox([
      { x: 100, y: 100, z: 100 },
      { x: 110, y: 110, z: 110 },
    ]);
    expect(gridCoversBoxFraction(box, far)).toBe(0);
  });
});

describe('diverging electrostatic palettes (red-white-blue / blue-white-red)', () => {
  it('uses negative=red, midpoint=neutral white, positive=blue for default red-white-blue', () => {
    expect(DEFAULT_ELECTROSTATICS_PALETTE).toBe('red-white-blue');
    const neg = potentialToColor(-5, 'red-white-blue', [-5, 5]);
    const mid = potentialToColor(0, 'red-white-blue', [-5, 5]);
    const pos = potentialToColor(5, 'red-white-blue', [-5, 5]);
    expect(potentialToHexString(-5, 'red-white-blue', [-5, 5])).toBe('#b2182b');
    expect(potentialToHexString(5, 'red-white-blue', [-5, 5])).toBe('#2166ac');
    expect(potentialToHexString(0, 'red-white-blue', [-5, 5])).toBe('#ffffff');
    expect(potentialToHexString(-100, 'red-white-blue', [-5, 5])).toBe('#b2182b');
    expect(potentialToHexString(100, 'red-white-blue', [-5, 5])).toBe('#2166ac');

    // Red channel falls monotonically from red -> white midpoint on negative half.
    const midNeg = potentialToColor(-2.5, 'red-white-blue', [-5, 5]);
    expect(midNeg).toBeGreaterThan(0);
    expect(neg).not.toBe(midNeg);
    expect(midNeg).not.toBe(mid);
    expect(pos).not.toBe(mid);

    const invNeg = potentialToColor(-5, 'blue-white-red', [-5, 5]);
    const invPos = potentialToColor(5, 'blue-white-red', [-5, 5]);
    expect(potentialToHexString(-5, 'blue-white-red', [-5, 5])).toBe('#2166ac');
    expect(potentialToHexString(5, 'blue-white-red', [-5, 5])).toBe('#b2182b');
    expect(invNeg).toBe(pos);
    expect(invPos).toBe(neg);

    expect(createPaletteColorFn('red-white-blue', [-5, 5])(-5)).toBe(neg);
    expect(createPaletteColorFn('red-white-blue', [-5, 5])(0)).toBe(mid);
    expect(potentialToColor(Number.NaN)).toBe(FALLBACK_POTENTIAL_COLOR);
  });

  it('formats polarity text, gradient and legend tick labels consistently with palette and R', () => {
    const pol = palettePolarityText('red-white-blue', 5);
    expect(pol).toContain('Red = negative potential');
    expect(pol).toContain('Blue = positive potential');
    expect(pol).toContain('−5 kT/e');
    expect(pol).toContain('+5 kT/e');
    expect(palettePolarityText('blue-white-red', 5)).toContain('Blue = negative potential');
    expect(palettePolarityText('blue-white-red')).toContain('(−R)');
    expect(paletteCssGradient('red-white-blue')).toBe('linear-gradient(to right, #b2182b 0%, #ffffff 50%, #2166ac 100%)');
    expect(paletteCssGradient('blue-white-red')).toBe('linear-gradient(to right, #2166ac 0%, #ffffff 50%, #b2182b 100%)');
    expect(legendTickLabels(5)).toEqual({ min: '-5', mid: '0', max: '+5' });
    expect(legendTickLabels(1.25)).toEqual({ min: '-1.25', mid: '0', max: '+1.25' });
  });
});

describe('100k-vertex vertex-theme benchmark (< 300 ms)', () => {
  it('colors 100,000 position locations through the real colorTheme factory in under 300 ms', () => {
    const grid = parseReferenceGrid();
    electrostaticGridStore.clear();
    const fieldKey = electrostaticGridStore.put(grid);
    const theme = electrostaticsColorThemeProvider.factory({} as any, {
      fieldKey,
      paletteId: 'red-white-blue',
      domain: [-10, 10],
      fallbackColor: FALLBACK_POTENTIAL_COLOR,
    } as any);

    expect(theme.granularity).toBe('vertex');
    expect(theme.preferSmoothing).toBe(false);

    const [ox, oy, oz] = grid.origin;
    const positions = new Float32Array(100_000 * 3);
    for (let i = 0; i < 100_000; i++) {
      positions[i * 3] = ox + ((i * 7919) % 1000) / 1000 * 48 * 1.25;
      positions[i * 3 + 1] = oy + ((i * 104729) % 1000) / 1000 * 48 * 1.25;
      positions[i * 3 + 2] = oz + ((i * 1299709) % 1000) / 1000 * 48 * 1.25;
    }

    // Warmup JIT with 10k vertices first.
    for (let i = 0; i < 10_000; i++) {
      theme.color({ kind: 'position-location', position: [positions[i * 3]!, positions[i * 3 + 1]!, positions[i * 3 + 2]!] } as any, false);
    }

    const t0 = performance.now();
    let nonBlack = 0;
    for (let i = 0; i < 100_000; i++) {
      const c = theme.color({
        kind: 'position-location',
        position: [positions[i * 3]!, positions[i * 3 + 1]!, positions[i * 3 + 2]!],
      } as any, false);
      if (c !== 0) nonBlack++;
    }
    const elapsedMs = performance.now() - t0;
    console.log(`[electrostatics benchmark] 100k vertex theme colors: ${elapsedMs.toFixed(2)} ms`);
    expect(nonBlack).toBe(100_000);
    expect(elapsedMs).toBeLessThan(300);
  });
});

function makeFakeRuntime(pdbText: string, initialFingerprint = 'sha256:' + sha256Hex(pdbText)) {
  let currentFp = initialFingerprint;
  const domainColors = { palette: 'domain-red' };
  const applyTheme = vi.fn(async (_opts: { grid: ElectrostaticGridV1; objectIds: string[]; paletteId: string; rangeR: number }) => ({
    objectIds: ['obj-1'],
  }));
  const recolorTheme = vi.fn(async (_opts: { paletteId: string; rangeR: number }) => true);
  const clearTheme = vi.fn(async () => undefined);
  let listeners: (() => void)[] = [];
  const runtime: ElectrostaticsRuntime = {
    listObjects: () => [{ objectId: 'obj-1', name: '1crn', format: 'pdb', revision: 1, atomCount: 327 }],
    getStructureInfo: () => ({
      objectId: 'obj-1',
      name: '1crn',
      format: 'pdb',
      revision: 1,
      atomCount: 327,
      fingerprint: currentFp,
      pdbText,
      bounds: { min: [-10, -10, -10], max: [10, 10, 10] },
    }),
    getFingerprint: (id) => (id === 'obj-1' ? currentFp : null),
    applyTheme,
    recolorTheme,
    clearTheme,
    subscribeObjects: (cb) => {
      listeners.push(cb);
      return () => {
        listeners = listeners.filter((l) => l !== cb);
      };
    },
  };
  return {
    runtime,
    applyTheme,
    recolorTheme,
    clearTheme,
    domainColors,
    setFingerprint: (fp: string) => {
      currentFp = fp;
    },
    emitObjects: () => {
      for (const cb of [...listeners]) cb();
    },
  };
}

describe('controller cache, scene recall and stale guards (no repeated submitJob)', () => {
  beforeEach(() => {
    resetElectrostaticsStateForTests();
    useStudio.setState({ surfaceColoring: { kind: 'none' } as any });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetElectrostaticsStateForTests();
    useStudio.setState({ surfaceColoring: { kind: 'none' } as any });
  });

  it('reuses the bounded request cache for identical Calculate, recolors with zero network, and recalls scenes from LRU only', async () => {
    const grid = parseReferenceGrid();
    // Use grid fingerprint equal to fake runtime fingerprint so validate passes.
    const fp = 'sha256:' + sha256Hex('pdb-content');
    const matchingGrid: ElectrostaticGridV1 = { ...grid, structureFingerprint: fp };
    const fake = makeFakeRuntime('pdb-content', fp);

    // Mirror the real session runtime bridge: domain `surfaceColoring` is the
    // source of truth that `handleElectrostaticsSceneRecall` reads back.
    fake.runtime.applyTheme = async (opts) => {
      const fieldKey = electrostaticGridStore.put(opts.grid);
      electrostaticGridStore.pin(fieldKey);
      useStudio.setState({
        surfaceColoring: {
          kind: 'electrostatics',
          layerId: `es:${opts.objectIds[0] ?? 'obj-1'}`, 
          fieldKey,
          objectIds: [...opts.objectIds],
          targetObjectId: opts.objectIds[0] ?? 'obj-1',
          paletteId: opts.paletteId,
          domain: [-Math.abs(opts.rangeR), Math.abs(opts.rangeR)],
          offset: opts.offset ?? 1.4,
          surfaceType: 'molecular-surface',
          probeRadius: 1.4,
          opacity: 1,
          showLegend: true,
          structureFingerprint: opts.grid.structureFingerprint,
          sourceKind: opts.sourceKind ?? 'solver',
          ...(opts.solverUrl ? { solverUrl: opts.solverUrl } : {}),
          ...(opts.jobId ? { jobId: opts.jobId } : {}),
          mode: 'independent',
          visible: true,
        } as any,
      });
      return fake.applyTheme(opts);
    };
    fake.runtime.recolorTheme = async (opts) => {
      const prev = useStudio.getState().surfaceColoring;
      const layer = electrostaticsSurfaceLayers(prev)[0];
      if (layer) {
        useStudio.setState({
          surfaceColoring: normalizeSurfaceColoring({
            kind: 'layers',
            activeLayerId: layer.layerId,
            layers: {
              ...normalizeSurfaceColoring(prev).layers,
              [layer.layerId]: {
                ...layer,
                paletteId: opts.paletteId,
                domain: [-Math.abs(opts.rangeR), Math.abs(opts.rangeR)],
              },
            },
          }),
        });
      }
      return fake.recolorTheme(opts);
    };

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.endsWith('/capabilities')) {
        return jsonRes({ available: true, missing: [], reasons: [], versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' } });
      }
      if (url.endsWith('/v1/electrostatics/jobs') && method === 'POST') {
        return jsonRes({
          jobId: 'job-1',
          status: 'succeeded',
          cacheKey: matchingGrid.cacheKey,
          cacheHit: false,
          job: makeSnapshot('job-1', matchingGrid),
        });
      }
      throw new Error(`Unexpected network call: ${method} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    useElectrostaticsStore.setState({ solverUrl: 'http://stub.local:8795' });
    const r1 = await runElectrostaticsCalculation({ runtime: fake.runtime });
    expect(r1.ok).toBe(true);
    expect(r1.fromCache).toBe(false);
    const postCountAfterFirst = fetchMock.mock.calls.filter(
      (c) => String(c[0]).endsWith('/v1/electrostatics/jobs') && (c[1]?.method ?? 'GET') === 'POST',
    ).length;
    expect(postCountAfterFirst).toBe(1);
    expect(fake.applyTheme).toHaveBeenCalledTimes(1);

    // Identical Calculate -> bounded frontend cache hit -> ZERO new submitJob POSTs.
    const fetchCallsAfterFirst = fetchMock.mock.calls.length;
    const r2 = await runElectrostaticsCalculation({ runtime: fake.runtime });
    expect(r2.ok).toBe(true);
    expect(r2.fromCache).toBe(true);
    expect(fetchMock.mock.calls.length).toBe(fetchCallsAfterFirst);
    expect(fake.applyTheme).toHaveBeenCalledTimes(2);

    // Palette and range changes -> ZERO network calls, in-place recolor only.
    await recolorElectrostaticsDisplay({ paletteId: 'blue-white-red', rangeMode: 'manual', manualR: 12 }, fake.runtime);
    expect(fake.recolorTheme).toHaveBeenCalledWith({ paletteId: 'blue-white-red', rangeR: 12 });
    expect(useElectrostaticsStore.getState().applied?.rangeR).toBe(12);
    expect(useElectrostaticsStore.getState().applied?.paletteId).toBe('blue-white-red');
    expect(hasParameterDrift(useElectrostaticsStore.getState().applied!)).toBe(false);
    expect(fetchMock.mock.calls.length).toBe(fetchCallsAfterFirst);

    // Scene recall with cached grid + unchanged domain surfaceColoring -> rehydrate from
    // memory + force recolor pass (never applyTheme, never submit a job, 0 network).
    await handleElectrostaticsSceneRecall(fake.runtime);
    expect(fake.applyTheme).toHaveBeenCalledTimes(2);
    expect(fake.recolorTheme).toHaveBeenCalledTimes(2);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(true);
    expect(useElectrostaticsStore.getState().staleInfo).toBeNull();
    expect(fetchMock.mock.calls.length).toBe(fetchCallsAfterFirst);

    // Changing solver parameter marks parameter drift for the stale banner.
    useElectrostaticsStore.getState().setSolverNumber('pdie', 4);
    expect(hasParameterDrift(useElectrostaticsStore.getState().applied!)).toBe(true);
    useElectrostaticsStore.getState().setSolverNumber('pdie', 2);

    // Evict grid from LRU (and fail solver re-fetch) -> recall marks stale cache without
    // submitting jobs or touching domain atom colors.
    electrostaticGridStore.clear();
    await handleElectrostaticsSceneRecall(fake.runtime);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
    expect(useElectrostaticsStore.getState().staleInfo).toBe(STALE_CACHE_MESSAGE);
    expect(useElectrostaticsStore.getState().jobStatus).not.toBe('submitting');
    expect(
      fetchMock.mock.calls.filter(
        (c) => String(c[0]).endsWith('/v1/electrostatics/jobs') && (c[1]?.method ?? 'GET') === 'POST',
      ),
    ).toHaveLength(1);
    expect(fake.domainColors).toEqual({ palette: 'domain-red' });

    // Domain cleared -> recall resets applied state without calling clearTheme/applyTheme.
    useStudio.setState({ surfaceColoring: { kind: 'none' } as any });
    await handleElectrostaticsSceneRecall(fake.runtime);
    expect(useElectrostaticsStore.getState().applied).toBeNull();
    expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
    expect(fake.clearTheme).not.toHaveBeenCalled();
    expect(fake.applyTheme).toHaveBeenCalledTimes(2);
  });

  it('discards a recall superseded mid-rehydrate by another ES scene (fieldKey/target mismatch) and only applies the current one', async () => {
    const base = parseReferenceGrid();
    const objA = 'obj-a';
    const objB = 'obj-b';
    const fpA = 'sha256:' + sha256Hex('pdb-scene-A');
    const fpB = 'sha256:' + sha256Hex('pdb-scene-B');
    const gridA = validateElectrostaticGrid({
      ...base,
      origin: [0, 0, 0],
      spacing: [1, 1, 1],
      dimensions: [2, 2, 2],
      values: [1, 2, 3, 4, 5, 6, 7, 8],
      structureFingerprint: fpA,
      cacheKey: 'ck-scene-A',
    });
    const gridB = validateElectrostaticGrid({
      ...gridA,
      origin: [20, 0, 0],
      values: [-1, -2, -3, -4, -5, -6, -7, -8],
      structureFingerprint: fpB,
      cacheKey: 'ck-scene-B',
    });
    const keyA = gridStorageKey(gridA);
    const keyB = gridStorageKey(gridB);
    const makeDomain = (fieldKey: string, targetObjectId: string, fingerprint: string, jobId: string) =>
      normalizeSurfaceColoring({
        kind: 'electrostatics',
        fieldKey,
        objectIds: [targetObjectId],
        targetObjectId,
        paletteId: 'red-white-blue',
        domain: [-10, 10],
        offset: 1.4,
        surfaceType: 'molecular-surface',
        probeRadius: 1.4,
        opacity: 1,
        structureFingerprint: fingerprint,
        sourceKind: 'solver',
        jobId,
        solverUrl: 'http://stub.local:8795',
      });

    const fake = makeFakeRuntime('pdb-scene-A', fpA);
    fake.runtime.getFingerprint = (id) => (id === objA ? fpA : id === objB ? fpB : null);

    let releaseJobA!: () => void;
    let notifyJobAStarted!: () => void;
    const jobAStarted = new Promise<void>((resolve) => {
      notifyJobAStarted = resolve;
    });
    const jobAGate = new Promise<void>((resolve) => {
      releaseJobA = resolve;
    });
    const f32Buffer = (values: readonly number[]) => new Float32Array(values).buffer;
    const binRes = (buf: ArrayBuffer) =>
      ({ ok: true, status: 200, statusText: 'OK', arrayBuffer: async () => buf }) as unknown as Response;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/v1/electrostatics/jobs/job-A')) {
        notifyJobAStarted();
        await jobAGate;
        return jsonRes(makeSnapshot('job-A', gridA));
      }
      if (url.endsWith('/v1/electrostatics/jobs/job-A/values.f32')) {
        return binRes(f32Buffer(gridA.values as number[]));
      }
      if (url.endsWith('/v1/electrostatics/jobs/job-B')) {
        return jsonRes(makeSnapshot('job-B', gridB));
      }
      if (url.endsWith('/v1/electrostatics/jobs/job-B/values.f32')) {
        return binRes(f32Buffer(gridB.values as number[]));
      }
      throw new Error(`Unexpected network call: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    useElectrostaticsStore.setState({ solverUrl: 'http://stub.local:8795' });
    useElectrostaticsStore.setState({
      applied: null,
      themeAttached: false,
      paletteId: 'blue-white-red',
      staleInfo: 'sentinel-before-recall',
    });

    useStudio.setState({ surfaceColoring: makeDomain(keyA, objA, fpA, 'job-A') });
    const recallA = handleElectrostaticsSceneRecall(fake.runtime);
    await jobAStarted;

    // While scene A's solver metadata GET is in flight, user recalls scene B.
    useStudio.setState({ surfaceColoring: makeDomain(keyB, objB, fpB, 'job-B') });
    releaseJobA();
    await recallA;

    // Stale A result is discarded wholesale: no store writes, no recolor, no stale fieldKey pin.
    expect(useElectrostaticsStore.getState().applied).toBeNull();
    expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
    expect(useElectrostaticsStore.getState().paletteId).toBe('blue-white-red');
    expect(useElectrostaticsStore.getState().staleInfo).toBe('sentinel-before-recall');
    expect(fake.recolorTheme).not.toHaveBeenCalled();
    const stillB = electrostaticsSurfaceLayers(useStudio.getState().surfaceColoring)[0];
    expect(stillB).toBeTruthy();
    expect(stillB!.fieldKey).toBe(keyB);
    expect(stillB!.targetObjectId).toBe(objB);
    expect(electrostaticGridStore.peek(keyA)).toBeUndefined();
    expect(electrostaticGridStore.pinned.has(keyA)).toBe(false);
    expect(
      fetchMock.mock.calls.some((c) => String(c[0]).endsWith('/jobs/job-A/values.f32')),
    ).toBe(false);

    // Positive control: recalling the still-current scene B rehydrates and applies cleanly.
    await handleElectrostaticsSceneRecall(fake.runtime);
    const appliedB = useElectrostaticsStore.getState().applied;
    expect(appliedB).not.toBeNull();
    expect(appliedB?.fieldKey).toBe(keyB);
    expect(appliedB?.targetObjectId).toBe(objB);
    expect(appliedB?.grid.origin).toEqual([20, 0, 0]);
    expect(Array.from(appliedB?.grid.values ?? [])).toEqual(gridB.values);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(true);
    expect(useElectrostaticsStore.getState().staleInfo).toBeNull();
    expect(fake.recolorTheme).toHaveBeenCalledTimes(1);
    expect(fake.recolorTheme).toHaveBeenCalledWith({ paletteId: 'red-white-blue', rangeR: 10 });
    expect(fake.applyTheme).not.toHaveBeenCalled();
  });

  it('discards an in-flight recall when only targetObjectId changes mid-await or a newer recall supersedes it', async () => {
    const base = parseReferenceGrid();
    const fp = 'sha256:' + sha256Hex('pdb-same-grid');
    const grid = validateElectrostaticGrid({
      ...base,
      origin: [0, 0, 0],
      spacing: [1, 1, 1],
      dimensions: [2, 2, 2],
      values: [1, 2, 3, 4, 5, 6, 7, 8],
      structureFingerprint: fp,
      cacheKey: 'ck-target-switch',
    });
    const key = gridStorageKey(grid);
    const mk = (targetObjectId: string) =>
      normalizeSurfaceColoring({
        kind: 'electrostatics',
        fieldKey: key,
        objectIds: [targetObjectId],
        targetObjectId,
        paletteId: 'red-white-blue',
        domain: [-10, 10],
        offset: 1.4,
        surfaceType: 'molecular-surface',
        probeRadius: 1.4,
        opacity: 1,
        structureFingerprint: fp,
        sourceKind: 'solver',
        jobId: 'job-shared',
        solverUrl: 'http://stub.local:8795',
      });

    const fake = makeFakeRuntime('pdb-same-grid', fp);
    fake.runtime.getFingerprint = () => fp;

    const makeDeferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const gate1 = makeDeferred();
    const started1 = makeDeferred();
    const gate2 = makeDeferred();
    const started2 = makeDeferred();
    const buf = new Float32Array(grid.values as number[]).buffer;
    let getCalls = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/v1/electrostatics/jobs/job-shared')) {
        getCalls += 1;
        if (getCalls === 1) {
          started1.resolve();
          await gate1.promise;
        } else if (getCalls === 2) {
          started2.resolve();
          await gate2.promise;
        }
        return jsonRes(makeSnapshot('job-shared', grid));
      }
      if (url.endsWith('/v1/electrostatics/jobs/job-shared/values.f32')) {
        return { ok: true, status: 200, arrayBuffer: async () => buf } as unknown as Response;
      }
      throw new Error(`Unexpected network call: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    useElectrostaticsStore.setState({ solverUrl: 'http://stub.local:8795' });

    // Part 1: same fieldKey, same structureFingerprint, different targetObjectId during await.
    useStudio.setState({ surfaceColoring: mk('obj-1') });
    const p1 = handleElectrostaticsSceneRecall(fake.runtime);
    await started1.promise;
    useStudio.setState({ surfaceColoring: mk('obj-2') });
    gate1.resolve();
    await p1;
    expect(useElectrostaticsStore.getState().applied).toBeNull();
    expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
    expect(fake.recolorTheme).not.toHaveBeenCalled();
    expect(electrostaticGridStore.peek(key)).toBeUndefined();

    // Part 2: two overlapping recalls for the same domain -> newer generation wins even
    // when the older request finishes last.
    const pOld = handleElectrostaticsSceneRecall(fake.runtime);
    await started2.promise;
    const pNew = handleElectrostaticsSceneRecall(fake.runtime);
    await pNew;
    expect(useElectrostaticsStore.getState().applied?.targetObjectId).toBe('obj-2');
    expect(fake.recolorTheme).toHaveBeenCalledTimes(1);

    gate2.resolve();
    await pOld;
    expect(fake.recolorTheme).toHaveBeenCalledTimes(1);
    expect(useElectrostaticsStore.getState().applied?.targetObjectId).toBe('obj-2');
  });

  it('never submits a job when solver capabilities are unavailable (AC6)', async () => {
    const fake = makeFakeRuntime('pdb-content');
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith('/capabilities')) {
        return jsonRes({ available: false, missing: ['apbs'], reasons: ['APBS binary not found'], versions: { apbs: null, pdb2pqr: null } });
      }
      throw new Error('Solver job POST must not happen');
    });
    vi.stubGlobal('fetch', fetchMock);
    useElectrostaticsStore.setState({ solverUrl: 'http://stub.local:8795' });
    const res = await runElectrostaticsCalculation({ runtime: fake.runtime });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('solver_unavailable');
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/v1/electrostatics/jobs')).length).toBe(0);
    expect(fake.applyTheme).not.toHaveBeenCalled();
  });

  it('503 solver_unavailable is not overwritten by an in-flight /capabilities probe resolving later', async () => {
    const fake = makeFakeRuntime('pdb-content');
    let resolveCaps!: (res: Response) => void;
    const capsGate = new Promise<Response>((resolve) => {
      resolveCaps = resolve;
    });
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/capabilities')) return capsGate;
      if (url.endsWith('/v1/electrostatics/jobs') && init?.method === 'POST') {
        return jsonRes(
          {
            error: 'solver_unavailable',
            code: 'solver_unavailable',
            available: false,
            missing: ['apbs'],
            reasons: ['APBS crashed prerequisite check'],
            message: 'APBS unavailable',
          },
          503,
        );
      }
      throw new Error('Unexpected ' + url);
    });
    vi.stubGlobal('fetch', fetchMock);
    useElectrostaticsStore.setState({ solverUrl: 'http://stub.local:8795' });

    // Probe starts while the solver was previously believed unavailable/checking...
    const staleProbe = checkElectrostaticsSolver();
    // ...but an earlier status update enabled Calculate before this probe resolved.
    useElectrostaticsStore.setState({
      solverStatus: 'available',
      capabilities: {
        available: true,
        missing: [],
        reasons: [],
        versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' },
      },
    });

    const calc = await runElectrostaticsCalculation({ runtime: fake.runtime });
    expect(calc.ok).toBe(false);
    expect(calc.error?.code).toBe('solver_unavailable');
    expect(useElectrostaticsStore.getState().solverStatus).toBe('unavailable');
    expect(useElectrostaticsStore.getState().jobError?.code).toBe('solver_unavailable');

    // Late /capabilities result from before the 503 must be discarded wholesale.
    resolveCaps(
      jsonRes({
        available: true,
        missing: [],
        reasons: [],
        versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' },
      }),
    );
    await staleProbe;

    const after = useElectrostaticsStore.getState();
    expect(after.solverStatus).toBe('unavailable');
    expect(after.capabilities?.available).toBe(false);
    expect(after.capabilities?.reasons).toEqual(['APBS crashed prerequisite check']);
    expect(after.solverStatusMessage).toContain('APBS crashed prerequisite check');
    expect(after.jobError?.code).toBe('solver_unavailable');
    expect(fake.applyTheme).not.toHaveBeenCalled();
  });

  it('scheduleElectrostaticsSolverAutoCheck skips duplicate probe when an explicit check already ran', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith('/capabilities')) {
        return jsonRes({
          available: true,
          missing: [],
          reasons: [],
          versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' },
        });
      }
      throw new Error('Unexpected ' + String(input));
    });
    vi.stubGlobal('fetch', fetchMock);
    useElectrostaticsStore.setState({ solverUrl: 'http://stub.local:8795' });

    const dispose = scheduleElectrostaticsSolverAutoCheck(20);
    await checkElectrostaticsSolver();
    await new Promise((resolve) => setTimeout(resolve, 60));
    dispose();

    const capCalls = fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/capabilities'));
    expect(capCalls.length).toBe(1);
    expect(useElectrostaticsStore.getState().solverStatus).toBe('available');
  });

  it('stages and applies external .dx without solver and rejects stale fingerprint on apply', async () => {
    const fake = makeFakeRuntime('pdb-content');
    const fp = fake.runtime.getFingerprint('obj-1')!;
    // Construct a small valid OpenDX covering structure bbox [-10,10]^3.
    const dx = smallDxText([2, 2, 2], [-15, -15, -15], [30, 30, 30], [1, -2, 3, -4, 5, -6, 7, -8]);
    const prep = prepareExternalDxImport(dx, 'external.dx', fake.runtime);
    expect(prep.ok).toBe(true);
    const unconfirmed = await import('../../graphics/electrostatics/controller').then((m) =>
      m.applyExternalDxImport(false, fake.runtime),
    );
    expect(unconfirmed.ok).toBe(false);
    expect(fake.applyTheme).not.toHaveBeenCalled();

    const okApply = await import('../../graphics/electrostatics/controller').then((m) =>
      m.applyExternalDxImport(true, fake.runtime),
    );
    expect(okApply.ok).toBe(true);
    expect(useElectrostaticsStore.getState().applied?.sourceKind).toBe('external-dx');
    expect(useElectrostaticsStore.getState().applied?.grid.provenance?.generator).toBe('external-openDx-import');
    expect(EXTERNAL_DX_PROVENANCE).toBe('External OpenDX grid (user-imported)');
    expect(hasParameterDrift(useElectrostaticsStore.getState().applied!)).toBe(false);

    // Second stage + fingerprint change -> rejected, nothing new painted.
    fake.setFingerprint('sha256:' + sha256Hex('different'));
    prepareExternalDxImport(dx, 'external2.dx', fake.runtime);
    expect(useElectrostaticsStore.getState().pendingExternal).not.toBeNull();
    // Note: prepareExternalDxImport used the NEW fingerprint; simulate structure changing AFTER staging:
    const dxOldFp = prepareExternalDxImport(dx, 'staged-old.dx', fake.runtime);
    expect(dxOldFp.ok).toBe(true);
    fake.setFingerprint(fp);
    fake.setFingerprint('sha256:changed-after-staging');
    const mismatchApply = await import('../../graphics/electrostatics/controller').then((m) =>
      m.applyExternalDxImport(true, fake.runtime),
    );
    expect(mismatchApply.ok).toBe(false);
    expect(useElectrostaticsStore.getState().jobError?.code).toBe('FINGERPRINT_MISMATCH');
  });

  it('buildPrepInput includes propka titration method and rejects out-of-range pH', () => {
    const prep = buildPrepInput(useElectrostaticsStore.getState());
    expect(prep.titrationStateMethod).toBe('propka');
    useElectrostaticsStore.getState().setPh(99);
    expect(() => buildPrepInput(useElectrostaticsStore.getState())).toThrow();
  });
});

function jsonRes(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function makeSnapshot(jobId: string, grid: ElectrostaticGridV1) {
  return {
    jobId,
    status: 'succeeded',
    stage: 'solve',
    cacheKey: grid.cacheKey,
    structureFingerprint: grid.structureFingerprint,
    prepParams: grid.prepParams,
    solverParameters: grid.solver.parameters,
    createdAt: grid.createdAt,
    startedAt: grid.createdAt,
    finishedAt: grid.createdAt,
    error: null,
    grid,
  };
}

export function smallDxText(
  dims: [number, number, number],
  origin: [number, number, number],
  spacing: [number, number, number],
  values: number[],
  units = 'kT/e',
): string {
  const [nx, ny, nz] = dims;
  const [sx, sy, sz] = spacing;
  return [
    `object 1 class gridpositions counts ${nx} ${ny} ${nz}`,
    `origin ${origin.join(' ')}`,
    `delta ${sx} 0 0`,
    `delta 0 ${sy} 0`,
    `delta 0 0 ${sz}`,
    `object 2 class gridconnections counts ${nx} ${ny} ${nz}`,
    `object 3 class array type double rank 0 items ${values.length} data follows`,
    ...Array.from({ length: Math.ceil(values.length / 6) }, (_, i) =>
      values.slice(i * 6, i * 6 + 6).join(' '),
    ),
    `attribute "units" string "${units}"`,
    'object "regular positions regular connections" class field',
    'component "positions" value 1',
    'component "connections" value 2',
    'component "data" value 3',
    'end',
  ].join('\n');
}
