import { describe, expect, it } from 'vitest';
import {
  computeAngle,
  computeDihedral,
  computeDistance,
  computeMeasurement,
  formatMeasurementValue,
} from '@/tools/geometry';

describe('geometry independent coordinate calculations (T13)', () => {
  it('computes Euclidean distance for 3-4-5 and arbitrary finite points', () => {
    expect(computeDistance({ x: 0, y: 0, z: 0 }, { x: 3, y: 4, z: 0 })).toBeCloseTo(5, 12);
    expect(computeDistance({ x: 1, y: 2, z: 3 }, { x: 2, y: 3, z: 3 })).toBeCloseTo(Math.SQRT2, 12);
    expect(() => computeDistance({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 })).toThrow(
      'Degenerate distance',
    );
  });

  it('computes angles from independent vector dot products', () => {
    // Right angle and equilateral 60 degrees.
    expect(
      computeAngle({ x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }),
    ).toBeCloseTo(90, 10);
    expect(
      computeAngle({ x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0.5, y: Math.sqrt(3) / 2, z: 0 }),
    ).toBeCloseTo(60, 10);
    // Independent closed form: acos(dot(u,v) / (|u||v|)) for u=(-1.5,0,0), v=(0.5,1,0).
    const cos = -0.75 / (1.5 * Math.sqrt(1.25));
    expect(
      computeAngle({ x: 0, y: 0, z: 0 }, { x: 1.5, y: 0, z: 0 }, { x: 2, y: 1, z: 0 }),
    ).toBeCloseTo((Math.acos(cos) * 180) / Math.PI, 10);
  });

  it('computes cis/trans/60-degree dihedrals with the IUPAC sign convention', () => {
    const p0 = { x: 0, y: 1, z: 0 };
    const p1 = { x: 0, y: 0, z: 0 };
    const p2 = { x: 1, y: 0, z: 0 };
    expect(computeDihedral(p0, p1, p2, { x: 2, y: 1, z: 0 })).toBeCloseTo(0, 10);
    expect(computeDihedral(p0, p1, p2, { x: 2, y: -1, z: 0 })).toBeCloseTo(180, 10);
    expect(
      computeDihedral(p0, p1, p2, { x: 1.5, y: 0.5, z: Math.sqrt(3) / 2 }),
    ).toBeCloseTo(60, 10);
  });

  it('rejects degenerate dihedrals and validates measurement arity/units', () => {
    const p0 = { x: 0, y: 1, z: 0 };
    const p1 = { x: 0, y: 0, z: 0 };
    expect(() => computeDihedral(p0, p1, p1, p0)).toThrow('Degenerate dihedral');
    // Collinear chains have no side vector for the terminal atoms.
    expect(() =>
      computeDihedral({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }),
    ).toThrow('Degenerate dihedral');

    expect(computeMeasurement('distance', [{ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 2 }])).toEqual({
      value: 2,
      unit: 'Å',
    });
    expect(
      computeMeasurement('angle', [{ x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }]),
    ).toMatchObject({ value: 90, unit: '°' });
    expect(() => computeMeasurement('angle', [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }])).toThrow(
      'requires exactly 3 atoms',
    );
    expect(() => computeMeasurement('dihedral', [{ x: 0, y: 0, z: 0 }] as never)).toThrow(
      'requires exactly 4 atoms',
    );
    expect(formatMeasurementValue('distance', 2)).toBe('2.00 Å');
    expect(formatMeasurementValue('angle', 90)).toBe('90.0°');
  });
});
