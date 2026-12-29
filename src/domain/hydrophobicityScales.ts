/**
 * Hydrophobicity scales and residue-level property mapping.
 *
 * Primary scale: Kyte & Doolittle, J. Mol. Biol. 157 (1982) 105–132,
 * "A simple method for displaying the hydropathic character of a protein."
 * Values are dimensionless hydropathy indices in the fixed full domain
 * [-4.5, +4.5] (Arg -4.5 is the most hydrophilic, Ile +4.5 the most hydrophobic).
 *
 * This is a residue physicochemical-property visualization — NOT solvent
 * accessibility (SASA) and NOT a free-energy (ΔG) calculation.
 */
import { normalizeResi, residueKeyOf } from './atoms';
import { sha256Hex } from './electrostatics/cacheKey';
import {
  MLP_DOMAIN,
  MLP_SCALE_ID,
  MLP_SCALE_VERSION,
  isHydrogenAtom,
  isMlpMappedResidue,
  mlpFiForAtom,
  mlpMeanFiForResidue,
} from './mlpField';

function mlpAtomFiSafe(resn: string, name: string, elem?: string): number {
  return mlpFiForAtom(resn, name, elem);
}

export { MLP_SCALE_ID, MLP_SCALE_VERSION };

export const KYTE_DOOLITTLE_SCALE_ID = 'kyte-doolittle-1982';
export const KYTE_DOOLITTLE_SCALE_VERSION = '1.0.0';
/** Alias kept explicit for cache-key/version assertions. */
export const HYDROPHOBICITY_SCALE_VERSION = KYTE_DOOLITTLE_SCALE_VERSION;
/** Sentinel value returned for unmapped residues; mapped to explicit neutral grey. */
export const MISSING_HYDROPHOBICITY_VALUE = 0;
/** Neutral grey for unmapped entries — visually distinct from near-white scale midpoint. */
export const UNMAPPED_HYDROPHOBICITY_COLOR = '#b8b8b8';
export const KYTE_DOOLITTLE_DOMAIN: readonly [number, number] = Object.freeze([-4.5, 4.5]);
export const KYTE_DOOLITTLE_UNIT = 'hydropathy index (dimensionless)';

/** Exact Kyte–Doolittle (1982) hydropathy table, single source of truth (20 standard L-amino acids). */
export const KYTE_DOOLITTLE_VALUES: Readonly<Record<string, number>> = Object.freeze({
  ALA: 1.8,
  ARG: -4.5,
  ASN: -3.5,
  ASP: -3.5,
  CYS: 2.5,
  GLN: -3.5,
  GLU: -3.5,
  GLY: -0.4,
  HIS: -3.2,
  ILE: 4.5,
  LEU: 3.8,
  LYS: -3.9,
  MET: 1.9,
  PHE: 2.8,
  PRO: -1.6,
  SER: -0.8,
  THR: -0.7,
  TRP: -0.9,
  TYR: -1.3,
  VAL: 4.2,
});

export interface HydrophobicityScale {
  readonly id: string;
  readonly version: string;
  readonly name: string;
  readonly label: string;
  readonly domain: readonly [number, number];
  readonly unit: string;
  readonly citation: string;
  readonly values: Readonly<Record<string, number>>;
}

export const KYTE_DOOLITTLE_SCALE: HydrophobicityScale = Object.freeze({
  id: KYTE_DOOLITTLE_SCALE_ID,
  version: KYTE_DOOLITTLE_SCALE_VERSION,
  name: 'Kyte–Doolittle',
  label: 'Kyte–Doolittle (1982)',
  domain: KYTE_DOOLITTLE_DOMAIN,
  unit: KYTE_DOOLITTLE_UNIT,
  citation: 'Kyte J, Doolittle RF. J Mol Biol. 1982;157:105–132.',
  values: KYTE_DOOLITTLE_VALUES,
});

export const MLP_SCALE: HydrophobicityScale = Object.freeze({
  id: MLP_SCALE_ID,
  version: MLP_SCALE_VERSION,
  name: 'MLP (lipophilicity potential)',
  label: 'MLP — Fauchère–Pliska lipophilicity',
  domain: MLP_DOMAIN,
  unit: 'MLP potential',
  citation: 'Fauchère JL, Pliska V. Eur J Med Chem. 1983;18:369–375.',
  values: Object.freeze({}),
});

