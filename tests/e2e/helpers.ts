import { expect, type Page } from '@playwright/test';

export const fixturePath = (name: '1hsg.pdb' | '1hsg.cif'): string =>
  new URL(`./fixtures/${name}`, import.meta.url).pathname;

export interface E2EState {
  viewerReady: boolean;
  busy: unknown;
  objects: Array<{
    id: string;
    name: string;
    atomCount: number;
    residueCount: number;
    chains: string[];
    superposed: boolean;
  }>;
  selection: { atomCount: number; residueCount: number };
  namedSelections: Array<{
    id: string;
    name: string;
    expression: string;
    atomCount: number;
    residueCount: number;
  }>;
  outliner: Array<{
    id: string;
    kind: string;
    label: string;
    visible: boolean;
    activeReps: string[];
    color: string | null;
  }>;
  results: Array<{
    id: string;
    title: string;
    subtitle: string | null;
    status: string;
    rows: number;
    warnings: string[];
    overlayId: string | null;
  }>;
  overlays: Array<{
    kind: string;
    label: string;
    visible: boolean;
    resultId: string | null;
    showLabels?: boolean;
  }>;
  scriptLines: string[];
  ghostEcho: string | null;
  profile: Record<string, unknown>;
  lighting: Record<string, unknown>;
  clipping: { enabled: boolean; mode: string; near: number; far: number };
  cameraMode: string;
  stickRadius: number;
  scenes: Array<{
    id: string;
    name: string;
    hasCamera: boolean;
    clipping: { enabled: boolean; mode: string; near: number; far: number };
  }>;
  events: Array<{ command: string; compatibility: string; message: string; source: string }>;
  consoleTexts: string[];
  drawer: { open: boolean; tab: string };
  activeTool: string | null;
  toolPanel: string | null;
  activeResultId: string | null;
  contextMenu: unknown;
  measurePickCount: number;
  measureKind: string;
  snap: unknown;
  canUndo: boolean;
  canRedo: boolean;
  project: { name: string; dirty: boolean };
}

