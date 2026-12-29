import { expect, test, type Page } from '@playwright/test';
import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getState, openApp, runCommand } from './helpers';
import {
  buildClipPlaneParam,
  isPointKeptByClipping,
} from '../../src/domain/clipping';
import type { ClippingSettings } from '../../src/domain/types';

/**
 * Issue #71 E2E: two-plane slab visibility on known 3D markers, rAF batching of
 * live drag previews, non-rebuild of surface geometry, single-undo drag commit,
 * and consistency on ES / MLP dedicated surfaces, hide-show, scene recall & PNG.
 *
 * Clipping uses Mol* `clip` `variant: 'pixel'` (shader fragment discard), which
 * intentionally does NOT remove instances from CPU/GPU loci picking. Visibility
 * is therefore asserted by reading back rendered pixels at each marker's
 * projected screen position (verified empirically: clipped markers render pure
 * background, `canvas3d.identify` still returns the atom).
 */

const CRN_PDB = resolve(process.cwd(), 'services/electrostatics/fixtures/1crn.pdb');
const DX_TEXT = gunzipSync(
  readFileSync(resolve(process.cwd(), 'services/electrostatics/fixtures/pot.dx.gz')),
).toString('utf8');

interface MarkerDef {
  name: string;
  pos: [number, number, number];
}

// Camera A looks along -Z from (0,0,60) at target (0,0,0): fwd = (0,0,-1), s = -z.
const MARKERS: MarkerDef[] = [
  { name: 'C1', pos: [0, 0, 0] }, // s = 0 (target center)
  { name: 'C2', pos: [-14, 0, 15] }, // s = -15 (near-side outside for near=5)
  { name: 'C3', pos: [14, 0, -15] }, // s = +15 (far-side outside for far=8)
  { name: 'C4', pos: [0, -14, -1] }, // s = +1 (interior marker)
  { name: 'C5', pos: [0, 14, -2] }, // s = +2 (interior marker)
  { name: 'C6', pos: [-11, 10, 0] }, // s = 0 laterally offset; s = 11 when rotated to +X view
];

const MARKER_PDB = [
  ...MARKERS.map(
    (m, i) =>
      `HETATM ${String(i + 1).padStart(4)}  ${m.name}  MKR ${String.fromCharCode(65 + i)} ${String(i + 1).padStart(3)}    ${m.pos
        .map((v) => v.toFixed(3).padStart(8))
        .join('')}  1.00  0.00           C`,
  ),
  'END',
].join('\n');

interface CameraPose {
  position: number[];
  target: number[];
  up: number[];
}

const POSE_A: CameraPose = { position: [0, 0, 60], target: [0, 0, 0], up: [0, 1, 0] };
const POSE_ROTATED: CameraPose = { position: [60, 0, 0], target: [0, 0, 0], up: [0, 1, 0] };

async function setPose(page: Page, pose: CameraPose): Promise<void> {
  await page.evaluate(async (p) => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    mod.studioApi.setLiveCameraState(p);
  }, pose);
}

async function setClipNow(page: Page, settings: ClippingSettings): Promise<void> {
  await page.evaluate(async (s) => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    await mod.studioApi.setClipping(s);
  }, settings);
}

async function previewBatchInOneFrame(
  page: Page,
  list: ClippingSettings[],
): Promise<{ beforeCommits: number; afterCommits: number }> {
  return page.evaluate(async (items) => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const viewer = (mod.session as any).viewer;
    viewer.resetClippingPerfCounters();
    for (const item of items) void mod.studioApi.previewClipping(item);
    const beforeCommits = viewer.getClippingPerfCounters().clipBatchCommits;
    // Let the scheduled rAF fire and its Mol* commit settle.
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => requestAnimationFrame(() => r(null)));
    }
    await new Promise((r) => setTimeout(r, 300));
    const afterCommits = viewer.getClippingPerfCounters().clipBatchCommits;
    return { beforeCommits, afterCommits };
  }, list);
}

