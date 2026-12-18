import { expect, test } from '@playwright/test';
import {
  SCRIPT_13_1,
  getState,
  loadStructure,
  openApp,
  openPanel,
  runCommand,
  runScript,
} from './helpers';

const builder = (page: import('@playwright/test').Page) =>
  page.getByTestId('selection-builder');

test.describe('stage 3 right panel and selection builder', () => {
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

    // Active overlays starts expanded and can be collapsed from its toggle.
    const overlaysToggle = page.getByTestId('overlays-toggle');
    const overlaysList = page.locator('#ms-overlays-list');
    await expect(overlaysToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(overlaysList).toBeVisible();
    await overlaysToggle.click();
    await expect(overlaysToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(overlaysList).toBeHidden();
    await overlaysToggle.click();
    await expect(overlaysList).toBeVisible();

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

  test('selection builder preview matches HUD, outliner, sequence and chain chips', async ({ page }) => {
    await openApp(page);
    await loadStructure(page);
    await openPanel(page, 'pick');

    const builderRoot = builder(page);
    await expect(builderRoot).toBeVisible();

    // Empty state.
    const preview = page.getByTestId('builder-preview');
    const apply = page.getByTestId('builder-apply');
    const save = page.getByTestId('builder-save');
    await expect(preview).toContainText('Preview');
    await expect(builderRoot).toContainText('Add at least one condition to preview.');
    await expect(page.getByTestId('builder-expression')).toHaveText('—');
    await expect(apply).toBeDisabled();
    await expect(save).toBeDisabled();

    // Fill a clause and wait for the debounced preview.
    const clause0 = page.getByTestId('builder-clause-0');
    await clause0.locator('[data-builder-field="resn"]').fill('MK1');
    await expect(preview).toContainText('1 res · 45 atoms');
    await expect(page.getByTestId('builder-expression')).toContainText('resn "MK1"');
    await expect(apply).toBeEnabled();
    await expect(save).toBeEnabled();

    // Apply produces one undoable change and syncs HUD, outliner, sequence and chain chips.
    await apply.click();
    await expect.poll(async () => (await getState(page)).selection).toEqual({
      atomCount: 45,
      residueCount: 1,
    });
    const hud = page.getByTestId('selection-hud');
    await expect(hud).toBeVisible();
    await expect(hud).toContainText('1 res');
    await expect(hud).toContainText('45 atoms');
    await expect(hud.locator('.ms-hud__live')).toHaveText('Selection: 1 residues, 45 atoms.');

    const outlinerSelection = page.locator('[data-testid="outliner-row"][data-row-id="sele"]');
    await expect(outlinerSelection).toHaveClass(/is-selected/);
    await expect(outlinerSelection).toContainText('(sele)');

    const seqBar = page.getByTestId('sequence-bar');
    await expect(seqBar.locator('.ms-seq__selection')).toContainText('(sele) 1 res · 45 atoms');
    const chainB = seqBar.locator('.ms-seq__chain').filter({ hasText: /^B$/ });
    const chainA = seqBar.locator('.ms-seq__chain').filter({ hasText: /^A$/ });
    await expect(chainB).toHaveAttribute('aria-pressed', 'true');
    await expect(chainB).toHaveAttribute(
      'title',
      /^Chain B · \d+\/\d+ atoms selected — click to replace selection with this chain$/,
    );
    await expect(chainA).toHaveAttribute('aria-pressed', 'false');
    await expect(chainA).toHaveAttribute('title', /^Chain A · \d+ atoms — click to select this chain$/);

    // One undo reverts the whole apply.
    await page.getByRole('button', { name: 'Undo' }).click();
    await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(0);
    await expect(hud).toBeHidden();
    await expect(page.locator('[data-testid="outliner-row"][data-row-id="sele"]')).toHaveCount(0);
    await expect(chainB).toHaveAttribute('aria-pressed', 'false');
    await expect(seqBar.locator('.ms-seq__selection')).toHaveCount(0);

    // Undo is an outside click, so the pinned builder panel closes (§4.2) and
    // reopens with a fresh draft. Clearing from the HUD by keyboard keeps it
    // open so the filled clauses and preview survive the selection change.
    await expect(page.getByTestId('tool-panel-host')).toBeHidden();
    await openPanel(page, 'pick');
    await expect(builder(page)).toBeVisible();
    await page.getByTestId('builder-clause-0').locator('[data-builder-field="resn"]').fill('MK1');
    await expect(preview).toContainText('1 res · 45 atoms');
    await apply.click();
    await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(45);
    await page.locator('[data-hud-clear]').focus();
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(0);
    await expect(hud).toBeHidden();
    await expect(page.locator('[data-testid="outliner-row"][data-row-id="sele"]')).toHaveCount(0);
    await expect(chainB).toHaveAttribute('aria-pressed', 'false');
    await expect(seqBar.locator('.ms-seq__selection')).toHaveCount(0);
    await expect(preview).toContainText('1 res · 45 atoms');

    // Save as named selection keeps the current selection untouched.
    await apply.click();
    await expect.poll(async () => (await getState(page)).selection).toEqual({
      atomCount: 45,
      residueCount: 1,
    });
    const beforeSave = (await getState(page)).selection;

    await save.click();
    const saveForm = page.getByTestId('builder-save-form');
    await expect(saveForm).toBeVisible();
    await expect(page.getByTestId('builder-name')).toBeFocused();
    await page.getByTestId('builder-save-submit').click();
    await expect(saveForm).toContainText('Enter a name for the selection.');
    await expect(page.getByTestId('builder-name')).toHaveAttribute('aria-invalid', 'true');

    await page.getByTestId('builder-name').fill('builder_lig');
    await page.getByTestId('builder-save-submit').click();
    await expect(saveForm).toBeHidden();
    await expect
      .poll(async () => {
        const named = (await getState(page)).namedSelections.find((n) => n.name === 'builder_lig');
        return named ? { atomCount: named.atomCount, residueCount: named.residueCount } : null;
      })
      .toEqual({ atomCount: 45, residueCount: 1 });
    expect((await getState(page)).selection).toEqual(beforeSave);
    await expect(
      page.locator('[data-testid="outliner-row"][data-row-kind="named-selection"]').filter({
        hasText: 'builder_lig',
      }),
    ).toHaveCount(1);
  });

  test('selection builder empty, zero-match and syntax-error states', async ({ page }) => {
    await openApp(page);
    await loadStructure(page);
    await openPanel(page, 'pick');
    const builderRoot = builder(page);
    const preview = page.getByTestId('builder-preview');
    const apply = page.getByTestId('builder-apply');
    const save = page.getByTestId('builder-save');

    // Zero matches shows a warning count and disables Apply/Save.
    const clause0 = page.getByTestId('builder-clause-0');
    await clause0.locator('[data-builder-field="resn"]').fill('NOPE');
    await expect(preview).toContainText('0 res · 0 atoms');
    await expect(builderRoot).toContainText('No atoms match these conditions.');
    await expect(apply).toBeDisabled();
    await expect(save).toBeDisabled();

    // Invalid residue input surfaces the domain error message and marks the field.
    const resiInput = clause0.locator('[data-builder-field="resi"]');
    await clause0.locator('[data-builder-field="resn"]').fill('');
    await resiInput.fill('abc');
    await expect(page.getByTestId('builder-error')).toContainText("Invalid residue input 'abc'.");
    await expect(resiInput).toHaveAttribute('aria-invalid', 'true');
    await expect(apply).toBeDisabled();
    await expect(save).toBeDisabled();
    await expect(preview).not.toContainText('res ·');

    // Fixing the input clears the error and re-enables Apply.
    await resiInput.fill('25');
    await expect(page.getByTestId('builder-error')).toHaveCount(0);
    await expect(apply).toBeEnabled();
    await expect(page.getByTestId('builder-expression')).toContainText('resi 25');

    // Connector / NOT / remove and focus routing between clauses.
    await page.getByTestId('builder-add-clause').click();
    await expect(page.getByTestId('builder-clause-1')).toBeVisible();
    await expect(page.getByTestId('builder-connector-1')).toBeVisible();
    await page.getByTestId('builder-clause-1').locator('[data-builder-field="resn"]').fill('ASP');
    await expect(page.getByTestId('builder-expression')).toContainText(' and ');
    await page.getByTestId('builder-negate-1').click();
    await expect(page.getByTestId('builder-negate-1')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('builder-expression')).toContainText('not (');
    await page.getByTestId('builder-connector-1').selectOption('or');
    await expect(page.getByTestId('builder-expression')).toContainText(' or ');

    await page.getByTestId('builder-remove-1').click();
    await expect(page.getByTestId('builder-clause-1')).toHaveCount(0);
    await expect(page.getByTestId('builder-add-clause')).toBeFocused();

    // Soft cap: 8 clauses.
    for (let i = 1; i < 8; i += 1) {
      await page.getByTestId('builder-add-clause').click();
    }
    await expect(page.getByTestId('builder-clause-7')).toBeVisible();
    await expect(page.getByTestId('builder-add-clause')).toBeDisabled();
    await expect(builderRoot).toContainText('Up to 8 conditions.');
  });
});

test.describe('stage 3 responsive touch layout', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('390px: touch targets, builder fields and chain chips fit without overflow', async ({ page }) => {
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
    await expect(page.getByTestId('selection-hud')).toBeVisible();

    // The right panel starts collapsed at narrow widths; open it to inspect rows.
    await page.getByRole('button', { name: 'Expand Objects & overlays panel' }).click();
    await expect(page.getByTestId('right-panel')).toBeVisible();

    // Touch letter targets are 40×40 and wrap onto their own row.
    const objectRow = page.locator('[data-testid="outliner-row"][data-row-id="obj:1hsg"]');
    const letterBox = (await objectRow.locator('.ms-outliner__letter').first().boundingBox())!;
    expect(letterBox.width).toBeGreaterThanOrEqual(40);
    expect(letterBox.height).toBeGreaterThanOrEqual(40);
    const labelBox = (await objectRow.locator('.ms-outliner__label').boundingBox())!;
    expect(letterBox.y).toBeGreaterThanOrEqual(labelBox.y + labelBox.height - 1);
    await page.getByRole('button', { name: 'Collapse Objects & overlays panel' }).click();

    // The pick panel and its builder stay inside the 390px viewport.
    await openPanel(page, 'pick');
    const builderRoot = page.getByTestId('selection-builder');
    await expect(builderRoot).toBeVisible();
    const panelBox = (await page.getByTestId('tool-panel-host').boundingBox())!;
    expect(panelBox.x).toBeGreaterThanOrEqual(0);
    expect(panelBox.x + panelBox.width).toBeLessThanOrEqual(391);
    const builderBox = (await builderRoot.boundingBox())!;
    expect(builderBox.x).toBeGreaterThanOrEqual(0);
    expect(builderBox.x + builderBox.width).toBeLessThanOrEqual(391);
    const resiBox = (await page.locator('[data-builder-field="resi"]').first().boundingBox())!;
    expect(resiBox.width).toBeGreaterThanOrEqual(100);
    expect(resiBox.x + resiBox.width).toBeLessThanOrEqual(391);
  });
});
