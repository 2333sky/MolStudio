import { EVD } from 'molstar/lib/mol-math/linear-algebra/matrix/evd.js';
import { Matrix } from 'molstar/lib/mol-math/linear-algebra/matrix/matrix.js';
import type { AtomRecord } from './atoms';
import type { DomainObject } from './state';

export type Vec3 = [number, number, number];
export type Mat3 = [number, number, number, number, number, number, number, number, number];

export interface RigidTransform {
  rotation: Mat3;
  translation: Vec3;
  /** Translation notes: applies as p' = rotation * p + translation. */
}

export interface RigidFitResult {
  transform: RigidTransform;
  rmsd: number;
  matched: number;
}

export interface PointPair {
  mobile: Vec3;
  reference: Vec3;
}

export function identityTransform(): RigidTransform {
  return { rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1], translation: [0, 0, 0] };
}

export function transformPoint(t: RigidTransform, p: Vec3): Vec3 {
  const r = t.rotation;
  return [
    r[0] * p[0] + r[1] * p[1] + r[2] * p[2] + t.translation[0],
    r[3] * p[0] + r[4] * p[1] + r[5] * p[2] + t.translation[1],
    r[6] * p[0] + r[7] * p[1] + r[8] * p[2] + t.translation[2],
  ];
}

export function invertTransform(t: RigidTransform): RigidTransform {
  const r = t.rotation;
  const rt: Mat3 = [r[0], r[3], r[6], r[1], r[4], r[7], r[2], r[5], r[8]];
  const tr = t.translation;
  return {
    rotation: rt,
    translation: [
      -(rt[0] * tr[0] + rt[1] * tr[1] + rt[2] * tr[2]),
      -(rt[3] * tr[0] + rt[4] * tr[1] + rt[5] * tr[2]),
      -(rt[6] * tr[0] + rt[7] * tr[1] + rt[8] * tr[2]),
    ],
  };
}

/** Compose `first` followed by `second`: second(first(p)). */
export function composeTransforms(first: RigidTransform, second: RigidTransform): RigidTransform {
  const a = second.rotation;
  const b = first.rotation;
  const out: Mat3 = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      out[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
    }
  }
  const t = first.translation;
  const st = second.translation;
  return {
    rotation: out,
    translation: [
      a[0] * t[0] + a[1] * t[1] + a[2] * t[2] + st[0],
      a[3] * t[0] + a[4] * t[1] + a[5] * t[2] + st[1],
      a[6] * t[0] + a[7] * t[1] + a[8] * t[2] + st[2],
    ],
  };
}

export function rmsdPairs(pairs: PointPair[], transform?: RigidTransform): number {
  if (pairs.length === 0) return 0;
  let sum = 0;
  for (const pair of pairs) {
    const p = transform ? transformPoint(transform, pair.mobile) : pair.mobile;
    const dx = p[0] - pair.reference[0];
    const dy = p[1] - pair.reference[1];
    const dz = p[2] - pair.reference[2];
    sum += dx * dx + dy * dy + dz * dz;
  }
  return Math.sqrt(sum / pairs.length);
}

/**
 * Proper rigid fit (rotation + translation, no reflection) using Mol*'s
 * float64 `EVD` + `Matrix` solver (the same Horn quaternion formulation as
 * Mol*'s `MinimizeRmsd`, kept in float64 to avoid `Mat4`'s Float32 truncation).
 * Throws on fewer than 3 pairs or a degenerate (coincident/collinear) set.
 */
