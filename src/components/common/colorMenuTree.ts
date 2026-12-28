import { COLOR_MAP, PYMOL_COLOR_GROUPS, REP_INFO } from '@/domain/constants';
import type { RepKind } from '@/domain/types';
import { ELEMENT_COLORS } from '@/tools/colorThemes';
import { Atom, Layers, Link2, Rainbow, Sparkles, Spline, type LucideIcon } from 'lucide-react';

/**
 * PyMOL's C (color) menu — `mol_color`, `by_elem`, `by_chain`, `by_ss`,
 * `by_rep`, `spectrum`, `color_auto` and `all_colors` in modules/pymol/menu.py
 * — transcribed as a cascade tree. Every entry runs the same commands PyMOL
 * runs, so a menu choice and the equivalent PML line behave identically.
 *
 * Two deliberate MolStudio differences: pLDDT is an extra spectrum entry
 * (AlphaFold), and the `area (molecular)` / `area (solvent)` rows run the
 * `area_molecular` / `area_solvent` color themes that back `util.color_by_area`.
 */
export type ColorMenuNode =
  | { type: 'separator' }
  | {
      type: 'action';
      id: string;
      label: string;
      code?: string;
      hex?: string;
      /** Multi-color chip (PyMOL draws these entries as colored letters). */
      swatches?: string[];
      icon?: LucideIcon;
      hint?: string;
      disabled?: boolean;
      run: () => void;
    }
  | {
      type: 'submenu';
      id: string;
      label: string;
      code?: string;
      hex?: string;
      swatches?: string[];
      icon?: LucideIcon;
      hint?: string;
      title: string;
      children: ColorMenuNode[];
    };

export interface ColorMenuActions {
  /** Command-layer expression for the row being colored. */
  target: string;
  activeReps: RepKind[];
  /** Active atom-level `<rep>_color` overrides on the row, per rep. */
  repColors?: Partial<Record<RepKind, string[]>>;
  plddtAvailable: boolean;
  /** Named color on the whole row (PyMOL `color_deep`). */
  pickColor: (name: string) => void;
  /** Atom-level `<rep>_color` override (PyMOL `set <rep>_color`). */
  pickRepColor: (kind: RepKind, name: string) => void;
  /** Drop the override so the rep follows atom colors (PyMOL `unset`). */
  clearRepColor: (kind: RepKind) => void;
  runScript: (script: string) => void;
}

/** PyMOL 3-digit color codes (all_colors_list) keyed by color name. */
const COLOR_CODES: Record<string, string> = {
  red: '900', tv_red: '922', raspberry: '634', darksalmon: '755', salmon: '955',
  deepsalmon: '944', warmpink: '824', firebrick: '611', ruby: '522', chocolate: '521', brown: '632',
  green: '090', tv_green: '292', chartreuse: '490', splitpea: '570', smudge: '564',
  palegreen: '686', limegreen: '094', lime: '494', limon: '792', forest: '252',
  blue: '009', tv_blue: '339', marine: '049', slate: '449', lightblue: '779',
  skyblue: '247', purpleblue: '409', deepblue: '226', density: '115',
  yellow: '990', tv_yellow: '992', paleyellow: '994', yelloworange: '983', wheat: '976', sand: '653',
  magenta: '909', lightmagenta: '927', hotpink: '904', pink: '968', lightpink: '978',
  dirtyviolet: '644', violet: '949', violetpurple: '525', purple: '707', deeppurple: '515',
  cyan: '099', palecyan: '799', aquamarine: '499', greencyan: '297', teal: '077',
  deepteal: '155', lightteal: '466',
  orange: '950', tv_orange: '951', brightorange: '962', lightorange: '985', olive: '760', deepolive: '551',
  bluewhite: '889',
  white: '999', gray90: '999', gray80: '888', gray70: '777', gray60: '666', gray50: '555',
  gray40: '444', gray30: '333', gray20: '222', gray10: '222', black: '222',
};

const hexOf = (name: string): string => COLOR_MAP[name] ?? '#b8c0cc';

