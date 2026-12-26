import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StudioSession } from '@/stores/session';
import type { AtomRecord } from '@/domain/atoms';
import { cloneSelection, selectionSize } from '@/domain/atoms';
import { MULTI_MODEL_WARNING } from '@/domain/constants';
import { parsePdbRawAtomsFallback, parsePdbStructureFallback, parsePdbText } from '@/domain/pdb';
import { parseProjectJson, serializeProject } from '@/persistence/project';
import { SelectionError } from '@/selection/evaluate';
import type {
  ViewerAtomHit,
  ViewerCallbacks,
  ViewerCaptureOptions,
  ViewerFindAtomRequest,
  ViewerFocusOptions,
  ViewerFoundAtom,
  ViewerLoadParams,
  ViewerLoadedObject,
  ViewerPointerInfo,
  ViewerPort,
  ViewerProjection,
  ViewerProjectionObject,
} from '@/engine/types';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Builds an 80-column PDB atom row that parsePdbText understands. */
function atomLine(
  record: 'ATOM  ' | 'HETATM',
  serial: number,
  name: string,
  resn: string,
  chain: string,
  resi: number,
  x: number,
  y: number,
  z: number,
  elem: string,
): string {
  const line = Array.from({ length: 80 }, () => ' ');
  const put = (start: number, value: string) => {
    for (let i = 0; i < value.length; i++) line[start + i] = value[i];
  };
  put(0, record);
  put(6, String(serial).padStart(5));
  put(12, name.padEnd(4));
  put(17, resn.padStart(3));
  put(21, chain);
  put(22, String(resi).padStart(4));
  put(30, x.toFixed(3).padStart(8));
  put(38, y.toFixed(3).padStart(8));
  put(46, z.toFixed(3).padStart(8));
  put(54, '  1.00');
  put(60, ' 20.00');
  put(76, elem.padStart(2));
  return line.join('');
}

const PDB_LINES = [
  'HEADER    SYNTHETIC TEST FIXTURE',
  atomLine('ATOM  ', 1, 'N', 'ALA', 'A', 1, 0.0, 0.0, 0.0, 'N'),
  atomLine('ATOM  ', 2, 'CA', 'ALA', 'A', 1, 1.5, 0.0, 0.0, 'C'),
  atomLine('ATOM  ', 3, 'C', 'ALA', 'A', 1, 2.5, 0.0, 0.0, 'C'),
  atomLine('ATOM  ', 4, 'O', 'ALA', 'A', 1, 2.5, 1.2, 0.0, 'O'),
  atomLine('ATOM  ', 5, 'CB', 'ALA', 'A', 1, 2.0, 1.0, 0.0, 'C'),
  atomLine('HETATM', 6, 'C1', 'MK1', 'B', 1, 3.5, 1.0, 0.0, 'C'),
  atomLine('HETATM', 7, 'O1', 'MK1', 'B', 1, 4.2, 1.6, 0.0, 'O'),
  atomLine('HETATM', 8, 'N1', 'MK1', 'B', 1, 3.8, 0.2, 0.0, 'N'),
  'END',
];
const PDB = PDB_LINES.join('\n') + '\n';

