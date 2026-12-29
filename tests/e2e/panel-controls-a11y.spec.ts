import { expect, test, type Locator, type Page } from '@playwright/test';
import { getState, loadStructure, openApp } from './helpers';

/**
 * Panel controls accessibility (issue #73).
 *
 * Layout/zoom simulation choices:
 * - Narrow panel: viewport 390x844 (tool panel width is min(320px, 100vw - 76px)).
 * - 200% zoom: `document.body.style.zoom = '2'` on the 390px viewport. Bounding
 *   boxes are measured in visual-viewport CSS pixels via getBoundingClientRect()
 *   and compared against window.innerWidth (the visual viewport right edge).
 */

async function readDomain(page: Page) {
  return page.evaluate(async () => {
    const studio = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const esMod = await import(/* @vite-ignore */ String('/src/graphics/electrostatics/store.ts'));
    const session = studio.session as any;
    const view = session.getView();
    return {
      fov: view.graphics.camera.fov as number,
      ambient: view.graphics.lighting.ambientIntensity as number,
      projection: view.graphics.camera.projection as string,
      near: view.clipping.near as number,
      nearEnabled: Boolean(view.clipping.nearEnabled ?? view.clipping.nearActive),
      pdie: esMod.useElectrostaticsStore.getState().pdie as number,
      ph: esMod.useElectrostaticsStore.getState().ph as number,
      undoDepth: (session.undoStack?.length ?? 0) as number,
    };
  });
}

async function expectFocusRing(locator: Locator) {
  await expect(locator).toBeFocused();
  const style = await locator.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      outlineStyle: cs.outlineStyle,
      outlineWidth: Number.parseFloat(cs.outlineWidth) || 0,
      boxShadow: cs.boxShadow,
    };
  });
  const hasRing =
    (style.outlineStyle !== 'none' && style.outlineWidth >= 2) || style.boxShadow !== 'none';
  expect(hasRing, `expected visible focus indicator, got ${JSON.stringify(style)}`).toBe(true);
}

async function openViaRail(page: Page, railTool: string, panelSelector: string) {
  const button = page.locator(`[data-rail-tool="${railTool}"]`);
  await button.scrollIntoViewIfNeeded();
  if ((await button.getAttribute('aria-expanded')) !== 'true') {
    await button.click();
  }
  const panel = page.locator(panelSelector).first();
  await expect(panel).toBeVisible();
  // ToolPanel moves focus to its root section on mount so Tab stays inside.
  await expect
    .poll(() => panel.evaluate((el) => document.activeElement === el || el.contains(document.activeElement)))
    .toBe(true);
  return panel;
}

