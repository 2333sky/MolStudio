import { afterEach, describe, expect, it } from 'vitest';
import type { AtomRecord } from '@/domain/atoms';
import { addRecord, makeAdapterFixture } from './adapter-harness';

// ---------------------------------------------------------------------------
// PyMOL middle click: centre the view on the residue (or atom) under the
// cursor. navigation.ts owns the middle button and swallows its
// pointermove/pointerup at the window, so the adapter's own window listeners
// (registered first) must still tell a click from a pan.
// ---------------------------------------------------------------------------

function atom(key: string, residueKey: string | undefined, x: number, y: number, z: number): AtomRecord {
  return {
    key,
    chain: 'A',
    resi: residueKey ?? '1',
    resn: 'GLY',
    name: 'CA',
    x,
    y,
    z,
    ...(residueKey ? { residueKey } : {}),
  } as unknown as AtomRecord;
}

const ATOMS = [
  atom('A:1:GLY:CA', 'A|1', 0, 0, 0),
  atom('A:1:GLY:CB', 'A|1', 2, 0, 0),
  atom('A:2:GLY:CA', 'A|2', 10, 0, 0),
  // No residue information: the atom position itself is the centre.
  atom('B:1:LIG:C1', undefined, 0, 5, 0),
];

interface Fixture {
  adapter: any;
  plugin: any;
  canvas: HTMLCanvasElement;
  calls: any;
  clicks: any[];
  menus: any[];
  camera: any;
}

let cleanup: (() => void) | null = null;

afterEach(() => {
  cleanup?.();
  cleanup = null;
  document.body.innerHTML = '';
});

function makeFixture(options: { preset?: 'modern' | 'pymol'; hit?: any } = {}): Fixture {
  const { adapter, plugin, calls, camera } = makeAdapterFixture();
  const container = document.createElement('div');
  const canvas = document.createElement('canvas');
  container.appendChild(canvas);
  document.body.appendChild(container);
  Object.defineProperty(canvas, 'clientWidth', { value: 800 });
  Object.defineProperty(canvas, 'clientHeight', { value: 600 });
  plugin.canvas3dContext = { canvas };
  (adapter as any).container = container;
  (adapter as any).plugin = plugin;
  (adapter as any).mousePreset = options.preset ?? 'pymol';

  addRecord(adapter, 'obj', ATOMS, { rootRef: 'ms/root/obj', structure: { tag: 'obj' } });
  (adapter as any).hitFromLoci = () => options.hit;
  // Mol*'s GPU pick finds the atom under the cursor.
  plugin.canvas3d.identifyResult = { id: { objectId: 1 }, position: [0, 0, 0] };
  plugin.canvas3d.lociResult = { loci: { kind: 'element-loci', elements: [] } };

  const clicks: any[] = [];
  const menus: any[] = [];
  (adapter as any).callbacks = {
    onPointerMove: () => {},
    onPointerLeave: () => {},
    onClick: (info: any) => clicks.push(info),
    onHover: () => {},
    onContextMenu: (info: any) => menus.push(info),
    onError: () => {},
  };

  // Same order as mount(): the adapter's listeners first, then navigation.
  (adapter as any).attachListeners();
  (adapter as any).attachNavigation();
  cleanup = () => {
    (adapter as any).detachListeners();
    (adapter as any).navigation?.detach();
  };
  return { adapter, plugin, canvas, calls, clicks, menus, camera };
}

function fire(canvas: HTMLCanvasElement, type: string, x: number, y: number, button: number): void {
  const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button });
  // jsdom has no PointerEvent; navigation.ts needs a pointerId to own a gesture.
  Object.defineProperty(ev, 'pointerId', { value: 1 });
  canvas.dispatchEvent(ev);
}

const HIT = { objectId: 'obj', key: 'A:1:GLY:CA', cssX: 0, cssY: 0, atomX: 0, atomY: 0, depth: 0 };

describe('PyMOL middle-click centring', () => {
  it('centres the camera on the residue centroid of the picked atom', () => {
    const { canvas, calls, clicks } = makeFixture({ hit: HIT });

    fire(canvas, 'pointerdown', 200, 100, 1);
    fire(canvas, 'pointerup', 200, 100, 1);

    expect(calls.setSnapshot).toHaveLength(1);
    const snap = calls.setSnapshot[0].snapshot;
    // Residue A|1 spans x = 0 and x = 2: the centroid, not the picked atom.
    expect(snap.target).toEqual([1, 0, 0]);
    // Centring keeps the camera distance: the eye moved by the same delta.
    expect(snap.position).toEqual([1, 0, 10]);
    expect(calls.setSnapshot[0].durationMs).toBe(0);
    // The session still owns click semantics (it ignores button 1 today).
    expect(clicks).toHaveLength(1);
    expect(clicks[0].button).toBe(1);
    expect(clicks[0].hit).toEqual(HIT);
  });

  it('falls back to the atom position when the picked atom has no residue', () => {
    const { canvas, calls } = makeFixture({
      hit: { ...HIT, key: 'B:1:LIG:C1' },
    });

    fire(canvas, 'pointerdown', 200, 100, 1);
    fire(canvas, 'pointerup', 200, 100, 1);

    expect(calls.setSnapshot).toHaveLength(1);
    expect(calls.setSnapshot[0].snapshot.target).toEqual([0, 5, 0]);
  });

  it('keeps the middle-drag pan and never centres for it', () => {
    const { canvas, calls, camera } = makeFixture({ hit: HIT });

    fire(canvas, 'pointerdown', 200, 100, 1);
    fire(canvas, 'pointermove', 230, 110, 1);
    fire(canvas, 'pointermove', 260, 120, 1);
    fire(canvas, 'pointerup', 260, 120, 1);

    expect(calls.setSnapshot).toHaveLength(0);
    // The pan still happened through the shared navigation path.
    expect(camera.setCalls.length).toBeGreaterThan(0);
  });

  it('ignores a tiny wiggle below the click threshold', () => {
    const { canvas, calls } = makeFixture({ hit: HIT });

    fire(canvas, 'pointerdown', 200, 100, 1);
    fire(canvas, 'pointermove', 202, 101, 1);
    fire(canvas, 'pointerup', 202, 101, 1);

    expect(calls.setSnapshot).toHaveLength(1);
  });

  it('does nothing in the Modern preset', () => {
    const { canvas, calls, clicks } = makeFixture({ preset: 'modern', hit: HIT });

    fire(canvas, 'pointerdown', 200, 100, 1);
    fire(canvas, 'pointerup', 200, 100, 1);

    expect(calls.setSnapshot).toHaveLength(0);
    expect(clicks).toHaveLength(0);
  });

  it('does nothing when no atom is under the cursor', () => {
    const { canvas, calls, clicks } = makeFixture({ hit: undefined });

    fire(canvas, 'pointerdown', 200, 100, 1);
    fire(canvas, 'pointerup', 200, 100, 1);

    expect(calls.setSnapshot).toHaveLength(0);
    expect(clicks).toHaveLength(0);
  });

  it('leaves the right-button context menu untouched', () => {
    const { canvas, calls, menus } = makeFixture({ hit: HIT });

    fire(canvas, 'pointerdown', 200, 100, 2);
    fire(canvas, 'pointerup', 200, 100, 2);
    // The platform delivers contextmenu after pointerup.
    fire(canvas, 'contextmenu', 200, 100, 2);

    expect(calls.setSnapshot).toHaveLength(0);
    expect(menus).toHaveLength(1);
    expect(menus[0].button).toBe(2);
  });
});
