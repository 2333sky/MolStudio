import { expect, test, type Page } from '@playwright/test';
import {
  findSnap,
  getState,
  loadStructure,
  openApp,
  runCommand,
  runScript,
  scanPoints,
  viewportBox,
} from './helpers';

interface CameraState {
  position: number[];
  target: number[];
  radius: number;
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

function vecDistance(a: number[], b: number[]): number {
  return Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
}

/** Camera transitions can be slow under SwiftShader/CPU contention (poll), so give them headroom. */
const CAMERA_CHANGE_TIMEOUT = 15_000;

/**
 * Dispatch two left clicks back-to-back over CDP without awaiting renderer
 * processing between them. Under SwiftShader the first click's selection
 * render can block the main thread for seconds; awaiting `page.mouse.click`
 * would delay the second input event itself, so the pair would no longer fall
 * inside the 250 ms double-click window. Sending the CDP inputs together keeps
 * their event timestamps close, like a real user's double click.
 */
async function fastDoubleClick(page: Page, x: number, y: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const send = (type: 'mousePressed' | 'mouseReleased', clickCount: number) =>
    cdp.send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: 'left',
      buttons: type === 'mousePressed' ? 1 : 0,
      clickCount,
    });
  await Promise.all([
    send('mousePressed', 1),
    send('mouseReleased', 1),
    send('mousePressed', 2),
    send('mouseReleased', 2),
  ]);
  await cdp.detach();
}

function cameraDelta(a: CameraState, b: CameraState): number {
  return (
    vecDistance(a.position, b.position) +
    vecDistance(a.target, b.target) +
    Math.abs(a.radius - b.radius)
  );
}

/**
 * Wait for Mol*'s camera transition to finish and the camera state to hold
 * still. Transitions are time-based; under CPU load a fixed sleep can sample
 * mid-animation and make the snapshot comparison flaky.
 */
async function waitForCameraIdle(page: Page): Promise<CameraState> {
  await page.waitForTimeout(100);
  let previous = await cameraSnapshot(page);
  let stableSamples = 0;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(100);
    const idle = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
      const viewer = (mod.session as any).viewer;
      const transition = viewer?.plugin?.canvas3d?.camera?.transition;
      return !transition || transition.inTransition === false;
    });
    const current = await cameraSnapshot(page);
    if (idle && cameraDelta(current, previous) < 0.01) {
      stableSamples += 1;
    } else {
      stableSamples = 0;
    }
    previous = current;
    if (stableSamples >= 3) return current;
  }
  throw new Error('Viewer camera did not settle');
}

async function undoDepth(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
    return (mod.session as any).undoStack.length as number;
  });
}

async function xrayCount(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
    const viewer = (mod.session as any).viewer;
    const refs = viewer?.xrayRefs;
    if (Array.isArray(refs)) return refs.length;
    if (refs && typeof refs.size === 'number') return refs.size;
    return 0;
  });
}

/** Read Measure hover/X-Ray state straight from the session/adapter. */
async function measureTransients(page: Page): Promise<{
  snap: unknown;
  xrayPeek: boolean;
  xrayRefs: number;
}> {
  return page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
    const session = (mod as any).session;
    const view = session.getView();
    const refs = session.viewer?.xrayRefs;
    const count = Array.isArray(refs)
      ? refs.length
      : refs && typeof refs.size === 'number'
        ? refs.size
        : 0;
    return { snap: view.snap, xrayPeek: Boolean(view.xrayPeek), xrayRefs: count };
  });
}

async function isCanvasPoint(page: Page, point: { x: number; y: number }): Promise<boolean> {
  return page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.tagName === 'CANVAS',
    point,
  );
}

/** Find a rendered atom by Shift+clicking (Modern add-to-selection) and undo it. */
async function findAtomPoint(page: Page): Promise<{ x: number; y: number }> {
  const box = await viewportBox(page);
  const points = scanPoints(box, 20);
  for (const point of points.slice(0, 180)) {
    if (!(await isCanvasPoint(page, point))) continue;
    await page.keyboard.down('Shift');
    await page.mouse.click(point.x, point.y);
    await page.keyboard.up('Shift');
    await page.waitForTimeout(35);
    if ((await getState(page)).selection.atomCount > 0) {
      await page.getByRole('button', { name: 'Undo' }).click();
      await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(0);
      return point;
    }
  }
  throw new Error('Could not find a clickable atom on the viewport');
}

/**
 * Find a canvas point that hits no atom under the current camera. The camera
 * moves during the tests (focus zooms in), so a fixed corner can land on the
 * structure; ask the viewer's own hit test before clicking.
 */
async function blankPoint(page: Page): Promise<{ x: number; y: number }> {
  const box = await viewportBox(page);
  const candidates: Array<{ x: number; y: number }> = [
    { x: box.x + 40, y: box.y + 70 },
    { x: box.x + box.width - 40, y: box.y + 70 },
    { x: box.x + 40, y: box.y + box.height - 70 },
    { x: box.x + box.width - 40, y: box.y + box.height - 70 },
  ];
  for (let gy = 0.12; gy <= 0.88; gy += 0.19) {
    for (let gx = 0.08; gx <= 0.92; gx += 0.14) {
      candidates.push({
        x: Math.round(box.x + box.width * gx),
        y: Math.round(box.y + box.height * gy),
      });
    }
  }
  for (const candidate of candidates) {
    const blank = await page.evaluate(async ({ x, y }) => {
      if (document.elementFromPoint(x, y)?.tagName !== 'CANVAS') return false;
      const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
      const viewer = (mod.session as any).viewer;
      if (!viewer || typeof viewer.identifyHit !== 'function') return false;
      return !viewer.identifyHit(x, y, x, y);
    }, candidate);
    if (blank) return candidate;
  }
  throw new Error('Could not find a blank canvas point');
}

