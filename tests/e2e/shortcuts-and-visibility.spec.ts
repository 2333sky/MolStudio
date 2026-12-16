import { expect, test } from '@playwright/test';
import {
  findSnap,
  getState,
  loadStructure,
  openApp,
  runCommand,
  scanPoints,
  viewportBox,
} from './helpers';

test('S toggles Pick once and hidden atoms are not pickable or magnetised', async ({ page }) => {
  test.setTimeout(180_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await openApp(page);
  await loadStructure(page, '1hsg.pdb');
  await runCommand(page, 'show cartoon, polymer');

  const blur = () => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const tools = async () => {
    const state = await getState(page);
    return { activeTool: state.activeTool, toolPanel: state.toolPanel };
  };

  // S enters Pick and opens its tool panel exactly once (the window handler in
  // the core session must not run a second toggle on the same keydown).
  await blur();
  await page.keyboard.press('s');
  await expect.poll(tools).toEqual({ activeTool: 'pick', toolPanel: 'pick' });
  await expect(page.getByTestId('tool-panel-host')).toBeVisible();

  // Typing S in a text command input must not toggle the tool.
  const commandInput = page.locator('#ms-cmd-input');
  await commandInput.focus();
  await page.keyboard.type('s');
  await expect(commandInput).toHaveValue('s');
  await page.keyboard.press('Escape');
  expect(await tools()).toEqual({ activeTool: 'pick', toolPanel: 'pick' });

  // S leaves Pick and closes the Pick panel.
  await blur();
  await page.keyboard.press('s');
  await expect.poll(tools).toEqual({ activeTool: null, toolPanel: null });

  // Re-enter Pick for an actual click selection.
  await page.keyboard.press('s');
  await expect.poll(tools).toEqual({ activeTool: 'pick', toolPanel: 'pick' });

  const box = await viewportBox(page);
  const points = scanPoints(box, 20);
  let picked: { x: number; y: number } | null = null;
  for (const point of points.slice(0, 180)) {
    const onCanvas = await page.evaluate(
      ({ x, y }) => document.elementFromPoint(x, y)?.tagName === 'CANVAS',
      point,
    );
    if (!onCanvas) continue;
    await page.mouse.click(point.x, point.y);
    await page.waitForTimeout(35);
    if ((await getState(page)).selection.atomCount > 0) {
      picked = point;
      break;
    }
  }
  expect(picked, 'Pick mode should select a visible atom on click').not.toBeNull();
  const pickedPoint = picked!;

  await runCommand(page, 'deselect');
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(0);
  await runCommand(page, 'hide everything');
  // Let the cleared representation masks reach the Mol* projection.
  await page.waitForTimeout(900);

  // Clicking where a visible atom used to be must not select anything now.
  const probes = [
    pickedPoint,
    { x: pickedPoint.x + 6, y: pickedPoint.y },
    { x: pickedPoint.x - 6, y: pickedPoint.y },
    { x: pickedPoint.x, y: pickedPoint.y + 6 },
    { x: pickedPoint.x, y: pickedPoint.y - 6 },
  ];
  for (const point of probes) {
    await page.mouse.click(point.x, point.y);
    await page.waitForTimeout(40);
    expect(
      (await getState(page)).selection,
      `hidden atoms at ${point.x},${point.y} must not be pickable`,
    ).toEqual({ atomCount: 0, residueCount: 0 });
  }

  // Measure must not magnetise to hidden atoms either.
  await page.locator('[data-rail-tool="measure"]').click();
  await expect.poll(async () => (await getState(page)).activeTool).toBe('measure');
  const snap = await findSnap(page, () => true, [...probes, ...points.slice(0, 40)]);
  expect(snap).toBeNull();

  expect(pageErrors).toEqual([]);
});
