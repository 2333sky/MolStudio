import { expect, test, type Page } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getState, openApp, runCommand } from './helpers';
import { computeElectrostaticCacheKey, parseDxGrid } from '../../src/domain/electrostatics';

/**
 * Mode 1 E2E: stub PDB2PQR+APBS REST service on dedicated port 8795.
 * Exercises the real Mol* viewport surface rep colorTheme, overpaint suppression,
 * domain color preservation, request cache, recolor, cancel + late completion
 * guard, stale fingerprint detach, AC6 prerequisite states and external .dx upload.
 */

const PORT = 8795;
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
  capabilitiesAvailable: true,
  delayMs: 0,
  lateAfterMs: 1800,
  serveLateAfterCancel: false,
  postCount: 0,
  cancelCount: 0,
  getCount: 0,
  jobs: new Map<string, { createdAt: number; cancelled: boolean; grid: any; body: any }>(),
};

function resetStub() {
  stubState.capabilitiesAvailable = true;
  stubState.delayMs = 0;
  stubState.lateAfterMs = 1800;
  stubState.serveLateAfterCancel = false;
  stubState.postCount = 0;
  stubState.cancelCount = 0;
  stubState.getCount = 0;
  stubState.jobs.clear();
}

function snapshotFor(jobId: string, job: { createdAt: number; cancelled: boolean; grid: any; body: any }) {
  const now = Date.now();
  const lateReady = now - job.createdAt >= stubState.lateAfterMs;
  let status = 'succeeded';
  if (stubState.delayMs > 0) {
    if (job.cancelled && !stubState.serveLateAfterCancel) status = 'cancelled';
    else if (!lateReady) status = 'running';
    else status = 'succeeded';
  } else if (job.cancelled) {
    status = 'cancelled';
  }
  return {
    jobId,
    status,
    stage: status === 'running' || status === 'succeeded' ? 'solve' : null,
    cacheKey: job.grid.cacheKey,
    structureFingerprint: job.grid.structureFingerprint,
    prepParams: job.body.prep,
    solverParameters: job.body.solver,
    createdAt: new Date(job.createdAt).toISOString(),
    startedAt: new Date(job.createdAt).toISOString(),
    finishedAt: status === 'succeeded' || status === 'cancelled' ? new Date(now).toISOString() : null,
    error: null,
    grid: status === 'succeeded' ? job.grid : null,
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
          available: stubState.capabilitiesAvailable,
          missing: stubState.capabilitiesAvailable ? [] : ['apbs'],
          reasons: stubState.capabilitiesAvailable ? [] : ['Stub: APBS binary not installed (simulated prerequisite failure)'],
          versions: stubState.capabilitiesAvailable ? { apbs: '3.5.0', pdb2pqr: '3.8.0' } : { apbs: null, pdb2pqr: null },
          limits: { maxAtoms: 100000, maxGridVoxels: 4_000_000, hardMaxGridVoxels: 64_000_000, timeoutSeconds: 180 },
        });
        return;
      }
      if (req.method === 'POST' && url === '/v1/electrostatics/jobs') {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        stubState.postCount++;
        const jobId = `stub-job-${stubState.postCount}`;
        const grid = {
          ...baseGrid,
          structureFingerprint: body.structureFingerprint,
          prepParams: body.prep,
          solver: { name: 'APBS', version: '3.5.0', parameters: body.solver },
          cacheKey: computeElectrostaticCacheKey({
            structureFingerprint: body.structureFingerprint,
            prepParams: body.prep,
            solverVersion: '3.5.0',
            solverParameters: body.solver,
          }),
          provenance: {
            ...baseGrid.provenance,
            pdb2pqrVersion: '3.8.0',
            apbsInput: reference.commands.apbsInput,
            apbsArgv: reference.commands.apbsArgv,
            pdb2pqrArgv: reference.commands.pdb2pqrArgv,
          },
          createdAt: new Date().toISOString(),
        };
        const job = { createdAt: Date.now(), cancelled: false, grid, body };
        stubState.jobs.set(jobId, job);
        const snap = snapshotFor(jobId, job);
        sendJson(
          {
            jobId,
            status: snap.status,
            cacheKey: grid.cacheKey,
            cacheHit: false,
            ...(stubState.delayMs > 0 ? {} : { job: snap }),
          },
          stubState.delayMs > 0 ? 202 : 200,
        );
        return;
      }
      const jobMatch = /^\/v1\/electrostatics\/jobs\/([^/]+)$/.exec(url);
      if (jobMatch && req.method === 'GET') {
        stubState.getCount++;
        const jobId = decodeURIComponent(jobMatch[1]!);
        const job = stubState.jobs.get(jobId);
        if (!job) {
          sendJson({ code: 'not_found', message: 'no such job' }, 404);
          return;
        }
        sendJson(snapshotFor(jobId, job));
        return;
      }
      const cancelMatch = /^\/v1\/electrostatics\/jobs\/([^/]+)\/cancel$/.exec(url);
      if (cancelMatch && req.method === 'POST') {
        stubState.cancelCount++;
        const job = stubState.jobs.get(decodeURIComponent(cancelMatch[1]!));
        if (job) job.cancelled = true;
        sendJson(job ? snapshotFor(String(job), job) : { status: 'cancelled' });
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
  try {
    srv.closeAllConnections();
  } catch {
    // Older Node or already-closed server: ignore.
  }
  await new Promise<void>((r) => {
    try {
      srv.close(() => r());
    } catch {
      r();
    }
  });
});

