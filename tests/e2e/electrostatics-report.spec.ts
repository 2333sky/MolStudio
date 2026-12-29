import { expect, test, type Page } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { resolve } from 'node:path';
import { getState, openApp } from './helpers';
import { computeElectrostaticCacheKey, parseDxGrid } from '../../src/domain/electrostatics';

/**
 * Issue #69 E2E (Mode 1 stub solver on dedicated port 8798):
 * - Solver report UI + Playwright `download` JSON export verification.
 * - Palette / color range edits trigger 0 new POST /jobs and never alter report
 *   compute `parameters`, whereas `pdie` drift shows parameter-drift stale banner.
 * - `/values.f32` failure falls back to `/dx` while preserving provenance report.
 * - External `.dx` import produces an explicit Unknown-provenance report (no
 *   fabricated APBS/PDB2PQR versions) and exports it as JSON.
 */

const PORT = 8798;
const BASE = `http://127.0.0.1:${PORT}`;
const FIXTURE_DIR = resolve(process.cwd(), 'services/electrostatics/fixtures');
const CRN_PDB_PATH = resolve(FIXTURE_DIR, '1crn.pdb');
const dxText = gunzipSync(readFileSync(resolve(FIXTURE_DIR, 'pot.dx.gz'))).toString('utf8');
const reference = JSON.parse(readFileSync(resolve(FIXTURE_DIR, 'reference_apbs.json'), 'utf8'));

const baseGrid = parseDxGrid(dxText, {
  lengthUnits: 'angstrom',
  structureFingerprint: reference.structureFingerprint,
  prepParams: reference.prepParams,
  solverVersion: reference.environment.apbsVersion,
  solverParameters: reference.solverParameters,
  cacheKey: reference.cacheKey,
});

const stubState = {
  postCount: 0,
  failValuesF32: false,
  jobs: new Map<string, { grid: Record<string, unknown>; body: Record<string, any>; report: Record<string, any> }>(),
};

function resetStub() {
  stubState.postCount = 0;
  stubState.failValuesF32 = false;
  stubState.jobs.clear();
}

function buildSolverReport(body: Record<string, any>, dims: number[], origin: number[], spacing: number[], valuesOrder: string) {
  return {
    reportVersion: 1,
    sourceKind: 'solver',
    input: {
      sha256: 'a'.repeat(64),
      format: 'pdb',
      atomCount: 335,
      heavyAtomCount: 327,
      hydrogenCount: 8,
      residueCount: 54,
      chainCount: 1,
    },
    prepared: {
      atomCount: 648,
      heavyAtomCount: 325,
      hydrogenCount: 323,
      addedHydrogenCount: 320,
      droppedHeavyAtomCount: 2,
      unmatchedHeavyCount: 2,
      residueCount: 46,
    },
    tools: {
      pdb2pqr: { version: '3.8.0', argv: ['pdb2pqr', '--ff=AMBER', 'in.pdb', 'out.pqr'] },
      apbs: { version: '3.5.0', argv: ['apbs', 'calculation.in'] },
    },
    parameters: { prep: { ...body.prep }, solver: { ...body.solver } },
    units: {
      length: 'angstrom',
      potential: 'kT/e',
      bohrToAngstrom: 0.529177210903,
      temperatureUnit: 'K',
      dxLengthUnits: 'angstrom',
      dxUnitsHeader: 'kT/e',
      unitSource: 'solver',
    },
    grid: {
      origin: [...origin],
      spacing: [...spacing],
      dimensions: [...dims],
      voxelCount: dims[0]! * dims[1]! * dims[2]!,
      dtype: 'float32',
      byteOrder: 'little',
      valuesOrder,
      units: 'kT/e',
      dxSha256: 'b'.repeat(64),
    },
    warnings: ['Stub PDB2PQR warning: example preparation note'],
    diff: {
      unmatched: [
        { chain: 'A', resSeq: 10, iCode: 'A', resName: 'HOH', atomName: 'O', atomClass: 'heavy', reason: 'drop-water' },
      ],
      unmatchedTotal: 2,
      unmatchedTruncated: false,
      renamed: [
        { chain: 'A', resSeq: 5, iCode: '', fromResName: 'HIS', toResName: 'HIE', fromAtomName: 'H', toAtomName: 'HE2' },
      ],
      renamedTotal: 1,
      renamedTruncated: false,
      added: [
        { chain: 'A', resSeq: 1, iCode: '', resName: 'ALA', atomName: 'HB3', isHydrogen: true },
      ],
      addedTotal: 1,
      addedHydrogenCount: 1,
      addedHeavyCount: 0,
      addedTruncated: false,
      unverified: [
        {
          chain: 'A', resSeq: 101, iCode: '', resName: 'SO4', componentClass: 'cofactor',
          status: 'unverified', outcome: 'retained', reason: 'cofactor parameters unverified',
        },
      ],
      unverifiedTotal: 1,
      unverifiedTruncated: false,
    },
  };
}

