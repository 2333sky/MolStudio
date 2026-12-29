/**
 * Mol* vertex ColorThemes for domain-owned hydrophobicity / lipophilicity
 * surface coloring on a dedicated surface representation:
 *
 * - `'ms-hydrophobicity-mlp'`: trilinear sample of an MLP lipophilicity grid
 *   (Fauchère–Pliska) at the surface vertex position (no normal offset, matching
 *   ChimeraX `mlp` which calls `color_sample` on surface vertices).
 * - `'ms-hydrophobicity-kd'`: residue-level Kyte–Doolittle hydropathy value of
 *   the nearest indexed polymer atom (spatial hash lookup), matching the
 *   residue hydrophobicity mapped onto the molecular surface.
 *
 * Out-of-grid, missing-grid and unmapped-residue positions always return the
 * explicit neutral grey `UNMAPPED_HYDROPHOBICITY_COLOR` (#b8b8b8), never palette(0).
 */

import { ColorTheme } from 'molstar/lib/mol-theme/color.js';
import type { ThemeDataContext, ThemeProvider } from 'molstar/lib/mol-theme/theme.js';
import type { Location } from 'molstar/lib/mol-model/location.js';
import { isPositionLocation } from 'molstar/lib/mol-geo/util/location-iterator.js';
import { Color } from 'molstar/lib/mol-util/color/index.js';
import { ParamDefinition as PD } from 'molstar/lib/mol-util/param-definition.js';
import {
  KYTE_DOOLITTLE_SCALE_ID,
  UNMAPPED_HYDROPHOBICITY_COLOR,
  getHydrophobicityPalette,
  hydrophobicityValueForResidue,
  isMappedHydrophobicityResidue,
  type HydrophobicityPaletteId,
} from '@/domain/hydrophobicityScales';
import { getMlpGrid, sampleMlpField } from '@/domain/mlpField';

export const HYDROPHOBICITY_MLP_THEME_NAME = 'ms-hydrophobicity-mlp';
export const HYDROPHOBICITY_KD_THEME_NAME = 'ms-hydrophobicity-kd';
export const HYDROPHOBICITY_FALLBACK_COLOR = Color(
  Number.parseInt(UNMAPPED_HYDROPHOBICITY_COLOR.slice(1), 16),
);

const PALETTE_OPTIONS: Array<[HydrophobicityPaletteId, string]> = [
  ['lipophilicity', 'Lipophilicity (teal – white – gold)'],
  ['blue-red', 'Blue – White – Red'],
  ['gold-teal', 'Teal – Ivory – Gold'],
];

function normalizeHydrophobPaletteId(value: unknown): HydrophobicityPaletteId {
  return PALETTE_OPTIONS.some(([id]) => id === value)
    ? (value as HydrophobicityPaletteId)
    : 'lipophilicity';
}

