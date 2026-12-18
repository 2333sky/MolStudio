import { test } from '@playwright/test';
import { expect } from '@playwright/test';
import { resolve } from 'node:path';

/**
 * T22 lifecycle benchmark (not part of `npm run test:e2e`):
 *   npx playwright test --config=playwright.bench.config.ts
 * Measures JS heap after GC, canvas counts and wall-clock load/delete timings
 * for repeated 4HHB loads, multi-object delete, and viewer unmount/remount.
 */

type Heap = { used: number; total: number };

async function collect(page: import('@playwright/test').Page): Promise<Heap> {
  const client = await page.context().newCDPSession(page);
  try {
    await client.send('HeapProfiler.enable');
    await client.send('HeapProfiler.collectGarbage');
    const heap = (await client.send('Runtime.getHeapUsage')) as { usedSize: number; totalSize: number };
    return { used: heap.usedSize, total: heap.totalSize };
  } finally {
    await client.detach();
  }
}

const mb = (value: number) => Math.round((value / 1024 / 1024) * 100) / 100;

async function waitViewer(page: import('@playwright/test').Page) {
  await page.goto('/');
  await expect(page.getByTestId('command-bar')).toBeVisible();
  await expect
    .poll(
      async () =>
        page.evaluate(async () => {
          const storeUrl = '/src/stores/studioStore.ts';
          const mod = await import(/* @vite-ignore */ storeUrl);
          return Boolean(mod.useStudio.getState().viewerReady);
        }),
      { timeout: 60_000 },
    )
    .toBe(true);
  await expect(page.locator('#molstudio-viewport canvas').first()).toBeVisible();
}

async function state(page: import('@playwright/test').Page) {
  return page.evaluate(async () => {
    const storeUrl = '/src/stores/studioStore.ts';
    const mod = await import(/* @vite-ignore */ storeUrl);
    const s = mod.useStudio.getState();
    return {
      viewerReady: Boolean(s.viewerReady),
      objects: ((s.objects ?? []) as Array<{ id: string; atomCount: number }>).map((o) => ({
        id: o.id,
        atomCount: o.atomCount,
      })),
    };
  });
}

async function runCommand(page: import('@playwright/test').Page, command: string) {
  const input = page.locator('#ms-cmd-input');
  await input.fill(command);
  await page.keyboard.press('Escape');
  await page.locator('.ms-cmd__btn--run').click();
  await expect
    .poll(async () => (await input.inputValue()) === '' || (await page.getByTestId('command-error').count()) > 0, { timeout: 60_000 })
    .toBe(true);
  if ((await page.getByTestId('command-error').count()) > 0) {
    throw new Error(`command failed: ${command}: ${await page.getByTestId('command-error').innerText()}`);
  }
}

async function loadFile(page: import('@playwright/test').Page, path: string, expectedCount: number) {
  const started = Date.now();
  await page.locator('header input[type="file"]').first().setInputFiles(path);
  await expect.poll(async () => (await state(page)).objects.length, { timeout: 120_000 }).toBe(expectedCount);
  return Date.now() - started;
}

