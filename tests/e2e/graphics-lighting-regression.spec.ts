import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { getState, loadStructure, openApp, openPanel, runCommand } from './helpers';
import {
  CHIMERA_KEYWORDS,
  MAX_DIFF_PIXEL_RATIO,
  SCREENSHOT_THRESHOLD,
  applyFixedCamera,
  captureCameraSnapshot,
  comparePngBuffers,
  stageLocator,
  waitForCanvasSizeStable,
  waitForRenderSettled,
} from './lightingVisualHelpers';

function pngDimensions(png: Buffer): { width: number; height: number } {
  expect(png.toString('ascii', 12, 16)).toBe('IHDR');
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** Decode PNG pixels in-browser to assert non-uniform content and background corner. */
async function analyzeExportedPng(page: Page, png: Buffer) {
  const b64 = png.toString('base64');
  return page.evaluate(async (data) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const buckets = new Set<string>();
    for (let i = 0; i < pixels.length; i += 16) {
      buckets.add(`${pixels[i] >> 4},${pixels[i + 1] >> 4},${pixels[i + 2] >> 4}`);
    }
    return {
      width: img.width,
      height: img.height,
      distinctBuckets: buckets.size,
      topLeft: [pixels[0], pixels[1], pixels[2]],
    };
  }, b64);
}

async function readCanvas3dProps(page: Page) {
  return page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const props = (mod.session as any).viewer.plugin.canvas3d.props;
    const bgColor = props.renderer.backgroundColor;
    return {
      ambientIntensity: props.renderer.ambientIntensity,
      backgroundColor: typeof bgColor === 'number' ? bgColor : bgColor?.value ?? null,
      dofName: props.postprocessing.dof.name,
      dofParams: JSON.parse(JSON.stringify(props.postprocessing.dof.params, (_k, v) => (typeof v === 'bigint' ? Number(v) : v))),
      bgVariantName: props.postprocessing.background.variant.name,
      topColor: props.postprocessing.background.variant.params.topColor,
      bottomColor: props.postprocessing.background.variant.params.bottomColor,
    };
  });
}

test('legacy Flat (legacy) and ChimeraX Flat are independent and never alias', async ({ page }) => {
  await openApp(page);
  await openPanel(page, 'lighting');

  // Keyword and command resolution: 'flat' always means ChimeraX flat.
  await runCommand(page, 'lighting flat');
  let state = await getState(page);
  expect(state.graphics?.preset).toEqual({ id: 'chimerax-flat', source: 'chimerax' });
  expect(state.graphics?.lighting.model).toBe('ambient-only');
  expect(state.graphics?.lighting.ambientIntensity).toBeCloseTo(1.45, 5);
  expect(state.graphics?.lighting.keyLight.intensity).toBe(0);
  expect(state.graphics?.effects.outline.enabled).toBe(true);
  expect(state.graphics?.effects.outline.threshold).toBeCloseTo(0.11, 5);
  expect(JSON.stringify(state.graphics)).not.toContain('interiorDarkening');
  const chimeraFlat = state.graphics!;

  // Legacy UI button selects the separate MolStudio 'flat' preset via applyLegacyGraphicsPreset.
  await openPanel(page, 'lighting');
  await page.locator('[data-lighting-preset="flat"]').click();
  await expect.poll(async () => (await getState(page)).graphics?.preset?.id).toBe('flat');
  state = await getState(page);
  expect(state.graphics?.preset).toEqual({ id: 'flat', source: 'molstudio' });
  expect(state.lighting.preset).toBe('flat');
  expect(state.graphics?.lighting.model).toBe('classic');
  expect(state.graphics?.lighting.ambientIntensity).toBeCloseTo(0.9, 5);
  expect(state.graphics?.lighting.keyLight.intensity).toBeCloseTo(0.6, 5);
  expect(state.graphics?.effects.outline.enabled).toBe(false);
  expect(state.graphics?.effects.outline.threshold).toBeCloseTo(0.33, 5);
  expect(state.graphics?.lighting.ambientIntensity).not.toBeCloseTo(chimeraFlat.lighting.ambientIntensity, 3);

  // Switching back through 'lighting flat' and 'style lighting, flat' never lands on legacy flat.
  await runCommand(page, 'lighting flat');
  state = await getState(page);
  expect(state.graphics?.preset).toEqual({ id: 'chimerax-flat', source: 'chimerax' });
  expect(state.graphics?.lighting.ambientIntensity).toBeCloseTo(1.45, 5);
  expect(state.graphics?.effects.outline.enabled).toBe(true);

  await runCommand(page, 'style lighting, Flat (legacy)');
  await expect.poll(async () => (await getState(page)).graphics?.preset?.source).toBe('molstudio');
  state = await getState(page);
  expect(state.graphics?.preset?.id).toBe('flat');
  expect(state.graphics?.lighting.ambientIntensity).toBeCloseTo(0.9, 5);
  expect(state.graphics?.effects.outline.enabled).toBe(false);

  // Catalog lookup remains non-aliased.
  const lookup = await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/graphics/presets.ts'));
    return {
      keywordId: mod.findGraphicsPreset('flat')?.id,
      legacyOnlyId: mod.findLegacyGraphicsPreset('flat')?.id,
      legacyOnlyName: mod.findLegacyGraphicsPreset('flat')?.name,
    };
  });
  expect(lookup).toEqual({ keywordId: 'chimerax-flat', legacyOnlyId: 'flat', legacyOnlyName: 'Flat (legacy)' });
});