/**
 * Find a canvas point that hits an atom using the viewer's own picker. This is
 * much cheaper than clicking a grid and is used to check that the next click
 * after a navigation drag still reaches Mol*.
 */
async function findAtomPointByHit(
  page: Page, excludeResidue?: string,
): Promise<{ x: number; y: number; objectId: string; residueKey: string }> {
  const box = await viewportBox(page);
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  // A native FocusLoci click on an atom right next to the camera target barely
  // moves the camera. Pick the farthest hit that is clearly off-centre instead,
  // so a successful click produces a large, unambiguous camera change.
  const points = scanPoints(box, 12)
    .map((point) => ({ point, distance: Math.hypot(point.x - cx, point.y - cy) }))
    .filter(({ distance }) => distance >= 80)
    .sort((a, b) => b.distance - a.distance)
    .map(({ point }) => point);
  const found = await page.evaluate(
    async ({ candidates, origin, excluded }) => {
      const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
      const viewer = (mod.session as any).viewer;
      if (!viewer || typeof viewer.identifyHit !== 'function') return null;
      const canvas = viewer.plugin.canvas3dContext.canvas;
      const rect = canvas.getBoundingClientRect();
      for (const point of candidates) {
        if (document.elementFromPoint(point.x, point.y)?.tagName !== 'CANVAS') continue;
        const hitAt = (dx: number, dy: number) => viewer.identifyHit(
          point.x + dx, point.y + dy, point.x + dx - origin.x, point.y + dy - origin.y,
        );
        // Avoid silhouette/bond boundaries where a neighbouring pixel or
        // delayed frame can resolve to a different representation.
        const hit = hitAt(0, 0);
        if (!hit) continue;
        const residueOf = (h: any) => viewer.records.get(h.objectId)?.atoms.find((a: any) => a.key === h.key)?.residueKey;
        const residueKey = residueOf(hit);
        if (!residueKey || `${hit.objectId}:${residueKey}` === excluded) continue;
        // Use an element hit for this one-residue test. A peptide bond can
        // legitimately focus both endpoint residues in Mol*; its adapter
        // mapping is covered by the separate bond regression.
        const picked = viewer.plugin.canvas3d.identify([point.x - rect.left, point.y - rect.top]);
        const lociKind = viewer.plugin.canvas3d.getLoci(picked?.id)?.loci?.kind;
        // PyMOL-aligned sticks draw bond cylinders only (stick_ball=false), so an
        // atom resolved by the adapter's nearest-endpoint mapping arrives as bond-loci.
        if (lociKind !== 'element-loci' && lociKind !== 'bond-loci') continue;
        if ([[-1, 0], [1, 0], [0, -1], [0, 1]].every(([dx, dy]) => {
          const neighbor = hitAt(dx!, dy!);
          return neighbor && neighbor.objectId === hit.objectId && residueOf(neighbor) === residueKey;
        })) return { ...point, objectId: hit.objectId as string, residueKey: residueKey as string };
      }
      return null;
    },
    { candidates: points, origin: { x: box.x, y: box.y }, excluded: excludeResidue },
  );
  if (!found) throw new Error('Could not find a pickable atom point at least 80px from the viewport centre');
  return found;
}

/** Check both the domain residue and native focus, not just camera motion
 * (a blank click resetting the camera can also move it). */
async function selectedResidues(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
    const session = mod.session as any;
    const residues = new Set<string>();
    for (const [id, keys] of session.domain.currentSelection) {
      for (const atom of session.viewer.records.get(id)?.atoms ?? []) {
        if (keys.has(atom.key)) residues.add(`${id}:${atom.residueKey}`);
      }
    }
    return [...residues].sort();
  });
}

async function nativeFocusedResidues(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
    const viewer = (mod.session as any).viewer;
    const loci = viewer.plugin?.managers.structure.focus.current?.loci;
    const keys = loci && viewer.keysFromLoci(loci);
    if (!keys) return [];
    const residues = new Set<string>();
    for (const atom of viewer.records.get(keys.objectId)?.atoms ?? []) {
      if (keys.keys.has(atom.key)) residues.add(`${keys.objectId}:${atom.residueKey}`);
    }
    return [...residues].sort();
  });
}

/**
 * Projected page coordinates of MK1 ligand atoms using the viewer's existing
 * read-only `projectAtom` projection. Points are ordered so atoms farther from
 * any polymer CA come first (avoiding the 24 px CA magnet stealing the label).
 * Every candidate is still verified by a real mouse move + snap-label DOM read.
 */
