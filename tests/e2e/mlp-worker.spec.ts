import { expect, test, type Page } from '@playwright/test';
import { openApp } from './helpers';

/**
 * Synthetic single-chain PDB with `nRes` ALA-like PHE residues (5 heavy atoms
 * each: N, CA, C, O, CB — all mapped by MLP_FI_TABLE) on a compact 3D lattice.
 * Deterministic, offline and zero external network fetches.
 */
function makeDensePdb(nRes: number): string {
  const perSide = Math.ceil(Math.cbrt(nRes));
  const rows: string[] = [];
  let serial = 1;
  for (let i = 0; i < nRes; i++) {
    const gx = i % perSide;
    const gy = Math.floor(i / perSide) % perSide;
    const gz = Math.floor(i / (perSide * perSide));
    const cx = gx * 4.2;
    const cy = gy * 4.2;
    const cz = gz * 4.2;
    const offs = [
      ['N', -0.6, 1.0, 0.1, 'N'],
      ['CA', 0, 0, 0, 'C'],
      ['C', 1.2, -0.3, 0.4, 'C'],
      ['O', 2.0, 0.4, 0.5, 'O'],
      ['CB', -0.3, -1.4, 1.0, 'C'],
    ] as const;
    for (const [name, dx, dy, dz, elem] of offs) {
      rows.push(
        `ATOM  ${String(serial++).padStart(5)}  ${name.padEnd(3)} PHE A${String(i + 1).padStart(4)}    ${(cx + dx).toFixed(3).padStart(8)}${(cy + dy).toFixed(3).padStart(8)}${(cz + dz).toFixed(3).padStart(8)}  1.00 20.00          ${elem}  `,
      );
    }
  }
  return rows.join('\n') + '\nEND\n';
}

const openHydrophobTool = async (page: Page) => {
  const panel = page.locator('section[data-tool-panel="hydrophobicity-surface"]');
  if ((await panel.count()) === 0 || !(await panel.isVisible())) {
    await page.locator('[data-rail-tool="hydrophobicity-surface"]').first().click();
  }
  await expect(panel).toBeVisible();
  await expect(page.getByTestId('hydrophob-toggle')).toBeVisible();
};

