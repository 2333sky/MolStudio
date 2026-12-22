/**
 * Per-residue score colours.
 *
 * Diverging ramp: blue for a negative (stabilising) score, red for a positive
 * (destabilising) one, neutral at zero. The ramp is symmetric around zero so a
 * colour always means the same magnitude, either from the data (auto) or from
 * an explicit fixed range.
 *
 * The colours are plain atom colours written into MolStudio's existing
 * atom-colour state; nothing here touches the Mol* adapter.
 */

import type { TmolResidueScore } from './types';

export const TMOL_COLOR_NEGATIVE = '#2563eb';
export const TMOL_COLOR_NEUTRAL = '#d4d4d8';
export const TMOL_COLOR_POSITIVE = '#dc2626';

function hexToRgb(hex: string): [number, number, number] {
  const value = hex.replace('#', '');
  return [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
  ];
}

function toHex(channel: number): string {
  return Math.max(0, Math.min(255, Math.round(channel)))
    .toString(16)
    .padStart(2, '0');
}

function mix(a: string, b: string, t: number): string {
  const [ar, ag, ab] = hexToRgb(a);
  const [br, bg, bb] = hexToRgb(b);
  return `#${toHex(ar + (br - ar) * t)}${toHex(ag + (bg - ag) * t)}${toHex(ab + (bb - ab) * t)}`;
}

/** Largest absolute value in the data (1 when everything is zero or empty). */
export function symmetricRange(values: readonly number[]): number {
  let max = 0;
  for (const value of values) {
    if (Number.isFinite(value)) max = Math.max(max, Math.abs(value));
  }
  return max > 0 ? max : 1;
}

/** Colour for one score at a symmetric `range`; zero is always neutral. */
export function scoreColor(value: number, range: number): string {
  if (!Number.isFinite(value)) return TMOL_COLOR_NEUTRAL;
  const t = range > 0 ? Math.min(1, Math.abs(value) / range) : 0;
  return mix(TMOL_COLOR_NEUTRAL, value < 0 ? TMOL_COLOR_NEGATIVE : TMOL_COLOR_POSITIVE, t);
}

/** Key used by the domain layer for one residue (`${chain}|${resi}`). */
export function residueColorKey(chain: string, resi: string): string {
  return `${chain}|${resi}`;
}

export interface ResidueColorMap {
  colors: Map<string, string>;
  range: number;
  /** Residues in the input that carried a non-finite score. */
  skipped: number;
}

/**
 * Maps every scored residue to a hex colour. `range` fixes the symmetric
 * scale; omit it for the data range.
 */
export function buildResidueColorMap(
  residues: readonly TmolResidueScore[],
  range?: number | null,
): ResidueColorMap {
  const effective = range && range > 0 ? range : symmetricRange(residues.map((r) => r.score));
  const colors = new Map<string, string>();
  let skipped = 0;
  for (const residue of residues) {
    if (!Number.isFinite(residue.score)) {
      skipped += 1;
      continue;
    }
    colors.set(residueColorKey(residue.chain, residue.resi), scoreColor(residue.score, effective));
  }
  return { colors, range: effective, skipped };
}