async function tabTo(page: Page, locator: Locator, maxTabs = 60) {
  for (let i = 0; i < maxTabs; i++) {
    if (await locator.evaluate((el) => document.activeElement === el)) return;
    const forward = await locator.evaluate((el) => {
      const active = document.activeElement;
      if (!active) return true;
      return Boolean(active.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    await page.keyboard.press(forward ? 'Tab' : 'Shift+Tab');
  }
  await expect(locator).toBeFocused();
}

async function replaceDraft(page: Page, text: string) {
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('Backspace');
  if (text) await page.keyboard.type(text);
}

test.describe('panel-controls-a11y keyboard', () => {
  test.beforeEach(async ({ page }) => {
    await page.route('**/capabilities', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ available: false, missing: ['apbs'], reasons: ['mocked unavailable'] }),
      }),
    );
  });

  test('Graphics (Lighting): Tab reachability, focus ring, draft commit/Escape, slider and radio arrows', async ({
    page,
  }) => {
    await openApp(page);
    await loadStructure(page);
    const panel = await openViaRail(page, 'lighting', 'section[data-tool-panel="lighting"]');

    const fov = page.getByTestId('gfx-fov');
    await expect(fov).toHaveAttribute('role', 'spinbutton');
    await expect(fov).toHaveAccessibleName('Field of view');
    await expect(page.getByRole('spinbutton', { name: 'Field of view' })).toHaveCount(1);

    await tabTo(page, fov);
    await expectFocusRing(fov);
    const d0 = await readDomain(page);
    const fovStr = await fov.inputValue();

    for (const bad of ['', '-', '1e', 'NaN', 'Infinity', '9999']) {
      await replaceDraft(page, bad);
      await page.keyboard.press('Enter');
      await expect(fov).toHaveAttribute('aria-invalid', 'true');
      expect((await readDomain(page)).fov).toBe(d0.fov);
      await page.keyboard.press('Escape');
      expect(await fov.getAttribute('aria-invalid')).toBeNull();
      expect(await fov.inputValue()).toBe(fovStr);
    }
    expect((await readDomain(page)).undoDepth).toBe(d0.undoDepth);

    await replaceDraft(page, '60');
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await readDomain(page)).fov).toBeCloseTo((60 * Math.PI) / 180, 5);
    await page.keyboard.press('Escape');

    const ambient = page.getByTestId('gfx-ambient-intensity');
    await expect(ambient).toHaveAttribute('role', 'slider');
    await expect(ambient).toHaveAccessibleName('Ambient intensity');
    await tabTo(page, ambient);
    await expectFocusRing(ambient);
    const a0 = (await readDomain(page)).ambient;
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => (await readDomain(page)).ambient).toBeGreaterThan(a0);

    const persp = page.getByTestId('graphics-projection-perspective');
    await tabTo(page, persp);
    await expectFocusRing(persp);
    await page.keyboard.press('ArrowRight');
    await expect(page.getByTestId('graphics-projection-orthographic')).toBeChecked();
    await expect.poll(async () => (await readDomain(page)).projection).toBe('orthographic');

    const switchLoc = page.getByTestId('silhouette-toggle');
    await tabTo(page, switchLoc, 120);
    await expectFocusRing(switchLoc);
    await expect(switchLoc).toHaveAttribute('role', 'switch');
    await expect(switchLoc).toHaveAccessibleName(/Silhouette/);
    const beforeSil = await switchLoc.isChecked();
    await page.keyboard.press('Space');
    await expect(switchLoc).toBeChecked({ checked: !beforeSil });

    expect(panel).toBeVisible();
  });

  test('Side View: keyboard switch, number draft Escape/commit and SVG handle slider', async ({
    page,
  }) => {
    await openApp(page);
    await loadStructure(page);
    await openViaRail(page, 'side-view', 'section[data-tool-panel="side-view"]');

    const nearSw = page.getByTestId('side-view-near-active');
    await tabTo(page, nearSw);
    await expect(nearSw).toHaveAttribute('role', 'switch');
    if (!(await nearSw.isChecked())) {
      await page.keyboard.press('Space');
      await expect(nearSw).toBeChecked();
    }

    const nearInput = page.getByTestId('side-view-near-input');
    await expect(nearInput).toHaveAttribute('role', 'spinbutton');
    await expect(nearInput).toHaveAccessibleName('Near offset (Å)');
    await tabTo(page, nearInput);
    await expectFocusRing(nearInput);

    const n0 = (await readDomain(page)).near;
    const nStr = await nearInput.inputValue();
    for (const bad of ['', '-', 'Infinity']) {
      await replaceDraft(page, bad);
      await page.keyboard.press('Enter');
      await expect(nearInput).toHaveAttribute('aria-invalid', 'true');
      expect((await readDomain(page)).near).toBe(n0);
      await page.keyboard.press('Escape');
      expect(await nearInput.inputValue()).toBe(nStr);
    }

    await replaceDraft(page, '7.5');
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await readDomain(page)).near).toBe(7.5);

    const handle = page.getByTestId('side-view-near-handle');
    await expect(handle).toHaveAttribute('role', 'slider');
    await tabTo(page, handle, 120);
    await expectFocusRing(handle);
    const n1 = (await readDomain(page)).near;
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => (await readDomain(page)).near).not.toBe(n1);

    expect((await getState(page)).viewerReady).toBe(true);
  });

  test('Electrostatics: keyboard parameter edits, disabled manual R and inert disabled Calculate', async ({
    page,
  }) => {
    let jobPosts = 0;
    await page.route('**/v1/electrostatics/**', (route) => {
      jobPosts += 1;
      return route.abort();
    });
    await openApp(page);
    await loadStructure(page);
    await openViaRail(page, 'electrostatics-surface', 'section[data-tool-panel="electrostatics-surface"]');

    const ph = page.getByTestId('es-ph');
    await expect(ph).toHaveAttribute('role', 'spinbutton');
    await expect(ph).toHaveAccessibleName('pH');
    await tabTo(page, ph);
    await expectFocusRing(ph);

    const p0 = (await readDomain(page)).ph;
    await replaceDraft(page, '-');
    await page.keyboard.press('Enter');
    await expect(ph).toHaveAttribute('aria-invalid', 'true');
    expect((await readDomain(page)).ph).toBe(p0);
    await page.keyboard.press('Escape');
    expect(await ph.inputValue()).toBe(String(p0));

    await replaceDraft(page, '7.4');
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await readDomain(page)).ph).toBe(7.4);

    const manualR = page.getByTestId('es-manual-r');
    await expect(manualR).toBeDisabled();
    const manualBefore = await manualR.inputValue();

    const calculate = page.getByTestId('es-calculate');
    await expect(calculate).toBeDisabled();
    // Native disabled button click() is a no-op; verify zero solver job submissions.
    await calculate.evaluate((b: HTMLButtonElement) => b.click());
    await page.waitForTimeout(200);
    expect(jobPosts).toBe(0);
    expect(await manualR.inputValue()).toBe(manualBefore);
    await expect(calculate).toBeDisabled();
  });

  test('Hydrophobicity: keyboard range draft commit/Escape and legend switch', async ({ page }) => {
    await openApp(page);
    await loadStructure(page);
    await openViaRail(page, 'hydrophobicity-surface', 'section[data-tool-panel="hydrophobicity-surface"]');

    const minInput = page.getByTestId('hydrophob-min');
    await expect(minInput).toHaveAttribute('role', 'spinbutton');
    await expect(minInput).toHaveAccessibleName('Min (hydrophilic)');
    await expect(minInput).toHaveAttribute('aria-describedby', /hydrophob-range-hint/);
    await tabTo(page, minInput);
    await expectFocusRing(minInput);

    await replaceDraft(page, '');
    await page.keyboard.press('Enter');
    await expect(minInput).toHaveAttribute('aria-invalid', 'true');
    await page.keyboard.press('Escape');
    expect(await minInput.inputValue()).toBe('-20');

    await replaceDraft(page, '-5');
    await page.keyboard.press('Enter');
    await expect(minInput).toHaveValue('-5');
    await expect(minInput).not.toHaveAttribute('aria-invalid', 'true');

    const sw = page.getByTestId('hydrophob-legend-toggle');
    await tabTo(page, sw, 120);
    await expect(sw).toHaveAttribute('role', 'switch');
    const checked = await sw.isChecked();
    await page.keyboard.press('Space');
    await expect(sw).toBeChecked({ checked: !checked });
  });
});

