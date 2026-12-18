import { test, expect } from '@playwright/test';
import { resolve } from 'node:path';

/**
 * Domain benchmark (not part of `npm run test:e2e`):
 *   npx playwright test --config=playwright.bench.config.ts
 * Measures wall-clock timings for large-structure (4HHB, ~5850 atoms) load,
 * Superpose apply/undo/redo, source-coordinate rewrite with atom-identity
 * reconciliation, cloneDomain snapshots and full project serialization.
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
      objects: ((s.objects ?? []) as Array<{ id: string; atomCount: number }>).map((o) => ({
        id: o.id,
        atomCount: o.atomCount,
      })),
    };
  });
}

async function loadFile(page: import('@playwright/test').Page, path: string, expectedCount: number) {
  const started = Date.now();
  await page.locator('header input[type="file"]').first().setInputFiles(path);
  await expect.poll(async () => (await state(page)).objects.length, { timeout: 120_000 }).toBe(expectedCount);
  return Date.now() - started;
}

test('domain benchmarks: large load, superpose apply/undo, rewrite, snapshots', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await waitViewer(page);
  const report: Record<string, unknown> = {};
  const baseline = await collect(page);
  report.baseline = { heapUsedMb: mb(baseline.used) };

  // Two copies of 4HHB (multi-chain, ~5850 atoms each): mobile + reference.
  const fixture = resolve(process.cwd(), 'tests/fixtures/selection/4hhb.pdb');
  const loadMs = [
    await loadFile(page, fixture, 1),
    await loadFile(page, fixture, 2),
  ];
  const objects = (await state(page)).objects;
  const totalAtoms = objects.reduce((sum, o) => sum + o.atomCount, 0);
  report.load = { loadMs, totalAtoms, heapUsedMb: mb((await collect(page)).used) };

  // Superpose apply (sequence/CA on a multi-chain pair), then undo/redo.
  const superpose = await page.evaluate(async ([mobileId, referenceId]) => {
    const storeUrl = '/src/stores/studioStore.ts';
    const mod = await import(/* @vite-ignore */ storeUrl);
    const session = mod.session;
    const t0 = performance.now();
    const outcome = await session.applySuperpose({ mobileId, referenceId, method: 'sequence', fitAtoms: 'ca' });
    const applyMs = performance.now() - t0;
    const t1 = performance.now();
    await session.undo();
    const undoMs = performance.now() - t1;
    const t2 = performance.now();
    await session.redo();
    const redoMs = performance.now() - t2;
    const t3 = performance.now();
    await session.undo();
    const undo2Ms = performance.now() - t3;
    return {
      ok: outcome.ok,
      pairCount: outcome.pairCount,
      rmsdBefore: outcome.rmsdBefore,
      rmsdAfter: outcome.rmsdAfter,
      warnings: outcome.warnings ?? [],
      applyMs,
      undoMs,
      redoMs,
      undo2Ms,
    };
  }, [objects[0].id, objects[1].id]);
  expect(superpose.ok).toBe(true);
  report.superpose = superpose;

  // Pure domain timings: source rewrite with identity reconciliation,
  // cloneDomain structural-sharing snapshot, full project serialization.
  const domainTimings = await page.evaluate(async () => {
    const storeUrl = '/src/stores/studioStore.ts';
    const stateUrl = '/src/domain/state.ts';
    const transformUrl = '/src/domain/sourceTransform.ts';
    const rigidUrl = '/src/domain/rigid.ts';
    const projectUrl = '/src/persistence/project.ts';
    const mod = await import(/* @vite-ignore */ storeUrl);
    const stateMod = await import(/* @vite-ignore */ stateUrl);
    const transformMod = await import(/* @vite-ignore */ transformUrl);
    const rigidMod = await import(/* @vite-ignore */ rigidUrl);
    const projectMod = await import(/* @vite-ignore */ projectUrl);
    const session = mod.session;
    const domain = session.domain;
    const obj = domain.objects[0];

    const avg = (runs: number, fn: () => void) => {
      const samples: number[] = [];
      for (let i = 0; i < runs; i++) {
        const t = performance.now();
        fn();
        samples.push(performance.now() - t);
      }
      samples.sort((a, b) => a - b);
      return {
        medianMs: samples[Math.floor(samples.length / 2)],
        minMs: samples[0],
        maxMs: samples[samples.length - 1],
      };
    };

    const identities = obj.atoms.map((a: unknown) => transformMod.atomIdentity(a));
    const fit = { rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1], translation: [0.25, -0.5, 0.75] };
    const rewrite = avg(5, () => {
      transformMod.transformSourceCoordinates(obj.format, obj.sourceText, fit, obj.atoms.length, identities);
    });
    const identity = rigidMod.identityTransform();
    const rewriteIdentity = avg(5, () => {
      transformMod.transformSourceCoordinates(obj.format, obj.sourceText, identity, obj.atoms.length, identities);
    });
    const clone = avg(20, () => {
      stateMod.cloneDomain(domain);
    });
    let jsonBytes = 0;
    const serialize = avg(5, () => {
      const data = projectMod.serializeProject(domain, { profile: session.profile });
      jsonBytes = JSON.stringify(data).length;
    });
    return {
      atoms: obj.atoms.length,
      sourceBytes: obj.sourceText.length,
      rewrite,
      rewriteIdentity,
      clone,
      serialize,
      projectJsonBytes: jsonBytes,
    };
  });
  report.domain = domainTimings;

  const final = await collect(page);
  report.final = {
    heapUsedMb: mb(final.used),
    heapDeltaMbFromBaseline: mb(final.used - baseline.used),
    objects: (await state(page)).objects.length,
    pageErrors,
  };
  console.log('DOMAIN_BENCH_JSON ' + JSON.stringify(report));
  expect(pageErrors).toEqual([]);
});