import { expect, test, type Page } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { resolve } from 'node:path';
import { getState, openApp } from './helpers';
import { computeElectrostaticCacheKey, parseDxGrid } from '../../src/domain/electrostatics';

/**
 * Issue #68 E2E: independent per-object ES + MLP layers, explicit combined scope
 * with badge and participants, per-layer panel controls, undo/redo and project
 * roundtrip — all with a dedicated stub APBS service on port 8796 (isolated from
 * electrostatics-surface.spec.ts on 8795).
 */

const PORT = 8796;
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

const stub = { postCount: 0, jobs: new Map<string, { grid: any; body: any }>() };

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
      stub.postCount++;
      const jobId = `s68-job-${stub.postCount}`;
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
        createdAt: new Date().toISOString(),
      };
      stub.jobs.set(jobId, { grid, body });
      sendJson({
        jobId,
        status: 'succeeded',
        cacheKey: grid.cacheKey,
        cacheHit: false,
        job: {
          jobId,
          status: 'succeeded',
          stage: 'solve',
          cacheKey: grid.cacheKey,
          structureFingerprint: body.structureFingerprint,
          prepParams: body.prep,
          solverParameters: body.solver,
          createdAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          error: null,
          grid,
        },
      });
      return;
    }
    const valuesMatch = /^\/v1\/electrostatics\/jobs\/([^/]+)\/values\.f32$/.exec(url);
    if (valuesMatch && req.method === 'GET') {
      const job = stub.jobs.get(decodeURIComponent(valuesMatch[1]!));
      if (!job) {
        sendJson({ code: 'not_found' }, 404);
        return;
      }
      const vals = Float32Array.from(job.grid.values as ArrayLike<number>);
      res.writeHead(200, { ...cors, 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from(vals.buffer));
      return;
    }
    const jobMatch = /^\/v1\/electrostatics\/jobs\/([^/]+)$/.exec(url);
    if (jobMatch && req.method === 'GET') {
      const job = stub.jobs.get(decodeURIComponent(jobMatch[1]!));
      if (!job) {
        sendJson({ code: 'not_found' }, 404);
        return;
      }
      sendJson({
        jobId: decodeURIComponent(jobMatch[1]!),
        status: 'succeeded',
        stage: 'solve',
        cacheKey: job.grid.cacheKey,
        structureFingerprint: job.body.structureFingerprint,
        prepParams: job.body.prep,
        solverParameters: job.body.solver,
        grid: job.grid,
      });
      return;
    }
    sendJson({ code: 'not_found', message: url }, 404);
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
    // ignore
  }
  await new Promise<void>((r) => srv.close(() => r()));
});

test.beforeEach(() => {
  stub.postCount = 0;
  stub.jobs.clear();
});

function shiftPdbX(pdb: string, dx: number): string {
  return pdb
    .split('\n')
    .map((line) => {
      if (!line.startsWith('ATOM') && !line.startsWith('HETATM')) return line;
      const x = Number(line.slice(30, 38)) + dx;
      return line.slice(0, 30) + x.toFixed(3).padStart(8) + line.slice(38);
    })
    .join('\n');
}

async function loadPair(page: Page, overlap: boolean) {
  await openApp(page);
  const pdb = readFileSync(CRN_PDB_PATH, 'utf8');
  await page.evaluate(
    async ({ pdbTextA, pdbTextB }) => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      await mod.session.openPdbText(pdbTextA, 'obja');
      await mod.session.openPdbText(pdbTextB, 'objb');
    },
    { pdbTextA: pdb, pdbTextB: overlap ? pdb : shiftPdbX(pdb, 40) },
  );
  await expect.poll(async () => (await getState(page)).objects.length, { timeout: 30_000 }).toBe(2);
}

async function openEsPanelWithStub(page: Page) {
  const panel = page.getByTestId('electrostatics-panel');
  if ((await panel.count()) === 0 || !(await panel.isVisible())) {
    await page.locator('[data-rail-tool="electrostatics-surface"]').click();
  }
  await expect(panel).toBeVisible();
  await page.getByTestId('es-open-solver-settings').click();
  const dialog = page.getByRole('dialog', { name: 'APBS solver settings' });
  await expect(dialog).toBeVisible();
  await page.getByTestId('es-solver-url').fill(BASE);
  await page.getByTestId('es-check-solver').click();
  await expect(page.getByTestId('es-solver-status')).toHaveAttribute('data-status', 'available', { timeout: 15_000 });
  await page.getByRole('button', { name: 'Close dialog' }).click();
  await expect(dialog).toHaveCount(0);
}