type RectRow = {
  id: string;
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
  present: boolean;
};

async function assertLayoutAndClick(
  page: Page,
  panelSelector: string,
  controlIds: string[],
  actionClick: () => Promise<void>,
  contextLabel: string,
) {
  const report = await page.evaluate(
    ({ pSelector, ids }) => {
      const panel = document.querySelector(pSelector);
      const rail = document.querySelector('[data-testid="left-rail"]');
      const railRect = rail?.getBoundingClientRect() ?? null;
      const panelRect = panel?.getBoundingClientRect() ?? null;
      const rects: RectRow[] = ids.map((id) => {
        const el =
          document.querySelector(`[data-testid="${id}"] input[role="switch"]`) ??
          document.querySelector(`[data-testid="${id}"] [role="radio"]`) ??
          document.querySelector(`[data-testid="${id}"]`) ??
          (document.getElementById(id) as HTMLElement | null);
        if (!el) {
          return { id, left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, present: false };
        }
        const r = el.getBoundingClientRect();
        return { id, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, present: true };
      });
      const overlaps: Array<[string, string]> = [];
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i];
          const b = rects[j];
          if (!a.present || !b.present || a.width === 0 || b.width === 0) continue;
          const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (w > 1 && h > 1) overlaps.push([a.id, b.id]);
        }
      }
      return {
        vw: window.innerWidth,
        panel: panelRect ? { left: panelRect.left, right: panelRect.right, width: panelRect.width } : null,
        railRight: railRect ? railRect.right : 0,
        rects,
        overlaps,
      };
    },
    { pSelector: panelSelector, ids: controlIds },
  );

  const issues: string[] = [];
  if (!report.panel) issues.push('panel missing');
  else if (report.panel.left < -0.5 || report.panel.right > report.vw + 0.5) {
    issues.push(`panel horizontally out of viewport: ${JSON.stringify(report.panel)} vs vw=${report.vw}`);
  }
  for (const r of report.rects) {
    if (r.present && r.width > 0 && r.left < report.railRight - 1) {
      issues.push(`${r.id} overlaps left rail (left=${r.left} < railRight=${report.railRight})`);
    }
    if (!r.present) issues.push(`${r.id} missing`);
    else if (r.left < -0.5 || r.right > report.vw + 0.5) {
      issues.push(`${r.id} outside viewport [${r.left}, ${r.right}] vs ${report.vw}`);
    }
  }
  if (report.overlaps.length > 0) issues.push(`overlaps: ${JSON.stringify(report.overlaps)}`);
  expect(issues, `${contextLabel}: ${issues.join('; ')}`).toEqual([]);

  // Real Playwright actionability click (scrolls into view, hit-target check, etc.).
  await actionClick();
}

