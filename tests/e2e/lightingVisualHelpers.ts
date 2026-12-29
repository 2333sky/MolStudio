import { createRequire } from 'node:module';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, type Page, type TestInfo } from '@playwright/test';
import { getState, loadStructure, openApp } from './helpers';

// pngjs is bundled inside playwright-core's exported utilsBundle (no extra dependency).
const require = createRequire(import.meta.url);

interface RawPng {
  width: number;
  height: number;
  data: Buffer;
}

interface PngBundle {
  PNG: {
    new (options: { width: number; height: number }): RawPng;
    sync: {
      read(input: Buffer): RawPng;
      write(image: RawPng): Buffer;
    };
  };
}

const { PNG } = require('playwright-core/lib/utilsBundle') as PngBundle;

export const CHIMERA_KEYWORDS = ['default', 'simple', 'full', 'soft', 'gentle', 'flat'] as const;
export type ChimeraKeyword = (typeof CHIMERA_KEYWORDS)[number];

/**
 * Per-pixel YIQ threshold passed to Playwright's comparator and max allowed
 * differing-pixel ratio. Calibrated on ubuntu-24.04 + Playwright Chromium 1259
 * with SwiftShader over three consecutive repeat runs (see
 * docs/graphics/lighting-visual-baselines.md for the measured noise floor).
 */
export const SCREENSHOT_THRESHOLD = 0.2;
export const MAX_DIFF_PIXEL_RATIO = 0.005;

/** Fixed CSS size for the viewport stage screenshots (DPR = 1). */
export const VISUAL_VIEWPORT = { width: 1180, height: 760 } as const;

export const SWIFTSHADER_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-gpu-sandbox',
  '--use-gl=angle',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
];

export type VisualScene = 'pocket' | 'transparent-surface' | 'electrostatics';

export const CRN_PDB_PATH = path.resolve(process.cwd(), 'services/electrostatics/fixtures/1crn.pdb');
export const ES_DX_GZ_PATH = path.resolve(process.cwd(), 'services/electrostatics/fixtures/pot.dx.gz');

const HIDE_VIEWPORT_CHROME_CSS = `
  *, *::before, *::after {
    animation-duration: 0s !important;
    animation-delay: 0s !important;
    transition-duration: 0s !important;
    transition-delay: 0s !important;
  }
  .ms-viewport__top, .ms-viewport__controls, .ms-snap, .ms-busy, .ms-tooltip { display: none !important; }
`;

export async function installDeterministicStyles(page: Page): Promise<void> {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addStyleTag({ content: HIDE_VIEWPORT_CHROME_CSS });
  await page.mouse.move(2, 2);
}

export function stageLocator(page: Page) {
  return page.locator('[data-testid="viewport"]');
}

/** Read WebGL canvas backing dimensions and verify non-uniform rendered content. */
export async function inspectRenderedCanvas(page: Page): Promise<{
  width: number;
  height: number;
  distinctBuckets: number;
  nonBackgroundRatio: number;
  renderer: string;
}> {
  return page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const plugin = mod.session.viewer?.plugin;
    const canvas = document.querySelector('#molstudio-viewport canvas') as HTMLCanvasElement | null;
    if (!plugin || !canvas) throw new Error('Mol* canvas is not mounted');
    const url = canvas.toDataURL('image/png');
    const img = new Image();
    img.src = url;
    await img.decode();
    const off = document.createElement('canvas');
    off.width = canvas.width;
    off.height = canvas.height;
    const ctx = off.getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    const pixels = ctx.getImageData(0, 0, off.width, off.height).data;
    const bg = [pixels[0], pixels[1], pixels[2]];
    const buckets = new Set<string>();
    let nonBg = 0;
    for (let i = 0; i < pixels.length; i += 16) {
      const r = pixels[i]!;
      const g = pixels[i + 1]!;
      const b = pixels[i + 2]!;
      buckets.add(`${r >> 4},${g >> 4},${b >> 4}`);
      if (Math.max(Math.abs(r - bg[0]), Math.abs(g - bg[1]), Math.abs(b - bg[2])) > 18) nonBg++;
    }
    const sampled = pixels.length / 16;
    const gl = plugin.canvas3d.webgl.gl as WebGLRenderingContext;
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    return {
      width: canvas.width,
      height: canvas.height,
      distinctBuckets: buckets.size,
      nonBackgroundRatio: nonBg / sampled,
      renderer: String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)),
    };
  });
}