async function ligandSnapCandidates(page: Page): Promise<Array<{ x: number; y: number }>> {
  return page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
    const viewer = (mod as any).session?.viewer;
    const container = document.querySelector('#molstudio-viewport') as HTMLElement | null;
    if (!viewer || !container || typeof viewer.projectAtom !== 'function') return [];
    const rect = container.getBoundingClientRect();
    const caPositions: Array<{ x: number; y: number }> = [];
    const ligandPositions: Array<{ cssX: number; cssY: number; nearestCa: number }> = [];
    for (const [objectId, record] of (viewer.records as Map<string, any>).entries()) {
      for (const atom of record.atoms as any[]) {
        if (atom.resn === 'MK1' && !atom.isHydrogen) {
          const p = viewer.projectAtom(objectId, atom.key);
          if (p) ligandPositions.push({ cssX: p.x, cssY: p.y, nearestCa: Infinity });
        } else if (atom.isPolymer && atom.name === 'CA') {
          const p = viewer.projectAtom(objectId, atom.key);
          if (p) caPositions.push(p);
        }
      }
    }
    for (const item of ligandPositions) {
      for (const ca of caPositions) {
        item.nearestCa = Math.min(item.nearestCa, Math.hypot(ca.x - item.cssX, ca.y - item.cssY));
      }
    }
    ligandPositions.sort((a, b) => b.nearestCa - a.nearestCa);
    const offsets = [
      [0, 0],
      [3, 0],
      [-3, 0],
      [0, 3],
      [0, -3],
      [6, 0],
      [-6, 0],
      [0, 6],
      [0, -6],
    ];
    const candidates: Array<{ x: number; y: number }> = [];
    for (const item of ligandPositions) {
      for (const [dx, dy] of offsets) {
        const x = Math.round(rect.left + item.cssX + dx!);
        const y = Math.round(rect.top + item.cssY + dy!);
        if (x <= rect.left || x >= rect.right || y <= rect.top || y >= rect.bottom) continue;
        if (document.elementFromPoint(x, y)?.tagName === 'CANVAS') candidates.push({ x, y });
      }
    }
    return candidates;
  });
}

/** Atom under a canvas point, resolved the way the adapter resolves a click. */
async function hitAt(
  page: Page,
  point: { x: number; y: number },
): Promise<{ objectId: string; key: string } | null> {
  const box = await viewportBox(page);
  return page.evaluate(
    async ({ x, y, box }) => {
      if (document.elementFromPoint(x, y)?.tagName !== 'CANVAS') return null;
      const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
      const viewer = (mod.session as any).viewer;
      const hit =
        viewer?.identifyHit?.(x, y, x - box.x, y - box.y) ??
        viewer?.pickAtomAt?.(x - box.x, y - box.y) ??
        null;
      return hit ? { objectId: hit.objectId, key: hit.key } : null;
    },
    { x: point.x, y: point.y, box },
  );
}

/** Page coordinates an atom currently projects to. */
async function projectAtom(
  page: Page,
  hit: { objectId: string; key: string },
): Promise<{ x: number; y: number }> {
  const box = await viewportBox(page);
  const projected = await page.evaluate(
    async ({ hit, box }) => {
      const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
      const proj = (mod.session as any).viewer.projectAtom(hit.objectId, hit.key);
      return proj ? { x: proj.x + box.x, y: proj.y + box.y } : null;
    },
    { hit, box },
  );
  if (!projected) throw new Error(`Atom ${hit.key} does not project into the viewport`);
  return projected;
}

/** Wheel click without any pointer travel. */
async function wheelClick(page: Page, point: { x: number; y: number }): Promise<void> {
  await page.mouse.move(point.x, point.y);
  await page.mouse.down({ button: 'middle' });
  await page.mouse.up({ button: 'middle' });
  await page.waitForTimeout(250);
}

/** Nearest canvas point around `from` that resolves to no atom at all. */
async function blankPointNear(page: Page, from: { x: number; y: number }): Promise<{ x: number; y: number }> {
  for (let dy = 0; dy <= 160; dy += 20) {
    for (const sign of [1, -1]) {
      for (let dx = 20; dx <= 200; dx += 20) {
        const candidate = { x: Math.round(from.x + dx), y: Math.round(from.y + dy * sign) };
        if (!(await isCanvasPoint(page, candidate))) continue;
        if ((await hitAt(page, candidate)) === null) return candidate;
      }
    }
  }
  throw new Error('No blank canvas point next to the atom');
}

async function prepareStructure(page: Page): Promise<void> {
  await openApp(page);
  await loadStructure(page, '1hsg.pdb');
  await runScript(page, ['hide everything', 'show cartoon, polymer', 'show sticks, resn MK1', 'zoom resn MK1, 8']);
  await waitForCameraIdle(page);
}

