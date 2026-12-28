import { describe, expect, it } from 'vitest';
import {
  backendHost,
  barSlot,
  convergencePoints,
  divergingBar,
  formatFixed,
  formatSigned,
  preflightChecks,
  provenanceEntries,
  safeRange,
  shortHash,
} from '@/components/tmol/format';
import type { TmolInspectReport, TmolJobResult } from '@/tmol/types';

function minimalResult(overrides: Partial<TmolJobResult> = {}): TmolJobResult {
  return {
    totalScore: 12.5,
    scoreFunction: 'beta2016',
    terms: [],
    residues: [],
    pairs: [],
    artifacts: [],
    ...overrides,
  };
}

describe('TMol UI formatting helpers', () => {
  it('formats finite numbers and marks missing or non-finite values', () => {
    expect(formatFixed(null)).toBe('—');
    expect(formatFixed(undefined, 3)).toBe('—');
    expect(formatFixed(Number.NaN)).toBe('—');
    expect(formatFixed(Number.POSITIVE_INFINITY)).toBe('—');
    expect(formatFixed(-2.3456, 3)).toBe('-2.346');
    expect(formatSigned(3.2, 1)).toBe('+3.2');
    expect(formatSigned(-0.25, 2)).toBe('-0.25');
    expect(formatSigned(0, 2)).toBe('0.00');
    expect(formatSigned(null)).toBe('—');
  });

  it('shortens hashes for display and falls back for missing digests', () => {
    const hash = 'a'.repeat(64);
    expect(shortHash(hash, 16)).toBe(`${'a'.repeat(16)}…`);
    expect(shortHash('abc', 16)).toBe('abc');
    expect(shortHash(undefined)).toBe('—');
    expect(shortHash('')).toBe('—');
  });

  it('extracts a compact backend host without losing ports or falling over on bad URLs', () => {
    expect(backendHost('http://127.0.0.1:8788/compute')).toBe('127.0.0.1:8788');
    expect(backendHost('https://tmol.example.org/v1/')).toBe('tmol.example.org');
    expect(backendHost('localhost:8000/')).toBe('localhost:8000');
    expect(backendHost('')).toBe('');
  });

  it('computes safe symmetric bar geometry including zero and invalid ranges', () => {
    expect(safeRange(0)).toBe(1);
    expect(safeRange(-4)).toBe(1);
    expect(safeRange(Number.NaN)).toBe(1);
    expect(safeRange(5)).toBe(5);

    const pos = divergingBar(5, 5, 40, 30);
    expect(pos).toEqual({ y: 10, height: 30 });
    const neg = divergingBar(-5, 5, 40, 30);
    expect(neg).toEqual({ y: 40, height: 30 });

    const zero = divergingBar(0, 0, 40, 30);
    expect(Number.isFinite(zero.y) && Number.isFinite(zero.height)).toBe(true);
    expect(zero.height).toBe(1);

    // Values past the scale clamp instead of overflowing the box.
    const huge = divergingBar(500, 5, 40, 30);
    expect(huge.y).toBe(10);
    expect(huge.height).toBe(30);

    const slotSmall = barSlot(2, 300);
    expect(slotSmall.width).toBeLessThanOrEqual(18);
    const slotMany = barSlot(400, 300);
    expect(slotMany.width).toBeLessThanOrEqual(slotMany.slot);
    expect(barSlot(0, 300).width).toBe(0);
  });

  it('builds finite convergence polylines for empty or zero-span traces', () => {
    expect(convergencePoints([], 5)).toBe('');
    expect(convergencePoints([[0, 0]], 0)).toBe('0.00,30.00');
    const points = convergencePoints(
      [
        [0, 10],
        [4, 0],
      ],
      0,
      100,
      30,
      28,
    );
    expect(points).not.toContain('NaN');
    for (const pair of points.split(' ')) {
      const [x, y] = pair.split(',').map(Number);
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(100);
      expect(y).toBeGreaterThanOrEqual(2);
      expect(y).toBeLessThanOrEqual(58);
    }
  });
});

