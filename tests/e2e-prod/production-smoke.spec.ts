import { expect, test, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';

/**
 * Production-build smoke suite (vite build + vite preview).
 *
 * Pure DOM + real user interactions only: never import('/src/...') or read
 * internal Zustand stores, because source modules do not exist in dist/.
 */

const fixtureFile = (name: '1hsg.pdb' | '1hsg.cif'): string =>
  fileURLToPath(new URL(`../e2e/fixtures/${name}`, import.meta.url));

function attachErrorCollectors(page: Page): {
  pageErrors: string[];
  consoleErrors: string[];
} {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    const url = message.location()?.url ?? '';
    // index.html declares no favicon; browsers still auto-request /favicon.ico.
    if (new URL(url, 'http://127.0.0.1').pathname === '/favicon.ico') return;
    // Ignore network resource fetch failures from optional external services
    // (e.g. offline TMol provider probes); application errors still surface.
    if (/^Failed to load resource: net::ERR_/i.test(text)) return;
    consoleErrors.push(`${text}${url ? ` (${url})` : ''}`);
  });
  return { pageErrors, consoleErrors };
}

async function openProductionApp(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.getByTestId('command-bar')).toBeVisible();
  await expect(page.getByTestId('viewport')).toBeVisible();
  await expect(page.locator('#molstudio-viewport canvas').first()).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByTestId('outliner-empty')).toBeVisible();
}

/** Run a CLI command through the real command bar DOM and assert it succeeds. */
async function runCommand(page: Page, command: string): Promise<void> {
  const input = page.locator('#ms-cmd-input');
  const errorBanner = page.getByTestId('command-error');
  const dismiss = page.locator('[aria-label="Dismiss command error"]');
  if (await dismiss.isVisible().catch(() => false)) await dismiss.click();

  await input.fill(command);
  await page.keyboard.press('Escape');
  await page.locator('.ms-cmd__btn--run').click();

  await expect
    .poll(
      async () => (await input.inputValue()) === '' || (await errorBanner.count()) > 0,
      { timeout: 60_000 },
    )
    .toBe(true);
  await expect(errorBanner).toHaveCount(0);
}

test('production bundle boots cleanly with core shell regions and WebGL canvas', async ({ page }) => {
  const { pageErrors, consoleErrors } = attachErrorCollectors(page);

  await openProductionApp(page);

  await expect(page.getByTestId('right-panel')).toBeVisible();
  await expect(page.getByTestId('sequence-bar')).toBeVisible();
  await expect(page.getByTestId('sequence-bar')).toContainText('No structure loaded');
  await expect(page.locator('#ms-cmd-input')).toBeVisible();

  const canvasBox = await page.locator('#molstudio-viewport canvas').first().boundingBox();
  expect(canvasBox).not.toBeNull();
  expect(canvasBox!.width).toBeGreaterThan(100);
  expect(canvasBox!.height).toBeGreaterThan(100);

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('loads PDB via header file input, runs selection/representation commands and palette flows', async ({
  page,
}) => {
  const { pageErrors, consoleErrors } = attachErrorCollectors(page);

  await openProductionApp(page);
  await page.locator('header input[type="file"]').first().setInputFiles(fixtureFile('1hsg.pdb'));

  const objectRows = page.locator('[data-testid="outliner-row"][data-row-kind="object"]');
  await expect(objectRows).toHaveCount(1, { timeout: 30_000 });
  await expect(page.getByTestId('outliner-empty')).toHaveCount(0);
  await expect(page.locator('.ms-seq__row').first()).toBeVisible();

  // Selection command updates the sequence bar selection pill and (sele) outliner row.
  await runCommand(page, 'select resn MK1');
  await expect(page.locator('.ms-seq__selection')).toContainText('1 res · 45 atoms');
  await expect(page.locator('[data-testid="outliner-row"][data-row-id="sele"]')).toBeVisible();

  // Named selection + representation commands run through the command pipeline.
  await runCommand(page, 'select ligand, resn MK1');
  await expect(
    page.locator('[data-testid="outliner-row"][data-row-kind="named-selection"]', {
      hasText: '(ligand)',
    }),
  ).toBeVisible();
  await runCommand(page, 'show sticks, ligand');
  await runCommand(page, 'color yellow, ligand');

  // Properties summary reports real loaded atom counts (1hsg = 1686 atoms).
  await page.getByTestId('properties-toggle').click();
  await expect(page.locator('#ms-properties-list')).toContainText(/1,?686/);

  // Command palette: open with real keyboard shortcut, close, then open via header button.
  await page.locator('#ms-cmd-input').blur();
  await page.keyboard.press('Control+k');
  let palette = page.getByTestId('command-palette');
  await expect(palette).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(palette).toHaveCount(0);

  await page.getByRole('button', { name: 'Search structures, tools and commands' }).click();
  palette = page.getByTestId('command-palette');
  await expect(palette).toBeVisible();
  await palette.getByRole('combobox', { name: 'Search MolStudio' }).fill('Graphics');
  await palette.getByRole('option', { name: /^Graphics\b/ }).first().click();
  await expect(palette).toHaveCount(0);

  await expect(page.getByTestId('tool-panel-host')).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Graphics panel' })).toBeVisible();
  const flatPreset = page.locator('[data-lighting-preset="flat"]');
  await expect(flatPreset).toBeVisible();
  await flatPreset.click();
  await expect(flatPreset).toHaveAttribute('aria-checked', 'true');

  const canvasShot = await page.locator('#molstudio-viewport canvas').first().screenshot();
  expect(canvasShot.length).toBeGreaterThan(1000);

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('loads mmCIF via Open menu file chooser and toggles visibility from outliner', async ({ page }) => {
  const { pageErrors, consoleErrors } = attachErrorCollectors(page);

  await openProductionApp(page);

  await page.getByRole('button', { name: /^Open/ }).click();
  const chooserPromise = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: 'Open structure…' }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles(fixtureFile('1hsg.cif'));

  const objectRows = page.locator('[data-testid="outliner-row"][data-row-kind="object"]');
  await expect(objectRows).toHaveCount(1, { timeout: 30_000 });
  await expect(page.locator('.ms-seq__row').first()).toBeVisible();

  // Outliner eye toggle reflects and drives real representation visibility.
  const visibilityButton = objectRows.first().locator('button.ms-outliner__eye').first();
  await expect(visibilityButton).toHaveAttribute('aria-pressed', 'true');
  await visibilityButton.click();
  await expect(visibilityButton).toHaveAttribute('aria-pressed', 'false');
  await visibilityButton.click();
  await expect(visibilityButton).toHaveAttribute('aria-pressed', 'true');

  // A second file loaded via header input creates a second outliner object row.
  await page.locator('header input[type="file"]').first().setInputFiles(fixtureFile('1hsg.pdb'));
  await expect(objectRows).toHaveCount(2, { timeout: 30_000 });

  await runCommand(page, 'hide everything');
  await runCommand(page, 'show cartoon, polymer');
  await expect(page.locator('#molstudio-viewport canvas').first()).toBeVisible();

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