let server: Server;

test.beforeAll(async () => {
  server = createServer(async (req, res) => {
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    const sendJson = (body: unknown, status = 200) => {
      res.writeHead(status, { ...cors, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const url = (req.url ?? '').split('?')[0]!;
    try {
      if (req.method === 'GET' && url === '/capabilities') {
        sendJson({
          available: true,
          missing: [],
          reasons: [],
          versions: { apbs: '3.5.0', pdb2pqr: '3.8.0' },
          limits: { maxAtoms: 100000, maxGridVoxels: 4_000_000, hardMaxGridVoxels: 64_000_000, timeoutSeconds: 180 },
        });
        return;
      }
      if (req.method === 'POST' && url === '/v1/electrostatics/jobs') {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        stubState.postCount++;
        const jobId = `report-job-${stubState.postCount}`;
        const dims = [...baseGrid.dimensions];
        const origin = [...baseGrid.origin];
        const spacing = [...baseGrid.spacing];
        const report = buildSolverReport(
          body,
          dims,
          origin,
          spacing,
          String(baseGrid.provenance?.valuesOrder ?? 'x-outer, y-middle, z-fastest ((i*ny + j)*nz + k)'),
        );
        const cacheKey = computeElectrostaticCacheKey({
          structureFingerprint: body.structureFingerprint,
          prepParams: body.prep,
          solverVersion: '3.5.0',
          solverParameters: body.solver,
        });
        const gridMeta = {
          formatVersion: 1,
          origin,
          spacing,
          dimensions: dims,
          units: 'kT/e',
          structureFingerprint: body.structureFingerprint,
          prepParams: body.prep,
          solver: { name: 'APBS', version: '3.5.0', parameters: body.solver },
          createdAt: new Date().toISOString(),
          cacheKey,
          provenance: {
            generator: 'apbs-solver',
            pdb2pqrVersion: '3.8.0',
            report,
          },
        };
        const snapshot = {
          jobId,
          status: 'succeeded',
          stage: 'solve',
          cacheKey,
          structureFingerprint: body.structureFingerprint,
          prepParams: body.prep,
          solverParameters: body.solver,
          createdAt: gridMeta.createdAt,
          startedAt: gridMeta.createdAt,
          finishedAt: gridMeta.createdAt,
          error: null,
          grid: gridMeta,
          report,
        };
        stubState.jobs.set(jobId, { grid: { ...gridMeta, values: [...baseGrid.values] }, body, report });
        sendJson({ jobId, status: 'succeeded', cacheKey, cacheHit: false, job: snapshot, report }, 200);
        return;
      }
      const f32Match = /^\/v1\/electrostatics\/jobs\/([^/]+)\/values\.f32$/.exec(url);
      if (f32Match && req.method === 'GET') {
        if (stubState.failValuesF32) {
          sendJson({ code: 'unavailable', message: 'forced f32 failure' }, 500);
          return;
        }
        const job = stubState.jobs.get(decodeURIComponent(f32Match[1]!));
        if (!job) {
          sendJson({ code: 'not_found', message: 'no such job' }, 404);
          return;
        }
        const vals = Float32Array.from(job.grid.values as number[]);
        res.writeHead(200, { ...cors, 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.from(vals.buffer));
        return;
      }
      const dxMatch = /^\/v1\/electrostatics\/jobs\/([^/]+)\/dx$/.exec(url);
      if (dxMatch && req.method === 'GET') {
        res.writeHead(200, { ...cors, 'Content-Type': 'text/plain' });
        res.end(dxText);
        return;
      }
      sendJson({ code: 'not_found', message: url }, 404);
    } catch (err) {
      sendJson({ code: 'stub_error', message: err instanceof Error ? err.message : String(err) }, 500);
    }
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(PORT, '127.0.0.1', () => resolvePromise());
  });
});

test.afterAll(async () => {
  if (!server) return;
  const srv = server;
  server = undefined as unknown as Server;
  try { srv.closeAllConnections(); } catch { /* ignore */ }
  await new Promise<void>((r) => { try { srv.close(() => r()); } catch { r(); } });
});

test.beforeEach(() => {
  resetStub();
});

async function loadCrnAndOpenPanel(page: Page): Promise<void> {
  await openApp(page);
  await page.locator('header input[type="file"]').first().setInputFiles(CRN_PDB_PATH);
  await expect.poll(async () => (await getState(page)).objects.length, { timeout: 30_000 }).toBe(1);
  await page.locator('[data-rail-tool="electrostatics-surface"]').click();
  await expect(page.getByTestId('electrostatics-panel')).toBeVisible();
}

async function configureStubSolver(page: Page): Promise<void> {
  const dialog = page.getByRole('dialog', { name: 'APBS solver settings' });
  if ((await dialog.count()) === 0) await page.getByTestId('es-open-solver-settings').click();
  await expect(dialog).toBeVisible();
  await page.getByTestId('es-solver-url').fill(BASE);
  await page.getByTestId('es-solver-url').blur();
  await expect(page.getByTestId('es-check-solver')).toBeEnabled({ timeout: 15_000 });
  await page.getByTestId('es-check-solver').click();
  await expect(page.getByTestId('es-solver-status')).toHaveAttribute('data-status', 'available', { timeout: 15_000 });
  await dialog.getByRole('button', { name: 'Close dialog' }).click();
  await expect(dialog).toHaveCount(0);
}

async function exportAndReadReport(page: Page) {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('es-report-export').click(),
  ]);
  const path = await download.path();
  expect(path).toBeTruthy();
  return {
    filename: download.suggestedFilename(),
    json: JSON.parse(readFileSync(path!, 'utf8')) as Record<string, any>,
  };
}

test.describe('Electrostatics provenance report (issue #69)', () => {
  test('solver report renders, exports JSON, display edits make 0 new POSTs, pdie drift marks stale', async ({ page }) => {
    await loadCrnAndOpenPanel(page);
    await configureStubSolver(page);

    await expect(page.getByTestId('es-calculate')).toBeEnabled({ timeout: 15_000 });
    await page.getByTestId('es-calculate').click();
    await expect(page.getByTestId('electrostatics-legend')).toBeVisible({ timeout: 30_000 });

    const section = page.getByTestId('es-report-section');
    await expect(section).toBeVisible();
    await expect(page.getByTestId('es-report-source')).toHaveText('APBS solver');
    await expect(page.getByTestId('es-report-version')).toContainText('1');
    await expect(page.getByTestId('es-report-tools')).toContainText('3.8.0');
    await expect(page.getByTestId('es-report-tools')).toContainText('3.5.0');
    await expect(page.getByTestId('es-report-input-summary')).toContainText('335');
    await expect(page.getByTestId('es-report-units')).toContainText('angstrom');
    await expect(page.getByTestId('es-report-units')).toContainText('kT/e');
    await expect(page.getByTestId('es-report-params')).toContainText('pdie');
    await expect(page.getByTestId('es-report-unmatched')).toContainText('A:10A');
    await expect(page.getByTestId('es-report-renamed')).toContainText('HIS H');
    await expect(page.getByTestId('es-report-added')).toContainText('HB3');
    await expect(page.getByTestId('es-report-unverified')).toContainText('SO4');
    await expect(page.getByTestId('es-report-unverified')).toContainText('unverified');

    const exported1 = await exportAndReadReport(page);
    expect(exported1.filename.endsWith('-provenance-report.json')).toBe(true);
    expect(exported1.json.reportVersion).toBe(1);
    expect(exported1.json.sourceKind).toBe('solver');
    expect(exported1.json.tools.apbs.version).toBe('3.5.0');
    expect(exported1.json.tools.pdb2pqr.version).toBe('3.8.0');
    expect(exported1.json.units.length).toBe('angstrom');
    expect(exported1.json.units.potential).toBe('kT/e');
    expect(exported1.json.parameters.solver.pdie).toBe(2);
    expect(exported1.json.parameters.solver).not.toHaveProperty('palette');
    expect(exported1.json.parameters.solver).not.toHaveProperty('opacity');
    expect(exported1.json.parameters.solver).not.toHaveProperty('domain');
    expect(exported1.json.parameters.solver).not.toHaveProperty('paletteId');

    // Palette & manual color domain range changes -> 0 new POST /jobs and report parameters unchanged.
    await page.getByTestId('es-palette').click();
    await page.getByRole('option', { name: /Blue – White – Red/ }).click();
    await expect(page.getByTestId('es-report-display-params')).toContainText('blue-white-red');
    await page.getByTestId('es-range-mode').click();
    await page.getByRole('option', { name: /Manual ±R/ }).click();
    await expect(page.getByTestId('es-manual-r')).toBeEnabled();
    await page.getByTestId('es-manual-r').fill('12');
    await page.getByTestId('es-manual-r').blur();
    await expect(page.getByTestId('es-report-display-params')).toContainText('[-12, 12]');

    expect(stubState.postCount).toBe(1);
    const exported2 = await exportAndReadReport(page);
    expect(exported2.json.parameters).toEqual(exported1.json.parameters);

    // Compute param change -> stale banner with parameter-drift reason, report params unchanged, still 0 new POSTs.
    await page.getByTestId('es-pdie').fill('4');
    await page.getByTestId('es-pdie').blur();
    await expect(page.getByTestId('es-stale')).toBeVisible();
    await expect(page.getByTestId('es-stale')).toHaveAttribute('data-reason', 'parameter-drift');
    expect(stubState.postCount).toBe(1);
    const exported3 = await exportAndReadReport(page);
    expect(exported3.json.parameters).toEqual(exported1.json.parameters);

    // Project JSON roundtrip in browser retains fieldReports verbatim.
    const persisted = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const { json } = (mod.session as any).serializeCurrentProjectJson();
      const parsed = JSON.parse(json);
      return Object.values(parsed.fieldReports ?? {});
    });
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject(exported1.json);
  });

  test('/dx OpenDX fallback preserves provenance report and export', async ({ page }) => {
    stubState.failValuesF32 = true;
    await loadCrnAndOpenPanel(page);
    await configureStubSolver(page);
    await page.getByTestId('es-calculate').click();
    await expect(page.getByTestId('electrostatics-legend')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('es-report-source')).toHaveText('APBS solver');
    const exported = await exportAndReadReport(page);
    expect(exported.json.reportVersion).toBe(1);
    expect(exported.json.sourceKind).toBe('solver');
    expect(exported.json.parameters.solver.pdie).toBe(2);
    expect(exported.json.grid.voxelCount).toBe(baseGrid.dimensions[0] * baseGrid.dimensions[1] * baseGrid.dimensions[2]);
  });

  test('external .dx import shows Unknown solver provenance without fake versions and exports JSON', async ({ page }) => {
    await loadCrnAndOpenPanel(page);
    await page.getByTestId('es-dx-input').setInputFiles({
      name: 'external-grid.dx',
      mimeType: 'text/plain',
      buffer: Buffer.from(dxText, 'utf8'),
    });
    const dialog = page.getByRole('dialog', { name: 'Review external OpenDX grid' });
    await expect(dialog).toBeVisible();
    await page.getByTestId('es-dx-confirm').check();
    await expect(page.getByTestId('es-dx-apply')).toBeEnabled();
    await page.getByTestId('es-dx-apply').click();
    await expect(dialog).toHaveCount(0, { timeout: 15_000 });

    await expect(page.getByTestId('electrostatics-legend')).toHaveAttribute('data-source-kind', 'external-dx');
    const section = page.getByTestId('es-report-section');
    await expect(section).toBeVisible();
    await expect(page.getByTestId('es-report-source')).toContainText('External .dx');
    await expect(page.getByTestId('es-report-source')).toContainText('solver provenance unknown');
    await expect(page.getByTestId('es-report-tools')).toContainText('PDB2PQR version: Unknown');
    await expect(page.getByTestId('es-report-tools')).toContainText('APBS version: Unknown');
    await expect(page.getByTestId('es-report-tools')).not.toContainText('3.5.0');
    await expect(page.getByTestId('es-report-tools')).not.toContainText('3.8.0');
    await expect(page.getByTestId('es-report-params')).toContainText('Unknown');
    await expect(page.getByTestId('es-report-params')).not.toContainText('pdie');

    const exported = await exportAndReadReport(page);
    expect(exported.filename.endsWith('-provenance-report.json')).toBe(true);
    expect(exported.json.reportVersion).toBe(1);
    expect(exported.json.sourceKind).toBe('external-dx');
    expect(exported.json.tools.apbs.version).toBeNull();
    expect(exported.json.tools.pdb2pqr.version).toBeNull();
    expect(exported.json.parameters.prep).toBeNull();
    expect(exported.json.parameters.solver).toBeNull();
    expect(exported.json.input.sha256).toBeNull();
    expect(exported.json.input.atomCount).toBeNull();
    expect(exported.json.prepared.addedHydrogenCount).toBeNull();
    expect(exported.json.grid.dimensions).toEqual(baseGrid.dimensions);
    expect(stubState.postCount).toBe(0);
  });
});
