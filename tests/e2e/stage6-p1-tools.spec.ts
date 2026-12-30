import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { getState, loadStructure, openApp, openPanel, runCommand } from './helpers';

interface CoordinateProbe {
  objects: Array<{
    id: string;
    name: string;
    atoms: number;
    superposed: boolean;
    loadedRows: number;
    missing: number;
    maxDelta: number;
    coords: Array<[string, number, number, number]>;
    transform: {
      rotation: number[];
      translation: number[];
    } | null;
  }>;
  loadedIds: string[];
  results: number;
  overlays: number;
  scriptLines: number;
  events: number;
}

/** Compare the live Mol* adapter coordinates with the authoritative domain atoms. */
async function probeCoordinates(page: Page): Promise<CoordinateProbe> {
  return page.evaluate(async () => {
    const mod: any = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
    const session = mod.session;
    const viewer = session.viewer;
    const objects = session.domain.objects.map((obj: any) => {
      const record = viewer?.records?.get(obj.id);
      const posByKey = record?.posByKey as Map<string, { x: number; y: number; z: number }> | undefined;
      let maxDelta = 0;
      let missing = 0;
      for (const atom of obj.atoms) {
        const pos = posByKey?.get(atom.key);
        if (!pos) {
          missing += 1;
          continue;
        }
        maxDelta = Math.max(maxDelta, Math.hypot(pos.x - atom.x, pos.y - atom.y, pos.z - atom.z));
      }
      return {
        id: obj.id,
        name: obj.name,
        atoms: obj.atoms.length,
        superposed: Boolean(obj.superpose),
        loadedRows: posByKey?.size ?? 0,
        missing,
        maxDelta,
        coords: obj.atoms.map(
          (atom: any) => [atom.key, atom.x, atom.y, atom.z] as [string, number, number, number],
        ),
        transform: obj.superpose?.transform
          ? {
              rotation: [...obj.superpose.transform.rotation],
              translation: [...obj.superpose.transform.translation],
            }
          : null,
      };
    });
    const view = session.getView();
    return {
      objects,
      loadedIds: Array.from(session.loadedViewerIds ?? []),
      results: view.results.length,
      overlays: view.overlays.length,
      scriptLines: view.scriptLines.length,
      events: view.events.length,
    };
  });
}

const selectionFixture = (name: string): string =>
  new URL(`../fixtures/selection/${name}`, import.meta.url).pathname;

