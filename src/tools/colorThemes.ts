import type { AtomRecord, AtomSelection } from '../domain/atoms';
import { COLOR_MAP } from '../domain/constants';
import { ensureColors, findObject, type DomainState } from '../domain/state';

export const COLOR_THEMES = [
  'chain',
  'element',
  'ss',
  'bfactor',
  'plddt',
  'spectrum',
  'segi',
  'object',
  'auto',
  'area_molecular',
  'area_solvent',
] as const;
export type ColorTheme = (typeof COLOR_THEMES)[number];

/**
 * PyMOL's chain/segment color cycle (`_color_cycle` in modules/pymol/util.py,
 * used by `util.cbc` / `util.color_chains`), in PyMOL's own order.
 */
const CHAIN_CYCLE_NAMES = [
  'carbon', 'cyan', 'lightmagenta', 'yellow', 'salmon', 'hydrogen', 'slate', 'orange',
  'lime', 'deepteal', 'hotpink', 'yelloworange', 'violetpurple', 'gray70', 'marine', 'olive',
  'smudge', 'teal', 'dirtyviolet', 'wheat', 'deepsalmon', 'lightpink', 'aquamarine', 'paleyellow',
  'limegreen', 'skyblue', 'warmpink', 'limon', 'violet', 'bluewhite', 'greencyan', 'sand',
  'forest', 'lightteal', 'darksalmon', 'splitpea', 'raspberry', 'gray50', 'deepblue', 'brown',
];

const CHAIN_PALETTE = CHAIN_CYCLE_NAMES.map((name) => COLOR_MAP[name] ?? '#b8c0cc');

/**
 * PyMOL's default per-element colors (AtomInfoPrimeColors → named colors in
 * layer1/Color.cpp), quantized to 8-bit exactly like PyMOL's own palette.
 * Carbon is PyMOL green, not the Jmol/CPK gray used by many other viewers.
 */
export const ELEMENT_COLORS: Record<string, string> = {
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

/** PyMOL `spectrum` rainbow: blue (N-terminus) → red (C-terminus). */
const SPECTRUM_STOPS = ['#0000ff', '#00ffff', '#00ff00', '#ffff00', '#ff0000'];

/**
 * PyMOL's auto-color cycle (AutoColor[] in layer1/Color.cpp): each object's
 * carbon atoms take the next color, other elements keep their CPK colors.
 */
const AUTO_PALETTE = [
  '#33ff33', '#00ffff', '#ff33cc', '#ffff00', '#ff9999', '#e6e6e6',
  '#8080ff', '#ff8000', '#80ff80', '#1a9999', '#ff0080', '#ffde5e',
  '#8c4099', '#b4b4b4', '#0080ff', '#c4b200', '#8cb266', '#00bfbf',
  '#b28080', '#fcd1a6', '#ff8080', '#ffbfde', '#80ffff', '#ffff80',
  '#00ff80', '#3380cc', '#d93380', '#bfff40', '#ff80ff', '#d9d9ff',
  '#40ffbf', '#b88c4c', '#339933', '#66b2b2', '#ba8c85', '#85bf00',
  '#b24d66', '#818181', '#4040a6', '#a6522b',
];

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
  /** Non-fatal notes (e.g. atoms PyMOL would have refused to color). */
  warnings?: string[];
}

/**
 * van der Waals radii (Å) for the Shrake–Rupley area pass. Values follow the
 * Bondi/Chothia tables Mol* uses (`VdwRadius` in
 * mol-model/structure/model/properties/atomic/measures.js); anything unknown
 * falls back to Mol*'s `DefaultVdwRadius` (1.7 Å, carbon).
 */
const VDW_RADII: Record<string, number> = {
  H: 1.2,
  D: 1.2,
  C: 1.7,
  N: 1.55,
  O: 1.52,
  F: 1.47,
  P: 1.8,
  S: 1.8,
  CL: 1.75,
  SE: 1.9,
  BR: 1.85,
  I: 1.98,
  MG: 1.73,
  CA: 2.31,
  MN: 1.73,
  FE: 1.8,
  CO: 1.92,
  NI: 1.63,
  CU: 1.4,
  ZN: 1.39,
  NA: 2.27,
  K: 2.75,
};
const DEFAULT_VDW_RADIUS = 1.7;