test('Modern preset selects the residue natively, focuses, clears on blank and adds on Shift+click', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await prepareStructure(page);
  const atom = await findAtomPoint(page);
  const initial = await cameraSnapshot(page);
  const depthBefore = await undoDepth(page);

  // Shift+click adds the clicked residue to (sele) with a single undo step and
  // does not move the camera.
  await page.keyboard.down('Shift');
  await page.mouse.click(atom.x, atom.y);
  await page.keyboard.up('Shift');
  const afterShiftSelection = await getState(page);
  expect(afterShiftSelection.selection.atomCount).toBeGreaterThan(0);
  expect(afterShiftSelection.selection.residueCount).toBe(1);
  expect(await undoDepth(page)).toBe(depthBefore + 1);
  await page.waitForTimeout(120);
  expect(cameraDelta(await cameraSnapshot(page), initial)).toBeLessThan(0.05);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(0);

  // Plain Modern click mirrors native Mol*: the clicked residue goes into
  // (sele) with one undo step while the native Camera.FocusLoci behavior
  // focuses it (and the native focus representation shows its surroundings).
  const focusedBefore = await cameraSnapshot(page);
  await page.mouse.click(atom.x, atom.y);
  await expect
    .poll(async () => (await getState(page)).selection.atomCount)
    .toBeGreaterThan(0);
  let state = await getState(page);
  expect(state.selection.residueCount).toBe(1);
  expect(await undoDepth(page)).toBe(depthBefore + 1);
  await expect
    .poll(async () => cameraDelta(await cameraSnapshot(page), focusedBefore), { timeout: CAMERA_CHANGE_TIMEOUT })
    .toBeGreaterThan(0.5);
  const focused = await waitForCameraIdle(page);
  expect(cameraDelta(focused, initial)).toBeGreaterThan(0.5);

  // Blank click deselects everything (one undo step) and resets the native
  // camera to the whole visible scene. The reset fits the scene rather than
  // returning to the earlier ligand zoom, so verify it differs from the
  // focused view and is deterministic when repeated after a manual zoom.
  const blank = await blankPoint(page);
  await page.mouse.click(blank.x, blank.y);
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(0);
  const reset = await waitForCameraIdle(page);
  state = await getState(page);
  expect(state.selection).toEqual({ atomCount: 0, residueCount: 0 });
  expect(cameraDelta(reset, focused)).toBeGreaterThan(0.5);
  expect(reset.radius).toBeGreaterThan(focused.radius);
  expect(await undoDepth(page)).toBe(depthBefore + 2);

  await page.mouse.move(blank.x, blank.y);
  await page.mouse.wheel(0, 400);
  const zoomed = await waitForCameraIdle(page);
  expect(cameraDelta(zoomed, reset)).toBeGreaterThan(0.1);
  await page.mouse.click(blank.x, blank.y);
  const resetAgain = await waitForCameraIdle(page);
  expect(cameraDelta(resetAgain, reset)).toBeLessThan(0.05);
  expect((await getState(page)).selection).toEqual({ atomCount: 0, residueCount: 0 });
  // (sele) was already empty: the second blank click adds no undo entry.
  expect(await undoDepth(page)).toBe(depthBefore + 2);

  expect(pageErrors).toEqual([]);
});

test('Pick atom marks exactly one native Mol* element, not its whole residue', async ({ page }) => {
  test.setTimeout(180_000);
  await prepareStructure(page);
  // Use atom-resolved sticks: cartoon geometry can represent whole residues.
  await runScript(page, ['hide everything', 'show sticks, resn MK1', 'zoom resn MK1, 8']);
  await waitForCameraIdle(page);
  const rail = page.locator('[data-rail-tool="pick"]');
  const nativeCount = () => page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
    return (mod.session as any).viewer?.plugin?.managers?.structure?.selection?.stats?.elementCount ?? -1;
  });

  await rail.click();
  await page.locator('[data-pick-granularity="atom"]').click();
  await expect.poll(async () => (await getState(page)).activeTool).toBe('pick');
  const point = await findAtomPointByHit(page);
  await page.mouse.click(point.x, point.y);
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(1);
  await expect.poll(nativeCount).toBe(1);

  // The same displayed atom in residue mode expands in the domain, and the
  // native mark must contain exactly the same number of elements.
  await rail.click();
  await page.locator('[data-pick-granularity="residue"]').click();
  await page.mouse.click(point.x, point.y);
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBeGreaterThan(1);
  const residueAtoms = (await getState(page)).selection.atomCount;
  await expect.poll(nativeCount).toBe(residueAtoms);
  await runCommand(page, 'deselect');
  await expect.poll(nativeCount).toBe(0);
});

test('Cartoon atom selection has a non-pickable native sphere that tracks selection and visibility', async ({ page }) => {
  test.setTimeout(180_000);
  await prepareStructure(page);
  await runScript(page, ['hide everything', 'show cartoon, polymer', 'zoom polymer, 8']);
  await waitForCameraIdle(page);
  const markerState = () => page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
    const viewer = (mod.session as any).viewer;
    const markers: { key: string; xyz: number[] }[] = [];
    let pickable = false;
    let valid = true;
    for (const [id, node] of viewer.annotationNodes) {
      if (!id.startsWith('atom-selection:')) continue;
      const repr = viewer.plugin.state.data.cells.get(node.refs[0])?.obj?.data;
      const shape = repr?.sourceData?.data;
      if (!shape || shape.geometry.kind !== 'spheres' || !repr.repr) {
        valid = false;
        continue;
      }
      pickable ||= repr.repr.state.pickable;
      for (const marker of shape.sourceData) {
        markers.push({ key: marker.label, xyz: [marker.x, marker.y, marker.z] });
      }
    }
    // The sphere is at the original picked atom, not a residue centroid.
    const selected = viewer.plugin.managers.structure.selection.stats.elementCount;
    let coordinatesMatch = true;
    for (const marker of markers) {
      const record = [...viewer.records.values()].find((r: any) => r.posByKey.has(marker.key)) as any;
      const pos = record?.posByKey.get(marker.key);
      coordinatesMatch &&= Boolean(pos && marker.xyz.every((v, i) => Math.abs(v - [pos.x, pos.y, pos.z][i]) < 1e-5));
    }
    return { count: markers.length, selected, pickable, valid, coordinatesMatch };
  });

  await page.locator('[data-rail-tool="pick"]').click();
  await page.locator('[data-pick-granularity="atom"]').click();
  const point = await findAtomPointByHit(page);
  await page.mouse.click(point.x, point.y);
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(1);
  // Cartoon-only single-atom selection renders a subtle 0.25 Å PyMOL dot and
  // suppresses Mol*'s per-residue cartoon ribbon tint (selected: 0).
  await expect.poll(markerState).toEqual({ count: 1, selected: 0, pickable: false, valid: true, coordinatesMatch: true });

  // A real atom representation shows the native single-atom selection (selected: 1)
  // without an extra dot. Hiding it restores only the cartoon dot.
  await runCommand(page, 'show spheres, sele');
  await expect.poll(markerState).toEqual({ count: 0, selected: 1, pickable: false, valid: true, coordinatesMatch: true });
  await runCommand(page, 'hide spheres, sele');
  await expect.poll(async () => (await markerState()).count).toBe(1);
  await runCommand(page, 'hide cartoon, polymer');
  await expect.poll(async () => (await markerState()).count).toBe(0);
  await runCommand(page, 'show cartoon, polymer');
  await expect.poll(async () => (await markerState()).count).toBe(1);
  await runCommand(page, 'deselect');
  await expect.poll(async () => (await markerState()).count).toBe(0);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(markerState).toEqual({ count: 1, selected: 0, pickable: false, valid: true, coordinatesMatch: true });
});

