/** Pure geometric measurements (angles in degrees, distances in Å). */

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export type MeasurementKindLocal = 'distance' | 'angle' | 'dihedral';

function sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function norm(a: Vec3): number {
  return Math.sqrt(dot(a, a));
}

function scale(a: Vec3, s: number): Vec3 {
  return { x: a.x * s, y: a.y * s, z: a.z * s };
}

export function distanceBetween(a: Vec3, b: Vec3): number {
  return norm(sub(b, a));
}

export function computeDistance(a: Vec3, b: Vec3): number {
  if (![a.x, a.y, a.z, b.x, b.y, b.z].every(Number.isFinite)) {
    throw new Error('Distance: atom coordinates are not finite numbers.');
  }
  const d = distanceBetween(a, b);
  if (d < 1e-6) throw new Error('Degenerate distance: the two atoms coincide (0 Å).');
  return d;
}

export function computeAngle(a: Vec3, b: Vec3, c: Vec3): number {
  const v1 = sub(a, b);
  const v2 = sub(c, b);
  const n1 = norm(v1);
  const n2 = norm(v2);
  if (n1 < 1e-8 || n2 < 1e-8) {
    throw new Error('Degenerate angle: repeated atom position (zero-length vector).');
  }
  let cos = dot(v1, v2) / (n1 * n2);
  cos = Math.max(-1, Math.min(1, cos));
  const angle = (Math.acos(cos) * 180) / Math.PI;
  if (!Number.isFinite(angle)) throw new Error('Degenerate angle: value is not finite.');
  return angle;
}

export function computeDihedral(p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3): number {
  const b1 = sub(p2, p1);
  const b1n = norm(b1);
  if (b1n < 1e-8) throw new Error('Degenerate dihedral: repeated atom position (zero-length central bond).');
  const b1u = scale(b1, 1 / b1n);
  const b0 = sub(p0, p1);
  const b2 = sub(p3, p2);
  const v = sub(b0, scale(b1u, dot(b0, b1u)));
  const w = sub(b2, scale(b1u, dot(b2, b1u)));
  if (norm(v) < 1e-8 || norm(w) < 1e-8) {
    throw new Error('Degenerate dihedral: four atoms are collinear.');
  }
  const x = dot(v, w);
  const y = dot(cross(b1u, v), w);
  const deg = (Math.atan2(y, x) * 180) / Math.PI;
  if (!Number.isFinite(deg)) throw new Error('Degenerate dihedral: value is not finite.');
  return deg;
}

export function computeMeasurement(kind: MeasurementKindLocal, points: Vec3[]): { value: number; unit: 'Å' | '°' } {
  switch (kind) {
    case 'distance':
      if (points.length !== 2) throw new Error('Distance requires exactly 2 atoms.');
      return { value: computeDistance(points[0], points[1]), unit: 'Å' };
    case 'angle':
      if (points.length !== 3) throw new Error('Angle requires exactly 3 atoms.');
      return { value: computeAngle(points[0], points[1], points[2]), unit: '°' };
    case 'dihedral':
      if (points.length !== 4) throw new Error('Dihedral requires exactly 4 atoms.');
      return { value: computeDihedral(points[0], points[1], points[2], points[3]), unit: '°' };
  }
}

export function formatMeasurementValue(kind: MeasurementKindLocal, value: number): string {
  if (kind === 'distance') return `${value.toFixed(2)} Å`;
  return `${value.toFixed(1)}°`;
}
