import { describe, expect, it } from 'vitest';
import {
  composeTransforms,
  fitRigid,
  identityTransform,
  invertTransform,
  rmsdPairs,
  transformPoint,
  type PointPair,
  type RigidTransform,
  type Vec3,
} from '@/domain/rigid';
import {
  CLIP_LIMITS,
  DEFAULT_CLIPPING,
  clipCommandLine,
  clippingEquals,
  normalizeClipping,
} from '@/domain/clipping';
import { transformSourceCoordinates } from '@/domain/sourceTransform';

/** Rotation about +Z by 90 degrees followed by a translation. */
const KNOWN_FIT: RigidTransform = {
  rotation: [0, -1, 0, 1, 0, 0, 0, 0, 1],
  translation: [4, -3, 2],
};

const SOURCE_POINTS: Vec3[] = [
  [0, 0, 0],
  [1, 0, 0],
  [0, 2, 0],
  [0, 0, 3],
  [1, 2, 4],
];

function determinant(t: RigidTransform): number {
  const r = t.rotation;
  return (
    r[0] * (r[4] * r[8] - r[5] * r[7]) -
    r[1] * (r[3] * r[8] - r[5] * r[6]) +
    r[2] * (r[3] * r[7] - r[4] * r[6])
  );
}

function appliedPairs(points: Vec3[], fit: RigidTransform): PointPair[] {
  return points.map((mobile) => ({ mobile, reference: transformPoint(fit, mobile) }));
}

describe('rigid fit (Horn quaternion)', () => {
  it('recovers a known rotation and translation to numeric precision', () => {
    const result = fitRigid(appliedPairs(SOURCE_POINTS, KNOWN_FIT));
    expect(result.rmsd).toBeLessThan(1e-9);
    expect(result.matched).toBe(SOURCE_POINTS.length);
    for (const value of result.transform.rotation) {
      expect(Number.isFinite(value)).toBe(true);
    }
    expect(Math.abs(determinant(result.transform) - 1)).toBeLessThan(1e-9);
    const sample = transformPoint(result.transform, [1, 2, 3]);
    const expected = transformPoint(KNOWN_FIT, [1, 2, 3]);
    for (let i = 0; i < 3; i++) expect(Math.abs(sample[i] - expected[i])).toBeLessThan(1e-8);
    for (let i = 0; i < 3; i++) {
      expect(Math.abs(result.transform.translation[i] - KNOWN_FIT.translation[i])).toBeLessThan(1e-8);
    }
  });

  it('handles a noisy partial overlap without hiding the residual RMSD', () => {
    const pairs = appliedPairs(SOURCE_POINTS, KNOWN_FIT).slice(0, 4);
    const [x, y, z] = pairs[3].reference;
    pairs[3].reference = [x + 0.12, y - 0.08, z + 0.05];
    const result = fitRigid(pairs);
    expect(result.matched).toBe(4);
    expect(result.rmsd).toBeGreaterThan(1e-6);
    expect(result.rmsd).toBeLessThan(0.2);
    expect(result.rmsd).toBeCloseTo(rmsdPairs(pairs, result.transform), 12);
    expect(Math.abs(determinant(result.transform) - 1)).toBeLessThan(1e-9);
  });

  it('never produces an improper reflection when the target is mirrored', () => {
    const mirrored = SOURCE_POINTS.map((p): Vec3 => [-p[0], p[1], p[2]]);
    const pairs = SOURCE_POINTS.map((mobile, i) => ({ mobile, reference: mirrored[i] }));
    const result = fitRigid(pairs);
    expect(Math.abs(determinant(result.transform) - 1)).toBeLessThan(1e-9);
    expect(result.rmsd).toBeGreaterThan(0.1);
  });

  it('rejects too few, coincident and collinear pairs', () => {
    expect(() =>
      fitRigid([
        { mobile: [0, 0, 0], reference: [0, 0, 0] },
        { mobile: [1, 0, 0], reference: [1, 0, 0] },
      ]),
    ).toThrow(/at least 3 atom pairs/);
    expect(() =>
      fitRigid([
        { mobile: [1, 1, 1], reference: [1, 1, 1] },
        { mobile: [1, 1, 1], reference: [2, 2, 2] },
        { mobile: [1, 1, 1], reference: [3, 3, 3] },
      ]),
    ).toThrow(/coincident/);
    expect(() =>
      fitRigid([
        { mobile: [0, 0, 0], reference: [0, 0, 0] },
        { mobile: [1, 0, 0], reference: [1, 0, 0] },
        { mobile: [2, 0, 0], reference: [2, 0, 0] },
      ]),
    ).toThrow(/collinear/);
  });

  it('inverts and composes transforms consistently', () => {
    const identity = identityTransform();
    const inverse = invertTransform(KNOWN_FIT);
    const point = transformPoint(KNOWN_FIT, [0.5, -1.25, 2]);
    const back = transformPoint(inverse, point);
    expect(back[0]).toBeCloseTo(0.5, 12);
    expect(back[1]).toBeCloseTo(-1.25, 12);
    expect(back[2]).toBeCloseTo(2, 12);
    const composed = composeTransforms(KNOWN_FIT, inverse);
    const p = transformPoint(composed, [3, 4, 5]);
    expect(p[0]).toBeCloseTo(3, 12);
    expect(p[1]).toBeCloseTo(4, 12);
    expect(p[2]).toBeCloseTo(5, 12);
    expect(identity.rotation).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  });
});