const elemHex = (elem: string): string => ELEMENT_COLORS[elem] ?? '#94a3b8';

/** Element palette chips shown beside the human-readable preset name. */
const HETERO_SWATCHES = ['H', 'N', 'O', 'S'].map(elemHex);

/** The nine named-color ramp groups, each a submenu of coded color items. */
function paletteNodes(apply: (name: string) => void): ColorMenuNode[] {
  return PYMOL_COLOR_GROUPS.map((group) => ({
    type: 'submenu' as const,
    id: `group:${group.id}`,
    label: group.id,
    hex: group.colors[0]?.hex,
    title: group.label,
    children: group.colors.map((color) => ({
      type: 'action' as const,
      id: `${group.id}:${color.name}`,
      label: color.label,
      code: COLOR_CODES[color.name],
      hex: color.hex,
      hint: `${color.label} (${color.name})`,
      run: () => apply(color.name),
    })),
  }));
}

/**
 * PyMOL `util.cba`: element colors on everything but carbon, then the chosen
 * carbon color. `util.cbh` is the mirror image for hydrogens.
 */
function carbonPreset(a: ColorMenuActions, carbon: string): ColorMenuNode {
  const t = a.target;
  return {
    type: 'action',
    id: `cba:${carbon}`,
    label: `${carbon} carbon`,
    swatches: [hexOf(carbon), ...HETERO_SWATCHES],
    hint: `Element colors, ${carbon} carbon`,
    run: () =>
      a.runScript(
        [`color element, (${t}) and (not elem C)`, `color ${carbon}, (${t}) and elem C`].join('\n'),
      ),
  };
}

function hydrogenPreset(a: ColorMenuActions, hydrogen: string): ColorMenuNode {
  const t = a.target;
  return {
    type: 'action',
    id: `cbh:${hydrogen}`,
    label: `${hydrogen} hydrogen`,
    swatches: [elemHex('C'), hexOf(hydrogen), elemHex('N'), elemHex('O'), elemHex('S')],
    hint: `Element colors, ${hydrogen} hydrogen`,
    run: () =>
      a.runScript(
        [`color element, (${t}) and (not elem H)`, `color ${hydrogen}, (${t}) and elem H`].join('\n'),
      ),
  };
}

const CARBON_SETS: { id: string; label: string; colors: string[] }[] = [
  { id: 'set2', label: 'set 2', colors: ['lime', 'deepteal', 'hotpink', 'yelloworange', 'violetpurple', 'gray70', 'marine', 'olive'] },
  { id: 'set3', label: 'set 3', colors: ['smudge', 'teal', 'dirtyviolet', 'wheat', 'deepsalmon', 'lightpink', 'aquamarine', 'paleyellow'] },
  { id: 'set4', label: 'set 4', colors: ['limegreen', 'skyblue', 'warmpink', 'limon', 'violet', 'bluewhite', 'greencyan', 'sand'] },
  { id: 'set5', label: 'set 5', colors: ['forest', 'lightteal', 'darksalmon', 'splitpea', 'raspberry', 'gray50', 'deepblue', 'brown'] },
];

/** `set 1` is inline in PyMOL; sets 2–5 and the hydrogen set are submenus. */
const CARBON_SET_1 = ['tv_green', 'cyan', 'lightmagenta', 'yellow', 'salmon', 'gray90', 'slate', 'orange'];
const HYDROGEN_SET = ['tv_red', 'lightmagenta', 'tv_blue', 'orange', 'olive', 'teal', 'chocolate', 'black'];

function byElement(a: ColorMenuActions): ColorMenuNode {
  const t = a.target;
  return {
    type: 'submenu',
    id: 'by-element',
    label: 'by element',
    icon: Atom,
    title: 'Atoms',
    children: [
      {
        type: 'action',
        id: 'cnc',
        label: 'Non-carbon atoms',
        swatches: HETERO_SWATCHES,
        hint: 'Element colors on non-carbon atoms (carbons keep their color)',
        run: () => a.runScript(`color element, (${t}) and (not elem C)`),
      },
      ...CARBON_SET_1.map((carbon) => carbonPreset(a, carbon)),
      ...CARBON_SETS.map((set) => ({
        type: 'submenu' as const,
        id: `elem:${set.id}`,
        label: set.label,
        title: `Atoms · ${set.label}`,
        children: set.colors.map((carbon) => carbonPreset(a, carbon)),
      })),
      {
        type: 'submenu',
        id: 'elem:set6',
        label: 'set 6/H',
        title: 'Atoms · hydrogens',
        children: HYDROGEN_SET.map((hydrogen) => hydrogenPreset(a, hydrogen)),
      },
    ],
  };
}

