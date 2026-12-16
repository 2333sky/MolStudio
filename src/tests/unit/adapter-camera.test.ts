import { describe, expect, it } from 'vitest';
import { MolstarAdapter } from '@/engine/molstarAdapter';
import type { AtomRecord } from '@/domain/atoms';

// ---------------------------------------------------------------------------
// Minimal fake Mol* canvas camera/plugin: enough for the adapter's camera
// scheduling contract without WebGL.
// ---------------------------------------------------------------------------

interface FakeCameraState {
  position: [number, number, number];
  target: [number, number, number];
  radius: number;
  radiusMax: number;
  fov: number;
  mode: string;
  up: [number, number, number];
}

class FakeCamera {
  state: FakeCameraState = {
    position: [0, 0, 10],
    target: [0, 0, 0],
    radius: 5,
    radiusMax: 10,
    fov: 0.7,
    mode: 'perspective',
    up: [0, 1, 0],
  };
  setCalls: any[] = [];
  focusCalls: { target: number[]; radius: number }[] = [];

  getSnapshot(): FakeCameraState {
    return { ...this.state, position: [...this.state.position] as any, target: [...this.state.target] as any };
  }

  setState(snapshot: any, durationMs = 0): void {
    this.setCalls.push({ snapshot, durationMs });
    if (typeof snapshot?.target !== 'undefined') this.state.target = [...snapshot.target] as any;
    if (typeof snapshot?.position !== 'undefined') this.state.position = [...snapshot.position] as any;
    if (typeof snapshot?.radius !== 'undefined') this.state.radius = snapshot.radius;
    if (typeof snapshot?.radiusMax !== 'undefined') this.state.radiusMax = snapshot.radiusMax;
    if (this.state.radius > this.state.radiusMax) this.state.radius = this.state.radiusMax;
    if (this.state.radius < 0.01) this.state.radius = 0.01;
  }

  getFocus(target: number[], radius: number): any {
    this.focusCalls.push({ target: [...target], radius });
    return {
      target: [...target],
      position: [target[0], target[1], target[2] + radius * 2.5],
      radius,
    };
  }
}

class FakeCanvas {
  camera = new FakeCamera();
  reprCount = { value: 0 };
  props: any = { sceneRadiusFactor: 1 };
  renderObjects: any[] = [];
  setPropsCalls: any[] = [];

  getRenderObjects(): any[] {
    return this.renderObjects;
  }

  setProps(props: any): void {
    this.setPropsCalls.push(props);
    if (props.camera?.manualReset !== undefined) this.props = { ...this.props, ...props };
  }
}

function makePlugin() {
  const canvas3d = new FakeCanvas();
  const deleted: string[] = [];
  const plugin: any = {
    canvas3d,
    managers: {
      camera: {
        setSnapshot: () => {
          throw new Error('deferred manager snapshot must not be used');
        },
        reset: () => {
          throw new Error('deferred manager reset must not be used');
        },
      },
    },
    state: {
      data: {
        build: () => ({
          delete: (ref: string) => deleted.push(ref),
          commit: async () => undefined,
        }),
      },
    },
  };
  return { plugin, canvas3d, camera: canvas3d.camera, deleted };
}

function setScene(canvas: FakeCanvas, objects: { center: number[]; radius: number }[]): void {
  canvas.renderObjects = objects.map((o) => ({
    state: { visible: true },
    values: {
      drawCount: { ref: { value: 1 } },
      boundingSphere: { ref: { value: { center: o.center, radius: o.radius } } },
    },
  }));
  canvas.reprCount.value = objects.length;
}

function install(adapter: MolstarAdapter, plugin: any): void {
  (adapter as any).plugin = plugin;
}

/** Two atoms ~4 Å apart, enough for focusSelection's bounding computation. */
function atom(key: string, resi: string, x: number, y: number, z: number): AtomRecord {
  return { key, chain: 'A', resi, resn: 'GLY', name: 'CA', x, y, z } as AtomRecord;
}

function addRecord(adapter: MolstarAdapter, id: string, atoms: AtomRecord[], rootRef = `ms/root/${id}`): void {
  (adapter as any).records.set(id, {
    objectId: id,
    name: id,
    format: 'pdb',
    rootRef,
    createdRefs: [`ms/data/${id}`, `ms/model/${id}`],
    structure: {} as any,
    atoms,
    rawAtoms: [],
    posByKey: new Map(atoms.map((a) => [a.key, { x: a.x, y: a.y, z: a.z }])),
  });
}

