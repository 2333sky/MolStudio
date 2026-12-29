import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
  CHIMERA_KEYWORDS,
  MAX_DIFF_PIXEL_RATIO,
  SCREENSHOT_THRESHOLD,
  SWIFTSHADER_ARGS,
  VISUAL_VIEWPORT,
  applyFixedCamera,
  applyPresetAndWait,
  type CameraSnapshotData,
  comparePngBuffers,
  hideRailForCapture,
  inspectRenderedCanvas,
  recordNoiseStats,
  setupElectrostaticsScene,
  setupPocketScene,
  setupTransparentSurfaceScene,
  snapshotFileName,
  stageLocator,
  waitForRenderSettled,
  type VisualScene,
} from './lightingVisualHelpers';

test.use({
  viewport: VISUAL_VIEWPORT,
  deviceScaleFactor: 1,
  launchOptions: {
    args: SWIFTSHADER_ARGS,
    ...(process.env.E2E_CHROMIUM_PATH ? { executablePath: process.env.E2E_CHROMIUM_PATH } : {}),
  },
});

test.describe('ChimeraX lighting visual baselines (SwiftShader, DPR 1)', () => {
  const runMatrix = (
    scene: VisualScene,
    setup: (page: Page) => Promise<CameraSnapshotData>,
  ) => {
    return async ({ page }: { page: Page }, testInfo: TestInfo) => {
      test.setTimeout(240_000);
      const camera = await setup(page);
      await hideRailForCapture(page);
      await applyFixedCamera(page, camera);
      await waitForRenderSettled(page);
      const stage = stageLocator(page);
      let renderer = '';
      for (const keyword of CHIMERA_KEYWORDS) {
        // Optional opt-in perturbation self-test: proves a real toHaveScreenshot
        // failure and native expected/actual/diff PNG generation. Never set in CI.
        const perturb =
          process.env.LIGHTING_BASELINE_PERTURB === '1' && scene === 'pocket' && keyword === 'simple';
        await applyPresetAndWait(page, keyword, camera, { perturbIntensity: perturb });
        if (keyword === CHIMERA_KEYWORDS[0]) {
          const info = await inspectRenderedCanvas(page);
          renderer = info.renderer;
          expect(info.nonBackgroundRatio, `${scene} must render non-background pixels`).toBeGreaterThan(0.03);
          expect(info.distinctBuckets, `${scene} must have rich color variety`).toBeGreaterThan(16);
        }
        const actual = await stage.screenshot({ animations: 'disabled' });
        recordNoiseStats(testInfo, scene, keyword, actual);
        if (keyword === 'default') {
          testInfo.annotations.push({ type: 'webgl-renderer', description: renderer });
        }
        await expect(stage).toHaveScreenshot(snapshotFileName(scene, keyword), {
          maxDiffPixelRatio: MAX_DIFF_PIXEL_RATIO,
          threshold: SCREENSHOT_THRESHOLD,
          animations: 'disabled',
        });
      }
    };
  };

  test('pocket scene baselines for all six ChimeraX presets', runMatrix('pocket', setupPocketScene));
  test('transparent surface scene baselines for all six ChimeraX presets', runMatrix('transparent-surface', setupTransparentSurfaceScene));
  test('electrostatics surface with legend baselines for all six ChimeraX presets', runMatrix('electrostatics', setupElectrostaticsScene));
});

test('intentional lighting intensity perturbation exceeds calibrated threshold and emits baseline/actual/diff images', async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const camera = await setupPocketScene(page);
  await hideRailForCapture(page);
  await applyPresetAndWait(page, 'simple', camera);
  const baselinePng = await stageLocator(page).screenshot({ animations: 'disabled' });

  // Change only Simple's lighting intensities via the public session API.
  await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const session = mod.session as any;
    session.updateGraphicsSettings({
      lighting: { keyLight: { intensity: 2.5 } },
    });
  });
  expect((await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    return mod.useStudio.getState().graphics.lighting.keyLight.intensity;
  }))).toBeCloseTo(2.5, 5);
  // Settle without re-applying the preset (which would reset our tweak).
  await applyFixedCamera(page, camera);
  await waitForRenderSettled(page);
  const perturbedPng = await stageLocator(page).screenshot({ animations: 'disabled' });

  const diff = comparePngBuffers(baselinePng, perturbedPng);
  expect(diff.significantDiffRatio, 'significant diff ratio must exceed calibrated baseline tolerance').toBeGreaterThan(
    MAX_DIFF_PIXEL_RATIO,
  );
  expect(diff.changedRatio).toBeGreaterThan(MAX_DIFF_PIXEL_RATIO);

  const dir = testInfo.outputDir;
  mkdirSync(dir, { recursive: true });
  const expectedPath = path.join(dir, 'perturb-expected.png');
  const actualPath = path.join(dir, 'perturb-actual.png');
  const diffPath = path.join(dir, 'perturb-diff.png');
  const statsPath = path.join(dir, 'perturb-stats.json');
  writeFileSync(expectedPath, baselinePng);
  writeFileSync(actualPath, perturbedPng);
  writeFileSync(diffPath, diff.diffPng);
  writeFileSync(
    statsPath,
    `${JSON.stringify(
      {
        preset: 'chimerax-simple',
        perturbation: 'lighting.keyLight.intensity 1.0 -> 2.5',
        calibratedMaxDiffPixelRatio: MAX_DIFF_PIXEL_RATIO,
        screenshotThreshold: SCREENSHOT_THRESHOLD,
        ...Object.fromEntries(Object.entries(diff).filter(([k]) => k !== 'diffPng')),
      },
      null,
      2,
    )}\n`,
  );
  await testInfo.attach('perturb-expected', { path: expectedPath, contentType: 'image/png' });
  await testInfo.attach('perturb-actual', { path: actualPath, contentType: 'image/png' });
  await testInfo.attach('perturb-diff', { path: diffPath, contentType: 'image/png' });
});