test('preset switching preserves custom background and depth of field in state and Mol* props', async ({ page }) => {
  await openApp(page);
  await loadStructure(page, '1hsg.pdb');
  await openPanel(page, 'lighting');

  await page.fill('#lighting-hex', '#16283d');
  await page.locator('#lighting-hex').press('Enter');
  await expect.poll(async () => (await getState(page)).lighting.background).toBe('#16283d');

  await page.getByTestId('gfx-dof-toggle').click();
  await expect.poll(async () => (await getState(page)).graphics?.effects.depthOfField.enabled).toBe(true);
  const beforeProps = await readCanvas3dProps(page);
  expect(beforeProps.dofName).toBe('on');

  for (const keyword of CHIMERA_KEYWORDS) {
    // Exercise both public session API and the user-facing command path.
    await page.evaluate(async (kw) => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      (mod.session as any).applyGraphicsPreset(kw);
    }, keyword);
    await expect.poll(async () => (await getState(page)).graphics?.preset?.id).toBe(`chimerax-${keyword}`);

    const state = await getState(page);
    expect(state.lighting.background).toBe('#16283d');
    expect(state.graphics?.background.color).toBe('#16283d');
    expect(state.graphics?.effects.depthOfField).toEqual({ enabled: true });

    const props = await readCanvas3dProps(page);
    expect(props.ambientIntensity).toBeCloseTo(state.graphics!.lighting.ambientIntensity, 4);
    expect(props.backgroundColor).toBe(0x16283d);
    expect(props.bgVariantName).toBe('horizontalGradient');
    expect(Number(props.topColor)).toBe(0x16283d);
    expect(Number(props.bottomColor)).toBe(0x16283d);
    expect(props.dofName).toBe('on');
    expect(props.dofParams).toEqual(beforeProps.dofParams);
  }

  // Command path too (runCommand dismisses the floating panel; state must persist).
  await runCommand(page, 'lighting soft');
  await runCommand(page, 'lighting full');
  const after = await getState(page);
  expect(after.lighting.background).toBe('#16283d');
  expect(after.graphics?.background.color).toBe('#16283d');
  expect(after.graphics?.effects.depthOfField.enabled).toBe(true);
  expect((await readCanvas3dProps(page)).dofName).toBe('on');
});

