import { expect, test, type Page } from '@playwright/test';
import { getState, loadStructure, openApp, runCommand } from './helpers';

interface SurfaceSnapshot {
  objectId: string;
  domainColorsJson: string;
  surfaceMask: string[];
  surfaceRepExists: boolean;
  repOverpaintHexes: string[];
  smoothColorsName: string | null;
  overpaintCellCount: number;
  hydroStatus: any;
}

/** Inspect live Mol* state tree and domain color state for the object's surface representation. */
async function readSurfaceSnapshot(page: Page): Promise<SurfaceSnapshot> {
  return page.evaluate(async () => {
    const storeUrl = '/src/stores/studioStore.ts';
    const mod: any = await import(/* @vite-ignore */ storeUrl);
    const session = mod.session;
    const domain = session.domain;
    const viewer = session.viewer;
    const plugin = viewer?.plugin;
    const obj = domain.objects[0];
    if (!obj) throw new Error('No loaded object');
    const objectId = obj.id as string;
    const repRef = `ms/proj/${objectId}/surface/rep`;
    const overRef = `ms/proj/${objectId}/surface/overpaint`;
    const colorToHex = (c: any): string => {
      if (typeof c === 'number') return `#${c.toString(16).padStart(6, '0')}`;
      return String(c);
    };
    const paramsFor = (ref: string): any =>
      plugin?.state?.data?.tree?.transforms?.get(ref)?.params ??
      plugin?.state?.data?.cells?.get(ref)?.transform?.params;

    const domainColors = domain.colors.get(objectId) as Map<string, string> | undefined;
    const repColors = domain.repColors?.get?.(objectId);
    const domainColorsJson = JSON.stringify({
      colors: domainColors ? [...domainColors.entries()] : [],
      repColors: repColors ? [...repColors.entries()] : [],
      objectColor: domain.objectColors?.get?.(objectId) ?? null,
    });
    const surfaceMask: string[] = [...(domain.masks.get(objectId)?.surface ?? [])].sort();
    const repParams = paramsFor(repRef);
    const overParams = paramsFor(overRef);
    const overLayers = overParams?.layers ?? [];
    const overpaintCellCount = plugin
      ? [...plugin.state.data.cells.keys()].filter(
          (ref: string) =>
            ref.startsWith(`ms/proj/${objectId}/surface/`) && ref.endsWith('/overpaint'),
        ).length
      : 0;

    return {
      objectId,
      domainColorsJson,
      surfaceMask,
      surfaceRepExists: Boolean(plugin?.state?.data?.cells?.get(repRef)),
      repOverpaintHexes: overLayers.map((l: any) => colorToHex(l.color)),
      smoothColorsName: repParams?.type?.params?.smoothColors?.name ?? null,
      overpaintCellCount,
      hydroStatus: viewer?.getHydrophobicitySurface?.() ?? null,
    };
  });
}

