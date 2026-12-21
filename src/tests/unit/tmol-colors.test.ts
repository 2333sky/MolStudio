import { describe, expect, it } from 'vitest';
import {
  TMOL_COLOR_NEGATIVE,
  TMOL_COLOR_NEUTRAL,
  TMOL_COLOR_POSITIVE,
  buildResidueColorMap,
  residueColorKey,
  scoreColor,
  symmetricRange,
} from '@/tmol/colors';

/**
 * Per-residue score colouring: blue for negative, red for positive, neutral at
 * zero, on a symmetric scale so one colour always means one magnitude.
 */

describe('scoreColor', () => {
  it('is neutral at zero and at the extremes of a fixed range', () => {
    expect(scoreColor(0, 5)).toBe(TMOL_COLOR_NEUTRAL);
    expect(scoreColor(5, 5)).toBe(TMOL_COLOR_POSITIVE);
    expect(scoreColor(-5, 5)).toBe(TMOL_COLOR_NEGATIVE);
  });

  it('clamps beyond the range and never mixes the two hues', () => {
    expect(scoreColor(50, 5)).toBe(TMOL_COLOR_POSITIVE);
    expect(scoreColor(-50, 5)).toBe(TMOL_COLOR_NEGATIVE);
    expect(scoreColor(2.5, 5)).not.toBe(scoreColor(-2.5, 5));
  });

  it('falls back to neutral for a non-finite score or a zero range', () => {
    expect(scoreColor(Number.NaN, 5)).toBe(TMOL_COLOR_NEUTRAL);
    expect(scoreColor(3, 0)).toBe(TMOL_COLOR_NEUTRAL);
  });
});

describe('symmetricRange', () => {
  it('is the largest magnitude, and 1 when there is nothing to scale', () => {
    expect(symmetricRange([-2, 7, 3])).toBe(7);
    expect(symmetricRange([0, 0])).toBe(1);
    expect(symmetricRange([])).toBe(1);
  });
});

describe('buildResidueColorMap', () => {
  const residues = [
    { chain: 'A', resi: '1', resn: 'ALA', score: -2 },
    { chain: 'A', resi: '2', resn: 'ASP', score: 0 },
    { chain: 'A', resi: '3', resn: 'GLY', score: 4 },
  ];

  it('keys residues the way the domain layer does', () => {
    const { colors, range } = buildResidueColorMap(residues);
    expect(range).toBe(4);
    expect(colors.get(residueColorKey('A', '1'))).toBe(scoreColor(-2, 4));
    expect(colors.get(residueColorKey('A', '2'))).toBe(TMOL_COLOR_NEUTRAL);
    expect(colors.get(residueColorKey('A', '3'))).toBe(TMOL_COLOR_POSITIVE);
    expect(colors.size).toBe(3);
  });

  it('honours a fixed symmetric range', () => {
    const { colors, range } = buildResidueColorMap(residues, 8);
    expect(range).toBe(8);
    expect(colors.get(residueColorKey('A', '3'))).toBe(scoreColor(4, 8));
    expect(colors.get(residueColorKey('A', '3'))).not.toBe(TMOL_COLOR_POSITIVE);
  });

  it('skips residues without a usable score', () => {
    const { colors, skipped } = buildResidueColorMap([
      { chain: 'A', resi: '1', resn: 'ALA', score: Number.NaN },
      { chain: 'A', resi: '2', resn: 'ASP', score: 1 },
    ]);
    expect(skipped).toBe(1);
    expect(colors.size).toBe(1);
  });
});