test('PNG export has valid signature, dimensions, non-uniform pixels, preset difference and roundtrip stability', async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  await openApp(page);
  await loadStructure(page, '1hsg.pdb');
  await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const session = mod.session as any;
    await session.runGuiCommand('hide everything');
    await session.runGuiCommand('show cartoon, polymer');
    await session.runGuiCommand('color gray80, polymer');
    await session.runGuiCommand('select ligand, resn MK1');
    await session.runGuiCommand('show sticks, ligand');
    await session.runGuiCommand('color yellow, ligand');
    await session.runGuiCommand('deselect');
    await session.setBackground('#203040');
    session.openToolPanel(null);
    session.setSequenceVisible(false);
  });
  await page.mouse.move(2, 2);
  await waitForCanvasSizeStable(page);
  await stageLocator(page).screenshot(); // prime frame

  const exportPng = async (label: string): Promise<Buffer> => {
    const downloadPromise = page.waitForEvent('download', { timeout: 120_000 });
    await page.evaluate(async (filename) => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      await (mod.session as any).capturePng({ scale: 1, filename });
    }, `${label}.png`);
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(`${label}.png`);
    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks);
  };

  await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    (mod.session as any).applyGraphicsPreset('default');
  });
  await applyFixedCamera(page, await captureCameraSnapshot(page));
  await waitForRenderSettled(page);
  const canvasSize = await page
    .locator('#molstudio-viewport canvas')
    .first()
    .evaluate((el: HTMLCanvasElement) => ({ width: el.width, height: el.height }));

  // Real Capture PNG dialog path (scale 1, Current scene background).
  await page.getByRole('button', { name: /^Capture$/ }).click();
  const modal = page.getByRole('dialog', { name: 'Capture PNG' });
  await expect(modal).toBeVisible();
  await page.locator('#ms-capture-name').fill('lighting-regression-default');
  await page.locator('#ms-capture-scale').selectOption('1');
  await page.locator('#ms-capture-background').selectOption('current');
  const modalDownloadPromise = page.waitForEvent('download', { timeout: 120_000 });
  await modal.getByRole('button', { name: 'Capture PNG' }).click();
  const modalDownload = await modalDownloadPromise;
  const modalPath = await modalDownload.path();
  const modalPng = readFileSync(modalPath!);
  expect(modalDownload.suggestedFilename()).toBe('lighting-regression-default.png');
  expect([...modalPng.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expect(pngDimensions(modalPng)).toEqual(canvasSize);
  expect(modalPng.length).toBeGreaterThan(10_000);
  const modalPixels = await analyzeExportedPng(page, modalPng);
  expect(modalPixels.distinctBuckets).toBeGreaterThan(30);
  // Custom #203040 background survives export without background override.
  expect(Math.abs(modalPixels.topLeft[0]! - 0x20)).toBeLessThanOrEqual(12);
  expect(Math.abs(modalPixels.topLeft[1]! - 0x30)).toBeLessThanOrEqual(12);
  expect(Math.abs(modalPixels.topLeft[2]! - 0x40)).toBeLessThanOrEqual(12);
  expect((await getState(page)).lighting.background).toBe('#203040');
  await expect(page.getByRole('dialog', { name: 'Capture PNG' })).toHaveCount(0);

  // Switching preset changes exported PNG pixels; returning restores them within tolerance.
  const camera = await captureCameraSnapshot(page);
  const baselinePng = await exportPng('default-a');
  await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    (mod.session as any).applyGraphicsPreset('flat');
  });
  await applyFixedCamera(page, camera);
  await waitForRenderSettled(page);
  const flatPng = await exportPng('flat');

  // ChimeraX Default preserves Flat's outline.enabled=true; restoring outline off
  // via user setting then restores the original Default pixels exactly.
  await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    (mod.session as any).applyGraphicsPreset('default');
  });
  await applyFixedCamera(page, camera);
  await waitForRenderSettled(page);
  const preservedOutlinePng = await exportPng('default-after-flat');

  await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    (mod.session as any).updateGraphicsSettings({ effects: { outline: { enabled: false } } });
  });
  await applyFixedCamera(page, camera);
  await waitForRenderSettled(page);
  const restoredPng = await exportPng('default-restored');

  for (const png of [baselinePng, flatPng, preservedOutlinePng, restoredPng]) {
    expect(pngDimensions(png)).toEqual(canvasSize);
  }
  const switchDiff = comparePngBuffers(baselinePng, flatPng);
  const preservedOutlineDiff = comparePngBuffers(baselinePng, preservedOutlinePng);
  const cleanRoundtripDiff = comparePngBuffers(baselinePng, restoredPng);
  expect(switchDiff.significantDiffRatio).toBeGreaterThan(MAX_DIFF_PIXEL_RATIO);
  expect(preservedOutlineDiff.significantDiffRatio).toBeGreaterThan(MAX_DIFF_PIXEL_RATIO);
  expect(cleanRoundtripDiff.significantDiffRatio).toBeLessThanOrEqual(MAX_DIFF_PIXEL_RATIO);
  expect(cleanRoundtripDiff.changedRatio).toBeLessThanOrEqual(MAX_DIFF_PIXEL_RATIO);

  mkdirSync(testInfo.outputDir, { recursive: true });
  writeFileSync(
    path.join(testInfo.outputDir, 'png-export-regression-stats.json'),
    `${JSON.stringify(
      {
        dimensions: canvasSize,
        modalBytes: modalPng.length,
        switchSignificantDiffRatio: switchDiff.significantDiffRatio,
        preservedOutlineDiffRatio: preservedOutlineDiff.significantDiffRatio,
        roundtripChangedRatio: cleanRoundtripDiff.changedRatio,
        roundtripSignificantDiffRatio: cleanRoundtripDiff.significantDiffRatio,
        threshold: SCREENSHOT_THRESHOLD,
        maxDiffPixelRatio: MAX_DIFF_PIXEL_RATIO,
      },
      null,
      2,
    )}\n`,
  );
});
