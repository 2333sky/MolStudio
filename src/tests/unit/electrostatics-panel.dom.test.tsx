/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ElectrostaticGridV1, ElectrostaticJobSnapshot } from '../../domain/electrostatics';
import { computeElectrostaticCacheKey } from '../../domain/electrostatics';
import ElectrostaticsPanel from '../../graphics/electrostatics/ElectrostaticsPanel';
import { SurfaceColorKey } from '@/components/viewport/SurfaceColorKey';
import {
  INVALID_PARAMS_MESSAGE,
  STALE_PARAMS_MESSAGE,
  hasParameterDrift,
  resetElectrostaticsStateForTests,
} from '../../graphics/electrostatics/controller';
import { useElectrostaticsStore } from '../../graphics/electrostatics/store';
import type { ElectrostaticsRuntime } from '../../graphics/electrostatics/runtime';
import { session, useStudio } from '@/stores/studioStore';

const FP = 'sha256:' + 'a'.repeat(64);

function makeGrid(overrides: Partial<ElectrostaticGridV1> = {}): ElectrostaticGridV1 {
  const values = [-4, -3, -2, -1, 0, 1, 2, 3, 6, ...Array(18).fill(0.25)];
  const solverParams = { method: 'mg-auto', dime: [65, 65, 65], pdie: 2, sdie: 78.54, ionicStrength: 0.15, temperature: 298.15, bcfl: 'sdh', srad: 1.4 };
  const prepParams = { forcefield: 'AMBER', ph: 7, dropWater: true, titrationStateMethod: 'propka' };
  return {
    formatVersion: 1,
    origin: [-10, -10, -10],
    spacing: [2.5, 2.5, 2.5],
    dimensions: [3, 3, 3],
    units: 'kT/e',
    values,
    structureFingerprint: FP,
    prepParams,
    solver: { name: 'APBS', version: '3.5.0', parameters: solverParams },
    createdAt: '2026-12-01T12:00:00.000Z',
    cacheKey: computeElectrostaticCacheKey({
      structureFingerprint: FP,
      prepParams,
      solverVersion: '3.5.0',
      solverParameters: solverParams,
    }),
    provenance: {
      pdb2pqrVersion: '3.8.0',
      apbsInput: 'read\n  mol pqr pqr.pqr\n  mg-auto\n    dime 65 65 65\n  end\nend',
      apbsArgv: ['apbs', 'calculation.in'],
      pdb2pqrArgv: ['pdb2pqr', '--ff=AMBER', '--ph-calc-method=propka', 'in.pdb', 'out.pqr'],
    },
    ...overrides,
  };
}

