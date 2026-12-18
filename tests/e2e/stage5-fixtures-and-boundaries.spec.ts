import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import { getState, loadStructure, openApp, openPanel, runCommand } from './helpers';

const selectionFixture = (name: string): string =>
  new URL(`../fixtures/selection/${name}`, import.meta.url).pathname;

async function loadSelectionFixture(
  page: import('@playwright/test').Page,
  name: string,
  expectedAtoms: number,
  expectedId: string,
) {
  const before = (await getState(page)).objects.length;
  await page.locator('header input[type="file"]').first().setInputFiles(selectionFixture(name));
  await expect
    .poll(async () => (await getState(page)).objects.length, { timeout: 60_000 })
    .toBe(before + 1);
  const state = await getState(page);
  expect(state.objects.at(-1)).toMatchObject({ id: expectedId, atomCount: expectedAtoms });
}

test('loads 1UBQ, 4HHB, alt_ins and multimodel fixtures through the real browser loader', async ({ page }) => {
  test.setTimeout(180_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await openApp(page);

  await loadSelectionFixture(page, '1ubq.pdb', 660, '1ubq');
  await expect(page.locator('#molstudio-viewport canvas').first()).toBeVisible();
  await runCommand(page, 'select ca, name CA');
  await runCommand(page, 'select ca');
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(76);
  await runCommand(page, 'select slash, /1ubq/A/1/CA');
  await runCommand(page, 'select slash');
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(1);
  await runCommand(page, 'delete 1ubq');
  await expect.poll(async () => (await getState(page)).objects.length).toBe(0);

  await loadSelectionFixture(page, '4hhb.pdb', 4779, '4hhb');
  let state = await getState(page);
  expect(state.objects[0]?.chains).toEqual(expect.arrayContaining(['A', 'B', 'C', 'D']));
  await runCommand(page, 'select heme, resn HEM');
  await runCommand(page, 'select heme');
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(172);
  await expect(page.locator('#molstudio-viewport canvas').first()).toBeVisible();
  await runCommand(page, 'delete 4hhb');
  await expect.poll(async () => (await getState(page)).objects.length).toBe(0);

  await loadSelectionFixture(page, 'alt_ins.pdb', 5, 'altins');
  await runCommand(page, 'select alt_a, alt A');
  await runCommand(page, 'select alt_a');
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(1);
  await runCommand(page, 'select ins, resi 2A');
  await runCommand(page, 'select ins');
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(2);
  await runCommand(page, 'select glyc_ca, /altins/A/2A/CA');
  await runCommand(page, 'select glyc_ca');
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(1);
  await runCommand(page, 'delete altins');
  await expect.poll(async () => (await getState(page)).objects.length).toBe(0);

  await loadSelectionFixture(page, 'multimodel.pdb', 1, 'multimodel');
  await page.getByTestId('drawer-tab-console').click();
  await expect(page.getByTestId('console-list')).toContainText(/Multi-model file: only the first model is loaded/);
  state = await getState(page);
  expect(state.objects[0]).toMatchObject({ id: 'multimodel', atomCount: 1 });
  expect(pageErrors).toEqual([]);
});

test('browser project reopen marks analysis results stale after coordinate edits (T19)', async ({ page }) => {
  test.setTimeout(180_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await openApp(page);
  await loadStructure(page, '1hsg.pdb');
  await runCommand(page, 'select ligand, resn MK1');
  await openPanel(page, 'pocket');
  await page.getByRole('button', { name: 'Find pocket' }).click();
  await expect
    .poll(async () => (await getState(page)).results.find((r) => r.title === 'Binding pocket'))
    .toMatchObject({ status: 'ready', rows: 33 });

  const savePromise = page.waitForEvent('download');
  await page.getByRole('button', { name: /^Save$/ }).click();
  const savedPath = await (await savePromise).path();
  expect(savedPath).toBeTruthy();
  const project = JSON.parse(fs.readFileSync(savedPath!, 'utf8'));
  const target = project.objects.find((object: { id: string }) => object.id === '1hsg');
  expect(target).toBeDefined();
  const lines = String(target.sourceText).split(/\r?\n/);
  let changed = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.startsWith('ATOM') && !line.startsWith('HETATM')) continue;
    if (line.slice(21, 22) !== 'A' || line.slice(22, 26).trim() !== '1') continue;
    const x = Number(line.slice(30, 38)) + 1.5;
    lines[i] = line.slice(0, 30) + x.toFixed(3).padStart(8) + line.slice(38);
    changed += 1;
  }
  expect(changed).toBeGreaterThan(0);
  target.sourceText = lines.join('\n');

  await page.getByRole('button', { name: /^Open/ }).click();
  page.once('dialog', async (dialog) => {
    await dialog.accept();
  });
  await page.getByRole('menuitem', { name: 'New project' }).click();
  await expect.poll(async () => (await getState(page)).objects.length, { timeout: 30_000 }).toBe(0);

  await page.locator('header input[type="file"]').nth(1).setInputFiles({
    name: 'coordinate-edit.molstudio.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(project)),
  });
  await expect.poll(async () => (await getState(page)).objects[0]?.id, { timeout: 60_000 }).toBe('1hsg');
  const state = await getState(page);
  const result = state.results.find((r) => r.title === 'Binding pocket');
  expect(result).toMatchObject({ status: 'stale' });
  await page.getByTestId('drawer-tab-results').click();
  const resultsPanel = page.getByTestId('results-panel');
  await expect(resultsPanel).toContainText('Stale');
  await expect(resultsPanel).toContainText('Structure or selection changed after this analysis ran. Re-run the tool to refresh.');
  expect(pageErrors).toEqual([]);
});
