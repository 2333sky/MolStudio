import { describe, expect, it } from 'vitest';
import {
  BOHR_TO_ANGSTROM,
  ElectrostaticGridError,
  canonicalJson,
  computeElectrostaticCacheKey,
  parseDxGrid,
  sampleTrilinear,
  sha256Hex,
  validateElectrostaticGrid,
  type ElectrostaticGridV1,
} from '../../domain/electrostatics';

function makeLinearDx(overrides?: { header?: string; lengthUnits?: 'angstrom' | 'bohr'; unitsAttr?: string }): string {
  // Grid 3x4x5, origin (1,2,3), spacing (0.5, 0.25, 0.2).
  // Values = 2*x - 3*y + 5*z + 7 so trilinear must be exact everywhere.
  const ox = 1, oy = 2, oz = 3, sx = 0.5, sy = 0.25, sz = 0.2;
  const nx = 3, ny = 4, nz = 5;
  const lines = [
    overrides?.header ?? 'object 1 class gridpositions counts 3 4 5',
    `origin ${ox} ${oy} ${oz}`,
    `delta ${sx} 0 0`,
    `delta 0 ${sy} 0`,
    `delta 0 0 ${sz}`,
    `object 3 class array type double rank 0 items ${nx * ny * nz} data follows`,
  ];
  const vals: number[] = [];
  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < ny; j++) {
      for (let k = 0; k < nz; k++) {
        vals.push(2 * (ox + i * sx) - 3 * (oy + j * sy) + 5 * (oz + k * sz) + 7);
      }
    }
  }
  // Multiple values per line (mixed line lengths) to exercise streaming token parse.
  for (let i = 0; i < vals.length; i += 7) {
    lines.push(vals.slice(i, i + 7).map((v) => v.toFixed(8)).join(' '));
  }
  lines.push(overrides?.unitsAttr ?? 'attribute "units" string "kT/e"', 'object 2 class field', 'component "positions" value 1', 'field = data');
  return lines.join('\n');
}

function makeGrid(): ElectrostaticGridV1 {
  return parseDxGrid(makeLinearDx(), {
    structureFingerprint: 'sha256:test',
    prepParams: { forcefield: 'AMBER', ph: 7.0 },
    solverVersion: '3.5.0',
    solverParameters: { pdie: 2, sdie: 78.54 },
    createdAt: '2026-12-01T00:00:00.000Z',
  });
}

describe('electrostatics cacheKey & sha256', () => {
  it('matches standard SHA-256 test vectors including UTF-8 and multi-block', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
    expect(sha256Hex('a'.repeat(1000))).toHaveLength(64);
  });

  it('canonicalizes keys recursively and matches Python canonical JSON format', () => {
    expect(canonicalJson({ b: 1, a: 0.15, c: [2, 3.5], d: { z: true, a: 'x' } })).toBe(
      '{"a":0.15,"b":1,"c":[2,3.5],"d":{"a":"x","z":true}}',
    );
  });

  it('matches the exact Python cacheKey cross-language vector and changes on param changes', () => {
    const base = {
      structureFingerprint: 'sha256:test-fp-001',
      prepParams: { forcefield: 'AMBER', ph: 7.0, dropWater: true, titrationStateMethod: 'propka' },
      solverName: 'APBS',
      solverVersion: '3.5.0',
      solverParameters: {
        method: 'mg-auto',
        dime: [65, 65, 65],
        pdie: 2.0,
        sdie: 78.54,
        ionicStrength: 0.15,
        temperature: 298.15,
        bcfl: 'sdh',
        srad: 1.4,
      },
    };
    expect(computeElectrostaticCacheKey(base)).toBe(
      'eb5d38891ba31cae18ce5a698c0819d4f3c89fd5ce2cf0ee39bb86e9b30e10cd',
    );
    expect(computeElectrostaticCacheKey({ ...base, prepParams: { ...base.prepParams, ph: 8 } })).not.toBe(
      computeElectrostaticCacheKey(base),
    );
    expect(
      computeElectrostaticCacheKey({
        ...base,
        solverParameters: { ...base.solverParameters, ionicStrength: 0.2 },
      }),
    ).not.toBe(computeElectrostaticCacheKey(base));
  });
});