describe('MolstarAdapter camera scheduling', () => {
  it('clears object cells and frames the next visible scene after clearObjects', async () => {
    const { plugin, canvas3d, camera, deleted } = makePlugin();
    const adapter = new MolstarAdapter();
    install(adapter, plugin);
    addRecord(adapter, 'obj', [atom('A:1:GLY:CA', '1', 0, 0, 0)]);
    (adapter as any).autoFramePending = false;
    setScene(canvas3d, []);

    await adapter.clearObjects();

    expect((adapter as any).records.size).toBe(0);
    expect((adapter as any).autoFramePending).toBe(true);
    expect(deleted).toEqual(['ms/root/obj', 'ms/model/obj', 'ms/data/obj']);
    expect(camera.setCalls).toHaveLength(0);
    expect(canvas3d.setPropsCalls).toHaveLength(0);

    // The scene becomes visible (e.g. a new object's representation commits).
    setScene(canvas3d, [{ center: [1, 2, 3], radius: 8 }]);
    (adapter as any).handleSceneCommit();

    expect(canvas3d.props.camera.manualReset).toBe(true);
    expect((adapter as any).autoFramePending).toBe(false);
    const framed = camera.setCalls.find((c) => c.snapshot.target);
    expect(framed).toBeTruthy();
    expect(framed.snapshot.target).toEqual([1, 2, 3]);
    expect(framed.snapshot.radius).toBe(8);
    expect(framed.snapshot.radiusMax).toBe(8);
    expect(framed.durationMs).toBe(0);
  });

  it('applies focusSelection directly without waiting for a scene commit', () => {
    const { plugin, canvas3d, camera } = makePlugin();
    const adapter = new MolstarAdapter();
    install(adapter, plugin);
    addRecord(adapter, 'obj', [
      atom('A:1:GLY:CA', '1', 0, 0, 0),
      atom('A:2:GLY:CA', '2', 4, 0, 0),
    ]);
    setScene(canvas3d, [{ center: [2, 0, 0], radius: 4 }]);

    adapter.focusSelection(new Map([['obj', new Set(['A:1:GLY:CA', 'A:2:GLY:CA'])]]), { buffer: 2 });

    // Applied synchronously: the pending request must not wait for a commit
    // (Mol*'s deferred queue drops requests while representation cells rebuild).
    expect(camera.setCalls).toHaveLength(1);
    const snap = camera.setCalls[0].snapshot;
    expect(snap.target[0]).toBeCloseTo(2);
    expect(snap.target[1]).toBeCloseTo(0);
    expect(snap.target[2]).toBeCloseTo(0);
    expect(snap.radius).toBeCloseTo(4); // radius 2 + buffer 2
    expect((adapter as any).pendingCamera).toBeUndefined();
    expect((adapter as any).autoFramePending).toBe(false);
  });

  it('queues resetCamera until the scene is visible, then frames it', () => {
    const { plugin, canvas3d, camera } = makePlugin();
    const adapter = new MolstarAdapter();
    install(adapter, plugin);
    setScene(canvas3d, []);

    adapter.resetCamera();
    expect(camera.setCalls).toHaveLength(0);
    expect((adapter as any).pendingCamera).toEqual({ snapshot: undefined });
    expect(camera.focusCalls).toHaveLength(0);

    setScene(canvas3d, [{ center: [0, 0, 4], radius: 6 }]);
    (adapter as any).handleSceneCommit();

    expect((adapter as any).pendingCamera).toBeUndefined();
    expect(camera.focusCalls).toHaveLength(1);
    expect(camera.focusCalls[0]).toEqual({ target: [0, 0, 4], radius: 6 });
    const snap = camera.setCalls[camera.setCalls.length - 1].snapshot;
    expect(snap.target).toEqual([0, 0, 4]);
    expect(snap.radius).toBe(6);
    expect(snap.radiusMax).toBe(6);
  });

  it('prefers an explicit saved camera snapshot over pending auto-framing', () => {
    const { plugin, canvas3d, camera } = makePlugin();
    const adapter = new MolstarAdapter();
    install(adapter, plugin);
    setScene(canvas3d, []);
    (adapter as any).autoFramePending = true;

    adapter.setCameraSnapshot({ target: [1, 2, 3], position: [1, 2, 33], radius: 12, radiusMax: 40 });
    expect((adapter as any).pendingCamera).toBeDefined();

    setScene(canvas3d, [{ center: [0, 0, 0], radius: 20 }]);
    (adapter as any).handleSceneCommit();

    expect((adapter as any).pendingCamera).toBeUndefined();
    expect((adapter as any).autoFramePending).toBe(false);
    expect(camera.focusCalls).toHaveLength(0);
    const snap = camera.setCalls[camera.setCalls.length - 1].snapshot;
    expect(snap).toEqual({ target: [1, 2, 3], position: [1, 2, 33], radius: 12, radiusMax: 40 });
    expect(camera.state.radiusMax).toBe(40);
  });
});
