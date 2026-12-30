/**
 * Exact palette tables and colour math from PyMOL commit
 * 3250e7a3029ed734023c2c01890b0ca76f5579f6:
 * - palette_dict: modules/pymol/constants_palette.py (insertion order preserved
 *   because Shortcut prefix resolution depends on it; upstream quirk values
 *   817 in red_white_yellow / red_yellow are kept verbatim).
 * - palette_colors_dict: modules/pymol/viewing.py:39-50.
 * - s/r/c/w/o palette colour ramps: layer1/Color.cpp:878-1006 and 1091-1186.
 * - Shortcut abbreviation/prefix algorithm: modules/pymol/shortcut.py:66-130.
 * - coloursys hls/hsv conversions: CPython stdlib colorsys.py.
 */

export const SPECTRUM_USAGE =
  'spectrum [expression [, palette [, selection [, minimum [, maximum [, byres ]]]]]]';

export type PalettePrefix = 'o' | 's' | 'r' | 'c' | 'w';

export type PaletteSpec = readonly [prefix: PalettePrefix, digits: number, first: number, last: number];

export const PALETTE_DICT: Record<string, PaletteSpec> = {
  rainbow_cycle: ['o', 3, 0, 999],
  rainbow_cycle_rev: ['o', 3, 999, 0],
  rainbow: ['o', 3, 107, 893],
  rainbow_rev: ['o', 3, 893, 107],
  rainbow2: ['s', 3, 167, 833],
  rainbow2_rev: ['s', 3, 833, 167],

  gcbmry: ['r', 3, 166, 999],
  yrmbcg: ['r', 3, 999, 166],

  cbmr: ['r', 3, 166, 833],
  rmbc: ['r', 3, 833, 166],

  green_yellow_red: ['s', 3, 500, 833],
  red_yellow_green: ['s', 3, 833, 500],

  yellow_white_blue: ['w', 3, 0, 83],
  blue_white_yellow: ['w', 3, 83, 0],

  blue_white_red: ['w', 3, 83, 167],
  red_white_blue: ['w', 3, 167, 83],

  red_white_green: ['w', 3, 167, 250],
  green_white_red: ['w', 3, 250, 167],

  green_white_magenta: ['w', 3, 250, 333],
  magenta_white_green: ['w', 3, 333, 250],

  magenta_white_cyan: ['w', 3, 333, 417],
  cyan_white_magenta: ['w', 3, 417, 333],

  cyan_white_yellow: ['w', 3, 417, 500],
  yellow_cyan_white: ['w', 3, 500, 417],

  yellow_white_green: ['w', 3, 500, 583],
  green_white_yellow: ['w', 3, 583, 500],

  green_white_blue: ['w', 3, 583, 667],
  blue_white_green: ['w', 3, 667, 583],

  blue_white_magenta: ['w', 3, 667, 750],
  magenta_white_blue: ['w', 3, 750, 667],

  magenta_white_yellow: ['w', 3, 750, 833],
  yellow_white_magenta: ['w', 3, 833, 750],

  yellow_white_red: ['w', 3, 833, 917],
  red_white_yellow: ['w', 3, 817, 833],

  red_white_cyan: ['w', 3, 916, 999],
  cyan_white_red: ['w', 3, 999, 916],

  yellow_blue: ['c', 3, 0, 83],
  blue_yellow: ['c', 3, 83, 0],

  blue_red: ['c', 3, 83, 167],
  red_blue: ['c', 3, 167, 83],

  red_green: ['c', 3, 167, 250],
  green_red: ['c', 3, 250, 167],

  green_magenta: ['c', 3, 250, 333],
  magenta_green: ['c', 3, 333, 250],

  magenta_cyan: ['c', 3, 333, 417],
  cyan_magenta: ['c', 3, 417, 333],

  cyan_yellow: ['c', 3, 417, 500],
  yellow_cyan: ['c', 3, 500, 417],

  yellow_green: ['c', 3, 500, 583],
  green_yellow: ['c', 3, 583, 500],

  green_blue: ['c', 3, 583, 667],
  blue_green: ['c', 3, 667, 583],

  blue_magenta: ['c', 3, 667, 750],
  magenta_blue: ['c', 3, 750, 667],

  magenta_yellow: ['c', 3, 750, 833],
  yellow_magenta: ['c', 3, 833, 750],

  yellow_red: ['c', 3, 833, 917],
  red_yellow: ['c', 3, 817, 833],

  red_cyan: ['c', 3, 916, 999],
  cyan_red: ['c', 3, 999, 916],
};