/** Shrake & Rupley's original sampling density (also Mol*'s default). */
const SPHERE_POINT_COUNT = 92;

export function vdwRadiusOf(elem: string): number {
  return VDW_RADII[(elem || '').toUpperCase()] ?? DEFAULT_VDW_RADIUS;
}

/** Golden-section spiral points on the unit sphere (Mol* `generateSpherePoints`). */
function spherePoints(count: number): [number, number, number][] {
  const inc = Math.PI * (3.0 - Math.sqrt(5.0));
  const offset = 2.0 / count;
  const points: [number, number, number][] = [];
  for (let k = 0; k < count; k++) {
    const y = k * offset - 1.0 + offset / 2.0;
    const r = Math.sqrt(Math.max(0, 1.0 - y * y));
    const phi = k * inc;
    points.push([Math.cos(phi) * r, y, Math.sin(phi) * r]);
  }
  return points;
}

/**
 * Per-atom accessible surface area in Å² (Shrake & Rupley, J. Mol. Biol. 79,
 * 351–371, 1973), mirroring Mol*'s `AccessibleSurfaceArea` — golden-section
 * spiral sampling plus the Eisenhaber et al. (1995) occlusion test.
 *
 * Mol*'s own implementation needs a Mol* `Structure` and a task runtime and
 * accumulates area per residue, so it cannot run in the pure domain layer;
 * this version works on plain `AtomRecord`s and reports per-atom areas.
 *
 * `probeRadius` is 1.4 Å for the solvent-accessible surface (PyMOL
 * `dot_solvent=1`) and 0 for the plain molecular/van der Waals surface
 * (PyMOL `dot_solvent=0`).
 */
export function shrakeRupleyAreas(
  atoms: readonly AtomRecord[],
  probeRadius: number,
): Map<string, number> {
  const areas = new Map<string, number>();
  const n = atoms.length;
  if (n === 0) return areas;
  const radius = new Float64Array(n);
  let maxRadius = 0;
  for (let i = 0; i < n; i++) {
    radius[i] = vdwRadiusOf(atoms[i].elem) + probeRadius;
    if (radius[i] > maxRadius) maxRadius = radius[i];
  }
  // A cell as wide as the largest possible contact distance keeps every
  // occluding neighbor inside the 27 surrounding cells.
  const cell = Math.max(1e-3, 2 * maxRadius);
  const grid = new Map<string, number[]>();
  const cellKey = (ix: number, iy: number, iz: number) => `${ix}|${iy}|${iz}`;
  for (let i = 0; i < n; i++) {
    const a = atoms[i];
    const key = cellKey(Math.floor(a.x / cell), Math.floor(a.y / cell), Math.floor(a.z / cell));
    const list = grid.get(key);
    if (list) list.push(i);
    else grid.set(key, [i]);
  }
  const points = spherePoints(SPHERE_POINT_COUNT);
  const scalingConstant = (4.0 * Math.PI) / SPHERE_POINT_COUNT;
  for (let i = 0; i < n; i++) {
    const a = atoms[i];
    const radius1 = radius[i];
    const cx = Math.floor(a.x / cell);
    const cy = Math.floor(a.y / cell);
    const cz = Math.floor(a.z / cell);
    const neighbors: { d2: number; sqRadius: number; dx: number; dy: number; dz: number }[] = [];
    for (let ox = -1; ox <= 1; ox++) {
      for (let oy = -1; oy <= 1; oy++) {
        for (let oz = -1; oz <= 1; oz++) {
          const list = grid.get(cellKey(cx + ox, cy + oy, cz + oz));
          if (!list) continue;
          for (const j of list) {
            if (j === i) continue;
            const b = atoms[j];
            const radius2 = radius[j];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const dz = b.z - a.z;
            const d2 = dx * dx + dy * dy + dz * dz;
            const cutoff = radius1 + radius2;
            if (d2 >= cutoff * cutoff) continue;
            neighbors.push({
              d2,
              sqRadius: (d2 + radius1 * radius1 - radius2 * radius2) / (2 * radius1),
              dx,
              dy,
              dz,
            });
          }
        }
      }
    }
    // Closest occluders first so the sphere-point loop exits early.
    neighbors.sort((p, q) => p.d2 - q.d2);
    let accessible = 0;
    for (const [sx, sy, sz] of points) {
      let occluded = false;
      for (const nb of neighbors) {
        if (sx * nb.dx + sy * nb.dy + sz * nb.dz > nb.sqRadius) {
          occluded = true;
          break;
        }
      }
      if (!occluded) accessible++;
    }
    areas.set(a.key, scalingConstant * accessible * radius1 * radius1);
  }
  return areas;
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

function rampColor(stops: string[], t: number): string {
  const clamped = Math.max(0, Math.min(1, t));
  const scaled = clamped * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(scaled));
  const f = scaled - i;
  const [r1, g1, b1] = hexToRgb(stops[i]);
  const [r2, g2, b2] = hexToRgb(stops[i + 1]);
  return rgbToHex(r1 + (r2 - r1) * f, g1 + (g2 - g1) * f, b1 + (b2 - b1) * f);
}