/** Mol* plane positions + camera snapshot from live representation cells. */
async function inspectLiveClips(page: Page): Promise<{
  camera: { position: number[]; target: number[] };
  domainClip: { enabled: boolean; mode: string; near: number; far: number };
  repClips: Array<{ ref: string; objects: Array<{ invert: boolean; position: number[]; axis: number[]; angle: number }> }>;
  coloringRepRefs: string[];
}> {
  return page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const session = mod.session as any;
    const viewer = session.viewer;
    const plugin = viewer.plugin;
    const cam = plugin.canvas3d.camera.getSnapshot();
    const visibleRefs = new Set<string>();
    for (const [oid, nodes] of viewer.objectNodes.entries()) {
      if (!nodes.visible || viewer.objectVisible.get(oid) === false) continue;
      for (const kind of Object.keys(nodes.kinds)) {
        const kn = nodes.kinds[kind];
        if (!kn) continue;
        for (const ref of kn.refs) {
          if (!ref.endsWith('/comp') && !ref.endsWith('/overpaint') && !ref.endsWith('/transparency')) visibleRefs.add(ref);
        }
      }
    }
    for (const node of viewer.coloringNodes.values()) {
      const oid = node.objectId;
      if (viewer.objectVisible.get(oid) === false) continue;
      const on = viewer.objectNodes.get(oid);
      if (on && !on.visible) continue;
      visibleRefs.add(node.repRef);
    }
    const repClips: any[] = [];
    for (const ref of visibleRefs) {
      const cell = plugin.state.data.cells.get(ref);
      if (!cell) continue;
      const clip = (cell as any)?.transform?.params?.type?.params?.clip;
      if (!clip || !Array.isArray(clip.objects)) continue;
      repClips.push({
        ref,
        objects: clip.objects.map((o: any) => ({
          invert: Boolean(o.invert),
          position: Array.from(o.position as number[]),
          axis: Array.from(o.rotation?.axis ?? [1, 0, 0]),
          angle: Number(o.rotation?.angle ?? 0),
        })),
      });
    }
    const coloringRepRefs: string[] = [];
    for (const node of viewer.coloringNodes.values()) coloringRepRefs.push(node.repRef);
    return {
      camera: { position: Array.from(cam.position), target: Array.from(cam.target) },
      domainClip: {
        enabled: Boolean(session.domain.clipping.enabled),
        mode: session.domain.clipping.mode,
        near: session.domain.clipping.near,
        far: session.domain.clipping.far,
      },
      repClips,
      coloringRepRefs,
    };
  });
}

async function expectMolstarPlanesMatchDomain(page: Page): Promise<void> {
  await expect
    .poll(
      async () => {
        const info = await inspectLiveClips(page);
        const expected = buildClipPlaneParam(info.domainClip as ClippingSettings, info.camera);
        const bad = info.repClips.filter((r) => {
          const got = r.objects;
          if (got.length !== expected.objects.length) return true;
          return expected.objects.some((eo, i) => {
            const go = got[i]!;
            return (
              go.invert !== eo.invert ||
              go.position.some((v, k) => Math.abs(v - eo.position[k]!) > 1e-3)
            );
          });
        });
        return { count: info.repClips.length, mismatchCount: bad.length };
      },
      { timeout: 10_000 },
    )
    .toEqual(
      expect.objectContaining({ mismatchCount: 0 }),
    );
}

/** Rendered visibility of each known marker from screenshot readback. */
async function readMarkerVisibility(
  page: Page,
  objId: string,
): Promise<Record<string, { visible: boolean; rgb: number[] }>> {
  return page.evaluate(
    async ({ oid, names }) => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const session = mod.session as any;
      const viewer = session.viewer;
      const plugin = viewer.plugin;
      // Flush pending rAF clip previews and ensure a frame has rendered with them.
      await viewer.commitClippingNow?.();
      for (let i = 0; i < 3; i++) {
        await new Promise((r) => requestAnimationFrame(() => r(null)));
      }
      const helper = plugin.helpers.viewportScreenshot;
      const uri = await viewer.captureImageDataUri(helper, {});
      const img = new Image();
      await new Promise<void>((res, rej) => {
        img.onload = () => res();
        img.onerror = () => rej(new Error('screenshot decode failed'));
        img.src = uri;
      });
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      const canvasRect = plugin.canvas3dContext.canvas.getBoundingClientRect();
      const obj = session.domain.objects.find((o: any) => o.id === oid);
      const out: Record<string, { visible: boolean; rgb: number[] }> = {};
      for (const name of names) {
        const atom = obj.atoms.find((a: any) => a.name === name);
        const p = viewer.projectAtom(oid, atom.key);
        const px = Math.min(c.width - 1, Math.max(0, Math.round((p.x * c.width) / canvasRect.width)));
        const py = Math.min(c.height - 1, Math.max(0, Math.round((p.y * c.height) / canvasRect.height)));
        const d = ctx.getImageData(px, py, 1, 1).data;
        const rgb = [d[0], d[1], d[2]];
        const distWhite = Math.hypot(255 - d[0]!, 255 - d[1]!, 255 - d[2]!);
        out[name] = { visible: distWhite > 50, rgb };
      }
      return out;
    },
    { oid: objId, names: MARKERS.map((m) => m.name) },
  );
}