/** Extensible registry of documented scales; additional scales must be added here only. */
export const HYDROPHOBICITY_SCALES: readonly HydrophobicityScale[] = Object.freeze([
  MLP_SCALE,
  KYTE_DOOLITTLE_SCALE,
]);

export type HydrophobicityPaletteId = 'lipophilicity' | 'blue-red' | 'gold-teal';

export interface HydrophobicityPalette {
  readonly id: HydrophobicityPaletteId;
  readonly label: string;
  /** Hydrophilic (negative) endpoint color. */
  readonly negativeColor: string;
  /** Zero / neutral midpoint color (never equal to the unmapped grey). */
  readonly midpointColor: string;
  /** Hydrophobic (positive) endpoint color. */
  readonly positiveColor: string;
  readonly negativeDirectionLabel: string;
  readonly positiveDirectionLabel: string;
}

export const HYDROPHOBICITY_PALETTES: readonly HydrophobicityPalette[] = Object.freeze([
  Object.freeze({
    id: 'lipophilicity',
    label: 'Lipophilicity (teal → white → gold)',
    negativeColor: '#008b8b',
    midpointColor: '#ffffff',
    positiveColor: '#b8860b',
    negativeDirectionLabel: 'Teal = lipophobic (−)',
    positiveDirectionLabel: 'Gold = lipophilic (+)',
  }),
  Object.freeze({
    id: 'blue-red',
    label: 'Blue–White–Red (hydrophilic → hydrophobic)',
    negativeColor: '#2b6cb0',
    midpointColor: '#f7f7f7',
    positiveColor: '#c0392b',
    negativeDirectionLabel: 'Blue = hydrophilic (−)',
    positiveDirectionLabel: 'Red = hydrophobic (+)',
  }),
  Object.freeze({
    id: 'gold-teal',
    label: 'Teal–Ivory–Gold (hydrophilic → hydrophobic)',
    negativeColor: '#0f766e',
    midpointColor: '#f7f7f7',
    positiveColor: '#9c6b10',
    negativeDirectionLabel: 'Teal = hydrophilic (−)',
    positiveDirectionLabel: 'Gold = hydrophobic (+)',
  }),
]);

export const DEFAULT_HYDROPHOBICITY_SCALE_ID = MLP_SCALE_ID;
export const DEFAULT_HYDROPHOBICITY_PALETTE: HydrophobicityPaletteId = 'lipophilicity';
export const DEFAULT_HYDROPHOBICITY_RANGE: [number, number] = [-20, 20];

export function defaultPaletteForScale(scaleId: string): HydrophobicityPaletteId {
  return scaleId === KYTE_DOOLITTLE_SCALE_ID ? 'blue-red' : 'lipophilicity';
}

export function defaultRangeForScale(scaleId: string): [number, number] {
  const s = HYDROPHOBICITY_SCALES.find((sc) => sc.id === scaleId);
  return s ? [s.domain[0], s.domain[1]] : [...DEFAULT_HYDROPHOBICITY_RANGE];
}

export function isMlpScaleId(scaleId: string): boolean {
  return scaleId === MLP_SCALE_ID;
}

export const UNMAPPED_LEGEND_LABEL = 'Unmapped / outside grid (neutral grey)';
export const UNMAPPED_LEGEND_NOTE = 'Unmapped residues / outside grid: neutral grey';
export const INTERPRETATION_TEXT = 'Positive = hydrophobic · Negative = hydrophilic';

export function getHydrophobicityScale(scaleId: string = KYTE_DOOLITTLE_SCALE_ID): HydrophobicityScale {
  const scale = HYDROPHOBICITY_SCALES.find((s) => s.id === scaleId);
  if (!scale) throw new Error(`Unknown hydrophobicity scale '${scaleId}'.`);
  return scale;
}

export function getHydrophobicityPalette(
  paletteId: HydrophobicityPaletteId = DEFAULT_HYDROPHOBICITY_PALETTE,
): HydrophobicityPalette {
  const palette = HYDROPHOBICITY_PALETTES.find((p) => p.id === paletteId);
  if (!palette) throw new Error(`Unknown hydrophobicity palette '${paletteId}'.`);
  return palette;
}

export function normalizeHydrophobicityRange(range: readonly number[]): [number, number] {
  if (!Array.isArray(range) || range.length !== 2) {
    throw new Error('Hydrophobicity range must be [min, max].');
  }
  const min = Number(range[0]);
  const max = Number(range[1]);
  if (!Number.isFinite(min) || !Number.isFinite(max) || min >= max) {
    throw new Error('Hydrophobicity range requires finite values with min < max.');
  }
  return [min, max];
}

