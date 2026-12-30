import type { FocusInteractionType, LightingPreset, RepKind } from './types';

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
 * PyMOL's float RGB tuples (layer1/Color.cpp, `(int)(255*f + 0.49999)`).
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

export interface PyMolColorGroup {
  id: string;
  label: string;
  colors: ColorSwatch[];
}

const sw = (name: string, hex: string): ColorSwatch => ({
  name,
  label: name
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .replace(/\bTv\b/g, 'TV'),
  hex,
});

/**
 * The exact color groups of PyMOL's C (color) menu — `all_colors_list` in
 * modules/pymol/menu.py — with the official RGB values from layer1/Color.cpp.
 */
export const PYMOL_COLOR_GROUPS: PyMolColorGroup[] = [
  {
    id: 'reds',
    label: 'Reds',
    colors: [
      sw('red', '#ff0000'),
      sw('tv_red', '#ff3333'),
      sw('raspberry', '#b24d66'),
      sw('darksalmon', '#ba8c85'),
      sw('salmon', '#ff9999'),
      sw('deepsalmon', '#ff8080'),
      sw('warmpink', '#d93380'),
      sw('firebrick', '#b22121'),
      sw('ruby', '#993333'),
      sw('chocolate', '#8e391c'),
      sw('brown', '#a6522b'),
    ],
  },
  {
    id: 'greens',
    label: 'Greens',
    colors: [
      sw('green', '#00ff00'),
      sw('tv_green', '#33ff33'),
      sw('chartreuse', '#80ff00'),
      sw('splitpea', '#85bf00'),
      sw('smudge', '#8cb266'),
      sw('palegreen', '#a6e5a6'),
      sw('limegreen', '#00ff80'),
      sw('lime', '#80ff80'),
      sw('limon', '#bfff40'),
      sw('forest', '#339933'),
    ],
  },
  {
    id: 'blues',
    label: 'Blues',
    colors: [
      sw('blue', '#0000ff'),
      sw('tv_blue', '#4c4cff'),
      sw('marine', '#0080ff'),
      sw('slate', '#8080ff'),
      sw('lightblue', '#bfbfff'),
      sw('skyblue', '#3380cc'),
      sw('purpleblue', '#8000ff'),
      sw('deepblue', '#4040a6'),
      sw('density', '#1a1a99'),
    ],
  },
  {
    id: 'yellows',
    label: 'Yellows',
    colors: [
      sw('yellow', '#ffff00'),
      sw('tv_yellow', '#ffff33'),
      sw('paleyellow', '#ffff80'),
      sw('yelloworange', '#ffde5e'),
      sw('limon', '#bfff40'),
      sw('wheat', '#fcd1a6'),
      sw('sand', '#b88c4c'),
    ],
  },
  {
    id: 'magentas',
    label: 'Magentas',
    colors: [
      sw('magenta', '#ff00ff'),
      sw('lightmagenta', '#ff33cc'),
      sw('hotpink', '#ff0080'),
      sw('pink', '#ffa6d9'),
      sw('lightpink', '#ffbfde'),
      sw('dirtyviolet', '#b28080'),
      sw('violet', '#ff80ff'),
      sw('violetpurple', '#8c4099'),
      sw('purple', '#bf00bf'),
      sw('deeppurple', '#991a99'),
    ],
  },
  {
    id: 'cyans',
    label: 'Cyans',
    colors: [
      sw('cyan', '#00ffff'),
      sw('palecyan', '#ccffff'),
      sw('aquamarine', '#80ffff'),
      sw('greencyan', '#40ffbf'),
      sw('teal', '#00bfbf'),
      sw('deepteal', '#1a9999'),
      sw('lightteal', '#66b2b2'),
    ],
  },
  {
    id: 'oranges',
    label: 'Oranges',
    colors: [
      sw('orange', '#ff8000'),
      sw('tv_orange', '#ff8c26'),
      sw('brightorange', '#ffb233'),
      sw('lightorange', '#ffcc80'),
      sw('yelloworange', '#ffde5e'),
      sw('olive', '#c4b200'),
      sw('deepolive', '#99991a'),
    ],
  },
  {
    id: 'tints',
    label: 'Tints',
    colors: [
      sw('wheat', '#fcd1a6'),
      sw('palegreen', '#a6e5a6'),
      sw('lightblue', '#bfbfff'),
      sw('paleyellow', '#ffff80'),
      sw('lightpink', '#ffbfde'),
      sw('palecyan', '#ccffff'),
      sw('lightorange', '#ffcc80'),
      sw('bluewhite', '#d9d9ff'),
    ],
  },
  {
    id: 'grays',
    label: 'Grays',
    colors: [
      sw('white', '#ffffff'),
      sw('gray90', '#e8e8e8'),
      sw('gray80', '#cecece'),
      sw('gray70', '#b4b4b4'),
      sw('gray60', '#9b9b9b'),
      sw('gray50', '#818181'),
      sw('gray40', '#676767'),
      sw('gray30', '#4d4d4d'),
      sw('gray20', '#343434'),
      sw('gray10', '#1a1a1a'),
      sw('black', '#000000'),
    ],
  },
];

/** Every named color shown in the PyMOL-style C menu (deduplicated). */
export const PYMOL_COLOR_SWATCHES: ColorSwatch[] = [
  ...new Map(PYMOL_COLOR_GROUPS.flatMap((g) => g.colors).map((c) => [c.name, c])).values(),
];