function byChain(a: ColorMenuActions): ColorMenuNode {
  const t = a.target;
  return {
    type: 'submenu',
    id: 'by-chain',
    label: 'by chain',
    icon: Link2,
    title: 'By chain',
    children: [
      { type: 'action', id: 'chain-c', label: 'by chain (elem C)', run: () => a.runScript(`color chain, (${t}) and elem C`) },
      { type: 'action', id: 'chain-ca', label: 'by chain (*/CA)', run: () => a.runScript(`color chain, (${t}) and name CA`) },
      { type: 'action', id: 'chain-all', label: 'by chain', run: () => a.runScript(`color chain, ${t}`) },
      { type: 'separator' },
      { type: 'action', id: 'chainbow', label: 'chainbows', hint: 'Rainbow along each chain', run: () => a.runScript(`color spectrum, ${t}`) },
      { type: 'separator' },
      { type: 'action', id: 'segi-c', label: 'by segi (elem C)', run: () => a.runScript(`color segi, (${t}) and elem C`) },
      { type: 'action', id: 'segi', label: 'by segi', run: () => a.runScript(`color segi, ${t}`) },
    ],
  };
}

function bySS(a: ColorMenuActions): ColorMenuNode {
  const t = a.target;
  const combo = (id: string, helix: string, sheet: string, loop: string): ColorMenuNode => ({
    type: 'action',
    id,
    label: `${helix} / ${sheet} / ${loop}`,
    swatches: [hexOf(helix), hexOf(sheet), hexOf(loop)],
    hint: `Helix ${helix}, sheet ${sheet}, loop ${loop}`,
    run: () =>
      a.runScript(
        [
          `color ${helix}, (${t}) and ss H`,
          `color ${sheet}, (${t}) and ss S`,
          `color ${loop}, (${t}) and (not (ss S+H))`,
        ].join('\n'),
      ),
  });
  return {
    type: 'submenu',
    id: 'by-ss',
    label: 'by ss',
    icon: Spline,
    title: 'By secondary structure',
    children: [
      combo('ss-ryg', 'red', 'yellow', 'green'),
      combo('ss-cms', 'cyan', 'magenta', 'salmon'),
      combo('ss-crm', 'cyan', 'red', 'magenta'),
    ],
  };
}

/** PyMOL's by-rep order (menu.py `rep_setting_lists`) for the representations MolStudio draws. */
const REP_MENU_ORDER: RepKind[] = ['lines', 'sticks', 'ribbon', 'cartoon', 'labels', 'dots', 'spheres', 'mesh', 'surface'];
/** Rows PyMOL separates from the group above them. */
const REP_MENU_SEPARATOR_BEFORE: RepKind[] = ['labels', 'dots', 'mesh'];

function byRep(a: ColorMenuActions): ColorMenuNode {
  const nodes: ColorMenuNode[] = [];
  for (const kind of REP_MENU_ORDER) {
    const rep = REP_INFO.find((r) => r.kind === kind);
    if (!rep) continue;
    if (REP_MENU_SEPARATOR_BEFORE.includes(kind)) nodes.push({ type: 'separator' });
    const override = a.repColors?.[kind];
    nodes.push({
      type: 'submenu',
      id: `rep:${kind}`,
      label: kind,
      hint: a.activeReps.includes(kind) ? rep.hint : `${rep.hint} — not shown`,
      // An override silently wins over every `color` command, so the row shows it.
      swatches: override,
      title: rep.label,
      children: [
        ...paletteNodes((name) => a.pickRepColor(kind, name)),
        { type: 'separator' },
        {
          type: 'action',
          id: `rep:${kind}:unset`,
          label: 'unset',
          hint: `Stop overriding ${rep.label.toLowerCase()} colors`,
          run: () => a.clearRepColor(kind),
        },
      ],
    });
  }
  return {
    type: 'submenu',
    id: 'by-rep',
    label: 'by rep',
    icon: Layers,
    title: 'By representation',
    children: nodes,
  };
}