test.describe('panel-controls-a11y narrow layout and 200% zoom', () => {
  test.beforeEach(async ({ page }) => {
    await page.route('**/capabilities', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ available: false, missing: ['apbs'], reasons: ['mocked unavailable'] }),
      }),
    );
  });

  async function runLayoutMatrix(page: Page, contextLabel: string) {
    await openApp(page);
    await loadStructure(page);

    // 1. Graphics
    await openViaRail(page, 'lighting', 'section[data-tool-panel="lighting"]');
    await assertLayoutAndClick(
      page,
      'section[data-tool-panel="lighting"]',
      [
        'graphics-projection-perspective',
        'gfx-fov',
        'gfx-ambient-intensity',
        'silhouette-toggle',
        'lighting-hex-apply',
        'graphics-reset',
      ],
      async () => {
        await page.getByTestId('graphics-reset').click();
        await page.getByRole('button', { name: 'Close Graphics panel' }).click();
      },
      `${contextLabel} graphics`,
    );

    // 2. Side View
    await openViaRail(page, 'side-view', 'section[data-tool-panel="side-view"]');
    await assertLayoutAndClick(
      page,
      'section[data-tool-panel="side-view"]',
      [
        'side-view-near-active',
        'side-view-near-input',
        'side-view-far-active',
        'side-view-far-input',
      ],
      async () => {
        await page.getByRole('button', { name: 'Close Side View panel' }).click();
      },
      `${contextLabel} side-view`,
    );

    // 3. Electrostatics
    await openViaRail(page, 'electrostatics-surface', 'section[data-tool-panel="electrostatics-surface"]');
    await assertLayoutAndClick(
      page,
      'section[data-tool-panel="electrostatics-surface"]',
      [
        'es-palette',
        'es-ph',
        'es-pdie',
        'es-manual-r',
        'es-open-solver-settings',
        'es-calculate',
      ],
      async () => {
        await page.getByTestId('es-open-solver-settings').click();
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: 'Close Electrostatics panel' }).click();
      },
      `${contextLabel} electrostatics`,
    );

    // 4. Hydrophobicity
    await openViaRail(page, 'hydrophobicity-surface', 'section[data-tool-panel="hydrophobicity-surface"]');
    await assertLayoutAndClick(
      page,
      'section[data-tool-panel="hydrophobicity-surface"]',
      [
        'hydrophob-min',
        'hydrophob-max',
        'hydrophob-legend-toggle',
        'hydrophob-toggle',
      ],
      async () => {
        await page.locator('[data-testid="hydrophob-legend-toggle"]').click();
        await page.getByRole('button', { name: 'Close Hydrophobicity panel' }).click();
      },
      `${contextLabel} hydrophobicity`,
    );
  }

  test('390x844 narrow panel: controls inside viewport, no overlap, Playwright-clickable', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    test.setTimeout(180_000);
    await runLayoutMatrix(page, '390px');
    await context.close();
  });

  test('200% CSS body zoom on 390x844 viewport: controls inside viewport, no overlap, Playwright-clickable', async ({
    browser,
  }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    test.setTimeout(180_000);
    await page.addInitScript(() => {
      window.addEventListener('DOMContentLoaded', () => {
        document.body.style.zoom = '2';
      });
    });
    await runLayoutMatrix(page, '200% zoom');
    await context.close();
  });
});
