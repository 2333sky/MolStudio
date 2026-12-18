import { describe, expect, it } from 'vitest';
import {
  addRecord,
  atom,
  makeAdapterFixture,
  setScene,
} from './adapter-harness';

describe('MolstarAdapter camera delegation', () => {
  it('clears object cells and frames the next visible scene through the camera manager', async () => {
    const { adapter, canvas3d, camera, deleted, calls } = makeAdapterFixture();
    addRecord(adapter, 'obj', [atom('A:1:GLY:CA', '1', 0, 0, 0)]);
    (adapter as any).autoFramePending = false;
    setScene(canvas3d, []);

    await adapter.clearObjects();

    expect((adapter as any).records.size).toBe(0);
    expect((adapter as any).autoFramePending).toBe(true);
    expect(deleted).toEqual(['ms/root/obj', 'ms/model/obj', 'ms/data/obj']);
    expect(camera.setCalls).toHaveLength(0);
    expect(canvas3d.setPropsCalls).toHaveLength(0);
    expect(calls.focusSphere).toHaveLength(0);

    // The scene becomes visible (e.g. a new object's representation commits).
    setScene(canvas3d, [{ center: [1, 2, 3], radius: 8 }]);
    (adapter as any).handleSceneCommit();

    expect(canvas3d.props.camera.manualReset).toBe(true);
    expect((adapter as any).autoFramePending).toBe(false);
    expect(calls.focusSphere).toHaveLength(1);
    expect(calls.focusSphere[0].sphere).toEqual({ center: [1, 2, 3], radius: 8 });
    expect(calls.focusSphere[0].options).toEqual({ minRadius: 0, extraRadius: 0, durationMs: 0 });
    // Focus is owned by the native manager; no manual getFocus/setState math.
    expect(camera.focusCalls).toHaveLength(0);
    expect(camera.state.radiusMax).toBe(8);
  });

  it('delegates focusSelection to the native camera manager with the buffer as extraRadius', () => {
    const { adapter, calls } = makeAdapterFixture();
    const lociA = { kind: 'element-loci', tag: 'a' };
    const lociB = { kind: 'element-loci', tag: 'b' };
    addRecord(adapter, 'objA', [atom('A:1:GLY:CA', '1', 0, 0, 0)], { structure: { tag: 'a' } });
    addRecord(adapter, 'objB', [atom('B:2:GLY:CA', '2', 4, 0, 0)], { structure: { tag: 'b' } });
    (adapter as any).lociForStructure = (structure: any) =>
      structure.tag === 'a' ? lociA : structure.tag === 'b' ? lociB : undefined;

    adapter.focusSelection(new Map([['objA', new Set(['A:1:GLY:CA'])]]), { buffer: 2 });
    expect(calls.focusLoci).toHaveLength(1);
    expect(calls.focusLoci[0].loci).toBe(lociA);
    expect(calls.focusLoci[0].options).toEqual({ minRadius: 0, extraRadius: 2, durationMs: 0 });
    expect((adapter as any).pendingCamera).toBeUndefined();

    adapter.focusSelection(
      new Map([
        ['objA', new Set(['A:1:GLY:CA'])],
        ['objB', new Set(['B:2:GLY:CA'])],
      ]),
    );
    expect(calls.focusLoci).toHaveLength(2);
    expect(calls.focusLoci[1].loci).toEqual([lociA, lociB]);
    expect(calls.focusLoci[1].options).toEqual({ minRadius: 0, extraRadius: 0, durationMs: 0 });
  });

  it('focusSelection centerOnly shifts the native camera snapshot without changing distance', () => {
    const { adapter, calls } = makeAdapterFixture();
    const lociA = { kind: 'element-loci', tag: 'a' };
    addRecord(adapter, 'objA', [atom('A:1:GLY:CA', '1', 0, 0, 0)], { structure: { tag: 'a' } });
    (adapter as any).lociForStructure = () => lociA;
    (adapter as any).lociBoundingSphere = () => ({ center: [5, 0, 0], radius: 2 });

    adapter.focusSelection(new Map([['objA', new Set(['A:1:GLY:CA'])]]), { centerOnly: true });

    expect(calls.focusLoci).toHaveLength(0);
    expect(calls.setSnapshot).toHaveLength(1);
    expect(calls.setSnapshot[0].durationMs).toBe(0);
    expect(calls.setSnapshot[0].snapshot.target).toEqual([5, 0, 0]);
    expect(calls.setSnapshot[0].snapshot.position).toEqual([5, 0, 10]);
    expect(calls.setSnapshot[0].snapshot.radius).toBe(5);
  });

  it('ignores focusSelection for empty or unknown selections', () => {
    const { adapter, calls } = makeAdapterFixture();
    addRecord(adapter, 'obj', [atom('A:1:GLY:CA', '1', 0, 0, 0)]);
    (adapter as any).lociForStructure = () => undefined;

    adapter.focusSelection(new Map([['obj', new Set(['A:1:GLY:CA'])]]));
    adapter.focusSelection(new Map([['missing', new Set(['x'])]]));
    expect(calls.focusLoci).toHaveLength(0);
    expect(calls.setSnapshot).toHaveLength(0);
  });

  it('resetCamera delegates immediately to the native camera manager', () => {
    const { adapter, canvas3d, camera, calls } = makeAdapterFixture();
    setScene(canvas3d, []);

    adapter.resetCamera();

    expect(calls.reset).toEqual([{ snapshot: undefined, durationMs: 0 }]);
    expect((adapter as any).pendingCamera).toBeUndefined();
    expect(camera.setCalls).toHaveLength(0);
  });

  it('prefers an explicit saved camera snapshot over pending auto-framing', () => {
    const { adapter, canvas3d, camera, calls } = makeAdapterFixture();
    setScene(canvas3d, []);
    (adapter as any).autoFramePending = true;

    adapter.setCameraSnapshot({ target: [1, 2, 3], position: [1, 2, 33], radius: 12, radiusMax: 40 });
    expect((adapter as any).pendingCamera).toBeDefined();
    expect(camera.setCalls).toHaveLength(0);

    setScene(canvas3d, [{ center: [0, 0, 0], radius: 20 }]);
    (adapter as any).handleSceneCommit();

    expect((adapter as any).pendingCamera).toBeUndefined();
    expect((adapter as any).autoFramePending).toBe(false);
    expect(calls.focusSphere).toHaveLength(0);
    const snap = camera.setCalls[camera.setCalls.length - 1].snapshot;
    expect(snap).toEqual({ target: [1, 2, 3], position: [1, 2, 33], radius: 12, radiusMax: 40 });
    expect(camera.setCalls[camera.setCalls.length - 1].durationMs).toBe(0);
    expect(camera.state.radiusMax).toBe(40);
  });

  it('reports camera manager failures instead of throwing', () => {
    const { adapter, plugin, errors } = makeAdapterFixtureWithErrors();
    plugin.managers.camera.reset = () => {
      throw new Error('camera manager exploded');
    };
    (adapter as any).callbacks = { onError: (msg: string) => errors.push(msg) };

    adapter.resetCamera();
    expect(errors.some((e) => e.includes('Failed to reset camera'))).toBe(true);
  });
});

function makeAdapterFixtureWithErrors() {
  const fixture = makeAdapterFixture();
  const errors: string[] = [];
  return { ...fixture, errors };
}