/** Read the public Domain Store view state through the Vite dev module. */
export async function getState(page: Page): Promise<E2EState> {
  return page.evaluate(async () => {
    const storeUrl = '/src/stores/studioStore.ts';
    const mod = await import(/* @vite-ignore */ storeUrl);
    const s = mod.useStudio.getState();
    return {
      viewerReady: Boolean(s.viewerReady),
      busy: s.busy ?? null,
      objects: (s.objects ?? []).map((o: any) => ({
        id: o.id,
        name: o.name,
        atomCount: o.atomCount,
        residueCount: o.residueCount,
        chains: [...(o.chains ?? [])],
        superposed: Boolean(o.superposed),
      })),
      selection: {
        atomCount: s.selection?.atomCount ?? 0,
        residueCount: s.selection?.residueCount ?? 0,
      },
      namedSelections: (s.namedSelections ?? []).map((n: any) => ({
        id: n.id,
        name: n.name,
        expression: n.expression,
        atomCount: n.atomCount,
        residueCount: n.residueCount,
      })),
      outliner: (s.outliner ?? []).map((r: any) => ({
        id: r.id,
        kind: r.kind,
        label: r.label,
        visible: Boolean(r.visible),
        activeReps: [...(r.activeReps ?? [])],
        color: r.color ?? null,
      })),
      results: (s.results ?? []).map((r: any) => ({
        id: r.id,
        title: r.title,
        subtitle: r.subtitle ?? null,
        status: r.status,
        rows: Array.isArray(r.rows) ? r.rows.length : 0,
        warnings: [...(r.warnings ?? [])],
        overlayId: r.overlayId ?? null,
      })),
      overlays: (s.overlays ?? []).map((o: any) => ({
        kind: o.kind,
        label: o.label,
        visible: Boolean(o.visible),
        resultId: o.resultId ?? null,
        showLabels: Boolean(o.showLabels),
      })),
      scriptLines: [...(s.scriptLines ?? [])],
      ghostEcho: s.ghostEcho ?? null,
      profile: { mousePreset: s.profile?.mousePreset },
      lighting: { preset: s.lighting?.preset, background: s.lighting?.background },
      clipping: {
        enabled: Boolean(s.clipping?.enabled),
        mode: s.clipping?.mode ?? 'slab',
        near: s.clipping?.near ?? 0,
        far: s.clipping?.far ?? 0,
      },
      cameraMode: s.cameraMode ?? 'perspective',
      stickRadius: s.stickRadius ?? 0.2,
      scenes: (s.scenes ?? []).map((scene: any) => ({
        id: scene.id,
        name: scene.name,
        hasCamera: Boolean(scene.hasCamera),
        clipping: {
          enabled: Boolean(scene.clipping?.enabled),
          mode: scene.clipping?.mode ?? 'slab',
          near: scene.clipping?.near ?? 0,
          far: scene.clipping?.far ?? 0,
        },
      })),
      events: (s.events ?? []).map((event: any) => ({
        command: event.command,
        compatibility: event.compatibility,
        message: event.message,
        source: event.source,
      })),
      consoleTexts: (s.consoleLog ?? []).map((entry: any) => String(entry.text ?? '')),
      drawer: { open: Boolean(s.drawer?.open), tab: s.drawer?.tab ?? '' },
      activeTool: s.activeTool ?? null,
      toolPanel: s.toolPanel ?? null,
      activeResultId: s.activeResultId ?? null,
      contextMenu: s.contextMenu
        ? {
            title: s.contextMenu.title,
            hitKind: s.contextMenu.hitKind,
            x: s.contextMenu.x,
            y: s.contextMenu.y,
          }
        : null,
      measurePickCount: Array.isArray(s.measurePicks) ? s.measurePicks.length : 0,
      measureKind: s.measureKind ?? '',
      snap: s.snap
        ? {
            label: s.snap.label,
            target: s.snap.target,
          }
        : null,
      canUndo: Boolean(s.canUndo),
      canRedo: Boolean(s.canRedo),
      project: { name: s.project?.name ?? '', dirty: Boolean(s.project?.dirty) },
    };
  });
}

export async function openApp(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.getByTestId('command-bar')).toBeVisible();
  await expect
    .poll(async () => (await getState(page)).viewerReady, { timeout: 30_000 })
    .toBe(true);
}

export async function loadStructure(
  page: Page,
  name: '1hsg.pdb' | '1hsg.cif' = '1hsg.pdb',
  options: { viaMenu?: boolean } = {},
): Promise<void> {
  const before = (await getState(page)).objects.length;
  if (options.viaMenu) {
    await page.getByRole('button', { name: /^Open/ }).click();
    const chooserPromise = page.waitForEvent('filechooser');
    await page.getByRole('menuitem', { name: 'Open PDB / mmCIF file…' }).click();
    const chooser = await chooserPromise;
    await chooser.setFiles(fixturePath(name));
  } else {
    await page.locator('header input[type="file"]').first().setInputFiles(fixturePath(name));
  }
  await expect
    .poll(async () => (await getState(page)).objects.length, { timeout: 30_000 })
    .toBeGreaterThan(before);
}

export interface CommandResult {
  ok: boolean;
  error: string | null;
}

export async function runCommand(
  page: Page,
  command: string,
  options: { allowError?: boolean; timeoutMs?: number } = {},
): Promise<CommandResult> {
  const input = page.locator('#ms-cmd-input');
  const close = page.locator('[aria-label="Dismiss command error"]');
  if ((await close.count()) > 0) await close.click();
  await input.fill(command);
  await page.keyboard.press('Escape');
  await page.locator('.ms-cmd__btn--run').click();
  await expect
    .poll(
      async () =>
        (await input.inputValue()) === '' || (await page.getByTestId('command-error').count()) > 0,
      { timeout: options.timeoutMs ?? 60_000 },
    )
    .toBe(true);
  const error = page.getByTestId('command-error');
  if ((await error.count()) > 0) {
    const text = await error.innerText();
    if (!options.allowError) throw new Error(`Command failed: ${command}\n${text}`);
    return { ok: false, error: text };
  }
  return { ok: true, error: null };
}

