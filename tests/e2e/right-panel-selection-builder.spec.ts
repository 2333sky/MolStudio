import { expect, test } from '@playwright/test';
import {
  SCRIPT_13_1,
  getState,
  loadStructure,
  openApp,
  runCommand,
  runScript,
} from './helpers';

test.describe('stage 3 right panel outliner', () => {
  test('outliner lists only all, object rows, (sele) and named selections', async ({ page }) => {
    await openApp(page);

    // Empty state: all row stays, empty copy appears, letters are disabled.
    const allRow = page.locator('[data-testid="outliner-row"][data-row-id="all"]');
    await expect(allRow).toBeVisible();
    await expect(page.getByTestId('outliner-empty')).toHaveText(
      'No structures loaded. Open a file or fetch a PDB ID to start.',
    );
    const allAction = allRow.locator('button[aria-label="Action for all"]');
    await expect(allAction).toBeDisabled();
    await expect(allAction).toHaveAttribute('title', 'Load a structure first');

    await loadStructure(page);
    await runScript(page, SCRIPT_13_1);
    // Named `select` leaves (sele) untouched; select the pocket explicitly.
    await runCommand(page, 'select pocket');

    const state = await getState(page);
    const kinds = [...new Set(state.outliner.map((row) => row.kind))].sort();
    expect(kinds).toEqual(['all', 'named-selection', 'object', 'selection']);
    expect(state.outliner.some((row) => row.label === 'Chain A' || row.label === 'MK1')).toBe(false);
    expect(state.outliner.find((row) => row.kind === 'object')?.label).toBe('1hsg');

    const rows = page.locator('[data-testid="outliner-row"]');
    await expect(rows).toHaveCount(state.outliner.length);
    await expect(page.locator('[data-testid="outliner-row"][data-row-kind="chain"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="outliner-row"][data-row-kind="object"]')).toHaveCount(1);
    await expect(page.locator('[data-testid="outliner-row"][data-row-id="sele"]')).toHaveClass(
      /is-selected/,
    );
    await expect(page.locator('[data-testid="outliner-row"][data-row-kind="all"]')).not.toHaveClass(
      /is-selected/,
    );

    // C button carries the color dot inside it; no standalone dot remains.
    const objectRow = page.locator('[data-testid="outliner-row"][data-row-id="obj:1hsg"]');
    await expect(objectRow.locator('.ms-outliner__letter--color .ms-outliner__dot')).toHaveCount(1);
    await expect(objectRow.locator('> .ms-outliner__dot')).toHaveCount(0);

    // Results section starts expanded and can be collapsed from its toggle.
    const resultsToggle = page.getByTestId('results-toggle');
    const resultsBody = page.locator('#ms-results-body');
    await expect(resultsToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(resultsBody).toBeVisible();
    await resultsToggle.click();
    await expect(resultsToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(resultsBody).toBeHidden();
    await resultsToggle.click();
    await expect(resultsBody).toBeVisible();

    // Properties lives outside the scrolling body and stays pinned to the panel bottom.
    const panel = page.getByTestId('right-panel');
    const properties = page.getByTestId('right-properties');
    await expect(properties).toBeVisible();
    await expect(panel.locator('.ms-right__body').getByTestId('right-properties')).toHaveCount(0);
    const panelBox = (await panel.boundingBox())!;
    const propsBox = (await properties.boundingBox())!;
    expect(Math.abs(propsBox.y + propsBox.height - (panelBox.y + panelBox.height))).toBeLessThanOrEqual(2);

    const propertiesToggle = page.getByTestId('properties-toggle');
    await expect(propertiesToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#ms-properties-list')).toHaveCount(0);
    await propertiesToggle.click();
    await expect(propertiesToggle).toHaveAttribute('aria-expanded', 'true');
    const propertiesList = page.locator('#ms-properties-list');
    await expect(propertiesList).toBeVisible();
    await expect(propertiesList).toContainText('Objects');
    await expect(propertiesList).toContainText('Named selections');

    // Right-clicking a non-all row opens the A actions popover.
    await objectRow.click({ button: 'right' });
    const actions = page.getByRole('dialog', { name: 'Actions for 1hsg' });
    await expect(actions).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(actions).toBeHidden();
  });
});

test.describe('stage 3 responsive touch layout', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('390px: touch targets, outliner rows and chain chips fit without overflow', async ({ page }) => {
    await openApp(page);
    await loadStructure(page);

    // Selecting a chain lights the chain chip; touch height is at least 40px.
    const seqBar = page.getByTestId('sequence-bar');
    const chainB = seqBar.locator('.ms-seq__chain').filter({ hasText: /^B$/ });
    await chainB.click();
    await expect(chainB).toHaveAttribute('aria-pressed', 'true');
    const chipBox = (await chainB.boundingBox())!;
    expect(chipBox.height).toBeGreaterThanOrEqual(40);
    expect(chipBox.width).toBeGreaterThanOrEqual(40);

    // The right panel starts collapsed at narrow widths; open it to inspect rows.
    await page.getByRole('button', { name: 'Expand Objects & overlays panel' }).click();
    await expect(page.getByTestId('right-panel')).toBeVisible();
    await expect(page.getByTestId('sele-count')).toHaveText(/\d+ res · \d+ atoms/);

    // Touch letter targets are 40×40 and wrap onto their own row.
    const objectRow = page.locator('[data-testid="outliner-row"][data-row-id="obj:1hsg"]');
    const letterBox = (await objectRow.locator('.ms-outliner__letter').first().boundingBox())!;
    expect(letterBox.width).toBeGreaterThanOrEqual(40);
    expect(letterBox.height).toBeGreaterThanOrEqual(40);
    const labelBox = (await objectRow.locator('.ms-outliner__label').boundingBox())!;
    expect(letterBox.y).toBeGreaterThanOrEqual(labelBox.y + labelBox.height - 1);
    await page.getByRole('button', { name: 'Collapse Objects & overlays panel' }).click();

    // The expanded panel and its remaining controls stay inside the 390px viewport.
    await page.getByRole('button', { name: 'Expand Objects & overlays panel' }).click();
    await expect(page.getByTestId('right-panel')).toBeVisible();
    const panelBox = (await page.getByTestId('right-panel').boundingBox())!;
    expect(panelBox.x).toBeGreaterThanOrEqual(0);
    expect(panelBox.x + panelBox.width).toBeLessThanOrEqual(391);

    const eyeBox = (await objectRow.locator('.ms-outliner__eye').boundingBox())!;
    expect(eyeBox.width).toBeGreaterThanOrEqual(40);
    expect(eyeBox.height).toBeGreaterThanOrEqual(40);

    const resultsBox = (await page.getByTestId('results-toggle').boundingBox())!;
    expect(resultsBox.height).toBeGreaterThanOrEqual(40);
    expect(resultsBox.x).toBeGreaterThanOrEqual(0);
    expect(resultsBox.x + resultsBox.width).toBeLessThanOrEqual(391);

    const propertiesBox = (await page.getByTestId('properties-toggle').boundingBox())!;
    expect(propertiesBox.height).toBeGreaterThanOrEqual(40);
    expect(propertiesBox.x).toBeGreaterThanOrEqual(0);
    expect(propertiesBox.x + propertiesBox.width).toBeLessThanOrEqual(391);
  });
});
