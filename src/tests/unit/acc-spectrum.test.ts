import { describe, expect, it } from 'vitest';
import {
  PALETTE_COLORS_DICT,
  PALETTE_DICT,
  SPECTRUM_INTERPOLATIONS,
  SPECTRUM_USAGE,
  lookupSpectrumPalette,
  paletteColorRgb,
  spectrumAnyColorNames,
  spectrumInterpolator,
} from '@/domain/spectrumPalettes';
import type { DomainState } from '@/domain/state';
import { StudioSession } from '@/stores/session';
import { COMMAND_REGISTRY } from '@/commands/registry';
import { SPECTRUM_SUPPORTED_EXPRESSIONS } from '@/commands/handlers/spectrum';

function ATOM(
  serial: number,
  name: string,
  resn: string,
  chain: string,
  resi: number,
  x: number,
  b: number,
  q: number,
): string {
  const line = Array<string>(80).fill(' ');
  const put = (start: number, value: string) => {
    for (let i = 0; i < value.length; i++) line[start + i] = value[i]!;
  };
  put(0, resn === 'LIG' ? 'HETATM' : 'ATOM  ');
  put(6, String(serial).padStart(5));
  put(12, name.padEnd(4));
  put(17, resn.padStart(3));
  put(21, chain);
  put(22, String(resi).padStart(4));
  put(30, x.toFixed(3).padStart(8));
  put(38, '0.000'.padStart(8));
  put(46, '0.000'.padStart(8));
  put(54, q.toFixed(2).padStart(6));
  put(60, b.toFixed(2).padStart(6));
  put(76, (name[0] === 'C' || name[0] === 'O' || name[0] === 'N' ? name[0] : 'C').padStart(2));
  return line.join('');
}

const M1_PDB = [
  'HEADER    SPECTRUM M1',
  ATOM(1, 'N', 'ALA', 'A', 1, 0.0, 10, 1.0),
  ATOM(2, 'CA', 'ALA', 'A', 1, 1.5, 20, 0.5),
  ATOM(3, 'CB', 'ALA', 'A', 1, 2.0, 30, 0.25),
  ATOM(4, 'N', 'GLY', 'A', 2, 3.5, 40, 1.0),
  ATOM(5, 'CA', 'GLY', 'A', 2, 4.5, 50, 0.75),
  ATOM(6, 'C1', 'LIG', 'B', 5, 6.5, 60, 1.0),
  ATOM(7, 'O1', 'LIG', 'B', 5, 7.2, 70, 0.8),
  'END',
].join('\n');

const M2_PDB = [
  'HEADER    SPECTRUM M2',
  ATOM(101, 'N', 'ALA', 'A', 3, 10.0, 15, 1.0),
  ATOM(102, 'CA', 'ALA', 'A', 3, 11.5, 25, 1.0),
  'END',
].join('\n');

const M1_KEYS = [
  'A:1:ALA:N',
  'A:1:ALA:CA',
  'A:1:ALA:CB',
  'A:2:GLY:N',
  'A:2:GLY:CA',
  'B:5:LIG:C1',
  'B:5:LIG:O1',
] as const;

const M2_KEYS = ['A:3:ALA:N', 'A:3:ALA:CA'] as const;

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

function hexAt(session: StudioSession, objId: string, key: string): string | undefined {
  return domainOf(session).colors.get(objId)?.get(key);
}

async function makeSession(twoObjects = true): Promise<StudioSession> {
  const session = new StudioSession();
  await session.openPdbText(M1_PDB, 'm1');
  if (twoObjects) await session.openPdbText(M2_PDB, 'm2');
  return session;
}

// Ground-truth hex values computed offline from Color.cpp tables + PyMOL C/Python formulas.
const TRUTH_COUNT_BLUE_RED = [
  '#0101fe', '#1e00e1', '#3f00c0', '#5e00a1', '#80007f', '#9e0061', '#c0003f', '#de0021', '#fd0002',
];

const TRUTH_B_BWR_MIN0_MAX100 = ['#2f2fff', '#6666ff', '#9797ff', '#ceceff', '#ffffff'];