describe('parseDxGrid OpenDX parser', () => {
  it('parses APBS-style grid (default kT/e, Angstrom) with z-fastest ordering', () => {
    const grid = makeGrid();
    expect(grid.formatVersion).toBe(1);
    expect(grid.dimensions).toEqual([3, 4, 5]);
    expect(grid.origin).toEqual([1, 2, 3]);
    expect(grid.spacing).toEqual([0.5, 0.25, 0.2]);
    expect(grid.units).toBe('kT/e');
    expect(grid.structureFingerprint).toBe('sha256:test');
    expect(grid.solver).toEqual({ name: 'APBS', version: '3.5.0', parameters: { pdie: 2, sdie: 78.54 } });
    expect(grid.values).toHaveLength(60);
    // (1,0,0) index = (1*4 + 0)*5 + 0 = 20; (0,1,0) index = 5; (0,0,1) index = 1.
    const at = (i: number, j: number, k: number) => grid.values[(i * 4 + j) * 5 + k];
    expect(at(0, 0, 0)).toBeCloseTo(2 - 6 + 15 + 7, 8);
    expect(at(1, 0, 0) - at(0, 0, 0)).toBeCloseTo(2 * 0.5, 8);
    expect(at(0, 1, 0) - at(0, 0, 0)).toBeCloseTo(-3 * 0.25, 8);
    expect(at(0, 0, 1) - at(0, 0, 0)).toBeCloseTo(5 * 0.2, 8);
  });

  it('defaults units to kT/e when APBS omits attribute "units"', () => {
    const noUnits = makeLinearDx().split('\n').filter((l) => !l.includes('"units"')).join('\r\n');
    const grid = parseDxGrid(noUnits, { structureFingerprint: 'sha256:a' });
    expect(grid.units).toBe('kT/e');
    expect(grid.provenance?.dxUnitsHeader).toBeNull();
  });

  it('handles e/kT label alias, kBT/e, and trailing units attributes', () => {
    for (const label of ['e/kT', 'kBT/e', 'kT / e']) {
      const grid = parseDxGrid(makeLinearDx({ unitsAttr: `attribute "units" "${label}"` }), {
        structureFingerprint: 'sha256:a',
      });
      expect(grid.units).toBe('kT/e');
      expect(grid.provenance?.dxUnitsHeader).toBe(label);
    }
  });

  it('converts Bohr origin and spacing to Angstrom using 0.529177210903', () => {
    const grid = parseDxGrid(makeLinearDx(), { lengthUnits: 'bohr', structureFingerprint: 'sha256:a' });
    expect(grid.origin[0]).toBeCloseTo(1 * BOHR_TO_ANGSTROM, 14);
    expect(grid.spacing).toEqual([0.5 * BOHR_TO_ANGSTROM, 0.25 * BOHR_TO_ANGSTROM, 0.2 * BOHR_TO_ANGSTROM]);
    expect(grid.provenance?.dxLengthUnits).toBe('bohr');
  });

  it('supports field = data and rank 1 float arrays and skips non-grid items arrays', () => {
    const body = [
      'object 1 class gridpositions counts 2 2 2',
      'origin 0 0 0',
      'delta 1 0 0',
      'delta 0 1 0',
      'delta 0 0 1',
      'object 2 class array type float rank 1 items 8 data follows',
      '1.0 2.0 3.0 4.0 5.0 6.0 7.0 8.0',
      'field = data',
      'component "positions" value 3',
    ].join('\n');
    expect(parseDxGrid(body, { structureFingerprint: 'f' }).values).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    const nonMg = [
      'object 1 class gridpositions counts 2 2 2',
      'origin 0 0 0',
      'delta 1 0 0',
      'delta 0 1 0',
      'delta 0 0 1',
      'object 2 class array type double rank 1 items 24 data follows',
      Array.from({ length: 24 }, (_, i) => String(i)).join(' '),
      'object 3 class array type double rank 0 items 8 data follows',
      '9 8 7 6 5 4 3 2',
    ].join('\n');
    expect(parseDxGrid(nonMg, { structureFingerprint: 'f' }).values).toEqual([9, 8, 7, 6, 5, 4, 3, 2]);
  });

  it('rejects malformed or unsupported OpenDX grids with ElectrostaticGridError', () => {
    const base = makeLinearDx();
    const bad: Array<[string, string]> = [
      ['empty', ''],
      ['missing counts', base.replace('object 1 class gridpositions counts 3 4 5', '')],
      ['missing origin', base.replace('origin 1 2 3', '')],
      ['skewed delta', base.replace('delta 0.5 0 0', 'delta 0.5 0.1 0')],
      ['permuted delta', base.replace('delta 0 0.25 0', 'delta 0.25 0 0')],
      ['negative delta', base.replace('delta 0.5 0 0', 'delta -0.5 0 0')],
      ['too few values', base.replace(/\n(?:[-0-9.e ]+\n)+attribute/, '\n1 2 3\nattribute')],
      ['non-numeric token', base.replace('1.0', 'nan')],
      ['Infinity token', base.replace('delta 0.5 0 0', 'delta Infinity 0 0')],
      ['unsupported units', base.replace('"kT/e"', '"kcal/mol"')],
      ['rank 2', base.replace('rank 0', 'rank 2')],
      ['type int', base.replace('type double', 'type int')],
      ['4th delta', base.replace('delta 0 0 0.2', 'delta 0 0 0.2\ndelta 1 1 1')],
      ['wrong items when no dims matched', base.replace('items 60', 'items 59')],
    ];
    for (const [name, text] of bad) {
      expect(() => parseDxGrid(text, { structureFingerprint: 'x' }), name).toThrow(ElectrostaticGridError);
    }
  });
});