test.beforeEach(() => {
  resetStub();
});

async function loadCrn(page: Page): Promise<string> {
  await openApp(page);
  await page.locator('header input[type="file"]').first().setInputFiles(CRN_PDB_PATH);
  await expect.poll(async () => (await getState(page)).objects.length, { timeout: 30_000 }).toBe(1);
  const id = (await getState(page)).objects[0]!.id;
  return id;
}

async function openEsPanel(page: Page): Promise<void> {
  await page.locator('[data-rail-tool="electrostatics-surface"]').click();
  await expect(page.getByTestId('electrostatics-panel')).toBeVisible();
}

async function inspectSurface(page: Page, objectId: string) {
  return page.evaluate(async (objId) => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const session = mod.session as any;
    const adapter = session.viewer;
    const plugin = adapter.plugin;
    const repRef = `ms/proj/${objId}/surface/rep`;
    const overRef = `ms/proj/${objId}/surface/overpaint`;
    const repCell = plugin.state.data.cells.get(repRef);
    const overCell = plugin.state.data.cells.get(overRef);
    const obj = session.domain.objects.find((o: any) => o.id === objId);
    const colorEntries: any[] = [];
    if (obj?.colors) {
      if (typeof obj.colors.forEach === 'function') obj.colors.forEach((v: any, k: any) => colorEntries.push([String(k), String(v)]));
      else for (const [k, v] of Object.entries(obj.colors)) colorEntries.push([k, String(v)]);
    }
    return {
      hasSurfaceRep: Boolean(repCell?.obj),
      colorThemeName: repCell?.transform?.params?.colorTheme?.name ?? null,
      colorThemeParams: repCell?.transform?.params?.colorTheme?.params ?? null,
      smoothColors: repCell?.transform?.params?.type?.params?.smoothColors ?? null,
      overpaintLayersCount: overCell?.transform?.params?.layers?.length ?? -1,
      overpaintCellExists: Boolean(overCell),
      themeState: adapter.getElectrostaticsSurfaceThemeState?.() ?? null,
      domainColorsJson: JSON.stringify(colorEntries),
    };
  }, objectId);
}

async function calculateAndWaitLegend(page: Page) {
  await expect(page.getByTestId('es-calculate')).toBeEnabled({ timeout: 15_000 });
  await page.getByTestId('es-calculate').click();
  await expect(page.getByTestId('electrostatics-legend')).toBeVisible({ timeout: 30_000 });
}

