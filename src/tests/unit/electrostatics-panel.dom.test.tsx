/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ElectrostaticGridV1, ElectrostaticJobSnapshot } from '../../domain/electrostatics';
import { computeElectrostaticCacheKey } from '../../domain/electrostatics';
import ElectrostaticsPanel from '../../graphics/electrostatics/ElectrostaticsPanel';
import {
  STALE_PARAMS_MESSAGE,
  resetElectrostaticsStateForTests,
} from '../../graphics/electrostatics/controller';
import { useElectrostaticsStore } from '../../graphics/electrostatics/store';
import type { ElectrostaticsRuntime } from '../../graphics/electrostatics/runtime';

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
  let notify: (() => void) | null = null;
  const domainColors = { red: 255, green: 0, blue: 0 }; // prior surface/domain coloring untouched
  const applyTheme = vi.fn(async (_o: { grid: ElectrostaticGridV1; objectIds: string[]; paletteId: string; rangeR: number }) => ({ objectIds: ['obj-1'] }));
  const recolorTheme = vi.fn(async (_o: { paletteId: string; rangeR: number }) => true);
  const clearTheme = vi.fn(async (_o?: { hideAutoShownSurface?: boolean }) => undefined);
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
      notify = cb;
      return () => {
        if (notify === cb) notify = null;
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
      notify?.();
    },
  };
}

beforeEach(() => {
  window.localStorage.clear();
  resetElectrostaticsStateForTests();
  useElectrostaticsStore.setState({ solverUrl: 'http://127.0.0.1:8795', solverToken: '' });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetElectrostaticsStateForTests();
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
    render(<ElectrostaticsPanel runtime={fake.runtime} />);
    fireEvent.click(screen.getByTestId('es-check-solver'));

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
    render(<ElectrostaticsPanel runtime={fake.runtime} />);
    fireEvent.click(screen.getByTestId('es-check-solver'));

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
    render(<ElectrostaticsPanel runtime={fake.runtime} />);
    fireEvent.click(screen.getByTestId('es-check-solver'));
    await waitFor(() => expect((screen.getByTestId('es-calculate') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('es-calculate'));
    await screen.findByTestId('electrostatics-legend');
    expect(fake.applyTheme).toHaveBeenCalledTimes(1);

    fake.changeStructure('sha256:' + 'b'.repeat(64));
    await screen.findByTestId('es-stale');
    expect(screen.getByTestId('es-stale').textContent).toContain(STALE_PARAMS_MESSAGE);
    expect(fake.clearTheme).toHaveBeenCalled();
    expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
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
    render(<ElectrostaticsPanel runtime={runtime} />);
    await screen.findByTestId('es-stale');
    await waitFor(() => expect(fake.clearTheme).toHaveBeenCalled());
    expect(useElectrostaticsStore.getState().themeAttached).toBe(false);
    expect(screen.getByTestId('es-stale').textContent).toContain('Recalculate');
  });
});

