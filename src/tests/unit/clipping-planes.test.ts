import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CLIPPING,
  buildClipPlaneParam,
  clipAxialOffset,
  clipCommandLine,
  isPointKeptByClipping,
  normalizeClipping,
  type ClipPlaneObject,
  type ClipVec3,
} from '@/domain/clipping';
import type { ClippingSettings } from '@/domain/types';

function normalize(v: number[]): ClipVec3 {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
}

/** Rotate vector `v` by Mol* axis-angle (axis in world units, angle in degrees). */
function rotateAxisAngle(v: ClipVec3, axisRaw: readonly number[], angleDeg: number): ClipVec3 {
  const k = normalize([axisRaw[0], axisRaw[1], axisRaw[2]]);
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const cross = [k[1] * v[2] - k[2] * v[1], k[2] * v[0] - k[0] * v[2], k[0] * v[1] - k[1] * v[0]];
  const dot = k[0] * v[0] + k[1] * v[1] + k[2] * v[2];
  return [
    v[0] * c + cross[0] * s + k[0] * dot * (1 - c),
    v[1] * c + cross[1] * s + k[1] * dot * (1 - c),
    v[2] * c + cross[2] * s + k[2] * dot * (1 - c),
  ];
}

/** Apply Mol* pixel clip discard logic to a single plane object. */
function molstarPlaneKeeps(point: number[], plane: ClipPlaneObject): boolean {
  // Mol* computes planeSD = -dot(quaternionRotate(rotation, unitY), center - position)
  // where center = position (plane anchored at its position). With rotation
  // mapping unitY -> fwd, planeSD = -dot(fwd, point - position) = -s_offset.
  // A fragment is discarded iff (!invert && planeSD <= 0) || (invert && planeSD > 0)
  // (Mol* `clipTest` uses `test = planeSD <= 0`; discard on (!invert && test) || (invert && !test)).
  const n = rotateAxisAngle([0, 1, 0], plane.rotation.axis, plane.rotation.angle);
  const dx = point[0] - plane.position[0];
  const dy = point[1] - plane.position[1];
  const dz = point[2] - plane.position[2];
  const planeSD = -(n[0] * dx + n[1] * dy + n[2] * dz);
  const test = planeSD <= 0;
  const discarded = (!plane.invert && test) || (plane.invert && !test);
  return !discarded;
}

function expectMatchesShader(
  point: number[],
  settings: ClippingSettings,
  camera: { position: number[]; target: number[] },
): void {
  const param = buildClipPlaneParam(settings, camera);
  const keptByShader = param.objects.every((o) => molstarPlaneKeeps(point, o));
  expect(isPointKeptByClipping(point, settings, camera)).toBe(keptByShader);
}

const slab = (near: number, far: number): ClippingSettings => ({
  enabled: true,
  mode: 'slab',
  near,
  far,
  nearActive: true,
  farActive: true,
});