describe('clipping normalization and command text', () => {
  it('clamps and defaults invalid fields', () => {
    expect(normalizeClipping(null)).toEqual(DEFAULT_CLIPPING);
    expect(normalizeClipping({ enabled: true, mode: 'near', near: -5, far: 5000 })).toEqual({
      enabled: true,
      mode: 'near',
      near: CLIP_LIMITS.minNear,
      far: CLIP_LIMITS.maxFar,
    });
    expect(normalizeClipping({ mode: 'bogus' as never, near: Number.NaN })).toEqual({
      enabled: false,
      mode: 'slab',
      near: DEFAULT_CLIPPING.near,
      far: DEFAULT_CLIPPING.far,
    });
    expect(normalizeClipping({ near: 5.555, far: 9.999 })).toMatchObject({ near: 5.56, far: 10 });
    expect(normalizeClipping({ enabled: true, mode: 'slab', near: 30, far: 10 })).toEqual({
      enabled: true,
      mode: 'slab',
      near: 30,
      far: 30,
    });
    expect(normalizeClipping({ enabled: true, mode: 'slab', near: 0.01, far: -5 })).toEqual({
      enabled: true,
      mode: 'slab',
      near: CLIP_LIMITS.minNear,
      far: CLIP_LIMITS.minNear,
    });
  });

  it('normalizes scene clipping so far is never below near', () => {
    expect(
      normalizeClipping({
        enabled: true,
        mode: 'near',
        near: 20,
        far: 5,
      }),
    ).toEqual({ enabled: true, mode: 'near', near: 20, far: 20 });
  });

  it('renders canonical clip lines and compares settings', () => {
    expect(clipCommandLine({ enabled: false, mode: 'slab', near: 5, far: 15 })).toBe('clip off');
    expect(clipCommandLine({ enabled: true, mode: 'near', near: 9.5, far: 15 })).toBe('clip near, 9.5');
    expect(clipCommandLine({ enabled: true, mode: 'far', near: 5, far: 15 })).toBe('clip far, 15');
    expect(clipCommandLine({ enabled: true, mode: 'slab', near: 5.2, far: 20 })).toBe('clip slab, 5.2, 20');
    expect(
      clippingEquals(
        { enabled: true, mode: 'slab', near: 5, far: 15 },
        { enabled: true, mode: 'slab', near: 5, far: 15 },
      ),
    ).toBe(true);
    expect(
      clippingEquals(
        { enabled: true, mode: 'slab', near: 5, far: 15 },
        { enabled: true, mode: 'near', near: 5, far: 15 },
      ),
    ).toBe(false);
  });
});

describe('superpose source coordinate rewrite', () => {
  it('rewrites PDB and mmCIF coordinates with the applied rigid transform', () => {
    const pdb = 'ATOM      1  N   MET A   1      10.000  20.000  30.000  1.00 10.00           N  \n';
    const pdbResult = transformSourceCoordinates('pdb', pdb, KNOWN_FIT, 1);
    expect(pdbResult.changed).toBe(1);
    const pdbLine = pdbResult.text.split('\n')[0];
    const expected = transformPoint(KNOWN_FIT, [10, 20, 30]);
    expect(Number(pdbLine.slice(30, 38))).toBeCloseTo(expected[0], 3);
    expect(Number(pdbLine.slice(38, 46))).toBeCloseTo(expected[1], 3);
    expect(Number(pdbLine.slice(46, 54))).toBeCloseTo(expected[2], 3);

    const cif = [
      'data_test',
      '#',
      'loop_',
      '_atom_site.group_PDB',
      '_atom_site.id',
      '_atom_site.Cartn_x',
      '_atom_site.Cartn_y',
      '_atom_site.Cartn_z',
      'ATOM 1 10.000 20.000 30.000',
      '#',
      '',
    ].join('\n');
    const cifResult = transformSourceCoordinates('mmcif', cif, KNOWN_FIT, 1);
    expect(cifResult.changed).toBe(1);
    const row = cifResult.text.split('\n').find((line) => line.startsWith('ATOM 1 '));
    expect(row).toBeTruthy();
    const tokens = row!.split(' ');
    expect(Number(tokens[2])).toBeCloseTo(expected[0], 3);
    expect(Number(tokens[3])).toBeCloseTo(expected[1], 3);
    expect(Number(tokens[4])).toBeCloseTo(expected[2], 3);
  });

  it('rejects row/atom mismatches and unsupported formats', () => {
    const twoRowPdb = [
      'ATOM      1  O   HOH A   1       0.000   0.000   0.000  1.00 10.00           O  ',
      'ATOM      2  O   HOH A   1       5.000   0.000   0.000  1.00 10.00           O  ',
      '',
    ].join('\n');
    expect(() => transformSourceCoordinates('pdb', twoRowPdb, identityTransform(), 1)).toThrow(
      'PDB coordinate rows (2) do not match loaded atoms (1); superpose cannot rewrite this structure.',
    );

    const twoRowCif = [
      'data_test',
      'loop_',
      '_atom_site.group_PDB',
      '_atom_site.id',
      '_atom_site.Cartn_x',
      '_atom_site.Cartn_y',
      '_atom_site.Cartn_z',
      'ATOM 1 0.000 0.000 0.000',
      'ATOM 2 5.000 0.000 0.000',
      '#',
      '',
    ].join('\n');
    expect(() => transformSourceCoordinates('mmcif', twoRowCif, identityTransform(), 1)).toThrow(
      'mmCIF coordinate rows (2) do not match loaded atoms (1); superpose cannot rewrite this structure.',
    );

    expect(() => transformSourceCoordinates('unknown', twoRowPdb, identityTransform(), 1)).toThrow(
      'Superpose coordinate rewrite supports PDB and mmCIF structures only.',
    );
  });
});
