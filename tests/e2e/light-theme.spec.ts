import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getState, openApp, runCommand } from './helpers';

interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseRgb(color: string): Rgba | null {
  const match = /^rgba?\(([^)]+)\)$/.exec(color.trim());
  if (!match) return null;
  const parts = match[1]!.split(',').map((part) => Number.parseFloat(part.trim()));
  if (parts.length < 3 || parts.some((value) => Number.isNaN(value))) return null;
  return { r: parts[0]!, g: parts[1]!, b: parts[2]!, a: parts[3] ?? 1 };
}

function expectLightSurface(label: string, color: string): void {
  const rgb = parseRgb(color);
  if (!rgb || rgb.a === 0) return;
  expect(Math.min(rgb.r, rgb.g, rgb.b), `${label} background ${color}`).toBeGreaterThanOrEqual(220);
}

test('light theme is the only theme: color-scheme, default white background, no dark options', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await openApp(page);

  const theme = await page.evaluate(() => {
    const read = (selector: string) => {
      const element = document.querySelector(selector);
      if (!element) return null;
      const style = getComputedStyle(element);
      return { backgroundColor: style.backgroundColor, colorScheme: style.colorScheme };
    };
    return {
      documentColorScheme: getComputedStyle(document.documentElement).colorScheme,
      body: read('body'),
      app: read('.ms-app'),
      header: read('[data-testid="header"]'),
      rail: read('[data-testid="left-rail"]'),
      commandBar: read('[data-testid="command-bar"]'),
      viewport: read('[data-testid="viewport"]'),
    };
  });

  expect(theme.documentColorScheme).toBe('light');
  for (const [label, surface] of [
    ['body', theme.body],
    ['app', theme.app],
    ['header', theme.header],
    ['left-rail', theme.rail],
    ['command-bar', theme.commandBar],
  ] as const) {
    expect(surface, `${label} should exist`).not.toBeNull();
    expectLightSurface(label, surface!.backgroundColor);
  }
  expect(theme.viewport, 'viewport should exist').not.toBeNull();
  expect(theme.viewport!.backgroundColor.replace(/\s/g, '')).toBe('rgb(255,255,255)');

  // Fresh domain defaults to a white background.
  let state = await getState(page);
  expect(state.lighting).toEqual({ preset: 'classic', background: 'white' });

  // Legacy `dark` commands map silently to white; custom hex stays scientific.
  await runCommand(page, 'bg_color "#e2e8f0"');
  await expect.poll(async () => (await getState(page)).lighting.background).toBe('#e2e8f0');
  await runCommand(page, 'bg_color dark');
  await expect.poll(async () => (await getState(page)).lighting.background).toBe('white');
  await runCommand(page, 'bg_color "#d1d5db"');
  await expect.poll(async () => (await getState(page)).lighting.background).toBe('#d1d5db');
  await runCommand(page, 'style background, dark');
  await expect.poll(async () => (await getState(page)).lighting.background).toBe('white');

  // Blank viewport context menu offers White background but no Dark background.
  const canvas = page.locator('#molstudio-viewport canvas').first();
  const canvasBox = await canvas.boundingBox();
  expect(canvasBox, 'viewport canvas should exist').not.toBeNull();
  let blankPoint: { x: number; y: number } | null = null;
  for (let gy = 0.15; gy <= 0.85 && !blankPoint; gy += 0.14) {
    for (let gx = 0.1; gx <= 0.9 && !blankPoint; gx += 0.13) {
      const x = canvasBox!.x + canvasBox!.width * gx;
      const y = canvasBox!.y + canvasBox!.height * gy;
      const onCanvas = await page.evaluate(
        ({ x, y }) => document.elementFromPoint(x, y)?.tagName === 'CANVAS',
        { x, y },
      );
      if (onCanvas) blankPoint = { x, y };
    }
  }
  expect(blankPoint, 'a clickable canvas point should exist').not.toBeNull();
  await page.mouse.click(blankPoint!.x, blankPoint!.y, { button: 'right' });
  const contextMenu = page.getByTestId('context-menu');
  await expect(contextMenu).toBeVisible();
  await expect(contextMenu).toContainText('White background');
  await expect(contextMenu).not.toContainText('Dark background');
  await page.keyboard.press('Escape');
  await expect(contextMenu).toHaveCount(0);

  // Lighting panel: white swatch is pressed, no dark background option.
  await page.locator('[data-rail-tool="lighting"]').click();
  const panelHost = page.getByTestId('tool-panel-host');
  await expect(page.locator('[data-lighting-bg="white"]')).toBeVisible();
  await expect(page.locator('[data-lighting-bg="white"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-lighting-bg="dark"]')).toHaveCount(0);
  await expect(panelHost.getByRole('button', { name: /dark/i })).toHaveCount(0);
  await expect(panelHost).toContainText('Reset to Classic');
  await expect(panelHost).toContainText(/white/i);

  // Capture dialog: only Current scene and White.
  await page.getByRole('button', { name: /^Capture$/ }).click();
  const captureModal = page.getByRole('dialog', { name: 'Capture PNG' });
  await expect(captureModal).toBeVisible();
  const captureOptions = await page
    .locator('#ms-capture-background option')
    .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
  expect(captureOptions).toEqual(['current', 'white']);
  await captureModal.getByRole('button', { name: 'Cancel' }).click();
  await expect(captureModal).toHaveCount(0);

  state = await getState(page);
  expect(state.viewerReady).toBe(true);
  expect(pageErrors).toEqual([]);
});

test('legacy project with dark background opens as white and saves as white', async ({ page }) => {
  test.setTimeout(120_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await openApp(page);

  const legacyPath = path.join(
    os.tmpdir(),
    `molstudio-legacy-dark-${process.pid}-${Date.now()}.molstudio.json`,
  );
  fs.writeFileSync(
    legacyPath,
    JSON.stringify({
      format: 'molstudio-project',
      schemaVersion: 1,
      projectName: 'Legacy dark project',
      lighting: { preset: 'classic', background: 'dark' },
      objects: [],
      selections: [],
      measurements: [],
      results: [],
      overlays: [],
    }),
  );

  try {
    await page.getByRole('button', { name: /^Open/ }).click();
    const chooserPromise = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: 'Open project (.json)…' }).click();
    const chooser = await chooserPromise;
    await chooser.setFiles(legacyPath);

    await expect
      .poll(async () => (await getState(page)).project.name, { timeout: 30_000 })
      .toBe('Legacy dark project');
    const state = await getState(page);
    expect(state.lighting).toEqual({ preset: 'classic', background: 'white' });

    const viewportBg = await page
      .locator('[data-testid="viewport"]')
      .evaluate((element) => getComputedStyle(element).backgroundColor);
    expect(viewportBg.replace(/\s/g, '')).toBe('rgb(255,255,255)');

    const savePromise = page.waitForEvent('download');
    await page.getByRole('button', { name: /^Save$/ }).click();
    const download = await savePromise;
    const saved = JSON.parse(fs.readFileSync((await download.path())!, 'utf8'));
    expect(saved.schemaVersion).toBe(1);
    expect(saved.lighting).toEqual({ preset: 'classic', background: 'white' });
  } finally {
    fs.rmSync(legacyPath, { force: true });
  }

  expect(pageErrors).toEqual([]);
});