// Mutable live camera reference used inside poll callbacks.
const POSE_FOR_ORACLE = { current: POSE_A as { position: number[]; target: number[] } };

async function syncOracleCamera(page: Page): Promise<void> {
  POSE_FOR_ORACLE.current = await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    return (mod.session as any).viewer.plugin.canvas3d.camera.getSnapshot();
  });
}

async function checkMarkersAgainstLiveCamera(
  page: Page,
  objId: string,
  settings: ClippingSettings,
  margin = 2.5,
): Promise<Record<string, boolean>> {
  await syncOracleCamera(page);
  const cam = POSE_FOR_ORACLE.current;
  const nearOn = settings.enabled && settings.nearActive !== false;
  const farOn = settings.enabled && settings.farActive !== false;
  const wellClear = (pos: number[]): boolean => {
    // s = dot(fwd, p - target); filter markers within `margin` of any active plane
    // so finite sphere radius (front cap protruding across plane) cannot blur the
    // center-pixel oracle. Exact plane geometry is separately asserted.
    const tgt = cam.target;
    const dx = tgt[0] - cam.position[0], dy = tgt[1] - cam.position[1], dz = tgt[2] - cam.position[2];
    const len = Math.hypot(dx, dy, dz);
    const f = [dx / len, dy / len, dz / len];
    const sv = f[0] * (pos[0] - tgt[0]) + f[1] * (pos[1] - tgt[1]) + f[2] * (pos[2] - tgt[2]);
    if (nearOn && Math.abs(sv - -settings.near) < margin) return false;
    if (farOn && Math.abs(sv - settings.far) < margin) return false;
    return true;
  };
  const checked = MARKERS.filter((m) => wellClear(m.pos));
  let lastDebug: unknown = null;
  try {
    await expect
      .poll(
        async () => {
          const vis = await readMarkerVisibility(page, objId);
          const bad = checked
            .filter((m) => isPointKeptByClipping(m.pos, settings, cam) !== vis[m.name]!.visible)
            .map((m) => ({ name: m.name, expected: isPointKeptByClipping(m.pos, settings, cam), vis: vis[m.name] }));
          lastDebug = bad;
          return bad.map((b) => b.name);
        },
        { timeout: 15_000 },
      )
      .toEqual([]);
  } catch (err) {
    throw new Error(`Marker mismatch: ${JSON.stringify(lastDebug)} (settings=${JSON.stringify(settings)})`);
  }
  const vis = await readMarkerVisibility(page, objId);
  const out: Record<string, boolean> = {};
  for (const m of MARKERS) out[m.name] = vis[m.name]!.visible;
  return out;
}

async function openSideView(page: Page): Promise<void> {
  const panel = page.getByTestId('side-view-panel');
  if ((await panel.count()) === 0 || !(await panel.isVisible())) {
    await page.locator('[data-rail-tool="side-view"]').click();
  }
  await expect(panel).toBeVisible({ timeout: 15_000 });
}

function slabSettings(near: number, far: number): ClippingSettings {
  return { enabled: true, mode: 'slab', near, far, nearActive: true, farActive: true };
}

