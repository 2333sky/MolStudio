import { expect, test } from '@playwright/test';
import {
  findContextPoint,
  findSnap,
  fixturePath,
  getState,
  loadStructure,
  openApp,
  openPanel,
  runCommand,
  runScript,
  SCRIPT_13_1,
  scanPoints,
  viewportBox,
} from './helpers';

test('loads local PDB/mmCIF and runs the §13.1 script against real Mol*', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await openApp(page);
  await expect(page.locator('#molstudio-viewport')).not.toHaveAttribute('data-demo');
  await loadStructure(page, '1hsg.pdb', { viaMenu: true });

  await expect
    .poll(async () => (await getState(page)).objects[0])
    .toMatchObject({ id: '1hsg', atomCount: 1686, residueCount: 326 });
  await expect(page.locator('#molstudio-viewport canvas').first()).toBeVisible();

  await runScript(page, SCRIPT_13_1);

  let state = await getState(page);
  expect(state.objects).toHaveLength(1);
  const pocket = state.namedSelections.find((item) => item.name === 'pocket');
  expect(pocket).toMatchObject({ atomCount: 236, residueCount: 33 });
  expect(state.namedSelections.find((item) => item.name === 'ligand')).toMatchObject({
    atomCount: 45,
    residueCount: 1,
  });

  const objectRow = state.outliner.find((row) => row.id === 'obj:1hsg');
  expect(objectRow?.activeReps).toEqual(expect.arrayContaining(['cartoon', 'sticks']));
  expect(state.outliner.find((row) => row.label === 'ligand')?.color).toBe('#ffff00');
  expect(state.outliner.find((row) => row.label === 'pocket')?.color).toBe('#00ffff');
  expect(state.scriptLines.at(-1)).toBe('bg_color white');
  expect(state.scriptLines).toContain('select pocket, byres (polymer within 5 of ligand)');

  // Named `select name, expression` does not replace (sele); select the named set explicitly.
  await runCommand(page, 'select pocket');
  await expect
    .poll(async () => (await getState(page)).selection)
    .toEqual({ atomCount: 236, residueCount: 33 });

  const seleRow = page.locator('[data-testid="outliner-row"][data-row-id="sele"]');
  await expect(seleRow).toBeVisible();
  await expect(seleRow.getByTestId('sele-count')).toHaveCount(0);

  // The count output is recorded in the console log; the replayable script keeps
  // every committed command line (Console/Script drawers were retired).
  state = await getState(page);
  expect(state.consoleTexts.some((text) => /236/.test(text))).toBe(true);
  expect(state.scriptLines).toContain('zoom ligand, 8');
  expect(state.scriptLines).toContain('bg_color white');

  // Multi-object loading: mmCIF creates a stable second id, delete removes only it.
  await loadStructure(page, '1hsg.cif');
  await expect
    .poll(async () => (await getState(page)).objects.map((o) => o.id))
    .toEqual(['1hsg', '1hsg2']);
  const withCif = await getState(page);
  expect(withCif.objects[1]).toMatchObject({ atomCount: 1686, residueCount: 326 });
  await runCommand(page, 'delete 1hsg2');
  await expect.poll(async () => (await getState(page)).objects.map((o) => o.id)).toEqual(['1hsg']);

  expect(pageErrors).toEqual([]);
  expect(fixturePath('1hsg.pdb')).toContain('1hsg.pdb');
});