async function surfaceNodes(page: Page) {
  return page.evaluate(async () => {
    const mod: any = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const frMod: any = await import(/* @vite-ignore */ String('/src/graphics/fields/fieldRepository.ts'));
    const plugin = mod.session.viewer?.plugin;
    const sc = mod.useStudio.getState().surfaceColoring;
    const layers = sc?.kind === 'layers' ? Object.values(sc.layers) as any[] : [];
    const repCells = plugin ? [...plugin.state.data.cells.keys()].map(String) : [];
    return {
      layers: layers.map((l) => ({
        layerId: l.layerId,
        kind: l.kind,
        mode: l.mode,
        visible: l.visible,
        paletteId: l.paletteId,
        domain: l.domain,
        fieldKey: l.fieldKey ?? null,
        objectIds: l.objectIds,
        participants: l.participants ?? null,
      })),
      activeLayerId: sc?.activeLayerId ?? null,
      repRefs: repCells.filter((k) => k.includes('/surface-coloring/') && k.endsWith('/rep')),
      ownerRefs: Object.fromEntries(
        layers.map((l) => [
          l.layerId,
          l.fieldKey
            ? frMod.fieldRepository.isHeldBy(l.fieldKey, `surface-layer:${l.layerId}`)
            : false,
        ]),
      ),
    };
  });
}