const SCRIPT_LINES = [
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

const CA_RECORD: AtomRecord = {
  key: 'A:1:ALA:CA',
  objectId: '1hsg',
  chain: 'A',
  resi: '1',
  resSeq: 1,
  insCode: '',
  resn: 'ALA',
  name: 'CA',
  altloc: '',
  elem: 'C',
  x: 1.5,
  y: 0,
  z: 0,
  isPolymer: true,
  isSolvent: false,
  isOrganic: false,
  isHydrogen: false,
  residueKey: 'A|1',
  bfactor: 20,
  id: 2,
  occupancy: 1,
  segi: '',
  ss: '',
};

function hitFor(objectId: string, key: string): ViewerAtomHit {
  return { objectId, key, cssX: 10, cssY: 20, atomX: 0, atomY: 0, depth: 0 };
}

function pointerInfo(patch: Partial<ViewerPointerInfo> = {}): ViewerPointerInfo {
  return {
    cssX: 50,
    cssY: 60,
    clientX: 150,
    clientY: 160,
    button: 0,
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    ...patch,
  };
}

// ---------------------------------------------------------------------------
// Fake viewer
// ---------------------------------------------------------------------------

class FakeViewer implements ViewerPort {
  mounted = false;
  callbacks: ViewerCallbacks | null = null;
  loaded = new Map<string, ViewerLoadParams>();
  removed: string[] = [];
  projections: ViewerProjection[] = [];
  xrayCalls: (Map<string, Set<string>> | null)[] = [];
  focused: { selection: Map<string, Set<string>>; options?: ViewerFocusOptions }[] = [];
  mousePresets: string[] = [];
  pointerIntents: ('navigate' | 'tool')[] = [];
  resets = 0;
  captures: ViewerCaptureOptions[] = [];
  snapshot: unknown = { camera: 'snapshot' };
  findRequest: ViewerFindAtomRequest | null = null;
  findResult: ViewerFoundAtom | undefined;
  projected = new Map<string, { x: number; y: number }>();

  async mount(_container: HTMLElement, callbacks: ViewerCallbacks): Promise<void> {
    this.mounted = true;
    this.callbacks = callbacks;
  }
  async unmount(): Promise<void> {
    this.mounted = false;
  }
  isMounted(): boolean {
    return this.mounted;
  }
  async loadObject(objectId: string, params: ViewerLoadParams): Promise<ViewerLoadedObject> {
    this.loaded.set(objectId, { ...params });
    if (params.format === 'pdb') {
      return { rawAtoms: parsePdbRawAtomsFallback(params.sourceText), bonds: [], title: params.name };
    }
    return { rawAtoms: [], bonds: [], title: params.name };
  }
  async removeObject(objectId: string): Promise<void> {
    this.loaded.delete(objectId);
    this.removed.push(objectId);
  }
  async clearObjects(): Promise<void> {
    this.loaded.clear();
  }
  project(projection: ViewerProjection): void {
    this.projections.push(projection);
  }
  focusSelection(selection: Map<string, Set<string>>, options?: ViewerFocusOptions): void {
    this.focused.push({ selection: cloneSelection(selection), options });
  }
  resetCamera(): void {
    this.resets += 1;
  }
  setMousePreset(preset: Parameters<ViewerPort['setMousePreset']>[0]): void {
    this.mousePresets.push(preset);
  }
  setPointerIntent(intent: Parameters<ViewerPort['setPointerIntent']>[0]): void {
    this.pointerIntents.push(intent);
  }
  async capturePng(options?: ViewerCaptureOptions): Promise<void> {
    this.captures.push(options ?? {});
  }
  setXRay(selection: Map<string, Set<string>> | null): void {
    this.xrayCalls.push(selection ? cloneSelection(selection) : null);
  }
  pickAtomAt(): ViewerAtomHit | undefined {
    return undefined;
  }
  findAtom(request: ViewerFindAtomRequest): ViewerFoundAtom | undefined {
    this.findRequest = request;
    return this.findResult;
  }
  projectAtom(objectId: string, key: string): { x: number; y: number } | undefined {
    return this.projected.get(`${objectId}|${key}`);
  }
  getCameraSnapshot(): unknown {
    return this.snapshot;
  }
  setCameraSnapshot(snapshot: unknown): void {
    this.snapshot = snapshot;
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

function lastProjectedObject(viewer: FakeViewer): ViewerProjectionObject | undefined {
  const last = viewer.projections[viewer.projections.length - 1];
  return last?.objects[0];
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('StudioSession core', () => {
  afterEach(() => {
    // Tests use timers for toast auto-dismiss; none should leak shared state.
  });

  it('auto-uniquifies display names when the same structure is loaded twice', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    await session.openPdbText(PDB, '1hsg');
    const view = session.getView();
    expect(view.objects.map((obj) => obj.name)).toEqual(['1hsg', '1hsg-2']);
    expect(view.objects.map((obj) => obj.id)).toEqual(['1hsg', '1hsg2']);
    await session.executeCommand('superpose 1hsg, 1hsg-2');
    expect(session.getView().results.some((result) => result.title.startsWith('Superpose '))).toBe(true);
  });

  it('loads PDB text and runs the §13.1 script as one undoable transaction', async () => {
    const session = new StudioSession();
    const loaded = await session.openPdbText(PDB, '1hsg');
    expect(loaded.status).toBe('ok');
    expect(session.getView().objects).toHaveLength(1);
    expect(session.getView().objects[0]).toMatchObject({ name: '1hsg', atomCount: 8, residueCount: 2 });

    const outcomes = await session.executeScript(SCRIPT_LINES.join('\n'));
    // The final `bg_color white` is a no-op because the default background is now white.
    expect(outcomes.map((item) => item.status)).toEqual(['ok', ...Array(10).fill('ok'), 'noop']);
    expect(outcomes[9]?.message).toMatch(/5 atoms in 1 residues/);

    const view = session.getView();
    expect(view.scriptLines).toEqual(SCRIPT_LINES);
    expect(view.ghostEcho).toBeNull();
    expect(view.namedSelections.map((item) => item.name).sort()).toEqual(['ligand', 'pocket']);
    // Named selections are snapshots: `select name, expr` no longer mutates (sele).
    expect(view.selection.atomCount).toBe(0);
    expect(view.selection.residueCount).toBe(0);
    expect(view.lighting.background).toBe('white');
    expect(view.lighting.preset).toBe('classic');
    expect(view.canUndo).toBe(true);

    await session.undo();
    const undone = session.getView();
    expect(undone.namedSelections).toHaveLength(0);
    expect(undone.lighting.background).toBe('white');
    expect(undone.selection.atomCount).toBe(0);

    await session.redo();
    const redone = session.getView();
    expect(redone.namedSelections.map((item) => item.name).sort()).toEqual(['ligand', 'pocket']);
    expect(redone.lighting.background).toBe('white');
  });

  it('defaults the lighting background to white and maps legacy dark commands to white', async () => {
    const session = new StudioSession();
    expect(session.getView().lighting).toEqual({ preset: 'classic', background: 'white' });

    const toWhite = await session.executeCommand('bg_color white');
    expect(toWhite.status).toBe('noop');
    expect(session.getView().lighting.background).toBe('white');

    const toHex = await session.executeCommand('bg_color "#e2e8f0"');
    expect(toHex.status).toBe('ok');
    expect(session.getView().lighting.background).toBe('#e2e8f0');

    const legacyBg = await session.executeCommand('bg_color dark');
    expect(legacyBg).toMatchObject({ status: 'ok', message: 'Background set to white.' });
    expect(session.getView().lighting.background).toBe('white');

    const legacyBgAgain = await session.executeCommand('bg_color dark');
    expect(legacyBgAgain.status).toBe('noop');
    expect(session.getView().lighting.background).toBe('white');

    await session.executeCommand('bg_color "#d1d5db"');
    const legacyStyle = await session.executeCommand('style background, dark');
    expect(legacyStyle).toMatchObject({ status: 'ok', message: 'Background set to white.' });
    expect(session.getView().lighting.background).toBe('white');

    const bad = await session.executeCommand('bg_color notacolor');
    expect(bad.status).toBe('error');
    expect(bad.message).toBe(
      "Unknown background color 'notacolor'. Use white, a palette name or #rrggbb.",
    );
  });

  it('does not expose a dark background action in the blank viewport context menu', async () => {
    const viewer = new FakeViewer();
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    viewer.callbacks!.onContextMenu(pointerInfo({ cssX: 100, cssY: 120 }));
    const menu = session.getView().contextMenu;
    expect(menu).not.toBeNull();
    const ids = menu?.actions.map((action) => action.id) ?? [];
    expect(ids).toContain('bg-white');
    expect(ids).not.toContain('bg-dark');
    expect(menu?.actions.map((action) => action.label)).not.toContain('Dark background');
  });

  it('logs failures to Console and never commits partial state', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    const unknown = await session.executeCommand('bogus');
    expect(unknown.status).toBe('error');
    expect(unknown.message).toBe(`Unknown command 'bogus'. Run "help" for the command list.`);
    expect(session.getView().consoleLog.at(-1)).toMatchObject({ kind: 'error', text: unknown.message });
    expect(session.getView().scriptLines).toEqual([]);

    const badColor = await session.executeCommand('color notacolor, polymer');
    expect(badColor.status).toBe('error');
    expect(badColor.message).toMatch(/Unknown color 'notacolor'/);
    expect(session.getView().scriptLines).toEqual([]);
    expect(session.getView().consoleLog.some((entry) => entry.kind === 'error')).toBe(true);

    const scriptOutcomes = await session.executeScript(['count_atoms polymer', 'bogus', 'count_atoms ligand'].join('\n'));
    expect(scriptOutcomes.map((item) => item.status)).toEqual(['ok', 'error']);
    expect(scriptOutcomes[0]?.message).toMatch(/5 atoms in 1 residues/);
    expect(session.getView().scriptLines).toEqual(['count_atoms polymer']);
  });

  it('runs recipes, pocket and interactions with reject-and-rollback semantics', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    await session.runRecipe('ligand-pocket-view');
    const afterRecipe = session.getView();
    expect(afterRecipe.scriptLines.length).toBeGreaterThan(0);
    expect(afterRecipe.ghostEcho).toBe(afterRecipe.scriptLines.at(-1));
    expect(afterRecipe.namedSelections.map((item) => item.name).sort()).toEqual(['ligand', 'pocket']);
    expect(afterRecipe.lighting.background).toBe('white');

    const snapshot = JSON.stringify({
      scriptLines: afterRecipe.scriptLines,
      named: afterRecipe.namedSelections,
      lighting: afterRecipe.lighting,
    });
    await expect(session.runRecipe('missing-recipe')).rejects.toThrow(/Unknown recipe/);
    const afterBadRecipe = session.getView();
    expect(
      JSON.stringify({
        scriptLines: afterBadRecipe.scriptLines,
        named: afterBadRecipe.namedSelections,
        lighting: afterBadRecipe.lighting,
      }),
    ).toBe(snapshot);

    await session.runPocket();
    const pocketView = session.getView();
    expect(pocketView.results).toHaveLength(1);
    expect(pocketView.results[0]?.tool).toBe('pocket');
    expect(pocketView.activeResultId).toBe(pocketView.results[0]?.id);
    expect(pocketView.drawer).toEqual({ open: true, tab: 'results' });
    expect(pocketView.overlays).toHaveLength(1);
    expect(pocketView.overlays[0]).toMatchObject({ kind: 'pocket', resultId: pocketView.results[0]?.id });
    const pocketResultId = pocketView.results[0]!.id;
    const pocketRowId = pocketView.results[0]!.rows[0]!.id;
    expect(pocketView.results[0]!.rows[0]!.values.residue).toBe('ALA 1');

    await session.saveResultSelection(pocketResultId);
    expect(session.getView().namedSelections.some((item) => item.source === 'analysis')).toBe(true);

    await session.clearSelection();
    await session.addResultRowToSelection(pocketResultId, pocketRowId);
    expect(session.getView().selection.atomCount).toBe(5);

    const overlayId = pocketView.overlays[0]!.id;
    session.toggleOverlay(overlayId);
    expect(session.getView().overlays[0]?.visible).toBe(false);
    await session.deleteResult(pocketResultId);
    expect(session.getView().results).toHaveLength(0);
    expect(session.getView().activeResultId).toBeNull();
    expect(session.getView().overlays[0]?.resultId).toBeUndefined();
    await session.deleteOverlay(overlayId);
    expect(session.getView().overlays).toHaveLength(0);

    await session.clearSelection();
    await session.runInteractions();
    const interactionsView = session.getView();
    expect(interactionsView.results).toHaveLength(1);
    expect(interactionsView.results[0]?.tool).toBe('interactions');
    expect(interactionsView.overlays.some((overlay) => overlay.kind === 'interactions')).toBe(true);
  });

  it('resolves expression and named TargetRefs without chain/ligand pseudo rows', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    await session.executeCommand('show sticks, polymer');

    const view = session.getView();
    expect(view.outliner.map((row) => row.kind)).toEqual(['all', 'object']);
    expect(view.outliner.every((row) => row.depth === 0)).toBe(true);
    const object = view.objects[0]!;
    expect(object.ligandInstances).toEqual([
      { id: 'B:1', label: 'MK1', chain: 'B', resi: '1', resn: 'MK1' },
    ]);
    expect(view.chains).toEqual([
      { objectId: '1hsg', chain: 'A', atomCount: 5, selectedAtomCount: 0 },
      { objectId: '1hsg', chain: 'B', atomCount: 3, selectedAtomCount: 0 },
    ]);

    const ligandTarget = {
      kind: 'expression' as const,
      expression: '(object "1hsg" and resn "MK1")',
      label: 'MK1 B:1',
    };
    await session.setColor(ligandTarget, 'yellow');
    expect(session.getView().outliner.find((row) => row.kind === 'object')?.color).toBe('#ffff00');
    await session.showRep(ligandTarget, 'sticks');
    expect(session.getView().outliner.find((row) => row.kind === 'object')?.activeReps).toContain('sticks');

    await session.selectTarget(ligandTarget, 'replace');
    expect(session.getView().selection.atomCount).toBe(3);
    await session.saveSelectionAs('ligand');
    const namedRow = session.getView().outliner.find((row) => row.kind === 'named-selection' && row.label === 'ligand');
    expect(namedRow).toBeTruthy();
    await session.setColor(namedRow!.target, 'cyan');
    expect(session.getView().outliner.find((row) => row.id === namedRow!.id)?.color).toBe('#00ffff');

    const chainTarget = {
      kind: 'expression' as const,
      expression: '(object "1hsg" and chain "A")',
      label: 'Chain A',
    };
    await session.selectTarget(chainTarget, 'add');
    expect(session.getView().selection.atomCount).toBe(8);
    await session.selectTarget(chainTarget, 'subtract');
    expect(session.getView().selection.atomCount).toBe(3);
    await session.clearSelection();
    expect(session.getView().selection.atomCount).toBe(0);
  });

  it('focuses a result row in the viewer without changing (sele)', async () => {
    const viewer = new FakeViewer();
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(PDB, '1hsg');
    await session.runPocket();
    const result = session.getView().results.find((item) => item.tool === 'pocket')!;
    const row = result.rows[0]!;
    const before = session.getView().selection;

    await session.focusResultRow(result.id, row.id);

    expect(viewer.focused).toHaveLength(1);
    expect(selectionSize(viewer.focused[0]!.selection)).toBeGreaterThan(0);
    expect(session.getView().selection).toEqual(before);
  });

  it('syncs objects to a mounted viewer and supports context actions', async () => {
    const viewer = new FakeViewer();
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    expect(session.getView().viewerReady).toBe(true);
    expect(viewer.callbacks).not.toBeNull();

    await session.openPdbText(PDB, '1hsg');
    await settle();
    expect(viewer.loaded.has('1hsg')).toBe(true);
    expect(lastProjectedObject(viewer)?.objectId).toBe('1hsg');
    expect(lastProjectedObject(viewer)?.visible).toBe(true);

    const callbacks = viewer.callbacks!;
    callbacks.onContextMenu(pointerInfo({ cssX: 100, cssY: 120, hit: hitFor('1hsg', 'B:1:MK1:C1') }));
    const menu = session.getView().contextMenu;
    expect(menu).not.toBeNull();
    expect(menu).toMatchObject({ x: 100, y: 120, hitKind: 'ligand' });
    expect(menu?.actions.map((action) => action.id)).toEqual(
      expect.arrayContaining(['show-sticks', 'hide', 'select-pocket', 'interactions', 'measure-from', 'copy-selection']),
    );

    await session.runContextAction('select-pocket');
    expect(session.getView().contextMenu).toBeNull();
    const pocketSelection = session.getView().namedSelections.find((item) => item.name === 'pocket');
    expect(pocketSelection).toBeTruthy();
    // Context action updates (sele) to the pocket as well, in one undo step.
    expect(session.getView().selection.atomCount).toBeGreaterThan(0);
    expect(session.getView().selection.atomCount).toBe(pocketSelection?.atomCount);
    expect(session.getView().canUndo).toBe(true);
    await settle();
    const sticksMask = lastProjectedObject(viewer)?.masks.sticks;
    expect(sticksMask).toBeTruthy();

    await session.undo();
    expect(session.getView().namedSelections.some((item) => item.name === 'pocket')).toBe(false);
    expect(session.getView().selection.atomCount).toBe(0);
  });

  it('dismisses the context menu synchronously before the action settles', async () => {
    const viewer = new FakeViewer();
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(PDB, '1hsg');
    await settle();

    viewer.callbacks!.onContextMenu(
      pointerInfo({ cssX: 100, cssY: 120, hit: hitFor('1hsg', 'B:1:MK1:C1') }),
    );
    expect(session.getView().contextMenu).not.toBeNull();

    let nullMenuPublishes = 0;
    const unsubscribe = session.subscribe(() => {
      if (session.getView().contextMenu === null) nullMenuPublishes += 1;
    });
    const pending = session.runContextAction('select-pocket');
    expect(session.getView().contextMenu).toBeNull();
    expect(nullMenuPublishes).toBeGreaterThanOrEqual(1);
    unsubscribe();

    await pending;
    expect(session.getView().contextMenu).toBeNull();
  });

  it('computes magnetic CA snap and X-Ray sidechain peek when the opt-in magnet is on', async () => {
    const viewer = new FakeViewer();
    viewer.findResult = {
      hit: hitFor('1hsg', CA_RECORD.key),
      atom: CA_RECORD,
      distance: 3,
    };
    viewer.projected.set('1hsg|A:1:ALA:CA', { x: 40, y: 30 });
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(PDB, '1hsg');
    await settle();

    session.setProfile({ enableXRayMeasurePeek: true });
    session.setActiveTool('measure');
    const callbacks = viewer.callbacks!;
    callbacks.onPointerMove(pointerInfo({ cssX: 50, cssY: 60 }));
    expect(viewer.findRequest?.maxDistance).toBe(24);
    expect(viewer.findRequest?.predicate?.(CA_RECORD)).toBe(true);
    expect(
      viewer.findRequest?.predicate?.({
        ...CA_RECORD,
        key: 'B:1:MK1:C1',
        chain: 'B',
        resi: '1',
        resn: 'MK1',
        name: 'C1',
        isPolymer: false,
        isOrganic: true,
        residueKey: 'B|1',
      }),
    ).toBe(false);

    const view = session.getView();
    expect(view.snap).toEqual({ label: 'Snap → A:ALA1:CA', x: 52, y: 22 });
    expect(view.xrayPeek).toBe(true);
    const lastXRay = viewer.xrayCalls.at(-1);
    expect(lastXRay).toBeTruthy();
    expect(selectionSize(lastXRay!)).toBe(4);
    expect(lastXRay!.get('1hsg')?.has('A:1:ALA:CB')).toBe(true);
    expect(lastXRay!.get('1hsg')?.has('A:1:ALA:CA')).toBe(false);

    callbacks.onPointerLeave();
    expect(session.getView().snap).toBeNull();
    expect(session.getView().xrayPeek).toBe(false);
    expect(viewer.xrayCalls.at(-1)).toBeNull();
  });

  it('widens the CA magnet for backbone hits when the opt-in magnet is on', async () => {
    const viewer = new FakeViewer();
    const calls: ViewerFindAtomRequest[] = [];
    viewer.findAtom = (request) => {
      calls.push(request);
      if (request.maxDistance === 48) {
        return { hit: hitFor('1hsg', CA_RECORD.key), atom: CA_RECORD, distance: 20 };
      }
      return undefined;
    };
    viewer.projected.set('1hsg|A:1:ALA:CA', { x: 40, y: 30 });
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(PDB, '1hsg');
    await settle();

    session.setProfile({ enableXRayMeasurePeek: true });
    session.setActiveTool('measure');
    const callbacks = viewer.callbacks!;
    callbacks.onPointerMove(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:C') }));
    expect(calls.map((call) => call.maxDistance)).toEqual([24, 48]);
    expect(session.getView().snap?.label).toBe('Snap → A:ALA1:CA');

    callbacks.onPointerMove(pointerInfo({ cssX: 60, cssY: 70, hit: hitFor('1hsg', 'A:1:ALA:CB') }));
    expect(calls.map((call) => call.maxDistance)).toEqual([24, 48, 24]);
    expect(session.getView().snap?.label).toBe('Snap → A:ALA1:CB');
  });

  it('records distance measurements from Measure clicks', async () => {
    const viewer = new FakeViewer();
    viewer.findResult = { hit: hitFor('1hsg', CA_RECORD.key), atom: CA_RECORD, distance: 2 };
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(PDB, '1hsg');
    await settle();

    session.setActiveTool('measure');
    const callbacks = viewer.callbacks!;
    callbacks.onPointerMove(pointerInfo({ hit: hitFor('1hsg', CA_RECORD.key) }));
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', CA_RECORD.key) })); // the clicked atom
    expect(session.getView().measurePicks).toEqual(['A:ALA1:CA']);
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'B:1:MK1:C1') }));
    await settle();

    const view = session.getView();
    expect(view.measurePicks).toEqual([]);
    expect(view.snap).toBeNull();
    expect(view.results).toHaveLength(1);
    expect(view.results[0]?.tool).toBe('distance');
    expect(view.results[0]?.rows).toHaveLength(1);
    expect(view.overlays).toHaveLength(1);
    expect(view.overlays[0]?.kind).toBe('measurement');
    expect(view.activeTool).toBe('measure');
  });

  it('T13: records angle and dihedral Measure clicks (2/3/4 picks) and clears picks on cancel or kind switch', async () => {
    const measurePdb = [
      'HEADER    T13 MEASUREMENT FIXTURE',
      atomLine('ATOM  ', 1, 'N', 'ALA', 'A', 1, 0.0, 1.0, 0.0, 'N'),
      atomLine('ATOM  ', 2, 'CA', 'ALA', 'A', 1, 0.0, 0.0, 0.0, 'C'),
      atomLine('ATOM  ', 3, 'C', 'ALA', 'A', 1, 1.0, 0.0, 0.0, 'C'),
      atomLine('ATOM  ', 4, 'O', 'ALA', 'A', 1, 1.5, 0.5, Math.sqrt(3) / 2, 'O'),
      'END',
    ].join('\n') + '\n';
    const viewer = new FakeViewer();
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(measurePdb, 'measure');
    await settle();

    session.setActiveTool('measure');
    const callbacks = viewer.callbacks!;
    const clickKey = (key: string) => callbacks.onClick(pointerInfo({ hit: hitFor('measure', key) }));

    // Angle: N-CA-C is a right angle (independent coordinates in the fixture).
    session.setMeasureKind('angle');
    clickKey('A:1:ALA:N');
    clickKey('A:1:ALA:CA');
    expect(session.getView().measurePicks.length).toBe(2);
    clickKey('A:1:ALA:C');
    await settle();
    let view = session.getView();
    expect(view.results).toHaveLength(1);
    expect(view.results[0]).toMatchObject({ tool: 'angle', status: 'ready' });
    expect(view.results[0]?.rows[0]?.values.value).toBeCloseTo(90, 2);
    expect(view.overlays[0]).toMatchObject({ kind: 'measurement', label: 'Angle angle 1: 90.0°' });

    // Switching kind or cancel clears partial picks without creating a result.
    session.setMeasureKind('dihedral');
    clickKey('A:1:ALA:N');
    clickKey('A:1:ALA:CA');
    expect(session.getView().measurePicks.length).toBe(2);
    session.setMeasureKind('dihedral');
    expect(session.getView().measurePicks.length).toBe(0);
    clickKey('A:1:ALA:N');
    clickKey('A:1:ALA:CA');
    session.cancelMeasure();
    expect(session.getView().measurePicks.length).toBe(0);
    expect(session.getView().results).toHaveLength(1);

    // Dihedral: N-CA-C-O is +60 degrees by the IUPAC sign convention.
    clickKey('A:1:ALA:N');
    clickKey('A:1:ALA:CA');
    clickKey('A:1:ALA:C');
    expect(session.getView().measurePicks.length).toBe(3);
    clickKey('A:1:ALA:O');
    await settle();
    view = session.getView();
    expect(view.results).toHaveLength(2);
    expect(view.results[1]).toMatchObject({ tool: 'dihedral', status: 'ready' });
    expect(view.results[1]?.rows[0]?.values.value).toBeCloseTo(60, 2);
    expect(view.overlays[1]).toMatchObject({ kind: 'measurement', label: 'Dihedral dihedral 2: 60.0°' });
  });

  it('applies pick granularity and pick mode to 3D clicks', async () => {
    const viewer = new FakeViewer();
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(PDB, '1hsg');
    await settle();

    session.setPickGranularity('atom');
    session.setPickMode('add');
    session.setActiveTool('pick');
    expect(session.getView()).toMatchObject({ pickGranularity: 'atom', pickMode: 'add', activeTool: 'pick' });

    const callbacks = viewer.callbacks!;
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(1);

    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'B:1:MK1:C1') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(2);

    session.setPickMode('subtract');
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(1);

    session.setPickGranularity('residue');
    session.setPickMode('replace');
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:N') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(5);

    session.setActiveTool(null);
    await session.clearSelection();

    // Modern single click mirrors native Mol*: it selects the clicked residue
    // into (sele); focus and the persistent mark are handled natively by the
    // Mol* adapter. The viewer sync may re-apply transient state, but it must
    // stay a null X-Ray (no hover preview) and never move the camera.
    const focusBefore = viewer.focused.length;
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'B:1:MK1:C1') }));
    await settle();
    const modernSelection = session.getView().selection;
    expect(modernSelection.atomCount).toBeGreaterThan(0);
    expect(modernSelection.members.find((m) => m.objectId === '1hsg')?.keys).toContain('B:1:MK1:C1');
    expect(viewer.xrayCalls.at(-1)).toBeNull();
    expect(viewer.focused.length).toBe(focusBefore);
    expect(session.getView().canUndo).toBe(true);

    // Blank click deselects everything, like Mol*'s clickDeselectAllOnEmpty.
    callbacks.onClick(pointerInfo());
    await settle();
    expect(session.getView().selection.atomCount).toBe(0);
    expect(viewer.xrayCalls.at(-1)).toBeNull();
  });

  it('toggles the PyMOL selection on click and rolls back within the 250 ms double-click window', async () => {
    const viewer = new FakeViewer();
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(PDB, '1hsg');
    await settle();
    session.setProfile({ mousePreset: 'pymol' });
    expect(viewer.mousePresets.at(-1)).toBe('pymol');
    const callbacks = viewer.callbacks!;
    const undoDepthBefore = (session as any).undoStack.length;

    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(5); // residue granularity
    expect(session.getView().canUndo).toBe(true);

    // Second click within 250 ms on the same target rolls back the first click
    // and focuses, without toggling again and without leaving undo history.
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(0);
    expect((session as any).undoStack.length).toBe(undoDepthBefore);
    expect(viewer.focused.length).toBe(1);
    expect(viewer.focused.at(-1)?.selection.get('1hsg')?.size).toBe(5);
  });

  it('commits PyMOL pending clicks on timeout, other targets, preset switch and mutations', async () => {
    const viewer = new FakeViewer();
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(PDB, '1hsg');
    await settle();
    session.setProfile({ mousePreset: 'pymol' });
    const callbacks = viewer.callbacks!;

    // Blank click clears (sele) like PyMOL.
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(5);
    callbacks.onClick(pointerInfo());
    await settle();
    expect(session.getView().selection.atomCount).toBe(0);

    // Different target within the window commits the pending click and toggles.
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'B:1:MK1:C1') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(3);

    // Switching preset commits the pending click instead of rolling it back.
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(8);
    session.setProfile({ mousePreset: 'modern' });
    expect(session.getView().selection.atomCount).toBe(8);
    expect(viewer.mousePresets.at(-1)).toBe('modern');
    expect(viewer.focused.length).toBe(0);

    // Any domain mutation commits the pending click.
    session.setProfile({ mousePreset: 'pymol' });
    await session.executeCommand('deselect');
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(5);
    await session.executeCommand('select resn MK1');
    await settle();
    expect(session.getView().selection.atomCount).toBe(3);

    // A script batch (non-atomic runBatch) commits the pending click too, so
    // the next click on the same target toggles instead of rolling back.
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(8);
    await session.executeScript('select resn MK1');
    await settle();
    expect(session.getView().selection.atomCount).toBe(3);
    expect((session as any).pendingPyMol).toBeNull();
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA') }));
    await settle();
    expect(viewer.focused.length).toBe(0);
    expect(session.getView().selection.atomCount).toBe(8);
  });

  it('clears (sele) and commits the pending PyMOL click when the blank viewport is clicked', async () => {
    const viewer = new FakeViewer();
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(PDB, '1hsg');
    await settle();
    session.setProfile({ mousePreset: 'pymol' });
    const callbacks = viewer.callbacks!;

    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(5);
    const depthAfterFirstClick = (session as any).undoStack.length;
    expect((session as any).pendingPyMol).not.toBeNull();

    // Blank click commits the pending window and clears (sele) in one extra
    // undo step, like clicking empty space in PyMOL.
    callbacks.onClick(pointerInfo());
    await settle();
    expect(session.getView().selection.atomCount).toBe(0);
    expect((session as any).pendingPyMol).toBeNull();
    expect((session as any).undoStack.length).toBe(depthAfterFirstClick + 1);

    // Same target right after the blank click toggles back in normally: no
    // rollback and no focus, and this click has its own undo entry.
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(5);
    expect((session as any).undoStack.length).toBe(depthAfterFirstClick + 2);
    expect(viewer.focused.length).toBe(0);
  });

  it('uses the active pick granularity for PyMOL click, Shift+click and Pick, and signals pointer intent', async () => {
    const viewer = new FakeViewer();
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    expect(viewer.mousePresets.at(-1)).toBe('modern');
    expect(viewer.pointerIntents.at(-1)).toBe('navigate');
    await session.openPdbText(PDB, '1hsg');
    await settle();
    const callbacks = viewer.callbacks!;

    // Shift+click adds at the active granularity in one undo step without focusing.
    session.setPickGranularity('atom');
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA'), shiftKey: true }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(1);
    expect(viewer.focused.length).toBe(0);
    await session.undo();
    expect(session.getView().selection.atomCount).toBe(0);

    // PyMOL click uses the active granularity too.
    session.setProfile({ mousePreset: 'pymol' });
    const undoDepthBefore = (session as any).undoStack.length;
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(1);
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(0);
    expect((session as any).undoStack.length).toBe(undoDepthBefore);
    expect(viewer.focused.at(-1)?.selection.get('1hsg')?.size).toBe(1);

    // Pick/Measure tools switch the adapter to tool pointer intent; leaving restores navigation.
    session.setActiveTool('pick');
    expect(viewer.pointerIntents.at(-1)).toBe('tool');
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(1);
    session.setPickGranularity('atom');
    session.setActiveTool('measure');
    expect(viewer.pointerIntents.at(-1)).toBe('tool');
    session.setActiveTool(null);
    expect(viewer.pointerIntents.at(-1)).toBe('navigate');
  });

  it('commits a pending PyMOL click after the 250 ms window expires', async () => {
    const viewer = new FakeViewer();
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(PDB, '1hsg');
    await settle();
    session.setProfile({ mousePreset: 'pymol' });
    const callbacks = viewer.callbacks!;

    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(5);
    await new Promise((resolve) => setTimeout(resolve, 290));
    // After the window, a click on the same target toggles normally again.
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:N') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(0);
    expect(viewer.focused.length).toBe(0);
  });

  it('saves and reopens a project round-trip', async () => {
    const blobs: Blob[] = [];
    const anchors: { download: string; href: string }[] = [];
    const g = globalThis as unknown as {
      document?: unknown;
      URL: typeof URL;
    };
    const originalDocument = g.document;
    const originalCreate = g.URL.createObjectURL;
    const originalRevoke = g.URL.revokeObjectURL;
    g.document = {
      createElement: () => {
        const anchor = {
          download: '',
          href: '',
          style: {} as Record<string, string>,
          click() {},
          remove() {},
        };
        anchors.push(anchor);
        return anchor;
      },
      body: { appendChild() {} },
    };
    g.URL.createObjectURL = (blob: Blob | MediaSource) => {
      blobs.push(blob as Blob);
      return 'blob:test';
    };
    g.URL.revokeObjectURL = () => undefined;

    try {
      const session = new StudioSession();
      await session.openPdbText(PDB, '1hsg');
      await session.executeScript(SCRIPT_LINES.join('\n'));
      await session.selectTarget({ kind: 'expression', expression: 'resn MK1', label: 'MK1' }, 'replace');
      session.setProfile({ mousePreset: 'pymol', showGhostCommandEcho: false });
      session.setDrawer(true, 'script');
      session.setRightCollapsed(true);
      session.setSequenceVisible(false);
      await session.saveProject();
      expect(session.getView().project.dirty).toBe(false);
      expect(blobs).toHaveLength(1);
      const json = await blobs[0]!.text();
      expect(anchors[0]?.download).toMatch(/\.molstudio\.json$/);

      const reopened = new StudioSession();
      const fakeFile = { name: 'roundtrip.molstudio.json', text: async () => json } as unknown as File;
      await reopened.openProjectFile(fakeFile);
      const view = reopened.getView();
      expect(view.project.dirty).toBe(false);
      expect(view.objects).toHaveLength(1);
      expect(view.namedSelections.map((item) => item.name).sort()).toEqual(['ligand', 'pocket']);
      expect(view.selection.atomCount).toBe(3);
      expect(view.lighting.background).toBe('white');
      expect(view.profile.mousePreset).toBe('pymol');
      expect(view.profile.showGhostCommandEcho).toBe(false);
      expect(view.drawer).toEqual({ open: true, tab: 'script' });
      expect(view.rightCollapsed).toBe(true);
      expect(view.sequenceVisible).toBe(false);
      expect(view.canUndo).toBe(false);
      expect(view.scriptLines).toEqual([]);
    } finally {
      if (originalDocument === undefined) delete g.document;
      else g.document = originalDocument;
      g.URL.createObjectURL = originalCreate;
      g.URL.revokeObjectURL = originalRevoke;
    }
  });

  it('exports result CSV and rejects capture without a mounted viewer', async () => {
    const blobs: Blob[] = [];
    const anchors: { download: string }[] = [];
    const g = globalThis as unknown as { document?: unknown; URL: typeof URL };
    const originalDocument = g.document;
    const originalCreate = g.URL.createObjectURL;
    const originalRevoke = g.URL.revokeObjectURL;
    g.document = {
      createElement: () => {
        const anchor = { download: '', href: '', style: {}, click() {}, remove() {} };
        anchors.push(anchor);
        return anchor;
      },
      body: { appendChild() {} },
    };
    g.URL.createObjectURL = (blob: Blob | MediaSource) => {
      blobs.push(blob as Blob);
      return 'blob:test';
    };
    g.URL.revokeObjectURL = () => undefined;
    try {
      const session = new StudioSession();
      await session.openPdbText(PDB, '1hsg');
      await session.runPocket();
      const result = session.getView().results[0]!;
      session.exportResultCsv(result.id);
      const csv = await blobs[0]!.text();
      expect(csv.split('\r\n')[0]).toBe('Residue,Chain,Min distance (Å),Atoms,Object');
      expect(anchors[0]?.download).toBe(`ligand-neighborhood-5_${result.id}.csv`);

      await expect(session.capturePng()).rejects.toThrow('PNG capture requires the 3D viewer to be mounted.');
      expect(session.getView().consoleLog.at(-1)).toMatchObject({ kind: 'error' });
    } finally {
      if (originalDocument === undefined) delete g.document;
      else g.document = originalDocument;
      g.URL.createObjectURL = originalCreate;
      g.URL.revokeObjectURL = originalRevoke;
    }
  });

  it('restores loaded objects and the committed domain when opening a project fails', async () => {
    const viewer = new FakeViewer();
    const originalLoad = viewer.loadObject.bind(viewer);
    viewer.loadObject = async (objectId, params) => {
      if (objectId === 'broken') throw new Error('Unable to parse mmCIF structure');
      return originalLoad(objectId, params);
    };
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(PDB, '1hsg');
    await settle();
    expect(viewer.loaded.has('1hsg')).toBe(true);
    expect(viewer.loaded.get('1hsg')?.format).toBe('pdb');
    expect(lastProjectedObject(viewer)?.objectId).toBe('1hsg');

    const project = {
      format: 'molstudio-project',
      schemaVersion: 1,
      projectName: 'Broken project',
      objects: [
        // Same id as the committed PDB object: a failed open must still force
        // the old PDB to be reloaded instead of keeping the new mmCIF cell.
        { id: '1hsg', name: '1hsg', format: 'mmcif', sourceText: 'data_ok\n', revision: 1 },
        { id: 'broken', name: 'broken', format: 'mmcif', sourceText: 'data_broken\n', revision: 1 },
      ],
      currentSelection: [],
      selections: [],
      measurements: [],
      results: [],
      overlays: [],
      activeResultId: null,
    };
    const file = {
      name: 'broken.molstudio.json',
      text: async () => JSON.stringify(project),
    } as unknown as File;

    await expect(session.openProjectFile(file)).rejects.toThrow('Unable to parse mmCIF structure');
    await settle();

    const view = session.getView();
    expect(view.objects.map((obj) => obj.id)).toEqual(['1hsg']);
    expect(view.objects[0]?.format).toBe('pdb');
    expect(view.consoleLog.at(-1)).toMatchObject({ kind: 'error' });
    expect(viewer.loaded.has('broken')).toBe(false);
    expect([...viewer.loaded.keys()]).toEqual(['1hsg']);
    expect(viewer.loaded.get('1hsg')?.format).toBe('pdb');
    expect(lastProjectedObject(viewer)?.objectId).toBe('1hsg');
    expect((session as unknown as { loadedViewerIds: Set<string> }).loadedViewerIds).toEqual(new Set(['1hsg']));
  });
  it('rejects a legacy project whose superpose transform cannot rewrite its source before replacing the open project', async () => {
    const viewer = new FakeViewer();
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(PDB, '1hsg');
    await settle();
    const multimodel = readFileSync(resolve(process.cwd(), 'tests/fixtures/selection/multimodel.pdb'), 'utf8');
    const project = {
      format: 'molstudio-project',
      schemaVersion: 1,
      projectName: 'Legacy superposed multimodel',
      objects: [
        {
          id: 'multi',
          name: 'multi',
          format: 'pdb',
          sourceText: multimodel,
          revision: 1,
          visible: true,
          masks: {},
          colors: {},
          labels: {},
          superpose: {
            transform: {
              rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1],
              translation: [0, 0, 0],
            },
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
    const file = {
      name: 'legacy.molstudio.json',
      text: async () => JSON.stringify(project),
    } as unknown as File;

    await expect(session.openProjectFile(file)).rejects.toThrow(
      /Superpose cannot rewrite structure 'multi': PDB coordinate rows \(2\) do not match loaded atoms \(1\)/,
    );
    await settle();

    const view = session.getView();
    expect(view.objects.map((obj) => obj.id)).toEqual(['1hsg']);
    expect(view.objects[0]?.superposed).toBe(false);
    expect(view.consoleLog.at(-1)).toMatchObject({ kind: 'error' });
    expect([...viewer.loaded.keys()]).toEqual(['1hsg']);
    expect(lastProjectedObject(viewer)?.objectId).toBe('1hsg');
  });
  it('previews, applies, and saves selections without console/script history and with single-step undo', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    const initial = session.getView();
    expect(initial.outliner.every((row) => row.depth === 0)).toBe(true);
    const baseline = {
      console: initial.consoleLog.length,
      script: initial.scriptLines.length,
      history: initial.commandHistory.length,
    };

    expect(session.getSelectionPreview('resn MK1')).toEqual({
      atomCount: 3,
      residueCount: 1,
      objectCount: 1,
    });
    expect(session.getSelectionPreview('name NOPE')).toEqual({
      atomCount: 0,
      residueCount: 0,
      objectCount: 0,
    });
    expect(() => session.getSelectionPreview('byring 1')).toThrow(SelectionError);
    expect(session.getSelectionPreview('resn MK1')).toEqual({
      atomCount: 3,
      residueCount: 1,
      objectCount: 1,
    });

    await session.applySelectionExpression('resn MK1');
    let view = session.getView();
    expect(view.selection.atomCount).toBe(3);
    expect(view.selection.residueCount).toBe(1);
    expect(view.consoleLog.length).toBe(baseline.console);
    expect(view.scriptLines.length).toBe(baseline.script);
    expect(view.commandHistory.length).toBe(baseline.history);
    await session.undo();
    expect(session.getView().selection.atomCount).toBe(0);
    await session.redo();
    expect(session.getView().selection.atomCount).toBe(3);

    await session.saveSelectionExpression('pick', 'resn MK1');
    view = session.getView();
    expect(view.selection.atomCount).toBe(3);
    expect(view.namedSelections.find((sel) => sel.name === 'pick')?.atomCount).toBe(3);
    expect(view.consoleLog.length).toBe(baseline.console);
    expect(view.scriptLines.length).toBe(baseline.script);
    expect(view.commandHistory.length).toBe(baseline.history);
    const pickId = view.namedSelections.find((sel) => sel.name === 'pick')?.id;
    await session.undo();
    view = session.getView();
    expect(view.namedSelections.some((sel) => sel.name === 'pick')).toBe(false);
    expect(view.selection.atomCount).toBe(3);
    await session.redo();
    expect(session.getView().namedSelections.find((sel) => sel.name === 'pick')?.id).toBe(pickId);

    // Overwrite keeps the same id and is one undoable step.
    await session.saveSelectionExpression('pick', 'chain A');
    view = session.getView();
    expect(view.namedSelections.filter((sel) => sel.name === 'pick')).toHaveLength(1);
    expect(view.namedSelections.find((sel) => sel.name === 'pick')?.atomCount).toBe(5);
    expect(view.selection.atomCount).toBe(3);
    await session.undo();
    expect(session.getView().namedSelections.find((sel) => sel.name === 'pick')?.atomCount).toBe(3);
    await expect(session.saveSelectionExpression('sele', 'name CA')).rejects.toThrow();
  });

  it('select writes (sele) for one argument and named snapshots for named selections', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    const oneArg = await session.executeCommand('select resn MK1');
    expect(oneArg.status).toBe('ok');
    expect(session.getView().selection.atomCount).toBe(3);
    expect(session.getView().namedSelections.map((sel) => sel.name)).toEqual([]);
    let outliner = session.getView().outliner;
    expect(outliner.filter((row) => row.kind === 'selection')).toHaveLength(1);
    expect(outliner.filter((row) => row.kind === 'named-selection')).toHaveLength(0);

    const named = await session.executeCommand('select mypick, name CA');
    expect(named.status).toBe('ok');
    // Named selections are snapshots and never modify (sele).
    expect(session.getView().selection.atomCount).toBe(3);
    expect(session.getView().namedSelections.find((sel) => sel.name === 'mypick')?.atomCount).toBe(1);
    outliner = session.getView().outliner;
    expect(outliner.find((row) => row.kind === 'named-selection' && row.label === 'mypick')?.depth).toBe(0);

    const empty = await session.executeCommand('select empty, resn NOPE');
    expect(empty.status).toBe('ok');
    expect(empty.warnings).toEqual(["Selection 'empty' matched no atoms."]);
    expect(session.getView().namedSelections.find((sel) => sel.name === 'empty')?.atomCount).toBe(0);
    expect(session.getView().selection.atomCount).toBe(3);
    outliner = session.getView().outliner;
    expect(outliner.some((row) => row.kind === 'named-selection' && row.label === 'empty')).toBe(true);

    const writeSele = await session.executeCommand('select sele, chain A');
    expect(writeSele.status).toBe('ok');
    expect(session.getView().selection.atomCount).toBe(5);
    expect(session.getView().namedSelections.map((sel) => sel.name).sort()).toEqual(['empty', 'mypick']);

    const noMatch = await session.executeCommand('select resn NOPE');
    expect(noMatch.status).toBe('ok');
    expect(noMatch.warnings).toEqual(["Selection '(sele)' matched no atoms."]);
    expect(session.getView().selection.atomCount).toBe(0);
    expect(session.getView().outliner.some((row) => row.kind === 'selection')).toBe(false);

    // Empty named rows survive object removal.
    await session.deleteTarget({ kind: 'object', objectId: '1hsg' });
    expect(session.getView().namedSelections.map((sel) => sel.name).sort()).toEqual(['empty', 'mypick']);
  });

  it('loads only the first model of a multi-model PDB and reports the warning', async () => {
    const text = readFileSync(resolve(process.cwd(), 'tests/fixtures/selection/multimodel.pdb'), 'utf8');
    expect(parsePdbText(text).warnings).toContain(MULTI_MODEL_WARNING);
    const fallback = parsePdbStructureFallback(text, 'multimodel');
    expect(fallback.warnings).toContain(MULTI_MODEL_WARNING);
    expect(fallback.table.atoms).toHaveLength(1);
    expect(fallback.table.atoms[0]?.x).toBe(0);

    const session = new StudioSession();
    const outcome = await session.openPdbText(text, 'multimodel');
    expect(outcome.status).toBe('ok');
    expect(outcome.warnings).toEqual([MULTI_MODEL_WARNING]);
    expect(session.getView().objects[0]).toMatchObject({ name: 'multimodel', atomCount: 1 });
  });

  it('keeps an empty named selection across a project save/load round-trip', async () => {
    const blobs: Blob[] = [];
    const g = globalThis as unknown as { document?: unknown; URL: typeof URL };
    const originalDocument = g.document;
    const originalCreate = g.URL.createObjectURL;
    const originalRevoke = g.URL.revokeObjectURL;
    g.document = {
      createElement: () => ({
        download: '',
        href: '',
        style: {} as Record<string, string>,
        click() {},
        remove() {},
      }),
      body: { appendChild() {} },
    };
    g.URL.createObjectURL = (blob: Blob | MediaSource) => {
      blobs.push(blob as Blob);
      return 'blob:test';
    };
    g.URL.revokeObjectURL = () => undefined;

    try {
      const session = new StudioSession();
      await session.openPdbText(PDB, '1hsg');
      const selected = await session.executeCommand('select empty, resn NOPE');
      expect(selected.status).toBe('ok');
      expect(selected.warnings).toEqual(["Selection 'empty' matched no atoms."]);
      expect(session.getView().namedSelections.find((sel) => sel.name === 'empty')?.atomCount).toBe(0);

      await session.saveProject();
      expect(blobs).toHaveLength(1);
      const json = await blobs[0]!.text();
      const project = parseProjectJson(json);
      expect(project.selections.find((sel) => sel.name === 'empty')?.members).toEqual([]);

      const reopened = new StudioSession();
      const fakeFile = { name: 'empty.molstudio.json', text: async () => json } as unknown as File;
      await reopened.openProjectFile(fakeFile);
      const view = reopened.getView();
      expect(view.namedSelections.map((sel) => sel.name)).toEqual(['empty']);
      expect(view.namedSelections[0]?.atomCount).toBe(0);
      const emptyRow = view.outliner.find((row) => row.kind === 'named-selection' && row.label === 'empty');
      expect(emptyRow).toBeDefined();
      expect(emptyRow?.atomCount).toBe(0);
    } finally {
      if (originalDocument === undefined) delete g.document;
      else g.document = originalDocument;
      g.URL.createObjectURL = originalCreate;
      g.URL.revokeObjectURL = originalRevoke;
    }
  });

  it('never marks the all row selection-active while object, (sele) and named rows stay accurate', async () => {
    const otherPdb = [
      'HEADER    OTHER SYNTHETIC TEST FIXTURE',
      atomLine('ATOM  ', 1, 'N', 'GLY', 'C', 1, 0.0, 0.0, 0.0, 'N'),
      'END',
    ].join('\n') + '\n';
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    await session.openPdbText(otherPdb, 'other');

    let rows = session.getView().outliner;
    expect(rows.find((row) => row.kind === 'all')?.selectionActive).toBe(false);
    expect(rows.some((row) => row.kind === 'selection')).toBe(false);

    await session.executeCommand('select mypick, resn MK1');
    await session.executeCommand('select resn MK1');
    rows = session.getView().outliner;
    expect(rows.find((row) => row.kind === 'all')?.selectionActive).toBe(false);
    expect(rows.find((row) => row.kind === 'object' && row.label === '1hsg')?.selectionActive).toBe(true);
    expect(rows.find((row) => row.kind === 'object' && row.label === 'other')?.selectionActive).toBe(false);
    expect(rows.find((row) => row.kind === 'selection')?.selectionActive).toBe(true);
    const named = rows.find((row) => row.kind === 'named-selection' && row.label === 'mypick');
    expect(named?.atomCount).toBe(3);
    expect(named?.selectionActive).toBe(false);
  });

  it('marks analysis results stale when project coordinates change while topology revision is unchanged', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    await session.runPocket();
    const view = session.getView();
    expect(view.results[0]?.status).toBe('ready');
    expect(view.results[0]?.tool).toBe('pocket');

    const data = serializeProject((session as unknown as { domain: Parameters<typeof serializeProject>[0] }).domain, {
      profile: view.profile,
      activeResultId: view.activeResultId,
    });
    const target = data.objects.find((object) => object.id === '1hsg')!;
    const lines = target.sourceText.split(/\r?\n/);
    let changed = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (!line.startsWith('ATOM') && !line.startsWith('HETATM')) continue;
      if (line.slice(21, 22) !== 'A' || line.slice(22, 26).trim() !== '1') continue;
      const y = Number(line.slice(38, 46)) + 2;
      lines[i] = line.slice(0, 38) + y.toFixed(3).padStart(8) + line.slice(46);
      changed += 1;
    }
    expect(changed).toBeGreaterThan(0);
    target.sourceText = lines.join('\n');

    const reopened = new StudioSession();
    const fakeFile = {
      name: 'coord-changed.molstudio.json',
      text: async () => JSON.stringify(data),
    } as unknown as File;
    await reopened.openProjectFile(fakeFile);
    const reopenedView = reopened.getView();
    expect(reopenedView.results[0]?.tool).toBe('pocket');
    expect(reopenedView.results[0]?.status).toBe('stale');
    const objectRow = reopenedView.objects.find((object) => object.id === '1hsg');
    expect(objectRow).toBeDefined();
    expect(((reopened as unknown as { domain: { objects: { revision: number }[] } }).domain.objects[0]!.revision)).toBe(2);
  });

  it('marks analysis results stale when an object revision is bumped', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    await session.runPocket();
    const before = session.getView();
    expect(before.results[0]?.status).toBe('ready');
    const data = serializeProject((session as unknown as { domain: Parameters<typeof serializeProject>[0] }).domain, {
      profile: before.profile,
      activeResultId: before.activeResultId,
    });
    data.objects[0]!.revision += 1;
    const reopened = new StudioSession();
    const fakeFile = {
      name: 'topo-changed.molstudio.json',
      text: async () => JSON.stringify(data),
    } as unknown as File;
    await reopened.openProjectFile(fakeFile);
    expect(reopened.getView().results[0]?.status).toBe('stale');
  });

  it('clears Measure snap and X-Ray peek immediately when hide removes the hovered atoms', async () => {
    const viewer = new FakeViewer();
    viewer.findResult = {
      hit: hitFor('1hsg', CA_RECORD.key),
      atom: CA_RECORD,
      distance: 3,
    };
    viewer.projected.set('1hsg|A:1:ALA:CA', { x: 40, y: 30 });
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(PDB, '1hsg');
    await session.executeScript(['hide everything', 'show cartoon, polymer', 'show sticks, resn MK1'].join('\n'));
    await settle();

    session.setProfile({ enableXRayMeasurePeek: true });
    session.setActiveTool('measure');
    viewer.callbacks!.onPointerMove(pointerInfo({ cssX: 50, cssY: 60 }));
    expect(session.getView().xrayPeek).toBe(true);
    expect(session.getView().snap).not.toBeNull();
    expect(selectionSize(viewer.xrayCalls.at(-1)!)).toBeGreaterThan(0);

    const outcome = await session.executeCommand('hide everything');
    expect(outcome.status).toBe('ok');
    await settle();
    const after = session.getView();
    expect(after.xrayPeek).toBe(false);
    expect(after.snap).toBeNull();
    expect(viewer.xrayCalls.at(-1)).toBeNull();
  });

  it('hover-highlights whole residues without touching the selection', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    const objectId = session.getView().objects[0].id;

    session.highlightResidues([{ objectId, chain: 'A', resi: '1' }]);
    const view = session.getView();
    const chainA = view.sequences.find(
      (seq) => seq.objectId === objectId && seq.chain === 'A',
    );
    expect(chainA?.residues.map((residue) => residue.hovered ?? false)).toEqual([true]);
    // A hover is never a selection.
    expect(view.selection.atomCount).toBe(0);

    session.highlightResidues(null);
    const cleared = session.getView();
    expect(
      cleared.sequences.every((seq) => seq.residues.every((residue) => !residue.hovered)),
    ).toBe(true);
  });

  it('hover-highlights a ligand residue and several residues at once', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    const objectId = session.getView().objects[0].id;

    session.highlightResidues([
      { objectId, chain: 'A', resi: '1' },
      { objectId, chain: 'B', resi: '1' },
    ]);

    const hovered = session
      .getView()
      .sequences.flatMap((seq) =>
        seq.residues
          .filter((residue) => residue.hovered)
          .map((residue) => `${seq.chain}:${residue.resi}`),
      )
      .sort();
    expect(hovered).toEqual(['A:1', 'B:1']);
  });

  it('ignores residues it does not have and publishes only real changes', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    const objectId = session.getView().objects[0].id;
    let published = 0;
    const unsubscribe = session.subscribe(() => {
      published += 1;
    });

    session.highlightResidues([{ objectId: 'missing', chain: 'A', resi: '1' }]);
    session.highlightResidues([{ objectId, chain: 'A', resi: '999' }]);
    expect(published).toBe(0);

    session.highlightResidues([{ objectId, chain: 'A', resi: '1' }]);
    expect(published).toBe(1);
    // The same highlight again changes nothing, so nothing is republished.
    session.highlightResidues([{ objectId, chain: 'A', resi: '1' }]);
    expect(published).toBe(1);

    session.highlightResidues(null);
    expect(published).toBe(2);
    session.highlightResidues(null);
    expect(published).toBe(2);

    unsubscribe();
  });

  it('shows the hovered residues in the structure as a transient X-ray', async () => {
    const viewer = new FakeViewer();
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(PDB, '1hsg');
    await settle();
    const objectId = session.getView().objects[0].id;

    session.highlightResidues([{ objectId, chain: 'A', resi: '1' }]);
    expect(selectionSize(viewer.xrayCalls.at(-1)!)).toBe(5);

    session.highlightResidues(null);
    expect(viewer.xrayCalls.at(-1)).toBeNull();
  });
});


describe('concurrent command batches', () => {
  it('never flushes a working copy that another commit overtook', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    // The script is still running when `delete` commits: its working copy was
    // cloned before the delete, so flushing it would resurrect the deleted
    // object and file a second undo entry on the same pre-state.
    const slow = session.executeScript(['color red, resi 1', 'color red, resi 1'].join('\n'));
    const fast = session.executeCommand('delete 1hsg');
    const [slowOutcomes, fastOutcome] = await Promise.all([slow, fast]);

    expect(fastOutcome.status).toBe('ok');
    expect(slowOutcomes.at(-1)?.status).toBe('error');
    expect(slowOutcomes.at(-1)?.message).toMatch(/Another change landed while this command was running/);
    expect(session.getView().objects).toHaveLength(0);
  });
});
