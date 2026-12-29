/**
 * Diverging electrostatic potential palettes (issue #22 PR-E4b).
 *
 * Scientific convention for the default `red-white-blue` palette:
 *   negative potential -> red, midpoint 0 -> white, positive potential -> blue.
 * `blue-white-red` is the inverted alternative (negative blue, positive red).
 * These palettes ONLY color an actual solved/imported potential grid; MolStudio
 * never substitutes atom-charge or Coulomb approximations for electrostatics.
 */
import { Color } from 'molstar/lib/mol-util/color/index.js';

export type PaletteId = 'red-white-blue' | 'blue-white-red';

export const DEFAULT_ELECTROSTATICS_PALETTE: PaletteId = 'red-white-blue';

export interface ElectrostaticPaletteMeta {
  id: PaletteId;
  label: string;
  /** Human name of the color at negative (-R) potential. */
  negativeColorName: 'Red' | 'Blue';
  /** Human name of the color at positive (+R) potential. */
  positiveColorName: 'Red' | 'Blue';
  negativeRgb: readonly [number, number, number];
  positiveRgb: readonly [number, number, number];
}

const RED_RGB = [178, 24, 43] as const; // ColorBrewer RdBu dark red
const BLUE_RGB = [33, 102, 172] as const; // ColorBrewer RdBu dark blue
export const NEUTRAL_MIDPOINT_RGB = [255, 255, 255] as const;
export const FALLBACK_POTENTIAL_COLOR = Color(0x9ca3af);

export const ELECTROSTATICS_PALETTES: readonly ElectrostaticPaletteMeta[] = [
  {
    id: 'red-white-blue',
    label: 'Red – White – Blue (negative red, positive blue)',
    negativeColorName: 'Red',
    positiveColorName: 'Blue',
    negativeRgb: RED_RGB,
    positiveRgb: BLUE_RGB,
  },
  {
    id: 'blue-white-red',
    label: 'Blue – White – Red (negative blue, positive red)',
    negativeColorName: 'Blue',
    positiveColorName: 'Red',
    negativeRgb: BLUE_RGB,
    positiveRgb: RED_RGB,
  },
];

export function normalizePaletteId(value: unknown): PaletteId {
  return value === 'blue-white-red' ? 'blue-white-red' : DEFAULT_ELECTROSTATICS_PALETTE;
}

export function getPaletteMeta(paletteId: PaletteId | string): ElectrostaticPaletteMeta {
  return (
    ELECTROSTATICS_PALETTES.find((p) => p.id === normalizePaletteId(paletteId)) ??
    ELECTROSTATICS_PALETTES[0]
  );
}

function toHex(r: number, g: number, b: number): Color {
  return Color.fromRgb(r, g, b);
}

/**
 * Exact piecewise-linear diverging color for a single potential value on
 * [min, 0, max] with clamping outside the range. At v = 0 the exact neutral
 * midpoint white is returned; at v = min / v = max exact endpoint hexes are
 * returned. Non-finite input returns the neutral gray fallback (never a
 * fabricated potential color ramp).
 */
export function sampleDivergingHex(
  value: number,
  paletteId: PaletteId | string,
  min: number,
  max: number,
): Color {
  if (!Number.isFinite(value) || !(max > 0) || !(min < 0)) {
    return FALLBACK_POTENTIAL_COLOR;
  }
  const meta = getPaletteMeta(paletteId);
  const mid = NEUTRAL_MIDPOINT_RGB;
  if (value <= 0) {
    const t = value <= min ? 1 : (0 - value) / (0 - min);
    const neg = meta.negativeRgb;
    const r = Math.round(mid[0] + (neg[0] - mid[0]) * t);
    const g = Math.round(mid[1] + (neg[1] - mid[1]) * t);
    const b = Math.round(mid[2] + (neg[2] - mid[2]) * t);
    return toHex(r, g, b);
  }
  const t = value >= max ? 1 : value / max;
  const pos = meta.positiveRgb;
  const r = Math.round(mid[0] + (pos[0] - mid[0]) * t);
  const g = Math.round(mid[1] + (pos[1] - mid[1]) * t);
  const b = Math.round(mid[2] + (pos[2] - mid[2]) * t);
  return toHex(r, g, b);
}