function makeSnapshot(jobId: string, status: ElectrostaticJobSnapshot['status'], grid: ElectrostaticGridV1 | null = null, extra: Partial<ElectrostaticJobSnapshot> = {}): ElectrostaticJobSnapshot {
  return {
    jobId,
    status,
    stage: status === 'succeeded' || status === 'running' ? 'solve' : null,
    cacheKey: grid?.cacheKey ?? 'ck-pending',
    structureFingerprint: FP,
    prepParams: grid?.prepParams ?? { forcefield: 'AMBER', ph: 7, dropWater: true, titrationStateMethod: 'propka' },
    solverParameters: grid?.solver.parameters ?? { pdie: 2 },
    createdAt: '2026-12-01T12:00:00.000Z',
    startedAt: '2026-12-01T12:00:01.000Z',
    finishedAt: status === 'succeeded' ? '2026-12-01T12:00:05.000Z' : null,
    error: null,
    grid,
    ...extra,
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

function smallDxText(): string {
  const values = Array.from({ length: 27 }, (_, i) => (i % 2 === 0 ? -2 : 2) + i * 0.01);
  return [
    'object 1 class gridpositions counts 3 3 3',
    'origin -10 -10 -10',
    'delta 10 0 0',
    'delta 0 10 0',
    'delta 0 0 10',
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

function makeFakeRuntime() {
  let revision = 1;
  let fingerprint = FP;
  const listeners = new Set<() => void>();
  const domainColors = { red: 255, green: 0, blue: 0 }; // prior surface/domain coloring untouched
  // Delegate theme domain mutations to the real session surfaceColoring methods so
  // viewport SurfaceColorKey renders from actual domain state.
  const applyTheme = vi.fn(async (opts: Parameters<ElectrostaticsRuntime['applyTheme']>[0]) =>
    session.applyElectrostaticsSurfaceTheme(opts),
  );
  const recolorTheme = vi.fn(async (opts: Parameters<ElectrostaticsRuntime['recolorTheme']>[0]) =>
    session.recolorElectrostaticsSurfaceTheme(opts),
  );
  const clearTheme = vi.fn(async (opts?: Parameters<ElectrostaticsRuntime['clearTheme']>[0]) => {
    await session.clearElectrostaticsSurfaceTheme(opts);
  });
  const runtime: ElectrostaticsRuntime = {
    listObjects: () => [{ objectId: 'obj-1', name: '1crn', format: 'pdb', revision, atomCount: 327 }],
    getStructureInfo: () => ({
      objectId: 'obj-1',
      name: '1crn',
      format: 'pdb',
      revision,
      atomCount: 327,
      fingerprint,
      pdbText: 'ATOM      1  N   ALA A   1      10.000  10.000  10.000  1.00 20.00           N\nEND\n',
      bounds: { min: [-10, -10, -10], max: [10, 10, 10] },
    }),
    getFingerprint: (id) => (id === 'obj-1' ? fingerprint : null),
    applyTheme,
    recolorTheme,
    clearTheme,
    subscribeObjects: (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
  return {
    runtime,
    applyTheme,
    recolorTheme,
    clearTheme,
    domainColors,
    changeStructure: (newFp: string) => {
      fingerprint = newFp;
      revision += 1;
      for (const cb of [...listeners]) cb();
    },
  };
}

function renderEsPanel(runtime: ElectrostaticsRuntime) {
  return render(
    <>
      <ElectrostaticsPanel runtime={runtime} />
      <SurfaceColorKey />
    </>,
  );
}

async function openSolverModalAndCheck() {
  if (!screen.queryByTestId('es-check-solver')) {
    fireEvent.click(screen.getByTestId('es-open-solver-settings'));
  }
  const btn = await screen.findByTestId('es-check-solver');
  fireEvent.click(btn);
}

async function chooseSelectorOption(testId: string, namePattern: RegExp) {
  fireEvent.click(screen.getByTestId(testId));
  const option = await screen.findByRole('option', { name: namePattern });
  fireEvent.click(option);
}

function commitNumberInput(testId: string, value: string | number) {
  const input = screen.getByTestId(testId);
  fireEvent.change(input, { target: { value: String(value) } });
  fireEvent.blur(input);
}

beforeEach(async () => {
  window.localStorage.clear();
  resetElectrostaticsStateForTests();
  const kind = useStudio.getState().surfaceColoring.kind;
  if (kind === 'electrostatics') await session.clearElectrostaticsSurfaceTheme();
  else if (kind === 'hydrophobicity') await session.clearHydrophobicitySurface();
  useElectrostaticsStore.setState({ solverUrl: 'http://127.0.0.1:8795', solverToken: '' });
});

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  resetElectrostaticsStateForTests();
  const kind = useStudio.getState().surfaceColoring.kind;
  if (kind === 'electrostatics') await session.clearElectrostaticsSurfaceTheme();
  else if (kind === 'hydrophobicity') await session.clearHydrophobicitySurface();
});

describe('ElectrostaticsPanel AC6 prerequisite state and stale rejection', () => {
  it('shows inline es-prerequisite, disables Calculate, never posts jobs or recolors surface when capabilities.available=false', async () => {
    let jobPosts = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/capabilities')) {
        return jsonRes({
          available: false,
          missing: ['apbs'],
          reasons: ['APBS executable was not found on PATH'],
          versions: { apbs: null, pdb2pqr: null },
        });
      }
      if (url.endsWith('/v1/electrostatics/jobs') && init?.method === 'POST') {
        jobPosts++;
        return jsonRes({ code: 'solver_unavailable' }, 503);
      }
      throw new Error('Unexpected network call ' + url);
    }));

    const fake = makeFakeRuntime();
    renderEsPanel(fake.runtime);
    await openSolverModalAndCheck();

    const prereq = await screen.findByTestId('es-prerequisite');
    expect(prereq.textContent).toContain('Electrostatic potential prerequisites missing');
    expect(prereq.textContent).toContain('APBS executable was not found on PATH');
    expect(prereq.textContent).toContain('services/electrostatics/README.md');
    expect(prereq.textContent).toContain('never substitutes atom-charge or Coulomb');

    const calcBtn = screen.getByTestId('es-calculate') as HTMLButtonElement;
    expect(calcBtn.disabled).toBe(true);
    fireEvent.click(calcBtn);
    await new Promise((r) => setTimeout(r, 30));

    expect(jobPosts).toBe(0);
    expect(fake.applyTheme).not.toHaveBeenCalled();
    expect(screen.queryByTestId('electrostatics-legend')).toBeNull();
    expect(fake.domainColors).toEqual({ red: 255, green: 0, blue: 0 });
  });

  it('shows explicit unreachable prerequisite state when solver URL refuses connection', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('fetch failed: ECONNREFUSED');
    }));
    const fake = makeFakeRuntime();
    renderEsPanel(fake.runtime);
    await openSolverModalAndCheck();

    const prereq = await screen.findByTestId('es-prerequisite');
    expect(prereq.textContent).toContain('Electrostatics solver is unreachable');
    expect((screen.getByTestId('es-calculate') as HTMLButtonElement).disabled).toBe(true);
    expect(fake.applyTheme).not.toHaveBeenCalled();
  });

  it('detaches stale surface colors and shows es-stale without calling solver when structure fingerprint changes', async () => {
    const grid = makeGrid();
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/capabilities')) return jsonRes({ available: true, missing: [], reasons: [], versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' } });
      if (url.endsWith('/v1/electrostatics/jobs') && init?.method === 'POST') {
        return jsonRes({ jobId: 'j1', status: 'succeeded', cacheKey: grid.cacheKey, cacheHit: true, job: makeSnapshot('j1', 'succeeded', grid) });
      }
      throw new Error('Unexpected network ' + url);
    }));

    const fake = makeFakeRuntime();
    renderEsPanel(fake.runtime);
    await openSolverModalAndCheck();
    await waitFor(() => expect((screen.getByTestId('es-calculate') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('es-calculate'));
    await screen.findByTestId('electrostatics-legend');
    expect(fake.applyTheme).toHaveBeenCalledTimes(1);

    fake.changeStructure('sha256:' + 'b'.repeat(64));
    await screen.findByTestId('es-stale');
    expect(screen.getByTestId('es-stale').textContent).toContain(STALE_PARAMS_MESSAGE);
    expect(fake.clearTheme).toHaveBeenCalled();
    expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
    expect(useStudio.getState().surfaceColoring.kind).toBe('none');
  });

  it('detaches stale surface immediately on panel mount when target was deleted while panel was closed', async () => {
    const grid = makeGrid();
    useElectrostaticsStore.setState({
      applied: {
        fieldKey: 'fk-stale',
        grid,
        structureFingerprint: FP,
        targetObjectId: 'obj-1',
        objectIds: ['obj-1'],
        sourceKind: 'solver',
        sourceLabel: 'APBS solver service',
        paletteId: 'red-white-blue',
        rangeR: 6,
        autoRangeR: 6,
        requestKey: null,
        requestedPrep: grid.prepParams,
        requestedSolver: grid.solver.parameters,
        apbsVersion: '3.5.0',
        pdb2pqrVersion: '3.8.0',
        jobId: null,
      },
      themeAttached: true,
      staleInfo: null,
    });
    vi.stubGlobal('fetch', vi.fn(async () => jsonRes({ available: true, missing: [], reasons: [], versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' } })));

    const fake = makeFakeRuntime();
    const baseRuntime = fake.runtime;
    const runtime: ElectrostaticsRuntime = {
      ...baseRuntime,
      listObjects: () => [],
      getFingerprint: () => null,
    };
    renderEsPanel(runtime);
    await screen.findByTestId('es-stale');
    await waitFor(() => expect(fake.clearTheme).toHaveBeenCalled());
    expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
    expect(screen.getByTestId('es-stale').textContent).toContain('Recalculate');
  });
});

describe('ElectrostaticsPanel solver calculation, legend, zero-job recolor and error states', () => {
  it('runs real client flow, renders full kT/e legend with provenance and params, and recolors palette/range with zero new jobs', async () => {
    const grid = makeGrid(); // min -4, max +6 -> auto R = 6
    let jobPostCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/capabilities')) return jsonRes({ available: true, missing: [], reasons: [], versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' } });
      if (url.endsWith('/v1/electrostatics/jobs') && init?.method === 'POST') {
        jobPostCount++;
        return jsonRes({ jobId: 'job-es-1', status: 'succeeded', cacheKey: grid.cacheKey, cacheHit: true, job: makeSnapshot('job-es-1', 'succeeded', grid) }, 200);
      }
      throw new Error('Unexpected network ' + url);
    }));

    const fake = makeFakeRuntime();
    renderEsPanel(fake.runtime);
    await openSolverModalAndCheck();
    await waitFor(() => expect((screen.getByTestId('es-calculate') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('es-calculate'));

    const legend = await screen.findByTestId('electrostatics-legend');
    expect(jobPostCount).toBe(1);
    expect(fake.applyTheme).toHaveBeenCalledTimes(1);
    expect(useStudio.getState().surfaceColoring.kind).toBe('electrostatics');
    expect(legend.getAttribute('data-units')).toBe('kT/e');
    expect(legend.getAttribute('data-cache-key')).toBe(grid.cacheKey);
    expect(legend.getAttribute('data-range-r')).toBe('6');
    expect(legend.getAttribute('data-palette')).toBe('red-white-blue');
    expect(legend.getAttribute('data-job-id')).toBe('job-es-1');

    expect(screen.getByTestId('electrostatics-legend-range').textContent).toContain('kT/e');
    expect(screen.getByTestId('es-legend-min').textContent).toBe('-6');
    expect(screen.getByTestId('es-legend-mid').textContent).toBe('0');
    expect(screen.getByTestId('es-legend-max').textContent).toBe('+6');
    expect(screen.getByTestId('electrostatics-legend-polarity').textContent).toContain('Red = negative potential');
    expect(screen.getByTestId('electrostatics-legend-polarity').textContent).toContain('Blue = positive potential');

    const provText = screen.getByTestId('electrostatics-legend-provenance').textContent ?? '';
    expect(provText).toContain('APBS 3.5.0');
    expect(provText).toContain('PDB2PQR 3.8.0');
    expect(provText).toContain('AMBER');
    expect(provText).toContain('pH 7');
    expect(provText).toContain('drop water yes');
    expect(provText).not.toContain('undefined');
    expect(screen.getByTestId('electrostatics-legend-params').textContent).toContain('mg-auto');

    // Palette change -> recolor in place, 0 new solver jobs.
    await chooseSelectorOption('es-palette', /Blue.*White.*Red/);
    await waitFor(() => expect(screen.getByTestId('electrostatics-legend-polarity').textContent).toContain('Blue = negative potential'));
    expect(screen.getByTestId('electrostatics-legend-polarity').textContent).toContain('Red = positive potential');
    expect(screen.getByTestId('electrostatics-legend').getAttribute('data-palette')).toBe('blue-white-red');
    expect(fake.recolorTheme).toHaveBeenCalled();

    // Manual range R=5 then R=10 -> legend ticks update with zero new jobs.
    await chooseSelectorOption('es-range-mode', /Manual ±R/);
    await waitFor(() => expect(screen.getByTestId('es-legend-min').textContent).toBe('-5'));
    expect(screen.getByTestId('es-legend-max').textContent).toBe('+5');
    commitNumberInput('es-manual-r', 10);
    await waitFor(() => expect(screen.getByTestId('es-legend-min').textContent).toBe('-10'));
    expect(screen.getByTestId('es-legend-max').textContent).toBe('+10');
    expect(jobPostCount).toBe(1);
    expect(fake.applyTheme).toHaveBeenCalledTimes(1);

    // Changing a solver parameter shows parameter-drift stale banner (no silent rerun).
    commitNumberInput('es-pdie', 4);
    await screen.findByTestId('es-stale');
    expect(screen.getByTestId('es-stale').textContent).toContain(STALE_PARAMS_MESSAGE);
    expect(jobPostCount).toBe(1);

    // Show legend toggle (syncs domain surfaceColoring.showLegend) and Clear restore.
    fireEvent.click(screen.getByTestId('es-show-legend'));
    await waitFor(() => expect(screen.queryByTestId('electrostatics-legend')).toBeNull());
    fireEvent.click(screen.getByTestId('es-show-legend'));
    await waitFor(() => expect(screen.getByTestId('electrostatics-legend')).toBeTruthy());

    fireEvent.click(screen.getByTestId('es-clear'));
    await waitFor(() => expect(screen.queryByTestId('electrostatics-legend')).toBeNull());
    expect(fake.clearTheme).toHaveBeenCalled();
    expect(useStudio.getState().surfaceColoring.kind).toBe('none');
    expect(fake.domainColors).toEqual({ red: 255, green: 0, blue: 0 });
  });

  it('reports invalid current parameters explicitly while keeping older applied result, legend and domain intact', async () => {
    const grid = makeGrid();
    let jobPostCount = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/capabilities')) return jsonRes({ available: true, missing: [], reasons: [], versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' } });
      if (url.endsWith('/v1/electrostatics/jobs') && init?.method === 'POST') {
        jobPostCount++;
        return jsonRes({ jobId: 'job-inv-1', status: 'succeeded', cacheKey: grid.cacheKey, cacheHit: true, job: makeSnapshot('job-inv-1', 'succeeded', grid) }, 200);
      }
      throw new Error('Unexpected network ' + url);
    }));

    const fake = makeFakeRuntime();
    renderEsPanel(fake.runtime);
    await openSolverModalAndCheck();
    await waitFor(() => expect((screen.getByTestId('es-calculate') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('es-calculate'));

    const legend = await screen.findByTestId('electrostatics-legend');
    expect(legend.getAttribute('data-range-r')).toBe('6');
    expect(legend.getAttribute('data-cache-key')).toBe(grid.cacheKey);
    expect(screen.getByTestId('es-legend-min').textContent).toBe('-6');
    expect(screen.getByTestId('es-legend-max').textContent).toBe('+6');
    expect(screen.queryByTestId('es-stale')).toBeNull();

    const scBefore = useStudio.getState().surfaceColoring;
    if (scBefore.kind !== 'electrostatics') throw new Error('Expected applied ES domain coloring');
    const fieldKeyBefore = scBefore.fieldKey;
    const domainRangeBefore = [...scBefore.domain];
    const appliedBefore = useElectrostaticsStore.getState().applied;
    expect(appliedBefore).not.toBeNull();

    // Non-numeric dime triple: explicit invalid-parameters reason, never reported as matching/drift-free.
    act(() => {
      useElectrostaticsStore.getState().setDimeText('65, nope, 65');
    });
    const stale1 = await screen.findByTestId('es-stale');
    expect(stale1.getAttribute('data-reason')).toBe('invalid-parameters');
    expect(stale1.textContent).toContain(INVALID_PARAMS_MESSAGE);
    expect(stale1.textContent).not.toContain('Potential coloring was removed');
    expect(hasParameterDrift(useElectrostaticsStore.getState().applied!)).toBe(true);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(true);
    expect(useElectrostaticsStore.getState().applied).toBe(appliedBefore);
    const scInvalid = useStudio.getState().surfaceColoring;
    expect(scInvalid.kind).toBe('electrostatics');
    if (scInvalid.kind === 'electrostatics') {
      expect(scInvalid.fieldKey).toBe(fieldKeyBefore);
      expect(scInvalid.domain).toEqual(domainRangeBefore);
    }
    expect(screen.getByTestId('electrostatics-legend').getAttribute('data-cache-key')).toBe(grid.cacheKey);
    expect(screen.getByTestId('es-legend-min').textContent).toBe('-6');
    expect(screen.getByTestId('es-legend-max').textContent).toBe('+6');
    expect(fake.applyTheme).toHaveBeenCalledTimes(1);
    expect(fake.clearTheme).not.toHaveBeenCalled();
    expect(jobPostCount).toBe(1);

    // Clicking Calculate with invalid params fails fast with invalid_parameters and keeps previous result shown.
    fireEvent.click(screen.getByTestId('es-calculate'));
    const err = await screen.findByTestId('es-error');
    expect(err.getAttribute('data-code')).toBe('invalid_parameters');
    expect(screen.getByTestId('es-stale').getAttribute('data-reason')).toBe('invalid-parameters');
    expect(screen.getByTestId('es-stale').textContent).toContain(INVALID_PARAMS_MESSAGE);
    expect(screen.getByTestId('electrostatics-legend').getAttribute('data-cache-key')).toBe(grid.cacheKey);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(true);
    expect(jobPostCount).toBe(1);
    expect(fake.applyTheme).toHaveBeenCalledTimes(1);

    // Numeric but invalid pdie=0 also shows invalid-parameters (not plain parameter-drift).
    act(() => {
      useElectrostaticsStore.getState().setDimeText('65, 65, 65');
      useElectrostaticsStore.getState().setSolverNumber('pdie', 0);
    });
    await waitFor(() => expect(screen.getByTestId('es-stale').getAttribute('data-reason')).toBe('invalid-parameters'));
    expect(screen.getByTestId('es-stale').textContent).toContain(INVALID_PARAMS_MESSAGE);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(true);
    const scZero = useStudio.getState().surfaceColoring;
    if (scZero.kind === 'electrostatics') expect(scZero.fieldKey).toBe(fieldKeyBefore);
    expect(jobPostCount).toBe(1);

    // Restoring valid, matching parameters clears banner without detaching theme.
    act(() => {
      useElectrostaticsStore.getState().setSolverNumber('pdie', 2);
    });
    await waitFor(() => expect(screen.queryByTestId('es-stale')).toBeNull());
    expect(screen.getByTestId('electrostatics-legend').getAttribute('data-cache-key')).toBe(grid.cacheKey);
    expect(useElectrostaticsStore.getState().themeAttached).toBe(true);
    expect(fake.clearTheme).not.toHaveBeenCalled();

    // Valid non-matching parameter change still uses parameter-drift reason.
    act(() => {
      useElectrostaticsStore.getState().setSolverNumber('pdie', 4);
    });
    await waitFor(() => expect(screen.getByTestId('es-stale').getAttribute('data-reason')).toBe('parameter-drift'));
    expect(screen.getByTestId('es-stale').textContent).toContain(STALE_PARAMS_MESSAGE);
    expect(screen.getByTestId('electrostatics-legend').getAttribute('data-cache-key')).toBe(grid.cacheKey);
  });

  it('exposes dime xyz inputs and collapsible fine/coarse box controls wired to solver parameters', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const url = String(input);
      if (url.endsWith('/capabilities')) return jsonRes({ available: true, missing: [], reasons: [], versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' } });
      throw new Error('Unexpected network ' + url);
    }));
    const fake = makeFakeRuntime();
    renderEsPanel(fake.runtime);

    commitNumberInput('es-dime-x', 81);
    expect(useElectrostaticsStore.getState().dimeText.split(',')[0].trim()).toBe('81');

    const box = screen.getByTestId('es-advanced-box');
    const trigger = within(box).getByRole('button');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(within(box).getByTestId('es-fglen-x')).toBeTruthy();
    commitNumberInput('es-fglen-x', 40);
    expect(useElectrostaticsStore.getState().fglenText.startsWith('40')).toBe(true);
  });

  it('shows job error.code and error.message on failed job without touching surface colors or legend', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/capabilities')) return jsonRes({ available: true, missing: [], reasons: [], versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' } });
      if (url.endsWith('/v1/electrostatics/jobs') && init?.method === 'POST') {
        return jsonRes({ jobId: 'jfail', status: 'queued', cacheKey: 'ck', cacheHit: false }, 202);
      }
      if (url.endsWith('/v1/electrostatics/jobs/jfail')) {
        return jsonRes(makeSnapshot('jfail', 'failed', null, { error: { code: 'prep_failed', message: 'PDB2PQR failed on residue XYZ', stage: 'prep' } }));
      }
      throw new Error('Unexpected ' + url);
    }));

    const fake = makeFakeRuntime();
    renderEsPanel(fake.runtime);
    await openSolverModalAndCheck();
    await waitFor(() => expect((screen.getByTestId('es-calculate') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('es-calculate'));

    const err = await screen.findByTestId('es-error', undefined, { timeout: 4000 });
    expect(err.getAttribute('data-code')).toBe('prep_failed');
    expect(err.textContent).toContain('prep_failed');
    expect(err.textContent).toContain('PDB2PQR failed on residue XYZ');
    expect(fake.applyTheme).not.toHaveBeenCalled();
    expect(screen.queryByTestId('electrostatics-legend')).toBeNull();
  }, 10_000);

  it('handles 503 solver_unavailable during Calculate with es-prerequisite and disables further Calculate', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/capabilities')) return jsonRes({ available: true, missing: [], reasons: [], versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' } });
      if (url.endsWith('/v1/electrostatics/jobs') && init?.method === 'POST') {
        return jsonRes({ error: 'solver_unavailable', code: 'solver_unavailable', available: false, missing: ['apbs'], reasons: ['APBS crashed prerequisite check'], message: 'APBS unavailable' }, 503);
      }
      throw new Error('Unexpected ' + url);
    }));

    const fake = makeFakeRuntime();
    renderEsPanel(fake.runtime);
    await openSolverModalAndCheck();
    await waitFor(() => expect((screen.getByTestId('es-calculate') as HTMLButtonElement).disabled).toBe(false), { timeout: 4000 });
    fireEvent.click(screen.getByTestId('es-calculate'));

    const err = await screen.findByTestId('es-error', undefined, { timeout: 4000 });
    expect(err.getAttribute('data-code')).toBe('solver_unavailable');
    const prereq = await screen.findByTestId('es-prerequisite', undefined, { timeout: 4000 });
    expect(prereq.textContent).toContain('APBS crashed prerequisite check');
    expect((screen.getByTestId('es-calculate') as HTMLButtonElement).disabled).toBe(true);
    expect(fake.applyTheme).not.toHaveBeenCalled();
  });

  it('Cancel calls /cancel + aborts and ignores a late succeeded poll response', async () => {
    const grid = makeGrid();
    let resolveLatePoll: ((r: Response) => void) | null = null;
    const cancelUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/capabilities')) return jsonRes({ available: true, missing: [], reasons: [], versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' } });
      if (url.endsWith('/v1/electrostatics/jobs') && init?.method === 'POST') {
        return jsonRes({ jobId: 'slow-1', status: 'queued', cacheKey: 'ck', cacheHit: false }, 202);
      }
      if (url.endsWith('/v1/electrostatics/jobs/slow-1/cancel')) {
        cancelUrls.push(url);
        return jsonRes(makeSnapshot('slow-1', 'cancelled'));
      }
      if (url.endsWith('/v1/electrostatics/jobs/slow-1')) {
        return new Promise<Response>((res) => {
          resolveLatePoll = res;
        });
      }
      throw new Error('Unexpected ' + url);
    }));

    const fake = makeFakeRuntime();
    renderEsPanel(fake.runtime);
    await openSolverModalAndCheck();
    await waitFor(() => expect((screen.getByTestId('es-calculate') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('es-calculate'));

    await waitFor(() => expect((screen.getByTestId('es-cancel') as HTMLButtonElement).disabled).toBe(false));
    await waitFor(() => expect(resolveLatePoll).not.toBeNull(), { timeout: 4000 });
    fireEvent.click(screen.getByTestId('es-cancel'));
    await waitFor(() => expect(cancelUrls.length).toBe(1));

    const status = await screen.findByTestId('es-job-status');
    expect(status.getAttribute('data-status')).toBe('cancelled');
    expect(status.textContent).toContain('Cancelled');

    // Late succeeded arrives after Cancel -> must be ignored.
    resolveLatePoll!(jsonRes(makeSnapshot('slow-1', 'succeeded', grid)));
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.applyTheme).not.toHaveBeenCalled();
    expect(screen.queryByTestId('electrostatics-legend')).toBeNull();
    expect(useElectrostaticsStore.getState().jobStatus).toBe('cancelled');
  }, 10_000);
});