function normalizeCompId(resn: string): string {
  return String(resn ?? '').trim().toUpperCase();
}

export function isMappedHydrophobicityResidue(
  resn: string,
  scaleId: string = KYTE_DOOLITTLE_SCALE_ID,
): boolean {
  if (isMlpScaleId(scaleId)) return isMlpMappedResidue(resn);
  const scale = getHydrophobicityScale(scaleId);
  return scale.values[normalizeCompId(resn)] !== undefined;
}

/**
 * Value by residue comp_id (case-insensitive). For Kyte–Doolittle unmapped
 * residues return MISSING_HYDROPHOBICITY_VALUE (0) and are colored neutral grey;
 * for MLP returns the mean non-zero atom f_i of a known residue.
 */
export function hydrophobicityValueForResidue(
  resn: string,
  scaleId: string = KYTE_DOOLITTLE_SCALE_ID,
): number {
  if (isMlpScaleId(scaleId)) return mlpMeanFiForResidue(resn);
  const scale = getHydrophobicityScale(scaleId);
  const value = scale.values[normalizeCompId(resn)];
  return value !== undefined ? value : MISSING_HYDROPHOBICITY_VALUE;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, '');
  const n = parseInt(clean, 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

function lerpHex(a: string, b: string, t: number): string {
  const ca = hexToRgb(a);
  const cb = hexToRgb(b);
  const u = Math.max(0, Math.min(1, t));
  const channel = (i: number) => Math.round(ca[i]! + (cb[i]! - ca[i]!) * u);
  return `#${[channel(0), channel(1), channel(2)]
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('')}`;
}

/**
 * Piecewise diverging map with hydropathy 0 anchored to the palette midpoint color.
 * Negative segment spans [min, 0] (min → negativeColor), positive segment [0, max]
 * (midpointColor → max). Values are clamped to the displayed range.
 */
export function hydrophobicityColorForValue(
  value: number,
  paletteId: HydrophobicityPaletteId = DEFAULT_HYDROPHOBICITY_PALETTE,
  range: readonly number[] = DEFAULT_HYDROPHOBICITY_RANGE,
): string {
  if (!Number.isFinite(value)) throw new Error('Hydrophobicity color requires a finite value.');
  const [min, max] = normalizeHydrophobicityRange(range);
  const palette = getHydrophobicityPalette(paletteId);
  const v = Math.max(min, Math.min(max, value));
  if (v <= 0) {
    const t = 0 - min !== 0 ? (v - min) / (0 - min) : 1;
    return lerpHex(palette.negativeColor, palette.midpointColor, t);
  }
  const t = max !== 0 ? v / max : 1;
  return lerpHex(palette.midpointColor, palette.positiveColor, t);
}

/** Unmapped residues always return UNMAPPED_HYDROPHOBICITY_COLOR, never palette(0). */
export function hydrophobicityColorForResidue(
  resn: string,
  paletteId: HydrophobicityPaletteId = DEFAULT_HYDROPHOBICITY_PALETTE,
  range: readonly number[] = DEFAULT_HYDROPHOBICITY_RANGE,
  scaleId: string = KYTE_DOOLITTLE_SCALE_ID,
): string {
  if (!isMappedHydrophobicityResidue(resn, scaleId)) return UNMAPPED_HYDROPHOBICITY_COLOR;
  return hydrophobicityColorForValue(hydrophobicityValueForResidue(resn, scaleId), paletteId, range);
}

/** Exact piecewise CSS colorbar gradient for the legend swatch (no chrome decoration). */
export function hydrophobicityColorbarCss(
  paletteId: HydrophobicityPaletteId = DEFAULT_HYDROPHOBICITY_PALETTE,
  range: readonly number[] = DEFAULT_HYDROPHOBICITY_RANGE,
): string {
  const [min, max] = normalizeHydrophobicityRange(range);
  const palette = getHydrophobicityPalette(paletteId);
  const pivot = Math.max(0, Math.min(100, ((0 - min) / (max - min)) * 100));
  return `linear-gradient(90deg, ${palette.negativeColor} 0%, ${palette.midpointColor} ${pivot.toFixed(2)}%, ${palette.positiveColor} 100%)`;
}

/** Minimal atom shape consumed by composition mapping (satisfied by AtomRecord). */
export interface HydrophobicityAtomInput {
  key: string;
  chain: string;
  resi: string;
  resSeq?: number;
  insCode?: string;
  resn: string;
  name?: string;
  elem?: string;
  isHydrogen?: boolean;
  altloc?: string;
  isSolvent?: boolean;
  x?: number;
  y?: number;
  z?: number;
}

export interface HydrophobicityResidueEntry {
  residueKey: string;
  chain: string;
  resi: string;
  compId: string;
  value: number;
  mapped: boolean;
}

export interface CachedHydrophobicityMap {
  structureFingerprint: string;
  scaleId: string;
  scaleVersion: string;
  cacheKey: string;
  residues: ReadonlyMap<string, HydrophobicityResidueEntry>;
  residueCount: number;
  mappedResidueCount: number;
  unmappedResidueCount: number;
}

/** Canonical residue grouping key: `chain|resi` (resi includes insertion code, e.g. `25A` vs `25`). */
export function hydrophobicityResidueKey(atom: HydrophobicityAtomInput): string {
  const resi = atom.resi || normalizeResi(atom.resSeq ?? 0, atom.insCode ?? '');
  return residueKeyOf(atom.chain, resi);
}

/** Content-derived fingerprint of residue identities + coordinates (+ optional domain revision). */
export function hydrophobicityStructureFingerprint(
  atoms: readonly HydrophobicityAtomInput[],
  revision?: number,
): string {
  const rows = atoms
    .map((a) =>
      [
        hydrophobicityResidueKey(a),
        normalizeCompId(a.resn),
        a.key,
        a.altloc ?? '',
        a.x ?? '',
        a.y ?? '',
        a.z ?? '',
      ].join('\t'),
    )
    .sort();
  return `sha256:${sha256Hex(`${revision ?? 0}\n${rows.join('\n')}`)}`;
}

export function hydrophobicityCompositionCacheKey(
  structureFingerprint: string,
  scaleId: string,
  scaleVersion: string,
): string {
  return `${structureFingerprint}|${scaleId}|${scaleVersion}`;
}

/** Full layer-mapping key: includes palette/range/unmapped color that affect RGB output. */
export function hydrophobicityLayerCacheKey(input: {
  structureFingerprint: string;
  scaleId: string;
  scaleVersion: string;
  paletteId: HydrophobicityPaletteId;
  range: readonly number[];
  unmappedColor?: string;
}): string {
  const [min, max] = normalizeHydrophobicityRange(input.range);
  return `${hydrophobicityCompositionCacheKey(input.structureFingerprint, input.scaleId, input.scaleVersion)}|${input.paletteId}|[${min},${max}]|${input.unmappedColor ?? UNMAPPED_HYDROPHOBICITY_COLOR}`;
}

/**
 * Bounded LRU cache for per-residue KD mappings, keyed by structure fingerprint +
 * scale id + scale version. Palette/range only affect the pure color projection of
 * cached values, never the residue value table.
 */
export class HydrophobicityMapCache {
  private entries = new Map<string, CachedHydrophobicityMap>();
  public hits = 0;
  public misses = 0;

  constructor(private readonly maxEntries = 32) {}

  get size(): number {
    return this.entries.size;
  }

  getOrCompute(
    structureFingerprint: string,
    atoms: readonly HydrophobicityAtomInput[],
    scaleId: string = KYTE_DOOLITTLE_SCALE_ID,
  ): { entry: CachedHydrophobicityMap; cacheHit: boolean } {
    const scale = getHydrophobicityScale(scaleId);
    const key = hydrophobicityCompositionCacheKey(structureFingerprint, scale.id, scale.version);
    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.entries.set(key, existing);
      this.hits += 1;
      return { entry: existing, cacheHit: true };
    }

    const byResidue = new Map<string, HydrophobicityResidueEntry & { comps: Set<string> }>();
    for (const atom of atoms) {
      const rk = hydrophobicityResidueKey(atom);
      const comp = normalizeCompId(atom.resn);
      const group = byResidue.get(rk);
      if (group) {
        group.comps.add(comp);
      } else {
        byResidue.set(rk, {
          residueKey: rk,
          chain: atom.chain,
          resi: atom.resi || normalizeResi(atom.resSeq ?? 0, atom.insCode ?? ''),
          compId: comp,
          value: 0,
          mapped: false,
          comps: new Set([comp]),
        });
      }
    }

    const residues = new Map<string, HydrophobicityResidueEntry>();
    let mappedResidueCount = 0;
    if (isMlpScaleId(scale.id)) {
      const byResidueAtoms = new Map<string, HydrophobicityAtomInput[]>();
      const metaByResidue = new Map<string, { chain: string; resi: string; compId: string }>();
      for (const atom of atoms) {
        const rk = hydrophobicityResidueKey(atom);
        const list = byResidueAtoms.get(rk);
        if (list) list.push(atom);
        else byResidueAtoms.set(rk, [atom]);
        if (!metaByResidue.has(rk)) {
          metaByResidue.set(rk, {
            chain: atom.chain,
            resi: atom.resi || normalizeResi(atom.resSeq ?? 0, atom.insCode ?? ''),
            compId: normalizeCompId(atom.resn),
          });
        }
      }
      for (const [rk, list] of byResidueAtoms) {
        const meta = metaByResidue.get(rk)!;
        const mapped = isMlpMappedResidue(meta.compId);
        const nonH = list.filter((a) => !isHydrogenAtom(a));
        let fiSum = 0;
        for (const a of nonH) {
          fiSum += mlpAtomFiSafe(meta.compId, a.name ?? '', a.elem);
        }
        const value = nonH.length ? fiSum / nonH.length : mlpMeanFiForResidue(meta.compId);
        residues.set(rk, {
          residueKey: rk,
          chain: meta.chain,
          resi: meta.resi,
          compId: meta.compId,
          value: Number.isFinite(value) ? value : 0,
          mapped,
        });
        if (mapped) mappedResidueCount += 1;
      }
    } else {
    for (const [rk, group] of byResidue) {
      // Microheterogeneous residues (mixed comp ids) use the unmapped rule deterministically.
      const compId = group.comps.size === 1 ? group.compId : [...group.comps].sort().join('/');
      const singleComp = group.comps.size === 1 ? group.compId : '';
      const mapped = singleComp !== '' && scale.values[singleComp] !== undefined;
      const entry: HydrophobicityResidueEntry = {
        residueKey: rk,
        chain: group.chain,
        resi: group.resi,
        compId,
        value: mapped ? scale.values[singleComp]! : MISSING_HYDROPHOBICITY_VALUE,
        mapped,
      };
      if (mapped) mappedResidueCount += 1;
      residues.set(rk, entry);
    }
    }

    const entry: CachedHydrophobicityMap = Object.freeze({
      structureFingerprint,
      scaleId: scale.id,
      scaleVersion: scale.version,
      cacheKey: key,
      residues,
      residueCount: residues.size,
      mappedResidueCount,
      unmappedResidueCount: residues.size - mappedResidueCount,
    });
    this.misses += 1;
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return { entry, cacheHit: false };
  }

  clear(): void {
    this.entries.clear();
    this.hits = 0;
    this.misses = 0;
  }
}