export const STICK_RADIUS_LIMITS = { min: 0.02, max: 3 } as const;

/** PyMOL `stick_radius` default in Å (`layer1/SettingInfo.h:105`, 0.25F). */
export const DEFAULT_STICK_RADIUS = 0.25;

/** Clamp a persisted/imported stick radius to the supported range (0.02..3 Å). */
export function clampStickRadius(value: number): number {
  return Math.min(STICK_RADIUS_LIMITS.max, Math.max(STICK_RADIUS_LIMITS.min, value));
}

export const COLOR_MAP: Record<string, string> = {
  ...Object.fromEntries(COLOR_PALETTE.map((c) => [c.name.toLowerCase(), c.hex])),
  ...EXTRA_COLOR_MAP,
  ...Object.fromEntries(PYMOL_COLOR_SWATCHES.map((c) => [c.name.toLowerCase(), c.hex])),
  gray: '#7f7f7f',
  grey: '#7f7f7f',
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
  { kind: 'ribbon', label: 'Ribbon', hint: 'Polymer backbone ribbon (approximate: backbone cylinders)' },
  { kind: 'labels', label: 'Labels', hint: 'Atom labels (text comes from the label command)' },
  { kind: 'dots', label: 'Dots', hint: 'Atom dots (approximate: one point per atom)' },
  { kind: 'mesh', label: 'Mesh', hint: 'Wireframe molecular surface' },
];

/**
 * PyMOL's per-representation color settings (`by rep` in the C menu). They are
 * atom-level settings: where set, the representation ignores the atom color.
 */
export const REP_COLOR_SETTINGS: Record<RepKind, string> = {
  cartoon: 'cartoon_color',
  sticks: 'stick_color',
  spheres: 'sphere_color',
  surface: 'surface_color',
  lines: 'line_color',
  ribbon: 'ribbon_color',
  labels: 'label_color',
  dots: 'dot_color',
  mesh: 'mesh_color',
};

export const REP_LABEL: Record<RepKind, string> = {
  cartoon: 'Cartoon',
  sticks: 'Sticks',
  spheres: 'Spheres',
  surface: 'Surface',
  lines: 'Lines',
  ribbon: 'Ribbon',
  labels: 'Labels',
  dots: 'Dots',
  mesh: 'Mesh',
};

export const LIGHTING_PRESETS: { id: LightingPreset; label: string; hint: string }[] = [
  { id: 'classic', label: 'Classic', hint: 'Default Mol* scene lighting' },
  { id: 'flat', label: 'Flat (legacy)', hint: 'Low-contrast flat illustration style (MolStudio legacy)' },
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

/** Ordered Mol* non-covalent interaction providers available for click-to-focus. */
export const FOCUS_INTERACTION_TYPES: readonly FocusInteractionType[] = [
  'hydrogen-bonds',
  'hydrophobic',
  'halogen-bonds',
  'ionic',
  'metal-coordination',
  'cation-pi',
  'pi-stacking',
  'weak-hydrogen-bonds',
];

/** Mol* 5.0 built-in defaults (`ContactProviderParams`). */
export const DEFAULT_FOCUS_INTERACTION_TYPES: readonly FocusInteractionType[] = [
  'hydrogen-bonds',
  'halogen-bonds',
  'metal-coordination',
  'cation-pi',
  'pi-stacking',
];

const FOCUS_INTERACTION_TYPE_SET: ReadonlySet<string> = new Set(FOCUS_INTERACTION_TYPES);

/** Maps each Mol* provider key to its `interactionTypeLabel()` display name. */
export const FOCUS_INTERACTION_LABEL: Record<FocusInteractionType, string> = {
  'hydrogen-bonds': 'Hydrogen Bond',
  hydrophobic: 'Hydrophobic Contact',
  'halogen-bonds': 'Halogen Bond',
  ionic: 'Ionic Interaction',
  'metal-coordination': 'Metal Coordination',
  'cation-pi': 'Cation-Pi Interaction',
  'pi-stacking': 'Pi Stacking',
  'weak-hydrogen-bonds': 'Weak Hydrogen Bond',
};

/** Short chemical/cutoff hint shown in the focus interactions selector. */
export const FOCUS_INTERACTION_DETAIL: Record<FocusInteractionType, string> = {
  'hydrogen-bonds': 'D–H···A (≤ 3.5 Å)',
  hydrophobic: 'Non-polar C/F (≤ 4.0 Å)',
  'halogen-bonds': 'C–X···O/N/S (≤ 4.0 Å)',
  ionic: 'Salt bridges (≤ 5.0 Å)',
  'metal-coordination': 'Metal–ligand (≤ 3.0 Å)',
  'cation-pi': 'Cation–aromatic (≤ 6.0 Å)',
  'pi-stacking': 'Aromatic rings (≤ 5.5 Å)',
  'weak-hydrogen-bonds': 'C–H···O/N (≤ 3.5 Å)',
};

/** Deduplicates and orders focus interaction keys in canonical UI order. */
export function normalizeFocusInteractionTypes(input: readonly unknown[]): FocusInteractionType[] {
  const present = new Set<string>();
  for (const item of input) {
    if (typeof item === 'string' && FOCUS_INTERACTION_TYPE_SET.has(item)) {
      present.add(item);
    }
  }
  return FOCUS_INTERACTION_TYPES.filter((key) => present.has(key));
}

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
