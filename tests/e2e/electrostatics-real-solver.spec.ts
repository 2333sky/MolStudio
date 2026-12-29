import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getState, openApp } from './helpers';
import { parseDxGrid, sampleTrilinear } from '../../src/domain/electrostatics';

/**
 * Mode 2 E2E: REAL PDB2PQR 3.8.0 + APBS 3.5.0 service (no stubs, no server spawn).
 *
 * This file registers its test ONLY when ES_E2E_REAL_SOLVER=1 is explicitly set
 * (by `.github/workflows/electrostatics.yml` and real-solver CI/local invocations)
 * so the regular browser suite without a conda solver never attempts a live run.
 * It never skips inside the test and never starts uvicorn itself.
 */

const FIXTURE_DIR = resolve(process.cwd(), 'services/electrostatics/fixtures');
const CRN_PDB_PATH = resolve(FIXTURE_DIR, '1crn.pdb');
const reference = JSON.parse(readFileSync(resolve(FIXTURE_DIR, 'reference_apbs.json'), 'utf8'));
const SOLVER_URL = (process.env.ES_SOLVER_URL ?? 'http://127.0.0.1:8795').replace(/\/+$/, '');

async function expectNumericInput(page: Page, testId: string, expected: number): Promise<void> {
  await expect
    .poll(async () => Number(await page.getByTestId(testId).inputValue()))
    .toBe(expected);
}

async function commitStoreTriple(
  page: Page,
  testId: string,
  storeKey: 'dimeText' | 'fglenText' | 'cglenText',
  index: number,
  value: number,
): Promise<void> {
  const input = page.getByTestId(testId);
  await input.fill(String(value));
  await input.blur();
  await expect
    .poll(async () =>
      page.evaluate(
        async ({ key, idx }) => {
          const mod = await import(/* @vite-ignore */ String('/src/graphics/electrostatics/store.ts'));
          const text: string = mod.useElectrostaticsStore.getState()[key];
          return text.split(',')[idx]?.trim() ?? '';
        },
        { key: storeKey, idx: index },
      ),
    )
    .toBe(String(value));
  await expect(input).toHaveValue(String(value));
}

