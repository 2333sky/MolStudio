import type { LightingPreset, RepKind } from './types';

export interface ColorSwatch {
  name: string;
  label: string;
  hex: string;
}

/** PyMOL-style named color palette used by both the command layer and UI swatches. */
export const COLOR_PALETTE: ColorSwatch[] = [
  { name: 'white', label: 'White', hex: '#ffffff' },
  { name: 'gray80', label: 'Gray 80', hex: '#cecece' },
  { name: 'gray50', label: 'Gray 50', hex: '#818181' },
  { name: 'black', label: 'Black', hex: '#000000' },
  { name: 'red', label: 'Red', hex: '#ff0000' },
  { name: 'orange', label: 'Orange', hex: '#ff8000' },
  { name: 'yellow', label: 'Yellow', hex: '#ffff00' },
  { name: 'green', label: 'Green', hex: '#00ff00' },
  { name: 'lime', label: 'Lime', hex: '#80ff80' },
  { name: 'cyan', label: 'Cyan', hex: '#00ffff' },
  { name: 'teal', label: 'Teal', hex: '#00bfbf' },
  { name: 'lightblue', label: 'Light Blue', hex: '#bfbfff' },
  { name: 'marine', label: 'Marine', hex: '#0080ff' },
  { name: 'blue', label: 'Blue', hex: '#0000ff' },
  { name: 'slate', label: 'Slate', hex: '#8080ff' },
  { name: 'purple', label: 'Purple', hex: '#bf00bf' },
  { name: 'magenta', label: 'Magenta', hex: '#ff00ff' },
  { name: 'pink', label: 'Pink', hex: '#ffa6d9' },
  { name: 'salmon', label: 'Salmon', hex: '#ff9999' },
  { name: 'wheat', label: 'Wheat', hex: '#fcd1a6' },
  { name: 'brown', label: 'Brown', hex: '#a6522b' },
  { name: 'olive', label: 'Olive', hex: '#c4b200' },
  { name: 'forest', label: 'Forest', hex: '#339933' },
  { name: 'tv_green', label: 'TV Green', hex: '#33ff33' },
  { name: 'hotpink', label: 'Hot Pink', hex: '#ff0080' },
  { name: 'gold', label: 'Gold', hex: '#ffd123' },
];

/**
 * Additional PyMOL built-in color names accepted by the command layer but not
 * shown in the compact UI swatch grid. Values are the 8-bit quantization of
 * PyMOL 3.2's float RGB tuples (same convention as COLOR_PALETTE).
 */
export const EXTRA_COLOR_MAP: Record<string, string> = {
  violet: '#ff80ff',
  chocolate: '#8e391c',
  firebrick: '#b22121',
  raspberry: '#b24d66',
  ruby: '#993333',
  deepteal: '#1a9999',
  palegreen: '#a6e5a6',
  palecyan: '#ccffff',
  lightorange: '#ffcc80',
  yelloworange: '#ffde5e',
  violetpurple: '#8c4099',
  density: '#1a1a99',
  skyblue: '#3380cc',
  silver: '#c0c0c0',
};

export const STICK_RADIUS_LIMITS = { min: 0.02, max: 3 } as const;

/** Clamp a persisted/imported stick radius to the supported range (0.02..3 Å). */
export function clampStickRadius(value: number): number {
  return Math.min(STICK_RADIUS_LIMITS.max, Math.max(STICK_RADIUS_LIMITS.min, value));
}

export const COLOR_MAP: Record<string, string> = {
  ...Object.fromEntries(COLOR_PALETTE.map((c) => [c.name.toLowerCase(), c.hex])),
  ...EXTRA_COLOR_MAP,
};

export interface RepInfo {
  kind: RepKind;
  label: string;
  hint: string;
}

export const REP_INFO: RepInfo[] = [
  { kind: 'cartoon', label: 'Cartoon', hint: 'Secondary-structure cartoon' },
  { kind: 'sticks', label: 'Sticks', hint: 'Atomic bonds as sticks' },
  { kind: 'spheres', label: 'Spheres', hint: 'Atoms as space-filling spheres' },
  { kind: 'surface', label: 'Surface', hint: 'Molecular surface (full-context patch)' },
  { kind: 'lines', label: 'Lines', hint: 'Bond lines' },
];

export const REP_LABEL: Record<RepKind, string> = {
  cartoon: 'Cartoon',
  sticks: 'Sticks',
  spheres: 'Spheres',
  surface: 'Surface',
  lines: 'Lines',
};

export const LIGHTING_PRESETS: { id: LightingPreset; label: string; hint: string }[] = [
  { id: 'classic', label: 'Classic', hint: 'Default Mol* scene lighting' },
  { id: 'flat', label: 'Flat', hint: 'Low-contrast flat illustration style' },
  { id: 'outline', label: 'Outline', hint: 'Silhouette outlines for publication figures' },
  { id: 'soft-shadows', label: 'Soft shadows', hint: 'Soft directional shadows' },
  { id: 'publication', label: 'Publication', hint: 'Balanced high-quality look' },
];

export const LIGHTING_LABEL: Record<LightingPreset, string> = Object.fromEntries(
  LIGHTING_PRESETS.map((p) => [p.id, p.label]),
) as Record<LightingPreset, string>;

export const MOUSE_PRESET_LABEL: Record<'modern' | 'pymol', string> = {
  modern: 'Modern',
  pymol: 'PyMOL Classic',
};

export const APP_VERSION = '0.1.0';

/** Standard amino-acid 3-letter → 1-letter codes (plus common variants). */
export const AA3_TO_1: Record<string, string> = {
  ALA: 'A', ARG: 'R', ASN: 'N', ASP: 'D', CYS: 'C', GLN: 'Q', GLU: 'E',
  GLY: 'G', HIS: 'H', ILE: 'I', LEU: 'L', LYS: 'K', MET: 'M', PHE: 'F',
  PRO: 'P', SER: 'S', THR: 'T', TRP: 'W', TYR: 'Y', VAL: 'V',
  SEC: 'U', PYL: 'O', ASX: 'B', GLX: 'Z', MSE: 'M', HYP: 'P',
  A: 'A', C: 'C', G: 'G', U: 'U', T: 'T', DA: 'A', DC: 'C', DG: 'G', DT: 'T',
};

/** One-letter code for a residue name; 'X' for unknown/non-standard residues. */
export function residueOneLetter(resn: string): string {
  return AA3_TO_1[resn.trim().toUpperCase()] ?? 'X';
}

/** Shared warning for PDB/mmCIF inputs that contain more than one model. */
export const MULTI_MODEL_WARNING =
  'Multi-model file: only the first model is loaded (trajectory support is P2).';