test('CLI completion, history, ghost echo and failed commands never commit', async ({ page }) => {
  await openApp(page);
  await loadStructure(page);

  await runCommand(page, 'show cartoon, polymer');
  await runCommand(page, 'select resn MK1');
  await expect
    .poll(async () => (await getState(page)).selection)
    .toEqual({ atomCount: 45, residueCount: 1 });

  const input = page.locator('#ms-cmd-input');

  // A GUI action produces the ghost echo; clicking it fills the input without executing.
  const seleRowForGhost = page.locator('[data-testid="outliner-row"][data-row-id="sele"]');
  await seleRowForGhost.locator('button[aria-label="Show representation for (sele)"]').click();
  await page.getByRole('menuitemcheckbox', { name: /^Spheres/ }).click();
  await expect.poll(async () => (await getState(page)).ghostEcho).toContain('show spheres');
  const ghostEcho = (await getState(page)).ghostEcho!;
  const ghost = page.locator('.ms-cmd__ghost');
  await expect(ghost).toBeVisible();
  await expect(ghost).toContainText(ghostEcho);
  await ghost.click();
  await expect(input).toHaveValue(ghostEcho);
  await input.fill('');

  // Parameter completion is keyboard reachable.
  await input.fill('sho');
  await expect(page.getByRole('listbox', { name: 'Command completions' })).toBeVisible();
  await expect(
    page.getByRole('option', { name: /show/ }).first(),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('listbox', { name: 'Command completions' })).toHaveCount(0);
  await input.fill('');

  // History popover fills the input without executing.
  await page.getByRole('button', { name: 'History' }).click();
  const history = page.getByTestId('command-history');
  await expect(history).toBeVisible();
  await history.getByRole('button', { name: 'show cartoon, polymer' }).click();
  await expect(input).toHaveValue('show cartoon, polymer');
  await input.fill('');
  await page.keyboard.press('Escape');

  // ArrowUp recalls history once the field is focused.
  await input.focus();
  await page.keyboard.press('ArrowUp');
  await expect(input).toHaveValue('select resn MK1');
  await input.fill('');

  const before = await getState(page);
  expect(before.scriptLines.length).toBeGreaterThanOrEqual(3);

  // Unknown command reports an error and commits nothing.
  const unknown = await runCommand(page, 'notacommand 123', { allowError: true });
  expect(unknown.ok).toBe(false);
  expect(unknown.error).toContain("Unknown command 'notacommand'");
  expect(unknown.error).toContain('unsupported');
  await expect(page.getByTestId('command-error')).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss command error' }).click();
  await expect(page.getByTestId('command-error')).toHaveCount(0);

  const afterUnknown = await getState(page);
  expect(afterUnknown.scriptLines).toEqual(before.scriptLines);
  expect(afterUnknown.selection).toEqual(before.selection);
  expect(afterUnknown.results).toEqual(before.results);
  expect(afterUnknown.canUndo).toBe(before.canUndo);

  // Async command failure rolls back / does not add results, overlays or script lines.
  const failed = await runCommand(page, 'pocket resi 999, 5', { allowError: true });
  expect(failed.ok).toBe(false);
  expect(failed.error).toMatch(/matched no atoms/i);
  const afterFailure = await getState(page);
  expect(afterFailure.scriptLines).toEqual(before.scriptLines);
  expect(afterFailure.selection).toEqual(before.selection);
  expect(afterFailure.results).toEqual(before.results);
  expect(afterFailure.overlays).toEqual(before.overlays);
  expect(afterFailure.canUndo).toBe(before.canUndo);
});