test.describe('Side View two-plane clipping batching (issue #71)', () => {
  test.setTimeout(120_000);

  test('AC1: known 3D marker visibility covers slab, rotation, camera reset, near>far swap, near==far and off', async ({ page }) => {
    await openApp(page);
    const objId = await page.evaluate(async (pdb) => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      await mod.session.openPdbText(pdb, 'markers');
      const objects = mod.session.domain.objects;
      return objects[objects.length - 1].id;
    }, MARKER_PDB);
    await runCommand(page, 'bg_color white');
    await runCommand(page, 'hide everything');
    await runCommand(page, 'show spheres');
    await setPose(page, POSE_A);
    await setClipNow(page, { enabled: false, mode: 'slab', near: 5, far: 8, nearActive: false, farActive: false });

    const offInitial = await checkMarkersAgainstLiveCamera(page, objId, (await inspectLiveClips(page)).domainClip as ClippingSettings);
    expect(Object.values(offInitial).every(Boolean)).toBe(true);

    // Slab near=5, far=8 -> kept -5 <= s < 8: hides C2 (s=-15) and C3 (s=+15).
    const slabA = slabSettings(5, 8);
    await setClipNow(page, slabA);
    await expectMolstarPlanesMatchDomain(page);
    const visSlabA = await checkMarkersAgainstLiveCamera(page, objId, slabA);
    expect(visSlabA).toEqual({ C1: true, C2: false, C3: false, C4: true, C5: true, C6: true });

    // Rotate camera 90 deg around target: fwd becomes (-1,0,0), s = -x; C6 (x=-10 -> s=10) now clipped.
    await setPose(page, POSE_ROTATED);
    await expectMolstarPlanesMatchDomain(page);
    const visRot = await checkMarkersAgainstLiveCamera(page, objId, slabA);
    // Explicit expectation for rotated pose: s = -x, kept -5 <= s < 8.
    const expectedRot: Record<string, boolean> = {};
    for (const m of MARKERS) {
      const s = -m.pos[0]; // fwd = (-1,0,0) -> s = dot(fwd, p) = -x
      expectedRot[m.name] = s >= -5 && s < 8;
    }
    expect(expectedRot).toEqual({ C1: true, C2: false, C3: false, C4: true, C5: true, C6: false });
    expect(visRot).toEqual(expectedRot);

    // Reset camera via `reset` command: planes re-anchor to new target/direction, domain clip unchanged.
    await runCommand(page, 'reset');
    await expect.poll(async () => (await getState(page)).clipping.near, { timeout: 5000 }).toBe(5);
    await expectMolstarPlanesMatchDomain(page);
    await checkMarkersAgainstLiveCamera(page, objId, slabA);

    // Return to known pose and test swapped planes near > far (20 > 6 -> thickness 26, s in [-20, 6)).
    await setPose(page, POSE_A);
    const swapped = slabSettings(20, 6);
    await setClipNow(page, swapped);
    await expect.poll(async () => {
      const c = (await getState(page)).clipping;
      return { near: c.near, far: c.far };
    }).toEqual({ near: 20, far: 6 });
    await expectMolstarPlanesMatchDomain(page);
    const visSwap = await checkMarkersAgainstLiveCamera(page, objId, swapped);
    expect(visSwap).toEqual({ C1: true, C2: true, C3: false, C4: true, C5: true, C6: true });

    // near == far (10 == 10) is a non-empty symmetric slab of thickness 20.
    const equalSlab = slabSettings(10, 10);
    await setClipNow(page, equalSlab);
    await expectMolstarPlanesMatchDomain(page);
    const visEqual = await checkMarkersAgainstLiveCamera(page, objId, equalSlab);
    expect(visEqual).toEqual({ C1: true, C2: false, C3: false, C4: true, C5: true, C6: true });

    // clip off restores all markers and empties plane objects.
    await runCommand(page, 'clip off');
    await expect.poll(async () => (await inspectLiveClips(page)).repClips.every((r) => r.objects.length === 0)).toBe(true);
    const visOff = await checkMarkersAgainstLiveCamera(page, objId, { enabled: false, mode: 'slab', near: 10, far: 10, nearActive: false, farActive: false });
    expect(Object.values(visOff).every(Boolean)).toBe(true);
  });

  test('AC2: same-frame inputs coalesce to <=1 commit, drag never loses final position, rebuilds 0 geometry and undoes in one step', async ({ page }) => {
    await openApp(page);
    await page.evaluate(async (pdb) => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      await mod.session.openPdbText(pdb, 'markers');
    }, MARKER_PDB);
    await runCommand(page, 'show surface');
    await setPose(page, POSE_A);
    const original = slabSettings(6, 14);
    await setClipNow(page, original);
    await expectMolstarPlanesMatchDomain(page);
    await openSideView(page);

    // 1) 30 synchronous same-frame preview inputs -> at most 1 batch commit, final value wins,
    //    domain clip/history untouched by preview.
    const burst = Array.from({ length: 30 }, (_, i) => slabSettings(6 + (i + 1) * 0.2, 14));
    const eventsBeforeBurst = (await getState(page)).events.length;
    const burstResult = await previewBatchInOneFrame(page, burst);
    expect(burstResult.beforeCommits).toBe(0);
    expect(burstResult.afterCommits).toBe(1);
    await expect
      .poll(async () => {
        const info = await inspectLiveClips(page);
        const expected = buildClipPlaneParam(burst[burst.length - 1]!, info.camera);
        return info.repClips.every((r) => JSON.stringify(r.objects.map((o) => o.position)) === JSON.stringify(expected.objects.map((o) => o.position)));
      }, { timeout: 5000 })
      .toBe(true);
    const afterBurst = await inspectLiveClips(page);
    // Preview is non-history: domain still original (6,14).
    expect(afterBurst.domainClip.near).toBe(6);
    expect((await getState(page)).events.length).toBe(eventsBeforeBurst);
    // Last preview input (near = 12) is what was committed on the live rep until domain sync.
    const previewAppliedNear = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      return (mod.session as any).viewer.effectiveClipping().near;
    });
    expect(previewAppliedNear).toBeCloseTo(12, 6);

    // Cancel preview so viewport matches domain before starting drag.
    await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      await mod.studioApi.cancelClippingPreview?.();
    });
    await expectMolstarPlanesMatchDomain(page);

    // 2) Real pointer drag on the near handle through the Side View UI.
    const svg = page.getByTestId('side-view-svg');
    await svg.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    const nearHandle = page.getByTestId('side-view-near-handle');
    const hit = nearHandle.locator('.ms-sv-hit-area');
    const box = await hit.boundingBox();
    expect(box).not.toBeNull();
    const sx = box!.x + box!.width / 2;
    const sy = box!.y + box!.height / 2;

    const eventsBeforeDrag = (await getState(page)).events.length;
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    // Reset counters after drag setup commits so we measure drag preview + release only.
    await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      (mod.session as any).viewer.resetClippingPerfCounters();
    });
    await page.mouse.move(sx - 36, sy, { steps: 16 });
    // Mid-drag: live preview has updated viewport, domain + undo history NOT committed yet.
    expect((await getState(page)).clipping.near).toBe(6);
    const midDragClip = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      return (mod.session as any).viewer.effectiveClipping().near;
    });
    expect(midDragClip).not.toBe(6);
    await page.mouse.up();

    await expect.poll(async () => (await getState(page)).clipping.near, { timeout: 5000 }).not.toBe(6);
    const afterDrag = await inspectLiveClips(page);
    const finalNear = afterDrag.domainClip.near;
    // Final live position matches exact domain position and is not lost to a stale rAF frame.
    await expectMolstarPlanesMatchDomain(page);
    expect(finalNear).toBeGreaterThan(6);
    expect(afterDrag.domainClip.far).toBe(14);
    const viewerClipNear = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      return (mod.session as any).viewer.clipping.near;
    });
    expect(viewerClipNear).toBe(finalNear);

    // Exactly one history entry added for the entire drag; surface geometry rebuilds = 0.
    const clipEventsAdded = (await getState(page)).events.slice(eventsBeforeDrag).filter((e) => e.command === 'clip');
    expect(clipEventsAdded.length).toBe(1);
    const perfDrag = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      return (mod.session as any).viewer.getClippingPerfCounters();
    });
    expect(perfDrag.geometryRebuilds).toBe(0);
    expect(perfDrag.normalRepCommits).toBeGreaterThanOrEqual(1);
    expect(perfDrag.clipBatchCommits).toBeGreaterThanOrEqual(1);
    expect(perfDrag.summary.mean).toBeGreaterThanOrEqual(0);

    // 3) One single undo restores exact original clip settings and Mol* planes.
    await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      await mod.studioApi.undo();
    });
    await expect.poll(async () => (await getState(page)).clipping, { timeout: 5000 }).toMatchObject({
      enabled: true,
      mode: 'slab',
      near: 6,
      far: 14,
    });
    await expectMolstarPlanesMatchDomain(page);
  });

  test('AC3: ES and MLP dedicated surfaces, hide-then-show, scene switch and PNG export honor current clipping', async ({ page }) => {
    await openApp(page);
    await page.locator('header input[type="file"]').first().setInputFiles(CRN_PDB);
    await expect.poll(async () => (await getState(page)).objects.length, { timeout: 30_000 }).toBe(1);
    const objId = (await getState(page)).objects[0]!.id;
    await runCommand(page, 'bg_color white');
    await runCommand(page, 'show surface');
    await runCommand(page, 'clip slab, 4, 10');
    await expectMolstarPlanesMatchDomain(page);

    // --- ES dedicated surface via external OpenDX import (no solver required) ---
    const esApplied = await page.evaluate(async (dx) => {
      const mod = await import(/* @vite-ignore */ String('/src/graphics/electrostatics/controller.ts'));
      const prep = mod.prepareExternalDxImport(dx, 'pot.dx');
      if (!prep.ok) return prep;
      return mod.applyExternalDxImport(true);
    }, DX_TEXT);
    expect(esApplied.ok).toBe(true);

    const getColoringClip = async () =>
      page.evaluate(async () => {
        const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
        const viewer = (mod.session as any).viewer;
        const out: Record<string, number[]> = {};
        for (const [nodeKey, node] of viewer.coloringNodes.entries()) {
          const obj = node.objectId ?? String(nodeKey).split('::').pop();
          const cell = viewer.plugin.state.data.cells.get(node.repRef);
          const clip = cell?.transform?.params?.type?.params?.clip;
          out[obj] = (clip?.objects ?? []).map((o: any) => o.position);
        }
        return out;
      });

    await expect.poll(async () => {
      const m = await getColoringClip();
      return m[objId]?.length ?? 0;
    }).toBe(2);

    // Dedicated surface clip params equal normal surface clip params.
    const esClipState = await page.evaluate(async (oid) => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const viewer = (mod.session as any).viewer;
      const plugin = viewer.plugin;
      const node = [...viewer.coloringNodes.values()].find((n) => n.objectId === oid);
      const c1 = plugin.state.data.cells.get(node.repRef).transform.params.type.params.clip;
      const normalRef = `ms/proj/${oid}/surface/rep`;
      const c2 = plugin.state.data.cells.get(normalRef).transform.params.type.params.clip;
      return { dedicated: JSON.stringify(c1), normal: JSON.stringify(c2) };
    }, objId);
    expect(esClipState.dedicated).toBe(esClipState.normal);

    // Reset counters and verify dedicated surface participates in batch commits with 0 geometry rebuilds.
    await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      (mod.session as any).viewer.resetClippingPerfCounters();
    });
    await setClipNow(page, slabSettings(7, 12));
    await expectMolstarPlanesMatchDomain(page);
    await expect.poll(async () => {
      const perf = await page.evaluate(async () => {
        const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
        return (mod.session as any).viewer.getClippingPerfCounters();
      });
      return perf.dedicatedSurfaceCommits;
    }).toBeGreaterThanOrEqual(1);
    expect(
      await page.evaluate(async () => {
        const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
        return (mod.session as any).viewer.getClippingPerfCounters().geometryRebuilds;
      }),
    ).toBe(0);

    // --- Hide -> change clip while hidden -> show: current clip re-applied on show ---
    await page.evaluate(async (oid) => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      await mod.studioApi.setObjectVisible(oid, false);
    }, objId);
    await setClipNow(page, slabSettings(9, 11));
    await page.evaluate(async (oid) => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      await mod.studioApi.setObjectVisible(oid, true);
    }, objId);
    await expectMolstarPlanesMatchDomain(page);
    await expect.poll(async () => {
      const m = await getColoringClip();
      return m[objId]?.length ?? 0;
    }).toBe(2);

    // --- PNG export while clipped: valid PNG signature + IHDR size + differs from clip off ---
    const exportPng = async (name: string): Promise<Buffer> => {
      const dlPromise = page.waitForEvent('download', { timeout: 30_000 });
      await page.evaluate(async (filename) => {
        const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
        await mod.studioApi.capturePng({ filename, scale: 1 });
      }, name);
      const dl = await dlPromise;
      const path = await dl.path();
      return readFileSync(path!);
    };
    const clippedPng = await exportPng('clipped-es.png');
    expect(clippedPng.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    const w1 = clippedPng.readUInt32BE(16);
    const h1 = clippedPng.readUInt32BE(20);
    expect(w1).toBeGreaterThan(100);
    expect(h1).toBeGreaterThan(100);
    expect(clippedPng.length).toBeGreaterThan(4000);

    // --- Scene capture / recall restores both domain clip and live Mol* clip planes ---
    await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      return mod.studioApi.captureScene('clip-scene-a');
    }).then(async (idA) => {
      await setClipNow(page, slabSettings(2, 22));
      await expectMolstarPlanesMatchDomain(page);
      const idB = await page.evaluate(async () => {
        const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
        return mod.studioApi.captureScene('clip-scene-b');
      });
      await runCommand(page, 'clip off');
      await expectMolstarPlanesMatchDomain(page);

      await page.evaluate(async (id) => {
        const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
        await mod.studioApi.recallScene(id);
      }, idA);
      await expect.poll(async () => (await getState(page)).clipping.near, { timeout: 10_000 }).toBe(9);
      await expect.poll(async () => (await getState(page)).clipping.far, { timeout: 10_000 }).toBe(11);
      await expectMolstarPlanesMatchDomain(page);

      await page.evaluate(async (id) => {
        const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
        await mod.studioApi.recallScene(id);
      }, idB);
      await expect.poll(async () => (await getState(page)).clipping.near, { timeout: 10_000 }).toBe(2);
      await expect.poll(async () => (await getState(page)).clipping.far, { timeout: 10_000 }).toBe(22);
      await expectMolstarPlanesMatchDomain(page);
    });

    // Unclipped PNG differs from clipped PNG (clipping actually affects exported image).
    await runCommand(page, 'clip off');
    await expectMolstarPlanesMatchDomain(page);
    const unclippedPng = await exportPng('unclipped-es.png');
    expect(unclippedPng.equals(clippedPng)).toBe(false);

    // --- MLP hydrophobicity surface (local worker/grid compute) + clip consistency ---
    const mlpRes = await page.evaluate(async (oid) => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      return mod.studioApi.setHydrophobicitySurface({ scaleId: 'mlp', target: 'all' });
    }, objId);
    expect(mlpRes.active).toBe(true);
    expect(mlpRes.scaleId).toBe('mlp');

    await runCommand(page, 'show surface');
    await setClipNow(page, slabSettings(5, 13));
    await expectMolstarPlanesMatchDomain(page);
    await expect.poll(async () => {
      const m = await getColoringClip();
      return m[objId]?.length ?? 0;
    }).toBe(2);
    const mlpClipMatch = await page.evaluate(async (oid) => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const viewer = (mod.session as any).viewer;
      const plugin = viewer.plugin;
      const node = [...viewer.coloringNodes.values()].find((n) => n.objectId === oid);
      const dedicated = plugin.state.data.cells.get(node.repRef).transform.params.type.params.clip;
      const normal = plugin.state.data.cells.get(`ms/proj/${oid}/surface/rep`).transform.params.type.params.clip;
      return {
        same: JSON.stringify(dedicated) === JSON.stringify(normal),
        len: (dedicated?.objects ?? []).length,
      };
    }, objId);
    expect(mlpClipMatch).toEqual({ same: true, len: 2 });
  });
});
