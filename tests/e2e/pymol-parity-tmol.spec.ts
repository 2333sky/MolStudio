import { expect, test, type Page } from '@playwright/test';
import { getState, loadStructure, openApp, runCommand, scanPoints, viewportBox } from './helpers';

interface CameraState {
  position: number[];
  target: number[];
  radius: number;
}

interface ResidueTarget {
  objectId: string;
  key: string;
  centroid: number[];
}

async function cameraSnapshot(page: Page): Promise<CameraState> {
  const snapshot = await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
    const viewer = (mod.session as any).viewer;
    const snap = viewer?.getCameraSnapshot?.();
    return snap
      ? {
          position: [...(snap.position as number[])],
          target: [...(snap.target as number[])],
          radius: snap.radius as number,
        }
      : null;
  });
  if (!snapshot) throw new Error('Viewer camera snapshot is not available');
  return snapshot;
}

/**
 * A rendered atom under `point`, with the centroid of its residue — the point
 * the PyMOL middle click is expected to centre the camera on.
 */
async function residueTargetAt(
  page: Page,
  point: { x: number; y: number },
  origin: { x: number; y: number },
): Promise<ResidueTarget | null> {
  return page.evaluate(
    async ({ point, origin }) => {
      const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
      const viewer = (mod.session as any).viewer;
      const hit = viewer?.identifyHit?.(point.x, point.y, point.x - origin.x, point.y - origin.y);
      if (!hit) return null;
      const record = viewer.records.get(hit.objectId);
      if (!record) return null;
      const { atoms } = viewer.expandKeysToResidues(record, [hit.key]);
      let x = 0;
      let y = 0;
      let z = 0;
      let count = 0;
      for (const key of atoms) {
        const pos = record.posByKey.get(key);
        if (!pos) continue;
        x += pos.x;
        y += pos.y;
        z += pos.z;
        count += 1;
      }
      return count > 0 ? { objectId: hit.objectId, key: hit.key, centroid: [x / count, y / count, z / count] } : null;
    },
    { point, origin },
  );
}

/** A canvas point that hits an atom, at least `minOffset` px from the centre. */
async function atomPointOffCentre(page: Page, minOffset: number): Promise<{ x: number; y: number }> {
  const box = await viewportBox(page);
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const candidates = scanPoints(box, 12)
    .map((point) => ({ point, distance: Math.hypot(point.x - cx, point.y - cy) }))
    .filter(({ distance }) => distance >= minOffset)
    .sort((a, b) => a.distance - b.distance)
    .map(({ point }) => point);
  for (const point of candidates) {
    const onCanvas = await page.evaluate(
      ({ x, y }) => document.elementFromPoint(x, y)?.tagName === 'CANVAS',
      point,
    );
    if (!onCanvas) continue;
    if (await residueTargetAt(page, point, box)) return point;
  }
  throw new Error(`Could not find a pickable atom at least ${minOffset}px from the viewport centre`);
}

function distance(a: number[], b: number[]): number {
  return Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
}

test('a loaded structure shows its cartoon without an extra command', async ({ page }) => {
  await openApp(page);
  await loadStructure(page);

  await expect
    .poll(async () => {
      const row = (await getState(page)).outliner.find((entry) => entry.id === 'obj:1hsg');
      return row?.activeReps.includes('cartoon') ?? false;
    })
    .toBe(true);
  // The cartoon is part of the load, so no command was run to get it.
  expect((await getState(page)).scriptLines.filter((line) => /cartoon/.test(line))).toEqual([]);
  await expect(page.getByText('Nothing shown yet')).toHaveCount(0);

  // The hint only comes back once no representation is visible.
  await runCommand(page, 'hide everything');
  await expect(page.getByText('Nothing shown yet')).toBeVisible();
  await runCommand(page, 'show cartoon, polymer');
  await expect(page.getByText('Nothing shown yet')).toHaveCount(0);
});

test('the TMol tool sits in the rail, stays inert without a backend and opens its wheel on a residue', async ({
  page,
}) => {
  await openApp(page);
  await loadStructure(page);

  const railButton = page.locator('[data-rail-tool="tmol"]');
  await expect(railButton).toBeVisible();
  await railButton.click();
  await expect.poll(async () => (await getState(page)).toolPanel).toBe('tmol');
  await expect(page.getByText('No backend configured')).toBeVisible();

  const point = await atomPointOffCentre(page, 60);
  await page.mouse.click(point.x, point.y, { button: 'right' });
  const wheel = page.getByTestId('tmol-wheel');
  await expect(wheel).toBeVisible();
  const wedges = wheel.locator('.ms-tmol-wheel__wedge');
  await expect(wedges).toHaveCount(4);
  // No backend: the wheel offers the four actions but runs none of them.
  for (let index = 0; index < 4; index += 1) {
    await expect(wedges.nth(index)).toBeDisabled();
  }

  await page.keyboard.press('Escape');
  await expect(wheel).toHaveCount(0);
  // The wheel is a menu, not a dismissal: the pinned tool survives it.
  await expect.poll(async () => (await getState(page)).toolPanel).toBe('tmol');
});

test('PyMOL preset: a middle click centres the view on the residue under the cursor', async ({ page }) => {
  await openApp(page);
  await loadStructure(page);

  await page.getByTestId('mouse-preset').click();
  await page.getByRole('menuitemradio', { name: /PyMOL Classic/ }).click();
  await expect.poll(async () => (await getState(page)).profile.mousePreset).toBe('pymol');

  const box = await viewportBox(page);
  const point = await atomPointOffCentre(page, 80);
  const target = await residueTargetAt(page, point, box);
  if (!target) throw new Error('The picked point no longer hits an atom');

  const before = await cameraSnapshot(page);
  expect(distance(before.target, target.centroid)).toBeGreaterThan(1);

  await page.mouse.click(point.x, point.y, { button: 'middle' });

  await expect
    .poll(async () => distance((await cameraSnapshot(page)).target, target.centroid), {
      timeout: 15_000,
    })
    .toBeLessThan(0.05);
  // Centring keeps the view direction and distance, and never selects.
  const after = await cameraSnapshot(page);
  expect(distance(after.position, before.position)).toBeGreaterThan(1);
  expect((await getState(page)).selection.atomCount).toBe(0);
});