test.describe('Issue #66 MLP Web Worker (real Chromium module Worker)', () => {
  test('large MLP compute runs in a worker with monotonic progress, interactive UI and cancel without new grid writes', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const workerUrls: string[] = [];
    page.on('worker', (w) => workerUrls.push(w.url()));

    await openApp(page);
    await openHydrophobTool(page);

    // ~5,000 polymer heavy atoms spanning ~60x60x45 Å. At spacing 0.35 Å the grid
    // is ~205x205x152 (~6.4M nodes) so the worker runs long enough to observe
    // progress ticks, UI interaction and mid-compute cancellation.
    const pdb = makeDensePdb(1000);
    const setup = await page.evaluate(async (sourceText) => {
      const mod: any = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      await mod.studioApi.openPdbText(sourceText, 'dense-mlp-worker');
      // Apply a small baseline MLP field first so cancel must preserve the prior field.
      await mod.session.setHydrophobicitySurface({ scaleId: 'mlp', spacing: 2.0 });
      const coloringBefore = ((sc: any) => { const ls = Object.values(sc?.layers ?? {}).filter((l: any) => l.kind === 'hydrophobicity') as any[]; const a = ls.find((l) => l.layerId === sc?.activeLayerId) ?? ls[0]; return a ? structuredClone(a) : { kind: 'none' }; })(mod.session.getView().surfaceColoring);
      const statsBefore = mod.session.getMlpComputeDebugStats();
      return {
        objectCount: mod.session.getView().objects.length,
        atomCount: mod.session.getView().objects[0]?.atomCount,
        coloringBefore,
        statsBefore,
      };
    }, pdb);
    expect(setup.objectCount).toBe(1);
    expect(setup.atomCount).toBe(5000);

    // Give the initial Mol* surface sync a moment to settle before timing compute.
    await page.waitForTimeout(500);

    // Start large job without awaiting; record DOM aria-valuenow and long tasks in-page.
    await page.evaluate(() => {
      const w = window as any;
      w.__mlpLargeOutcome = null;
      w.__mlpDomSamples = [];
      w.__mlpLongTasks = [];
      try {
        const obs = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            w.__mlpLongTasks.push({ start: entry.startTime, duration: entry.duration });
          }
        });
        obs.observe({ entryTypes: ['longtask'] });
        w.__mlpLongTaskObserver = obs;
      } catch {
        // longtask entry type unavailable in some builds
      }
      import(/* @vite-ignore */ String('/src/stores/studioStore.ts')).then((mod: any) => {
        const t0 = performance.now();
        const p = mod.session.setHydrophobicitySurface({ scaleId: 'mlp', spacing: 0.35 });
        w.__mlpSampler = setInterval(() => {
          const bar = document.querySelector('[data-testid="mlp-progress-bar"]');
          const aria = bar?.getAttribute('aria-valuenow');
          const st = mod.session.getMlpComputeStatus();
          if (aria !== null && aria !== undefined) {
            w.__mlpDomSamples.push({ t: performance.now(), aria: Number(aria), sessionProgress: st.progress });
          }
        }, 5);
        p.then(
          (status: any) => {
            clearInterval(w.__mlpSampler);
            w.__mlpLongTaskObserver?.disconnect?.();
            w.__mlpLargeOutcome = {
              ok: true,
              wallMs: performance.now() - t0,
              scaleId: status?.scaleId,
            };
          },
          (err: unknown) => {
            clearInterval(w.__mlpSampler);
            w.__mlpLongTaskObserver?.disconnect?.();
            w.__mlpLargeOutcome = {
              ok: false,
              name: (err as Error)?.name,
              message: (err as Error)?.message,
              wallMs: performance.now() - t0,
            };
          },
        );
      });
    });

    await expect(page.getByTestId('mlp-progress')).toBeVisible();
    await expect(page.getByTestId('mlp-progress-bar')).toHaveAttribute('role', 'progressbar');
    await expect(page.getByTestId('mlp-cancel')).toBeEnabled();

    // Interact with the UI while the worker computes: toggle legend switch via
    // real Playwright click and confirm state change lands before job settles.
    const legendSwitch = page.getByTestId('hydrophob-legend-toggle');
    const beforeChecked = await legendSwitch.isChecked();
    const interactStart = Date.now();
    await legendSwitch.click({ timeout: 10_000 });
    await expect(legendSwitch).toBeChecked({ checked: !beforeChecked });
    const interactMs = Date.now() - interactStart;

    const runningAfterInteract = await page.evaluate(() => {
      const w = window as any;
      return { outcome: w.__mlpLargeOutcome, phase: w.__mlpLargeOutcome ? null : 'running' };
    });
    // UI interaction completed; if the job already finished naturally by now,
    // cancel assertions below adapt — otherwise we cancel mid-run explicitly.
    expect(interactMs).toBeLessThan(10_000);
    void runningAfterInteract;

    // Cancel explicitly (if already settled by a very fast machine, cancel is a no-op).
    if (await page.getByTestId('mlp-cancel').isVisible().catch(() => false)) {
      await page.getByTestId('mlp-cancel').click();
    }

    await page.waitForFunction(() => (window as any).__mlpLargeOutcome !== null, undefined, {
      timeout: 30_000,
    });
    const result = await page.evaluate(async () => {
      const w = window as any;
      const mod: any = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const coloringAfter = ((sc: any) => { const ls = Object.values(sc?.layers ?? {}).filter((l: any) => l.kind === 'hydrophobicity') as any[]; const a = ls.find((l) => l.layerId === sc?.activeLayerId) ?? ls[0]; return a ? structuredClone(a) : { kind: 'none' }; })(mod.session.getView().surfaceColoring);
      const statsAfter = mod.session.getMlpComputeDebugStats();
      const statusAfter = mod.session.getMlpComputeStatus();
      const mlpStoreUrl = '/src/domain/mlpField.ts';
      const mlpMod: any = await import(/* @vite-ignore */ mlpStoreUrl);
      return {
        outcome: w.__mlpLargeOutcome,
        domSamples: w.__mlpDomSamples,
        longTasks: w.__mlpLongTasks,
        coloringAfter,
        statsAfter,
        statusAfter,
        priorGridStillPresent: mlpMod.getMlpGrid(
          (((sc: any) => { const ls = Object.values(sc?.layers ?? {}).filter((l: any) => l.kind === 'hydrophobicity') as any[]; const a = ls.find((l) => l.layerId === sc?.activeLayerId) ?? ls[0]; return a ? structuredClone(a) : { kind: 'none' }; })(mod.session.getView().surfaceColoring) as any).fieldKey,
        ) !== undefined,
      };
    });

    expect(result.outcome.ok, `expected cancelled outcome, got ${JSON.stringify(result.outcome)}`).toBe(
      false,
    );
    expect(result.outcome.name).toBe('AbortError');
    expect(result.statusAfter.phase).toBe('idle');
    expect(result.statusAfter.progress).toBe(0);
    // Prior applied MLP field & geometry preserved (legend toggle from our UI
    // interaction is allowed to update `showLegend` non-destructively); no new
    // grid committed or written to store.
    const stripLegend = (c: Record<string, unknown>) => {
      const { showLegend: _omit, ...rest } = c;
      return rest;
    };
    expect(stripLegend(result.coloringAfter)).toEqual(stripLegend(setup.coloringBefore));
    expect(result.coloringAfter.showLegend).not.toBe(setup.coloringBefore.showLegend);
    expect(result.priorGridStillPresent).toBe(true);
    expect(result.statsAfter.committed).toBe(setup.statsBefore.committed);
    expect(result.statsAfter.started).toBe(setup.statsBefore.started + 1);
    expect(result.statsAfter.cancelled).toBeGreaterThan(setup.statsBefore.cancelled);

    // Progress values observed on the UI progressbar are monotonic non-decreasing.
    const ariaValues: number[] = result.domSamples.map((s: any) => s.aria);
    expect(ariaValues.length).toBeGreaterThan(0);
    for (let i = 1; i < ariaValues.length; i++) {
      expect(ariaValues[i]!).toBeGreaterThanOrEqual(ariaValues[i - 1]!);
    }
    expect(new Set(ariaValues).size).toBeGreaterThanOrEqual(2);
    expect(Math.max(...ariaValues)).toBeGreaterThan(0);

    // Confirm the compute actually ran on a Web Worker thread, not main thread.
    expect(workerUrls.some((u) => u.includes('mlpField.worker'))).toBe(true);

    // Attach long-task evidence to the test info (soft metric; UI interaction check above is the AC gate).
    console.log(
      '[mlp-worker-e2e]',
      JSON.stringify({
        outcomeWallMs: Math.round(result.outcome.wallMs),
        uiInteractMs: interactMs,
        domSampleCount: ariaValues.length,
        distinctDomProgressValues: new Set(ariaValues).size,
        longTaskCount: result.longTasks.length,
        longTaskTotalMs: Math.round(result.longTasks.reduce((s: number, e: any) => s + e.duration, 0)),
      }),
    );
    test.info().annotations.push({
      type: 'mlp-worker-metrics',
      description: JSON.stringify({
        outcomeWallMs: Math.round(result.outcome.wallMs),
        uiInteractMs: interactMs,
        distinctDomProgressValues: new Set(ariaValues).size,
        longTaskCount: result.longTasks.length,
        longTaskTotalMs: result.longTasks.reduce((s: number, e: any) => s + e.duration, 0),
      }),
    });
  });

  test('rapid A then B submission applies only B and matches synchronous reference; project switch mid-run drops result', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await openApp(page);

    const pdb = makeDensePdb(500); // ~2,500 heavy atoms
    const outcome = await page.evaluate(async (sourceText) => {
      const mod: any = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const mlpMod: any = await import(/* @vite-ignore */ String('/src/domain/mlpField.ts'));
      await mod.studioApi.openPdbText(sourceText, 'ab-browser');

      const obj = mod.session.domain.objects[0];
      const targetAtoms = obj.atoms.filter((a: any) => a.isPolymer && !a.isSolvent);
      const expectedB = mlpMod.computeMlpField(targetAtoms, { spacing: 1.0 });
      const expectedBKey = mlpMod.mlpGridStorageKey(expectedB);

      const statsBefore = mod.session.getMlpComputeDebugStats();
      const wrap = (p: Promise<unknown>) =>
        p.then(
          () => ({ ok: true as const }),
          (err: unknown) => ({ ok: false as const, name: (err as Error)?.name }),
        );
      const pA = wrap(mod.session.setHydrophobicitySurface({ scaleId: 'mlp', spacing: 0.35 }));
      // Submit B immediately after A (supersession path).
      const pB = wrap(mod.session.setHydrophobicitySurface({ scaleId: 'mlp', spacing: 1.0 }));
      const [a, b] = await Promise.all([pA, pB]);
      const coloringAfterAB = ((sc: any) => { const ls = Object.values(sc?.layers ?? {}).filter((l: any) => l.kind === 'hydrophobicity') as any[]; const a = ls.find((l) => l.layerId === sc?.activeLayerId) ?? ls[0]; return a ? structuredClone(a) : { kind: 'none' }; })(mod.session.getView().surfaceColoring);
      const statsAfterAB = mod.session.getMlpComputeDebugStats();

      // Now start a large compute C and immediately switch to a new project.
      const pC = wrap(mod.session.setHydrophobicitySurface({ scaleId: 'mlp', spacing: 0.35 }));
      await mod.studioApi.newProject();
      const c = await pC;
      const coloringAfterNew = ((sc: any) => { const ls = Object.values(sc?.layers ?? {}).filter((l: any) => l.kind === 'hydrophobicity') as any[]; const a = ls.find((l) => l.layerId === sc?.activeLayerId) ?? ls[0]; return a ? structuredClone(a) : { kind: 'none' }; })(mod.session.getView().surfaceColoring);
      const statsAfterNew = mod.session.getMlpComputeDebugStats();

      return { a, b, c, coloringAfterAB, coloringAfterNew, statsBefore, statsAfterAB, statsAfterNew, expectedBKey };
    }, pdb);

    expect(outcome.a).toEqual({ ok: false, name: 'AbortError' });
    expect(outcome.b).toEqual({ ok: true });
    expect(outcome.coloringAfterAB).toMatchObject({ kind: 'hydrophobicity', scaleId: 'mlp' });
    expect(outcome.coloringAfterAB.fieldKey).toBe(outcome.expectedBKey);
    expect(outcome.statsAfterAB.committed).toBe(outcome.statsBefore.committed + 1);

    expect(outcome.c).toEqual({ ok: false, name: 'AbortError' });
    expect(outcome.coloringAfterNew).toEqual({ kind: 'none' });
    expect(outcome.statsAfterNew.committed).toBe(outcome.statsAfterAB.committed);
  });
});