test.describe('Electrostatic potential surface (Mode 1 stub solver on 8795)', () => {
  test('a) applies real-grid ES vertex theme over domain red, shows kT/e legend & provenance, Clear restores red overpaint without touching domain colors', async ({ page }) => {
    const objId = await loadCrn(page);
    await runCommand(page, 'show surface');
    await runCommand(page, 'color red');
    await runCommand(page, 'hide cartoon');

    const before = await inspectSurface(page, objId);
    expect(before.hasSurfaceRep).toBe(true);
    expect(before.colorThemeName).not.toBe('ms-electrostatics');
    expect(before.overpaintLayersCount).toBeGreaterThan(0);
    const domainColorsBefore = before.domainColorsJson;

    await openEsPanel(page);
    await calculateAndWaitLegend(page);

    const legend = page.getByTestId('electrostatics-legend');
    await expect(legend).toHaveAttribute('data-units', 'kT/e');
    await expect(page.getByTestId('electrostatics-legend-units')).toHaveText('kT/e');
    await expect(page.getByTestId('electrostatics-legend-polarity')).toContainText('Red = negative potential');
    await expect(page.getByTestId('electrostatics-legend-polarity')).toContainText('Blue = positive potential');
    await expect(page.getByTestId('electrostatics-legend-provenance')).toContainText('APBS 3.5.0');
    await expect(page.getByTestId('electrostatics-legend-provenance')).toContainText('PDB2PQR 3.8.0');
    await expect(page.getByTestId('electrostatics-legend-provenance')).toContainText('AMBER');
    await expect(page.getByTestId('electrostatics-legend-range')).toContainText('kT/e');

    await expect.poll(async () => (await inspectSurface(page, objId)).colorThemeName).toBe('ms-electrostatics');
    const during = await inspectSurface(page, objId);
    expect(during.colorThemeParams?.paletteId).toBe('red-white-blue');
    expect(during.colorThemeParams?.domain?.[0]).toBeLessThan(0);
    expect(during.colorThemeParams?.domain?.[1]).toBeGreaterThan(0);
    expect(during.smoothColors?.name).toBe('off');
    expect(during.overpaintLayersCount).toBe(0); // domain red overpaint suppressed visually
    expect(during.themeState?.active).toBe(true);
    expect(during.domainColorsJson).toBe(domainColorsBefore); // domain colors never mutated
    expect(stubState.postCount).toBe(1);

    await page.screenshot({ path: '/tmp/e4b-es-surface.png' });

    await page.getByTestId('es-clear').click();
    await expect(legend).toBeHidden();
    await expect.poll(async () => (await inspectSurface(page, objId)).colorThemeName).not.toBe('ms-electrostatics');
    await expect.poll(async () => (await inspectSurface(page, objId)).overpaintLayersCount).toBeGreaterThan(0);
    const after = await inspectSurface(page, objId);
    expect(after.hasSurfaceRep).toBe(true);
    expect(after.themeState?.active).toBe(false);
    expect(after.domainColorsJson).toBe(domainColorsBefore);
    expect(stubState.postCount).toBe(1);
  });

  test('b) repeated Calculate and palette/range changes make zero new submitJob POSTs', async ({ page }) => {
    const objId = await loadCrn(page);
    await openEsPanel(page);
    await calculateAndWaitLegend(page);
    expect(stubState.postCount).toBe(1);

    // Second identical Calculate -> served from frontend memory cache (or cacheHit 1 submit 0 poll).
    await page.getByTestId('es-calculate').click();
    await expect.poll(async () => (await inspectSurface(page, objId)).themeState?.active).toBe(true);
    expect(stubState.postCount).toBe(1);

    await page.getByTestId('es-palette').selectOption('blue-white-red');
    await expect(page.getByTestId('electrostatics-legend-polarity')).toContainText('Blue = negative potential');
    await expect(page.getByTestId('electrostatics-legend-polarity')).toContainText('Red = positive potential');

    await page.getByTestId('es-range-mode').selectOption('manual');
    await page.getByTestId('es-manual-r').fill('10');
    await expect(page.getByTestId('es-legend-min')).toHaveText('-10');
    await expect(page.getByTestId('es-legend-max')).toHaveText('+10');

    await expect
      .poll(async () => {
        const s = await inspectSurface(page, objId);
        return `${s.colorThemeParams?.paletteId}:${s.colorThemeParams?.domain?.join(',')}`;
      })
      .toBe('blue-white-red:-10,10');
    expect(stubState.postCount).toBe(1);

    // Changing pdie shows stale/recalculate prompt and submits only when user clicks Recalculate.
    await page.getByTestId('es-pdie').fill('4');
    await expect(page.getByTestId('es-stale')).toBeVisible();
    expect(stubState.postCount).toBe(1);
    await page.getByTestId('es-calculate').click();
    await expect.poll(() => stubState.postCount, { timeout: 20_000 }).toBe(2);
  });

  test('c) Cancel sends /cancel and ignores a late succeeded response', async ({ page }) => {
    const objId = await loadCrn(page);
    stubState.delayMs = 20_000; // job keeps running on server until late window
    stubState.lateAfterMs = 3000; // server flips to succeeded after 3s even after cancel
    stubState.serveLateAfterCancel = true;

    await openEsPanel(page);
    await expect(page.getByTestId('es-calculate')).toBeEnabled({ timeout: 15_000 });
    await page.getByTestId('es-calculate').click();
    await expect(page.getByTestId('es-cancel')).toBeEnabled();
    await expect.poll(() => stubState.postCount).toBe(1);

    await page.getByTestId('es-cancel').click();
    await expect.poll(() => stubState.cancelCount).toBeGreaterThanOrEqual(1);
    await expect(page.getByTestId('es-job-status')).toContainText('Cancelled');
    await expect(page.getByTestId('electrostatics-legend')).toHaveCount(0);

    // Wait past the server's late completion window and confirm nothing gets painted.
    await page.waitForTimeout(4200);
    await expect(page.getByTestId('es-job-status')).toContainText('Cancelled');
    await expect(page.getByTestId('electrostatics-legend')).toHaveCount(0);
    const s = await inspectSurface(page, objId);
    expect(s.colorThemeName).not.toBe('ms-electrostatics');
    expect(s.themeState?.active).toBe(false);
  });

  test('d) deleting/changing target structure detaches ES theme and surfaces stale banner without solver calls', async ({ page }) => {
    const objId = await loadCrn(page);
    await openEsPanel(page);
    await calculateAndWaitLegend(page);
    await expect.poll(async () => (await inspectSurface(page, objId)).colorThemeName).toBe('ms-electrostatics');
    const postsAfterApply = stubState.postCount;

    // Run delete via command bar (closes pinned panel via outside-pointerdown); reopen panel.
    await runCommand(page, 'delete all');
    await openEsPanel(page);
    await expect(page.getByTestId('es-stale')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('es-stale')).toContainText('Recalculate');
    const s = await inspectSurface(page, objId);
    expect(s.themeState?.active).toBe(false);
    expect(s.colorThemeName).not.toBe('ms-electrostatics');
    expect(stubState.postCount).toBe(postsAfterApply);
  });

  test('e) AC6: unreachable solver (port 8794) and capabilities.available=false both show es-prerequisite with Calculate disabled and colors unchanged', async ({ page }) => {
    const objId = await loadCrn(page);
    await openEsPanel(page);
    const sBefore = await inspectSurface(page, objId);

    // (1) Dead solver URL on 8794 (guaranteed unreachable).
    await page.getByTestId('es-solver-url').fill('http://127.0.0.1:8794');
    await page.getByTestId('es-check-solver').click();
    await expect(page.getByTestId('es-prerequisite')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('es-prerequisite')).toContainText('unreachable');
    await expect(page.getByTestId('es-calculate')).toBeDisabled();
    expect(stubState.postCount).toBe(0);
    const sDead = await inspectSurface(page, objId);
    expect(sDead.colorThemeName).toBe(sBefore.colorThemeName);
    expect(sDead.themeState?.active).toBe(false);

    // (2) Solver reachable but capabilities.available === false.
    stubState.capabilitiesAvailable = false;
    await page.getByTestId('es-solver-url').fill(BASE);
    await page.getByTestId('es-check-solver').click();
    await expect(page.getByTestId('es-prerequisite')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('es-prerequisite')).toContainText('APBS binary not installed');
    await expect(page.getByTestId('es-calculate')).toBeDisabled();
    expect(stubState.postCount).toBe(0);
    const sUnavail = await inspectSurface(page, objId);
    expect(sUnavail.colorThemeName).toBe(sBefore.colorThemeName);
    expect(sUnavail.themeState?.active).toBe(false);
  });

  test('f) external .dx upload works while solver is unreachable and labels provenance as user-imported', async ({ page }) => {
    const objId = await loadCrn(page);
    await openEsPanel(page);
    // Point at dead solver to prove external .dx needs no solver service.
    await page.getByTestId('es-solver-url').fill('http://127.0.0.1:8794');
    await expect(page.getByTestId('es-prerequisite')).toBeVisible({ timeout: 15_000 });

    const rawDx = Buffer.from(dxText, 'utf8');
    await page.getByTestId('es-dx-input').setInputFiles({
      name: '1crn-external-apbs.dx',
      mimeType: 'text/plain',
      buffer: rawDx,
    });
    await expect(page.getByTestId('es-dx-banner')).toBeVisible();
    await expect(page.getByTestId('es-dx-apply')).toBeDisabled();
    await page.getByTestId('es-dx-confirm').check();
    await expect(page.getByTestId('es-dx-apply')).toBeEnabled();
    await page.getByTestId('es-dx-apply').click();

    const legend = page.getByTestId('electrostatics-legend');
    await expect(legend).toBeVisible();
    await expect(legend).toHaveAttribute('data-source-kind', 'external-dx');
    await expect(page.getByTestId('electrostatics-legend-provenance')).toContainText('External OpenDX grid (user-imported)');
    await expect(page.getByTestId('electrostatics-legend-units')).toHaveText('kT/e');
    await expect.poll(async () => (await inspectSurface(page, objId)).colorThemeName).toBe('ms-electrostatics');
    expect(stubState.postCount).toBe(0);
  });
});