export const PALETTE_COLORS_DICT: Record<string, string> = {
  rainbow_cycle: 'magenta blue cyan green yellow orange red magenta',
  rainbow_cycle_rev: 'magenta red orange yellow green cyan blue magenta',
  rainbow: 'blue cyan green yellow orange red',
  rainbow_rev: 'red orange yellow green cyan blue',
  rainbow2: 'blue cyan green yellow orange red',
  rainbow2_rev: 'red orange yellow green cyan blue',
  gcbmry: 'green cyan blue magenta red yellow',
  yrmbcg: 'yellow red magenta blue cyan green',
  cbmr: 'cyan blue magenta red',
  rmbc: 'red magenta blue cyan',
};

function makeAbbreviation(s: string, groupLength: number): string {
  const groups = s.split('_');
  for (let i = 0; i < groups.length - 1; i++) groups[i] = groups[i].slice(0, groupLength);
  return groups.join('_');
}

function buildPaletteShortcut(): Map<string, string | 0> {
  const shortcut = new Map<string, string | 0>();
  const abbreviationDict = new Map<string, string[]>();
  const setPrefix = (sub: string, keyword: string) => {
    shortcut.set(sub, shortcut.has(sub) ? 0 : keyword);
  };
  for (const keyword of Object.keys(PALETTE_DICT)) {
    for (let i = 1; i < keyword.length; i++) setPrefix(keyword.slice(0, i), keyword);
    if (!keyword.includes('_')) continue;
    for (const n of [1, 2]) {
      const abbreviation = makeAbbreviation(keyword, n);
      if (keyword === abbreviation) continue;
      const list = abbreviationDict.get(abbreviation);
      if (list) list.push(keyword);
      else abbreviationDict.set(abbreviation, [keyword]);
      const underscore = abbreviation.indexOf('_');
      for (let i = underscore + 1; i < abbreviation.length; i++) {
        setPrefix(abbreviation.slice(0, i), keyword);
      }
    }
  }
  for (const [abbreviation, keywords] of abbreviationDict) {
    if (keywords.length === 1) shortcut.set(abbreviation, keywords[0]);
  }
  for (const keyword of Object.keys(PALETTE_DICT)) shortcut.set(keyword, keyword);
  return shortcut;
}

const PALETTE_SHORTCUT = buildPaletteShortcut();

/** Equivalent to Python `palette_sc.shortcut.get(palette)` truthiness check. */
export function lookupSpectrumPalette(palette: string): string | undefined {
  const hit = PALETTE_SHORTCUT.get(palette);
  return typeof hit === 'string' ? hit : undefined;
}

export function spectrumAnyColorNames(palette: string): string[] {
  let colors = palette;
  if (!colors.includes(' ')) {
    colors = PALETTE_COLORS_DICT[colors] ?? colors.replace(/_/g, ' ');
  }
  return colors.split(/\s+/).filter((part) => part.length > 0);
}

type Rgb = readonly [number, number, number];

const SPECTRUM_S: readonly Rgb[] = [
  [1.0, 0.0, 1.0],
  [0.5, 0.0, 1.0],
  [0.0, 0.0, 1.0],
  [0.0, 0.5, 1.0],
  [0.0, 1.0, 1.0],
  [0.0, 1.0, 0.5],
  [0.0, 1.0, 0.0],
  [0.5, 1.0, 0.0],
  [1.0, 1.0, 0.0],
  [1.0, 0.5, 0.0],
  [1.0, 0.0, 0.0],
  [1.0, 0.0, 0.5],
  [1.0, 0.0, 1.0],
];

const SPECTRUM_R: readonly Rgb[] = [
  [1.0, 1.0, 0.0],
  [0.5, 1.0, 0.0],
  [0.0, 1.0, 0.0],
  [0.0, 1.0, 0.5],
  [0.0, 1.0, 1.0],
  [0.0, 0.5, 1.0],
  [0.0, 0.0, 1.0],
  [0.5, 0.0, 1.0],
  [1.0, 0.0, 1.0],
  [1.0, 0.0, 0.5],
  [1.0, 0.0, 0.0],
  [1.0, 0.5, 0.0],
  [1.0, 1.0, 0.0],
];