export interface CameraSnapshotData {
  mode: 'perspective' | 'orthographic';
  position: number[];
  target: number[];
  up: number[];
  fov: number;
  radius: number;
  radiusMax: number;
  clipFar: boolean;
  fog?: number;
  minNear: number;
  minFar: number;
}

export async function captureCameraSnapshot(page: Page): Promise<CameraSnapshotData> {
  return page.evaluate(() => {
    return import(/* @vite-ignore */ String('/src/stores/studioStore.ts')).then((mod) => {
      const snapshot = (mod.session.viewer as any).plugin.canvas3d.camera.getSnapshot();
      return JSON.parse(
        JSON.stringify(snapshot, (_k, v) =>
          ArrayBuffer.isView(v) ? Array.from(v as unknown as ArrayLike<number>) : v,
        ),
      );
    });
  }) as Promise<CameraSnapshotData>;
}

export async function applyFixedCamera(page: Page, snapshot: CameraSnapshotData): Promise<void> {
  await page.evaluate(async (snap) => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const session = mod.session as any;
    const plugin = session.viewer?.plugin;
    if (!plugin?.canvas3d) throw new Error('Mol* canvas3d missing');
    plugin.managers?.interactivity?.lociHighlights?.clearHighlights?.();
    plugin.managers?.interactivity?.lociSelects?.deselectAll?.();
    plugin.canvas3d.camera.setState(snap, 0);
    plugin.canvas3d.requestDraw();
  }, snapshot);
}

export async function clearMolstarMarks(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const session = mod.session as any;
    const plugin = session.viewer?.plugin;
    plugin?.managers?.interactivity?.lociHighlights?.clearHighlights?.();
    plugin?.managers?.interactivity?.lociSelects?.deselectAll?.();
    session.openToolPanel(null);
    session.setDrawer(false);
    session.setSequenceVisible(false);
    (document.activeElement as HTMLElement | null)?.blur?.();
  });
  await page.mouse.move(2, 2);
}

async function nextFrames(page: Page, count = 3, delayMs = 0): Promise<void> {
  await page.evaluate(
    ({ count: n, delayMs: delay }) =>
      new Promise<void>((resolve) => {
        const step = (left: number) => {
          if (left <= 0) {
            resolve();
            return;
          }
          requestAnimationFrame(() => {
            if (delay > 0) setTimeout(() => step(left - 1), delay);
            else step(left - 1);
          });
        };
        step(n);
      }),
    { count, delayMs },
  );
}

/**
 * Wait until Mol* graphics props match domain state, mesh/camera state is idle,
 * and two consecutive stage screenshots separated by animation frames are
 * pixel-identical. Verifies rendered pixels are non-blank.
 */
