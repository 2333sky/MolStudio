import { afterEach, describe, expect, it } from 'vitest';
import { StudioSession } from '@/stores/session';
import type { AtomRecord } from '@/domain/atoms';
import { cloneSelection, selectionSize } from '@/domain/atoms';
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
    return { rawAtoms: [], title: params.name };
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

  it('loads PDB text and runs the §13.1 script as one undoable transaction', async () => {
    const session = new StudioSession();
    const loaded = await session.openPdbText(PDB, '1hsg');
    expect(loaded.status).toBe('ok');
    expect(session.getView().objects).toHaveLength(1);
    expect(session.getView().objects[0]).toMatchObject({ name: '1hsg', atomCount: 8, residueCount: 2 });

    const outcomes = await session.executeScript(SCRIPT_LINES.join('\n'));
    // The final `bg_color white` is a no-op because the default background is now white.
    expect(outcomes.map((item) => item.status)).toEqual(['noop', ...Array(10).fill('ok'), 'noop']);
    expect(outcomes[9]?.message).toMatch(/5 atoms in 1 residues/);

    const view = session.getView();
    expect(view.scriptLines).toEqual(SCRIPT_LINES);
    expect(view.ghostEcho).toBeNull();
    expect(view.namedSelections.map((item) => item.name).sort()).toEqual(['ligand', 'pocket']);
    expect(view.selection.atomCount).toBe(5);
    expect(view.selection.residueCount).toBe(1);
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

  it('resolves TargetRefs the way the UI target expression generator expects', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    await session.executeCommand('show sticks, polymer');

    const ligandRow = session.getView().outliner.find((row) => row.kind === 'ligand');
    expect(ligandRow).toBeTruthy();
    expect(ligandRow?.target).toMatchObject({ kind: 'ligand', objectId: '1hsg', ligandId: 'MK1', label: 'MK1' });
    await session.setColor(ligandRow!.target, 'yellow');
    expect(session.getView().outliner.find((row) => row.kind === 'ligand')?.color).toBe('#ffff00');
    await session.showRep(ligandRow!.target, 'sticks');
    expect(session.getView().outliner.find((row) => row.kind === 'ligand')?.activeReps).toContain('sticks');

    await session.selectTarget(ligandRow!.target, 'replace');
    expect(session.getView().selection.atomCount).toBe(3);
    await session.saveSelectionAs('ligand');
    const namedRow = session.getView().outliner.find((row) => row.kind === 'named-selection' && row.label === 'ligand');
    expect(namedRow).toBeTruthy();
    await session.setColor(namedRow!.target, 'cyan');
    expect(session.getView().outliner.find((row) => row.id === namedRow!.id)?.color).toBe('#00ffff');

    const chainRow = session.getView().outliner.find((row) => row.kind === 'chain' && row.id === 'chain:1hsg:A');
    expect(chainRow).toBeTruthy();
    await session.selectTarget(chainRow!.target, 'add');
    expect(session.getView().selection.atomCount).toBe(8);
    await session.selectTarget(chainRow!.target, 'subtract');
    expect(session.getView().selection.atomCount).toBe(3);
    await session.clearSelection();
    expect(session.getView().selection.atomCount).toBe(0);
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
    expect(session.getView().namedSelections.some((item) => item.name === 'pocket')).toBe(true);
    await settle();
    const sticksMask = lastProjectedObject(viewer)?.masks.sticks;
    expect(sticksMask).toBeTruthy();
  });

  it('computes magnetic CA snap and X-Ray sidechain peek during Measure', async () => {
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

  it('widens the CA magnet for backbone hits and leaves sidechain hits direct', async () => {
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
    callbacks.onPointerMove(pointerInfo());
    callbacks.onClick(pointerInfo()); // snaps to A:1:ALA:CA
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

    // Modern single click only previews; it must not pollute the selection.
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'B:1:MK1:C1') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(0);
    expect(selectionSize(viewer.xrayCalls.at(-1) ?? new Map())).toBe(3);

    callbacks.onClick(pointerInfo());
    await settle();
    expect(viewer.xrayCalls.at(-1)).toBeNull();
  });

  it('rolls back the optimistic single-click selection on a PyMOL double click', async () => {
    const viewer = new FakeViewer();
    const session = new StudioSession({ createViewer: async () => viewer });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(PDB, '1hsg');
    await settle();
    session.setProfile({ mousePreset: 'pymol' });
    const callbacks = viewer.callbacks!;

    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(5); // residue granularity

    // Second click within the double-click window is a no-op.
    callbacks.onClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA') }));
    expect(session.getView().selection.atomCount).toBe(5);

    callbacks.onDoubleClick(pointerInfo({ hit: hitFor('1hsg', 'A:1:ALA:CA') }));
    await settle();
    expect(session.getView().selection.atomCount).toBe(0);
    expect(viewer.focused.length).toBeGreaterThan(0);
    expect(viewer.focused.at(-1)?.selection.get('1hsg')?.size).toBe(5);
    session.setProfile({ mousePreset: 'modern' });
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
      expect(view.selection.atomCount).toBe(5);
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
      expect(anchors[0]?.download).toBe(`binding-pocket_${result.id}.csv`);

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
});

