import { expect, test, type Page } from '@playwright/test';
import { getState, loadStructure, openApp, runCommand } from './helpers';

async function openSideView(page: Page): Promise<void> {
  const panel = page.getByTestId('side-view-panel');
  if ((await panel.count()) === 0 || !(await panel.isVisible())) {
    await page.locator('[data-rail-tool="side-view"]').click();
  }
  await expect(panel).toBeVisible({ timeout: 15_000 });
}

async function liveCamera(page: Page): Promise<Record<string, any>> {
  return page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    return mod.studioApi.getLiveCameraState();
  });
}

async function runStudioCommand(page: Page, line: string): Promise<void> {
  await page.evaluate(async (command) => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    await mod.studioApi.executeCommand(command);
  }, line);
}

async function viewportMetrics(page: Page) {
  return page.locator('#molstudio-viewport').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height, canvases: document.querySelectorAll('canvas').length };
  });
}

/** Inspect Mol* representation `type.params.clip` plane objects on live rep cells. */
async function repClipObjects(page: Page): Promise<Array<{ invert: boolean; position: number[] }>> {
  return page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const plugin = (mod.session as any).viewer?.plugin;
    if (!plugin) return [];
    const out: Array<{ invert: boolean; position: number[] }> = [];
    for (const [ref, cell] of plugin.state.data.cells.entries()) {
      if (typeof ref !== 'string' || !ref.includes('/rep')) continue;
      const clip = (cell as any)?.transform?.params?.type?.params?.clip;
      if (clip && Array.isArray(clip.objects) && clip.objects.length > 0) {
        return clip.objects.map((o: any) => ({
          invert: Boolean(o.invert),
          position: Array.from(o.position as number[]),
        }));
      }
    }
    return out;
  });
}

function cameraDistance(c: Record<string, any>): number {
  return Math.hypot(
    c.position[0] - c.target[0],
    c.position[1] - c.target[1],
    c.position[2] - c.target[2],
  );
}