export interface HydrophobicityColorGroups {
  map: CachedHydrophobicityMap;
  cacheHit: boolean;
  layerCacheKey: string;
  /** Color hex → atom keys of that color (at most 21 distinct hex colors for KD). */
  groupsByHex: Map<string, string[]>;
  layerColors: string[];
  /** Unmapped residue keys present in the selected atom set. */
  unmappedResidueKeys: string[];
}

/**
 * Pure per-atom color grouping for surface overpaint. Every atom in `atoms` is
 * assigned either its residue's KD palette hex or the explicit unmapped grey, so
 * no underlying PyMOL color leaks through the surface. Group by hex bounds the
 * number of overpaint layers to at most 21 for Kyte–Doolittle.
 */
export function computeHydrophobicityColorGroups(
  atoms: readonly HydrophobicityAtomInput[],
  options: {
    structureFingerprint: string;
    scaleId?: string;
    paletteId?: HydrophobicityPaletteId;
    range?: readonly number[];
    cache: HydrophobicityMapCache;
    restrictKeys?: ReadonlySet<string>;
  },
): HydrophobicityColorGroups {
  const scale = getHydrophobicityScale(options.scaleId ?? KYTE_DOOLITTLE_SCALE_ID);
  const paletteId = options.paletteId ?? DEFAULT_HYDROPHOBICITY_PALETTE;
  const range = normalizeHydrophobicityRange(options.range ?? DEFAULT_HYDROPHOBICITY_RANGE);
  const { entry, cacheHit } = options.cache.getOrCompute(options.structureFingerprint, atoms, scale.id);
  const restrict = options.restrictKeys ?? null;
  const groupsByHex = new Map<string, string[]>();
  const unmappedResidueKeys = new Set<string>();

  for (const atom of atoms) {
    if (restrict && !restrict.has(atom.key) && !restrict.has(stripKeySuffix(atom.key))) continue;
    const rk = hydrophobicityResidueKey(atom);
    const res = entry.residues.get(rk);
    const hex = res?.mapped
      ? hydrophobicityColorForValue(res.value, paletteId, range)
      : UNMAPPED_HYDROPHOBICITY_COLOR;
    if (!res?.mapped) unmappedResidueKeys.add(rk);
    const list = groupsByHex.get(hex);
    if (list) list.push(atom.key);
    else groupsByHex.set(hex, [atom.key]);
  }

  const layerColors = [...groupsByHex.keys()].sort();
  return {
    map: entry,
    cacheHit,
    layerCacheKey: hydrophobicityLayerCacheKey({
      structureFingerprint: options.structureFingerprint,
      scaleId: scale.id,
      scaleVersion: scale.version,
      paletteId,
      range,
    }),
    groupsByHex,
    layerColors,
    unmappedResidueKeys: [...unmappedResidueKeys].sort(),
  };
}