const TRUTH_RGB_RED_BLUE = ['#ff0000', '#d4002a', '#aa0055', '#7f007f', '#5500aa', '#2a00d4', '#0000ff'];
const TRUTH_HLS_RED_BLUE = ['#ff0000', '#ffaa00', '#a9ff00', '#00ff00', '#00ffaa', '#00a9ff', '#0000ff'];
const TRUTH_HSV_RED_BLUE = ['#ff0000', '#ffaa00', '#aaff00', '#00ff00', '#00ffa9', '#00a9ff', '#0000ff'];

describe('spectrum palettes, shortcut and interpolation tables', () => {
  it('matches palette_dict (60 keys, upstream quirks preserved) and palette_colors_dict', () => {
    expect(Object.keys(PALETTE_DICT)).toHaveLength(60);
    expect(PALETTE_DICT.rainbow).toEqual(['o', 3, 107, 893]);
    expect(PALETTE_DICT.blue_red).toEqual(['c', 3, 83, 167]);
    // Upstream quirk values kept verbatim (constants_palette.py).
    expect(PALETTE_DICT.red_white_yellow).toEqual(['w', 3, 817, 833]);
    expect(PALETTE_DICT.red_yellow).toEqual(['c', 3, 817, 833]);
    expect(PALETTE_COLORS_DICT.gcbmry).toBe('green cyan blue magenta red yellow');
    expect(SPECTRUM_USAGE).toBe(
      'spectrum [expression [, palette [, selection [, minimum [, maximum [, byres ]]]]]]',
    );
  });

  it('replicates PyMOL Shortcut abbreviation resolution and ambiguity rejection', () => {
    const expected: Record<string, string | undefined> = {
      b_w_r: 'blue_white_red',
      r_w_b: 'red_white_blue',
      gcbmry: 'gcbmry',
      gc: 'gcbmry',
      gcb: 'gcbmry',
      r_cyc: 'rainbow_cycle',
      ra_cy_: 'rainbow_cycle_rev',
      rainbow2_: 'rainbow2_rev',
      b_r: 'blue_red',
      re_bl: 'red_blue',
      y_b: 'yellow_blue',
      yr: 'yrmbcg',
      yrm: 'yrmbcg',
      rmb: 'rmbc',
      c_m: 'cyan_magenta',
      m_w_c: 'magenta_white_cyan',
      // Ambiguous prefixes map to 0 in PyMOL Shortcut → falsy → undefined here.
      b_w: undefined,
      r_w: undefined,
      blue_w: undefined,
      bl_w: undefined,
      red_w: undefined,
      y_w: undefined,
      rainbow: 'rainbow',
      // Not a shortcut at all.
      w_b_r: undefined,
      not_a_palette: undefined,
    };
    for (const [input, hit] of Object.entries(expected)) {
      expect(lookupSpectrumPalette(input), `shortcut ${input}`).toBe(hit);
    }
  });

  it('expands spectrumany color lists exactly like viewing.py:1999-2002', () => {
    expect(spectrumAnyColorNames('gcbmry')).toEqual(['green', 'cyan', 'blue', 'magenta', 'red', 'yellow']);
    expect(spectrumAnyColorNames('cbmr')).toEqual(['cyan', 'blue', 'magenta', 'red']);
    expect(spectrumAnyColorNames('red_blue')).toEqual(['red', 'blue']);
    expect(spectrumAnyColorNames('red_white_blue')).toEqual(['red', 'white', 'blue']);
    // Literal space present → underscore is NOT converted to space (viewing.py:1999).
    expect(spectrumAnyColorNames('red_blue white')).toEqual(['red_blue', 'white']);
    expect(spectrumAnyColorNames('red  blue\twhite')).toEqual(['red', 'blue', 'white']);
  });

  it('provides s/r/c/w/o ramp RGB values and hls/hsv/rgb interpolators', () => {
    for (const prefix of ['s', 'r', 'c', 'w', 'o'] as const) {
      for (const idx of [0, 107, 500, 999, -10, 2000]) {
        const rgb = paletteColorRgb(prefix, idx);
        expect(rgb).toHaveLength(3);
        for (const ch of rgb) {
          expect(ch).toBeGreaterThanOrEqual(0);
          expect(ch).toBeLessThanOrEqual(1);
        }
      }
    }
    expect(SPECTRUM_INTERPOLATIONS).toEqual(['hls', 'hsv', 'rgb']);
    const sample: [number, number, number] = [0.2, 0.4, 0.7];
    for (const mode of ['hls', 'hsv', 'rgb'] as const) {
      const { fromRgb, toRgb } = spectrumInterpolator(mode);
      const back = toRgb(fromRgb(sample));
      for (let i = 0; i < 3; i++) expect(back[i]!).toBeCloseTo(sample[i]!, 10);
    }
    expect(() => spectrumInterpolator('cmyk')).toThrow(/interpolation must be one of/);
  });

  it('registers spectrum in the command registry and catalog with matching syntax', () => {
    const spec = COMMAND_REGISTRY.get('spectrum');
    expect(spec).toBeDefined();
    expect(spec?.usage).toBe(SPECTRUM_USAGE);
    expect(spec?.compatibility).toBe('approximate');
    expect(SPECTRUM_SUPPORTED_EXPRESSIONS).toContain('b');
    expect(SPECTRUM_SUPPORTED_EXPRESSIONS).not.toContain('pc');
    expect(SPECTRUM_SUPPORTED_EXPRESSIONS).not.toContain('fc');
  });
});