describe('TMol provenance projection', () => {
  it('only emits fields the result actually reported and copies full hashes', () => {
    const minimal = provenanceEntries(minimalResult({ seed: null }));
    expect(minimal.map((entry) => entry.id)).toEqual(['scoreFunction']);

    const full = provenanceEntries(
      minimalResult({
        seed: 0,
        device: 'cpu',
        tmolVersion: '1.1.0',
        torchVersion: '2.15.0',
        identity: { authority: 'auth', verified: true, reason: null },
        inputFormat: 'cif',
        inputSha256: 'b'.repeat(64),
      }),
      'job-xyz-123',
    );
    const byId = Object.fromEntries(full.map((entry) => [entry.id, entry]));
    expect(byId.seed.value).toBe('0');
    expect(byId.authority.value).toBe('auth (verified)');
    expect(byId.inputFormat.value).toBe('CIF');
    expect(byId.jobId.value).toBe('job-xyz-123');
    expect(byId.inputSha256.copyValue).toBe('b'.repeat(64));
    expect(byId.inputSha256.value).not.toBe(byId.inputSha256.copyValue);
  });
});

describe('TMol readiness preflight checks', () => {
  const report: TmolInspectReport = {
    ok: true,
    blockers: [],
    warnings: [],
    atomCount: 900,
    residueCount: 60,
    chains: ['A', 'B'],
    identity: 'auth',
  };

  it('flags missing backend and missing structure as blockers without echoing locked strings', () => {
    const checks = preflightChecks({
      configured: false,
      capabilityState: 'idle',
      capabilities: null,
      object: null,
      inspect: null,
      inspectObjectId: null,
    });
    expect(checks.map((check) => check.state)).toEqual(['blocker', 'blocker']);
    expect(checks.some((check) => check.label === 'No backend configured')).toBe(false);
    expect(checks.some((check) => /unreachable/.test(check.detail ?? check.label))).toBe(false);
  });

  it('reports all pass for a ready backend with an inspected clean structure', () => {
    const checks = preflightChecks({
      configured: true,
      capabilityState: 'ready',
      capabilities: { operations: ['tmol.score'], maxAtoms: 10_000 },
      object: { id: 'obj', name: '1crn', atomCount: 900, residueCount: 60, hasLigand: false },
      inspect: report,
      inspectObjectId: 'obj',
    });
    expect(checks.every((check) => check.state === 'pass')).toBe(true);
    expect(checks.find((check) => check.id === 'inspect')?.detail).toContain('2 chains');
  });

  it('warns on ligands or exceeded atom budget and blocks on stale or failed inspection', () => {
    const ligand = preflightChecks({
      configured: true,
      capabilityState: 'ready',
      capabilities: { operations: ['tmol.score'], maxAtoms: 500 },
      object: { id: 'obj', name: 'complex', atomCount: 900, hasLigand: true },
      inspect: { ...report, ok: false, blockers: ['Non-protein residue HEM present.'] },
      inspectObjectId: 'other',
    });
    expect(ligand.find((check) => check.id === 'components')?.state).toBe('warning');
    expect(ligand.find((check) => check.id === 'budget')?.state).toBe('warning');
    // Inspection belongs to another object: never claim it applies here.
    expect(ligand.find((check) => check.id === 'inspect')?.state).toBe('pending');

    const failed = preflightChecks({
      configured: true,
      capabilityState: 'ready',
      capabilities: { operations: ['tmol.score'], maxAtoms: 10_000 },
      object: { id: 'obj', name: '1crn', atomCount: 900 },
      inspect: { ...report, ok: false, blockers: ['Bad residue.'] },
      inspectObjectId: 'obj',
    });
    const inspectCheck = failed.find((check) => check.id === 'inspect');
    expect(inspectCheck?.state).toBe('blocker');
    expect(inspectCheck?.detail).toBeUndefined();
  });

  it('marks preflight pending with an explanation when atom count changed since inspection', () => {
    const checks = preflightChecks({
      configured: true,
      capabilityState: 'ready',
      capabilities: { operations: ['tmol.score'], maxAtoms: 10_000 },
      object: { id: 'obj', name: 'minimized', atomCount: 1024, residueCount: 60 },
      inspect: report,
      inspectObjectId: 'obj',
    });
    const inspectCheck = checks.find((check) => check.id === 'inspect');
    expect(inspectCheck?.state).toBe('pending');
    expect(inspectCheck?.label).toContain('Structure changed');
    expect(inspectCheck?.detail).toContain('900');
    expect(inspectCheck?.detail).toContain('1024');
  });
});
