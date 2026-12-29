import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import zlib from 'node:zlib';
import {
  getState,
  loadStructure,
  openApp,
  openPanel,
  runCommand,
  runScript,
  SURFACE_13_1,
} from './helpers';

async function downloadText(download: import('@playwright/test').Download): Promise<string> {
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function pngDimensions(png: Buffer): { width: number; height: number } {
  if (png.toString('ascii', 12, 16) !== 'IHDR') throw new Error('PNG is missing IHDR');
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

/** Decodes the top-left RGBA pixel; all PNG filters predict zero at pixel (0,0). */
function pngTopLeftPixel(png: Buffer): [number, number, number] {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  if (png[24] !== 8 || png[25] !== 6 || png[28] !== 0) {
    throw new Error('Expected an 8-bit non-interlaced RGBA PNG');
  }
  const idat: Buffer[] = [];
  for (let offset = 8; offset + 8 <= png.length; ) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') idat.push(png.subarray(offset + 8, offset + 8 + length));
    if (type === 'IEND') break;
    offset += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  if (raw.length < 1 + width * 4 * height) throw new Error('Decoded PNG data is too short');
  return [raw[1], raw[2], raw[3]];
}

function expectWhitePixel(pixel: [number, number, number]): void {
  const expected = [255, 255, 255];
  pixel.forEach((channel, index) => {
    expect(channel, `channel ${index}`).toBeGreaterThanOrEqual(expected[index]! - 12);
  });
}

test('surface patch, pocket/interactions tools, CSV export and T26 parallel ASHLC', async ({
  page,
}) => {
  // Native interaction visuals run a second full NCI pass (ComputeContacts) on
  // top of the Results-table computation; under software GL this needs headroom.
  test.setTimeout(300_000);
  await openApp(page);
  await loadStructure(page);
  await runScript(page, SURFACE_13_1);

  // Surface is projected onto the pocket selection without a subset bubble.
  await expect
    .poll(async () =>
      (await getState(page)).outliner.find((row) => row.label === 'pocket')?.activeReps ?? [],
    )
    .toContain('surface');
  let state = await getState(page);
  expect(state.scriptLines).toContain('show surface, pocket');
  expect(state.namedSelections.find((item) => item.name === 'pocket')).toMatchObject({
    atomCount: 236,
    residueCount: 33,
  });
  // Named `select name, expression` does not replace (sele); select the named set explicitly.
  await runCommand(page, 'select pocket');
  await expect
    .poll(async () => (await getState(page)).selection)
    .toEqual({ atomCount: 236, residueCount: 33 });

  // The pocket command produces a READY table with the expected reference/pocket counts.
  await runCommand(page, 'pocket ligand, 5');
  await expect
    .poll(async () => (await getState(page)).results.find((r) => r.title === 'Ligand neighborhood · 5 Å'))
    .toMatchObject({ status: 'ready', rows: 33 });
  state = await getState(page);
  const pocketResult = state.results.find((r) => r.title === 'Ligand neighborhood · 5 Å')!;
  expect(pocketResult.subtitle).toContain('45 reference atoms');
  expect(pocketResult.subtitle).toContain('nearest heavy-atom distance ≤ 5 Å');
  expect(state.overlays.some((o) => o.kind === 'pocket' && o.visible)).toBe(true);
  expect(state.drawer).toMatchObject({ open: true, tab: 'results' });
  const resultsPanel = page.getByTestId('results-panel');
  await expect(resultsPanel).toContainText('Ligand neighborhood · 5 Å');
  await expect(resultsPanel.locator('tbody tr').first()).toContainText(/ASP\s+25\s*B\s*2\.63/);

  // CSV export downloads a real table file.
  const csvDownloadPromise = page.waitForEvent('download');
  await resultsPanel.getByRole('button', { name: 'CSV', exact: true }).click();
  const csvDownload = await csvDownloadPromise;
  expect(csvDownload.suggestedFilename()).toMatch(/\.csv$/);
  const csv = await downloadText(csvDownload);
  expect(csv).toContain('Residue');
  expect(csv).toContain('ASP 25');
  expect(csv).toContain('1hsg');

  // The audit export adds the manifest, both atom ends and the unrounded values.
  const auditDownloadPromise = page.waitForEvent('download');
  await resultsPanel.getByTestId('result-export-audit').click();
  const auditDownload = await auditDownloadPromise;
  expect(auditDownload.suggestedFilename()).toMatch(/_audit\.csv$/);
  const audit = await downloadText(auditDownload);
  expect(audit).toContain('# format: molstudio-audit-export/1');
  expect(audit).toContain('not a replay package');
  expect(audit).toContain('# identity_source: recorded');
  expect(audit).toContain('# selection.reference.expression: ligand');
  expect(audit).toContain('reference_atom_key');
  expect(audit).toContain('environment_atom_key');
  expect(audit).toContain('distance_A');

  // Interactions panel runs on the current scope and adds an independent overlay.
  await openPanel(page, 'interactions');
  await expect(page.getByTestId('tool-panel-host')).toContainText('(sele) · 236 atoms');
  await page.getByRole('button', { name: 'Analyze interactions' }).click();
  // Native Mol* NCI computation (valence model + contact providers) can take
  // longer than the default expect timeout under software GL.
  await expect
    .poll(async () => (await getState(page)).results.find((r) => r.title.startsWith('Ligand interactions')), { timeout: 60_000 })
    .toMatchObject({ status: 'ready' });
  state = await getState(page);
  const interactionsResult = state.results.find((r) => r.title.startsWith('Ligand interactions'))!;
  expect(interactionsResult.title).toBe('Ligand interactions · Mol* native');
  expect(interactionsResult.rows).toBeGreaterThan(0);
  // With a live Mol* viewer the command uses native non-covalent interactions
  // (algorithm molstar-nci), so the heavy-atom heuristic warning must not appear.
  expect(interactionsResult.warnings.join(' ')).not.toMatch(/heavy-atom heuristic/i);
  // Each provider classifies with its own threshold, so the subtitle reports the
  // provider range instead of a single cutoff.
  expect(interactionsResult.subtitle).toMatch(/contact rows? within provider thresholds/);
  expect(interactionsResult.warnings.join(' ')).toMatch(/not a universal cutoff/);
  expect(interactionsResult.warnings.join(' ')).toMatch(/angle_method/);
  expect(state.selection).toEqual({ atomCount: 236, residueCount: 33 });
  expect(state.overlays.some((o) => o.kind === 'interactions' && o.visible)).toBe(true);
  await expect(resultsPanel).toContainText('Ligand interactions');
  await expect(resultsPanel).toContainText(/within provider thresholds/);

  // Overlay visibility is independent from the result table.
  await page.locator('button[aria-label^="Hide 3D overlay for Ligand interactions"]').click();
  await expect
    .poll(async () => (await getState(page)).overlays.find((o) => o.kind === 'interactions')?.visible)
    .toBe(false);
  expect((await getState(page)).results.some((r) => r.title.startsWith('Ligand interactions'))).toBe(true);
  await page.locator('button[aria-label^="Show 3D overlay for Ligand interactions"]').click();
  await expect
    .poll(async () => (await getState(page)).overlays.find((o) => o.kind === 'interactions')?.visible)
    .toBe(true);

  // The native interactions table exposes both distance and angle columns.
  await expect(resultsPanel.locator('thead')).toContainText('Distance');
  await expect(resultsPanel.locator('thead')).toContainText('Angle');

  // Per-contact distance labels are drawn by default; the toggle hides them.
  const labelToggle = page.getByTestId('result-overlay-labels');
  await expect(labelToggle).toHaveAttribute('aria-pressed', 'true');
  await expect
    .poll(async () => (await getState(page)).overlays.find((o) => o.kind === 'interactions')?.showLabels)
    .toBe(true);
  await labelToggle.click();
  await expect
    .poll(async () => (await getState(page)).overlays.find((o) => o.kind === 'interactions')?.showLabels)
    .toBe(false);
  await expect(labelToggle).toHaveAttribute('aria-pressed', 'false');
  await labelToggle.click();
  await expect
    .poll(async () => (await getState(page)).overlays.find((o) => o.kind === 'interactions')?.showLabels)
    .toBe(true);

  // T26: while Results is open, right-panel ASHLC object toggle and Rep Chip removal work.
  const objectItem = page.locator(
    'li:has([data-testid="outliner-row"][data-row-id="obj:1hsg"])',
  );
  await objectItem.getByRole('button', { name: 'Hide Sticks representation on 1hsg' }).click();
  await expect
    .poll(async () => (await getState(page)).outliner.find((row) => row.id === 'obj:1hsg')?.activeReps ?? [])
    .not.toContain('sticks');
  await expect(resultsPanel).toContainText('Ligand interactions');

  await page.locator('button[aria-label="Hide for 1hsg"]').click();
  await page.getByRole('menuitem', { name: /Hide everything/ }).click();
  await expect
    .poll(async () => (await getState(page)).outliner.find((row) => row.id === 'obj:1hsg')?.activeReps ?? [])
    .toEqual([]);
  await expect(resultsPanel).toBeVisible();

  await page.locator('button[aria-label="Show representation for 1hsg"]').click();
  await page.getByRole('menuitemcheckbox', { name: /Cartoon/ }).click();
  await expect
    .poll(async () => (await getState(page)).outliner.find((row) => row.id === 'obj:1hsg')?.activeReps ?? [])
    .toContain('cartoon');
  await expect(resultsPanel).toBeVisible();

  // Deleting a result removes only the table entry; its overlay is independent.
  await resultsPanel.getByRole('tab', { name: /Ligand interactions/ }).click();
  await resultsPanel.getByRole('button', { name: /Delete result Ligand interactions/ }).click();
  await expect
    .poll(async () => (await getState(page)).results.some((r) => r.title.startsWith('Ligand interactions')))
    .toBe(false);
  expect((await getState(page)).overlays.some((o) => o.kind === 'interactions')).toBe(true);
});

test('T27 recipe, ghost echo and single-step undo/redo', async ({ page }) => {
  await openApp(page);
  await loadStructure(page);
  await runCommand(page, 'color red, all');
  await expect
    .poll(async () => (await getState(page)).outliner.find((row) => row.id === 'obj:1hsg')?.color)
    .toBe('#ff0000');

  await openPanel(page, 'recipes');
  const scriptBeforeRecipe = (await getState(page)).scriptLines;
  const recipeCard = page.locator('[data-recipe-id="ligand-pocket-view"]');
  await expect(recipeCard).toBeVisible();
  await recipeCard.getByRole('button', { name: /^Run / }).click();
  await expect
    .poll(async () => (await getState(page)).scriptLines.length, { timeout: 60_000 })
    .toBeGreaterThan(scriptBeforeRecipe.length + 5);
  await expect.poll(async () => (await getState(page)).scriptLines.at(-1)).toBe('bg_color white');

  const state = await getState(page);
  const afterRecipeScript = [...state.scriptLines];
  expect(state.scriptLines.length - scriptBeforeRecipe.length).toBe(12);
  expect(state.outliner.find((row) => row.id === 'obj:1hsg')?.color).toBe('#cecece');
  expect(state.outliner.find((row) => row.id === 'obj:1hsg')?.activeReps).toEqual(
    expect.arrayContaining(['cartoon', 'sticks']),
  );
  expect(state.outliner.find((row) => row.label === 'ligand')?.color).toBe('#ffff00');
  expect(state.outliner.find((row) => row.label === 'pocket')?.color).toBe('#00ffff');
  expect(state.namedSelections.find((item) => item.name === 'pocket')).toMatchObject({
    atomCount: 236,
    residueCount: 33,
  });
  expect(state.lighting.preset).toBe('classic');
  expect(String(state.lighting.background)).toMatch(/^(white|#ffffff)$/i);
  expect(state.namedSelections.map((item) => item.name)).toEqual(
    expect.arrayContaining(['ligand', 'pocket']),
  );
  expect(state.ghostEcho).toBe('bg_color white');

  // Ghost echo fills the input without executing anything new.
  const ghost = page.locator('.ms-cmd__ghost');
  await expect(ghost).toBeVisible();
  await expect(ghost).toContainText('bg_color white');
  await ghost.click();
  await expect(page.locator('#ms-cmd-input')).toHaveValue('bg_color white');

  // The replayable script contains the same 12 recipe lines.
  expect(state.scriptLines).toContain('show cartoon, polymer');
  expect(state.scriptLines).toContain('color gray80, polymer');
  expect(state.scriptLines).toContain('zoom ligand, 8');
  expect(state.scriptLines).toContain('bg_color white');

  // One undo restores the pre-recipe color and leaves script history untouched.
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect
    .poll(async () => (await getState(page)).outliner.find((row) => row.id === 'obj:1hsg')?.color)
    .toBe('#ff0000');
  let undoed = await getState(page);
  expect(undoed.canRedo).toBe(true);
  expect(undoed.scriptLines).toEqual(afterRecipeScript);

  await page.getByRole('button', { name: 'Redo' }).click();
  await expect
    .poll(async () => (await getState(page)).outliner.find((row) => row.id === 'obj:1hsg')?.color)
    .toBe('#cecece');
  undoed = await getState(page);
  expect(undoed.scriptLines).toEqual(afterRecipeScript);
});

test('palette, lighting, project save/new/reopen and PNG capture', async ({ page }) => {
  test.setTimeout(420_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await openApp(page);
  await loadStructure(page, '1hsg.pdb');
  await runScript(page, [
    'show cartoon, polymer',
    'select ligand, resn MK1',
    'show sticks, ligand',
    'color yellow, ligand',
    'interactions ligand, 5',
    'bg_color white',
  ]);
  let state = await getState(page);
  expect(state.results.find((r) => r.title.startsWith('Ligand interactions'))?.status).toBe('ready');
  expect(state.overlays.some((o) => o.kind === 'interactions' && o.visible)).toBe(true);

  // Command palette (T01): Ctrl+K, search and jump to the Graphics (lighting) panel.
  await page.keyboard.press('Control+k');
  const palette = page.getByTestId('command-palette');
  await expect(palette).toBeVisible();
  await palette.getByRole('combobox', { name: 'Search MolStudio' }).fill('Graphics');
  const graphicsOption = palette.getByRole('option', { name: /^Graphics\b/ }).first();
  await expect(graphicsOption).toBeVisible();
  await graphicsOption.click();
  await expect(palette).toHaveCount(0);
  await expect.poll(async () => (await getState(page)).toolPanel).toBe('lighting');
  await expect(page.getByRole('dialog', { name: 'Graphics panel' })).toBeVisible();

  // ChimeraX + legacy preset switches + background roundtrip through the panel.
  await page.locator('[data-chimerax-preset="chimerax-flat"]').click();
  await expect.poll(async () => (await getState(page)).graphics?.preset?.id).toBe('chimerax-flat');
  await page.locator('[data-lighting-preset="flat"]').click();
  await expect.poll(async () => (await getState(page)).lighting.preset).toBe('flat');
  await expect.poll(async () => (await getState(page)).graphics?.preset?.id).toBe('flat');
  await page.locator('[data-lighting-preset="classic"]').click();
  await expect.poll(async () => (await getState(page)).lighting.preset).toBe('classic');

  // Save project writes a valid ProjectFile JSON.
  const savePromise = page.waitForEvent('download');
  await page.getByRole('button', { name: /^Save$/ }).click();
  const saveDownload = await savePromise;
  const savedPath = await saveDownload.path();
  expect(savedPath).toBeTruthy();
  const savedText = fs.readFileSync(savedPath!, 'utf8');
  const parsed = JSON.parse(savedText);
  expect(parsed.schemaVersion).toBeGreaterThanOrEqual(1);
  expect(parsed.objects).toHaveLength(1);
  expect(parsed.objects[0]).toMatchObject({ id: '1hsg', format: 'pdb' });
  expect(parsed.selections.map((s: { name: string }) => s.name)).toContain('ligand');
  expect(parsed.results.some((r: { title: string }) => r.title.startsWith('Ligand interactions'))).toBe(true);
  expect(parsed.overlays.length).toBeGreaterThanOrEqual(1);

  // New project: dirty confirmation, then empty state.
  await runCommand(page, 'color white, all');
  await page.getByRole('button', { name: /^Open/ }).click();
  await page.getByRole('menuitem', { name: 'New project' }).click();
  const newProjectDialog = page.getByRole('dialog', { name: 'New project' });
  await expect(newProjectDialog).toBeVisible();
  await expect(newProjectDialog).toContainText('Discard unsaved changes');
  await newProjectDialog.getByRole('button', { name: 'Discard changes' }).click();
  await expect(newProjectDialog).toHaveCount(0);
  await expect
    .poll(async () => (await getState(page)).objects.length, { timeout: 30_000 })
    .toBe(0);
  state = await getState(page);
  expect(state.selection).toEqual({ atomCount: 0, residueCount: 0 });
  expect(state.namedSelections).toEqual([]);
  expect(state.results).toEqual([]);
  expect(state.overlays).toEqual([]);
  expect(state.scriptLines).toEqual([]);

  // Reopen the saved project through the Open menu and file chooser.
  await page.getByRole('button', { name: /^Open/ }).click();
  const chooserPromise = page.waitForEvent('filechooser');
  await page.getByRole('menuitem', { name: 'Open project…' }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles(savedPath!);
  await expect
    .poll(async () => (await getState(page)).objects[0]?.id, { timeout: 30_000 })
    .toBe('1hsg');
  await expect
    .poll(async () => (await getState(page)).results.length, { timeout: 30_000 })
    .toBeGreaterThanOrEqual(1);
  state = await getState(page);
  expect(state.selection).toEqual({ atomCount: 0, residueCount: 0 });
  expect(state.namedSelections.map((item) => item.name)).toContain('ligand');
  expect(state.namedSelections.find((item) => item.name === 'ligand')).toMatchObject({
    atomCount: 45,
    residueCount: 1,
  });
  expect(state.results.find((r) => r.title.startsWith('Ligand interactions'))?.status).toBe('ready');
  expect(state.overlays.some((o) => o.kind === 'interactions' && o.visible)).toBe(true);
  expect(state.outliner.find((row) => row.id === 'obj:1hsg')?.activeReps).toEqual(
    expect.arrayContaining(['cartoon', 'sticks']),
  );
  expect(state.outliner.find((row) => row.label === 'ligand')?.color).toBe('#ffff00');
  expect(state.profile.mousePreset).toBe('modern');
  expect(String(state.lighting.background)).toMatch(/^(white|#ffffff)$/i);
  expect(state.scriptLines).toEqual([]);

  // Capture PNG downloads a real 2× PNG with a white background override from the
  // live viewport. Set a custom light hex first so the override is observable
  // (software WebGL is slow, so allow a large timeout).
  await runCommand(page, 'bg_color "#e2e8f0"');
  await expect.poll(async () => (await getState(page)).lighting.background).toBe('#e2e8f0');
  // The sequence bar grows asynchronously after a project reopen and that
  // resizes the viewport canvas, so measure only once the size has settled.
  const readCanvasSize = () =>
    page
      .locator('#molstudio-viewport canvas')
      .first()
      .evaluate((element) => {
        const canvas = element as HTMLCanvasElement;
        return { width: canvas.width, height: canvas.height };
      });
  let canvasSize = await readCanvasSize();
  let stableReads = 0;
  for (let attempt = 0; attempt < 40 && stableReads < 3; attempt += 1) {
    await page.waitForTimeout(250);
    const next = await readCanvasSize();
    stableReads = next.width === canvasSize.width && next.height === canvasSize.height ? stableReads + 1 : 0;
    canvasSize = next;
  }
  await page.getByRole('button', { name: /^Capture$/ }).click();
  const captureModal = page.getByRole('dialog', { name: 'Capture PNG' });
  await expect(captureModal).toBeVisible();
  await page.locator('#ms-capture-name').fill('integrated-capture-2x');
  await page.locator('#ms-capture-scale').selectOption('2');
  await page.locator('#ms-capture-background').selectOption('white');
  const capturePromise = page.waitForEvent('download', { timeout: 240_000 });
  await captureModal.getByRole('button', { name: 'Capture PNG' }).click();
  const captureDownload = await capturePromise;
  expect(captureDownload.suggestedFilename()).toBe('integrated-capture-2x.png');
  const capturePath = await captureDownload.path();
  const png = fs.readFileSync(capturePath!);
  expect(png.length).toBeGreaterThan(10_000);
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expect(pngDimensions(png)).toEqual({ width: canvasSize.width * 2, height: canvasSize.height * 2 });
  expectWhitePixel(pngTopLeftPixel(png));
  await expect(page.getByRole('dialog', { name: 'Capture PNG' })).toHaveCount(0);
  state = await getState(page);
  expect(state.lighting.background).toBe('#e2e8f0');
  await runCommand(page, 'bg_color white');
  await expect.poll(async () => (await getState(page)).lighting.background).toBe('white');

  expect(pageErrors).toEqual([]);
});

test('native contacts are computed per object, never paired or de-duplicated across objects (A1)', async ({
  page,
}) => {
  // Two full NCI passes over the same structure under software GL.
  test.setTimeout(300_000);
  await openApp(page);
  await loadStructure(page);
  await runCommand(page, 'select ligand, resn MK1');
  await runCommand(page, 'interactions ligand, 5');
  await expect
    .poll(
      async () =>
        (await getState(page)).results.find((r) => r.title.startsWith('Ligand interactions'))?.status,
      { timeout: 60_000 },
    )
    .toBe('ready');
  const single = (await getState(page)).results.find((r) => r.title.startsWith('Ligand interactions'))!;
  expect(single.rows).toBeGreaterThan(0);

  // A second copy of the same structure: identical atom keys in a second object.
  await loadStructure(page);
  const objectNames = (await getState(page)).objects.map((object) => object.name);
  expect(objectNames).toHaveLength(2);

  await runCommand(page, 'select ligand, resn MK1');
  await runCommand(page, 'interactions ligand, 5');
  await expect
    .poll(
      async () =>
        (await getState(page)).results.filter((r) => r.title.startsWith('Ligand interactions')).length,
      { timeout: 60_000 },
    )
    .toBe(2);
  const joint = (await getState(page)).results
    .filter((r) => r.title.startsWith('Ligand interactions'))
    .at(-1)!;
  // Each object contributes exactly what it contributes on its own.
  expect(joint.rows).toBe(single.rows * 2);

  // The Object column accounts for every row, split evenly between the objects.
  const objectCells = await page
    .getByTestId('results-panel')
    .locator('tbody tr td:nth-child(6)')
    .allInnerTexts();
  const perObject = new Map<string, number>();
  for (const cell of objectCells) {
    const name = cell.trim();
    perObject.set(name, (perObject.get(name) ?? 0) + 1);
  }
  expect([...perObject.keys()].sort()).toEqual([...objectNames].sort());
  expect([...perObject.values()].sort()).toEqual([single.rows, single.rows]);
});

test('a zero-hit result still exports an audit file (B1)', async ({ page }) => {
  await openApp(page);
  await loadStructure(page);
  await runCommand(page, 'select ligand, resn MK1');
  await runCommand(page, 'pocket ligand, 0.1');
  await expect
    .poll(async () =>
      (await getState(page)).results.find((r) => r.title === 'Ligand neighborhood · 0.1 Å'),
    )
    .toMatchObject({ status: 'ready', rows: 0 });

  const downloadPromise = page.waitForEvent('download');
  await page.getByTestId('results-panel').getByTestId('result-export-audit').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/_audit\.csv$/);
  const csv = await downloadText(download);
  expect(csv).toContain('# row_count: 0');
  // A negative result is a real result, not "identity not recorded".
  expect(csv).toContain('# identity_source: no_rows');
  // The resolved selection is still recorded, so the negative result is auditable.
  expect(csv).toContain('# selection.reference.atoms: 45');
});
