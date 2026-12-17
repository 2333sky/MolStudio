import type { LightingPreset, RepKind } from './types';

export interface ColorSwatch {
  name: string;
  label: string;
  hex: string;
}

/** PyMOL-style named color palette used by both the command layer and UI swatches. */
export const COLOR_PALETTE: ColorSwatch[] = [
  { name: 'white', label: 'White', hex: '#ffffff' },
  { name: 'gray80', label: 'Gray 80', hex: '#cccccc' },
  { name: 'gray50', label: 'Gray 50', hex: '#808080' },
  { name: 'black', label: 'Black', hex: '#000000' },
  { name: 'red', label: 'Red', hex: '#ff0000' },
  { name: 'orange', label: 'Orange', hex: '#ff8800' },
  { name: 'yellow', label: 'Yellow', hex: '#ffff00' },
  { name: 'green', label: 'Green', hex: '#00ff00' },
  { name: 'lime', label: 'Lime', hex: '#bfff00' },
  { name: 'cyan', label: 'Cyan', hex: '#00ffff' },
  { name: 'teal', label: 'Teal', hex: '#008080' },
  { name: 'lightblue', label: 'Light Blue', hex: '#add8e6' },
  { name: 'marine', label: 'Marine', hex: '#0000ff' },
  { name: 'blue', label: 'Blue', hex: '#0000cc' },
  { name: 'slate', label: 'Slate', hex: '#708090' },
  { name: 'purple', label: 'Purple', hex: '#800080' },
  { name: 'magenta', label: 'Magenta', hex: '#ff00ff' },
  { name: 'pink', label: 'Pink', hex: '#ffc0cb' },
  { name: 'salmon', label: 'Salmon', hex: '#fa8072' },
  { name: 'wheat', label: 'Wheat', hex: '#f5deb3' },
  { name: 'brown', label: 'Brown', hex: '#a52a2a' },
  { name: 'olive', label: 'Olive', hex: '#808000' },
  { name: 'forest', label: 'Forest', hex: '#228b22' },
  { name: 'tv_green', label: 'TV Green', hex: '#00ff00' },
  { name: 'hotpink', label: 'Hot Pink', hex: '#ff69b4' },
  { name: 'gold', label: 'Gold', hex: '#ffd700' },
];

export const COLOR_MAP: Record<string, string> = Object.fromEntries(
  COLOR_PALETTE.map((c) => [c.name.toLowerCase(), c.hex]),
);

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

/** Shared warning for PDB/mmCIF inputs that contain more than one model. */
export const MULTI_MODEL_WARNING =
  'Multi-model file: only the first model is loaded (trajectory support is P2).';