test('Pick exit restores Modern native camera and structure focus after the panel auto-dismisses', async ({ page }) => {
  test.setTimeout(180_000);
  await prepareStructure(page);
  const rail = page.locator('[data-rail-tool="pick"]');
  const hasNativeFocus = () => page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
    return Boolean((mod.session as any).viewer?.plugin?.managers?.structure?.focus?.current);
  });

  await rail.click();
  await expect.poll(async () => (await getState(page)).activeTool).toBe('pick');
  const before = await waitForCameraIdle(page);
  const atom = await findAtomPointByHit(page);
  await page.mouse.click(atom.x, atom.y);
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBeGreaterThan(0);
  await expect.poll(async () => (await getState(page)).toolPanel).toBeNull();
  await expect(page.getByTestId('pick-strip')).toBeVisible();
  expect(cameraDelta(await waitForCameraIdle(page), before)).toBeLessThan(0.05);
  expect(await hasNativeFocus()).toBe(false);

  // Reopen the granularity panel while staying in Pick. Choosing an option
  // closes only the panel, not the selection mode.
  await rail.click();
  await expect.poll(async () => (await getState(page)).toolPanel).toBe('pick');
  await page.locator('[data-pick-granularity="chain"]').click();
  await expect.poll(async () => (await getState(page)).toolPanel).toBeNull();
  await expect.poll(async () => (await getState(page)).activeTool).toBe('pick');
  await expect(page.getByTestId('pick-strip')).toContainText('Chain');
  // Explicitly exit; the very next canvas click must focus natively.
  await page.getByTestId('pick-close').click();
  await expect.poll(async () => (await getState(page)).activeTool).toBeNull();
  await expect(page.getByTestId('pick-strip')).toHaveCount(0);
  await page.mouse.click(atom.x, atom.y);
  await expect.poll(hasNativeFocus, { timeout: CAMERA_CHANGE_TIMEOUT }).toBe(true);
  await expect.poll(async () => cameraDelta(await cameraSnapshot(page), before), { timeout: CAMERA_CHANGE_TIMEOUT }).toBeGreaterThan(0.5);

  // Escape closes the settings panel first, then exits the active tool.
  await waitForCameraIdle(page);
  await rail.click();
  await expect.poll(async () => (await getState(page)).toolPanel).toBe('pick');
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await getState(page)).toolPanel).toBeNull();
  await expect.poll(async () => (await getState(page)).activeTool).toBe('pick');
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await getState(page)).activeTool).toBeNull();
});

test('PyMOL preset toggles (sele) per click, rolls back a 250 ms second click, and clears (sele) on blank clicks', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await prepareStructure(page);
  const atom = await findAtomPoint(page);
  const blank = await blankPoint(page);

  await page.getByTestId('mouse-preset').click();
  await page.getByRole('menuitemradio', { name: /PyMOL Classic/ }).click();
  await expect.poll(async () => (await getState(page)).profile.mousePreset).toBe('pymol');
  await expect(page.getByTestId('mouse-preset')).toHaveAttribute('aria-label', /PyMOL Classic/);
  await page.waitForTimeout(450);

  // Single click toggles the current granularity (residue) into (sele), and a
  // second click after the 250 ms window toggles it back out.
  await page.mouse.click(atom.x, atom.y);
  await expect
    .poll(async () => (await getState(page)).selection.atomCount)
    .toBeGreaterThan(0);
  const firstSelection = (await getState(page)).selection;
  expect(firstSelection.residueCount).toBe(1);
  await page.waitForTimeout(320);
  await page.mouse.click(atom.x, atom.y);
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(0);
  // Let the second click's 250 ms window expire before the next click on the
  // same atom, otherwise it merges into a double-click and rolls back.
  await page.waitForTimeout(320);

  // A blank click while a selection exists clears (sele) like PyMOL, and
  // leaves the camera alone.
  await page.mouse.click(atom.x, atom.y);
  await expect
    .poll(async () => (await getState(page)).selection.atomCount)
    .toBe(firstSelection.atomCount);
  const beforeBlankCamera = await cameraSnapshot(page);
  await page.mouse.click(blank.x, blank.y);
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(0);
  expect(cameraDelta(await cameraSnapshot(page), beforeBlankCamera)).toBeLessThan(0.05);
  await page.waitForTimeout(320);
  expect((await getState(page)).selection).toEqual({ atomCount: 0, residueCount: 0 });
  expect(cameraDelta(await cameraSnapshot(page), beforeBlankCamera)).toBeLessThan(0.05);
  // The blank click ended the pending window: clicking the same atom toggles
  // it back in, and a later click toggles it out again.
  await page.mouse.click(atom.x, atom.y);
  await expect
    .poll(async () => (await getState(page)).selection.atomCount)
    .toBe(firstSelection.atomCount);
  await page.waitForTimeout(320);
  await page.mouse.click(atom.x, atom.y);
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(0);
  await page.waitForTimeout(320);

  // A blank click commits a pending click and then clears (sele): clicking the
  // same atom right after toggles it back in normally instead of rolling it
  // back as a double-click.
  const depthBeforeBlankCommit = await undoDepth(page);
  const cameraBeforeBlankCommit = await cameraSnapshot(page);
  await page.mouse.click(atom.x, atom.y);
  await expect
    .poll(async () => (await getState(page)).selection.atomCount)
    .toBe(firstSelection.atomCount);
  await page.mouse.click(blank.x, blank.y);
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(0);
  await page.mouse.click(atom.x, atom.y);
  await expect
    .poll(async () => (await getState(page)).selection.atomCount)
    .toBe(firstSelection.atomCount);
  // Atom toggle + blank clear + atom toggle = three undo entries.
  expect(await undoDepth(page)).toBe(depthBeforeBlankCommit + 3);
  await page.waitForTimeout(120);
  expect(cameraDelta(await cameraSnapshot(page), cameraBeforeBlankCommit)).toBeLessThan(0.05);
  await page.waitForTimeout(320);
  // Toggle back out so the double-click section starts from an empty (sele).
  await page.mouse.click(atom.x, atom.y);
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(0);
  await page.waitForTimeout(320);

  // Two clicks within 250 ms are a double-click: the first toggle is rolled
  // back with no undo entry left behind, and the camera focuses.
  const depthBefore = await undoDepth(page);
  const cameraBefore = await cameraSnapshot(page);
  await fastDoubleClick(page, atom.x, atom.y);
  await expect
    .poll(async () => cameraDelta(await cameraSnapshot(page), cameraBefore), { timeout: CAMERA_CHANGE_TIMEOUT })
    .toBeGreaterThan(0.5);
  await page.waitForTimeout(400);
  expect((await getState(page)).selection).toEqual({ atomCount: 0, residueCount: 0 });
  expect(await undoDepth(page)).toBe(depthBefore);
  expect(await xrayCount(page)).toBe(0);

  expect(pageErrors).toEqual([]);
});

