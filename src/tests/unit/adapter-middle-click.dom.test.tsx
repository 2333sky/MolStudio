/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest';
import { InputObserver } from 'molstar/lib/mol-util/input/input-observer.js';
import type { AtomRecord } from '@/domain/atoms';
import { addRecord, makeAdapterFixture } from './adapter-harness';

// ---------------------------------------------------------------------------
// Wheel click: drive Mol*'s real InputObserver in the DOM, with the GPU loci
// supplied by the fixture. Only a click (not a trackball pan) centres the view
// on the point under the cursor, in both presets. The browser E2E covers actual
// trackball pans.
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
  drags: any[];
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
  // The camera maths reads the canvas box: 800x600 CSS px at (100, 50).
  canvas.getBoundingClientRect = () => new DOMRect(100, 50, 800, 600);
  container.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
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

  const input = InputObserver.fromElement(canvas);
  const drags: any[] = [];
  input.drag.subscribe(event => drags.push(event));
  // The real Canvas3D interaction helper supplies this same click payload
  // from InputObserver.click after resolving GPU loci.
  input.click.subscribe(({ x, y, button, buttons, modifiers }) => {
    (adapter as any).handleMolstarClick({
      page: [x, y], button, buttons, modifiers, current: plugin.canvas3d.lociResult,
    });
  });
  (adapter as any).attachListeners();
  cleanup = () => {
    (adapter as any).detachListeners();
    input.dispose();
  };
  return { adapter, plugin, canvas, calls, clicks, menus, camera, drags };
}

function fire(canvas: HTMLCanvasElement, type: string, x: number, y: number, button: number, shiftKey = false): void {
  const buttons = type === 'pointerup' || type === 'contextmenu' ? 0 : button === 1 ? 4 : button === 2 ? 2 : 1;
  const init = { bubbles: true, cancelable: true, clientX: x, clientY: y, button, buttons, shiftKey };
  canvas.dispatchEvent(new MouseEvent(type, init));
  // jsdom does not emit compatibility mouse events automatically.
  if (type.startsWith('pointer')) canvas.dispatchEvent(new MouseEvent(type.replace('pointer', 'mouse'), init));
}

const HIT = { objectId: 'obj', key: 'A:2:GLY:CA', cssX: 0, cssY: 0, atomX: 0, atomY: 0, depth: 0 };

describe('wheel-click centring', () => {
  it('centres the camera on the picked atom itself', () => {
    const { canvas, calls, clicks } = makeFixture({ hit: HIT });

    fire(canvas, 'pointerdown', 200, 100, 1);
    fire(canvas, 'pointerup', 200, 100, 1);

    expect(calls.setSnapshot).toHaveLength(1);
    const snap = calls.setSnapshot[0].snapshot;
    // The atom the user clicked, not the centroid of its residue.
    expect(snap.target).toEqual([10, 0, 0]);
    // Centring keeps the camera distance: the eye moved by the same delta.
    expect(snap.position).toEqual([10, 0, 10]);
    expect(calls.setSnapshot[0].durationMs).toBe(0);
    // The session still owns click semantics (it ignores button 1 today).
    expect(clicks).toHaveLength(1);
    expect(clicks[0].button).toBe(1);
    expect(clicks[0].hit).toEqual(HIT);
  });

  it('resolves a picked key that carries a duplicate suffix', () => {
    const { canvas, calls } = makeFixture({ hit: { ...HIT, key: 'A:2:GLY:CA#2' } });

    fire(canvas, 'pointerdown', 200, 100, 1);
    fire(canvas, 'pointerup', 200, 100, 1);

    expect(calls.setSnapshot).toHaveLength(1);
    expect(calls.setSnapshot[0].snapshot.target).toEqual([10, 0, 0]);
  });

  it('centres on the clicked screen point when no atom is under the cursor', () => {
    const { canvas, calls, clicks } = makeFixture({ hit: undefined });

    fire(canvas, 'pointerdown', 200, 100, 1);
    fire(canvas, 'pointerup', 200, 100, 1);

    expect(calls.setSnapshot).toHaveLength(1);
    // The click sits 300 px left of and 250 px above the canvas centre. The fake
    // camera projects one world unit to 0.1 viewport pixels, so the point on the
    // plane through the target is 3000 units left and 2500 units up.
    expect(calls.setSnapshot[0].snapshot.target).toEqual([-3000, 2500, 0]);
    expect(calls.setSnapshot[0].snapshot.position).toEqual([-3000, 2500, 10]);
    expect(clicks).toHaveLength(1);
    expect(clicks[0].hit).toBeUndefined();
  });

  it('keeps the middle-drag pan and never centres for it', () => {
    const { canvas, calls, drags } = makeFixture({ hit: HIT });

    fire(canvas, 'pointerdown', 200, 100, 1);
    fire(canvas, 'pointermove', 230, 110, 1);
    fire(canvas, 'pointermove', 260, 120, 1);
    fire(canvas, 'pointerup', 260, 120, 1);

    expect(calls.setSnapshot).toHaveLength(0);
    // Mol* receives motion samples, not a fabricated click at the endpoint.
    expect(drags.length).toBeGreaterThan(0);
  });

  it('ignores a tiny wiggle below the click threshold', () => {
    const { canvas, calls } = makeFixture({ hit: HIT });

    fire(canvas, 'pointerdown', 200, 100, 1);
    fire(canvas, 'pointermove', 202, 101, 1);
    fire(canvas, 'pointerup', 202, 101, 1);

    expect(calls.setSnapshot).toHaveLength(1);
  });

  it('centres in the Modern preset as well', () => {
    const { canvas, calls, clicks } = makeFixture({ preset: 'modern', hit: HIT });

    fire(canvas, 'pointerdown', 200, 100, 1);
    fire(canvas, 'pointerup', 200, 100, 1);

    expect(calls.setSnapshot).toHaveLength(1);
    expect(calls.setSnapshot[0].snapshot.target).toEqual([10, 0, 0]);
    expect(clicks).toHaveLength(1);
  });

  it('does not emit a Shift click for a drag out and back, and delivers the next ordinary click', () => {
    const { canvas, clicks, drags } = makeFixture({ preset: 'modern', hit: HIT });
    fire(canvas, 'pointerdown', 200, 100, 0, true);
    fire(canvas, 'pointermove', 260, 130, 0, true);
    fire(canvas, 'pointermove', 200, 100, 0, true);
    fire(canvas, 'pointerup', 200, 100, 0, true);
    expect(drags).toHaveLength(2);
    expect(clicks).toHaveLength(0);
    // Deliberately no timer or second attempt between gestures.
    fire(canvas, 'pointerdown', 220, 120, 0);
    fire(canvas, 'pointerup', 220, 120, 0);
    expect(clicks).toHaveLength(1);
    expect(clicks[0].hit).toEqual(HIT);
    expect(clicks[0].shiftKey).toBe(false);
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
