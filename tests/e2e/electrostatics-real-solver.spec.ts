import { expect, test } from '@playwright/test';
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

    await page.getByTestId('es-solver-url').fill(SOLVER_URL);
    await page.getByTestId('es-check-solver').click();
    await expect(page.getByTestId('es-solver-status')).toHaveAttribute('data-status', 'available', { timeout: 30_000 });

    // 3. Reference preparation & solver parameters (defaults verified, grid box set to reference).
    await expect(page.getByTestId('es-forcefield')).toHaveValue('AMBER');
    await expect(page.getByTestId('es-ph')).toHaveValue('7');
    await expect(page.getByTestId('es-drop-water')).toBeChecked();
    await expect(page.getByTestId('es-pdie')).toHaveValue('2');
    await expect(page.getByTestId('es-sdie')).toHaveValue('78.54');
    await expect(page.getByTestId('es-ionic-strength')).toHaveValue('0.15');
    await expect(page.getByTestId('es-temperature')).toHaveValue('298.15');

    await page.getByTestId('es-dime').fill('49, 49, 49');
    await page.locator('[data-testid="es-advanced-box"] > summary').click();
    await page.getByTestId('es-fglen').fill('60, 60, 60');
    await page.getByTestId('es-cglen').fill('90, 90, 90');

    // 4. Run real PDB2PQR + APBS job through the UI.
    await page.getByTestId('es-calculate').click();
    const legend = page.getByTestId('electrostatics-legend');
    await expect(legend).toBeVisible({ timeout: 180_000 });

    // 5. Legend provenance, units and fingerprint match reference fixture.
    await expect(page.getByTestId('es-structure-fingerprint')).toHaveAttribute('data-fingerprint', reference.structureFingerprint);
    await expect(legend).toHaveAttribute('data-units', 'kT/e');
    await expect(legend).toHaveAttribute('data-cache-key', reference.cacheKey);
    await expect(page.getByTestId('electrostatics-legend-units')).toHaveText('kT/e');
    await expect(page.getByTestId('electrostatics-legend-provenance')).toContainText('APBS 3.5.0');
    await expect(page.getByTestId('electrostatics-legend-provenance')).toContainText('PDB2PQR 3.8.0');
    await expect(page.getByTestId('electrostatics-legend-provenance')).toContainText('AMBER');
    await expect(page.getByTestId('electrostatics-legend-polarity')).toContainText('Red = negative potential');
    await expect(page.getByTestId('electrostatics-legend-polarity')).toContainText('Blue = positive potential');
    await expect(page.getByTestId('electrostatics-legend-apbs-input')).toContainText('mg-auto');

    // 6. Mol* surface theme attached, non-degenerate color spread, domain overpaint suppressed.
    const surfaceCheck = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const session = mod.session as any;
      const adapter = session.viewer;
      const plugin = adapter.plugin;
      const themeState = adapter.getElectrostaticsSurfaceThemeState();
      const storeMod = await import(/* @vite-ignore */ String('/src/graphics/electrostatics/store.ts'));
      const applied = storeMod.useElectrostaticsStore.getState().applied;
      let themeName: string | null = null;
      for (const objId of themeState.objectIds) {
        const rep = plugin.state.data.cells.get(`ms/proj/${objId}/surface/rep`);
        if (rep?.transform?.params?.colorTheme?.name) themeName = rep.transform.params.colorTheme.name;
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
        themeState,
        themeName,
        gridMin,
        gridMax,
        distinctSampledValues: colors.size,
      };
    });
    expect(surfaceCheck.themeState.active).toBe(true);
    expect(surfaceCheck.themeName).toBe('ms-electrostatics');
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

    // 8. Clear restores domain surface coloring.
    await page.getByTestId('es-clear').click();
    await expect(legend).toBeHidden();
    await expect
      .poll(async () =>
        page.evaluate(async () => {
          const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
          const adapter = (mod.session as any).viewer;
          return adapter.getElectrostaticsSurfaceThemeState().active;
        }),
      )
      .toBe(false);
  });
}