/** Pre-bound palette lookup for tight per-vertex loops (no per-call array lookups). */
export function createPaletteColorFn(
  paletteId: PaletteId | string,
  domain: readonly [number, number],
): (value: number) => Color {
  const min = domain[0];
  const max = domain[1];
  const meta = getPaletteMeta(paletteId);
  const nr = meta.negativeRgb[0], ng = meta.negativeRgb[1], nb = meta.negativeRgb[2];
  const pr = meta.positiveRgb[0], pg = meta.positiveRgb[1], pb = meta.positiveRgb[2];
  const validDomain = Number.isFinite(min) && Number.isFinite(max) && min < 0 && max > 0;
  return (value: number): Color => {
    if (!validDomain || !Number.isFinite(value)) return FALLBACK_POTENTIAL_COLOR;
    if (value <= 0) {
      const t = value <= min ? 1 : (0 - value) / (0 - min);
      return Color.fromRgb(
        Math.round(255 + (nr - 255) * t),
        Math.round(255 + (ng - 255) * t),
        Math.round(255 + (nb - 255) * t),
      );
    }
    const t = value >= max ? 1 : value / max;
    return Color.fromRgb(
      Math.round(255 + (pr - 255) * t),
      Math.round(255 + (pg - 255) * t),
      Math.round(255 + (pb - 255) * t),
    );
  };
}

export function potentialToColor(
  value: number,
  paletteId: PaletteId | string = DEFAULT_ELECTROSTATICS_PALETTE,
  domain: readonly [number, number] = [-10, 10],
): Color {
  return sampleDivergingHex(value, paletteId, domain[0], domain[1]);
}

export function potentialToHexString(
  value: number,
  paletteId: PaletteId | string = DEFAULT_ELECTROSTATICS_PALETTE,
  domain: readonly [number, number] = [-10, 10],
): string {
  return `#${(potentialToColor(value, paletteId, domain) >>> 0).toString(16).padStart(6, '0')}`;
}

export function colorToCssHex(color: Color): string {
  return `#${(color >>> 0).toString(16).padStart(6, '0')}`;
}

/** Symmetric CSS swatch gradient (only used for the scientific legend colorbar). */
export function paletteCssGradient(paletteId: PaletteId | string): string {
  const meta = getPaletteMeta(paletteId);
  const neg = colorToCssHex(toHex(meta.negativeRgb[0], meta.negativeRgb[1], meta.negativeRgb[2]));
  const pos = colorToCssHex(toHex(meta.positiveRgb[0], meta.positiveRgb[1], meta.positiveRgb[2]));
  return `linear-gradient(to right, ${neg} 0%, #ffffff 50%, ${pos} 100%)`;
}

/** Dynamic polarity text that always matches the actual palette direction. */
export function palettePolarityText(paletteId: PaletteId | string, rangeR?: number): string {
  const meta = getPaletteMeta(paletteId);
  const rText = rangeR !== undefined && Number.isFinite(rangeR) ? formatRangeLabel(rangeR) : null;
  const negSuffix = rText ? ` (−${rText} ${'kT/e'})` : ' (−R)';
  const posSuffix = rText ? ` (+${rText} ${'kT/e'})` : ' (+R)';
  return `${meta.negativeColorName} = negative potential${negSuffix} · ${meta.positiveColorName} = positive potential${posSuffix}`;
}

/** Format range numbers cleanly (integers without decimals, others up to 3 decimals). */
export function formatRangeLabel(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const abs = Math.abs(value);
  if (abs === 0) return '0';
  if (Number.isInteger(abs)) return String(abs);
  if (abs >= 10) return String(Number(abs.toFixed(1)));
  return String(Number(abs.toFixed(3)));
}

/** Short signed labels (-R, 0, +R) for the three legend ticks. */
export function legendTickLabels(rangeR: number): { min: string; mid: string; max: string } {
  const r = Math.abs(rangeR);
  return {
    min: `-${formatRangeLabel(r)}`,
    mid: '0',
    max: `+${formatRangeLabel(r)}`,
  };
}