function bfactorColor(bfactor: number, min: number, max: number): string {
  if (!Number.isFinite(bfactor)) return '#94a3b8';
  const span = max - min;
  const t = span > 1e-9 ? Math.max(0, Math.min(1, (bfactor - min) / span)) : 0.5;
  return rampColor(BFACTOR_STOPS, t);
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

  // chain theme: PyMOL's util.cbc walks get_chains() in file order and hands
  // out the color cycle from the first chain on, so the palette must follow
  // the order the chains appear in the structure, not the alphabet.
  let chainIndex = new Map<string, string>();
  if (theme === 'chain') {
    const present = new Set<string>();
    for (const [objId, keys] of target) {
      const obj = findObject(state, objId);
      if (!obj) continue;
      for (const key of keys) {
        const atom = obj.byKey.get(key);
        if (atom) present.add(atom.chain);
      }
    }
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const obj of state.objects) {
      for (const chain of obj.chains) {
        if (present.has(chain) && !seen.has(chain)) {
          seen.add(chain);
          ordered.push(chain);
        }
      }
    }
    for (const chain of [...present].sort((a, b) => a.localeCompare(b))) {
      if (!seen.has(chain)) {
        seen.add(chain);
        ordered.push(chain);
      }
    }
    chainIndex = new Map(ordered.map((c, i) => [c, CHAIN_PALETTE[i % CHAIN_PALETTE.length]]));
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

  // spectrum theme: rainbow along each chain's residue order (N→C), matching
  // PyMOL's `spectrum count`. Residues are ranked by resSeq within the chain.
  const spectrumRank = new Map<string, number>();
  if (theme === 'spectrum') {
    const byChain = new Map<string, { objId: string; residueKey: string; resSeq: number }[]>();
    for (const [objId, keys] of target) {
      const obj = findObject(state, objId);
      if (!obj) continue;
      const seen = new Set<string>();
      for (const key of keys) {
        const atom = obj.byKey.get(key);
        if (!atom || seen.has(atom.residueKey)) continue;
        seen.add(atom.residueKey);
        const ck = `${objId}|${atom.chain}`;
        const list = byChain.get(ck);
        const entry = { objId, residueKey: atom.residueKey, resSeq: atom.resSeq };
        if (list) list.push(entry);
        else byChain.set(ck, [entry]);
      }
    }
    for (const list of byChain.values()) {
      list.sort((a, b) => a.resSeq - b.resSeq);
      const n = list.length;
      list.forEach((entry, i) => {
        spectrumRank.set(`${entry.objId}|${entry.residueKey}`, n > 1 ? i / (n - 1) : 0);
      });
    }
  }

  // auto theme: each object's carbon takes the next PyMOL auto-color; other
  // elements keep their CPK colors (util.color_objs on elem C).
  const autoCarbon = new Map<string, string>();
  if (theme === 'auto') {
    const objIds = [...target.keys()];
    objIds.forEach((objId, i) => {
      autoCarbon.set(objId, AUTO_PALETTE[i % AUTO_PALETTE.length]);
    });
  }

  // object theme: PyMOL's util.color_objs hands each object in the selection
  // the next color-cycle entry, so every atom of an object shares one color.
  const objectColor = new Map<string, string>();
  if (theme === 'object') {
    [...target.keys()].forEach((objId, i) => {
      objectColor.set(objId, CHAIN_PALETTE[i % CHAIN_PALETTE.length]);
    });
  }

  // segi theme: PyMOL's `spectrum segi, rainbow` enumerates the distinct
  // segment ids and spreads them across the rainbow.
  const segiRank = new Map<string, number>();
  if (theme === 'segi') {
    const segis = new Set<string>();
    for (const [objId, keys] of target) {
      const obj = findObject(state, objId);
      if (!obj) continue;
      for (const key of keys) {
        const atom = obj.byKey.get(key);
        if (atom) segis.add(atom.segi ?? '');
      }
    }
    const sorted = [...segis].sort();
    sorted.forEach((segi, i) => {
      segiRank.set(segi, sorted.length > 1 ? i / (sorted.length - 1) : 0);
    });
  }

  // area themes: PyMOL's `util.color_by_area` builds a temporary object from
  // `byobj <sele> & ! solvent`, computes the area there and transfers the
  // resulting `spectrum b, rainbow` colors back to the selection. Every
  // non-solvent atom of each touched object therefore occludes, even when only
  // a few of them are selected.
  const areaByAtom = new Map<string, number>();
  const warnings: string[] = [];
  let minArea = Infinity;
  let maxArea = -Infinity;
  if (theme === 'area_molecular' || theme === 'area_solvent') {
    const probe = theme === 'area_solvent' ? 1.4 : 0;
    let skippedSolvent = 0;
    for (const objId of target.keys()) {
      const obj = findObject(state, objId);
      if (!obj) continue;
      const occluders = obj.atoms.filter((atom) => !atom.isSolvent);
      const areas = shrakeRupleyAreas(occluders, probe);
      for (const key of target.get(objId) ?? []) {
        const atom = obj.byKey.get(key);
        if (!atom) continue;
        if (atom.isSolvent) {
          skippedSolvent++;
          continue;
        }
        const area = areas.get(key);
        if (area === undefined) continue;
        areaByAtom.set(`${objId}|${key}`, area);
        if (area < minArea) minArea = area;
        if (area > maxArea) maxArea = area;
      }
    }
    if (areaByAtom.size === 0) {
      throw new Error(
        `Color theme '${theme}' needs at least one non-solvent atom in the selection (PyMOL's util.color_by_area fails on solvent).`,
      );
    }
    if (skippedSolvent > 0) {
      warnings.push(
        `Skipped ${skippedSolvent} solvent atom${skippedSolvent === 1 ? '' : 's'}: PyMOL's util.color_by_area refuses selections that contain solvent.`,
      );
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
        case 'spectrum':
          color = rampColor(SPECTRUM_STOPS, spectrumRank.get(`${objId}|${atom.residueKey}`) ?? 0);
          break;
        case 'segi':
          color = rampColor(SPECTRUM_STOPS, segiRank.get(atom.segi ?? '') ?? 0);
          break;
        case 'area_molecular':
        case 'area_solvent': {
          const area = areaByAtom.get(`${objId}|${key}`);
          if (area === undefined) continue;
          const span = maxArea - minArea;
          color = rampColor(
            SPECTRUM_STOPS,
            span > 1e-9 ? Math.max(0, Math.min(1, (area - minArea) / span)) : 0.5,
          );
          break;
        }
        case 'object':
          color = objectColor.get(objId) ?? CHAIN_PALETTE[0];
          break;
        case 'auto':
          color =
            (atom.elem || '').toUpperCase() === 'C'
              ? (autoCarbon.get(objId) ?? AUTO_PALETTE[0])
              : (ELEMENT_COLORS[(atom.elem || '').toUpperCase()] ?? '#94a3b8');
          break;
      }
      entries.push({ objId, key, color: color! });
    }
  }

  let changed = 0;
  for (const { objId, key, color } of entries) {
    const map = ensureColors(state, objId);
    if (map.get(key) !== color) {
      // Re-insert so the newest assignment is last: overpaint layers are
      // applied in map order and later layers win.
      map.delete(key);
      map.set(key, color);
      changed++;
    }
  }
  return {
    changed,
    atoms: entries.length,
    ...(warnings.length ? { warnings } : {}),
  };
}