describe('Two-plane clipping pure plane math (Mol* pixel shader equivalence)', () => {
  const camera = { position: [0, 0, 60], target: [0, 0, 0] };

  it('maps near/far half-depths to positions, normals and kept half-spaces around target', () => {
    const s = slab(6, 12);
    const param = buildClipPlaneParam(s, camera);
    expect(param.variant).toBe('pixel');
    expect(param.objects).toHaveLength(2);
    const [nearObj, farObj] = param.objects;
    // fwd = normalize(target - position) = [0, 0, -1]
    // near plane point = target - fwd * near = [0, 0, +6]
    expect(nearObj.invert).toBe(true);
    expect(nearObj.position).toEqual([0, 0, 6]);
    expect(nearObj.scale).toEqual([1, 1, 1]);
    expect(nearObj.transform).toHaveLength(16);
    expect(rotateAxisAngle([0, 1, 0], nearObj.rotation.axis, nearObj.rotation.angle)[2]).toBeCloseTo(-1, 6);
    // far plane point = target + fwd * far = [0, 0, -12]
    expect(farObj.invert).toBe(false);
    expect(farObj.position).toEqual([0, 0, -12]);

    // s(p) = dot(fwd, p - target) = -z. Kept iff -6 <= s < 12 i.e. -12 < z <= 6.
    const probes: [number, boolean][] = [
      [30, false], // s = -30 (in front of near plane toward eye)
      [6.001, false], // s = -6.001 < -6
      [5.999, true], // just inside near boundary: kept
      [2, true],
      [0, true], // target itself kept
      [-4, true],
      [-11.999, true],
      [-12.001, false], // far is strict: s >= far discarded
      [-20, false],
    ];
    for (const [z, expected] of probes) {
      const p = [3.7, -2.4, z];
      expect(clipAxialOffset(p, camera)).toBeCloseTo(-z, 6);
      expect(isPointKeptByClipping(p, s, camera)).toBe(expected);
      expectMatchesShader(p, s, camera);
    }
  });

  it('keeps axis-angle rotation mapping unitY -> fwd for tilted and vertical cameras', () => {
    for (const pos of [
      [25, 40, -15],
      [-40, -12, 33],
      [0, 30, 0],
      [0, -30, 0],
    ]) {
      const cam = { position: pos, target: [2, -3, 5] };
      const s = slab(9, 4); // near > far
      const param = buildClipPlaneParam(s, cam);
      const fwd = normalize([cam.target[0] - pos[0], cam.target[1] - pos[1], cam.target[2] - pos[2]]);
      for (const plane of param.objects) {
        const mapped = rotateAxisAngle([0, 1, 0], plane.rotation.axis, plane.rotation.angle);
        mapped.forEach((v, i) => expect(v).toBeCloseTo(fwd[i], 5));
        // Plane position lies along the view axis through target.
        const axial = clipAxialOffset(plane.position, cam);
        if (plane.invert) expect(axial).toBeCloseTo(-9, 5);
        else expect(axial).toBeCloseTo(4, 5);
      }
      // Orthonormal lateral basis perpendicular to fwd so offset is exact axial coordinate.
      const seed = Math.abs(fwd[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
      const crossA = [
        fwd[1] * seed[2] - fwd[2] * seed[1],
        fwd[2] * seed[0] - fwd[0] * seed[2],
        fwd[0] * seed[1] - fwd[1] * seed[0],
      ];
      const lateralA = normalize(crossA);
      const lateralB = [
        fwd[1] * lateralA[2] - fwd[2] * lateralA[1],
        fwd[2] * lateralA[0] - fwd[0] * lateralA[2],
        fwd[0] * lateralA[1] - fwd[1] * lateralA[0],
      ];
      for (const offset of [-30, -9.5, -8.999, -3, 0, 3.999, 4.001, 12]) {
        for (const [la, lb] of [[0, 0], [7, -5], [-12, 4]]) {
          const p = [
            cam.target[0] + fwd[0] * offset + lateralA[0] * la + lateralB[0] * lb,
            cam.target[1] + fwd[1] * offset + lateralA[1] * la + lateralB[1] * lb,
            cam.target[2] + fwd[2] * offset + lateralA[2] * la + lateralB[2] * lb,
          ];
          expect(clipAxialOffset(p, cam)).toBeCloseTo(offset, 9);
          expect(isPointKeptByClipping(p, s, cam)).toBe(offset > -9 && offset < 4);
          expectMatchesShader(p, s, cam);
        }
      }
    }
  });

  it('documents near > far as asymmetric slab of thickness near+far (not crossed planes)', () => {
    const s = normalizeClipping(slab(20, 6));
    expect(s.near).toBe(20);
    expect(s.far).toBe(6);
    expect(clipCommandLine(s)).toBe('clip planes, 20, 6');
    // Kept region s in [-20, 6): thickness 26, shifted 7 units toward camera from target.
    for (const [offset, expected] of [
      [-21, false],
      [-19.999, true],
      [-10, true],
      [0, true],
      [5.999, true],
      [6.001, false],
      [15, false],
    ] as const) {
      expect(isPointKeptByClipping([0, 0, -offset], s, camera)).toBe(expected);
      expectMatchesShader([0, 0, -offset], s, camera);
    }
  });

  it('documents near == far as symmetric non-empty slab of thickness 2*near', () => {
    const s = normalizeClipping(slab(10, 10));
    expect(clipCommandLine(s)).toBe('clip slab, 10, 10');
    expect(isPointKeptByClipping([0, 0, 9.99], s, camera)).toBe(true);
    expect(isPointKeptByClipping([0, 0, -9.99], s, camera)).toBe(true);
    expect(isPointKeptByClipping([0, 0, 10.01], s, camera)).toBe(false); // s=-10.01 < -near discarded
    expect(isPointKeptByClipping([0, 0, -10.01], s, camera)).toBe(false); // s=+10.01 >= far discarded
  });

  it('clamps/rejects negative domain values and exposes empty raw negative intersection', () => {
    const normalizedLegacy4 = normalizeClipping({ enabled: true, mode: 'slab', near: -4, far: -8 });
    expect(normalizedLegacy4.near).toBe(0.1);
    // Legacy 4-key shape preserves far >= near invariant (far clamps to near = 0.1).
    expect(normalizedLegacy4.far).toBe(0.1);
    const normalized6 = normalizeClipping({ enabled: true, mode: 'slab', near: -4, far: -8, nearActive: true, farActive: true });
    expect(normalized6.near).toBe(0.1);
    expect(normalized6.far).toBe(0);
    // Raw (un-normalized) negative offsets: kept requires s >= -near = 4 AND s < far = -3 -> empty.
    const rawNegative: ClippingSettings = {
      enabled: true,
      mode: 'slab',
      near: -4,
      far: -3,
      nearActive: true,
      farActive: true,
    };
    for (const offset of [-50, -4, 0, 3.999, 4, 50]) {
      expect(isPointKeptByClipping([0, 0, -offset], rawNegative, camera)).toBe(false);
    }
  });

  it('disables clipping entirely when both planes inactive (clip off)', () => {
    const off = normalizeClipping(DEFAULT_CLIPPING);
    expect(clipCommandLine(off)).toBe('clip off');
    expect(buildClipPlaneParam(off, camera).objects).toHaveLength(0);
    for (const z of [-100, -30, 0, 30, 100]) {
      expect(isPointKeptByClipping([0, 0, z], off, camera)).toBe(true);
      expectMatchesShader([0, 0, z], off, camera);
    }
  });

  it('supports independent near-only and far-only active flags', () => {
    const nearOnly: ClippingSettings = { enabled: true, mode: 'near', near: 5, far: 20, nearActive: true, farActive: false };
    const nearParam = buildClipPlaneParam(nearOnly, camera);
    expect(nearParam.objects).toHaveLength(1);
    expect(isPointKeptByClipping([0, 0, -100], nearOnly, camera)).toBe(true); // deep behind target kept
    expect(isPointKeptByClipping([0, 0, 100], nearOnly, camera)).toBe(false); // closer to eye than near plane discarded
    expect(isPointKeptByClipping([0, 0, 5.01], nearOnly, camera)).toBe(false);
    expect(isPointKeptByClipping([0, 0, 4.99], nearOnly, camera)).toBe(true);
    expectMatchesShader([0, 0, 4.99], nearOnly, camera);
    expectMatchesShader([0, 0, 5.01], nearOnly, camera);

    const farOnly: ClippingSettings = { enabled: true, mode: 'far', near: 5, far: 7, nearActive: false, farActive: true };
    expect(buildClipPlaneParam(farOnly, camera).objects).toHaveLength(1);
    expect(isPointKeptByClipping([0, 0, 100], farOnly, camera)).toBe(true);
    expect(isPointKeptByClipping([0, 0, -7.01], farOnly, camera)).toBe(false);
    expect(isPointKeptByClipping([0, 0, -6.99], farOnly, camera)).toBe(true);
    expectMatchesShader([0, 0, -6.99], farOnly, camera);
    expectMatchesShader([0, 0, -7.01], farOnly, camera);
  });
});