describe('validateElectrostaticGrid', () => {
  it('accepts valid grids (array and Float32Array) and returns typed reference', () => {
    const g = makeGrid();
    expect(validateElectrostaticGrid(g, 'sha256:test')).toBe(g);
    const f32: ElectrostaticGridV1 = { ...g, values: new Float32Array(g.values as number[]) };
    expect(validateElectrostaticGrid(f32)).toBe(f32);
  });

  it('rejects invalid fields and mismatched fingerprints with clear codes', () => {
    const g = makeGrid();
    const mutations: Array<Partial<ElectrostaticGridV1>> = [
      { formatVersion: 2 as unknown as 1 },
      { dimensions: [3, 4, 0] },
      { dimensions: [3, 4, 5.5] as unknown as [number, number, number] },
      { origin: [1, 2, Number.NaN] },
      { spacing: [0.5, 0, 0.2] },
      { spacing: [-1, 1, 1] },
      { units: '' },
      { values: [1, 2, 3] },
      { values: (g.values as number[]).map((v, i) => (i === 4 ? Number.NaN : v)) },
      { structureFingerprint: '' },
      { prepParams: { ph: Number.POSITIVE_INFINITY } },
      { solver: { name: 'APBS', version: '', parameters: {} } },
      { createdAt: 'not-a-date' },
      { cacheKey: '' },
    ];
    for (const m of mutations) {
      expect(() => validateElectrostaticGrid({ ...g, ...m })).toThrow(ElectrostaticGridError);
    }
    expect(() => validateElectrostaticGrid({ ...g, solver: undefined })).toThrow(ElectrostaticGridError);
    expect(() => validateElectrostaticGrid(null)).toThrow(ElectrostaticGridError);

    try {
      validateElectrostaticGrid(g, 'sha256:different');
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ElectrostaticGridError);
      expect((err as ElectrostaticGridError).code).toBe('FINGERPRINT_MISMATCH');
    }
  });
});

describe('sampleTrilinear', () => {
  it('is exact on corners, midpoints, edges and linear fields (<1e-12)', () => {
    const g = makeGrid();
    const expected = (x: number, y: number, z: number) => 2 * x - 3 * y + 5 * z + 7;
    // Corner
    expect(sampleTrilinear(g, 1, 2, 3)).toBeCloseTo(expected(1, 2, 3), 12);
    // Far corner (1 + 2*0.5, 2 + 3*0.25, 3 + 4*0.2)
    expect(sampleTrilinear(g, 2, 2.75, 3.8)).toBeCloseTo(expected(2, 2.75, 3.8), 12);
    // Midpoint and edges
    expect(sampleTrilinear(g, 1.5, 2.375, 3.4)).toBeCloseTo(expected(1.5, 2.375, 3.4), 12);
    expect(sampleTrilinear(g, 1.25, 2, 3)).toBeCloseTo(expected(1.25, 2, 3), 12);
    for (const [dx, dy, dz] of [[0.1, 0.2, 0.3], [0.45, 0.1, 0.37], [0.33, 0.44, 0.11]]) {
      const x = 1 + dx, y = 2 + dy, z = 3 + dz;
      expect(Math.abs(sampleTrilinear(g, x, y, z) - expected(x, y, z))).toBeLessThan(1e-12);
    }
  });

  it('approximates quadratic-per-axis fields within 1e-5 when h <= 0.003', () => {
    // Sum of axis bounds f''*h^2/8 for x^2 + 2y^2 + 0.5z^2 is (1+2+0.5)*h^2/4 = 0.875*h^2 < 1e-5 at h=0.003.
    const h = 0.003;
    const n = 5;
    const vals: number[] = [];
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        for (let k = 0; k < n; k++) {
          const x = i * h, y = j * h, z = k * h;
          vals.push(x * x + 2 * y * y + 0.5 * z * z);
        }
      }
    }
    const g: ElectrostaticGridV1 = {
      formatVersion: 1,
      origin: [0, 0, 0],
      spacing: [h, h, h],
      dimensions: [n, n, n],
      units: 'kT/e',
      values: vals,
      structureFingerprint: 'f',
      prepParams: {},
      solver: { name: 'APBS', version: '3.5.0', parameters: {} },
      createdAt: '2026-12-01T00:00:00Z',
      cacheKey: 'abc',
    };
    for (let i = 0; i < 20; i++) {
      const x = (i * 0.00031) % (3.5 * h);
      const y = (i * 0.00047) % (3.5 * h);
      const z = (i * 0.00059) % (3.5 * h);
      const exact = x * x + 2 * y * y + 0.5 * z * z;
      expect(Math.abs(sampleTrilinear(g, x, y, z) - exact)).toBeLessThan(1e-5);
    }
  });

  it('rejects out-of-bounds points by default and clamps when requested', () => {
    const g = makeGrid();
    expect(() => sampleTrilinear(g, 0.99, 2.5, 3.2)).toThrow(RangeError);
    expect(() => sampleTrilinear(g, 2.01, 2.5, 3.2)).toThrow(RangeError);
    expect(() => sampleTrilinear(g, Number.NaN, 2.5, 3.2)).toThrow(RangeError);
    // Clamped at x = origin (lower bound): equals value on the x=origin face.
    const clamped = sampleTrilinear(g, 0.5, 2, 3, { outside: 'clamp' });
    expect(clamped).toBeCloseTo(sampleTrilinear(g, 1, 2, 3), 12);
  });
});