test.describe('Stage 6 P1 tools', () => {
  test('superpose panel: preview, apply, result, overlay, restore, undo/redo, command & results panel', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await openApp(page);
    await loadStructure(page);
    await loadStructure(page);
    const loaded = await getState(page);
    expect(loaded.objects).toHaveLength(2);
    const [mobile, reference] = loaded.objects;

    await openPanel(page, 'superpose');
    await page.getByRole('button', { name: 'Preview' }).click();
    const preview = page.getByTestId('superpose-preview');
    await expect(preview).toBeVisible();
    const previewText = await preview.innerText();
    expect(previewText).toMatch(/RMSD before\s+0\.000 Å/);
    expect(previewText).toMatch(/RMSD after\s+0\.000 Å/);
    expect(previewText).toMatch(/Pairs\s+\d+/);

    await page.getByRole('button', { name: 'Apply superpose' }).click();
    await expect
      .poll(async () => (await getState(page)).objects[0]?.superposed, { timeout: 30_000 })
      .toBe(true);
    let state = await getState(page);
    const result = state.results.find((entry) => entry.title.startsWith('Superpose '));
    expect(result, 'superpose result recorded').toBeTruthy();
    expect(result?.rows).toBeGreaterThan(0);
    expect(result?.subtitle ?? '').toContain('RMSD');
    expect(state.overlays.some((overlay) => overlay.kind === 'superpose')).toBe(true);
    expect(state.activeResultId).toBe(result?.id);
    expect(state.scriptLines.some((line) => /^superpose /.test(line))).toBe(true);
    // Sequence markers were retired; the superpose result lives in the right-panel Results section.
    await expect(page.getByTestId('results-panel')).toContainText(/Superpose /);

    // Undo removes the transform and marks the result stale; redo restores it.
    await runCommand(page, 'undo');
    await expect
      .poll(async () => (await getState(page)).objects[0]?.superposed, { timeout: 20_000 })
      .toBe(false);
    const afterUndo = await getState(page);
    expect(afterUndo.results.some((entry) => entry.id === result?.id)).toBe(false);
    expect(afterUndo.overlays.some((overlay) => overlay.kind === 'superpose')).toBe(false);
    await runCommand(page, 'redo');
    await expect
      .poll(async () => (await getState(page)).objects[0]?.superposed, { timeout: 20_000 })
      .toBe(true);
    const afterRedo = await getState(page);
    expect(afterRedo.results.find((entry) => entry.id === result?.id)?.status).toBe('ready');

    await openPanel(page, 'superpose');
    await page.getByRole('button', { name: /Restore original coordinates/ }).click();
    await expect
      .poll(async () => (await getState(page)).objects[0]?.superposed, { timeout: 30_000 })
      .toBe(false);
    await expect
      .poll(async () => (await getState(page)).results.find((entry) => entry.id === result?.id)?.status)
      .toBe('stale');

    // Explicit pairs: validation error for < 3 pairs, then a valid 3-pair fit.
    await page.selectOption('#superpose-method', 'explicit');
    await page.fill('#superpose-pairs', 'chain A and resi 25 and name CA => chain A and resi 25 and name CA');
    await page.getByRole('button', { name: 'Preview' }).click();
    await expect(page.getByTestId('command-error')).toHaveCount(0);
    await expect(page.locator('.ms-error-text')).toContainText(
      'Explicit superpose needs at least 3 valid single-atom pairs',
    );
    await page.fill(
      '#superpose-pairs',
      [
        'chain A and resi 25 and name CA => chain A and resi 25 and name CA',
        'chain A and resi 26 and name CA => chain A and resi 26 and name CA',
        'chain A and resi 27 and name CA => chain A and resi 27 and name CA',
      ].join('\n'),
    );
    await page.getByRole('button', { name: 'Preview' }).click();
    await expect(preview).toBeVisible();
    expect(await preview.innerText()).toMatch(/Pairs\s+3/);
    await page.getByRole('button', { name: 'Apply superpose' }).click();
    await expect
      .poll(async () => (await getState(page)).objects[0]?.superposed, { timeout: 30_000 })
      .toBe(true);
    const explicitState = await getState(page);
    expect(explicitState.events.some((event) => event.command === 'superpose')).toBe(true);

    // Same operation through the command line (uses object names, not ids).
    await runCommand(page, `superpose ${mobile.name}, ${reference.name}, fit=ca`);
    await expect
      .poll(async () => (await getState(page)).results.some((entry) => entry.title.startsWith('Superpose ')))
      .toBe(true);
  });

  test('clipping panel and set/unset/clip commands drive real camera state', async ({ page }) => {
    test.setTimeout(180_000);
    await openApp(page);
    await loadStructure(page);

    await runCommand(page, 'set stick_radius, 0.45');
    await runCommand(page, 'set orthoscopic, on');
    await runCommand(page, 'set bg_rgb, [0.2, 0.4, 0.6]');
    await expect.poll(async () => (await getState(page)).stickRadius).toBe(0.45);
    await expect.poll(async () => (await getState(page)).cameraMode).toBe('orthographic');
    await expect.poll(async () => (await getState(page)).lighting.background).toBe('#336699');
    await expect(page.locator('#molstudio-viewport')).toHaveAttribute('data-camera-mode', 'orthographic');

    const badSetting = await runCommand(page, 'set foo, 1', { allowError: true });
    expect(badSetting.ok).toBe(false);
    expect(badSetting.error ?? '').toContain('Unsupported setting');
    const badSlab = await runCommand(page, 'clip slab, 30, 10', { allowError: true });
    expect(badSlab.ok).toBe(false);
    expect(badSlab.error ?? '').toContain('far');

    await runCommand(page, 'unset stick_radius');
    await runCommand(page, 'unset orthoscopic');
    await runCommand(page, 'unset bg_rgb');
    await expect.poll(async () => (await getState(page)).stickRadius).toBe(0.25);
    await expect.poll(async () => (await getState(page)).cameraMode).toBe('perspective');
    await expect.poll(async () => (await getState(page)).lighting.background).toBe('#ffffff');

    await runCommand(page, 'clip near, 9.5');
    await expect
      .poll(async () => (await getState(page)).clipping)
      .toEqual({ enabled: true, mode: 'near', near: 9.5, far: 15 });
    await expect(page.locator('#molstudio-viewport')).toHaveAttribute('data-clipping', /clip near, 9\.5/);

    // Panel path: slab with custom distances, applied live from the sliders.
    // (Running a command presses Escape first, which closes the tool panel,
    // so select before opening the panel.)
    await runCommand(page, 'select chain A');
    await openPanel(page, 'clipping');
    await page.locator('[data-clip-mode="slab"]').click();
    const setRange = (selector: string, value: string) =>
      page.locator(selector).evaluate((element, next) => {
        const input = element as HTMLInputElement;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(input, next);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }, value);
    await setRange('#clipping-near', '6');
    await setRange('#clipping-far', '22');
    await expect
      .poll(async () => (await getState(page)).clipping)
      .toEqual({ enabled: true, mode: 'slab', near: 6, far: 22 });
    await expect(page.locator('#molstudio-viewport')).toHaveAttribute('data-clipping', /clip slab, 6, 22/);
    await expect(page.getByTestId('clipping-current')).toContainText('clip slab, 6, 22');

    // Fit to the current selection.
    await page.getByRole('button', { name: 'Fit selection' }).click();
    await expect
      .poll(async () => (await getState(page)).clipping)
      .toMatchObject({ enabled: true, mode: 'slab' });
    const fitted = (await getState(page)).clipping;
    expect(fitted.far).toBeGreaterThan(0);
    expect(fitted.near).toBeGreaterThanOrEqual(0.1);

    await runCommand(page, 'clip off');
    await expect.poll(async () => (await getState(page)).clipping.enabled).toBe(false);
    await expect(page.locator('#molstudio-viewport')).toHaveAttribute('data-clipping', 'clip off');
  });

  test('scenes: capture/recall/rename/export/import/delete, sequence linkage and PML/event-log UI', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await openApp(page);
    await loadStructure(page);
    await runCommand(page, 'set stick_radius, 0.4');
    await runCommand(page, 'clip slab, 5, 18');
    await runCommand(page, 'color red');
    const objectColor = (await getState(page)).outliner.find((row) => row.kind === 'object')?.color;
    expect(objectColor).toBeTruthy();

    await openPanel(page, 'scenes');
    await page.fill('#scene-name', 'binding site');
    await page.getByRole('button', { name: 'Capture current view' }).click();
    await expect.poll(async () => (await getState(page)).scenes.length).toBe(1);
    let state = await getState(page);
    expect(state.scenes[0]?.name).toBe('binding site');
    expect(state.scenes[0]?.hasCamera).toBe(true);
    expect(state.scenes[0]?.clipping).toEqual({ enabled: true, mode: 'slab', near: 5, far: 18 });

    // Modify view state, then recall the scene.
    await runCommand(page, 'clip off');
    await runCommand(page, 'unset stick_radius');
    await runCommand(page, 'color blue');
    await expect
      .poll(async () => (await getState(page)).outliner.find((row) => row.kind === 'object')?.color)
      .not.toBe(objectColor);
    await openPanel(page, 'scenes');
    await page.getByRole('button', { name: 'Recall', exact: true }).first().click();
    await expect
      .poll(async () => (await getState(page)).clipping)
      .toEqual({ enabled: true, mode: 'slab', near: 5, far: 18 });
    state = await getState(page);
    expect(state.stickRadius).toBe(0.4);
    expect(state.outliner.find((row) => row.kind === 'object')?.color).toBe(objectColor);
    await expect(page.locator('#molstudio-viewport')).toHaveAttribute('data-clipping', /clip slab, 5, 18/);

    // Rename.
    await page.getByRole('button', { name: 'Rename scene binding site' }).click();
    await page.getByLabel('New name for scene binding site').fill('site A');
    await page.getByLabel('New name for scene binding site').press('Enter');
    await expect.poll(async () => (await getState(page)).scenes[0]?.name).toBe('site A');
    const exportButton = page.getByRole('button', { name: 'Export scene site A' });
    await expect(exportButton).toBeVisible();

    // Export scene file, delete, and re-import it.
    const [download] = await Promise.all([page.waitForEvent('download'), exportButton.click()]);
    const sceneText = readFileSync(await download.path(), 'utf8');
    const payload = JSON.parse(sceneText) as { format: string; scene: { name: string } };
    expect(payload.format).toBe('molstudio-scene');
    expect(payload.scene.name).toBe('site A');

    await page.getByRole('button', { name: 'Delete scene site A' }).click();
    await expect.poll(async () => (await getState(page)).scenes.length).toBe(0);
    await page.getByLabel('Import scene file').setInputFiles({
      name: 'site-a.molscene.json',
      mimeType: 'application/json',
      buffer: Buffer.from(sceneText),
    });
    await expect.poll(async () => (await getState(page)).scenes.length).toBe(1);
    expect((await getState(page)).scenes[0]?.name).toBe('site A');

    // Command parity: scene store / scene list / scene recall.
    await runCommand(page, 'scene store, command scene');
    await expect.poll(async () => (await getState(page)).scenes.length).toBe(2);
    const listResult = await runCommand(page, 'scene list');
    expect(listResult.ok).toBe(true);
    await runCommand(page, 'clip near, 12');
    await runCommand(page, 'scene recall, site A');
    await expect
      .poll(async () => (await getState(page)).clipping)
      .toEqual({ enabled: true, mode: 'slab', near: 5, far: 18 });

    // Sequence 1D track stays linked to the restored structure and drives selection.
    await expect(page.getByTestId('sequence-bar')).toContainText('1hsg');
    await page.getByTestId('sequence-bar').getByRole('button', { name: 'A', exact: true }).first().click();
    await expect.poll(async () => (await getState(page)).selection.atomCount).toBeGreaterThan(0);

    // Open menu: PML export, event-log export, whitelisted import and rejection.
    await page.getByRole('button', { name: /^Open/ }).click();
    const [pmlDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('menuitem', { name: 'Export PML' }).click(),
    ]);
    const pmlText = readFileSync(await pmlDownload.path(), 'utf8');
    expect(pmlText).toContain('# MolStudio P1 PML export');
    expect(pmlText).toContain('scene store, command scene');
    expect(pmlText).toContain('clip slab, 5, 18');

    await page.getByRole('button', { name: /^Open/ }).click();
    const [logDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('menuitem', { name: 'Export event log' }).click(),
    ]);
    const log = JSON.parse(readFileSync(await logDownload.path(), 'utf8')) as {
      format: string;
      events: Array<{ command: string }>;
    };
    expect(log.format).toBe('molstudio-event-log');
    expect(log.events.some((event) => event.command === 'scene')).toBe(true);

    await page.getByRole('button', { name: /^Open/ }).click();
    await page.getByLabel('Import PML file').setInputFiles({
      name: 'extra.pml',
      mimeType: 'text/plain',
      buffer: Buffer.from('select extra, chain B\ncolor green, extra\n'),
    });
    await expect
      .poll(async () => (await getState(page)).namedSelections.some((item) => item.name === 'extra'))
      .toBe(true);

    await page.getByRole('button', { name: /^Open/ }).click();
    await page.getByLabel('Import PML file').setInputFiles({
      name: 'bad.pml',
      mimeType: 'text/plain',
      buffer: Buffer.from('select ok2, chain A\npython\ncmd.do("x")\n'),
    });
    await expect(page.getByTestId('toast-ui')).toContainText(/line 2.*not allowed|PML import/);
  });

  test('script batches: per-line results, stop-on-error partial commit, atomic rollback and one-step undo', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await openApp(page);
    await loadStructure(page);

    interface BatchOutcome {
      status: string;
      line: number | null;
      message: string;
    }
    const runBatch = (text: string, atomic = false): Promise<BatchOutcome[]> =>
      page.evaluate(
        async ({ script, atomicMode }) => {
          const mod: any = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
          const outcomes = await mod.studioApi.executeScript(script, { atomic: atomicMode });
          return outcomes.map((o: any) => ({ status: o.status, line: o.line ?? null, message: o.message ?? '' }));
        },
        { script: text, atomicMode: atomic },
      );

    // Default: stops at line 2, reports the error position, keeps line 1 committed.
    const partial = await runBatch('select s1, chain A\nbogus_command\nselect s2, chain A');
    expect(partial).toHaveLength(2);
    expect(partial[0]).toMatchObject({ status: 'ok', line: 1 });
    expect(partial[1]).toMatchObject({ status: 'error', line: 2 });
    expect(partial[1]!.message).toContain("Unknown command 'bogus_command'");
    await expect
      .poll(async () => (await getState(page)).namedSelections.some((n) => n.name === 's1'))
      .toBe(true);
    expect((await getState(page)).namedSelections.some((n) => n.name === 's2')).toBe(false);
    expect((await getState(page)).scriptLines).toContain('select s1, chain A');

    // Atomic: the same failing batch leaves no domain change and no script line.
    const rolledBackBatch = await runBatch('select a1, chain A\nbogus_command\nselect a2, chain A', true);
    expect(rolledBackBatch.some((o) => o.status === 'error' && o.line === 2)).toBe(true);
    const rolledBack = await getState(page);
    expect(rolledBack.namedSelections.some((n) => n.name === 'a1' || n.name === 'a2')).toBe(false);
    expect(rolledBack.scriptLines).not.toContain('select a1, chain A');
    expect(rolledBack.scriptLines).not.toContain('select a2, chain A');

    // A successful atomic batch is exactly one undo step.
    const committed = await runBatch('select t1, chain A\nselect t2, chain A', true);
    expect(committed.every((o) => o.status === 'ok' || o.status === 'noop')).toBe(true);
    await expect
      .poll(async () => {
        const names = (await getState(page)).namedSelections.map((n) => n.name);
        return names.includes('t1') && names.includes('t2');
      })
      .toBe(true);
    await runCommand(page, 'undo');
    await expect
      .poll(async () => {
        const names = (await getState(page)).namedSelections.map((n) => n.name);
        return !names.includes('t1') && !names.includes('t2');
      })
      .toBe(true);
  });

  test('Open menu PML export replays into a clean session with equivalent domain state', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await openApp(page);
    await loadStructure(page);
    await runCommand(page, 'select site, chain A');
    await runCommand(page, 'show sticks, site');
    await runCommand(page, 'color red, site');
    await runCommand(page, 'distance d1, chain A and resi 25 and name CA, chain A and resi 26 and name CA');
    await runCommand(page, 'bg_color white');
    const before = await getState(page);
    expect(before.namedSelections.some((n) => n.name === 'site')).toBe(true);
    expect(before.overlays.some((overlay) => overlay.kind === 'measurement')).toBe(true);

    await page.getByRole('button', { name: /^Open/ }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('menuitem', { name: 'Export PML' }).click(),
    ]);
    const pml = readFileSync(await download.path(), 'utf8');
    expect(pml).toContain('select site, chain A');
    expect(pml).toContain('distance d1,');
    expect(pml).toContain('color red, site');

    // Fresh session: let the 2 s debounced autosave finish, clear its IndexedDB
    // draft, then reload so "Recover unsaved session?" cannot cover the Open menu.
    await page.waitForTimeout(2300);
    await page.evaluate(async () => {
      const autosaveUrl = '/src/persistence/autosave.ts';
      const mod = await import(/* @vite-ignore */ autosaveUrl);
      await mod.clearAutosaveDraft();
    });
    await openApp(page);
    await expect(page.getByTestId('autosave-recovery-modal')).toHaveCount(0);
    await loadStructure(page);
    await page.getByRole('button', { name: /^Open/ }).click();
    await page.getByLabel('Import PML file').setInputFiles({
      name: 'roundtrip.pml',
      mimeType: 'text/plain',
      buffer: Buffer.from(pml),
    });
    await expect
      .poll(async () => (await getState(page)).namedSelections.some((n) => n.name === 'site'))
      .toBe(true);
    await expect
      .poll(async () => (await getState(page)).overlays.some((overlay) => overlay.kind === 'measurement'))
      .toBe(true);
    const after = await getState(page);
    expect(after.objects.map((o) => ({ name: o.name, atomCount: o.atomCount, residueCount: o.residueCount }))).toEqual(
      before.objects.map((o) => ({ name: o.name, atomCount: o.atomCount, residueCount: o.residueCount })),
    );
    expect(after.namedSelections).toEqual(before.namedSelections);
    expect(after.outliner).toEqual(before.outliner);
    expect(after.overlays.map((o) => ({ kind: o.kind, label: o.label }))).toEqual(
      before.overlays.map((o) => ({ kind: o.kind, label: o.label })),
    );
    expect(after.scriptLines).toEqual(before.scriptLines);
  });

  test('superpose rewrites real viewer coordinates for a non-identity fit and rejects multi-model PDB/mmCIF without mutation', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    await openApp(page);
    await loadStructure(page);
    await loadStructure(page);
    const loaded = await getState(page);
    expect(loaded.objects).toHaveLength(2);
    const [mobile, reference] = loaded.objects;
    const before = await probeCoordinates(page);

    // Explicit 25→26, 26→27, 27→28 CA pairing on the same fixture: a clearly
    // non-identity transform (translation plus near-identity rotation).
    await openPanel(page, 'superpose');
    await page.selectOption('#superpose-mobile', mobile.id);
    await page.selectOption('#superpose-reference', reference.id);
    await page.selectOption('#superpose-method', 'explicit');
    await page.fill(
      '#superpose-pairs',
      [
        'chain A and resi 25 and name CA => chain A and resi 26 and name CA',
        'chain A and resi 26 and name CA => chain A and resi 27 and name CA',
        'chain A and resi 27 and name CA => chain A and resi 28 and name CA',
      ].join('\n'),
    );
    await page.getByRole('button', { name: 'Preview' }).click();
    await expect(page.getByTestId('superpose-preview')).toBeVisible();
    expect(await page.getByTestId('superpose-preview').innerText()).toMatch(/Pairs\s+3/);
    await page.getByRole('button', { name: 'Apply superpose' }).click();
    await expect
      .poll(async () => (await getState(page)).objects[0]?.superposed, { timeout: 30_000 })
      .toBe(true);
    await expect
      .poll(
        async () => {
          const probe = await probeCoordinates(page);
          const mobileProbe = probe.objects.find((obj) => obj.id === mobile.id);
          return Boolean(
            mobileProbe &&
              mobileProbe.missing === 0 &&
              mobileProbe.loadedRows === mobileProbe.atoms &&
              mobileProbe.maxDelta < 0.002,
          );
        },
        { timeout: 30_000 },
      )
      .toBe(true);

    const after = await probeCoordinates(page);
    const mobileAfter = after.objects.find((obj) => obj.id === mobile.id);
    const referenceAfter = after.objects.find((obj) => obj.id === reference.id);
    expect(mobileAfter?.missing).toBe(0);
    expect(mobileAfter?.loadedRows).toBe(mobile.atomCount);
    expect(mobileAfter?.maxDelta).toBeLessThan(0.002);
    expect(referenceAfter?.missing).toBe(0);
    expect(referenceAfter?.maxDelta).toBeLessThan(0.002);
    const transform = mobileAfter?.transform;
    expect(transform).not.toBeNull();
    const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const rotationDelta = Math.max(
      ...(transform?.rotation ?? identity).map((value, index) => Math.abs(value - identity[index])),
    );
    const translationNorm = Math.hypot(...(transform?.translation ?? [0, 0, 0]));
    expect(rotationDelta > 1e-4 || translationNorm > 1e-3).toBe(true);
    const beforeCoords = new Map(
      (before.objects.find((obj) => obj.id === mobile.id)?.coords ?? []).map(([key, x, y, z]) => [
        key,
        [x, y, z] as [number, number, number],
      ]),
    );
    const movedAtomCount = (mobileAfter?.coords ?? []).filter(([key, x, y, z]) => {
      const original = beforeCoords.get(key);
      return !original || Math.hypot(x - original[0], y - original[1], z - original[2]) > 0.01;
    }).length;
    expect(movedAtomCount).toBeGreaterThan(0);

    // Multi-model sources cannot be safely rewritten: preview and apply must
    // fail with the explicit rejection while the current project/viewer stay put.
    for (const fixture of [
      { file: 'multimodel.pdb', format: 'PDB' },
      { file: 'multimodel.cif', format: 'mmCIF' },
    ]) {
      const objectCountBefore = (await getState(page)).objects.length;
      await page.locator('header input[type="file"]').first().setInputFiles(selectionFixture(fixture.file));
      await expect
        .poll(async () => (await getState(page)).objects.length, { timeout: 30_000 })
        .toBe(objectCountBefore + 1);
      const withMulti = await getState(page);
      const multi = withMulti.objects[withMulti.objects.length - 1];
      const beforeAttempt = await probeCoordinates(page);

      await page.selectOption('#superpose-mobile', multi.id);
      await page.selectOption('#superpose-reference', mobile.id);
      await page.getByRole('button', { name: 'Preview' }).click();
      await expect(page.locator('.ms-error-text')).toContainText(
        `${fixture.format} coordinate rows (2) do not match loaded atoms (1)`,
      );
      await expect(page.getByTestId('command-error')).toHaveCount(0);
      await page.getByRole('button', { name: 'Apply superpose' }).click();
      await expect(page.locator('.ms-error-text')).toContainText(
        `${fixture.format} coordinate rows (2) do not match loaded atoms (1)`,
      );
      await expect(page.locator('.ms-error-text')).toContainText(
        `Superpose cannot rewrite structure '${multi.name}'`,
      );
      await expect(page.getByTestId('command-error')).toHaveCount(0);
      const afterAttempt = await probeCoordinates(page);
      expect(afterAttempt).toEqual(beforeAttempt);
      expect(afterAttempt.results).toBe(beforeAttempt.results);
      expect(afterAttempt.overlays).toBe(beforeAttempt.overlays);
      expect(afterAttempt.scriptLines).toBe(beforeAttempt.scriptLines);
      expect(afterAttempt.loadedIds).toEqual(beforeAttempt.loadedIds);
      expect(afterAttempt.objects.find((obj) => obj.id === multi.id)?.superposed).toBe(false);
    }

    // A legacy project file can carry a superpose transform that no longer
    // validates. Opening it through the header must report a visible notice
    // and leave the currently open structures and viewer untouched.
    const beforeLegacy = await probeCoordinates(page);
    const legacyProject = {
      format: 'molstudio-project',
      schemaVersion: 1,
      projectName: 'Legacy superposed multimodel',
      objects: [
        {
          id: 'legacy',
          name: 'legacy',
          format: 'pdb',
          sourceText: readFileSync(selectionFixture('multimodel.pdb'), 'utf8'),
          revision: 1,
          visible: true,
          masks: {},
          colors: {},
          labels: {},
          superpose: {
            transform: { rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1], translation: [0, 0, 0] },
            algorithm: 'horn-kabsch+sequence',
            algorithmVersion: '1.0.0',
            method: 'sequence',
            fitAtoms: 'ca',
            referenceId: 'ref',
            referenceName: 'ref',
            pairCount: 1,
            rmsdBefore: 0,
            rmsdAfter: 0,
            alignedResidues: 1,
          },
        },
      ],
      currentSelection: [],
      selections: [],
      measurements: [],
      results: [],
      overlays: [],
      activeResultId: null,
    };
    await page.locator('header input[type="file"]').nth(1).setInputFiles({
      name: 'legacy.molstudio.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(legacyProject)),
    });
    await expect(page.getByTestId('toast-ui')).toContainText(
      "Open project: Superpose cannot rewrite structure 'legacy': PDB coordinate rows (2) do not match loaded atoms (1)",
    );
    const afterLegacy = await probeCoordinates(page);
    expect(afterLegacy).toEqual(beforeLegacy);
  });
});