test('shared navigation: left drag rotates, middle and Shift+left drag pan, wheel zooms, right click opens menu', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await prepareStructure(page);
  const box = await viewportBox(page);
  const center = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
  expect(await isCanvasPoint(page, center)).toBe(true);

  // Left drag rotates: position changes, target stays put, selection untouched.
  let before = await waitForCameraIdle(page);
  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  await page.mouse.move(center.x + 90, center.y + 30, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => vecDistance((await cameraSnapshot(page)).position, before.position), { timeout: CAMERA_CHANGE_TIMEOUT }).toBeGreaterThan(0.5);
  let after = await waitForCameraIdle(page);
  expect(vecDistance(after.position, before.position)).toBeGreaterThan(0.5);
  expect(vecDistance(after.target, before.target)).toBeLessThan(0.5);
  expect((await getState(page)).selection).toEqual({ atomCount: 0, residueCount: 0 });

  // Middle drag pans: target moves with the drag and selection stays empty.
  before = after;
  await page.mouse.move(center.x, center.y);
  await page.mouse.down({ button: 'middle' });
  await page.mouse.move(center.x + 70, center.y + 20, { steps: 8 });
  await page.mouse.up({ button: 'middle' });
  await expect.poll(async () => vecDistance((await cameraSnapshot(page)).target, before.target), { timeout: CAMERA_CHANGE_TIMEOUT }).toBeGreaterThan(0.5);
  after = await waitForCameraIdle(page);
  expect(vecDistance(after.target, before.target)).toBeGreaterThan(0.5);
  expect((await getState(page)).selection).toEqual({ atomCount: 0, residueCount: 0 });

  // The click immediately after a middle-drag pan must still reach Mol* and
  // focus the camera natively (a stale mouseup suppression would swallow it).
  // Modern clicks also select the clicked residue into (sele).
  const atomAfterMiddlePan = await findAtomPointByHit(page);
  const beforeMiddlePanClick = after;
  await page.mouse.click(atomAfterMiddlePan.x, atomAfterMiddlePan.y);
  await expect
    .poll(async () => cameraDelta(await cameraSnapshot(page), beforeMiddlePanClick), { timeout: CAMERA_CHANGE_TIMEOUT })
    .toBeGreaterThan(0.5);
  after = await waitForCameraIdle(page);
  await expect.poll(async () => (await getState(page)).selection.residueCount).toBe(1);
  const middleResidue = [`${atomAfterMiddlePan.objectId}:${atomAfterMiddlePan.residueKey}`];
  await expect.poll(() => selectedResidues(page)).toEqual(middleResidue);
  await expect.poll(() => nativeFocusedResidues(page)).toEqual(middleResidue);

  // Shift+left drag pans and must not trigger a Shift+click selection or rotate.
  const beforeShiftPan = after;
  const panDeltaBefore = vecDistance(beforeShiftPan.position, beforeShiftPan.target);
  await page.keyboard.down('Shift');
  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  await page.mouse.move(center.x - 70, center.y - 20, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await expect.poll(async () => vecDistance((await cameraSnapshot(page)).target, beforeShiftPan.target), { timeout: CAMERA_CHANGE_TIMEOUT }).toBeGreaterThan(0.5);
  after = await waitForCameraIdle(page);
  expect(vecDistance(after.target, beforeShiftPan.target)).toBeGreaterThan(0.5);
  expect(Math.abs(vecDistance(after.position, after.target) - panDeltaBefore)).toBeLessThan(0.5);
  // The Shift+drag pan must not alter the (sele) left by the previous click.
  await expect.poll(async () => (await getState(page)).selection.residueCount).toBe(1);

  // The first click after a Shift+left pan must reach the native InputObserver
  // and focus/select the exact same residue. A camera reset is not a focus.
  const atomAfterShiftPan = await findAtomPointByHit(page, middleResidue[0]);
  const beforeShiftPanClick = after;
  await page.mouse.click(atomAfterShiftPan.x, atomAfterShiftPan.y);
  await expect
    .poll(async () => cameraDelta(await cameraSnapshot(page), beforeShiftPanClick), { timeout: CAMERA_CHANGE_TIMEOUT })
    .toBeGreaterThan(0.5);
  after = await waitForCameraIdle(page);
  await expect.poll(async () => (await getState(page)).selection.residueCount).toBe(1);
  const shiftResidue = [`${atomAfterShiftPan.objectId}:${atomAfterShiftPan.residueKey}`];
  await expect.poll(() => selectedResidues(page)).toEqual(shiftResidue);
  await expect.poll(() => nativeFocusedResidues(page)).toEqual(shiftResidue);

  // A drag that travels away and comes back to its start is still a drag.
  // The previous interception hid the movement from InputObserver, leaving
  // only down/up at the same position, which can look like a Shift+click.
  const beforeLoop = await undoDepth(page);
  const loopPoint = await findAtomPointByHit(page, shiftResidue[0]);
  await page.mouse.move(loopPoint.x, loopPoint.y);
  await page.keyboard.down('Shift');
  await page.mouse.down();
  await page.mouse.move(loopPoint.x + 30, loopPoint.y + 15, { steps: 5 });
  await page.mouse.move(loopPoint.x, loopPoint.y, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  after = await waitForCameraIdle(page);
  expect(await undoDepth(page)).toBe(beforeLoop);
  expect(await selectedResidues(page)).toEqual(shiftResidue);

  // Wheel zoom changes the camera distance.
  before = after;
  await page.mouse.move(center.x, center.y);
  await page.mouse.wheel(0, -400);
  await expect.poll(async () => cameraDelta(await cameraSnapshot(page), before), { timeout: CAMERA_CHANGE_TIMEOUT }).toBeGreaterThan(0.1);
  after = await waitForCameraIdle(page);
  expect(cameraDelta(after, before)).toBeGreaterThan(0.1);

  // Right click on blank canvas still opens the viewport context menu.
  const blank = await blankPoint(page);
  await page.mouse.click(blank.x, blank.y, { button: 'right' });
  await expect(page.getByTestId('context-menu')).toBeVisible();
  await expect(page.getByTestId('context-menu')).toContainText('Reset camera');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('context-menu')).toHaveCount(0);

  // Right drag beyond 4px pans the camera and must not open the menu or
  // change the selection left by the previous Modern atom click.
  const beforeRightDrag = await cameraSnapshot(page);
  await page.mouse.move(blank.x, blank.y);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(blank.x + 80, blank.y + 20, { steps: 10 });
  await page.mouse.up({ button: 'right' });
  await expect.poll(async () => vecDistance((await cameraSnapshot(page)).target, beforeRightDrag.target), { timeout: CAMERA_CHANGE_TIMEOUT }).toBeGreaterThan(0.5);
  const afterRightDrag = await waitForCameraIdle(page);
  await expect(page.getByTestId('context-menu')).toHaveCount(0);
  expect(vecDistance(afterRightDrag.target, beforeRightDrag.target)).toBeGreaterThan(0.5);
  await expect.poll(async () => (await getState(page)).selection.residueCount).toBe(1);

  // Clear (sele) with a Modern blank click so the PyMOL section starts empty.
  const clearBlank = await blankPoint(page);
  await page.mouse.click(clearBlank.x, clearBlank.y);
  await expect.poll(async () => (await getState(page)).selection.atomCount).toBe(0);
  await waitForCameraIdle(page);

  // PyMOL preset: after a Shift+left pan, the next click still selects.
  await page.getByTestId('mouse-preset').click();
  await page.getByRole('menuitemradio', { name: /PyMOL Classic/ }).click();
  await expect(page.getByTestId('mouse-preset')).toHaveAttribute('aria-label', /PyMOL Classic/);
  const undoBeforePyMolPanClick = await undoDepth(page);
  const beforePyMolPan = await waitForCameraIdle(page);
  await page.keyboard.down('Shift');
  await page.mouse.move(center.x, center.y);
  await page.mouse.down();
  await page.mouse.move(center.x + 50, center.y + 16, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await expect.poll(async () => vecDistance((await cameraSnapshot(page)).target, beforePyMolPan.target), { timeout: CAMERA_CHANGE_TIMEOUT }).toBeGreaterThan(0.5);
  await waitForCameraIdle(page);
  const atomAfterPyMolPan = await findAtomPointByHit(page);
  await page.mouse.click(atomAfterPyMolPan.x, atomAfterPyMolPan.y);
  await expect
    .poll(async () => (await getState(page)).selection.atomCount, { timeout: CAMERA_CHANGE_TIMEOUT })
    .toBeGreaterThan(0);
  expect(await undoDepth(page)).toBe(undoBeforePyMolPanClick + 1);
  await expect.poll(() => selectedResidues(page)).toEqual([`${atomAfterPyMolPan.objectId}:${atomAfterPyMolPan.residueKey}`]);

  expect(pageErrors).toEqual([]);
});

test('Measure hover X-Ray clears when hide runs from keyboard Enter without moving the pointer', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await prepareStructure(page);
  // The CA magnet and its X-Ray peek are opt-in; this test exercises their cleanup.
  await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
    (mod as any).session.setProfile({ enableXRayMeasurePeek: true });
  });
  await page.locator('[data-rail-tool="measure"]').click();
  await expect.poll(async () => (await getState(page)).activeTool).toBe('measure');
  // Wait for the magnet profile flag to be applied and any transient hover/X-Ray
  // state from tool activation to be clear before scanning for the ligand hover.
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const mod = await import(/* @vite-ignore */ ['/src', 'stores', 'studioStore.ts'].join('/'));
        const session = (mod as any).session;
        const view = session.getView();
        return (
          session.profile.enableXRayMeasurePeek === true &&
          view.snap === null &&
          !view.xrayPeek
        );
      }),
    )
    .toBe(true);
  await expect.poll(() => xrayCount(page)).toBe(0);

  // Hover a ligand atom (non-backbone, so X-Ray sidechain sticks materialise).
  // Projected MK1 atom positions go first, followed by a coarse padded grid.
  const ligandCandidates = await ligandSnapCandidates(page);
  const hover = await findSnap(
    page,
    (label) => label.includes('MK1'),
    [...ligandCandidates, ...scanPoints(await viewportBox(page), 24, 24)],
  );
  expect(hover, 'a ligand hover point should exist').not.toBeNull();
  // The pointer stays parked on that point: re-moving it would restart the hover.
  expect(hover!.label).toContain('MK1');
  await expect.poll(async () => xrayCount(page), { timeout: 15_000 }).toBeGreaterThan(0);
  const before = await measureTransients(page);
  expect(before.snap).not.toBeNull();
  expect(before.xrayPeek).toBe(true);
  expect(before.xrayRefs).toBeGreaterThan(0);

  // Focus the command input programmatically and submit with Enter: the mouse
  // pointer stays parked on the canvas atom, so no pointerleave can hide the
  // measure hover/X-Ray state before `hide everything` runs.
  await page.evaluate(() => {
    const input = document.querySelector('#ms-cmd-input') as HTMLInputElement | null;
    input?.focus();
  });
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.id ?? ''))
    .toBe('ms-cmd-input');
  await page.keyboard.type('hide everything');
  if ((await page.locator('#ms-cmd-listbox').count()) > 0) {
    await page.keyboard.press('Escape');
  }
  await page.keyboard.press('Enter');

  await expect.poll(async () => xrayCount(page), { timeout: 15_000 }).toBe(0);
  await expect(page.getByTestId('snap-label')).toHaveCount(0);
  const after = await measureTransients(page);
  expect(after.snap).toBeNull();
  expect(after.xrayPeek).toBe(false);
  expect(after.xrayRefs).toBe(0);
  expect(pageErrors).toEqual([]);
});