export async function waitForRenderSettled(page: Page): Promise<{ width: number; height: number }> {
  const deadline = Date.now() + 45_000;
  const stage = stageLocator(page);
  let previousPng: Buffer | null = null;
  let previousCamera = '';

  while (Date.now() < deadline) {
    const settledProps = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const session = mod.session as any;
      const graphics = session.getView ? session.getView().graphics : mod.useStudio.getState().graphics;
      const plugin = session.viewer?.plugin;
      const props = plugin?.canvas3d?.props;
      if (!graphics || !props || session.getView().busy) return false;
      const aoName = graphics.effects.ambientOcclusion.enabled ? 'on' : 'off';
      const shName = graphics.effects.shadow.enabled ? 'on' : 'off';
      const olName = graphics.effects.outline.enabled ? 'on' : 'off';
      const dofName = graphics.effects.depthOfField.enabled ? 'on' : 'off';
      return (
        Math.abs(Number(props.renderer.ambientIntensity) - graphics.lighting.ambientIntensity) < 1e-4 &&
        Math.abs(Number(props.renderer.exposure) - graphics.lighting.exposure) < 1e-4 &&
        props.postprocessing.occlusion.name === aoName &&
        props.postprocessing.shadow.name === shName &&
        props.postprocessing.outline.name === olName &&
        props.postprocessing.dof.name === dofName
      );
    });
    if (!settledProps) {
      previousPng = null;
      await page.waitForTimeout(150);
      continue;
    }

    await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const plugin = (mod.session as any).viewer?.plugin;
      plugin?.managers?.interactivity?.lociHighlights?.clearHighlights?.();
      plugin?.canvas3d?.requestDraw();
    });
    await nextFrames(page, 3, 20);
    const png = await stage.screenshot({ animations: 'disabled' });
    const camNow = JSON.stringify(await captureCameraSnapshot(page));

    if (previousPng && png.equals(previousPng) && camNow === previousCamera) {
      const decoded = PNG.sync.read(png);
      const pixels = decoded.data;
      const bg = [pixels[0], pixels[1], pixels[2]];
      const buckets = new Set<string>();
      let nonBg = 0;
      for (let i = 0; i < pixels.length; i += 16) {
        const r = pixels[i]!;
        const g = pixels[i + 1]!;
        const b = pixels[i + 2]!;
        buckets.add(`${r >> 4},${g >> 4},${b >> 4}`);
        if (Math.max(Math.abs(r - bg[0]), Math.abs(g - bg[1]), Math.abs(b - bg[2])) > 18) nonBg++;
      }
      const nonBgRatio = nonBg / (pixels.length / 16);
      if (buckets.size >= 16 && nonBgRatio >= 0.03) {
        return { width: decoded.width, height: decoded.height };
      }
      // Transient blank frame during surface/mesh rebuild: keep polling until deadline.
      previousPng = null;
      previousCamera = '';
      await page.waitForTimeout(150);
      continue;
    }

    previousPng = png;
    previousCamera = camNow;
    await page.waitForTimeout(120);
  }
  throw new Error(`Timed out waiting for settled, non-blank stage render after 45s (stage=${stage})`);
}

export async function waitForCanvasSizeStable(page: Page): Promise<void> {
  let prev = '';
  let stable = 0;
  for (let i = 0; i < 40 && stable < 3; i++) {
    const size = await page
      .locator('#molstudio-viewport canvas')
      .first()
      .evaluate((el: HTMLCanvasElement) => `${el.width}x${el.height}:${el.clientWidth}x${el.clientHeight}`);
    stable = size === prev ? stable + 1 : 0;
    prev = size;
    await page.waitForTimeout(150);
  }
}

export interface AppliedCameraOptions {
  centerFromLigand?: boolean;
}