const SPECTRUM_C: readonly Rgb[] = [
  [1.0, 1.0, 0.0],
  [0.0, 0.0, 1.0],
  [1.0, 0.0, 0.0],
  [0.0, 1.0, 0.0],
  [1.0, 0.0, 1.0],
  [0.0, 1.0, 1.0],
  [1.0, 1.0, 0.0],
  [0.0, 1.0, 0.0],
  [0.0, 0.0, 1.0],
  [1.0, 0.0, 1.0],
  [1.0, 1.0, 0.0],
  [1.0, 0.0, 0.0],
  [0.0, 1.0, 1.0],
];

const SPECTRUM_W: readonly Rgb[] = [
  [1.0, 1.0, 0.0],
  [1.0, 1.0, 1.0],
  [0.0, 0.0, 1.0],
  [1.0, 1.0, 1.0],
  [1.0, 0.0, 0.0],
  [1.0, 1.0, 1.0],
  [0.0, 1.0, 0.0],
  [1.0, 1.0, 1.0],
  [1.0, 0.0, 1.0],
  [1.0, 1.0, 1.0],
  [0.0, 1.0, 1.0],
  [1.0, 1.0, 1.0],
  [1.0, 1.0, 0.0],
  [1.0, 1.0, 1.0],
  [0.0, 1.0, 0.0],
  [1.0, 1.0, 1.0],
  [0.0, 0.0, 1.0],
  [1.0, 1.0, 1.0],
  [1.0, 0.0, 1.0],
  [1.0, 1.0, 1.0],
  [1.0, 1.0, 0.0],
  [1.0, 1.0, 1.0],
  [1.0, 0.0, 0.0],
  [1.0, 1.0, 1.0],
  [0.0, 1.0, 1.0],
];

const SPECTRUM_O: readonly Rgb[] = [
  [1.0, 0.0, 1.0],
  [0.8, 0.0, 1.0],
  [0.5, 0.0, 1.0],
  [0.0, 0.0, 1.0],
  [0.0, 0.0, 1.0],
  [0.0, 0.2, 1.0],
  [0.0, 0.5, 1.0],
  [0.0, 0.8, 1.0],
  [0.0, 1.0, 1.0],
  [0.0, 1.0, 0.8],
  [0.0, 1.0, 0.5],
  [0.0, 1.0, 0.2],
  [0.0, 1.0, 0.0],
  [0.2, 1.0, 0.0],
  [0.5, 1.0, 0.0],
  [0.8, 1.0, 0.0],
  [1.0, 1.0, 0.0],
  [1.0, 0.9, 0.0],
  [1.0, 0.75, 0.0],
  [1.0, 0.6, 0.0],
  [1.0, 0.5, 0.0],
  [1.0, 0.4, 0.0],
  [1.0, 0.3, 0.0],
  [1.0, 0.2, 0.0],
  [1.0, 0.0, 0.0],
  [1.0, 0.0, 0.0],
  [1.0, 0.0, 0.5],
  [1.0, 0.0, 0.8],
  [1.0, 0.0, 1.0],
];

/** Float RGB for named palette entry `<prefix><index>` per Color.cpp:1091-1186. */
export function paletteColorRgb(prefix: PalettePrefix, index: number): Rgb {
  const table =
    prefix === 's'
      ? SPECTRUM_S
      : prefix === 'r'
        ? SPECTRUM_R
        : prefix === 'c'
          ? SPECTRUM_C
          : prefix === 'w'
            ? SPECTRUM_W
            : SPECTRUM_O;
  const div =
    prefix === 'w'
      ? 41.666666667
      : prefix === 'o'
        ? 35.7143
        : 83.333333333;
  const a = Math.min(999, Math.max(0, index));
  const rawSet = Math.trunc(a / div);
  const set1 = Math.min(table.length - 2, Math.max(0, rawSet));
  const f = 1 - (a - set1 * div) / div;
  const c0 = table[set1];
  const c1 = table[set1 + 1];
  return [
    f * c0[0] + (1 - f) * c1[0],
    f * c0[1] + (1 - f) * c1[1],
    f * c0[2] + (1 - f) * c1[2],
  ];
}