if (process.env.ES_E2E_REAL_SOLVER === '1') {
  test('real PDB2PQR + APBS surface matches reference cacheKey and numerical probes and restores on Clear', async ({ page }) => {
    test.setTimeout(240_000);

    // 1. Live solver prerequisite check from the test runner.
    const capsRes = await fetch(`${SOLVER_URL}/capabilities`);
    expect(capsRes.ok).toBe(true);
    const caps = await capsRes.json();
    expect(caps.available).toBe(true);
    expect(caps.versions?.apbs).toBe('3.5.0');
    expect(caps.versions?.pdb2pqr).toBe('3.8.0');

    // 2. Load exact committed 1crn.pdb fixture.
    await openApp(page);
    await page.locator('header input[type="file"]').first().setInputFiles(CRN_PDB_PATH);
    await expect.poll(async () => (await getState(page)).objects.length, { timeout: 30_000 }).toBe(1);

    await page.locator('[data-rail-tool="electrostatics-surface"]').click();
    await expect(page.getByTestId('electrostatics-panel')).toBeVisible();

    // Solver connection settings live in a Modal now; close it before Calculate.
    const solverDialog = page.getByRole('dialog', { name: 'APBS solver settings' });
    await page.getByTestId('es-open-solver-settings').click();
    await expect(solverDialog).toBeVisible();
    await page.getByTestId('es-solver-url').fill(SOLVER_URL);
    await page.getByTestId('es-solver-url').blur();
    await expect(page.getByTestId('es-check-solver')).toBeEnabled({ timeout: 30_000 });
    await page.getByTestId('es-check-solver').click();
    await expect(page.getByTestId('es-solver-status')).toHaveAttribute('data-status', 'available', { timeout: 30_000 });
    await solverDialog.getByRole('button', { name: 'Close dialog' }).click();
    await expect(solverDialog).toHaveCount(0);

    // 3. Reference preparation & solver parameters (defaults verified, grid box set to reference).
    await expect(page.getByTestId('es-forcefield')).toContainText('AMBER');
    await expectNumericInput(page, 'es-ph', 7);
    await expect(page.getByTestId('es-drop-water')).toBeChecked();
    await expectNumericInput(page, 'es-pdie', 2);
    await expectNumericInput(page, 'es-sdie', 78.54);
    await expectNumericInput(page, 'es-ionic-strength', 0.15);
    await expectNumericInput(page, 'es-temperature', 298.15);

    for (let i = 0; i < 3; i++) {
      await commitStoreTriple(page, `es-dime-${['x', 'y', 'z'][i]}`, 'dimeText', i, 49);
    }

    const advanced = page.getByTestId('es-advanced-box');
    const advancedTrigger = advanced.locator('button[aria-expanded]');
    if ((await advancedTrigger.getAttribute('aria-expanded')) !== 'true') {
      await advancedTrigger.click();
    }
    await expect(advancedTrigger).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId('es-fglen-x')).toBeVisible();

    for (let i = 0; i < 3; i++) {
      await commitStoreTriple(page, `es-fglen-${['x', 'y', 'z'][i]}`, 'fglenText', i, 60);
    }
    for (let i = 0; i < 3; i++) {
      await commitStoreTriple(page, `es-cglen-${['x', 'y', 'z'][i]}`, 'cglenText', i, 90);
    }

    // 4. Run real PDB2PQR + APBS job through the UI.
    await expect(page.getByTestId('es-calculate')).toBeEnabled();
    await page.getByTestId('es-calculate').click();
    const legend = page.getByTestId('electrostatics-legend');
    await expect(legend).toBeVisible({ timeout: 180_000 });

    // 5. Legend provenance, units and fingerprint match reference fixture.
    await expect(page.getByTestId('es-structure-fingerprint')).toHaveAttribute('data-fingerprint', reference.structureFingerprint);
    await expect(legend).toHaveAttribute('data-units', 'kT/e');
    await expect(legend).toHaveAttribute('data-source-kind', 'solver');
    await expect(legend).toHaveAttribute('data-cache-key', reference.cacheKey);
    await expect(page.getByTestId('electrostatics-legend-units')).toHaveText('kT/e');
    await expect(page.getByTestId('electrostatics-legend-provenance')).toContainText('APBS 3.5.0');
    await expect(page.getByTestId('electrostatics-legend-provenance')).toContainText('PDB2PQR 3.8.0');
    await expect(page.getByTestId('electrostatics-legend-provenance')).toContainText('AMBER');
    await expect(page.getByTestId('electrostatics-legend-polarity')).toContainText('Red = negative potential');
    await expect(page.getByTestId('electrostatics-legend-polarity')).toContainText('Blue = positive potential');
    await expect(page.getByTestId('electrostatics-legend-params')).toContainText('method: mg-auto');
    await expect(page.getByTestId('electrostatics-legend-params')).toContainText('dime: 49, 49, 49');

    // 6. Dedicated surfaceColoring rep has ES vertex theme; domain surface theme untouched; non-degenerate grid.
    const surfaceCheck = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const plugin = (mod.session as any).viewer?.plugin;
      const storeMod = await import(/* @vite-ignore */ String('/src/graphics/electrostatics/store.ts'));
      const esState = storeMod.useElectrostaticsStore.getState();
      const themeState = mod.useStudio.getState().surfaceColoring;
      const applied = esState.applied;
      const themeNames: Array<string | null> = [];
      const domainThemeNames: Array<string | null> = [];
      const smoothColorsNames: Array<string | null> = [];
      const offsets: number[] = [];
      const esLayers = Object.values(themeState.layers ?? {}).filter((l: any) => l.kind === 'electrostatics');
      const firstEs: any = esLayers.find((l: any) => l.layerId === themeState.activeLayerId) ?? esLayers[0];
      for (const objId of firstEs?.objectIds ?? []) {
        const preferred = `ms/proj/${objId}/surface-coloring/${encodeURIComponent(firstEs.layerId)}/rep`;
        const cellKeys = plugin ? [...plugin.state.data.cells.keys()].map(String) : [];
        const foundKey = cellKeys.includes(preferred)
          ? preferred
          : cellKeys.find((k) => k.startsWith(`ms/proj/${objId}/surface-coloring/`) && k.endsWith('/rep'));
        const rep = foundKey ? plugin?.state?.data?.cells?.get(foundKey) : undefined;
        themeNames.push(rep?.transform?.params?.colorTheme?.name ?? null);
        offsets.push(rep?.transform?.params?.colorTheme?.params?.offset ?? NaN);
        smoothColorsNames.push(rep?.transform?.params?.type?.params?.smoothColors?.name ?? null);
        const domainRep = plugin?.state?.data?.cells?.get(`ms/proj/${objId}/surface/rep`);
        domainThemeNames.push(domainRep?.transform?.params?.colorTheme?.name ?? null);
      }
      const samplerMod = await import(/* @vite-ignore */ String('/src/domain/electrostatics/index.ts'));
      const colors = new Set<number>();
      const [ox, oy, oz] = applied.grid.origin as number[];
      const [sx, sy, sz] = applied.grid.spacing as number[];
      const [nx, ny, nz] = applied.grid.dimensions as number[];
      for (let i = 0; i < 400; i++) {
        const fx = ((i * 37) % 100) / 100;
        const fy = ((i * 53) % 100) / 100;
        const fz = ((i * 71) % 100) / 100;
        const v = samplerMod.sampleTrilinear(applied.grid, ox + fx * (nx - 1) * sx, oy + fy * (ny - 1) * sy, oz + fz * (nz - 1) * sz, { outside: 'clamp' });
        if (v !== 0) colors.add(Math.round(v * 1000));
      }
      let gridMin = Infinity;
      let gridMax = -Infinity;
      for (let i = 0; i < applied.grid.values.length; i++) {
        const v = Number(applied.grid.values[i]);
        if (v < gridMin) gridMin = v;
        if (v > gridMax) gridMax = v;
      }
      return {
        coloringKind: firstEs?.kind ?? 'none',
        offsetState: themeState.offset,
        themeAttached: esState.themeAttached,
        themeNames,
        domainThemeNames,
        smoothColorsNames,
        offsets,
        gridMin,
        gridMax,
        distinctSampledValues: colors.size,
      };
    });
    expect(surfaceCheck.coloringKind).toBe('electrostatics');
    expect(surfaceCheck.themeAttached).toBe(true);
    expect(surfaceCheck.themeNames.length).toBeGreaterThan(0);
    expect(surfaceCheck.themeNames.every((n) => n === 'ms-electrostatics')).toBe(true);
    expect(surfaceCheck.domainThemeNames.every((n) => n !== 'ms-electrostatics')).toBe(true);
    expect(surfaceCheck.smoothColorsNames.every((n) => n === 'off')).toBe(true);
    expect(surfaceCheck.offsets.every((v) => Math.abs(v - 1.4) < 1e-6)).toBe(true);
    expect(surfaceCheck.offsetState).toBeCloseTo(1.4, 6);
    expect(surfaceCheck.gridMin).toBeLessThan(0);
    expect(surfaceCheck.gridMax).toBeGreaterThan(0);
    expect(surfaceCheck.distinctSampledValues).toBeGreaterThan(50);

    await page.screenshot({ path: '/tmp/e4b-es-real-surface.png' });

    // 7. Fetch real server OpenDX and compare ALL reference probes and nodeProbes numerically.
    const jobId = await legend.getAttribute('data-job-id');
    expect(jobId).toBeTruthy();
    const dxRes = await fetch(`${SOLVER_URL}/v1/electrostatics/jobs/${jobId}/dx`);
    expect(dxRes.ok).toBe(true);
    const dxText = await dxRes.text();
    const grid = parseDxGrid(dxText, {
      lengthUnits: 'angstrom',
      structureFingerprint: reference.structureFingerprint,
      prepParams: reference.prepParams,
      solverVersion: reference.environment.apbsVersion,
      solverParameters: reference.solverParameters,
      cacheKey: reference.cacheKey,
    });
    expect(grid.cacheKey).toBe(reference.cacheKey);
    expect(grid.dimensions).toEqual(reference.dx.dimensions);

    const tol = reference.tolerance;
    const bound = (expected: number) => tol.abs + tol.rel * Math.abs(expected);
    let maxAbsDiff = 0;
    for (const probe of reference.probes as { point: [number, number, number]; potential: number }[]) {
      const v = sampleTrilinear(grid, probe.point[0], probe.point[1], probe.point[2], { outside: 'clamp' });
      const diff = Math.abs(v - probe.potential);
      maxAbsDiff = Math.max(maxAbsDiff, diff);
      expect(diff).toBeLessThanOrEqual(bound(probe.potential));
    }
    for (const probe of reference.nodeProbes as { point: [number, number, number]; potential: number }[]) {
      const v = sampleTrilinear(grid, probe.point[0], probe.point[1], probe.point[2], { outside: 'clamp' });
      const diff = Math.abs(v - probe.potential);
      maxAbsDiff = Math.max(maxAbsDiff, diff);
      expect(diff).toBeLessThanOrEqual(bound(probe.potential));
    }
    console.log(`[real-solver E2E] max abs diff vs reference across 24 probes: ${maxAbsDiff}`);

    // 7b. Issue #69: versioned provenance report in UI, JSON download export, and server snapshot/cacheHit metadata.
    const reportSection = page.getByTestId('es-report-section');
    await expect(reportSection).toBeVisible();
    await expect(page.getByTestId('es-report-source')).toHaveText('APBS solver');
    await expect(page.getByTestId('es-report-tools')).toContainText('3.5.0');
    await expect(page.getByTestId('es-report-tools')).toContainText('3.8.0');
    await expect(page.getByTestId('es-report-units')).toContainText('angstrom');
    await expect(page.getByTestId('es-report-units')).toContainText('kT/e');
    await expect(page.getByTestId('es-report-params')).toContainText('pdie');
    await expect(page.getByTestId('es-report-params')).not.toContainText('red-white-blue');

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('es-report-export').click(),
    ]);
    expect(download.suggestedFilename().endsWith('-provenance-report.json')).toBe(true);
    const dlPath = await download.path();
    expect(dlPath).toBeTruthy();
    const exported = JSON.parse(readFileSync(dlPath!, 'utf8'));
    expect(exported.reportVersion).toBe(1);
    expect(exported.sourceKind).toBe('solver');
    expect(exported.tools.apbs.version).toBe('3.5.0');
    expect(exported.tools.pdb2pqr.version).toBe('3.8.0');
    expect(exported.tools.apbs.argv).toBeTruthy();
    expect(exported.tools.pdb2pqr.argv).toBeTruthy();
    expect(exported.units.length).toBe('angstrom');
    expect(exported.units.potential).toBe('kT/e');
    expect(exported.units.temperatureUnit).toBe('K');
    expect(exported.units.bohrToAngstrom).toBeCloseTo(0.529177210903, 12);
    expect(exported.input.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(exported.input.atomCount).toBe(327);
    expect(exported.prepared.addedHydrogenCount).toBeGreaterThan(0);
    expect(exported.parameters.prep).toEqual(reference.prepParams);
    expect(exported.parameters.solver).toEqual(reference.solverParameters);
    for (const forbidden of ['palette', 'paletteId', 'domain', 'opacity']) {
      expect(exported.parameters.solver).not.toHaveProperty(forbidden);
      expect(exported.parameters.prep).not.toHaveProperty(forbidden);
    }
    expect(exported.grid.dimensions).toEqual(reference.dx.dimensions);
    expect(exported.grid.voxelCount).toBe(49 ** 3);
    expect(exported.grid.dtype).toBe('float32');
    expect(exported.grid.byteOrder).toBe('little');
    expect(exported.grid.valuesOrder).toBe('x-outer, y-middle, z-fastest ((i*ny + j)*nz + k)');
    expect(exported.grid.dxSha256).toMatch(/^[0-9a-f]{64}$/);
    for (const k of ['unmatchedTotal', 'unmatchedTruncated', 'renamedTotal', 'renamedTruncated', 'addedTotal', 'addedTruncated', 'unverifiedTotal', 'unverifiedTruncated']) {
      expect(exported.diff).toHaveProperty(k);
    }
    expect(exported.diff.addedHydrogenCount).toBe(exported.prepared.addedHydrogenCount);

    // Server GET snapshot carries top-level report and grid.provenance.report; domain state persists by fieldKey.
    const snapRes = await fetch(`${SOLVER_URL}/v1/electrostatics/jobs/${jobId}`);
    expect(snapRes.ok).toBe(true);
    const snap = await snapRes.json();
    expect(snap.report).toEqual(exported);
    expect(snap.grid.provenance.report).toEqual(exported);

    const persistedReport = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const st = mod.useStudio.getState();
      const layers = Object.values(st.surfaceColoring?.layers ?? {}).filter((l: any) => l.kind === 'electrostatics') as any[];
      const layer = layers.find((l) => l.layerId === st.surfaceColoring.activeLayerId) ?? layers[0];
      return layer?.fieldKey ? (st.fieldReports?.[layer.fieldKey] ?? null) : null;
    });
    expect(persistedReport).toEqual(exported);

    // Palette display change causes 0 new solver POST jobs and leaves report parameters unchanged.
    await page.getByTestId('es-palette').click();
    await page.getByRole('option', { name: /Blue – White – Red/ }).click();
    await expect(page.getByTestId('electrostatics-legend-polarity')).toContainText('Blue = negative potential');
    const afterRecolorReport = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const st = mod.useStudio.getState();
      const layers = Object.values(st.surfaceColoring?.layers ?? {}).filter((l: any) => l.kind === 'electrostatics') as any[];
      const layer = layers.find((l) => l.layerId === st.surfaceColoring.activeLayerId) ?? layers[0];
      return layer?.fieldKey ? (st.fieldReports?.[layer.fieldKey] ?? null) : null;
    });
    expect(afterRecolorReport.parameters).toEqual(exported.parameters);

    // 8. Clear removes dedicated surface coloring and legend.
    await page.getByTestId('es-clear').click();
    await expect(legend).toHaveCount(0);
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
          const c = mod.useStudio.getState().surfaceColoring;
          const hasEs = Object.values(c.layers ?? {}).some((l: any) => l.kind === 'electrostatics');
          return hasEs ? 'electrostatics' : 'none';
        }),
      )
      .toBe('none');
  });

  test('fixed sample real report records added H and lost heavy atoms, and cacheHit preserves report', async () => {
    test.setTimeout(240_000);
    const sampleText = readFileSync(resolve(FIXTURE_DIR, 'provenance_add_h_and_loss.pdb'), 'utf8');
    const body = {
      structure: sampleText,
      format: 'pdb',
      prep: { forcefield: 'AMBER', ph: 7, dropWater: true, titrationStateMethod: 'propka' },
      solver: { method: 'mg-auto', dime: [33, 33, 33] },
    };
    const postOnce = async () => {
      const res = await fetch(`${SOLVER_URL}/v1/electrostatics/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.ok || res.status === 202).toBe(true);
      return res.json();
    };

    const first = await postOnce();
    const jobId = first.jobId ?? first.job?.jobId;
    expect(jobId).toBeTruthy();
    let snap = first.job ?? first;
    const deadline = Date.now() + 180_000;
    while (snap.status !== 'succeeded' && snap.status !== 'failed' && snap.status !== 'cancelled') {
      if (Date.now() > deadline) throw new Error(`Fixed-sample job timed out (status=${snap.status})`);
      await new Promise((r) => setTimeout(r, 2000));
      const poll = await fetch(`${SOLVER_URL}/v1/electrostatics/jobs/${jobId}`);
      expect(poll.ok).toBe(true);
      snap = await poll.json();
    }
    expect(snap.status).toBe('succeeded');

    const report = snap.report;
    expect(report).toBeTruthy();
    expect(report.reportVersion).toBe(1);
    expect(report.sourceKind).toBe('solver');
    expect(report.tools.apbs.version).toBe('3.5.0');
    expect(report.tools.pdb2pqr.version).toBe('3.8.0');
    expect(snap.grid.provenance.report).toEqual(report);
    expect(report.units.length).toBe('angstrom');
    expect(report.units.potential).toBe('kT/e');
    expect(report.units.temperatureUnit).toBe('K');
    expect(report.input.atomCount).toBe(335);
    expect(report.grid.dimensions).toEqual([33, 33, 33]);
    expect(report.grid.voxelCount).toBe(33 ** 3);
    expect(report.parameters.solver.dime).toEqual([33, 33, 33]);
    expect(report.parameters.prep.dropWater ?? report.parameters.prep.drop_water).toBe(true);

    // Real PDB2PQR adds hydrogens while --drop-water removes explicit heavy water O atoms.
    expect(report.prepared.addedHydrogenCount).toBeGreaterThan(0);
    expect(report.prepared.droppedHeavyAtomCount).toBeGreaterThan(0);
    expect(report.diff.addedHydrogenCount).toBeGreaterThan(0);
    const heavyUnmatched = report.diff.unmatched.filter((u: { atomClass: string }) => u.atomClass === 'heavy');
    expect(heavyUnmatched.length).toBeGreaterThan(0);
    expect(heavyUnmatched.some((u: { resName: string }) => u.resName === 'HOH')).toBe(true);

    // values.f32 byte length matches voxelCount * 4; /dx also returns OpenDX text.
    const f32Res = await fetch(`${SOLVER_URL}/v1/electrostatics/jobs/${jobId}/values.f32`);
    expect(f32Res.ok).toBe(true);
    expect((await f32Res.arrayBuffer()).byteLength).toBe(report.grid.voxelCount * 4);
    const dxRes2 = await fetch(`${SOLVER_URL}/v1/electrostatics/jobs/${jobId}/dx`);
    expect(dxRes2.ok).toBe(true);
    expect(await dxRes2.text()).toContain('gridpositions');

    // Identical resubmit hits server cache (cacheHit: true) and still carries the exact report.
    const second = await postOnce();
    expect(second.cacheHit ?? second.job?.cacheHit ?? false).toBe(true);
    const secondReport = second.report ?? second.job?.report ?? second.job?.grid?.provenance?.report;
    expect(secondReport).toEqual(report);
  });
}
