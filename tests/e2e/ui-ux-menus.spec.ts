import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { fixturePath, getState, loadStructure, openApp, runCommand } from './helpers';

test('sequence visibility toggle and S/H/L menu contents follow current shown state', async ({ page }) => {
  test.setTimeout(120_000);
  await openApp(page);
  await loadStructure(page);

  const sequenceBar = page.getByTestId('sequence-bar');
  const sequenceRailBtn = page.locator('[data-rail-tool="sequence"]');
  await expect(sequenceBar).toBeVisible();

  await sequenceRailBtn.click();
  await expect(sequenceBar).toHaveCount(0);

  await sequenceRailBtn.click();
  await expect(sequenceBar).toBeVisible();

  // S: representation rows are checkboxes reflecting shown reps; Everything is an action.
  // Classified defaults show cartoon on polymer and sticks on the organic ligand.
  await page.locator('button[aria-label="Show representation for 1hsg"]').click();
  const sMenu = page.getByRole('menu', { name: 'Show representation for 1hsg' });
  await expect(sMenu).toBeVisible();
  await expect(sMenu.getByRole('menuitemcheckbox', { name: /^Cartoon/ })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(sMenu.getByRole('menuitemcheckbox', { name: /^Sticks/ })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(sMenu.getByRole('menuitem', { name: 'Everything', exact: true })).toBeVisible();
  await expect(sMenu.getByRole('menuitemcheckbox', { name: 'Everything' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(sMenu).toHaveCount(0);

  // H lists currently shown representations, so both Cartoon and Sticks appear here.
  await page.locator('button[aria-label="Hide for 1hsg"]').click();
  const hMenu = page.getByRole('menu', { name: 'Hide for 1hsg' });
  await expect(hMenu).toBeVisible();
  await expect(hMenu.getByRole('menuitem', { name: 'Hide everything', exact: true })).toBeVisible();
  await expect(hMenu.getByRole('menuitem', { name: 'Clear labels', exact: true })).toBeVisible();
  await expect(hMenu.getByRole('menuitem', { name: /^Cartoon/ })).toBeVisible();
  await expect(hMenu.getByRole('menuitem', { name: /^Sticks/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(hMenu).toHaveCount(0);

  // After hiding sticks, both menus follow the new shown state.
  await runCommand(page, 'hide sticks');
  await expect
    .poll(
      async () =>
        (await getState(page)).outliner.find((row) => row.id === 'obj:1hsg')?.activeReps ?? [],
    )
    .not.toContain('sticks');
  await page.locator('button[aria-label="Show representation for 1hsg"]').click();
  await expect(sMenu).toBeVisible();
  await expect(sMenu.getByRole('menuitemcheckbox', { name: /^Cartoon/ })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(sMenu.getByRole('menuitemcheckbox', { name: /^Sticks/ })).toHaveAttribute(
    'aria-checked',
    'false',
  );
  await page.keyboard.press('Escape');
  await expect(sMenu).toHaveCount(0);

  await page.locator('button[aria-label="Hide for 1hsg"]').click();
  await expect(hMenu).toBeVisible();
  await expect(hMenu.getByRole('menuitem', { name: /^Cartoon/ })).toBeVisible();
  await expect(hMenu.getByRole('menuitem', { name: /^Sticks/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(hMenu).toHaveCount(0);

  // L: chain label entry appears once, with no duplicate Chain identifier row.
  await page.locator('button[aria-label="Label for 1hsg"]').click();
  const lMenu = page.getByRole('menu', { name: 'Label for 1hsg' });
  await expect(lMenu).toBeVisible();
  await expect(lMenu.getByRole('menuitem', { name: 'Chains', exact: true })).toBeVisible();
  await expect(lMenu.getByRole('menuitem', { name: 'Chain identifier' })).toHaveCount(0);
});

test('object Delete uses confirm modal and Open example chips fetch immediately', async ({ page }) => {
  test.setTimeout(120_000);
  const cifBody = readFileSync(fixturePath('1hsg.cif'), 'utf8');
  const requestedUrls: string[] = [];
  await page.route('https://files.rcsb.org/download/1UBQ.*', async (route) => {
    requestedUrls.push(route.request().url());
    await route.fulfill({ status: 200, contentType: 'chemical/x-mmcif', body: cifBody });
  });

  await openApp(page);
  await loadStructure(page);

  const objectRows = page.locator('[data-testid="outliner-row"][data-row-id="obj:1hsg"]');
  await objectRows.locator('button[aria-label="Action for 1hsg"]').click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();

  const deleteDialog = page.getByRole('dialog', { name: 'Delete 1hsg' });
  await expect(deleteDialog).toBeVisible();
  await expect(deleteDialog).toContainText('Remove 1hsg and its representations?');
  expect((await getState(page)).objects).toHaveLength(1);

  await deleteDialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(deleteDialog).toHaveCount(0);
  expect((await getState(page)).objects).toHaveLength(1);

  await objectRows.locator('button[aria-label="Action for 1hsg"]').click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await deleteDialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(deleteDialog).toHaveCount(0);
  await expect.poll(async () => (await getState(page)).objects.length).toBe(0);

  // Example chip fetches directly (no extra Fetch click needed) and closes Open.
  await page.getByRole('button', { name: /^Open/ }).click();
  const openPopover = page.getByRole('dialog', { name: 'Open structure or project' });
  await expect(openPopover).toBeVisible();
  await openPopover.getByRole('button', { name: '1ubq', exact: true }).click();

  await expect(openPopover).toHaveCount(0);
  await expect
    .poll(async () => (await getState(page)).objects.map((o) => o.name), { timeout: 30_000 })
    .toEqual(['1ubq']);
  expect(requestedUrls.some((url) => url.includes('/1UBQ.'))).toBe(true);
});
