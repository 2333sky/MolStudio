import { describe, expect, it } from 'vitest';
import type { AtomRecord } from '@/domain/atoms';
import { addRecord, makeAdapterFixture } from './adapter-harness';

// ---------------------------------------------------------------------------
// Camera primitives behind the PyMOL view commands: turn / move / orient.
// They must only touch the camera: no state tree, no selection, no projection.
// ---------------------------------------------------------------------------

function atom(key: string, x: number, y: number, z: number): AtomRecord {
  return { key, chain: 'A', resi: '1', resn: 'GLY', name: 'CA', x, y, z } as unknown as AtomRecord;
}

function close(a: number[], b: number[], eps = 1e-6): boolean {
  return a.length === b.length && a.every((value, i) => Math.abs(value - b[i]!) <= eps);
}

/** Camera frame from the fake camera state (same maths as Mat4.lookAt). */
function frameOf(camera: any): { right: number[]; up: number[]; eye: number[] } {
  const { position, target, up } = camera.state;
  const eye = [position[0] - target[0], position[1] - target[1], position[2] - target[2]];
  const eyeLen = Math.hypot(eye[0]!, eye[1]!, eye[2]!);
  const e = eye.map((v) => v / eyeLen);
  const right = [
    up[1] * e[2]! - up[2] * e[1]!,
    up[2] * e[0]! - up[0] * e[2]!,
    up[0] * e[1]! - up[1] * e[0]!,
  ];
  const rightLen = Math.hypot(right[0]!, right[1]!, right[2]!);
  const r = right.map((v) => v / rightLen);
  const u = [
    e[1] * r[2]! - e[2] * r[1]!,
    e[2] * r[0]! - e[0] * r[2]!,
    e[0] * r[1]! - e[1] * r[0]!,
  ];
  return { right: r, up: u, eye: e };
}

