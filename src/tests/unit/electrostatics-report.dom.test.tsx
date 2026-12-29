/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/fileIo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/fileIo')>()),
  downloadBlob: vi.fn(),
}));

import { downloadBlob } from '@/app/fileIo';
import ElectrostaticsPanel from '../../graphics/electrostatics/ElectrostaticsPanel';
import { ElectrostaticsReportSection } from '../../graphics/electrostatics/ElectrostaticsReportSection';
import {
  STALE_PARAMS_MESSAGE,
  resetElectrostaticsStateForTests,
} from '../../graphics/electrostatics/controller';
import type { ElectrostaticsRuntime } from '../../graphics/electrostatics/runtime';
import { useElectrostaticsStore } from '../../graphics/electrostatics/store';
import { createExternalDxReport, computeElectrostaticCacheKey, type ElectrostaticFieldReport, type ElectrostaticGridV1 } from '@/domain/electrostatics';
import { parseDxGrid } from '@/domain/electrostatics';
import { session, useStudio } from '@/stores/studioStore';

function makeReport(): ElectrostaticFieldReport {
  return {
    reportVersion: 1,
    sourceKind: 'solver',
    input: {
      sha256: 'abcdef0123456789input', format: 'pdb', atomCount: 335, heavyAtomCount: 327,
      hydrogenCount: 8, residueCount: 54, chainCount: 2,
    },
    prepared: {
      atomCount: 650, heavyAtomCount: 320, hydrogenCount: 330, addedHydrogenCount: 322,
      droppedHeavyAtomCount: 7, unmatchedHeavyCount: 7, residueCount: 46,
    },
    tools: {
      pdb2pqr: { version: '3.8.0', argv: ['pdb2pqr', '--ff=AMBER', 'in.pdb', 'out.pqr'] },
      apbs: { version: '3.5.0', argv: ['apbs', 'in.apbs'] },
    },
    parameters: {
      prep: { forcefield: 'AMBER', ph: 7, dropWater: true },
      solver: { method: 'mg-auto', pdie: 2, sdie: 78.54, dime: [65, 65, 65] },
    },
    units: {
      length: 'angstrom', potential: 'kT/e', bohrToAngstrom: 0.529177210903,
      temperatureUnit: 'K', dxLengthUnits: 'angstrom', dxUnitsHeader: null, unitSource: 'solver',
    },
    grid: {
      origin: [-10, -20, -30], spacing: [0.5, 0.5, 0.5], dimensions: [65, 65, 65],
      voxelCount: 274625, dtype: 'float32', byteOrder: 'little',
      valuesOrder: 'x-outer, y-middle, z-fastest ((i*ny + j)*nz + k)', units: 'kT/e', dxSha256: 'dxhash123',
    },
    warnings: ['Propka used default pKa for HIS 10'],
    diff: {
      unmatched: [
        { chain: 'B', resSeq: 10, iCode: 'A', resName: 'HOH', atomName: 'O', atomClass: 'heavy', reason: 'dropped by --drop-water' },
      ],
      unmatchedTotal: 1007,
      unmatchedTruncated: true,
      renamed: [
        { chain: 'A', resSeq: 7, iCode: '', fromResName: 'HIS', toResName: 'HIE', fromAtomName: 'H', toAtomName: 'HE2' },
      ],
      renamedTotal: 1,
      renamedTruncated: false,
      added: [],
      addedTotal: 0,
      addedHydrogenCount: 0,
      addedHeavyCount: 0,
      addedTruncated: false,
      unverified: [
        {
          chain: 'A', resSeq: 200, iCode: 'B', resName: 'ATP', componentClass: 'ligand',
          status: 'unverified', outcome: 'retained', reason: 'non-polymer ligand parameters not verified',
        },
      ],
      unverifiedTotal: 1,
      unverifiedTruncated: false,
    },
  };
}

function makePdb(): string {
  return [
    'ATOM      1  N   ALA A   1      10.000  10.000  10.000  1.00 20.00           N  ',
    'ATOM      2  CA  ALA A   1      11.500  10.000  10.000  1.00 20.00           C  ',
    'ATOM      3  C   ALA A   1      12.500  11.200  10.000  1.00 20.00           C  ',
    'ATOM      4  O   ALA A   1      13.500  11.000  10.400  1.00 20.00           O  ',
    'END',
  ].join('\n') + '\n';
}