function hexChannels(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

/**
 * Exact piecewise diverging color anchored at 0 (identical channel rounding to
 * `hydrophobicityColorForValue`, hoisted into a closure for per-vertex loops).
 */
export function createHydrophobicityColorFn(
  paletteId: HydrophobicityPaletteId | string,
  domain: readonly [number, number],
): (value: number) => Color {
  const palette = getHydrophobicityPalette(normalizeHydrophobPaletteId(paletteId));
  const neg = hexChannels(palette.negativeColor);
  const mid = hexChannels(palette.midpointColor);
  const pos = hexChannels(palette.positiveColor);
  const min = Number.isFinite(domain[0]) ? domain[0] : -4.5;
  const max = Number.isFinite(domain[1]) && domain[1] > min ? domain[1] : 4.5;
  const lerp = (a: [number, number, number], b: [number, number, number], tRaw: number): Color => {
    const t = Math.max(0, Math.min(1, tRaw));
    return Color.fromRgb(
      Math.round(a[0] + (b[0] - a[0]) * t),
      Math.round(a[1] + (b[1] - a[1]) * t),
      Math.round(a[2] + (b[2] - a[2]) * t),
    );
  };
  return (value: number): Color => {
    if (!Number.isFinite(value)) return HYDROPHOBICITY_FALLBACK_COLOR;
    const v = Math.max(min, Math.min(max, value));
    if (v <= 0) {
      return lerp(neg, mid, 0 - min !== 0 ? (v - min) / (0 - min) : 1);
    }
    return lerp(mid, pos, max !== 0 ? v / max : 1);
  };
}

// ---------------------------------------------------------------------------
// KD residue value spatial index (per objectId, populated by adapter before sync)
// ---------------------------------------------------------------------------

interface IndexedAtom {
  x: number;
  y: number;
  z: number;
  value: number;
  mapped: boolean;
}

interface KdSpatialIndex {
  cellSize: number;
  cutoff: number;
  buckets: Map<string, IndexedAtom[]>;
  count: number;
  version: number;
}

const KD_CELL_SIZE = 4;
const KD_CUTOFF = 4;
const kdIndexes = new Map<string, KdSpatialIndex>();
const kdSignatures = new Map<string, string>();
let kdVersionCounter = 0;

export interface HydrophobicityAtomLike {
  key?: string;
  resn: string;
  isPolymer?: boolean;
  isSolvent?: boolean;
  isHydrogen?: boolean;
  x: number;
  y: number;
  z: number;
}

export interface HydrophobicityKdIndexOptions {
  /** Identity of the selection used to filter atoms (e.g. 'all' or hashed selection keys). */
  selectionKey?: string;
  /** Reliable structure revision when available. */
  revision?: string | number;
}

function bucketKey(ix: number, iy: number, iz: number): string {
  return `${ix},${iy},${iz}`;
}

function isKdIndexAtom(a: HydrophobicityAtomLike): boolean {
  return (
    a.isPolymer !== false &&
    !a.isSolvent &&
    !a.isHydrogen &&
    Number.isFinite(a.x) &&
    Number.isFinite(a.y) &&
    Number.isFinite(a.z)
  );
}

/**
 * Signature covers scale, selection identity, structure revision, and every
 * indexed atom's exact coordinates, normalized residue name and atom key, so
 * residue renames / selection changes / small coordinate moves all invalidate.
 */
function kdSignatureFor(
  atoms: readonly HydrophobicityAtomLike[],
  scaleId: string,
  options?: HydrophobicityKdIndexOptions,
): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let count = 0;
  const feed = (str: string) => {
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
    }
  };
  for (const a of atoms) {
    if (!isKdIndexAtom(a)) continue;
    count += 1;
    const resn = String(a.resn ?? '').trim().toUpperCase();
    feed(`${resn}\t${a.x}\t${a.y}\t${a.z}\t${a.key ?? ''}\n`);
  }
  return `${scaleId}|${options?.selectionKey ?? ''}|${String(options?.revision ?? '')}|${count}|${h1.toString(16)}:${h2.toString(16)}`;
}

/** Build/replace the KD spatial index for `objectId`; returns indexed atom count. */
export function prepareHydrophobicityKdAtoms(
  objectId: string,
  atoms: readonly HydrophobicityAtomLike[],
  scaleId: string = KYTE_DOOLITTLE_SCALE_ID,
  options?: HydrophobicityKdIndexOptions,
): number {
  const buckets = new Map<string, IndexedAtom[]>();
  let count = 0;
  for (const a of atoms) {
    if (!isKdIndexAtom(a)) continue;
    const mapped = isMappedHydrophobicityResidue(a.resn, scaleId);
    const value = hydrophobicityValueForResidue(a.resn, scaleId);
    const item: IndexedAtom = { x: a.x, y: a.y, z: a.z, value, mapped };
    const key = bucketKey(
      Math.floor(a.x / KD_CELL_SIZE),
      Math.floor(a.y / KD_CELL_SIZE),
      Math.floor(a.z / KD_CELL_SIZE),
    );
    const list = buckets.get(key);
    if (list) list.push(item);
    else buckets.set(key, [item]);
    count += 1;
  }
  kdIndexes.set(objectId, {
    cellSize: KD_CELL_SIZE,
    cutoff: KD_CUTOFF,
    buckets,
    count,
    version: ++kdVersionCounter,
  });
  kdSignatures.set(objectId, kdSignatureFor(atoms, scaleId, options));
  return count;
}