test.describe('Side View navigator (issue #22 section 2)', () => {
  test('AC1: open/close never changes viewport rect, camera pose or canvas count; controls are accessible', async ({ page }) => {
    await openApp(page);
    await loadStructure(page);

    const before = await viewportMetrics(page);
    const camBefore = await liveCamera(page);
    expect(camBefore).not.toBeNull();

    await openSideView(page);
    await expect(page.locator('[data-tool-panel="side-view"]')).toHaveCount(1);
    await expect(page.getByTestId('tool-panel-host')).toBeVisible();

    const openMetrics = await viewportMetrics(page);
    const openCam = await liveCamera(page);
    expect(openMetrics).toEqual(before);
    expect(openCam.position).toEqual(camBefore.position);
    expect(openCam.target).toEqual(camBefore.target);

    // No second canvas or WebGL context was added by the inline SVG view.
    await expect(page.getByTestId('side-view-svg')).toBeVisible();
    await page.screenshot({ path: '/tmp/e2-sideview-perspective.png' });
    await page.getByTestId('side-view-panel').screenshot({ path: '/tmp/e2-sideview-panel-only.png' });

    // Interactive controls have >=40x40 px CSS boxes and accessible labels.
    for (const testId of [
      'side-view-near-input', 'side-view-far-input',
      'side-view-near-active', 'side-view-far-active',
    ]) {
      const box = await page.getByTestId(testId).boundingBox();
      expect(box, testId).not.toBeNull();
      expect(box!.width, `${testId} width`).toBeGreaterThanOrEqual(40);
      expect(box!.height, `${testId} height`).toBeGreaterThanOrEqual(40);
    }
    await expect(page.getByTestId('side-view-near-input')).toHaveAttribute('role', 'spinbutton');
    await expect(page.getByTestId('side-view-near-active')).toHaveAttribute('role', 'switch');
    const closeBox = await page.getByRole('button', { name: 'Close Side View panel' }).boundingBox();
    expect(closeBox!.width).toBeGreaterThanOrEqual(40);
    expect(closeBox!.height).toBeGreaterThanOrEqual(40);

    await page.getByRole('button', { name: 'Close Side View panel' }).click();
    await expect(page.getByTestId('side-view-panel')).toBeHidden();

    const closedMetrics = await viewportMetrics(page);
    const closedCam = await liveCamera(page);
    expect(closedMetrics).toEqual(before);
    expect(closedCam.position).toEqual(camBefore.position);
    expect(closedCam.target).toEqual(camBefore.target);
  });

  test('AC2: reflects camera direction, FOV and clip commands within 1s, in sync with Mol* clip planes', async ({ page }) => {
    await openApp(page);
    await loadStructure(page);
    await openSideView(page);
    const svg = page.getByTestId('side-view-svg');

    // Live domain commands while the panel remains open.
    await runStudioCommand(page, 'clip near, 3');
    await expect.poll(async () => Number(await svg.getAttribute('data-near')), { timeout: 1000 }).toBe(3);
    await expect(svg).toHaveAttribute('data-near-active', 'true');
    await expect(svg).toHaveAttribute('data-far-active', 'false');
    await expect(page.getByTestId('side-view-near-plane')).toHaveAttribute('data-active', 'true');
    await expect(page.getByTestId('side-view-far-plane')).toHaveAttribute('data-active', 'false');
    await expect(page.getByTestId('side-view-clipping-value')).toContainText('clip near, 3');
    await expect(page.getByTestId('side-view-near-active')).toBeChecked();
    await expect(page.getByTestId('side-view-far-active')).not.toBeChecked();

    await runStudioCommand(page, 'clip slab, 4, 12');
    await expect.poll(async () => Number(await svg.getAttribute('data-near')), { timeout: 1000 }).toBe(4);
    await expect.poll(async () => Number(await svg.getAttribute('data-far')), { timeout: 1000 }).toBe(12);
    await expect(svg).toHaveAttribute('data-near-active', 'true');
    await expect(svg).toHaveAttribute('data-far-active', 'true');
    await expect(page.getByTestId('side-view-clipping-value')).toContainText('clip slab, 4, 12');
    await expect(page.locator('#molstudio-viewport')).toHaveAttribute('data-clipping', /4.*12/, { timeout: 2000 });

    // Mol* view clipping is projected as camera-relative rep clip plane objects:
    // near plane at tgt - fwd*near (inverted), far plane at tgt + fwd*far (non-inverted),
    // without rewriting camera hardware radius/clipFar.
    await expect.poll(async () => (await repClipObjects(page)).length, { timeout: 3000 }).toBe(2);
    const camForClip = await liveCamera(page);
    const pos = camForClip.position as number[];
    const tgt = camForClip.target as number[];
    const fwd = [tgt[0]! - pos[0]!, tgt[1]! - pos[1]!, tgt[2]! - pos[2]!];
    const len = Math.hypot(fwd[0]!, fwd[1]!, fwd[2]!);
    for (let i = 0; i < 3; i++) fwd[i] = fwd[i]! / len;
    const objs = await repClipObjects(page);
    const nearObj = objs.find((o) => o.invert)!;
    const farObj = objs.find((o) => !o.invert)!;
    expect(nearObj).toBeTruthy();
    expect(farObj).toBeTruthy();
    for (let i = 0; i < 3; i++) {
      expect(nearObj.position[i]!).toBeCloseTo(tgt[i]! - fwd[i]! * 4, 3);
      expect(farObj.position[i]!).toBeCloseTo(tgt[i]! + fwd[i]! * 12, 3);
    }

    // Pose and FOV changes reflect promptly (position vector with known direction).
    await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      mod.studioApi.setLiveCameraState({ position: [100, 0, 0], target: [0, 0, 0], up: [0, 1, 0], fov: Math.PI / 3 });
    });
    await expect(page.getByTestId('side-view-fov-value')).toHaveText('60.0°', { timeout: 1000 });
    await expect(page.getByTestId('side-view-distance-readout')).toHaveText('100.0 Å', { timeout: 1000 });
    await expect(page.getByTestId('side-view-azimuth-readout')).toHaveText('90.0°', { timeout: 1000 });
    await expect.poll(async () => Number(await svg.getAttribute('data-azimuth')), { timeout: 1000 }).toBeCloseTo(90, 1);

    // `clip off` via studio command updates active flags and command text.
    await runStudioCommand(page, 'clip off');
    await expect(page.getByTestId('side-view-clipping-value')).toContainText('clip off', { timeout: 1000 });
    await expect(page.getByTestId('side-view-near-plane')).toHaveAttribute('data-active', 'false');
    await expect(svg).toHaveAttribute('data-near-active', 'false');
    await expect(svg).toHaveAttribute('data-far-active', 'false');
    await expect.poll(async () => (await repClipObjects(page)).length, { timeout: 2000 }).toBe(0);

    // Real command bar `clip` commands update store and Side View (reopened after
    // command bar's Escape-to-dismiss behaviour closes pinned panels).
    await runCommand(page, 'clip far, 20');
    await expect.poll(async () => {
      const c = (await getState(page)).clipping;
      return { enabled: c.enabled, mode: c.mode, far: c.far };
    }).toEqual({ enabled: true, mode: 'far', far: 20 });
    await openSideView(page);
    await expect(page.getByTestId('side-view-clipping-value')).toContainText('clip far, 20');
    await expect(page.getByTestId('side-view-far-plane')).toHaveAttribute('data-active', 'true');
    await expect(page.getByTestId('side-view-near-plane')).toHaveAttribute('data-active', 'false');

    // Camera orbit command via command bar reflects on reopen too.
    await runCommand(page, 'turn y, 40');
    await openSideView(page);
    await expect.poll(async () => Number(await svg.getAttribute('data-azimuth')), { timeout: 1500 }).not.toBeCloseTo(90, 0);
  });

  test('AC3: numeric, keyboard, switch and SVG pointer edits update the main camera/clipping without loops', async ({ page }) => {
    await openApp(page);
    await loadStructure(page);
    await openSideView(page);
    const svg = page.getByTestId('side-view-svg');

    // Numeric slab input commits on blur via setClipping and updates Mol* + readout.
    await runStudioCommand(page, 'clip near, 4');
    await expect.poll(async () => (await getState(page)).clipping.near, { timeout: 2000 }).toBe(4);
    const nearInput = page.getByTestId('side-view-near-input');
    await nearInput.click();
    await nearInput.fill('7.5');
    await nearInput.blur();
    await expect.poll(async () => (await getState(page)).clipping.near, { timeout: 2000 }).toBe(7.5);
    await expect(page.locator('#molstudio-viewport')).toHaveAttribute('data-clipping', /7\.5/, { timeout: 2000 });

    // Independent far-plane switch enables far clipping without moving near.
    await page.getByTestId('side-view-far-active').click();
    await expect(svg).toHaveAttribute('data-far-active', 'true');
    expect((await getState(page)).clipping.near).toBe(7.5);

    // Eye keyboard translation along forward: target fixed, distance reduced by ~2 Å,
    // no azimuth orbit.
    const eye = page.getByTestId('side-view-eye-handle');
    await eye.focus();
    const camBeforeKey = await liveCamera(page);
    const distBeforeKey = cameraDistance(camBeforeKey);
    const azBeforeKey = Number(await svg.getAttribute('data-azimuth'));
    await page.keyboard.press('ArrowRight');
    await expect.poll(async () => cameraDistance(await liveCamera(page)), { timeout: 2000 }).toBeCloseTo(distBeforeKey - 2, 1);
    const camAfterKey = await liveCamera(page);
    for (let i = 0; i < 3; i++) {
      expect(camAfterKey.target[i]).toBeCloseTo(camBeforeKey.target[i], 4);
    }
    expect(Number(await svg.getAttribute('data-azimuth'))).toBeCloseTo(azBeforeKey, 0);

    // Real mouse drag on the near plane handle commits clipping once on release.
    await runStudioCommand(page, 'clip slab, 8, 24');
    await expect.poll(async () => Number(await svg.getAttribute('data-near')), { timeout: 1000 }).toBe(8);
    await expect.poll(async () => Number(await svg.getAttribute('data-far')), { timeout: 1000 }).toBe(24);
    // Focusing numeric inputs further down the panel scrolls the inner scroll
    // region; bring the SVG (and its handles) back into the visible viewport.
    await svg.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const nearHandle = page.getByTestId('side-view-near-handle');
    await expect(nearHandle).toBeVisible();
    const nearBox = await nearHandle.locator('.ms-sv-hit-area').boundingBox();
    expect(nearBox).not.toBeNull();
    const eventsBefore = (await getState(page)).events.length;
    const sx = nearBox!.x + nearBox!.width / 2;
    const sy = nearBox!.y + nearBox!.height / 2;
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    await page.mouse.move(sx - 28, sy, { steps: 8 });
    // Still dragging: domain command has NOT committed yet.
    expect((await getState(page)).clipping.near).toBe(8);
    await page.mouse.up();
    await expect.poll(async () => (await getState(page)).clipping.near, { timeout: 2000 }).toBeGreaterThan(8);
    // Dragging near left (toward eye) increases near depth; far is not pushed.
    const clipAfterDrag = await getState(page).then((s) => s.clipping);
    expect(clipAfterDrag.near).toBeGreaterThan(8);
    expect(clipAfterDrag.far).toBe(24);
    const eventsAdded = (await getState(page)).events.slice(eventsBefore).filter((e) => e.command === 'clip').length;
    expect(eventsAdded).toBe(1);

    // Feedback-loop check: once interactions settle, idle polling issues zero camera writes.
    const idleWrites = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const api = mod.studioApi;
      const original = api.setLiveCameraState.bind(api);
      let writes = 0;
      api.setLiveCameraState = (patch: Record<string, unknown>) => {
        writes += 1;
        original(patch);
      };
      try {
        await new Promise((resolve) => setTimeout(resolve, 650));
      } finally {
        delete api.setLiveCameraState;
      }
      return writes;
    });
    expect(idleWrites).toBe(0);
    expect(eventsBefore).toBeGreaterThanOrEqual(0);
  });

  test('AC4: scene capture/recall restores camera and clipping and Side View reflects restored values', async ({ page }) => {
    await openApp(page);
    await loadStructure(page);
    await openSideView(page);

    const pose = { position: [44, 28, 68], target: [2, -3, 4], up: [0, 1, 0], fov: Math.PI / 3 };
    await page.evaluate(async (p) => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      mod.studioApi.setLiveCameraState(p);
      await mod.studioApi.executeCommand('clip slab, 4.5, 13');
    }, pose);

    await expect(page.getByTestId('side-view-fov-value')).toHaveText('60.0°', { timeout: 2000 });
    await expect(page.getByTestId('side-view-clipping-value')).toContainText('clip slab, 4.5, 13');
    const savedCam = await liveCamera(page);
    const sceneId = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      return mod.studioApi.captureScene('sv-roundtrip');
    });
    expect(sceneId).toBeTruthy();

    // Mutate both camera and clipping away from the captured values.
    await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      mod.studioApi.setLiveCameraState({ position: [-30, 90, 120], target: [0, 0, 0], fov: Math.PI / 4 });
      await mod.studioApi.executeCommand('clip off');
    });
    await expect(page.getByTestId('side-view-clipping-value')).toContainText('clip off', { timeout: 2000 });
    await expect.poll(async () => Number((await liveCamera(page)).position[0]), { timeout: 2000 }).toBeCloseTo(-30, 1);

    // Recall while Side View stays open.
    await page.evaluate(async (id) => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      await mod.studioApi.recallScene(id);
    }, sceneId);

    await expect.poll(async () => {
      const c = await liveCamera(page);
      return Math.hypot(c.position[0] - pose.position[0], c.position[1] - pose.position[1], c.position[2] - pose.position[2]);
    }, { timeout: 8000 }).toBeLessThan(0.2);
    await expect.poll(async () => (await getState(page)).clipping, { timeout: 3000 }).toEqual({
      enabled: true, mode: 'slab', near: 4.5, far: 13,
    });

    await expect(page.getByTestId('side-view-svg')).toHaveAttribute('data-near', '4.5', { timeout: 2000 });
    await expect(page.getByTestId('side-view-svg')).toHaveAttribute('data-far', '13');
    await expect(page.getByTestId('side-view-clipping-value')).toContainText('clip slab, 4.5, 13');
    await expect(page.getByTestId('side-view-fov-value')).toHaveText('60.0°', { timeout: 2000 });
    await expect.poll(async () => Number(await page.getByTestId('side-view-svg').getAttribute('data-distance')), { timeout: 2000 }).toBeCloseTo(
      Math.hypot(savedCam.position[0] - savedCam.target[0], savedCam.position[1] - savedCam.target[1], savedCam.position[2] - savedCam.target[2]),
      0,
    );
    await page.screenshot({ path: '/tmp/e2-sideview-restored.png' });
  });

  test('AC5: works in perspective and orthographic modes with parallel, non-converging bounds', async ({ page }) => {
    await openApp(page);
    await loadStructure(page);
    await openSideView(page);

    const frustum = page.getByTestId('side-view-frustum');
    await expect(frustum).toHaveAttribute('data-projection', 'perspective');
    await expect(frustum).toHaveAttribute('data-vertex-count', '3');
    expect((await frustum.getAttribute('points'))!.trim().split(/\s+/)).toHaveLength(3);
    await expect(page.getByTestId('side-view-projection-label')).toHaveText('Perspective');

    await runCommand(page, 'set orthoscopic, on');
    await openSideView(page);
    await expect.poll(async () => (await getState(page)).cameraMode, { timeout: 3000 }).toBe('orthographic');
    await expect(page.getByTestId('side-view-svg')).toHaveAttribute('data-mode', 'orthographic', { timeout: 2000 });
    await expect(frustum).toHaveAttribute('data-projection', 'orthographic');
    await expect(frustum).toHaveAttribute('data-vertex-count', '4');
    await expect(page.getByTestId('side-view-projection-label')).toHaveText('Orthographic');

    const orthoPoints = (await frustum.getAttribute('points'))!.trim().split(/\s+/).map((p) => p.split(',').map(Number));
    expect(orthoPoints).toHaveLength(4);
    expect(orthoPoints[0]![1]).toBeCloseTo(orthoPoints[1]![1]!, 1); // top edge parallel to axis
    expect(orthoPoints[2]![1]).toBeCloseTo(orthoPoints[3]![1]!, 1); // bottom edge parallel to axis
    expect(Math.abs(orthoPoints[0]![1]! - orthoPoints[2]![1]!)).toBeGreaterThan(10);

    // Clipping planes also work in orthographic mode.
    await runStudioCommand(page, 'clip slab, 5, 16');
    await expect(page.getByTestId('side-view-clipping-value')).toContainText('clip slab, 5, 16', { timeout: 1000 });
    await page.screenshot({ path: '/tmp/e2-sideview-orthographic.png' });

    // Switch back through camera projection command.
    await runCommand(page, 'set orthoscopic, off');
    await openSideView(page);
    await expect(page.getByTestId('side-view-svg')).toHaveAttribute('data-mode', 'perspective', { timeout: 3000 });
    await expect(frustum).toHaveAttribute('data-projection', 'perspective');
    await expect(frustum).toHaveAttribute('data-vertex-count', '3');
    await expect(page.getByTestId('side-view-projection-label')).toHaveText('Perspective');
  });
});