function makeSolverGrid(fp: string, report: ElectrostaticFieldReport | null, origin: [number, number, number] = [-10, -10, -10]): ElectrostaticGridV1 {
  const prepParams = { forcefield: 'AMBER', ph: 7, dropWater: true };
  const solverParams = { method: 'mg-auto', pdie: 2, sdie: 78.54, dime: [65, 65, 65] };
  return {
    formatVersion: 1,
    origin,
    spacing: [2.5, 2.5, 2.5],
    dimensions: [3, 3, 3],
    units: 'kT/e',
    values: Array.from({ length: 27 }, (_, i) => i - 13),
    structureFingerprint: fp,
    prepParams,
    solver: { name: 'APBS', version: '3.5.0', parameters: solverParams },
    createdAt: '2026-12-01T12:00:00.000Z',
    cacheKey: computeElectrostaticCacheKey({
      structureFingerprint: fp, prepParams, solverVersion: '3.5.0', solverParameters: solverParams,
    }),
    provenance: {
      generator: 'apbs-solver',
      pdb2pqrVersion: '3.8.0',
      ...(report ? { report } : {}),
    },
  };
}

function smallDxText(): string {
  const values = Array.from({ length: 27 }, (_, i) => i * 0.5 - 6);
  return [
    'object 1 class gridpositions counts 3 3 3',
    'origin -12 -12 -12',
    'delta 12 0 0',
    'delta 0 12 0',
    'delta 0 0 12',
    'object 2 class gridconnections counts 3 3 3',
    `object 3 class array type double rank 0 items ${values.length} data follows`,
    values.join(' '),
    'attribute "units" string "kT/e"',
    'object "field" class field',
    'end',
  ].join('\n');
}

async function loadObject(): Promise<{ objId: string; fp: string }> {
  await session.newProject();
  await session.openPdbText(makePdb(), 'protA');
  const objId = session.listElectrostaticsObjects()[0]!.objectId;
  const fp = session.getElectrostaticsFingerprintForObject(objId)!;
  return { objId, fp };
}

async function readMockedBlob(index = 0): Promise<{ name: string; mime: string; json: unknown }> {
  const calls = vi.mocked(downloadBlob).mock.calls;
  const [name, blob] = calls[index]!;
  const text = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsText(blob);
  });
  return { name, mime: blob.type, json: JSON.parse(text) };
}

beforeEach(async () => {
  window.localStorage.clear();
  cleanup();
  vi.mocked(downloadBlob).mockReset();
  resetElectrostaticsStateForTests();
  const kind = useStudio.getState().surfaceColoring.kind;
  if (kind === 'electrostatics') await session.clearElectrostaticsSurfaceTheme();
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Unexpected network fetch in DOM test'); }));
  useElectrostaticsStore.setState({ solverUrl: 'http://127.0.0.1:8795', solverToken: '' });
});

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  resetElectrostaticsStateForTests();
  const kind = useStudio.getState().surfaceColoring.kind;
  if (kind === 'electrostatics') await session.clearElectrostaticsSurfaceTheme();
});