function spectrum(a: ColorMenuActions): ColorMenuNode {
  const t = a.target;
  // Strip previews mirror the ramps in tools/colorThemes.ts (SPECTRUM_STOPS,
  // BFACTOR_STOPS, PLDDT_BINS) so the menu chip matches the 3D result.
  const rainbow = ['#0000ff', '#00ffff', '#00ff00', '#ffff00', '#ff0000'];
  const bfactor = ['#3b82f6', '#22d3ee', '#22c55e', '#facc15', '#ef4444'];
  const plddt = ['#0053d6', '#65b0f6', '#ffdb00', '#ff7d45'];
  return {
    type: 'submenu',
    id: 'spectrum',
    label: 'spectrum',
    icon: Rainbow,
    title: 'Spectrum',
    children: [
      { type: 'action', id: 'sp-c', label: 'rainbow (elem C)', swatches: rainbow, run: () => a.runScript(`color spectrum, (${t}) and elem C`) },
      { type: 'action', id: 'sp-ca', label: 'rainbow (*/CA)', swatches: rainbow, run: () => a.runScript(`color spectrum, (${t}) and name CA`) },
      { type: 'action', id: 'sp-res', label: 'rainbow', swatches: rainbow, hint: 'Blue → red along the sequence', run: () => a.runScript(`color spectrum, ${t}`) },
      { type: 'separator' },
      { type: 'action', id: 'sp-b', label: 'b-factors', swatches: bfactor, run: () => a.runScript(`color bfactor, ${t}`) },
      { type: 'action', id: 'sp-bca', label: 'b-factors (*/CA)', swatches: bfactor, run: () => a.runScript(`color bfactor, (${t}) and name CA`) },
      { type: 'separator' },
      { type: 'action', id: 'sp-area-mol', label: 'area (molecular)', run: () => a.runScript(`color area_molecular, ${t}`) },
      { type: 'action', id: 'sp-area-sol', label: 'area (solvent)', run: () => a.runScript(`color area_solvent, ${t}`) },
      { type: 'separator' },
      {
        type: 'action',
        id: 'sp-plddt',
        label: 'pLDDT',
        swatches: plddt,
        disabled: !a.plddtAvailable,
        hint: a.plddtAvailable ? 'AlphaFold confidence' : 'No pLDDT data in the loaded structure',
        run: () => a.runScript(`color plddt, ${t}`),
      },
    ],
  };
}

function auto(a: ColorMenuActions): ColorMenuNode {
  const t = a.target;
  return {
    type: 'submenu',
    id: 'auto',
    label: 'auto',
    icon: Sparkles,
    title: 'Auto',
    children: [
      { type: 'action', id: 'auto-c', label: 'elem C', run: () => a.runScript(`color auto, (${t}) and elem C`) },
      { type: 'separator' },
      { type: 'action', id: 'auto-all', label: 'all', run: () => a.runScript(`color auto, ${t}`) },
      { type: 'separator' },
      { type: 'action', id: 'auto-objs-c', label: 'by object (elem C)', run: () => a.runScript(`color object, (${t}) and elem C`) },
      { type: 'action', id: 'auto-objs', label: 'by object', run: () => a.runScript(`color object, ${t}`) },
    ],
  };
}

/** Build the full PyMOL C-menu cascade for a row. */
export function buildColorMenu(a: ColorMenuActions): ColorMenuNode[] {
  return [
    byElement(a),
    byChain(a),
    bySS(a),
    byRep(a),
    spectrum(a),
    { type: 'separator' },
    auto(a),
    { type: 'separator' },
    ...paletteNodes(a.pickColor),
  ];
}
