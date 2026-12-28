import { expect, test, type Page } from '@playwright/test';
import { getState, loadStructure, openApp, openPanel, runCommand } from './helpers';

const CHIMERAX = [
  { id: 'chimerax-simple', name: 'Simple', ambient: 0.36, ao: false, shadow: false },
  { id: 'chimerax-single-shadow', name: 'Single Shadow', ambient: 0.65, ao: false, shadow: true },
  { id: 'chimerax-soft', name: 'Soft', ambient: 1.15, ao: true, shadow: false },
  { id: 'chimerax-full', name: 'Full', ambient: 0.95, ao: true, shadow: true },
  { id: 'chimerax-flat', name: 'Flat', ambient: 1.1, ao: false, shadow: false },
] as const;

async function applyChimerax(page: Page, id: string) {
  await page.locator(`[data-chimerax-preset="${id}"]`).click();
  await expect.poll(async () => (await getState(page)).graphics?.preset?.id).toBe(id);
}

test('Lighting panel presents ChimeraX presets first and keeps legacy presets separate', async ({ page }) => {
  await openApp(page);
  await openPanel(page, 'lighting');

  const list = page.getByTestId('chimerax-preset-list');
  await expect(list.getByRole('radio')).toHaveCount(5);
  await expect(list.locator('[data-lighting-preset]')).toHaveCount(0);
  for (const preset of CHIMERAX) {
    const option = list.getByRole('radio', { name: new RegExp(`^${preset.name} ChimeraX`) });
    await expect(option).toBeVisible();
    await expect(option).toContainText('approximate');
  }
  await expect(list.getByRole('radio', { name: /^Simple ChimeraX/ })).toHaveAttribute('aria-checked', 'false');

  const legacy = page.getByTestId('legacy-preset-section');
  await expect(legacy).toHaveAttribute('open', '');
  await expect(legacy.locator('[data-lighting-preset]')).toHaveCount(5);
  await expect(legacy.locator('[data-chimerax-preset]')).toHaveCount(0);

  // Contracted touch targets (switch >= 40x40 px).
  const switchBox = await page.getByTestId('silhouette-toggle').boundingBox();
  expect(switchBox).not.toBeNull();
  expect(switchBox!.width).toBeGreaterThanOrEqual(40);
  expect(switchBox!.height).toBeGreaterThanOrEqual(40);
});

test('Applying each ChimeraX preset updates graphics and canvas3d without immer/console errors', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    const text = msg.text();
    if (msg.type() === 'error' || /immer/i.test(text)) errors.push(`${msg.type()}: ${text}`);
  });

  await openApp(page);
  await openPanel(page, 'lighting');

  for (const preset of CHIMERAX) {
    await applyChimerax(page, preset.id);
    const state = await getState(page);
    const g = state.graphics!;
    expect(g.lighting.ambientIntensity).toBeCloseTo(preset.ambient, 5);
    expect(g.effects.ambientOcclusion.enabled).toBe(preset.ao);
    expect(g.effects.shadow.enabled).toBe(preset.shadow);
    expect(g.version).toBe(1);
    expect(JSON.stringify(g)).not.toContain('interiorDarkening');
    await expect(page.locator('.ms-gfx-root')).toHaveAttribute('data-active-preset', preset.id);
    await expect(page.locator('.ms-gfx-root')).toHaveAttribute('data-preset-modified', 'false');
  }

  // Flat uses higher ambient than Simple and AO/shadow-free Simple vs Full are distinct.
  const full = CHIMERAX.find((p) => p.id === 'chimerax-full')!;
  const simple = CHIMERAX.find((p) => p.id === 'chimerax-simple')!;
  expect(full.ambient).toBeGreaterThan(simple.ambient);

  // Verify live Mol* canvas3d props actually received Full's AO + shadow passes.
  await applyChimerax(page, 'chimerax-full');
  const canvasProps = await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
    return (mod.session as any).viewer?.plugin?.canvas3d?.props ?? null;
  });
  expect(canvasProps).not.toBeNull();
  expect(canvasProps.postprocessing.occlusion.name).toBe('on');
  expect(canvasProps.postprocessing.shadow.name).toBe('on');
  expect(canvasProps.postprocessing.outline.name).toBe('off');
  expect(canvasProps.renderer.ambientIntensity).toBeCloseTo(0.95, 5);

  // Fine lighting tweak marks the owned preset as Modified.
  await applyChimerax(page, 'chimerax-simple');
  await page.getByTestId('gfx-ambient-intensity').focus();
  await page.keyboard.press('ArrowRight');
  // Native range input snaps 0.36 to the 0.05 step grid (0.40).
  await expect.poll(async () => (await getState(page)).graphics?.lighting.ambientIntensity).toBeCloseTo(0.4, 5);
  await expect(page.locator('.ms-gfx-root')).toHaveAttribute('data-preset-modified', 'true');

  expect(errors).toEqual([]);
});