test('T22 repeated load/delete and viewer unmount/remount release resources', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await waitViewer(page);
  const report: Record<string, unknown> = {};
  const baseline = await collect(page);
  report.baseline = { heapUsedMb: mb(baseline.used), heapTotalMb: mb(baseline.total), canvases: await page.locator('canvas').count() };

  // Repeated 4HHB (5850 atoms) load/delete cycles.
  const cycles: Array<Record<string, number>> = [];
  for (let i = 1; i <= 5; i++) {
    const loadMs = await loadFile(page, resolve(process.cwd(), 'tests/fixtures/selection/4hhb.pdb'), 1);
    const loaded = await collect(page);
    const loadedCanvases = await page.locator('canvas').count();
    const obj = (await state(page)).objects[0];
    const deleteStart = Date.now();
    await runCommand(page, `delete ${obj.id}`);
    await expect.poll(async () => (await state(page)).objects.length, { timeout: 30_000 }).toBe(0);
    const deleteMs = Date.now() - deleteStart;
    const empty = await collect(page);
    cycles.push({
      cycle: i,
      atoms: obj.atomCount,
      loadMs,
      deleteMs,
      loadedHeapMb: mb(loaded.used),
      emptyHeapMb: mb(empty.used),
      canvasesLoaded: loadedCanvases,
      canvasesEmpty: await page.locator('canvas').count(),
    });
  }
  const afterCycles = await collect(page);
  report.cycles = cycles;
  report.afterCycles = { heapUsedMb: mb(afterCycles.used), heapDeltaMbFromBaseline: mb(afterCycles.used - baseline.used), canvases: await page.locator('canvas').count() };

  // Clear the project (also resets undo history, which retains domain snapshots by design).
  await page.evaluate(async () => {
    const storeUrl = '/src/stores/studioStore.ts';
    const mod = await import(/* @vite-ignore */ storeUrl);
    await mod.session.newProject();
  });
  await expect.poll(async () => (await state(page)).objects.length, { timeout: 30_000 }).toBe(0);
  const afterNewProject = await collect(page);
  report.afterNewProject = {
    heapUsedMb: mb(afterNewProject.used),
    heapDeltaMbFromBaseline: mb(afterNewProject.used - baseline.used),
    canvases: await page.locator('canvas').count(),
  };

  // Multiple simultaneous objects, then delete all.
  const multiLoad: Record<string, number> = {};
  multiLoad['1hsg'] = await loadFile(page, resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 1);
  multiLoad['1hsg.cif'] = await loadFile(page, resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.cif'), 2);
  multiLoad['1ubq'] = await loadFile(page, resolve(process.cwd(), 'tests/fixtures/selection/1ubq.pdb'), 3);
  multiLoad['4hhb'] = await loadFile(page, resolve(process.cwd(), 'tests/fixtures/selection/4hhb.pdb'), 4);
  const loadedMulti = await collect(page);
  const multiTotalAtoms = (await state(page)).objects.reduce((sum, o) => sum + o.atomCount, 0);
  const multiDeleteStart = Date.now();
  for (const obj of (await state(page)).objects.slice()) await runCommand(page, `delete ${obj.id}`);
  await expect.poll(async () => (await state(page)).objects.length, { timeout: 60_000 }).toBe(0);
  const multiDeleteMs = Date.now() - multiDeleteStart;
  const emptyMulti = await collect(page);
  report.multi = {
    loadMs: multiLoad,
    totalAtoms: multiTotalAtoms,
    loadedHeapMb: mb(loadedMulti.used),
    emptyHeapMb: mb(emptyMulti.used),
    deleteAllMs: multiDeleteMs,
    canvasesAfterDelete: await page.locator('canvas').count(),
  };

  // Viewer unmount/remount twice with a structure loaded.
  await loadFile(page, resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 1);
  const unmount: Array<Record<string, unknown>> = [];
  for (let i = 1; i <= 2; i++) {
    const start = Date.now();
    await page.evaluate(async () => {
      const storeUrl = '/src/stores/studioStore.ts';
      const mod = await import(/* @vite-ignore */ storeUrl);
      mod.session.unmountViewer();
    });
    await expect.poll(async () => (await state(page)).viewerReady, { timeout: 30_000 }).toBe(false);
    await expect.poll(async () => page.locator('#molstudio-viewport canvas').count(), { timeout: 30_000 }).toBe(0);
    const gone = await collect(page);
    const unmountMs = Date.now() - start;
    const remountStart = Date.now();
    await page.evaluate(async () => {
      const storeUrl = '/src/stores/studioStore.ts';
      const mod = await import(/* @vite-ignore */ storeUrl);
      const container = document.getElementById('molstudio-viewport');
      await mod.session.mountViewer(container as HTMLElement);
    });
    await expect.poll(async () => (await state(page)).viewerReady, { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => page.locator('#molstudio-viewport canvas').count(), { timeout: 60_000 }).toBeGreaterThan(0);
    await expect.poll(async () => (await state(page)).objects.length, { timeout: 30_000 }).toBe(1);
    const remountMs = Date.now() - remountStart;
    const back = await collect(page);
    unmount.push({
      cycle: i,
      unmountMs,
      remountMs,
      heapAfterUnmountMb: mb(gone.used),
      heapAfterRemountMb: mb(back.used),
      canvasesAfterUnmount: 0,
      canvasesAfterRemount: await page.locator('canvas').count(),
      objectsAfterRemount: (await state(page)).objects.length,
    });
  }
  report.unmount = unmount;
  const final = await collect(page);
  report.final = {
    heapUsedMb: mb(final.used),
    canvases: await page.locator('canvas').count(),
    objects: (await state(page)).objects.length,
    viewerReady: (await state(page)).viewerReady,
    pageErrors,
  };
  console.log('T22_BENCH_JSON ' + JSON.stringify(report));
  expect(pageErrors).toEqual([]);
});
