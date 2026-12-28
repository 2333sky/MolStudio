import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ElectrostaticGridError,
  computeElectrostaticCacheKey,
  parseDxGrid,
  sampleTrilinear,
  sha256Hex,
  validateElectrostaticGrid,
} from '../../domain/electrostatics';

interface ReferenceFixture {
  schemaVersion: number;
  generatedAt: string;
  environment: { apbsVersion: string; pdb2pqrVersion: string; ompNumThreads: string };
  inputFixture: { sha256: string };
  prepParams: Record<string, string | number | boolean>;
  solverParameters: Record<string, unknown>;
  cacheKey: string;
  structureFingerprint: string;
  dx: {
    sha256: string;
    bytes: number;
    lengthUnits: 'angstrom' | 'bohr';
    units: string;
    dimensions: [number, number, number];
    origin: [number, number, number];
    spacing: [number, number, number];
    statistics: { min: number; max: number; mean: number; absmax: number };
  };
  probes: Array<{ fractional: number[]; point: [number, number, number]; potential: number }>;
  nodeProbes: Array<{ indices: [number, number, number]; point: [number, number, number]; potential: number }>;
  tolerance: { crossLanguageAbs: number };
}

const fixtureDir = resolve(__dirname, '../../../services/electrostatics/fixtures');
const ref: ReferenceFixture = JSON.parse(readFileSync(resolve(fixtureDir, 'reference_apbs.json'), 'utf8'));
const gzBytes = readFileSync(resolve(fixtureDir, 'pot.dx.gz'));
const dxBytes = gunzipSync(gzBytes);
const dxText = dxBytes.toString('utf8');

describe('real CI APBS reference fixture (AC5)', () => {
  it('decompresses to exact reference .dx with matching sha256 and size', () => {
    expect(dxBytes.length).toBe(ref.dx.bytes);
    expect(dxBytes.length).toBeLessThan(2_000_000);
    const nodeSha = createHash('sha256').update(dxBytes).digest('hex');
    expect(nodeSha).toBe(ref.dx.sha256);
    // Cross-check pure-TS SHA-256 on a real 1.6 MB multi-block binary payload.
    expect(sha256Hex(dxText)).toBe(ref.dx.sha256);
  });

  it('matches environment pins and structure provenance', () => {
    expect(ref.environment.apbsVersion).toBe('3.5.0');
    expect(ref.environment.pdb2pqrVersion).toBe('3.8.0');
    expect(ref.environment.ompNumThreads).toBe('1');
    expect(ref.structureFingerprint).toBe(`sha256:${ref.inputFixture.sha256}`);
    expect(ref.cacheKey).toMatch(/^[0-9a-f]{64}$/);
  });

  it('parses real APBS OpenDX and reproduces exact statistics, probes and cacheKey', () => {
    const grid = parseDxGrid(dxText, {
      lengthUnits: ref.dx.lengthUnits,
      structureFingerprint: ref.structureFingerprint,
      prepParams: ref.prepParams,
      solverName: 'APBS',
      solverVersion: ref.environment.apbsVersion,
      solverParameters: ref.solverParameters,
      createdAt: ref.generatedAt,
      cacheKey: ref.cacheKey,
    });
    expect(validateElectrostaticGrid(grid, ref.structureFingerprint)).toBe(grid);
    expect(grid.dimensions).toEqual(ref.dx.dimensions);
    expect(grid.units).toBe('kT/e');
    expect(grid.origin).toEqual(ref.dx.origin);
    expect(grid.spacing).toEqual(ref.dx.spacing);

    const [nx, ny, nz] = grid.dimensions;
    expect(grid.values).toHaveLength(nx * ny * nz);
    expect(nx * ny * nz).toBe(49 * 49 * 49);

    // Statistics over all 117,649 real APBS potentials.
    let mn = Infinity, mx = -Infinity, sum = 0;
    for (const v of grid.values) {
      if (v < mn) mn = v;
      if (v > mx) mx = v;
      sum += v;
    }
    const stats = { min: mn, max: mx, mean: sum / grid.values.length, absmax: Math.max(Math.abs(mn), Math.abs(mx)) };
    expect(stats.min).toBe(ref.dx.statistics.min);
    expect(stats.max).toBe(ref.dx.statistics.max);
    expect(Math.abs(stats.mean - ref.dx.statistics.mean)).toBeLessThan(1e-9);
    expect(stats.absmax).toBe(ref.dx.statistics.absmax);
    expect(stats.absmax).toBeGreaterThan(100);

    // Cross-language trilinear: Python-generated reference probe values vs TS sampleTrilinear.
    expect(ref.probes.length).toBe(16);
    const crossAbs = ref.tolerance.crossLanguageAbs;
    let maxProbeDiff = 0;
    for (const probe of ref.probes) {
      const got = sampleTrilinear(grid, probe.point[0], probe.point[1], probe.point[2]);
      maxProbeDiff = Math.max(maxProbeDiff, Math.abs(got - probe.potential));
      expect(Math.abs(got - probe.potential)).toBeLessThan(crossAbs);
    }

    // Exact grid-node probes prove z-fastest index mapping (i*ny + j)*nz + k.
    expect(ref.nodeProbes.length).toBe(8);
    for (const np of ref.nodeProbes) {
      const [i, j, k] = np.indices;
      const rawVal = (grid.values as number[])[(i * ny + j) * nz + k];
      expect(Math.abs(rawVal - np.potential)).toBeLessThan(1e-12);
      expect(Math.abs(sampleTrilinear(grid, np.point[0], np.point[1], np.point[2]) - np.potential)).toBeLessThan(1e-12);
    }
    // Non-axis-aligned mapping sanity: (1,0,0) and (0,1,0) differ (distinct axis values).
    expect(sampleTrilinear(grid, grid.origin[0] + grid.spacing[0], grid.origin[1], grid.origin[2])).not.toBe(
      sampleTrilinear(grid, grid.origin[0], grid.origin[1] + grid.spacing[1], grid.origin[2]),
    );

    // Deterministic cross-language cacheKey over real prep/solver parameters.
    expect(
      computeElectrostaticCacheKey({
        structureFingerprint: grid.structureFingerprint,
        prepParams: grid.prepParams,
        solverName: grid.solver.name,
        solverVersion: grid.solver.version,
        solverParameters: grid.solver.parameters,
        formatVersion: 1,
      }),
    ).toBe(ref.cacheKey);

    expect(() => validateElectrostaticGrid(grid, 'sha256:other-structure')).toThrow(ElectrostaticGridError);
  });
});
