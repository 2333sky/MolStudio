import { COLOR_MAP, PYMOL_COLOR_GROUPS, REP_INFO } from '@/domain/constants';
import type { RepKind } from '@/domain/types';

/**
 * A faithful transcription of PyMOL's C (color) menu hierarchy — `mol_color`,
 * `by_elem`, `by_chain`, `by_ss`, `by_rep`, `spectrum`, `color_auto` and
 * `all_colors_generic` in modules/pymol/menu.py — expressed as a cascade tree.
 * Each submenu opens its own level; named-color groups carry PyMOL's 3-digit
 * color codes exactly as the open-source menu renders them.
 */
export type ColorMenuNode =
  | { type: 'separator' }
  | {
      type: 'action';
      id: string;
      label: string;
      code?: string;
      hex?: string;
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
      hint?: string;
      title: string;
      children: ColorMenuNode[];
    };

export interface ColorMenuActions {
  /** Command-layer expression for the row being colored. */
  target: string;
  elements: string[];
  activeReps: RepKind[];
  plddtAvailable: boolean;
  pickColor: (name: string) => void;
  pickTheme: (theme: string) => void;
  pickElementColor: (elem: string, name: string) => void;
  pickRepColor: (kind: RepKind, name: string) => void;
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

/** CPK with a chosen carbon color (PyMOL util.cba): element theme + carbon override. */
function carbonPreset(a: ColorMenuActions, carbon: string, hydrogen?: string): ColorMenuNode {
  const lines = [`color element, ${a.target}`, `color ${carbon}, (${a.target}) and elem C`];
  if (hydrogen) lines.push(`color ${hydrogen}, (${a.target}) and elem H`);
  return {
    type: 'action',
    id: `cba:${carbon}${hydrogen ? `:${hydrogen}` : ''}`,
    label: hydrogen ? `${carbon} / H ${hydrogen}` : carbon,
    hex: hexOf(carbon),
    hint: `CPK with ${carbon} carbon`,
    run: () => a.runScript(lines.join('\n')),
  };
}

const CARBON_SETS: { id: string; label: string; colors: [string, string?][] }[] = [
  { id: 'set1', label: 'set 1', colors: [['tv_green'], ['cyan'], ['lightmagenta'], ['yellow'], ['salmon'], ['gray90'], ['slate'], ['orange']] },
  { id: 'set2', label: 'set 2', colors: [['lime'], ['deepteal'], ['hotpink'], ['yelloworange'], ['violetpurple'], ['gray70'], ['marine'], ['olive']] },
  { id: 'set3', label: 'set 3', colors: [['smudge'], ['teal'], ['dirtyviolet'], ['wheat'], ['deepsalmon'], ['lightpink'], ['aquamarine'], ['paleyellow']] },
  { id: 'set4', label: 'set 4', colors: [['limegreen'], ['skyblue'], ['warmpink'], ['limon'], ['violet'], ['bluewhite'], ['greencyan'], ['sand']] },
  { id: 'set5', label: 'set 5', colors: [['forest'], ['lightteal'], ['darksalmon'], ['splitpea'], ['raspberry'], ['gray50'], ['deepblue'], ['brown']] },
  { id: 'set6', label: 'set 6/H', colors: [['tv_red', 'lightmagenta'], ['tv_red', 'tv_blue'], ['tv_red', 'orange'], ['tv_red', 'olive'], ['tv_red', 'teal'], ['tv_red', 'chocolate'], ['tv_red', 'black']] },
];

function byElement(a: ColorMenuActions): ColorMenuNode {
  const sets: ColorMenuNode[] = CARBON_SETS.slice(1).map((set) => ({
    type: 'submenu',
    id: `elem:${set.id}`,
    label: set.label,
    title: `Atoms · ${set.label}`,
    children: set.colors.map(([c, h]) => carbonPreset(a, c, h)),
  }));
  const custom: ColorMenuNode = {
    type: 'submenu',
    id: 'elem:custom',
    label: 'custom per element…',
    title: 'Color each element',
    children: a.elements.map((elem) => ({
      type: 'submenu',
      id: `elem:custom:${elem}`,
      label: elem,
      hex: hexOf(elem === 'C' ? 'tv_green' : elem.toLowerCase()),
      title: `Element ${elem}`,
      children: PYMOL_COLOR_GROUPS.flatMap((g) => g.colors).map((color) => ({
        type: 'action' as const,
        id: `elem:${elem}:${color.name}`,
        label: color.label,
        code: COLOR_CODES[color.name],
        hex: color.hex,
        run: () => a.pickElementColor(elem, color.name),
      })),
    })),
  };
  return {
    type: 'submenu',
    id: 'by-element',
    label: 'by element',
    title: 'Atoms',
    children: [
      { type: 'action', id: 'cpk', label: 'CPK', hint: 'Default element colors', run: () => a.pickTheme('element') },
      ...CARBON_SETS[0].colors.map(([c]) => carbonPreset(a, c)),
      ...sets,
      { type: 'separator' },
      custom,
    ],
  };
}

function byChain(a: ColorMenuActions): ColorMenuNode {
  const t = a.target;
  return {
    type: 'submenu',
    id: 'by-chain',
    label: 'by chain',
    title: 'By Chain:',
    children: [
      { type: 'action', id: 'chain-c', label: 'chain (elem C)', run: () => a.runScript(`color element, ${t}\ncolor chain, (${t}) and elem C`) },
      { type: 'action', id: 'chain-ca', label: 'chain (*/CA)', run: () => a.runScript(`color element, ${t}\ncolor chain, (${t}) and name CA`) },
      { type: 'action', id: 'chain-all', label: 'chain', run: () => a.pickTheme('chain') },
      { type: 'separator' },
      { type: 'action', id: 'chainbow', label: 'chainbow', hint: 'Rainbow along each chain', run: () => a.pickTheme('spectrum') },
      { type: 'separator' },
      { type: 'action', id: 'segi-c', label: 'by segi (elem C)', run: () => a.runScript(`color chain, (${t}) and elem C`) },
      { type: 'action', id: 'segi', label: 'by segi', run: () => a.pickTheme('chain') },
    ],
  };
}

function bySS(a: ColorMenuActions): ColorMenuNode {
  const t = a.target;
  const combo = (id: string, helix: string, sheet: string, loop: string): ColorMenuNode => ({
    type: 'action',
    id,
    label: `${helix} / ${sheet} / ${loop}`,
    hint: 'Helix / Sheet / Loop',
    hex: hexOf(helix),
    run: () =>
      a.runScript(
        [
          `color ${helix}, (${t}) and ss H`,
          `color ${sheet}, (${t}) and ss S`,
          // PyMOL util.cbss colors loops as `ss L+''` so unassigned coil
          // residues (the common case for PDB files) are included.
          `color ${loop}, (${t}) and ss L+''`,
        ].join('\n'),
      ),
  });
  return {
    type: 'submenu',
    id: 'by-ss',
    label: 'by ss',
    title: 'By Secondary Structure:',
    children: [
      combo('ss-ryg', 'red', 'yellow', 'green'),
      combo('ss-cms', 'cyan', 'magenta', 'salmon'),
      combo('ss-crm', 'cyan', 'red', 'magenta'),
    ],
  };
}

function byRep(a: ColorMenuActions): ColorMenuNode {
  return {
    type: 'submenu',
    id: 'by-rep',
    label: 'by rep',
    title: 'By Representation:',
    children: REP_INFO.map((rep) => ({
      type: 'submenu' as const,
      id: `rep:${rep.kind}`,
      label: rep.kind,
      hint: a.activeReps.includes(rep.kind) ? rep.hint : `${rep.hint} — not shown`,
      title: rep.label,
      children: paletteNodes((name) => a.pickRepColor(rep.kind, name)).flatMap((n) =>
        n.type === 'submenu' ? n.children : [n],
      ),
    })),
  };
}

function spectrum(a: ColorMenuActions): ColorMenuNode {
  const t = a.target;
  return {
    type: 'submenu',
    id: 'spectrum',
    label: 'spectrum',
    title: 'Spectrum:',
    children: [
      { type: 'action', id: 'sp-c', label: 'rainbow (elem C)', run: () => a.runScript(`color spectrum, (${t}) and elem C`) },
      { type: 'action', id: 'sp-ca', label: 'rainbow (*/CA)', run: () => a.runScript(`color spectrum, (${t}) and name CA`) },
      { type: 'action', id: 'sp-res', label: 'rainbow', hint: 'Blue → red along the sequence', run: () => a.pickTheme('spectrum') },
      { type: 'separator' },
      { type: 'action', id: 'sp-b', label: 'b-factors', run: () => a.pickTheme('bfactor') },
      { type: 'action', id: 'sp-bca', label: 'b-factors (*/CA)', run: () => a.runScript(`color bfactor, (${t}) and name CA`) },
      { type: 'separator' },
      {
        type: 'action',
        id: 'sp-plddt',
        label: 'pLDDT',
        disabled: !a.plddtAvailable,
        hint: a.plddtAvailable ? 'AlphaFold confidence' : 'No pLDDT data in the loaded structure',
        run: () => a.pickTheme('plddt'),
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
    title: 'Auto',
    children: [
      { type: 'action', id: 'auto-c', label: 'elem C', run: () => a.runScript(`color auto, (${t}) and elem C`) },
      { type: 'separator' },
      { type: 'action', id: 'auto-all', label: 'all', run: () => a.pickTheme('auto') },
      { type: 'separator' },
      { type: 'action', id: 'auto-objs-c', label: 'color objects (elem C)', run: () => a.runScript(`color auto, (${t}) and elem C`) },
      { type: 'action', id: 'auto-objs', label: 'color objects', run: () => a.pickTheme('auto') },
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