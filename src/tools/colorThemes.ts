import type { AtomSelection } from '../domain/atoms';
import { ensureColors, findObject, type DomainState } from '../domain/state';

export const COLOR_THEMES = ['chain', 'element', 'ss', 'bfactor', 'plddt'] as const;
export type ColorTheme = (typeof COLOR_THEMES)[number];

const CHAIN_PALETTE = [
  '#60a5fa',
  '#f472b6',
  '#34d399',
  '#fbbf24',
  '#a78bfa',
  '#fb7185',
  '#22d3ee',
  '#a3e635',
  '#fb923c',
  '#c084fc',
  '#2dd4bf',
  '#facc15',
  '#f87171',
  '#4ade80',
  '#38bdf8',
  '#e879f9',
];

/**
 * PyMOL's default per-element colors (AtomInfoPrimeColors → named colors in
 * layer1/Color.cpp), quantized to 8-bit exactly like PyMOL's own palette.
 * Carbon is PyMOL green, not the Jmol/CPK gray used by many other viewers.
 */
const ELEMENT_COLORS: Record<string, string> = {
  H: '#e6e6e6',
  D: '#e6e6e6',
  C: '#33ff33',
  N: '#3333ff',
  O: '#ff4d4d',
  S: '#e6c640',
  P: '#ff8000',
  F: '#b3ffff',
  CL: '#1ff01f',
  BR: '#a62929',
  I: '#940094',
  FE: '#e06633',
  MG: '#8aff00',
  CA: '#3dff00',
  ZN: '#7d80b0',
  SE: '#ffa100',
  MN: '#9c7ac7',
  NA: '#ab5cf2',
  K: '#8f40d4',
  CU: '#c88033',
};

const BFACTOR_STOPS = ['#3b82f6', '#22d3ee', '#22c55e', '#facc15', '#ef4444'];

const PLDDT_BINS: { min: number; color: string }[] = [
  { min: 90, color: '#0053d6' },
  { min: 70, color: '#65b0f6' },
  { min: 50, color: '#ffdb00' },
  { min: -Infinity, color: '#ff7d45' },
];

export function isColorTheme(name: string): name is ColorTheme {
  return (COLOR_THEMES as readonly string[]).includes(name);
}

export interface ThemeColorResult {
  changed: number;
  atoms: number;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  const part = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, '0');
  return `#${part(r)}${part(g)}${part(b)}`;
}

function bfactorColor(bfactor: number, min: number, max: number): string {
  if (!Number.isFinite(bfactor)) return '#94a3b8';
  const span = max - min;
  const t = span > 1e-9 ? Math.max(0, Math.min(1, (bfactor - min) / span)) : 0.5;
  const scaled = t * (BFACTOR_STOPS.length - 1);
  const i = Math.min(BFACTOR_STOPS.length - 2, Math.floor(scaled));
  const f = scaled - i;
  const [r1, g1, b1] = hexToRgb(BFACTOR_STOPS[i]);
  const [r2, g2, b2] = hexToRgb(BFACTOR_STOPS[i + 1]);
  return rgbToHex(r1 + (r2 - r1) * f, g1 + (g2 - g1) * f, b1 + (b2 - b1) * f);
}

function plddtColor(bfactor: number): string {
  for (const bin of PLDDT_BINS) {
    if (bfactor >= bin.min) return bin.color;
  }
  return '#ff7d45';
}

function ssColor(ss: string | undefined): string {
  const code = (ss ?? '').trim().toUpperCase();
  if (code.startsWith('H')) return '#e11d48';
  if (code.startsWith('E') || code.startsWith('B')) return '#f59e0b';
  return '#94a3b8';
}

/**
 * Apply a deterministic color theme to every atom in `target`.
 * Mutates `state.colors`; throws before mutating when the theme requires data
 * the structures do not carry.
 */
export function applyThemeColors(
  state: DomainState,
  target: AtomSelection,
  theme: ColorTheme,
): ThemeColorResult {
  // Validate data availability before touching the color maps.
  if (theme === 'plddt') {
    for (const objId of target.keys()) {
      const obj = findObject(state, objId);
      if (obj && !obj.hasPlddt) {
        throw new Error(
          `Color theme 'plddt' requires pLDDT confidence data; ${obj.name} has no pLDDT confidence data.`,
        );
      }
    }
  }
  if (theme === 'ss') {
    let hasSs = false;
    for (const [objId, keys] of target) {
      const obj = findObject(state, objId);
      if (!obj) continue;
      for (const key of keys) {
        const atom = obj.byKey.get(key);
        if (atom?.ss) {
          hasSs = true;
          break;
        }
      }
      if (hasSs) break;
    }
    if (!hasSs) {
      throw new Error(
        "Color theme 'ss' is not available: no secondary structure annotation is available for these atoms.",
      );
    }
  }

  const entries: { objId: string; key: string; color: string }[] = [];
  let minB = Infinity;
  let maxB = -Infinity;

  // chain theme: deterministic colors by sorted chain id across the target.
  let chainIndex = new Map<string, string>();
  if (theme === 'chain') {
    const chains = new Set<string>();
    for (const [objId, keys] of target) {
      const obj = findObject(state, objId);
      if (!obj) continue;
      for (const key of keys) {
        const atom = obj.byKey.get(key);
        if (atom) chains.add(atom.chain);
      }
    }
    const sorted = [...chains].sort((a, b) => a.localeCompare(b));
    chainIndex = new Map(sorted.map((c, i) => [c, CHAIN_PALETTE[i % CHAIN_PALETTE.length]]));
  }

  if (theme === 'bfactor') {
    for (const [objId, keys] of target) {
      const obj = findObject(state, objId);
      if (!obj) continue;
      for (const key of keys) {
        const atom = obj.byKey.get(key);
        if (!atom) continue;
        if (Number.isFinite(atom.bfactor)) {
          if (atom.bfactor < minB) minB = atom.bfactor;
          if (atom.bfactor > maxB) maxB = atom.bfactor;
        }
      }
    }
    if (!Number.isFinite(minB)) {
      minB = 0;
      maxB = 0;
    }
  }

  for (const [objId, keys] of target) {
    const obj = findObject(state, objId);
    if (!obj) continue;
    for (const key of keys) {
      const atom = obj.byKey.get(key);
      if (!atom) continue;
      let color: string;
      switch (theme) {
        case 'chain':
          color = chainIndex.get(atom.chain) ?? CHAIN_PALETTE[0];
          break;
        case 'element':
          color = ELEMENT_COLORS[(atom.elem || '').toUpperCase()] ?? '#94a3b8';
          break;
        case 'ss':
          color = ssColor(atom.ss);
          break;
        case 'bfactor':
          color = bfactorColor(atom.bfactor, minB, maxB);
          break;
        case 'plddt':
          color = plddtColor(atom.bfactor);
          break;
      }
      entries.push({ objId, key, color: color! });
    }
  }

  let changed = 0;
  for (const { objId, key, color } of entries) {
    const map = ensureColors(state, objId);
    if (map.get(key) !== color) {
      map.set(key, color);
      changed++;
    }
  }
  return { changed, atoms: entries.length };
}