test('wheel click makes the clicked point the view centre in both presets', async ({ page }) => {
  test.setTimeout(180_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await prepareStructure(page);
  await page.getByTestId('mouse-preset').click();
  await page.getByRole('menuitemradio', { name: /PyMOL Classic/ }).click();
  await expect.poll(async () => (await getState(page)).profile.mousePreset).toBe('pymol');

  const box = await viewportBox(page);
  const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };

  // A picked atom becomes the centre of the view; distance and (sele) stay put.
  const atom = await findAtomPointByHit(page);
  const hit = await hitAt(page, atom);
  expect(hit, 'the picked point resolves to an atom').not.toBeNull();
  const before = await cameraSnapshot(page);
  await wheelClick(page, atom);
  const after = await cameraSnapshot(page);
  expect(vecDistance(after.target, before.target)).toBeGreaterThan(0.5);
  expect(
    Math.abs(vecDistance(after.position, after.target) - vecDistance(before.position, before.target)),
  ).toBeLessThan(0.01);
  const centred = await projectAtom(page, hit!);
  expect(Math.hypot(centred.x - centre.x, centred.y - centre.y)).toBeLessThan(2);
  expect((await getState(page)).selection).toEqual({ atomCount: 0, residueCount: 0 });

  // A click on blank canvas centres the clicked point itself. Orthographic
  // projection translates every depth by the same amount, so the whole scene
  // must shift by exactly (centre - click).
  await runCommand(page, 'set orthoscopic, 1');
  await expect.poll(async () => (await getState(page)).cameraMode).toBe('orthographic');
  const blank = await blankPointNear(page, centred);
  const atomBefore = await projectAtom(page, hit!);
  await wheelClick(page, blank);
  const atomAfter = await projectAtom(page, hit!);
  expect(
    Math.hypot(
      atomAfter.x - (atomBefore.x + centre.x - blank.x),
      atomAfter.y - (atomBefore.y + centre.y - blank.y),
    ),
  ).toBeLessThan(2);

  // The Modern preset shares the middle button with the same behaviour.
  await page.getByTestId('mouse-preset').click();
  await page.getByRole('menuitemradio', { name: /Modern/ }).click();
  await expect.poll(async () => (await getState(page)).profile.mousePreset).toBe('modern');
  const beforeModern = await cameraSnapshot(page);
  await wheelClick(page, blank);
  const afterModern = await cameraSnapshot(page);
  expect(vecDistance(afterModern.target, beforeModern.target)).toBeGreaterThan(0.5);

  expect(pageErrors).toEqual([]);
});