describe('ElectrostaticsPanel external OpenDX import', () => {
  it('imports and applies a confirmed external .dx with explicit user-imported provenance and ZERO solver jobs', async () => {
    let jobPosts = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const url = String(input);
      if (url.endsWith('/capabilities')) {
        return jsonRes({ available: false, missing: ['apbs'], reasons: ['APBS not installed'], versions: { apbs: null, pdb2pqr: null } });
      }
      if (url.endsWith('/v1/electrostatics/jobs')) {
        jobPosts++;
        throw new Error('External .dx must never submit solver jobs');
      }
      throw new Error('Unexpected ' + url);
    }));

    const fake = makeFakeRuntime();
    renderEsPanel(fake.runtime);
    const prereq = await screen.findByTestId('es-prerequisite');
    expect(prereq).toBeTruthy();

    const fileInput = screen.getByTestId('es-dx-input');
    const file = new File([smallDxText()], 'my-external-grid.dx', { type: 'text/plain' });
    fireEvent.change(fileInput, { target: { files: [file] } });

    const banner = await screen.findByTestId('es-dx-banner');
    expect(banner.textContent).toContain('my-external-grid.dx');
    expect(screen.getByText('Grid matches loaded structure')).toBeTruthy();
    expect(screen.getByTestId('es-dx-fingerprint').textContent).toContain(FP);

    const applyBtn = screen.getByTestId('es-dx-apply') as HTMLButtonElement;
    expect(applyBtn.disabled).toBe(true);
    fireEvent.click(screen.getByTestId('es-dx-confirm'));
    await waitFor(() => expect(applyBtn.disabled).toBe(false));
    fireEvent.click(applyBtn);

    const legend = await screen.findByTestId('electrostatics-legend');
    expect(legend.getAttribute('data-source-kind')).toBe('external-dx');
    expect(legend.getAttribute('data-units')).toBe('kT/e');
    const provText = screen.getByTestId('electrostatics-legend-provenance').textContent ?? '';
    expect(provText).toContain('External OpenDX grid (user-imported)');
    expect(provText).toContain('my-external-grid.dx');
    expect(provText).not.toContain('Calculated via solver service');
    expect(legend.textContent).not.toContain('calculated by this session');
    // No false parameter-drift stale banner immediately after import.
    expect(screen.queryByTestId('es-stale')).toBeNull();
    expect(jobPosts).toBe(0);
    expect(fake.applyTheme).toHaveBeenCalledTimes(1);
  });
});