export function clearHydrophobicityKdAtoms(objectId?: string): void {
  if (objectId === undefined) {
    kdIndexes.clear();
    kdSignatures.clear();
  } else {
    kdIndexes.delete(objectId);
    kdSignatures.delete(objectId);
  }
}

/** Rebuild the spatial index only when indexed atoms, selection, revision or scale changed. */
export function ensureHydrophobicityKdAtoms(
  objectId: string,
  atoms: readonly HydrophobicityAtomLike[],
  scaleId: string = KYTE_DOOLITTLE_SCALE_ID,
  options?: HydrophobicityKdIndexOptions,
): { version: number; rebuilt: boolean } {
  const sig = kdSignatureFor(atoms, scaleId, options);
  const existing = kdIndexes.get(objectId);
  if (existing && kdSignatures.get(objectId) === sig) {
    return { version: existing.version, rebuilt: false };
  }
  prepareHydrophobicityKdAtoms(objectId, atoms, scaleId, options);
  return { version: kdIndexes.get(objectId)!.version, rebuilt: true };
}

export function getHydrophobicityKdIndexInfo(objectId: string): { count: number; version: number } {
  const idx = kdIndexes.get(objectId);
  return idx ? { count: idx.count, version: idx.version } : { count: 0, version: 0 };
}

/** Nearest indexed atom KD value within cutoff, or null when outside / unmapped. */
export function sampleKdValue(
  objectId: string,
  x: number,
  y: number,
  z: number,
): number | null {
  const idx = kdIndexes.get(objectId);
  if (!idx) return null;
  const ix = Math.floor(x / idx.cellSize);
  const iy = Math.floor(y / idx.cellSize);
  const iz = Math.floor(z / idx.cellSize);
  const r2 = idx.cutoff * idx.cutoff;
  let bestD2 = r2;
  let best: IndexedAtom | null = null;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = idx.buckets.get(bucketKey(ix + dx, iy + dy, iz + dz));
        if (!list) continue;
        for (const a of list) {
          const ddx = a.x - x;
          const ddy = a.y - y;
          const ddz = a.z - z;
          const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
          if (d2 <= bestD2) {
            bestD2 = d2;
            best = a;
          }
        }
      }
    }
  }
  if (!best || !best.mapped) return null;
  return best.value;
}

// ---------------------------------------------------------------------------
// MLP theme
// ---------------------------------------------------------------------------

const MLP_PARAMS = {
  fieldKey: PD.Text('', {
    label: 'MLP grid field key',
    description: 'In-memory MLP grid registry key (never serialized into scene JSON)',
  }),
  paletteId: PD.Select<HydrophobicityPaletteId>('lipophilicity', PALETTE_OPTIONS),
  domain: PD.Interval([-20, 20] as [number, number]),
  fallbackColor: PD.Color(HYDROPHOBICITY_FALLBACK_COLOR, {
    label: 'Unmapped color',
    description: 'Neutral grey for vertices outside the MLP grid or an unavailable field',
  }),
};

export type HydrophobicityMlpThemeParams = typeof MLP_PARAMS;
export type HydrophobicityMlpThemeProps = PD.Values<HydrophobicityMlpThemeParams>;

const mlpFactory: ColorTheme.Factory<HydrophobicityMlpThemeParams, 'vertex'> = (_ctx, props) => {
  const field = props.fieldKey ? getMlpGrid(props.fieldKey) : undefined;
  const colorForValue = createHydrophobicityColorFn(props.paletteId, props.domain);
  const fallback = props.fallbackColor ?? HYDROPHOBICITY_FALLBACK_COLOR;

  return {
    factory: mlpFactory,
    props,
    granularity: 'vertex',
    preferSmoothing: false,
    legend: undefined,
    color: (loc: Location): Color => {
      if (!field || !isPositionLocation(loc)) return fallback;
      const p = loc.position;
      const value = sampleMlpField(field, p[0], p[1], p[2]);
      if (!Number.isFinite(value)) return fallback;
      return colorForValue(value);
    },
  };
};

export const hydrophobicityMlpColorThemeProvider: ThemeProvider<
  ColorTheme<HydrophobicityMlpThemeParams, 'vertex'>,
  HydrophobicityMlpThemeParams