export async function buildExplicitCamera(page: Page, options: AppliedCameraOptions = {}): Promise<CameraSnapshotData> {
  // Reset framing deterministically first so initial snapshot fields (radiusMax,
  // clip planes) are valid for the loaded structure and viewport size.
  await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const plugin = (mod.session as any).viewer?.plugin;
    plugin.canvas3d.setProps({ trackball: { autoAdjustMinMaxDistance: { name: 'off' } } });
    plugin.canvas3d.requestCameraReset({ durationMs: 0 });
  });
  await nextFrames(page, 4, 20);
  const base = await captureCameraSnapshot(page);

  if (!options.centerFromLigand) {
    const bounds = await page.evaluate(async () => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const atoms = ((mod.session as any).domain.objects[0].atoms as Array<{
        isPolymer: boolean;
        isHydrogen: boolean;
        x: number;
        y: number;
        z: number;
      }>).filter((a) => a.isPolymer && !a.isHydrogen);
      if (!atoms.length) throw new Error('No polymer heavy atoms for camera framing');
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (const a of atoms) {
        minX = Math.min(minX, a.x); maxX = Math.max(maxX, a.x);
        minY = Math.min(minY, a.y); maxY = Math.max(maxY, a.y);
        minZ = Math.min(minZ, a.z); maxZ = Math.max(maxZ, a.z);
      }
      const target = [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2];
      const halfDiag = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) / 2;
      return { target, radius: halfDiag };
    });
    const fov = Math.PI / 4;
    const distance = (bounds.radius / Math.sin(fov / 2)) * 0.95;
    const dir = [0.28, -0.32, 0.9];
    const len = Math.hypot(...dir);
    const position = bounds.target.map((v, i) => Number((v + (dir[i]! / len) * distance).toFixed(6)));
    return {
      ...base,
      mode: 'perspective',
      position,
      target: bounds.target.map((v) => Number(v.toFixed(6))),
      up: [0, 1, 0],
      fov,
      radius: Number(distance.toFixed(6)),
    };
  }

  const center = await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const atoms = (mod.session as any).domain.objects[0].atoms as Array<{
      resn: string;
      x: number;
      y: number;
      z: number;
    }>;
    const ligand = atoms.filter((a) => a.resn === 'MK1');
    if (!ligand.length) throw new Error('Ligand MK1 not found in 1hsg');
    const xs = ligand.map((a) => a.x);
    const ys = ligand.map((a) => a.y);
    const zs = ligand.map((a) => a.z);
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    const minY = Math.min(...ys), maxY = Math.max(...ys);
    const minZ = Math.min(...zs), maxZ = Math.max(...zs);
    return { c: [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2], span: Math.max(maxX - minX, maxY - minY, maxZ - minZ) };
  });

  const distance = 44;
  const dir = [0.34, -0.42, 0.84];
  const len = Math.hypot(...dir);
  const position = center.c.map((v, i) => Number((v + (dir[i]! / len) * distance).toFixed(6)));
  return {
    ...base,
    mode: 'perspective',
    position,
    target: center.c.map((v) => Number(v.toFixed(6))),
    up: [0, 1, 0],
    fov: Math.PI / 4,
    radius: distance,
  };
}

export async function applyPresetAndWait(
  page: Page,
  keyword: ChimeraKeyword,
  camera: CameraSnapshotData,
  options: { perturbIntensity?: boolean } = {},
): Promise<void> {
  await page.evaluate(
    async ({ keyword: kw, perturb }) => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      const session = mod.session as any;
      session.applyGraphicsPreset(kw);
      if (perturb) {
        const current = session.getView().graphics;
        session.updateGraphicsSettings({
          lighting: {
            keyLight: { intensity: Math.max(2.5, current.lighting.keyLight.intensity * 2.5) },
            ambientIntensity: Math.min(2, current.lighting.ambientIntensity * 1.5 + 0.3),
          },
        });
      }
    },
    { keyword, perturb: Boolean(options.perturbIntensity) },
  );
  await expect
    .poll(async () => (await getState(page)).graphics?.preset?.id)
    .toBe(`chimerax-${keyword}`);
  await clearMolstarMarks(page);
  await applyFixedCamera(page, camera);
  await waitForRenderSettled(page);
}

async function openSharedSceneShell(page: Page): Promise<void> {
  await openApp(page);
  await installDeterministicStyles(page);
}

export async function setupPocketScene(page: Page): Promise<CameraSnapshotData> {
  await openSharedSceneShell(page);
  await loadStructure(page, '1hsg.pdb');
  const commands = [
    'hide everything',
    'show cartoon, polymer',
    'color gray80, polymer',
    'select ligand, resn MK1',
    'show sticks, ligand',
    'color yellow, ligand',
    'select pocket, byres (polymer within 5 of ligand)',
    'show sticks, pocket',
    'color cyan, pocket',
    'deselect',
    'bg_color white',
  ];
  for (const cmd of commands) {
    // Use session GUI command runner without toolbar focus side effects.
    await page.evaluate(async (line) => {
      const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
      await (mod.session as any).runGuiCommand(line);
    }, cmd);
  }
  await clearMolstarMarks(page);
  await waitForCanvasSizeStable(page);
  const camera = await buildExplicitCamera(page, { centerFromLigand: true });
  await applyFixedCamera(page, camera);
  await waitForRenderSettled(page);
  return camera;
}