test('sequence/3D selection, outliner, ASHLC and named selection editing share one AtomSet', async ({
  page,
}) => {
  await openApp(page);
  await loadStructure(page);
  await runCommand(page, 'show cartoon, polymer');

  // Sequence chain click selects the same atoms as the CLI expression.
  const sequence = page.getByTestId('sequence-bar');
  await sequence.getByRole('button', { name: 'B', exact: true }).first().click();
  await expect
    .poll(async () => (await getState(page)).selection)
    .toEqual({ atomCount: 885, residueCount: 183 });
  await expect(page.getByTestId('sele-count')).toHaveCount(0);
  await expect(sequence).toContainText('(sele) 183 res · 885 atoms');

  await runCommand(page, 'select testB, chain B');
  let state = await getState(page);
  expect(state.selection).toEqual({ atomCount: 885, residueCount: 183 });
  expect(state.namedSelections.find((item) => item.name === 'testB')).toMatchObject({
    atomCount: 885,
    residueCount: 183,
  });

  await runCommand(page, 'deselect');
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(0);
  await expect(page.locator('[data-testid="outliner-row"][data-row-id="sele"]')).toHaveCount(0);
  await expect(sequence).not.toContainText('(sele)');

  // Named selection nesting, rename and delete in the outliner.
  await runCommand(page, 'select foo, resi 25');
  await runCommand(page, 'select bar, foo');
  state = await getState(page);
  const foo = state.namedSelections.find((item) => item.name === 'foo');
  const bar = state.namedSelections.find((item) => item.name === 'bar');
  expect(foo).toMatchObject({ atomCount: 16, residueCount: 2 });
  expect(bar).toMatchObject({ atomCount: 16, residueCount: 2 });
  expect(foo?.id).toBeTruthy();

  let fooRow = page.locator(
    `[data-testid="outliner-row"][data-row-id="sel:${foo!.id}"]`,
  );
  await fooRow.locator('button[aria-label^="Action for"]').click();
  await page.getByRole('menuitem', { name: 'Rename…', exact: true }).click();
  const renameDialog = page.getByRole('dialog', { name: 'Rename selection' });
  await expect(renameDialog).toBeVisible();
  const renameForm = renameDialog.locator('.ms-rename-form');
  await expect(renameForm).toBeVisible();
  await renameForm.locator('input').fill('foo2');
  await renameForm.getByRole('button', { name: 'Rename' }).click();
  await expect(renameDialog).toHaveCount(0);
  await expect
    .poll(async () => (await getState(page)).namedSelections.map((item) => item.name))
    .toEqual(expect.arrayContaining(['foo2', 'bar']));

  const foo2 = (await getState(page)).namedSelections.find((item) => item.name === 'foo2')!;
  fooRow = page.locator(`[data-testid="outliner-row"][data-row-id="sel:${foo2.id}"]`);
  await fooRow.locator('button[aria-label^="Action for"]').click();
  await page.getByRole('menuitem', { name: /Delete selection/ }).click();
  await expect
    .poll(async () => (await getState(page)).namedSelections.map((item) => item.name))
    .not.toContain('foo2');
  state = await getState(page);
  expect(state.namedSelections.map((item) => item.name)).toContain('bar');
  await runCommand(page, 'select bar');
  await expect
    .poll(async () => (await getState(page)).selection)
    .toEqual({ atomCount: 16, residueCount: 2 });

  // Outliner S/C actions on (sele) produce the same reps/colors as the CLI.
  await runCommand(page, 'select resn MK1');
  const seleRow = page.locator('[data-testid="outliner-row"][data-row-id="sele"]');
  await expect(seleRow.getByTestId('sele-count')).toHaveCount(0);
  await seleRow.locator('button[aria-label="Show representation for (sele)"]').click();
  await page.getByRole('menuitemcheckbox', { name: /^Spheres/ }).click();
  await expect
    .poll(async () => (await getState(page)).scriptLines.at(-1))
    .toContain('show spheres');
  state = await getState(page);
  expect(state.outliner.some((row) => row.activeReps.includes('spheres'))).toBe(true);

  await seleRow.locator('button[aria-label="Color for (sele)"]').click();
  let colorDialog = page.getByRole('dialog', { name: 'Color for (sele)' });
  await colorDialog.getByRole('menuitem', { name: 'reds', exact: true }).click();
  await colorDialog.getByRole('menuitem', { name: 'Color Red', exact: true }).click();
  await expect
    .poll(async () => (await getState(page)).outliner.find((row) => row.id === 'sele')?.color)
    .toBe('#ff0000');

  await seleRow.locator('button[aria-label="Color for (sele)"]').click();
  colorDialog = page.getByRole('dialog', { name: 'Color for (sele)' });
  await colorDialog.getByRole('menuitem', { name: 'greens', exact: true }).click();
  await colorDialog.getByRole('menuitem', { name: 'Color Green', exact: true }).click();
  await expect
    .poll(async () => (await getState(page)).outliner.find((row) => row.id === 'sele')?.color)
    .toBe('#00ff00');

  await seleRow.locator('button[aria-label="Action for (sele)"]').click();
  await page.getByRole('menuitem', { name: /Clear selection/ }).click();
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(0);
  await expect(page.locator('[data-testid="outliner-row"][data-row-id="sele"]')).toHaveCount(0);

  // disable/enable keeps representations and named selections.
  await runCommand(page, 'disable 1hsg');
  state = await getState(page);
  expect(state.outliner.find((row) => row.id === 'obj:1hsg')?.visible).toBe(false);
  expect(state.namedSelections.map((item) => item.name)).toContain('bar');
  await runCommand(page, 'enable 1hsg');
  state = await getState(page);
  expect(state.outliner.find((row) => row.id === 'obj:1hsg')?.visible).toBe(true);
  expect(state.outliner.find((row) => row.id === 'obj:1hsg')?.activeReps).toContain('cartoon');
});