describe('ElectrostaticsPanel solver calculation, legend, zero-job recolor and error states', () => {
  it('runs real client flow, renders full kT/e legend with provenance and APBS input, and recolors palette/range with zero new jobs', async () => {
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
    render(<ElectrostaticsPanel runtime={fake.runtime} />);
    fireEvent.click(screen.getByTestId('es-check-solver'));
    await waitFor(() => expect((screen.getByTestId('es-calculate') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('es-calculate'));

    const legend = await screen.findByTestId('electrostatics-legend');
    expect(jobPostCount).toBe(1);
    expect(fake.applyTheme).toHaveBeenCalledTimes(1);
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

    expect(screen.getByTestId('electrostatics-legend-apbs-input').textContent).toContain('mg-auto');
    expect(screen.getByTestId('electrostatics-legend-cachekey').textContent).toContain(grid.cacheKey.slice(0, 12));

    // Palette change -> recolor in place, 0 new solver jobs.
    fireEvent.change(screen.getByTestId('es-palette'), { target: { value: 'blue-white-red' } });
    await waitFor(() => expect(screen.getByTestId('electrostatics-legend-polarity').textContent).toContain('Blue = negative potential'));
    expect(screen.getByTestId('electrostatics-legend-polarity').textContent).toContain('Red = positive potential');
    expect(screen.getByTestId('electrostatics-legend').getAttribute('data-palette')).toBe('blue-white-red');
    expect(fake.recolorTheme).toHaveBeenCalled();

    // Manual range R=5 then R=10 -> legend ticks update with zero new jobs.
    fireEvent.change(screen.getByTestId('es-range-mode'), { target: { value: 'manual' } });
    await waitFor(() => expect(screen.getByTestId('es-legend-min').textContent).toBe('-5'));
    expect(screen.getByTestId('es-legend-max').textContent).toBe('+5');
    fireEvent.change(screen.getByTestId('es-manual-r'), { target: { value: '10' } });
    await waitFor(() => expect(screen.getByTestId('es-legend-min').textContent).toBe('-10'));
    expect(screen.getByTestId('es-legend-max').textContent).toBe('+10');
    expect(jobPostCount).toBe(1);
    expect(fake.applyTheme).toHaveBeenCalledTimes(1);

    // Changing a solver parameter shows parameter-drift stale banner (no silent rerun).
    fireEvent.change(screen.getByTestId('es-pdie'), { target: { value: '4' } });
    await screen.findByTestId('es-stale');
    expect(screen.getByTestId('es-stale').textContent).toContain(STALE_PARAMS_MESSAGE);
    expect(jobPostCount).toBe(1);

    // Show legend toggle and Clear restore.
    fireEvent.click(screen.getByTestId('es-show-legend'));
    expect(screen.queryByTestId('electrostatics-legend')).toBeNull();
    fireEvent.click(screen.getByTestId('es-show-legend'));
    expect(screen.getByTestId('electrostatics-legend')).toBeTruthy();

    fireEvent.click(screen.getByTestId('es-clear'));
    await waitFor(() => expect(screen.queryByTestId('electrostatics-legend')).toBeNull());
    expect(fake.clearTheme).toHaveBeenCalled();
    expect(fake.domainColors).toEqual({ red: 255, green: 0, blue: 0 });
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
    render(<ElectrostaticsPanel runtime={fake.runtime} />);
    fireEvent.click(screen.getByTestId('es-check-solver'));
    await waitFor(() => expect((screen.getByTestId('es-calculate') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('es-calculate'));

    const err = await screen.findByTestId('es-error');
    expect(err.getAttribute('data-code')).toBe('prep_failed');
    expect(err.textContent).toContain('prep_failed');
    expect(err.textContent).toContain('PDB2PQR failed on residue XYZ');
    expect(fake.applyTheme).not.toHaveBeenCalled();
    expect(screen.queryByTestId('electrostatics-legend')).toBeNull();
  });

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
    render(<ElectrostaticsPanel runtime={fake.runtime} />);
    fireEvent.click(screen.getByTestId('es-check-solver'));
    await waitFor(() => expect((screen.getByTestId('es-calculate') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('es-calculate'));

    const err = await screen.findByTestId('es-error');
    expect(err.getAttribute('data-code')).toBe('solver_unavailable');
    const prereq = await screen.findByTestId('es-prerequisite');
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
    render(<ElectrostaticsPanel runtime={fake.runtime} />);
    fireEvent.click(screen.getByTestId('es-check-solver'));
    await waitFor(() => expect((screen.getByTestId('es-calculate') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId('es-calculate'));

    await waitFor(() => expect((screen.getByTestId('es-cancel') as HTMLButtonElement).disabled).toBe(false));
    await waitFor(() => expect(resolveLatePoll).not.toBeNull());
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
  });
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
    render(<ElectrostaticsPanel runtime={fake.runtime} />);
    const prereq = await screen.findByTestId('es-prerequisite');
    expect(prereq).toBeTruthy();

    const fileInput = screen.getByTestId('es-dx-input');
    const file = new File([smallDxText()], 'my-external-grid.dx', { type: 'text/plain' });
    fireEvent.change(fileInput, { target: { files: [file] } });

    const banner = await screen.findByTestId('es-dx-banner');
    expect(banner.textContent).toContain('my-external-grid.dx');
    expect(banner.textContent).toContain('Grid matches loaded structure');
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