export function rgbToHls(r: number, g: number, b: number): Rgb {
  const maxc = Math.max(r, g, b);
  const minc = Math.min(r, g, b);
  const sumc = maxc + minc;
  const rangec = maxc - minc;
  const l = sumc / 2;
  if (minc === maxc) return [0, l, 0];
  const s = l <= 0.5 ? rangec / sumc : rangec / (2 - maxc - minc);
  const rc = (maxc - r) / rangec;
  const gc = (maxc - g) / rangec;
  const bc = (maxc - b) / rangec;
  let h: number;
  if (r === maxc) h = bc - gc;
  else if (g === maxc) h = 2 + rc - bc;
  else h = 4 + gc - rc;
  const hueScaled = h / 6;
  const hueRem = hueScaled % 1;
  h = hueRem < 0 ? hueRem + 1 : hueRem;
  return [h, l, s];
}

function hueToRgb(m1: number, m2: number, hue: number): number {
  let h = hue % 1;
  if (h < 0) h += 1;
  if (h < 1 / 6) return m1 + (m2 - m1) * h * 6;
  if (h < 0.5) return m2;
  if (h < 2 / 3) return m1 + (m2 - m1) * (2 / 3 - h) * 6;
  return m1;
}

export function hlsToRgb(h: number, l: number, s: number): Rgb {
  if (s === 0) return [l, l, l];
  const m2 = l <= 0.5 ? l * (1 + s) : l + s - l * s;
  const m1 = 2 * l - m2;
  return [
    hueToRgb(m1, m2, h + 1 / 3),
    hueToRgb(m1, m2, h),
    hueToRgb(m1, m2, h - 1 / 3),
  ];
}

export function rgbToHsv(r: number, g: number, b: number): Rgb {
  const maxc = Math.max(r, g, b);
  const minc = Math.min(r, g, b);
  const rangec = maxc - minc;
  const v = maxc;
  if (minc === maxc) return [0, 0, v];
  const s = rangec / maxc;
  const rc = (maxc - r) / rangec;
  const gc = (maxc - g) / rangec;
  const bc = (maxc - b) / rangec;
  let h: number;
  if (r === maxc) h = bc - gc;
  else if (g === maxc) h = 2 + rc - bc;
  else h = 4 + gc - rc;
  const hueScaled = h / 6;
  const hueRem = hueScaled % 1;
  h = hueRem < 0 ? hueRem + 1 : hueRem;
  return [h, s, v];
}

export function hsvToRgb(h: number, s: number, v: number): Rgb {
  if (s === 0) return [v, v, v];
  const scaled = h * 6;
  const i0 = Math.trunc(scaled);
  const f = scaled - i0;
  const i = ((i0 % 6) + 6) % 6;
  const p = v * (1 - s);
  const q = v * (1 - s * f);
  const t = v * (1 - s * (1 - f));
  switch (i) {
    case 0:
      return [v, t, p];
    case 1:
      return [q, v, p];
    case 2:
      return [p, v, t];
    case 3:
      return [p, q, v];
    case 4:
      return [t, p, v];
    default:
      return [v, p, q];
  }
}

export const SPECTRUM_INTERPOLATIONS = ['hls', 'hsv', 'rgb'] as const;
export type SpectrumInterpolation = (typeof SPECTRUM_INTERPOLATIONS)[number];

export function spectrumInterpolator(name: string): {
  fromRgb: (c: Rgb) => Rgb;
  toRgb: (c: Rgb) => Rgb;
} {
  if (name === 'rgb') return { fromRgb: (c) => c, toRgb: (c) => c };
  if (name === 'hls') {
    return {
      fromRgb: (c) => rgbToHls(c[0], c[1], c[2]),
      toRgb: (c) => hlsToRgb(c[0], c[1], c[2]),
    };
  }
  if (name === 'hsv') {
    return {
      fromRgb: (c) => rgbToHsv(c[0], c[1], c[2]),
      toRgb: (c) => hsvToRgb(c[0], c[1], c[2]),
    };
  }
  throw new Error(
    `spectrum: interpolation must be one of ['hls', 'hsv', 'rgb'] (got '${name}').`,
  );
}