test('context menu, magnetised CA measure, local interactions and pocket stay in sync', async ({
  page,
}) => {
  // T13 now drives Distance + Angle + Dihedral (2+3+4 real clicks and magnet scans)
  // in one session; on 2-core SwiftShader that exceeds the 120s default.
  test.setTimeout(240_000);
  await openApp(page);
  await loadStructure(page);
  await runScript(page, SCRIPT_13_1);
  await runCommand(page, 'select resn MK1');
  await expect
    .poll(async () => (await getState(page)).selection)
    .toEqual({ atomCount: 45, residueCount: 1 });

  const box = await viewportBox(page);
  const points = scanPoints(box, 16);

  // T25: right-click the ligand, launch Interactions without polluting (sele).
  const ligandPoint = await findContextPoint(
    page,
    (text) => text.includes('MK1 B:902') && text.includes('Interactions'),
    points,
  );
  expect(ligandPoint, 'ligand context menu should be reachable in the viewport').not.toBeNull();
  const menu = page.getByTestId('context-menu');
  await expect(menu).toContainText('MK1 B:902');
  await expect(menu).toContainText('Select pocket');
  await menu.getByRole('menuitem', { name: /^Interactions$/ }).click();

  await expect
    .poll(async () => (await getState(page)).results.some((r) => r.title.startsWith('Ligand interactions')), { timeout: 60_000 })
    .toBe(true);
  let state = await getState(page);
  expect(state.selection).toEqual({ atomCount: 45, residueCount: 1 });
  expect(state.results.some((r) => r.title.startsWith('Ligand interactions') && r.status === 'ready')).toBe(
    true,
  );
  expect(state.overlays.some((overlay) => overlay.kind === 'interactions')).toBe(true);
  expect(state.drawer).toMatchObject({ open: true, tab: 'results' });
  expect(state.scriptLines.at(-1)).toContain('interactions');

  // Reopen the menu on the ligand and select its pocket without touching results.
  // Recompute the point grid against the current viewport box to stay robust.
  const drawerPoints = scanPoints(await viewportBox(page), 16);
  const ligandPoint2 = await findContextPoint(
    page,
    (text) => text.includes('MK1 B:902') && text.includes('Select pocket'),
    drawerPoints,
  );
  expect(ligandPoint2).not.toBeNull();
  const resultsBeforePocket = (await getState(page)).results;
  await page.getByTestId('context-menu').getByRole('menuitem', { name: /^Select pocket$/ }).click();
  // The context action stores the named `pocket` selection and selects it as
  // `(sele)` in one undoable step.
  await expect
    .poll(async () =>
      (await getState(page)).namedSelections.find((item) => item.name === 'pocket'),
    )
    .toMatchObject({ atomCount: 236, residueCount: 33 });
  await expect
    .poll(async () => (await getState(page)).selection)
    .toEqual({ atomCount: 236, residueCount: 33 });
  state = await getState(page);
  expect(state.results).toEqual(resultsBeforePocket);
  expect(state.scriptLines.at(-1)).toBe('select sele, pocket');

  // T25 / T13: measure tool magnetises to CA and records a distance result.
  await page.locator('[data-rail-tool="measure"]').click();
  await expect.poll(async () => (await getState(page)).activeTool).toBe('measure');
  await expect(page.locator('#molstudio-viewport')).toBeVisible();

  // Results now live in the right panel, so use the current viewport box for
  // both magnet scans instead of the initial grid.
  const measurePoints = scanPoints(await viewportBox(page), 16);
  const first = await findSnap(
    page,
    (label) => /Snap → [A-Za-z0-9]+:[A-Z0-9]+:CA/.test(label),
    measurePoints,
  );
  expect(first, 'first CA magnet snap should be found').not.toBeNull();
  expect(first!.label).toMatch(/:CA$/);
  await page.mouse.click(first!.x, first!.y);
  await expect.poll(async () => (await getState(page)).measurePickCount).toBe(1);

  const second = await findSnap(
    page,
    (label) => /Snap → [A-Za-z0-9]+:[A-Z0-9]+:CA/.test(label) && label !== first!.label,
    measurePoints,
  );
  expect(second, 'second CA magnet snap should be found').not.toBeNull();
  await page.mouse.click(second!.x, second!.y);

  await expect
    .poll(async () => (await getState(page)).results.some((r) => /distance/i.test(r.title)))
    .toBe(true);
  state = await getState(page);
  const distance = state.results.find((r) => /distance/i.test(r.title))!;
  expect(distance.status).toBe('ready');
  expect(distance.rows).toBeGreaterThanOrEqual(1);
  expect(state.overlays.some((overlay) => /distance/i.test(overlay.label))).toBe(true);
  await expect(page.getByTestId('results-panel')).toContainText(/Å/);
  await expect(page.getByTestId('results-panel')).toContainText(/distance 1/i);

  // T13: the Measure type switcher drives 3-pick Angle and 4-pick Dihedral
  // measurements through the same real Mol* click path.
  const seen = new Set([first!.label, second!.label]);
  const nextCa = async () => {
    const found = await findSnap(
      page,
      (label) => /Snap → [A-Za-z0-9]+:[A-Z0-9]+:CA/.test(label) && !seen.has(label),
      measurePoints,
    );
    expect(found, 'another CA magnet snap should be found').not.toBeNull();
    seen.add(found!.label);
    return found!;
  };
  await page.getByRole('radio', { name: 'Angle' }).check();
  await expect.poll(async () => (await getState(page)).measureKind).toBe('angle');
  const third = await nextCa();
  await page.mouse.click(first!.x, first!.y);
  await page.mouse.click(second!.x, second!.y);
  await expect.poll(async () => (await getState(page)).measurePickCount).toBe(2);
  await page.mouse.click(third.x, third.y);
  await expect
    .poll(async () => (await getState(page)).results.some((r) => /^Angle /.test(r.title)))
    .toBe(true);
  state = await getState(page);
  expect(state.overlays.some((overlay) => /^Angle /.test(overlay.label) && overlay.label.includes('°'))).toBe(true);
  await expect(page.getByTestId('results-panel')).toContainText(/Angle /);

  await page.getByRole('radio', { name: 'Dihedral' }).check();
  await expect.poll(async () => (await getState(page)).measureKind).toBe('dihedral');
  expect((await getState(page)).measurePickCount).toBe(0);
  const fourth = await nextCa();
  for (const point of [first!, second!, third, fourth]) await page.mouse.click(point.x, point.y);
  await expect
    .poll(async () => (await getState(page)).results.some((r) => /^Dihedral /.test(r.title)))
    .toBe(true);
  state = await getState(page);
  expect(state.overlays.some((overlay) => /^Dihedral /.test(overlay.label) && overlay.label.includes('°'))).toBe(true);
  await expect(page.getByTestId('results-panel')).toContainText(/Dihedral /);
});