describe('ElectrostaticsReportSection DOM rendering and export', () => {
  it('renders source badge, versions, canonical params, separate display params and 4 diff lists', async () => {
    const { objId, fp } = await loadObject();
    const report = makeReport();
    const grid = makeSolverGrid(fp, report);
    await session.applyElectrostaticsSurfaceTheme({
      grid, objectIds: [objId], paletteId: 'red-white-blue', rangeR: 5, sourceKind: 'solver',
    });
    const sc = useStudio.getState().surfaceColoring;
    const fieldKey = sc.kind === 'electrostatics' ? sc.fieldKey : '';
    render(<ElectrostaticsReportSection fieldKey={fieldKey} />);

    expect(screen.getByTestId('es-report-section')).toBeTruthy();
    expect(screen.getByTestId('es-report-source').textContent).toContain('APBS solver');
    expect(screen.getByTestId('es-report-version').textContent).toContain('1');
    expect(screen.getByTestId('es-report-tools').textContent).toContain('3.8.0');
    expect(screen.getByTestId('es-report-tools').textContent).toContain('3.5.0');
    expect(screen.getByTestId('es-report-input-summary').textContent).toContain('335');
    expect(screen.getByTestId('es-report-input-summary').textContent).toContain('abcdef0123456789input');
    expect(screen.getByTestId('es-report-units').textContent).toContain('kT/e');
    expect(screen.getByTestId('es-report-units').textContent).toContain('angstrom');
    expect(screen.getByTestId('es-report-units').textContent).toContain('274625');

    const paramsBlock = screen.getByTestId('es-report-params');
    expect(paramsBlock.textContent).toContain('pdie');
    expect(paramsBlock.textContent).toContain('2');
    expect(paramsBlock.textContent).not.toContain('red-white-blue');
    expect(paramsBlock.textContent).not.toContain('opacity');

    const displayBlock = screen.getByTestId('es-report-display-params');
    expect(displayBlock.textContent).toContain('red-white-blue');
    expect(displayBlock.textContent).toContain('display-only');

    const unmatched = screen.getByTestId('es-report-unmatched');
    expect(unmatched.textContent).toContain('1007');
    expect(unmatched.textContent).toContain('B:10A');
    expect(unmatched.textContent).toContain('HOH O');
    expect(unmatched.textContent).toContain('Showing first 1 of 1007');

    const renamed = screen.getByTestId('es-report-renamed');
    expect(renamed.textContent).toContain('A:7');
    expect(renamed.textContent).toContain('HIS H → HIE HE2');

    // Empty added list renders exact None empty state.
    expect(screen.getByTestId('es-report-added').textContent).toContain('None');

    const unverified = screen.getByTestId('es-report-unverified');
    expect(unverified.textContent).toContain('ATP');
    expect(unverified.textContent).toContain('A:200B');
    expect(unverified.textContent).toContain('unverified');
    expect(unverified.textContent).toContain('retained');
    expect(unverified.textContent).toContain('ligand');

    // Export downloads JSON matching report verbatim.
    fireEvent.click(screen.getByTestId('es-report-export'));
    expect(vi.mocked(downloadBlob)).toHaveBeenCalledTimes(1);
    const exported = await readMockedBlob(0);
    expect(exported.name.endsWith('-provenance-report.json')).toBe(true);
    expect(exported.name.startsWith(fieldKey.replace(/[^a-zA-Z0-9._-]+/g, '-'))).toBe(true);
    expect(exported.mime).toBe('application/json');
    expect(exported.json).toEqual(report);
  });

  it('external DX report renders Unknown tool versions/params without fake solver strings and exports', () => {
    const parsed = parseDxGrid(smallDxText(), { lengthUnits: 'angstrom', structureFingerprint: 'sha256:ext' });
    const extReport = createExternalDxReport(parsed, { fileName: 'imported.dx' });
    session.setFieldReport('esg:external-test', extReport);
    render(<ElectrostaticsReportSection fieldKey="esg:external-test" />);

    expect(screen.getByTestId('es-report-source').textContent).toContain('External .dx');
    expect(screen.getByTestId('es-report-source').textContent).toContain('solver provenance unknown');
    expect(screen.getByTestId('es-report-tools').textContent).toContain('PDB2PQR version: Unknown');
    expect(screen.getByTestId('es-report-tools').textContent).toContain('APBS version: Unknown');
    expect(screen.getByTestId('es-report-tools').textContent).not.toMatch(/3\.5|3\.8/);
    expect(screen.getByTestId('es-report-params').textContent).toContain('Unknown');
    expect(screen.getByTestId('es-report-params').textContent).not.toContain('pdie');
    expect(screen.getByTestId('es-report-units').textContent).toContain('DX units header');
  });

  it('disables export with clear message when no report exists for fieldKey', () => {
    render(<ElectrostaticsReportSection fieldKey={null} />);
    expect(screen.getByTestId('es-report-empty').textContent).toContain('No provenance report');
    const btn = screen.getByTestId('es-report-export');
    expect(btn.getAttribute('aria-disabled') === 'true' || (btn as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(btn);
    expect(vi.mocked(downloadBlob)).not.toHaveBeenCalled();
  });
});

describe('ElectrostaticsPanel integration: display-only edits vs compute drift', () => {
  function buildRuntime(objId: string, fp: string): ElectrostaticsRuntime {
    return {
      listObjects: () => [{ objectId: objId, name: 'protA', format: 'pdb', revision: 0, atomCount: 4 }],
      getStructureInfo: () => ({
        objectId: objId, name: 'protA', format: 'pdb', revision: 0, atomCount: 4,
        fingerprint: fp, pdbText: makePdb(),
        bounds: { min: [10, 10, 10], max: [14, 11, 11] },
      }),
      getFingerprint: (id) => (id === objId ? fp : null),
      applyTheme: async (opts) => session.applyElectrostaticsSurfaceTheme(opts),
      recolorTheme: async (opts) => session.recolorElectrostaticsSurfaceTheme(opts),
      clearTheme: async (opts) => session.clearElectrostaticsSurfaceTheme(opts),
      subscribeObjects: () => () => {},
    };
  }

  it('mounts es-report-section in panel, palette/range recolor keeps report params, pdie edit marks parameter-drift stale', async () => {
    const { objId, fp } = await loadObject();
    const report = makeReport();
    const grid = makeSolverGrid(fp, report);
    const runtime = buildRuntime(objId, fp);
    await session.applyElectrostaticsSurfaceTheme({
      grid, objectIds: [objId], paletteId: 'red-white-blue', rangeR: 5, sourceKind: 'solver', targetFingerprint: fp,
    });
    useElectrostaticsStore.setState({
      applied: {
        fieldKey: useStudio.getState().surfaceColoring.kind === 'electrostatics'
          ? (useStudio.getState().surfaceColoring as { fieldKey: string }).fieldKey
          : '',
        grid,
        targetObjectId: objId,
        objectIds: [objId],
        structureFingerprint: fp,
        targetFingerprint: fp,
        sourceKind: 'solver',
        sourceLabel: 'APBS solver',
        paletteId: 'red-white-blue',
        rangeR: 5,
        autoRangeR: 5,
        requestKey: null,
        apbsVersion: '3.5.0',
        pdb2pqrVersion: '3.8.0',
        jobId: null,
        requestedPrep: grid.prepParams,
        requestedSolver: grid.solver.parameters,
      },
      themeAttached: true,
      paletteId: 'red-white-blue',
      rangeMode: 'manual',
      manualR: 5,
      pdie: 2,
      solverStatus: 'available',
      capabilities: { available: true, missing: [], reasons: [], versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' } },
    });

    render(<ElectrostaticsPanel runtime={runtime} />);
    const wrapper = screen.getByTestId('es-report-section');
    expect(wrapper).toBeTruthy();
    await waitFor(() => expect(within(wrapper).getByTestId('es-report-source').textContent).toContain('APBS solver'));

    const reportKey = (useStudio.getState().surfaceColoring as { fieldKey: string }).fieldKey;
    const paramsBefore = JSON.stringify(session.getFieldReport(reportKey)!.parameters);
    const paramsTextBefore = within(wrapper).getByTestId('es-report-params').textContent;

    // Palette + manual R changes update display-only block but never solver report parameters.
    fireEvent.click(screen.getByTestId('es-palette'));
    fireEvent.click(await screen.findByRole('option', { name: /Blue – White – Red/ }));
    await waitFor(() => expect(within(wrapper).getByTestId('es-report-display-params').textContent).toContain('blue-white-red'));

    const manualR = screen.getByTestId('es-manual-r');
    fireEvent.change(manualR, { target: { value: '12' } });
    fireEvent.blur(manualR);
    await waitFor(() => expect(within(wrapper).getByTestId('es-report-display-params').textContent).toContain('[-12, 12]'));
    expect(within(wrapper).getByTestId('es-report-params').textContent).toBe(paramsTextBefore);
    expect(JSON.stringify(session.getFieldReport(reportKey)!.parameters)).toBe(paramsBefore);

    // Compute parameter edit -> stale parameter-drift banner, report params unchanged.
    const pdie = screen.getByTestId('es-pdie');
    fireEvent.change(pdie as never, { target: { value: '4' } });
    fireEvent.blur(pdie as never);
    await waitFor(() => expect(screen.getByTestId('es-stale')).toBeTruthy());
    expect(screen.getByTestId('es-stale').getAttribute('data-reason')).toBe('parameter-drift');
    expect(screen.getByTestId('es-stale').textContent).toContain(STALE_PARAMS_MESSAGE);
    expect(JSON.stringify(session.getFieldReport(reportKey)!.parameters)).toBe(paramsBefore);

  });
});