test('Silhouette is independent across ChimeraX presets and legacy IDs still work', async ({ page }) => {
  await openApp(page);
  await openPanel(page, 'lighting');

  const silhouette = page.getByTestId('silhouette-toggle');
  await silhouette.click();
  await expect.poll(async () => (await getState(page)).graphics?.effects.outline.enabled).toBe(true);

  // Flat upstream enables silhouettes, but MolStudio leaves the independent toggle untouched.
  await applyChimerax(page, 'chimerax-flat');
  expect((await getState(page)).graphics?.effects.outline.enabled).toBe(true);

  await silhouette.click();
  await expect.poll(async () => (await getState(page)).graphics?.effects.outline.enabled).toBe(false);
  await applyChimerax(page, 'chimerax-soft');
  expect((await getState(page)).graphics?.effects.outline.enabled).toBe(false);

  // Legacy outline ID still turns outline on; a subsequent ChimeraX preset does not clear it.
  await page.locator('[data-lighting-preset="outline"]').click();
  await expect.poll(async () => (await getState(page)).graphics?.effects.outline.enabled).toBe(true);
  expect((await getState(page)).lighting.preset).toBe('outline');
  await applyChimerax(page, 'chimerax-simple');
  expect((await getState(page)).graphics?.effects.outline.enabled).toBe(true);

  // PyMOL command compatibility still accepts legacy lighting preset names.
  await runCommand(page, 'style lighting, classic');
  await expect.poll(async () => (await getState(page)).lighting.preset).toBe('classic');
});

test('Custom background hex and orthoscopic camera survive preset switches', async ({ page }) => {
  await openApp(page);
  await openPanel(page, 'lighting');

  await page.fill('#lighting-hex', '#101418');
  await page.locator('#lighting-hex').press('Enter');
  await expect.poll(async () => (await getState(page)).lighting.background).toBe('#101418');

  await runCommand(page, 'set orthoscopic, on');
  await expect.poll(async () => (await getState(page)).cameraMode).toBe('orthographic');
  // Command run Escape dismisses the open floating tool panel; reopen it.
  await openPanel(page, 'lighting');

  for (const preset of CHIMERAX) {
    await applyChimerax(page, preset.id);
    const state = await getState(page);
    expect(state.lighting.background).toBe('#101418');
    expect(state.graphics?.background.color).toBe('#101418');
    expect(state.cameraMode).toBe('orthographic');
    expect(state.graphics?.camera.projection).toBe('orthographic');
  }
});

test('Scene capture and recall round-trip GraphicsSettingsV1 in the browser', async ({ page }) => {
  await openApp(page);
  await loadStructure(page);
  await openPanel(page, 'lighting');

  await applyChimerax(page, 'chimerax-full');
  await page.getByTestId('silhouette-toggle').click();
  await expect.poll(async () => (await getState(page)).graphics?.effects.outline.enabled).toBe(true);
  await page.fill('#lighting-hex', '#203040');
  await page.locator('#lighting-hex').press('Enter');
  await expect.poll(async () => (await getState(page)).lighting.background).toBe('#203040');

  const capturedGraphics = (await getState(page)).graphics!;
  await openPanel(page, 'scenes');
  await page.fill('#scene-name', 'gfx scene');
  await page.getByRole('button', { name: 'Capture current view' }).click();
  await expect.poll(async () => (await getState(page)).scenes.length).toBe(1);

  await openPanel(page, 'lighting');
  await applyChimerax(page, 'chimerax-flat');
  await page.getByTestId('silhouette-toggle').click();
  await expect.poll(async () => (await getState(page)).graphics?.effects.outline.enabled).toBe(false);
  expect((await getState(page)).graphics?.lighting.ambientIntensity).not.toBeCloseTo(capturedGraphics.lighting.ambientIntensity, 3);

  await openPanel(page, 'scenes');
  await page.getByRole('button', { name: 'Recall', exact: true }).first().click();
  await expect.poll(async () => (await getState(page)).graphics?.preset?.id).toBe('chimerax-full');
  const restored = (await getState(page)).graphics!;
  expect(restored).toEqual(capturedGraphics);
  expect((await getState(page)).lighting.background).toBe('#203040');
});