export function fitRigid(pairs: PointPair[]): RigidFitResult {
  if (pairs.length < 3) {
    throw new Error(`Rigid fit needs at least 3 atom pairs (got ${pairs.length}).`);
  }
  const n = pairs.length;
  const cp: Vec3 = [0, 0, 0];
  const cq: Vec3 = [0, 0, 0];
  for (const pair of pairs) {
    for (let i = 0; i < 3; i++) {
      cp[i] += pair.mobile[i];
      cq[i] += pair.reference[i];
    }
  }
  for (let i = 0; i < 3; i++) {
    cp[i] /= n;
    cq[i] /= n;
  }
  let spreadP = 0;
  let spreadQ = 0;
  const S = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < n; i++) {
    const pair = pairs[i]!;
    const p: Vec3 = [pair.mobile[0] - cp[0], pair.mobile[1] - cp[1], pair.mobile[2] - cp[2]];
    const q: Vec3 = [pair.reference[0] - cq[0], pair.reference[1] - cq[1], pair.reference[2] - cq[2]];
    spreadP += p[0] * p[0] + p[1] * p[1] + p[2] * p[2];
    spreadQ += q[0] * q[0] + q[1] * q[1] + q[2] * q[2];
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) S[r * 3 + c] += p[r]! * q[c]!;
    }
  }
  const eps = 1e-9;
  if (spreadP <= eps || spreadQ <= eps) {
    throw new Error('Rigid fit is degenerate: matched atoms are coincident.');
  }
  // Require a non-collinear point set on both sides so the rotation is unique.
  if (maxCrossSection(pairs, 'mobile') <= 1e-6 || maxCrossSection(pairs, 'reference') <= 1e-6) {
    throw new Error('Rigid fit is degenerate: matched atoms are collinear.');
  }
  const sxx = S[0]!, sxy = S[1]!, sxz = S[2]!;
  const syx = S[3]!, syy = S[4]!, syz = S[5]!;
  const szx = S[6]!, szy = S[7]!, szz = S[8]!;
  const evd = EVD.createCache(4);
  evd.matrix = Matrix.create(4, 4, Float64Array);
  const N = evd.matrix;
  Matrix.makeZero(N);
  const rows = [
    [sxx + syy + szz, syz - szy, szx - sxz, sxy - syx],
    [syz - szy, sxx - syy - szz, sxy + syx, szx + sxz],
    [szx - sxz, sxy + syx, -sxx + syy - szz, syz + szy],
    [sxy - syx, szx + sxz, syz + szy, -sxx - syy + szz],
  ];
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) Matrix.set(N, r, c, rows[r]![c]!);
  }
  EVD.compute(evd);
  // Mol* EVD stores eigenvalues ascending; column 3 is the largest eigenvector.
  const qw = Matrix.get(N, 0, 3);
  const qx = Matrix.get(N, 1, 3);
  const qy = Matrix.get(N, 2, 3);
  const qz = Matrix.get(N, 3, 3);
  const len = Math.hypot(qw, qx, qy, qz) || 1;
  const w = qw / len;
  const x = qx / len;
  const y = qy / len;
  const z = qz / len;
  const rotation: Mat3 = [
    w * w + x * x - y * y - z * z,
    2 * (x * y - w * z),
    2 * (x * z + w * y),
    2 * (x * y + w * z),
    w * w - x * x + y * y - z * z,
    2 * (y * z - w * x),
    2 * (x * z - w * y),
    2 * (y * z + w * x),
    w * w - x * x - y * y + z * z,
  ];
  const translation: Vec3 = [
    cq[0] - (rotation[0] * cp[0] + rotation[1] * cp[1] + rotation[2] * cp[2]),
    cq[1] - (rotation[3] * cp[0] + rotation[4] * cp[1] + rotation[5] * cp[2]),
    cq[2] - (rotation[6] * cp[0] + rotation[7] * cp[1] + rotation[8] * cp[2]),
  ];
  const transform: RigidTransform = { rotation, translation };
  return { transform, rmsd: rmsdPairs(pairs, transform), matched: pairs.length };
}

function maxCrossSection(pairs: PointPair[], side: 'mobile' | 'reference'): number {
  const n = pairs.length;
  if (n <= 32) {
    let best = 0;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        for (let k = j + 1; k < n; k++) {
          best = Math.max(best, triangleArea(pairs[i][side], pairs[j][side], pairs[k][side]));
          if (n > 12 && best > 1e-3) return best;
        }
      }
    }
    return best;
  }
  const a = pairs[0][side];
  let bIdx = 1;
  let bestDist = -1;
  for (let i = 1; i < n; i++) {
    const p = pairs[i][side];
    const d = (p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2 + (p[2] - a[2]) ** 2;
    if (d > bestDist) {
      bestDist = d;
      bIdx = i;
    }
  }
  const b = pairs[bIdx][side];
  let best = 0;
  for (let k = 0; k < n; k++) {
    if (k === 0 || k === bIdx) continue;
    best = Math.max(best, triangleArea(a, b, pairs[k][side]));
  }
  return best;
}

function triangleArea(a: Vec3, b: Vec3, c: Vec3): number {
  const ab: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const ac: Vec3 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const cross: Vec3 = [
    ab[1] * ac[2] - ab[2] * ac[1],
    ab[2] * ac[0] - ab[0] * ac[2],
    ab[0] * ac[1] - ab[1] * ac[0],
  ];
  return Math.hypot(...cross) / 2;
}

export function atomPosition(atom: AtomRecord): Vec3 {
  return [atom.x, atom.y, atom.z];
}

/**
 * Copy-on-write coordinate transform: returns a new atom array with new
 * records, leaving the input array and records untouched so undo snapshots
 * can safely share them.
 */
export function applyTransformToAtoms(atoms: AtomRecord[], transform: RigidTransform): AtomRecord[] {
  return atoms.map((atom) => {
    const p = transformPoint(transform, [atom.x, atom.y, atom.z]);
    return { ...atom, x: p[0], y: p[1], z: p[2] };
  });
}

export function posKey(x: number, y: number, z: number): string {
  return `${x.toFixed(3)}|${y.toFixed(3)}|${z.toFixed(3)}`;
}

export function objectCoordsRmsd(mobile: DomainObject, reference: DomainObject, pairs: { mobileKey: string; referenceKey: string }[]): number {
  const points: PointPair[] = [];
  for (const pair of pairs) {
    const m = mobile.byKey.get(pair.mobileKey);
    const r = reference.byKey.get(pair.referenceKey);
    if (!m || !r) continue;
    points.push({ mobile: atomPosition(m), reference: atomPosition(r) });
  }
  return rmsdPairs(points);
}