export async function setupTransparentSurfaceScene(page: Page): Promise<CameraSnapshotData> {
  await openSharedSceneShell(page);
  await loadStructure(page, '1hsg.pdb');
  await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const session = mod.session as any;
    await session.runGuiCommand('hide everything');
    await session.runGuiCommand('show cartoon, polymer');
    await session.runGuiCommand('color gray80, polymer');
    await session.setHydrophobicitySurface({ paletteId: 'blue-red', range: [-4, 4], opacity: 0.58, showLegend: false });
  });
  // Dedicated surface-coloring representation and component must exist.
  await expect
    .poll(
      async () =>
        page.evaluate(async () => {
          const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
          const session = mod.session as any;
          const objId = session.domain.objects[0].id;
          const plugin = session.viewer?.plugin;
          const cells = plugin?.state?.data?.cells;
          const prefix = `ms/proj/${objId}/surface-coloring/`;
          const repRef = plugin ? [...plugin.state.data.cells.keys()].map(String).find(
            (k) => k.startsWith(prefix) && k.endsWith('/rep'),
          ) : undefined;
          if (!repRef) return false;
          const rep = cells?.get(repRef);
          const params = plugin?.state?.data?.tree?.transforms?.get(repRef)?.params ?? rep?.transform?.params;
          return Boolean(
            rep &&
              cells?.get(`${repRef.slice(0, -'/rep'.length)}/comp`) &&
              String(params?.colorTheme?.name ?? '').startsWith('ms-hydrophobicity'),
          );
        }),
      { timeout: 60_000 },
    )
    .toBe(true);
  await clearMolstarMarks(page);
  await waitForCanvasSizeStable(page);
  const camera = await buildExplicitCamera(page);
  await applyFixedCamera(page, camera);
  await waitForRenderSettled(page);
  return camera;
}

export async function setupElectrostaticsScene(page: Page): Promise<CameraSnapshotData> {
  const { gunzipSync } = await import('node:zlib');
  const { readFileSync } = await import('node:fs');
  const dxText = gunzipSync(readFileSync(ES_DX_GZ_PATH)).toString('utf8');

  await openSharedSceneShell(page);
  await page.locator('header input[type="file"]').first().setInputFiles(CRN_PDB_PATH);
  await expect.poll(async () => (await getState(page)).objects.length, { timeout: 30_000 }).toBe(1);

  await page.locator('[data-rail-tool="electrostatics-surface"]').click();
  await expect(page.getByTestId('electrostatics-panel')).toBeVisible();
  await page.getByTestId('es-dx-input').setInputFiles({
    name: '1crn-apbs-baseline.dx',
    mimeType: 'text/plain',
    buffer: Buffer.from(dxText, 'utf8'),
  });
  const dialog = page.getByRole('dialog', { name: 'Review external OpenDX grid' });
  await expect(dialog).toBeVisible();
  await page.getByTestId('es-dx-confirm').check();
  await expect(page.getByTestId('es-dx-apply')).toBeEnabled();
  await page.getByTestId('es-dx-apply').click();
  await expect(dialog).toHaveCount(0, { timeout: 30_000 });

  const legend = page.getByTestId('electrostatics-legend');
  await expect(legend).toBeVisible();
  await expect(legend).toHaveAttribute('data-source-kind', 'external-dx');
  await page.evaluate(async () => {
    const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
    const session = mod.session as any;
      await session.recolorElectrostaticsSurfaceTheme({
      paletteId: 'red-white-blue',
      rangeR: 8,
    });
    await session.runGuiCommand('bg_color white');
  });
  await expect(legend).toHaveAttribute('data-range-r', '8');
  await expect
    .poll(async () =>
      page.evaluate(async () => {
        const mod = await import(/* @vite-ignore */ String('/src/stores/studioStore.ts'));
        const session = mod.session as any;
        const objId = session.domain.objects[0].id;
        const plugin = session.viewer?.plugin;
        const prefix = `ms/proj/${objId}/surface-coloring/`;
        const ref = plugin ? [...plugin.state.data.cells.keys()].map(String).find(
          (k) => k.startsWith(prefix) && k.endsWith('/rep'),
        ) : undefined;
        if (!ref) return null;
        const params = plugin?.state?.data?.tree?.transforms?.get(ref)?.params ?? plugin?.state?.data?.cells?.get(ref)?.transform?.params;
        return params?.colorTheme?.name ?? null;
      }),
      { timeout: 30_000 },
    )
    .toBe('ms-electrostatics');
  await clearMolstarMarks(page);
  await expect(legend).toBeVisible();
  await waitForCanvasSizeStable(page);
  const camera = await buildExplicitCamera(page);
  await applyFixedCamera(page, camera);
  await waitForRenderSettled(page);
  return camera;
}