export async function runScript(page: Page, lines: string[]): Promise<void> {
  for (const line of lines) await runCommand(page, line);
}

export const SCRIPT_13_1 = [
  'hide everything',
  'show cartoon, polymer',
  'color gray80, polymer',
  'select ligand, resn MK1',
  'show sticks, ligand',
  'color yellow, ligand',
  'select pocket, byres (polymer within 5 of ligand)',
  'show sticks, pocket',
  'color cyan, pocket',
  'count_atoms pocket',
  'zoom ligand, 8',
  'bg_color white',
];

export const SURFACE_13_1 = [
  'hide everything',
  'show cartoon, polymer',
  'color gray80, polymer',
  'select ligand, resn MK1',
  'show sticks, ligand',
  'color yellow, ligand',
  'select pocket, byres (polymer within 5 of ligand)',
  'show sticks, pocket',
  'color cyan, pocket',
  'show surface, pocket',
  'count_atoms pocket',
  'zoom ligand, 8',
  'bg_color white',
];

export async function viewportBox(page: Page): Promise<{
  x: number;
  y: number;
  width: number;
  height: number;
}> {
  const box = await page.locator('#molstudio-viewport').boundingBox();
  if (!box) throw new Error('Viewport has no bounding box');
  return box;
}

/** Grid of page coordinates over the viewport, nearest-to-centre first. */
export function scanPoints(
  box: { x: number; y: number; width: number; height: number },
  step: number,
  padding = 36,
): Array<{ x: number; y: number }> {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const points: Array<{ x: number; y: number }> = [];
  for (let y = box.y + padding; y <= box.y + box.height - padding; y += step) {
    for (let x = box.x + padding; x <= box.x + box.width - padding; x += step) {
      points.push({ x: Math.round(x), y: Math.round(y) });
    }
  }
  points.sort((a, b) => Math.hypot(a.x - cx, a.y - cy) - Math.hypot(b.x - cx, b.y - cy));
  return points;
}

export async function findSnap(
  page: Page,
  accept: (label: string) => boolean,
  points: Array<{ x: number; y: number }>,
): Promise<{ x: number; y: number; label: string } | null> {
  for (const point of points) {
    await page.mouse.move(point.x, point.y);
    await page.waitForTimeout(24);
    const snap = page.getByTestId('snap-label');
    if ((await snap.count()) === 0) continue;
    const label = (await snap.innerText()).trim();
    if (label && accept(label)) return { ...point, label };
  }
  return null;
}

export async function findContextPoint(
  page: Page,
  accept: (text: string) => boolean,
  points: Array<{ x: number; y: number }>,
): Promise<{ x: number; y: number; text: string } | null> {
  for (const point of points) {
    await page.mouse.click(point.x, point.y, { button: 'right' });
    await page.waitForTimeout(45);
    const menu = page.getByTestId('context-menu');
    if ((await menu.count()) > 0) {
      const text = await menu.innerText();
      if (accept(text)) return { ...point, text };
      await page.keyboard.press('Escape');
      await page.waitForTimeout(20);
    }
  }
  return null;
}

export async function openPanel(
  page: Page,
  tool:
    | 'pick'
    | 'measure'
    | 'interactions'
    | 'superpose'
    | 'clipping'
    | 'lighting'
    | 'scenes'
    | 'recipes'
    | 'more',
): Promise<void> {
  await page.locator(`[data-rail-tool="${tool}"]`).click();
  await expect(page.getByTestId('tool-panel-host')).toBeVisible();
}