test('sequence residue click selects a whole residue; Shift+click selects a PyMOL-style range', async ({
  page,
}) => {
  await openApp(page);
  await loadStructure(page);
  await runCommand(page, 'show cartoon, polymer');

  const sequence = page.getByTestId('sequence-bar');
  // Operate on the longest residue row (the polymer chain) so a range is meaningful.
  const rows = sequence.locator('.ms-seq__row');
  const rowCount = await rows.count();
  expect(rowCount).toBeGreaterThan(0);
  let row = rows.nth(0);
  let bestCount = 0;
  for (let i = 0; i < rowCount; i++) {
    const c = await rows.nth(i).locator('button.ms-seq__residue').count();
    if (c > bestCount) {
      bestCount = c;
      row = rows.nth(i);
    }
  }
  const residues = row.locator('button.ms-seq__residue');
  expect(bestCount).toBeGreaterThan(6);

  // A plain left click selects exactly one whole residue.
  await residues.nth(2).click();
  await expect.poll(async () => (await getState(page)).selection.residueCount).toBe(1);
  const singleAtoms = (await getState(page)).selection.atomCount;
  expect(singleAtoms).toBeGreaterThan(0);

  // Shift+click ranges from the anchor (index 2) to index 6 → five residues.
  await residues.nth(6).click({ modifiers: ['Shift'] });
  await expect.poll(async () => (await getState(page)).selection.residueCount).toBe(5);
  expect((await getState(page)).selection.atomCount).toBeGreaterThan(singleAtoms);

  // A further plain click moves the anchor and replaces the selection.
  await residues.nth(0).click();
  await expect.poll(async () => (await getState(page)).selection.residueCount).toBe(1);

  // Shift+click back to index 4 ranges from the new anchor (0) → five residues.
  await residues.nth(4).click({ modifiers: ['Shift'] });
  await expect.poll(async () => (await getState(page)).selection.residueCount).toBe(5);
});