function stripKeySuffix(key: string): string {
  return key.replace(/#\d+$/, '');
}

export interface HydrophobicitySurfaceRequest {
  scaleId?: string;
  paletteId?: HydrophobicityPaletteId;
  range?: readonly number[];
  target?: 'all' | 'selection';
  /** Compute scope: 'independent' (default, one layer per object) or explicit 'combined'. */
  mode?: 'independent' | 'combined';
  /** Explicit target object ids (defaults to visible objects for 'all' or selection for 'selection'). */
  objectIds?: string[];
  /** Layer ids superseded by this request (removed atomically in the same undo entry). */
  replaceLayerIds?: string[];
  surfaceType?: 'molecular-surface' | 'gaussian-surface';
  probeRadius?: number;
  opacity?: number;
  showLegend?: boolean;
  /** Optional byte budget override for MLP grid allocation (mainly for tests/guardrails). */
  maxGridBytes?: number;
  /** Optional MLP grid spacing override (Å; default 1 Å, never silently coarsened). */
  spacing?: number;
  /** Optional MLP kernel cutoff radius (Å; default 5 Å). */
  maxDistance?: number;
  /** Optional MLP grid bounding-box margin (Å; default 10 Å). */
  gridMargin?: number;
}

/** Normalized viewer-port options after the session resolves target object ids. */
export interface HydrophobicitySurfaceOptions {
  objectIds: string[];
  scaleId: string;
  paletteId: HydrophobicityPaletteId;
  range: [number, number];
}

export interface HydrophobicityObjectSurfaceStats {
  objectId: string;
  structureFingerprint: string;
  cacheKey: string;
  cacheHit: boolean;
  surfaceRepPresent: boolean;
  smoothColors: string;
  residueCount: number;
  mappedResidueCount: number;
  unmappedResidueCount: number;
  colorLayerCount: number;
  layerColors: string[];
  overpaintRef: string | null;
}

export interface HydrophobicitySurfaceStatus {
  active: boolean;
  applied: boolean;
  scaleId: string;
  scaleVersion: string;
  paletteId: HydrophobicityPaletteId;
  range: [number, number];
  objectIds: string[];
  residueCount: number;
  mappedResidueCount: number;
  unmappedResidueCount: number;
  objects: HydrophobicityObjectSurfaceStats[];
  cache: { size: number; hits: number; misses: number };
}

export function idleHydrophobicityStatus(): HydrophobicitySurfaceStatus {
  const scale = getHydrophobicityScale(DEFAULT_HYDROPHOBICITY_SCALE_ID);
  return {
    active: false,
    applied: false,
    scaleId: scale.id,
    scaleVersion: scale.version,
    paletteId: DEFAULT_HYDROPHOBICITY_PALETTE,
    range: [...DEFAULT_HYDROPHOBICITY_RANGE],
    objectIds: [],
    residueCount: 0,
    mappedResidueCount: 0,
    unmappedResidueCount: 0,
    objects: [],
    cache: { size: 0, hits: 0, misses: 0 },
  };
}