describe('discrete spectrum path (Executive.cpp:4795-4985, ObjectMolecule.cpp:9735-9783)', () => {
  it('spectrum count with default/auto range matches exact Color.cpp discrete hex values', async () => {
    const session = await makeSession(true);
    const res = await session.executeCommand('spectrum count, blue_red');
    expect(res.status).toBe('ok');
    expect(res.message).toContain('range (1 to 9)');

    const allKeys = [...M1_KEYS.map((k) => ['m1', k] as const), ...M2_KEYS.map((k) => ['m2', k] as const)];
    allKeys.forEach(([objId, key], i) => {
      expect(hexAt(session, objId, key), `${objId} ${key}`).toBe(TRUTH_COUNT_BLUE_RED[i]);
    });

    // Idempotent rerun yields noop (no color writes changed).
    const again = await session.executeCommand('spectrum count, blue_red');
    expect(again.status).toBe('noop');
  });

  it('uses explicit minimum/maximum and spectrumany-style strict numeric checks', async () => {
    const session = await makeSession(false);
    // Omitting either minimum or maximum triggers full data auto-range (viewing.py:2139-2141).
    const res = await session.executeCommand('spectrum b, blue_white_red, all, 0, 100');
    expect(res.status).toBe('ok');
    expect(res.message).toContain('range (0 to 100)');
    M1_KEYS.slice(0, 5).forEach((key, i) => {
      expect(hexAt(session, 'm1', key)).toBe(TRUTH_B_BWR_MIN0_MAX100[i]);
    });

    // maximum < minimum also falls back to data range (Executive.cpp:4932).
    await session.executeCommand('color white, all');
    const inv = await session.executeCommand('spectrum b, blue_red, chain A and resi 1 and name N, 80, 10');
    expect(inv.status).toBe('ok');
    // Single atom selected with max < min → auto min=max=10 → range=1 → c=0.
    expect(hexAt(session, 'm1', 'A:1:ALA:N')).toBe('#0101fe');

    // range === 0 → range = 1 → c = 0 (first palette color).
    await session.executeCommand('spectrum b, blue_red, chain A and resi 1 and name CA, 20, 20');
    // Explicit min=max=20 → range=1, value 20 → c=0; also tests single-point range.
    expect(hexAt(session, 'm1', 'A:1:ALA:CA')).toBe('#0101fe');
  });

  it('enumerates string properties in first-seen order globally across objects', async () => {
    const session = await makeSession(true);
    // Chains in order: m1 A (x5), m1 B (x2), m2 A (x2). First-seen codes: A→0, B→1.
    const res = await session.executeCommand('spectrum chain, rainbow');
    expect(res.status).toBe('ok');
    expect(hexAt(session, 'm1', 'A:1:ALA:N')).toBe('#0100ff');
    expect(hexAt(session, 'm1', 'A:2:GLY:CA')).toBe('#0100ff');
    expect(hexAt(session, 'm1', 'B:5:LIG:C1')).toBe('#ff0000');
    expect(hexAt(session, 'm1', 'B:5:LIG:O1')).toBe('#ff0000');
    expect(hexAt(session, 'm2', 'A:3:ALA:N')).toBe('#0100ff');
  });

  it('maps resi→resv and index to per-object 1-based atom position', async () => {
    const session = await makeSession(true);
    const idxRes = await session.executeCommand('spectrum index, blue_red');
    expect(idxRes.status).toBe('ok');
    // index values: m1 → 1..7, m2 → 1..2. Auto min=1 max=7 → m2 atoms share m1's index-1 and index-2 colors.
    expect(hexAt(session, 'm2', 'A:3:ALA:N')).toBe(hexAt(session, 'm1', 'A:1:ALA:N'));
    expect(hexAt(session, 'm2', 'A:3:ALA:CA')).toBe(hexAt(session, 'm1', 'A:1:ALA:CA'));
    // Sanity: count gave different colors for m2 N vs m1 N.
    expect(hexAt(session, 'm2', 'A:3:ALA:N')).not.toBe(TRUTH_COUNT_BLUE_RED[7]);

    const resiRes = await session.executeCommand('spectrum resi, blue_red');
    expect(resiRes.status).toBe('ok');
    // resi values: 1,1,1,2,2,5,5 on m1 and 3,3 on m2 → resSeq used (1,2,3,5 min1 max5).
    expect(hexAt(session, 'm1', 'A:1:ALA:N')).toBe(hexAt(session, 'm1', 'A:1:ALA:CB'));
    expect(hexAt(session, 'm2', 'A:3:ALA:N')).toBe(hexAt(session, 'm2', 'A:3:ALA:CA'));
  });

  it('byres paints unselected same-residue neighbors while op->i3 only advances on selected atoms', async () => {
    const session = await makeSession(false);
    // Only CA atoms of residues 1 and 2 are selected (2 atoms); byres paints all 5 atoms of those residues.
    const res = await session.executeCommand('spectrum b, blue_red, chain A and resi 1-2 and name CA, byres=1');
    expect(res.status).toBe('ok');
    expect(res.message).toContain('byres=1');
    // Selected values [20, 50] → min 20, max 50 → c0 = 0, c1 = int(0.49999 + 84*1/30) = 3.
    // Ground truth for idx 0 is #0101fe; idx 3 of blue_red on 2 atoms is max clamp (nColor-2) → compute below.
    expect(hexAt(session, 'm1', 'A:1:ALA:N')).toBe('#0101fe');
    expect(hexAt(session, 'm1', 'A:1:ALA:CA')).toBe('#0101fe');
    expect(hexAt(session, 'm1', 'A:1:ALA:CB')).toBe('#0101fe');
    expect(hexAt(session, 'm1', 'A:2:GLY:N')).toBe('#fd0002');
    expect(hexAt(session, 'm1', 'A:2:GLY:CA')).toBe('#fd0002');
    // Unselected chain B residue must remain untouched.
    expect(hexAt(session, 'm1', 'B:5:LIG:C1')).toBeUndefined();
    expect(hexAt(session, 'm1', 'B:5:LIG:O1')).toBeUndefined();
  });

  it('byres resets lastAtom per object (ai0 = nullptr per OMOP_Spectrum call)', async () => {
    // Build two objects where object 1 ends with residue X and object 2 starts with same chain/resi.
    const s = new StudioSession();
    const pdbA = ['ATOM      1  CA  ALA A   1       0.000   0.000   0.000  1.00 20.00           C', 'END'].join('\n');
    await s.openPdbText(pdbA, 'obj1');
    await s.openPdbText(pdbA, 'obj2');
    const res = await s.executeCommand('spectrum count, blue_red, all, byres=1');
    expect(res.status).toBe('ok');
    // If lastAtom leaked across objects, obj2's atom would be skipped and left uncolored.
    expect(hexAt(s, 'obj1', 'A:1:ALA:CA')).toBeDefined();
    expect(hexAt(s, 'obj2', 'A:1:ALA:CA')).toBeDefined();
  });

  it('discrete path ignores interpolation (even invalid values) like viewing.py dispatch', async () => {
    const session = await makeSession(false);
    const res = await session.executeCommand('spectrum count, blue_red, all, , , 0, interpolation=bogus');
    expect(res.status).toBe('ok');
    const truth7 = ['#0101fe', '#2a00d5', '#5500aa', '#80007f', '#aa0055', '#d5002a', '#fd0002'];
    M1_KEYS.forEach((key, i) => {
      expect(hexAt(session, 'm1', key)).toBe(truth7[i]);
    });
  });

  it('writes only the atom color layer (state.colors), preserving repColors and objectColors', async () => {
    const session = await makeSession(false);
    const domain = domainOf(session);
    const repMap = new Map<string, string>([['A:1:ALA:CA', '#123456']]);
    domain.repColors.set('m1', new Map([['cartoon', repMap]]));
    domain.objectColors.set('m1', '#abcdef');

    await session.executeCommand('spectrum count, rainbow');
    const after = domainOf(session);
    expect(after.repColors.get('m1')?.get('cartoon')?.get('A:1:ALA:CA')).toBe('#123456');
    expect(after.objectColors.get('m1')).toBe('#abcdef');
    expect(after.colors.get('m1')?.size).toBe(7);
  });

  it('returns noop on empty selection and errors loudly on pc/fc and unknown expressions', async () => {
    const session = await makeSession(false);
    const empty = await session.executeCommand('spectrum b, rainbow, resi 9999');
    expect(empty.status).toBe('noop');
    expect(domainOf(session).colors.size).toBe(0);

    const before = JSON.stringify([...domainOf(session).colors.entries()]);
    for (const expr of ['pc', 'partial_charge', 'fc', 'formal_charge', 'bogusprop', 'b*2']) {
      const out = await session.executeCommand(`spectrum ${expr}, rainbow`);
      expect(out.status, expr).toBe('error');
      if (expr === 'pc' || expr === 'partial_charge') expect(out.message).toMatch(/partial_charge/);
      if (expr === 'fc' || expr === 'formal_charge') expect(out.message).toMatch(/formal_charge/);
      if (expr === 'b*2') expect(out.message).toMatch(/Unknown expression/);
    }
    expect(JSON.stringify([...domainOf(session).colors.entries()])).toBe(before);

    const badMin = await session.executeCommand('spectrum b, rainbow, all, abc');
    expect(badMin.status).toBe('error');
    const tooMany = await session.executeCommand('spectrum b, rainbow, all, 1, 2, 0, 1, rgb, extra');
    expect(tooMany.status).toBe('error');
  });
});