describe('adapter camera primitives', () => {
  describe('turnCamera', () => {
    it('rotates the eye around the screen right axis for x, keeping target and distance', () => {
      const { adapter, camera } = makeAdapterFixture();

      adapter.turnCamera('x', 90);

      // Camera at +z looking at the origin with up +y: screen right is +x.
      expect(close(camera.state.target, [0, 0, 0])).toBe(true);
      expect(close(camera.state.position, [0, -10, 0])).toBe(true);
      expect(close(camera.state.up, [0, 0, 1])).toBe(true);
      expect(camera.setCalls[camera.setCalls.length - 1]!.durationMs).toBe(0);
    });

    it('rotates the eye around the screen up axis for y', () => {
      const { adapter, camera } = makeAdapterFixture();

      adapter.turnCamera('y', 90);

      expect(close(camera.state.target, [0, 0, 0])).toBe(true);
      expect(close(camera.state.position, [10, 0, 0])).toBe(true);
      // Rotating around the up axis leaves the up vector alone.
      expect(close(camera.state.up, [0, 1, 0])).toBe(true);
    });

    it('rolls around the view axis for z without moving the eye', () => {
      const { adapter, camera } = makeAdapterFixture();

      adapter.turnCamera('z', 90);

      expect(close(camera.state.position, [0, 0, 10])).toBe(true);
      expect(close(camera.state.target, [0, 0, 0])).toBe(true);
      // +y rolls a quarter turn counter-clockwise seen by the viewer.
      expect(close(camera.state.up, [-1, 0, 0])).toBe(true);
    });

    it('keeps the camera distance and is a no-op for zero or invalid angles', () => {
      const { adapter, camera } = makeAdapterFixture();
      camera.state.position = [3, 4, 12];
      const before = [...camera.state.position];

      adapter.turnCamera('y', 0);
      adapter.turnCamera('x', Number.NaN);
      expect(camera.setCalls).toHaveLength(0);

      adapter.turnCamera('y', 37);
      const after = camera.state.position;
      const distBefore = Math.hypot(before[0]!, before[1]!, before[2]!);
      const distAfter = Math.hypot(after[0]!, after[1]!, after[2]!);
      expect(Math.abs(distBefore - distAfter)).toBeLessThan(1e-9);
    });
  });

  describe('moveCamera', () => {
    it('translates eye and target by the same camera-frame offset', () => {
      const { adapter, camera } = makeAdapterFixture();

      // +dx along screen right (+x), +dy along screen up (+y), +dz into the
      // screen (-z for a camera looking down -z).
      adapter.moveCamera(1, 2, 3);

      expect(close(camera.state.position, [1, 2, 7])).toBe(true);
      expect(close(camera.state.target, [1, 2, -3])).toBe(true);
      expect(camera.setCalls[camera.setCalls.length - 1]!.durationMs).toBe(0);
    });

    it('follows the current orientation', () => {
      const { adapter, camera } = makeAdapterFixture();
      // Roll the camera a quarter turn: screen right becomes world +y.
      adapter.turnCamera('z', 90);
      const before = [...camera.state.position];

      adapter.moveCamera(2, 0, 0);

      expect(close(camera.state.position, [before[0]!, before[1]! + 2, before[2]!])).toBe(true);
    });

    it('ignores an empty or invalid move', () => {
      const { adapter, camera } = makeAdapterFixture();

      adapter.moveCamera(0, 0, 0);
      adapter.moveCamera(Number.NaN, 0, 0);

      expect(camera.setCalls).toHaveLength(0);
    });
  });

  describe('orientSelection', () => {
    // A cloud elongated along a skewed axis, flat along another.
    const skewed = [
      atom('A:1:GLY:CA', 0, 0, 0),
      atom('A:2:GLY:CA', 10, 6, 2),
      atom('A:3:GLY:CA', 20, 12, 4),
      atom('A:4:GLY:CA', 30, 18, 6),
      atom('A:5:GLY:CA', 0.5, 1.5, -3),
      atom('A:6:GLY:CA', 30.5, 19.5, 9),
    ];

    function covarianceInFrame(points: number[][], frame: { right: number[]; up: number[]; eye: number[] }) {
      const n = points.length;
      const mean = [0, 0, 0];
      for (const p of points) for (let i = 0; i < 3; i++) mean[i] += p[i]! / n;
      const centred = points.map((p) => [p[0]! - mean[0]!, p[1]! - mean[1]!, p[2]! - mean[2]!]);
      const proj = centred.map((p) => [
        p[0]! * frame.right[0]! + p[1]! * frame.right[1]! + p[2]! * frame.right[2]!,
        p[0]! * frame.up[0]! + p[1]! * frame.up[1]! + p[2]! * frame.up[2]!,
        p[0]! * frame.eye[0]! + p[1]! * frame.eye[1]! + p[2]! * frame.eye[2]!,
      ]);
      const cov = [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
      ];
      for (const p of proj) {
        for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) cov[i]![j]! += (p[i]! * p[j]!) / n;
      }
      return cov;
    }

    it('aligns the principal axes with the screen axes and frames the selection', () => {
      const { adapter, camera } = makeAdapterFixture();
      addRecord(adapter, 'obj', skewed, { rootRef: 'ms/root/obj', structure: { tag: 'obj' } });
      const points = skewed.map((a) => [a.x, a.y, a.z]);
      const before = camera.setCalls.length;

      adapter.orientSelection(new Map([['obj', new Set(skewed.map((a) => a.key))]]));

      expect(camera.setCalls.length).toBe(before + 1);
      const cov = covarianceInFrame(points, frameOf(camera));
      const scale = Math.max(cov[0]![0]!, cov[1]![1]!, cov[2]![2]!);
      // Off-diagonal terms vanish: the principal axes are the screen axes.
      // (Mol*'s SVD converges to ~1e-8, so compare relative to the spread.)
      expect(Math.abs(cov[0]![1]!)).toBeLessThan(1e-6 * scale);
      expect(Math.abs(cov[0]![2]!)).toBeLessThan(1e-6 * scale);
      expect(Math.abs(cov[1]![2]!)).toBeLessThan(1e-6 * scale);
      // Largest spread on screen x, smallest along the view axis.
      expect(cov[0]![0]!).toBeGreaterThan(cov[1]![1]!);
      expect(cov[1]![1]!).toBeGreaterThan(cov[2]![2]!);

      // Framed on the selection centroid with its enclosing radius.
      const centroid = [0, 1, 2].map((i) => points.reduce((sum, p) => sum + p[i]!, 0) / points.length);
      expect(close(camera.state.target, centroid, 1e-6)).toBe(true);
      const radius = Math.max(...points.map((p) => Math.hypot(p[0]! - centroid[0]!, p[1]! - centroid[1]!, p[2]! - centroid[2]!)));
      expect(Math.abs(camera.state.radius - radius)).toBeLessThan(1e-6);
      expect(camera.state.radiusMax).toBeGreaterThanOrEqual(camera.state.radius);
      // The fake camera frames a sphere at 2.5x its radius.
      const dist = Math.hypot(
        camera.state.position[0]! - camera.state.target[0]!,
        camera.state.position[1]! - camera.state.target[1]!,
        camera.state.position[2]! - camera.state.target[2]!,
      );
      expect(Math.abs(dist - radius * 2.5)).toBeLessThan(1e-6);
    });

    it('is deterministic and only moves the camera', () => {
      const { adapter, camera, calls } = makeAdapterFixture();
      addRecord(adapter, 'obj', skewed, { rootRef: 'ms/root/obj', structure: { tag: 'obj' } });
      const selection = new Map([['obj', new Set(skewed.map((a) => a.key))]]);

      adapter.orientSelection(selection);
      const first = { position: [...camera.state.position], up: [...camera.state.up] };
      camera.state.position = [0, 0, 50];
      camera.state.up = [0, 1, 0];
      adapter.orientSelection(selection);

      expect(close(camera.state.position, first.position, 1e-6)).toBe(true);
      expect(close(camera.state.up, first.up, 1e-6)).toBe(true);
      // Nothing but the camera moved: no focus/reset delegation.
      expect(calls.focusLoci).toHaveLength(0);
      expect(calls.focusSphere).toHaveLength(0);
      expect(calls.reset).toHaveLength(0);
      expect(calls.setSnapshot).toHaveLength(0);
    });

    it('ignores unknown objects and empty selections', () => {
      const { adapter, camera } = makeAdapterFixture();
      addRecord(adapter, 'obj', skewed, { rootRef: 'ms/root/obj', structure: { tag: 'obj' } });

      adapter.orientSelection(new Map([['missing', new Set(['A:1:GLY:CA'])]]));
      adapter.orientSelection(new Map([['obj', new Set<string>()]]));
      adapter.orientSelection(new Map([['obj', new Set(['not-an-atom'])]]));

      expect(camera.setCalls).toHaveLength(0);
    });
  });
});
