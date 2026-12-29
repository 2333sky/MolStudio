import { expect, test, type Page } from '@playwright/test';
import { loadStructure, openApp, runCommand } from './helpers';

interface SurfaceSnapshot {
  objectId: string;
  domainColorsJson: string;
  surfaceMask: string[];
  surfaceRepExists: boolean;
  repColorThemeName: string | null;
  repOverpaintHexes: string[];
  overpaintCellCount: number;
  coloringRepExists: boolean;
  coloringCompExists: boolean;
  coloringThemeName: string | null;
  colorThemeParams: any;
  coloringSmoothColors: string | null;
  coloringCellCount: number;
  surfaceColoring: any;
  hydroStatus: any;
}

/** Inspect live Mol* state tree and domain color/mask state plus dedicated surfaceColoring rep. */
async function readSurfaceSnapshot(page: Page): Promise<SurfaceSnapshot> {
  return page.evaluate(async () => {
    const storeUrl = '/src/stores/studioStore.ts';
    const mod: any = await import(/* @vite-ignore */ storeUrl);
    const session = mod.session;
    const domain = session.domain;
    const plugin = session.viewer?.plugin;
    const obj = domain.objects[0];
    if (!obj) throw new Error('No loaded object');
    const objectId = obj.id as string;
    const repRef = `ms/proj/${objectId}/surface/rep`;
    const overRef = `ms/proj/${objectId}/surface/overpaint`;
    const scRaw = mod.useStudio.getState().surfaceColoring;
    const hydroLayers = scRaw?.kind === 'layers'
      ? Object.values(scRaw.layers as Record<string, any>).filter((l: any) => l.kind === 'hydrophobicity')
      : [];
    const hydroLayer = (hydroLayers.find((l: any) => l.layerId === scRaw.activeLayerId) as any)
      ?? (hydroLayers[0] as any)
      ?? null;
    const cellKeys = plugin ? [...plugin.state.data.cells.keys()].map(String) : [];
    const prefix = `ms/proj/${objectId}/surface-coloring/`;
    const preferredRep = hydroLayer ? `${prefix}${encodeURIComponent(hydroLayer.layerId)}/rep` : '';
    const colorRepRef = cellKeys.includes(preferredRep)
      ? preferredRep
      : (cellKeys.find((k: string) => k.startsWith(prefix) && k.endsWith('/rep')) ?? `${prefix}none/rep`);
    const colorCompRef = colorRepRef.replace(/\/rep$/, '/comp');
    const colorToHex = (c: any): string => {
      if (typeof c === 'number') return `#${c.toString(16).padStart(6, '0')}`;
      return String(c);
    };
    const paramsFor = (ref: string): any =>
      plugin?.state?.data?.cells?.get(ref)?.transform?.params ??
      plugin?.state?.data?.tree?.transforms?.get(ref)?.params;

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
            ref.startsWith(`ms/proj/${objectId}/`) && ref.endsWith('/overpaint'),
        ).length
      : 0;
    const coloringCellCount = plugin
      ? [...plugin.state.data.cells.keys()].filter(
          (ref: string) => ref === colorRepRef,
        ).length
      : 0;

    const colorParams = paramsFor(colorRepRef);
    const coloring = mod.useStudio.getState().surfaceColoring;
    return {
      objectId,
      domainColorsJson,
      surfaceMask,
      surfaceRepExists: Boolean(plugin?.state?.data?.cells?.get(repRef)),
      repColorThemeName: repParams?.colorTheme?.name ?? null,
      repOverpaintHexes: overLayers.map((l: any) => colorToHex(l.color)),
      overpaintCellCount,
      coloringRepExists: Boolean(plugin?.state?.data?.cells?.get(colorRepRef)),
      coloringCompExists: Boolean(plugin?.state?.data?.cells?.get(colorCompRef)),
      coloringThemeName: colorParams?.colorTheme?.name ?? null,
      colorThemeParams: colorParams?.colorTheme?.params
        ? JSON.parse(JSON.stringify(colorParams.colorTheme.params))
        : null,
      coloringSmoothColors: colorParams?.type?.params?.smoothColors?.name ?? null,
      coloringCellCount,
      surfaceColoring: hydroLayer ? JSON.parse(JSON.stringify(hydroLayer)) : { kind: 'none' },
      hydroStatus: JSON.parse(JSON.stringify(session.getHydrophobicitySurface())),
    };
  });
}