test.describe('Per-object and combined surface layers (Issue #68)', () => {
  test('AC1/AC3: ES on A and MLP on B coexist; recolor/hide/remove A via layer list leaves B, legends and refs correct; undo and project roundtrip work', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await loadPair(page, false);
    await openEsPanelWithStub(page);

    // Choose target obja explicitly.
    await page.getByTestId('es-target-object').click();
    await page.getByRole('option', { name: /obja/i }).first().click();
    await page.getByTestId('es-calculate').click();
    await expect(page.getByTestId('electrostatics-legend')).toBeVisible({ timeout: 30_000 });
    expect(stub.postCount).toBe(1);

    const esLayerId = `es:obja`;
    await expect
      .poll(async () => (await surfaceNodes(page)).repRefs)
      .toContain(`ms/proj/obja/surface-coloring/${encodeURIComponent(esLayerId)}/rep`);

    // Compute independent MLP on objb (client-side; 0 ES solver POSTs).
    await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      await mod.session.setHydrophobicitySurface({
        scaleId: 'mlp',
        objectIds: ['objb'],
        target: 'all',
        paletteId: 'lipophilicity',
        range: [-9, 9],
      });
    });
    const hydroLayerId = 'hydro:mlp:objb';
    await expect
      .poll(async () => (await surfaceNodes(page)).repRefs)
      .toContain(`ms/proj/objb/surface-coloring/${encodeURIComponent(hydroLayerId)}/rep`);

    const esLegend = page.locator(`[data-testid="electrostatics-legend"][data-layer-id="${esLayerId}"]`);
    const hydroLegend = page.locator(`[data-testid="hydrophobicity-legend"][data-layer-id="${hydroLayerId}"]`);
    await expect(esLegend).toBeVisible();
    await expect(hydroLegend).toBeVisible();
    await expect(hydroLegend).toHaveAttribute('data-palette', 'lipophilicity');

    const beforeRecolor = await surfaceNodes(page);
    const bBefore = beforeRecolor.layers.find((l) => l.layerId === hydroLayerId)!;
    expect(beforeRecolor.ownerRefs[esLayerId]).toBe(true);
    expect(beforeRecolor.ownerRefs[hydroLayerId]).toBe(true);

    // Recolor ES on A via row palette selector -> 0 new solver POSTs and B unchanged.
    const esRow = page.locator(`[data-testid="es-layer-list"] [data-testid="surface-layer-row"][data-layer-id="${esLayerId}"]`);
    await expect(esRow).toBeVisible();
    await esRow.getByTestId('es-layer-palette').click();
    await page.getByRole('option', { name: /Blue – White – Red/ }).click();
    await expect(esLegend).toHaveAttribute('data-palette', 'blue-white-red');
    expect(stub.postCount).toBe(1);

    const afterRecolor = await surfaceNodes(page);
    const bAfter = afterRecolor.layers.find((l) => l.layerId === hydroLayerId)!;
    expect(bAfter).toEqual(bBefore);
    expect(afterRecolor.repRefs).toContain(`ms/proj/objb/surface-coloring/${encodeURIComponent(hydroLayerId)}/rep`);

    // Hide A via panel toggle -> A rep and A legend disappear, B stays.
    await esRow.getByTestId('surface-layer-toggle').click();
    await expect(page.locator(`[data-testid="electrostatics-legend"][data-layer-id="${esLayerId}"]`)).toHaveCount(0);
    await expect(hydroLegend).toBeVisible();
    await expect
      .poll(async () => (await surfaceNodes(page)).repRefs)
      .not
      .toContain(`ms/proj/obja/surface-coloring/${encodeURIComponent(esLayerId)}/rep`);

    // Undo hide (via session undo) -> A visible again and legend returns.
    await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      await mod.session.undo();
    });
    await expect(page.locator(`[data-testid="electrostatics-legend"][data-layer-id="${esLayerId}"]`)).toBeVisible();

    // Remove A via panel Remove button -> A layer & layer-owner ref gone, B intact.
    await esRow.getByTestId('surface-layer-remove').click();
    await expect
      .poll(async () => (await surfaceNodes(page)).layers.map((l) => l.layerId))
      .not
      .toContain(esLayerId);
    const afterRemove = await surfaceNodes(page);
    expect(afterRemove.layers.map((l) => l.layerId)).toContain(hydroLayerId);
    expect(afterRemove.ownerRefs[hydroLayerId]).toBe(true);
    expect(afterRemove.repRefs).toContain(`ms/proj/objb/surface-coloring/${encodeURIComponent(hydroLayerId)}/rep`);
    await expect(hydroLegend).toBeVisible();
    expect(stub.postCount).toBe(1);
  });

  test('AC2/AC3: overlapping structures in combined ES have badge + participants; project roundtrip preserves layers and legends with 0 new POSTs', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await loadPair(page, true);
    await openEsPanelWithStub(page);

    // Switch compute scope to combined and run.
    await page.getByTestId('es-compute-mode').click();
    await page.getByRole('option', { name: /Combined \(shared frame/ }).click();
    await page.getByTestId('es-calculate').click();
    await expect(page.getByTestId('electrostatics-legend')).toBeVisible({ timeout: 30_000 });
    expect(stub.postCount).toBe(1);

    const combinedEsId = `es:combined:${['obja', 'objb'].sort().join('+')}`;
    await expect
      .poll(async () => {
        const snap = await surfaceNodes(page);
        const l = snap.layers.find((x) => x.layerId === combinedEsId);
        return l ? `${l.mode}:${l.participants?.length ?? 0}:${l.objectIds.length}` : '';
      })
      .toBe('combined:2:2');

    const esCard = page.locator(`[data-testid="electrostatics-legend"][data-layer-id="${combinedEsId}"]`);
    await expect(esCard).toBeVisible();
    await expect(esCard).toHaveAttribute('data-mode', 'combined');
    await expect(esCard.getByTestId('surface-combined-badge')).toHaveText('Combined');

    // Add an independent MLP layer on objb alongside combined ES so multiple kinds roundtrip.
    await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      await mod.session.setHydrophobicitySurface({
        scaleId: 'mlp',
        objectIds: ['objb'],
        target: 'all',
      });
    });
    const hydroLayerId = 'hydro:mlp:objb';
    await expect(page.locator(`[data-testid="hydrophobicity-legend"][data-layer-id="${hydroLayerId}"]`)).toBeVisible();

    const before = await surfaceNodes(page);
    expect(before.layers).toHaveLength(2);

    const postsBeforeRoundtrip = stub.postCount;
    await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const { json } = mod.session.serializeCurrentProjectJson();
      await mod.session.openProjectText(json);
    });
    await expect.poll(async () => (await getState(page)).objects.length, { timeout: 30_000 }).toBe(2);

    await expect
      .poll(async () => {
        const snap = await surfaceNodes(page);
        return snap.layers.map((l) => l.layerId).sort().join('|');
      })
      .toBe([combinedEsId, hydroLayerId].sort().join('|'));

    await expect(page.locator(`[data-testid="electrostatics-legend"][data-layer-id="${combinedEsId}"]`)).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.locator(`[data-testid="hydrophobicity-legend"][data-layer-id="${hydroLayerId}"]`)).toBeVisible({
      timeout: 30_000,
    });
    const after = await surfaceNodes(page);
    for (const l of after.layers) {
      expect(after.ownerRefs[l.layerId]).toBe(true);
      const b = before.layers.find((x) => x.layerId === l.layerId)!;
      expect(l.fieldKey).toBe(b.fieldKey);
      expect(l.participants?.map((p: any) => p.objectId).sort() ?? []).toEqual(
        b.participants?.map((p: any) => p.objectId).sort() ?? [],
      );
    }
    expect(stub.postCount).toBe(postsBeforeRoundtrip);
  });
});