describe('continuous spectrumany path (viewing.py:1978-2063)', () => {
  it('interpolates rgb, hls and hsv palettes with int(0xFF*v) truncation', async () => {
    for (const [mode, truth] of [
      ['rgb', TRUTH_RGB_RED_BLUE],
      ['hls', TRUTH_HLS_RED_BLUE],
      ['hsv', TRUTH_HSV_RED_BLUE],
    ] as const) {
      const session = await makeSession(false);
      const res = await session.executeCommand(
        `spectrum b, '#ff0000 #0000ff', all, 10, 70, interpolation=${mode}`,
      );
      expect(res.status).toBe('ok');
      M1_KEYS.forEach((key, i) => {
        expect(hexAt(session, 'm1', key), `${mode} ${key}`).toBe(truth[i]);
      });
    }
  });

  it('splits underscore palettes into colors when palette shortcut misses', async () => {
    const session = await makeSession(false);
    // '#ff0000_#0000ff' is not a palette_dict shortcut → spectrumany with '_' replaced by space.
    const res = await session.executeCommand("spectrum b, '#ff0000_#0000ff', all, 10, 70");
    expect(res.status).toBe('ok');
    M1_KEYS.forEach((key, i) => {
      expect(hexAt(session, 'm1', key)).toBe(TRUTH_RGB_RED_BLUE[i]);
    });

    // Contrast: 'red_blue' IS an exact palette_dict key, so it takes the discrete C path.
    await session.executeCommand('color white, all');
    const discrete = await session.executeCommand('spectrum b, red_blue, all, 10, 70');
    expect(discrete.status).toBe('ok');
    expect(hexAt(session, 'm1', M1_KEYS[0]!)).not.toBe(TRUTH_RGB_RED_BLUE[0]);
  });

  it('uses 0-based count in spectrumany and sorted(set) enumeration for non-numeric strings', async () => {
    const session = await makeSession(false);
    // m1 has 7 atoms → spectrumany count e_list = 0..6; with min=0 max=6, k=3 is midpoint.
    const countRes = await session.executeCommand("spectrum count, '#ff0000 #0000ff', all, 0, 6");
    expect(countRes.status).toBe('ok');
    expect(hexAt(session, 'm1', M1_KEYS[0]!)).toBe('#ff0000');
    // k = 3 of 0..6 → v = 3/6 = 0.5 → 0.5*255 = 127.5 → int = 127 (0x7f).
    expect(hexAt(session, 'm1', M1_KEYS[3]!)).toBe('#7f007f');
    expect(hexAt(session, 'm1', M1_KEYS[6]!)).toBe('#0000ff');

    const enumRes = await session.executeCommand("spectrum resn, '#ff0000 #0000ff'");
    expect(enumRes.status).toBe('ok');
    // sorted(set(resn)) = ['ALA', 'GLY', 'LIG'] → codes 0, 1, 2; min 0 max 2.
    expect(hexAt(session, 'm1', 'A:1:ALA:N')).toBe('#ff0000');
    expect(hexAt(session, 'm1', 'A:1:ALA:CA')).toBe('#ff0000');
    expect(hexAt(session, 'm1', 'A:2:GLY:N')).toBe('#7f007f');
    expect(hexAt(session, 'm1', 'B:5:LIG:C1')).toBe('#0000ff');
    expect(hexAt(session, 'm1', 'B:5:LIG:O1')).toBe('#0000ff');
  });

  it('defaults minimum and maximum independently and handles val_range == 0 with first color', async () => {
    const session = await makeSession(false);
    // Only minimum given: min = 20, max = data max = 70. Values 10 and 20 clamp to 0 → red.
    const minOnly = await session.executeCommand("spectrum b, '#ff0000 #0000ff', all, 20");
    expect(minOnly.status).toBe('ok');
    expect(hexAt(session, 'm1', M1_KEYS[0]!)).toBe('#ff0000');
    expect(hexAt(session, 'm1', M1_KEYS[1]!)).toBe('#ff0000');
    expect(hexAt(session, 'm1', M1_KEYS[6]!)).toBe('#0000ff');

    // Only maximum given: max = 60, min = data min = 10. Value 70 clamps to 1 → blue.
    await session.executeCommand("spectrum b, '#ff0000 #0000ff', all, '', 60");
    expect(hexAt(session, 'm1', M1_KEYS[6]!)).toBe('#0000ff');
    expect(hexAt(session, 'm1', M1_KEYS[0]!)).toBe('#ff0000');

    // val_range == 0 → all selected atoms get colors[0] regardless of value.
    await session.executeCommand("spectrum b, '#ff0000 #0000ff', all, 50, 50");
    for (const key of M1_KEYS) expect(hexAt(session, 'm1', key)).toBe('#ff0000');
  });

  it('ignores byres on the continuous path (viewing.py:2134 does not forward byres)', async () => {
    const session = await makeSession(false);
    const res = await session.executeCommand(
      "spectrum b, '#ff0000 #0000ff', chain A and resi 1-2 and name CA, byres=1",
    );
    expect(res.status).toBe('ok');
    expect(hexAt(session, 'm1', 'A:1:ALA:CA')).toBeDefined();
    expect(hexAt(session, 'm1', 'A:2:GLY:CA')).toBeDefined();
    // Neighbor atoms in the same residues are NOT painted.
    expect(hexAt(session, 'm1', 'A:1:ALA:N')).toBeUndefined();
    expect(hexAt(session, 'm1', 'A:1:ALA:CB')).toBeUndefined();
    expect(hexAt(session, 'm1', 'A:2:GLY:N')).toBeUndefined();
  });

  it('rejects fewer than 2 colors, unknown colors, and invalid interpolation without mutating colors', async () => {
    const session = await makeSession(false);
    const badPalette = await session.executeCommand("spectrum b, '#ff0000'");
    expect(badPalette.status).toBe('error');
    expect(badPalette.message).toMatch(/at least 2 colors/);

    const unknownColor = await session.executeCommand("spectrum b, '#ff0000 notacolorxyz'");
    expect(unknownColor.status).toBe('error');
    expect(unknownColor.message).toMatch(/unknown color/);

    const badInterp = await session.executeCommand(
      "spectrum b, '#ff0000 #0000ff', all, , , , interpolation=lab",
    );
    expect(badInterp.status).toBe('error');
    expect(badInterp.message).toMatch(/interpolation must be one of/);

    const chargeFc = await session.executeCommand("spectrum fc, '#ff0000 #0000ff'");
    expect(chargeFc.status).toBe('error');
    expect(chargeFc.message).toMatch(/formal_charge/);

    expect(domainOf(session).colors.size).toBe(0);
  });
});