async function pollUntil<T>(fn: () => Promise<T>, predicate: (v: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const start = Date.now();
  let last: T = await fn();
  while (!predicate(last)) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for condition. Last value: ${JSON.stringify(last)?.slice(0, 1500)}`);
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
  const panel = page.locator('section[data-tool-panel="hydrophobicity-surface"]');
  if ((await panel.count()) === 0 || !(await panel.isVisible())) {
    await page.locator('[data-rail-tool="hydrophobicity-surface"]').first().click();
  }
  await expect(panel).toBeVisible();
  await expect(page.getByTestId('hydrophob-toggle')).toBeVisible();
};

const chooseSelectorOption = async (page: Page, testId: string, optionName: string) => {
  await page.getByTestId(testId).click();
  const option = page.getByRole('option', { name: optionName, exact: true });
  await expect(option).toBeVisible();
  await option.click();
};

test('hydrophobicity surface renders dedicated ColorTheme rep, keeps domain masks/colors/overpaint intact and removes it on disable', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await openApp(page);
  await loadStructure(page, '1hsg.pdb');

  // Explicit user PyMOL color state and pre-existing partial surface mask.
  await runCommand(page, 'color red, polymer');
  await runCommand(page, 'show surface, resi 5');
  await runCommand(page, 'bg_color white');

  await openHydrophobTool(page);

  // Legend is not shown before a hydrophobicity coloring is enabled.
  await expect(page.getByTestId('hydrophobicity-legend')).toHaveCount(0);

  // Touch targets >=40x40 and light flat chrome (no decorative gradients on panel chrome).
  await page.waitForTimeout(300); // allow ms-pop-in scale animation to settle before measuring boxes
  const panelAudit = await page.locator('section[data-tool-panel="hydrophobicity-surface"]').evaluate((section) => {
    const controls = [...section.querySelectorAll('button, input')].map((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return { tag: el.tagName, type: (el as HTMLInputElement).type, role: el.getAttribute('role'), w: r.width, h: r.height, display: cs.display, visibility: cs.visibility, rects: el.getClientRects().length };
    });
    const rootBg = getComputedStyle(section).backgroundColor;
    const rootImage = getComputedStyle(section).backgroundImage;
    return { controls, rootBg, rootImage };
  });
  const visibleControls = panelAudit.controls.filter(
    (c) => c.rects > 0 && c.display !== 'none' && c.visibility !== 'hidden' && c.w > 0 && c.h > 0,
  );
  expect(visibleControls.length).toBeGreaterThanOrEqual(5);
  for (const control of visibleControls) {
    expect(control.w, `${control.tag}[${control.type}] width`).toBeGreaterThanOrEqual(40);
    expect(control.h, `${control.tag}[${control.type}] height`).toBeGreaterThanOrEqual(40);
  }
  expect(panelAudit.rootBg).toBe('rgb(255, 255, 255)');
  expect(panelAudit.rootImage).toBe('none');

  const pre = await readSurfaceSnapshot(page);
  expect(pre.surfaceMask.length).toBeGreaterThan(0);
  expect(pre.surfaceRepExists).toBe(true);
  expect(pre.domainColorsJson).not.toBe('{"colors":[],"repColors":[],"objectColor":null}');
  expect(pre.coloringRepExists).toBe(false);
  expect(pre.surfaceColoring.kind).toBe('none');

  // Enable hydrophobicity — default scale is MLP with lipophilicity palette and [-20, 20] domain.
  await page.getByTestId('hydrophob-toggle').click();
  const activeSnap = await pollUntil(
    () => readSurfaceSnapshot(page),
    (s) =>
      s.surfaceColoring?.kind === 'hydrophobicity' &&
      Boolean(s.hydroStatus?.active) &&
      s.coloringRepExists &&
      s.coloringThemeName === 'ms-hydrophobicity-mlp',
  );

  expect(activeSnap.coloringCompExists).toBe(true);
  expect(activeSnap.coloringCellCount).toBe(1);
  expect(activeSnap.coloringSmoothColors).toBe('off');
  expect(activeSnap.colorThemeParams?.paletteId).toBe('lipophilicity');
  expect(activeSnap.colorThemeParams?.domain).toEqual([-20, 20]);
  expect(activeSnap.hydroStatus.scaleId).toBe('mlp');
  expect(activeSnap.hydroStatus.paletteId).toBe('lipophilicity');
  expect(activeSnap.hydroStatus.range).toEqual([-20, 20]);
  expect(activeSnap.hydroStatus.mappedResidueCount).toBeGreaterThan(10);

  // Domain surface rep, overpaint, masks and PyMOL colors were never overwritten.
  expect(activeSnap.repColorThemeName).toBe(pre.repColorThemeName);
  expect(activeSnap.repOverpaintHexes).toEqual(pre.repOverpaintHexes);
  expect(activeSnap.domainColorsJson).toBe(pre.domainColorsJson);
  expect(activeSnap.surfaceMask).toEqual(pre.surfaceMask);
  expect(activeSnap.overpaintCellCount).toBe(pre.overpaintCellCount);

  // Viewport SurfaceColorKey legend (rendered in viewport overlay, not inside the panel).
  const legend = page.getByTestId('hydrophobicity-legend');
  await expect(legend).toBeVisible();
  await expect(legend).toHaveAttribute('data-scale-id', 'mlp');
  await expect(legend).toHaveAttribute('data-palette', 'lipophilicity');
  await expect(legend).toContainText('MLP (lipophilicity potential)');
  await expect(legend).toContainText('MLP potential');
  await expect(page.getByTestId('hydrophob-legend-min')).toHaveText('-20.0');
  await expect(page.getByTestId('hydrophob-legend-max')).toHaveText('+20.0');
  await expect(page.getByTestId('hydrophobicity-colorbar')).toHaveAttribute('data-min', '-20');
  await expect(page.getByTestId('hydrophobicity-colorbar')).toHaveAttribute('data-max', '20');
  await expect(legend).toContainText('Positive = hydrophobic · Negative = hydrophilic');
  await expect(legend).toContainText('Teal = lipophobic (−)');
  await expect(legend).toContainText('Gold = lipophilic (+)');
  await expect(legend).toContainText('Unmapped / outside grid (neutral grey)');
  await expect(legend).toContainText('Unmapped residues / outside grid: neutral grey');
  await expect(legend).toContainText('Fauchère JL, Pliska V. Eur J Med Chem. 1983;18:369–375.');

  const swatchBg = await page.getByTestId('hydrophob-unmapped-swatch').evaluate(
    (el) => getComputedStyle(el).backgroundColor,
  );
  expect(swatchBg).toBe('rgb(184, 184, 184)');
  const colorbarBg = await page.getByTestId('hydrophobicity-colorbar').evaluate(
    (el) => getComputedStyle(el).backgroundImage,
  );
  expect(colorbarBg).toContain('linear-gradient');

  // Non-uniform WebGL screenshot on dedicated rep: teal (lipophobic) and gold (lipophilic) regions present.
  await page.waitForTimeout(500);
  const mlpPng = await page.locator('#molstudio-viewport').screenshot({
    path: '/tmp/e3-hydrophob-mlp-active.png',
  });
  const mlpPixels = await analyzeBufferViaBrowser(page, mlpPng);
  expect(mlpPixels.distinctBuckets).toBeGreaterThan(80);
  expect(mlpPixels.tealish).toBeGreaterThan(50);
  expect(mlpPixels.goldish).toBeGreaterThan(50);

  // Palette switch via Selector updates theme params and legend swatch without touching domain colors.
  await chooseSelectorOption(page, 'hydrophob-palette', 'Teal–Ivory–Gold (hydrophilic → hydrophobic)');
  await pollUntil(
    () => readSurfaceSnapshot(page),
    (s) =>
      s.surfaceColoring?.paletteId === 'gold-teal' &&
      s.colorThemeParams?.paletteId === 'gold-teal' &&
      s.hydroStatus?.paletteId === 'gold-teal',
  );
  await expect(legend).toHaveAttribute('data-palette', 'gold-teal');

  await chooseSelectorOption(page, 'hydrophob-palette', 'Blue–White–Red (hydrophilic → hydrophobic)');
  await pollUntil(
    () => readSurfaceSnapshot(page),
    (s) =>
      s.surfaceColoring?.paletteId === 'blue-red' &&
      s.colorThemeParams?.paletteId === 'blue-red' &&
      s.hydroStatus?.paletteId === 'blue-red',
  );
  await expect(legend).toHaveAttribute('data-palette', 'blue-red');

  // Adjustable min/max range updates legend ticks and theme params.
  await page.getByTestId('hydrophob-min').fill('-3');
  await page.getByTestId('hydrophob-min').blur();
  await expect
    .poll(async () => (await readSurfaceSnapshot(page)).surfaceColoring?.domain?.[0])
    .toBe(-3);
  await page.getByTestId('hydrophob-max').fill('3');
  await page.getByTestId('hydrophob-max').blur();
  const ranged = await pollUntil(
    () => readSurfaceSnapshot(page),
    (s) =>
      s.surfaceColoring?.domain?.[0] === -3 &&
      s.surfaceColoring?.domain?.[1] === 3 &&
      s.hydroStatus?.range?.[0] === -3 &&
      s.hydroStatus?.range?.[1] === 3 &&
      s.colorThemeParams?.domain?.[0] === -3 &&
      s.colorThemeParams?.domain?.[1] === 3,
  );
  expect(ranged.repOverpaintHexes).toEqual(pre.repOverpaintHexes);
  await expect(page.getByTestId('hydrophob-legend-min')).toHaveText('-3.0');
  await expect(page.getByTestId('hydrophob-legend-max')).toHaveText('+3.0');

  // Switch scale to Kyte–Doolittle: blue-red palette, [-4.5, 4.5] domain and KD ColorTheme on dedicated rep.
  await chooseSelectorOption(page, 'hydrophob-scale', 'Kyte–Doolittle (1982)');
  const kdSnap = await pollUntil(
    () => readSurfaceSnapshot(page),
    (s) =>
      s.surfaceColoring?.scaleId === 'kyte-doolittle-1982' &&
      s.coloringThemeName === 'ms-hydrophobicity-kd' &&
      s.hydroStatus?.scaleId === 'kyte-doolittle-1982' &&
      s.colorThemeParams?.paletteId === 'blue-red' &&
      s.colorThemeParams?.domain?.[0] === -4.5 &&
      s.colorThemeParams?.domain?.[1] === 4.5,
  );
  expect(kdSnap.coloringCellCount).toBe(1);
  expect(kdSnap.coloringSmoothColors).toBe('off');
  expect(kdSnap.domainColorsJson).toBe(pre.domainColorsJson);
  expect(kdSnap.surfaceMask).toEqual(pre.surfaceMask);
  expect(kdSnap.repOverpaintHexes).toEqual(pre.repOverpaintHexes);
  await expect(page.getByTestId('hydrophob-scale')).toContainText('Kyte–Doolittle (1982)');
  await expect(legend).toHaveAttribute('data-scale-id', 'kyte-doolittle-1982');
  await expect(legend).toHaveAttribute('data-palette', 'blue-red');
  await expect(legend).toContainText('Kyte–Doolittle');
  await expect(legend).toContainText('hydropathy index (dimensionless)');
  await expect(page.getByTestId('hydrophob-legend-min')).toHaveText('-4.5');
  await expect(page.getByTestId('hydrophob-legend-max')).toHaveText('+4.5');
  await expect(legend).toContainText('Kyte J, Doolittle RF. J Mol Biol. 1982;157:105–132.');

  await page.waitForTimeout(500);
  const kdPng = await page.locator('#molstudio-viewport').screenshot({
    path: '/tmp/e3-hydrophob-kd-active.png',
  });
  const kdPixels = await analyzeBufferViaBrowser(page, kdPng);
  expect(kdPixels.distinctBuckets).toBeGreaterThan(80);
  expect(kdPixels.blueish).toBeGreaterThan(150);
  expect(kdPixels.reddish).toBeGreaterThan(150);

  // Legend can be toggled off and on via Switch.
  await page.getByTestId('hydrophob-legend-toggle').click();
  await expect(page.getByTestId('hydrophobicity-legend')).toHaveCount(0);
  await expect.poll(async () => (await readSurfaceSnapshot(page)).surfaceColoring?.showLegend).toBe(false);
  await page.getByTestId('hydrophob-legend-toggle').click();
  await expect(page.getByTestId('hydrophobicity-legend')).toBeVisible();
  await expect.poll(async () => (await readSurfaceSnapshot(page)).surfaceColoring?.showLegend).toBe(true);

  // Disable: dedicated rep/comp removed, legend removed, domain mask/colors/overpaint unchanged.
  await page.getByTestId('hydrophob-toggle').click();
  const restoredSnap = await pollUntil(
    () => readSurfaceSnapshot(page),
    (s) =>
      s.surfaceColoring?.kind === 'none' &&
      !s.hydroStatus?.active &&
      !s.coloringRepExists &&
      !s.coloringCompExists,
  );
  expect(restoredSnap.repOverpaintHexes).toEqual(pre.repOverpaintHexes);
  expect(restoredSnap.surfaceMask).toEqual(pre.surfaceMask);
  expect(restoredSnap.domainColorsJson).toBe(pre.domainColorsJson);
  expect(restoredSnap.overpaintCellCount).toBe(pre.overpaintCellCount);
  expect(restoredSnap.repColorThemeName).toBe(pre.repColorThemeName);
  await expect(page.getByTestId('hydrophobicity-legend')).toHaveCount(0);

  const restoredPng = await page.locator('#molstudio-viewport').screenshot({
    path: '/tmp/e3-hydrophob-restored.png',
  });
  const restoredPixels = await analyzeBufferViaBrowser(page, restoredPng);
  expect(restoredPixels.reddish).toBeGreaterThan(150);

  expect(pageErrors).toEqual([]);
});

test('structure atom removal invalidates fingerprint and recomputes hydrophobicity with a single coloring rep and clean disable', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await openApp(page);
  await loadStructure(page, '1hsg.pdb');
  await openHydrophobTool(page);

  await page.getByTestId('hydrophob-toggle').click();
  await pollUntil(
    () => readSurfaceSnapshot(page),
    (s) => s.surfaceColoring?.kind === 'hydrophobicity' && s.coloringRepExists,
  );

  // Switch to Kyte–Doolittle so residue hydropathy values come from the KD spatial index.
  await chooseSelectorOption(page, 'hydrophob-scale', 'Kyte–Doolittle (1982)');
  const before = await pollUntil(
    () => readSurfaceSnapshot(page),
    (s) =>
      s.surfaceColoring?.kind === 'hydrophobicity' &&
      s.surfaceColoring?.scaleId === 'kyte-doolittle-1982' &&
      s.coloringThemeName === 'ms-hydrophobicity-kd' &&
      s.coloringRepExists &&
      Boolean(s.hydroStatus?.active) &&
      s.hydroStatus.objects.length === 1,
  );

  const fpBefore = before.hydroStatus.objects[0].structureFingerprint;
  const mappedBefore = before.hydroStatus.objects[0].mappedResidueCount;
  const overpaintBefore = before.repOverpaintHexes;
  expect(mappedBefore).toBeGreaterThan(10);

  const kdIndexBefore = await page.evaluate(async (objectId) => {
    const m = await import(/* @vite-ignore */ String('/src/graphics/surfaceProperties/hydrophobicity/colorThemes.ts'));
    return m.getHydrophobicityKdIndexInfo(objectId).count;
  }, before.objectId);
  expect(kdIndexBefore).toBeGreaterThan(0);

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
      s.surfaceColoring?.kind === 'hydrophobicity' &&
      s.coloringThemeName === 'ms-hydrophobicity-kd' &&
      s.coloringRepExists &&
      s.coloringCompExists &&
      s.hydroStatus?.active &&
      s.hydroStatus?.objects?.[0]?.structureFingerprint !== fpBefore &&
      s.hydroStatus?.objects?.[0]?.mappedResidueCount < mappedBefore,
  );
  expect(after.coloringCellCount).toBe(1);
  expect(after.coloringSmoothColors).toBe('off');
  expect(after.repOverpaintHexes).toEqual(overpaintBefore);

  // Disable cleanly after structure rebuild: no leftover coloring rep/comp or legend.
  await page.getByTestId('hydrophob-toggle').click();
  await pollUntil(
    () => readSurfaceSnapshot(page),
    (s) => s.surfaceColoring?.kind === 'none' && !s.hydroStatus?.active && !s.coloringRepExists && !s.coloringCompExists,
  );
  await expect(page.getByTestId('hydrophobicity-legend')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});