test('C menu mirrors PyMOL: flyout cascade, scheme submenus and the nine coded color groups', async ({
  page,
}) => {
  await openApp(page);
  await loadStructure(page);
  await runCommand(page, 'show cartoon, polymer');

  const objectRow = page.locator('[data-testid="outliner-row"][data-row-id="obj:1hsg"]');
  const menu = page.getByRole('dialog', { name: 'Color for 1hsg' });
  const flyouts = menu.locator('.ms-cmenu__flyout');
  const openColorMenu = async () => {
    await objectRow.locator('button[aria-label="Color for 1hsg"]').click();
    await expect(menu).toBeVisible();
  };
  await openColorMenu();

  // PyMOL scheme rows, each a cascading submenu (now including by rep).
  for (const name of ['by element', 'by chain', 'by ss', 'by rep', 'spectrum', 'auto']) {
    await expect(menu.getByRole('menuitem', { name, exact: true })).toBeVisible();
  }
  // The nine named-color groups are submenu entries at the top level.
  for (const label of ['reds', 'greens', 'blues', 'yellows', 'magentas', 'cyans', 'oranges', 'tints', 'grays']) {
    await expect(menu.getByRole('menuitem', { name: label, exact: true })).toBeVisible();
  }
  await expect(flyouts).toHaveCount(0);

  // A submenu opens beside its parent row: level 2 stays on screen.
  await menu.getByRole('menuitem', { name: 'spectrum', exact: true }).click();
  await expect(flyouts).toHaveCount(1);
  await expect(menu.getByRole('menuitem', { name: 'spectrum', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'rainbow', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'b-factors', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'pLDDT', exact: true })).toBeDisabled();
  // The popover hugs the right edge of the object panel, so a level that cannot
  // fit on the right mirrors to the left of its parent instead of leaving the
  // viewport. Either way it must sit beside the parent panel — never on top of
  // it — and stay aligned with the row that opened it.
  const beside = (child: { x: number; width: number }, parent: { x: number; width: number }) =>
    child.x + child.width <= parent.x || child.x >= parent.x + parent.width;
  const viewport = page.viewportSize()!;
  const popoverBox = (await menu.boundingBox())!;
  const rowBox = (await menu.getByRole('menuitem', { name: 'spectrum', exact: true }).boundingBox())!;
  const flyoutBox = (await flyouts.first().boundingBox())!;
  expect(beside(flyoutBox, popoverBox)).toBe(true);
  expect(flyoutBox.x).toBeGreaterThanOrEqual(0);
  expect(flyoutBox.x + flyoutBox.width).toBeLessThanOrEqual(viewport.width);
  expect(flyoutBox.y).toBeLessThanOrEqual(rowBox.y + rowBox.height);
  expect(flyoutBox.y + flyoutBox.height).toBeGreaterThanOrEqual(rowBox.y);

  // Escape closes only the deepest level; the menu itself stays open.
  await page.keyboard.press('Escape');
  await expect(flyouts).toHaveCount(0);
  await expect(menu.getByRole('menuitem', { name: 'spectrum', exact: true })).toBeVisible();

  // by element: util.cnc first, set 1 inline, and set 2 as a third level.
  await menu.getByRole('menuitem', { name: 'by element', exact: true }).click();
  await expect(menu.locator('[data-node-id="cnc"]')).toBeVisible();
  await menu.getByRole('menuitem', { name: 'set 2', exact: true }).click();
  await expect(flyouts).toHaveCount(2);
  await expect(menu.getByRole('menuitem', { name: 'by element', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'set 2', exact: true })).toBeVisible();
  // The chain mirrors: level 3 opens on the same side as level 2, clear of it.
  const level2Box = (await flyouts.nth(0).boundingBox())!;
  const level3Box = (await flyouts.nth(1).boundingBox())!;
  expect(beside(level3Box, level2Box)).toBe(true);
  expect(level3Box.x).toBeGreaterThanOrEqual(0);
  expect(level3Box.x + level3Box.width).toBeLessThanOrEqual(viewport.width);
  await menu.locator('[data-node-id="cba:deepteal"]').click();
  await expect
    .poll(async () => (await getState(page)).scriptLines.some((line) => /color deepteal, .* and elem C/.test(line)))
    .toBe(true);
  await expect(menu).toBeHidden();

  // Hover dwell opens a level without a click, and hovering a sibling switches.
  await openColorMenu();
  await menu.getByRole('menuitem', { name: 'auto', exact: true }).hover();
  await expect(flyouts).toHaveCount(1);
  await expect(menu.getByRole('menuitem', { name: 'by object', exact: true })).toBeVisible();
  await menu.getByRole('menuitem', { name: 'spectrum', exact: true }).hover();
  await expect(flyouts).toHaveCount(1);
  await expect(menu.getByRole('menuitem', { name: 'rainbow', exact: true })).toBeVisible();

  // Arrow keys stay inside the level that owns the focus: with a flyout open,
  // walking past the last root row must wrap inside the root level, never into
  // the flyout's rows.
  await page.evaluate(() => {
    const level = document.querySelector('.ms-cmenu > .ms-cmenu__level');
    const rows = [...(level?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    rows[rows.length - 1]?.focus();
  });
  await page.keyboard.press('ArrowDown');
  expect(
    await page.evaluate(() => document.activeElement?.closest('[data-panel]')?.getAttribute('data-panel')),
  ).toBe('0');

  // A named ramp color lives inside its group submenu and applies the exact value.
  await menu.getByRole('menuitem', { name: 'reds', exact: true }).click();
  await expect(menu.getByText('Reds', { exact: true })).toBeVisible();
  await menu.getByRole('menuitem', { name: 'Color Firebrick' }).click();
  await expect
    .poll(async () => (await getState(page)).outliner.find((row) => row.id === 'obj:1hsg')?.color)
    .toBe('#b22121');
  // PyMOL's menu colors with color_deep, so no <rep>_color override survives.
  await expect
    .poll(async () => (await getState(page)).scriptLines.some((line) => /^color_deep firebrick/.test(line)))
    .toBe(true);

  // by ss applies a helix/sheet/loop combination through the command layer.
  await openColorMenu();
  await menu.getByRole('menuitem', { name: 'by ss', exact: true }).click();
  await menu.locator('[data-node-id="ss-ryg"]').click();
  await expect
    .poll(async () => (await getState(page)).scriptLines.some((line) => /and ss H/.test(line)))
    .toBe(true);

  // by rep sets the atom-level <rep>_color override (PyMOL `set cartoon_color`).
  await openColorMenu();
  await menu.getByRole('menuitem', { name: 'by rep', exact: true }).click();
  await menu.getByRole('menuitem', { name: 'cartoon', exact: true }).click();
  await flyouts.nth(1).getByRole('menuitem', { name: 'cyans', exact: true }).click();
  await flyouts.nth(2).getByRole('menuitem', { name: 'Color Cyan', exact: true }).click();
  await expect
    .poll(async () => (await getState(page)).scriptLines.some((line) => /^set cartoon_color, cyan/.test(line)))
    .toBe(true);
});

test('Ctrl/Cmd+click adds residues to the selection; coloring never removes the cartoon', async ({
  page,
}) => {
  await openApp(page);
  await loadStructure(page);
  await runCommand(page, 'show cartoon, polymer');

  const residues = page.locator('.ms-seq__row').first().locator('button.ms-seq__residue');
  await residues.nth(2).click();
  await expect.poll(async () => (await getState(page)).selection.residueCount).toBe(1);
  const single = (await getState(page)).selection.atomCount;

  // Ctrl+click a second, non-adjacent residue: both stay selected (additive).
  await residues.nth(9).click({ modifiers: ['ControlOrMeta'] });
  await expect.poll(async () => (await getState(page)).selection.residueCount).toBe(2);
  expect((await getState(page)).selection.atomCount).toBeGreaterThan(single);

  // A third Ctrl+click adds another site without dropping the earlier ones.
  await residues.nth(20).click({ modifiers: ['ControlOrMeta'] });
  await expect.poll(async () => (await getState(page)).selection.residueCount).toBe(3);

  // A plain click still replaces the whole multi-site selection.
  await residues.nth(0).click();
  await expect.poll(async () => (await getState(page)).selection.residueCount).toBe(1);

  // Coloring the selection must not delete the cartoon representation.
  const repBefore = await page.evaluate(async () => {
    const url = '/src/stores/studioStore.ts';
    const plugin = (await import(/* @vite-ignore */ url)).session?.viewer?.plugin;
    return plugin ? plugin.state.data.cells.has('ms/proj/1hsg/cartoon/rep') : false;
  });
  expect(repBefore).toBe(true);
  await runCommand(page, 'color red, sele');
  await runCommand(page, 'color marine, sele');
  await runCommand(page, 'color tv_green, object "1hsg"');
  const repAfter = await page.evaluate(async () => {
    const url = '/src/stores/studioStore.ts';
    const plugin = (await import(/* @vite-ignore */ url)).session?.viewer?.plugin;
    return plugin ? plugin.state.data.cells.has('ms/proj/1hsg/cartoon/rep') : false;
  });
  expect(repAfter).toBe(true);
  expect((await getState(page)).outliner.find((row) => row.id === 'obj:1hsg')?.activeReps).toContain('cartoon');
});