async function pollUntil<T>(fn: () => Promise<T>, predicate: (v: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const start = Date.now();
  let last: T = await fn();
  while (!predicate(last)) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for condition. Last value: ${JSON.stringify(last)?.slice(0, 1200)}`);
    }
    await new Promise((r) => setTimeout(r, 200));
    last = await fn();
  }
  return last;
}

/** Decode a PNG screenshot in-browser and count pixel color statistics. */

async function analyzeBufferViaBrowser(page: Page, buffer: Buffer) {
  const b64 = buffer.toString('base64');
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
    let blueish = 0;
    let reddish = 0;
    let tealish = 0;
    let goldish = 0;
    for (let i = 0; i < pixels.length; i += 16) {
      const r = pixels[i]!;
      const g = pixels[i + 1]!;
      const b = pixels[i + 2]!;
      buckets.add(`${r >> 4},${g >> 4},${b >> 4}`);
      if (b > r + 35 && b > 90) blueish++;
      if (r > b + 35 && r > 100) reddish++;
      if (g > r + 20 && b > r + 10 && g > 70) tealish++;
      if (r > 110 && r > b + 55 && g > b + 25 && b < 120) goldish++;
    }
    return { distinctBuckets: buckets.size, blueish, reddish, tealish, goldish, total: pixels.length / 16 };
  }, b64);
}

const openHydrophobTool = async (page: Page) => {
  const railButton = page.locator('[data-rail-tool="hydrophobicity-surface"]').first();
  await railButton.click();
  await expect(page.getByTestId('hydrophobicity-legend')).toBeVisible();
  await expect(page.getByTestId('hydrophob-toggle')).toBeVisible();
};

test('hydrophobicity surface colors non-uniformly, keeps PyMOL colors intact and restores them on disable', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await openApp(page);
  await loadStructure(page, '1hsg.pdb');

  // Establish an explicit user PyMOL color state and pre-existing partial surface mask.
  await runCommand(page, 'color red, polymer');
  await runCommand(page, 'show surface, resi 5');
  await runCommand(page, 'bg_color white');

  await openHydrophobTool(page);

  // Legend content and scientific honesty labels.
  const legend = page.getByTestId('hydrophobicity-legend');
  await expect(legend).toContainText('Kyte–Doolittle');
  await expect(legend).toContainText('-4.5');
  await expect(legend).toContainText('+4.5');
  await expect(legend).toContainText('Hydropathy index (dimensionless)');
  await expect(legend).toContainText('Positive = hydrophobic');
  await expect(legend).toContainText('hydrophilic');
  await expect(legend).toContainText('MSE / non-standard / ligands: neutral grey');
  await expect(legend).toContainText('Unmapped / non-standard (neutral grey)');

  const swatchBg = await page.getByTestId('hydrophob-unmapped-swatch').evaluate(
    (el) => getComputedStyle(el).backgroundColor,
  );
  expect(swatchBg).toBe('rgb(184, 184, 184)');
  const colorbarBg = await page.getByTestId('hydrophobicity-colorbar').evaluate(
    (el) => getComputedStyle(el).backgroundImage,
  );
  expect(colorbarBg).toContain('linear-gradient');

  // Touch targets >=40x40 and light flat chrome (no decorative gradients on panel chrome).
  await page.waitForTimeout(500); // allow ms-pop-in scale animation to settle before measuring boxes
  const panelAudit = await page.locator('section[data-tool-panel="hydrophobicity-surface"]').evaluate((section) => {
    const controls = [...section.querySelectorAll('button, select, input[type="number"]')].map((el) => {
      const r = el.getBoundingClientRect();
      return { tag: el.tagName, w: r.width, h: r.height };
    });
    const rootBg = getComputedStyle(section).backgroundColor;
    const rootImage = getComputedStyle(section).backgroundImage;
    const selects = [...section.querySelectorAll('select')].map((s) => getComputedStyle(s).backgroundColor);
    return { controls, rootBg, rootImage, selects };
  });
  for (const control of panelAudit.controls) {
    expect(control.w, `${control.tag} width`).toBeGreaterThanOrEqual(40);
    expect(control.h, `${control.tag} height`).toBeGreaterThanOrEqual(40);
  }
  expect(panelAudit.rootBg).toBe('rgb(255, 255, 255)');
  expect(panelAudit.rootImage).toBe('none');
  for (const bg of panelAudit.selects) expect(bg).toBe('rgb(255, 255, 255)');

  const pre = await readSurfaceSnapshot(page);
  expect(pre.surfaceMask.length).toBeGreaterThan(0);
  expect(pre.domainColorsJson).not.toBe('{"colors":[],"repColors":[],"objectColor":null}');

  // Enable hydrophobicity.
  await page.getByTestId('hydrophob-toggle').click();
  const activeSnap = await pollUntil(
    () => readSurfaceSnapshot(page),
    (s) =>
      Boolean(s.hydroStatus?.active) &&
      Boolean(s.hydroStatus?.applied) &&
      Boolean(s.hydroStatus?.objects?.[0]?.surfaceRepPresent) &&
      (s.hydroStatus?.objects?.[0]?.layerColors?.length ?? 0) > 2 &&
      s.smoothColorsName === 'off',
  );

  const hydroObj = activeSnap.hydroStatus.objects[0];
  expect(hydroObj.layerColors).toContain('#b8b8b8');
  expect(hydroObj.layerColors.length).toBeLessThanOrEqual(21);
  expect(hydroObj.mappedResidueCount).toBeGreaterThan(10);
  expect(hydroObj.unmappedResidueCount).toBeGreaterThanOrEqual(1);

  // Surface overpaint layers end with the KD layers and override PyMOL red on surface atoms.
  expect(activeSnap.repOverpaintHexes.length).toBeGreaterThanOrEqual(hydroObj.layerColors.length);
  for (const hex of hydroObj.layerColors) {
    expect(activeSnap.repOverpaintHexes).toContain(hex);
  }
  // Domain colors and surface mask state were never overwritten by coloring.
  expect(activeSnap.domainColorsJson).toBe(pre.domainColorsJson);

  // Legend can be toggled off and on.
  await page.getByTestId('hydrophob-legend-toggle').click();
  await expect(page.getByTestId('hydrophobicity-legend')).toHaveCount(0);
  await page.getByTestId('hydrophob-legend-toggle').click();
  await expect(page.getByTestId('hydrophobicity-legend')).toBeVisible();

  // Non-uniform WebGL screenshot: blue hydrophilic and red hydrophobic regions both present.
  const activePng = await page.locator('#molstudio-viewport').screenshot({
    path: '/tmp/e3-hydrophob-active.png',
  });
  const activePixels = await analyzeBufferViaBrowser(page, activePng);
  expect(activePixels.distinctBuckets).toBeGreaterThan(80);
  expect(activePixels.blueish).toBeGreaterThan(150);
  expect(activePixels.reddish).toBeGreaterThan(150);

  // Palette switch updates surface overpaint and legend swatch consistently.
  await page.getByTestId('hydrophob-palette').selectOption('gold-teal');
  await pollUntil(
    () => readSurfaceSnapshot(page),
    (s) => s.hydroStatus?.paletteId === 'gold-teal' && s.repOverpaintHexes.includes('#9c6b10'),
  );
  await page.getByTestId('hydrophob-palette').selectOption('blue-red');
  await pollUntil(
    () => readSurfaceSnapshot(page),
    (s) =>
      s.hydroStatus?.paletteId === 'blue-red' &&
      s.repOverpaintHexes.length >= hydroObj.layerColors.length,
  );

  // Adjustable min/max range updates legend ticks and layer colors.
  await page.getByTestId('hydrophob-min').fill('-3');
  await page.getByTestId('hydrophob-max').fill('3');
  await page.getByTestId('hydrophob-max').press('Enter');
  await pollUntil(
    () => readSurfaceSnapshot(page),
    (s) => s.hydroStatus?.range?.[0] === -3 && s.hydroStatus?.range?.[1] === 3,
  );
  await expect(page.getByTestId('hydrophob-legend-min')).toHaveText('-3.0');
  await expect(page.getByTestId('hydrophob-legend-max')).toHaveText('+3.0');
  await page.getByTestId('hydrophob-min').fill('-4.5');
  await page.getByTestId('hydrophob-max').fill('4.5');
  await page.getByTestId('hydrophob-max').press('Enter');
  await pollUntil(
    () => readSurfaceSnapshot(page),
    (s) => s.hydroStatus?.range?.[0] === -4.5 && s.hydroStatus?.range?.[1] === 4.5,
  );

  // Disable: domain layers, prior smoothColors, prior surface mask and PyMOL red are restored.
  await page.getByTestId('hydrophob-toggle').click();
  const restoredSnap = await pollUntil(
    () => readSurfaceSnapshot(page),
    (s) => !s.hydroStatus?.active && s.surfaceRepExists && s.smoothColorsName === pre.smoothColorsName,
  );
  expect(restoredSnap.repOverpaintHexes).toEqual(pre.repOverpaintHexes);
  expect(restoredSnap.surfaceMask).toEqual(pre.surfaceMask);
  expect(restoredSnap.domainColorsJson).toBe(pre.domainColorsJson);
  expect(restoredSnap.overpaintCellCount).toBe(pre.overpaintCellCount);

  const restoredPng = await page.locator('#molstudio-viewport').screenshot({
    path: '/tmp/e3-hydrophob-restored.png',
  });
  const restoredPixels = await analyzeBufferViaBrowser(page, restoredPng);
  expect(restoredPixels.reddish).toBeGreaterThan(150);

  expect(pageErrors).toEqual([]);
});

test('structure atom removal invalidates fingerprint and recomputes hydrophobicity without stale colors or orphans', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await openApp(page);
  await loadStructure(page, '1hsg.pdb');
  await openHydrophobTool(page);

  await page.getByTestId('hydrophob-toggle').click();
  const before = await pollUntil(
    () => readSurfaceSnapshot(page),
    (s) =>
      Boolean(s.hydroStatus?.active) &&
      Boolean(s.hydroStatus?.objects?.[0]?.surfaceRepPresent) &&
      (s.hydroStatus?.objects?.[0]?.layerColors?.length ?? 0) > 2,
  );

  // ARG (-4.5) maps to exact blue endpoint #2b6cb0.
  expect(before.hydroStatus.objects[0].layerColors).toContain('#2b6cb0');
  const fpBefore = before.hydroStatus.objects[0].structureFingerprint;

  // Remove all ARG atoms through the command layer (programmatic so panel stays mounted).
  const outcome = await page.evaluate(async () => {
    const storeUrl = '/src/stores/studioStore.ts';
    const mod: any = await import(/* @vite-ignore */ storeUrl);
    return mod.studioApi.executeCommand('remove resn ARG');
  });
  expect(outcome.status).toBe('ok');

  const after = await pollUntil(
    () => readSurfaceSnapshot(page),
    (s) =>
      Boolean(s.hydroStatus?.active) &&
      Boolean(s.hydroStatus?.objects?.[0]?.surfaceRepPresent) &&
      s.hydroStatus.objects[0].structureFingerprint !== fpBefore &&
      !s.hydroStatus.objects[0].layerColors.includes('#2b6cb0') &&
      s.repOverpaintHexes.includes('#2b6cb0') === false,
  );
  expect(after.hydroStatus.objects[0].mappedResidueCount).toBeLessThan(
    before.hydroStatus.objects[0].mappedResidueCount,
  );
  expect(after.hydroStatus.objects[0].layerColors).toContain('#b8b8b8');
  expect(after.smoothColorsName).toBe('off');
  expect(after.overpaintCellCount).toBe(1);

  // Disable cleanly after structure rebuild.
  await page.getByTestId('hydrophob-toggle').click();
  await pollUntil(
    () => readSurfaceSnapshot(page),
    (s) => !s.hydroStatus?.active,
  );
  expect(pageErrors).toEqual([]);
});