> = {
  name: HYDROPHOBICITY_MLP_THEME_NAME,
  label: 'MLP lipophilicity potential',
  category: ColorTheme.Category.Misc,
  factory: mlpFactory,
  getParams: () => MLP_PARAMS,
  defaultValues: PD.getDefaultValues(MLP_PARAMS),
  isApplicable: (ctx: ThemeDataContext) => !!ctx.structure,
};

// ---------------------------------------------------------------------------
// Kyte–Doolittle theme
// ---------------------------------------------------------------------------

const KD_PARAMS = {
  objectId: PD.Text('', { label: 'Target object id' }),
  scaleId: PD.Text(KYTE_DOOLITTLE_SCALE_ID, { label: 'Hydrophobicity scale id' }),
  paletteId: PD.Select<HydrophobicityPaletteId>('blue-red', PALETTE_OPTIONS),
  domain: PD.Interval([-4.5, 4.5] as [number, number]),
  fallbackColor: PD.Color(HYDROPHOBICITY_FALLBACK_COLOR, {
    label: 'Unmapped color',
    description: 'Neutral grey for unmapped residues or positions without a nearby atom',
  }),
};

export type HydrophobicityKdThemeParams = typeof KD_PARAMS;
export type HydrophobicityKdThemeProps = PD.Values<HydrophobicityKdThemeParams>;

const kdFactory: ColorTheme.Factory<HydrophobicityKdThemeParams, 'vertex'> = (_ctx, props) => {
  const colorForValue = createHydrophobicityColorFn(props.paletteId, props.domain);
  const fallback = props.fallbackColor ?? HYDROPHOBICITY_FALLBACK_COLOR;
  const objectId = props.objectId;

  return {
    factory: kdFactory,
    props,
    granularity: 'vertex',
    preferSmoothing: false,
    legend: undefined,
    color: (loc: Location): Color => {
      if (!isPositionLocation(loc)) return fallback;
      const p = loc.position;
      const value = sampleKdValue(objectId, p[0], p[1], p[2]);
      if (value === null) return fallback;
      return colorForValue(value);
    },
  };
};

export const hydrophobicityKdColorThemeProvider: ThemeProvider<
  ColorTheme<HydrophobicityKdThemeParams, 'vertex'>,
  HydrophobicityKdThemeParams
> = {
  name: HYDROPHOBICITY_KD_THEME_NAME,
  label: 'Kyte–Doolittle hydropathy',
  category: ColorTheme.Category.Misc,
  factory: kdFactory,
  getParams: () => KD_PARAMS,
  defaultValues: PD.getDefaultValues(KD_PARAMS),
  isApplicable: (ctx: ThemeDataContext) => !!ctx.structure,
};

type RegistryLike = Pick<ColorTheme.Registry, 'has' | 'add' | 'get' | 'remove'>;

function resolveRegistry(target: RegistryLike | { representation: any }): RegistryLike {
  if (target && typeof (target as RegistryLike).add === 'function' && typeof (target as RegistryLike).has === 'function') {
    return target as RegistryLike;
  }
  const reg = (target as { representation?: any })?.representation?.structure?.themes?.colorThemeRegistry;
  if (!reg) throw new Error('Hydrophobicity color themes require a Mol* colorThemeRegistry');
  return reg as RegistryLike;
}

export function registerHydrophobicityColorThemes(
  target: RegistryLike | { representation: any },
): void {
  const registry = resolveRegistry(target);
  if (!registry.has(hydrophobicityMlpColorThemeProvider)) {
    registry.add(hydrophobicityMlpColorThemeProvider);
  }
  if (!registry.has(hydrophobicityKdColorThemeProvider)) {
    registry.add(hydrophobicityKdColorThemeProvider);
  }
}

export function unregisterHydrophobicityColorThemes(
  target: RegistryLike | { representation: any },
): void {
  const registry = resolveRegistry(target);
  if (registry.has(hydrophobicityMlpColorThemeProvider)) {
    registry.remove(hydrophobicityMlpColorThemeProvider);
  }
  if (registry.has(hydrophobicityKdColorThemeProvider)) {
    registry.remove(hydrophobicityKdColorThemeProvider);
  }
}