export interface PngDiffResult {
  width: number;
  height: number;
  totalPixels: number;
  changedPixels: number;
  changedRatio: number;
  significantDiffPixels: number;
  significantDiffRatio: number;
  maxChannelDelta: number;
  diffPng: Buffer;
}

/** Pure pixel diff over two RGBA PNG buffers, producing a red heatmap overlay. */
export function comparePngBuffers(expected: Buffer, actual: Buffer, significantDelta = 20): PngDiffResult {
  const a = PNG.sync.read(expected);
  const b = PNG.sync.read(actual);
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`PNG size mismatch: expected ${a.width}x${a.height}, actual ${b.width}x${b.height}`);
  }
  const out = new PNG({ width: a.width, height: a.height });
  const total = a.width * a.height;
  let changed = 0;
  let significant = 0;
  let maxDelta = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    const dr = Math.abs(a.data[i]! - b.data[i]!);
    const dg = Math.abs(a.data[i + 1]! - b.data[i + 1]!);
    const db = Math.abs(a.data[i + 2]! - b.data[i + 2]!);
    const d = Math.max(dr, dg, db);
    if (d > maxDelta) maxDelta = d;
    if (d > 0) changed++;
    if (d > significantDelta) significant++;
    // Dim grayscale base + bright magenta/red where pixels differ.
    const lum = Math.round((a.data[i]! * 3 + a.data[i + 1]! * 6 + a.data[i + 2]!) / 10);
    const fade = Math.round(lum * 0.35 + 150);
    const weight = Math.min(1, d / 40);
    out.data[i] = Math.min(255, Math.round(fade * (1 - weight) + 255 * weight));
    out.data[i + 1] = Math.round(fade * (1 - weight));
    out.data[i + 2] = Math.round(fade * (1 - weight));
    out.data[i + 3] = 255;
  }
  return {
    width: a.width,
    height: a.height,
    totalPixels: total,
    changedPixels: changed,
    changedRatio: changed / total,
    significantDiffPixels: significant,
    significantDiffRatio: significant / total,
    maxChannelDelta: maxDelta,
    diffPng: PNG.sync.write(out),
  };
}

export function snapshotFileName(scene: VisualScene, keyword: ChimeraKeyword): string {
  return `lighting-${scene}-${keyword}.png`;
}

/** Optional per-snapshot empirical diff stats vs committed baseline for threshold calibration. */
export function recordNoiseStats(
  testInfo: TestInfo,
  scene: VisualScene,
  keyword: ChimeraKeyword,
  actualPng: Buffer,
): void {
  if (process.env.LIGHTING_NOISE_REPORT !== '1') return;
  const file = testInfo.snapshotPath(snapshotFileName(scene, keyword));
  if (!existsSync(file)) return;
  const result = comparePngBuffers(readFileSync(file), actualPng);
  const reportPath = process.env.LIGHTING_NOISE_REPORT_PATH
    ? path.resolve(process.env.LIGHTING_NOISE_REPORT_PATH)
    : path.resolve('test-results', 'lighting-noise.jsonl');
  mkdirSync(path.dirname(reportPath), { recursive: true });
  appendFileSync(
    reportPath,
    `${JSON.stringify({
      scene,
      keyword,
      snapshot: path.basename(file),
      totalPixels: result.totalPixels,
      changedPixels: result.changedPixels,
      changedRatio: result.changedRatio,
      significantDiffPixels: result.significantDiffPixels,
      significantDiffRatio: result.significantDiffRatio,
      maxChannelDelta: result.maxChannelDelta,
    })}\n`,
  );
}

export async function hideRailForCapture(page: Page): Promise<void> {
  await page.addStyleTag({ content: '.ms-rail { display: none !important; }' });
  await page.mouse.move(2, 2);
}
