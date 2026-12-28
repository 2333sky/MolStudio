import { describe, expect, it } from 'vitest';
import {
  HYDROPHOBICITY_PALETTES,
  HYDROPHOBICITY_SCALE_VERSION,
  HYDROPHOBICITY_SCALES,
  KYTE_DOOLITTLE_DOMAIN,
  KYTE_DOOLITTLE_SCALE_ID,
  KYTE_DOOLITTLE_SCALE_VERSION,
  KYTE_DOOLITTLE_VALUES,
  MISSING_HYDROPHOBICITY_VALUE,
  UNMAPPED_HYDROPHOBICITY_COLOR,
  HydrophobicityMapCache,
  computeHydrophobicityColorGroups,
  hydrophobicityColorForResidue,
  hydrophobicityColorForValue,
  hydrophobicityColorbarCss,
  hydrophobicityStructureFingerprint,
  hydrophobicityValueForResidue,
  isMappedHydrophobicityResidue,
  normalizeHydrophobicityRange,
} from '@/domain/hydrophobicityScales';
import { normalizeResi, residueKeyOf } from '@/domain/atoms';
import { StudioSession } from '@/stores/session';

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

const EXPECTED_KD: Record<string, number> = {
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
};

describe('Kyte–Doolittle scale table and domain', () => {
  it('contains the exact 20 standard L-amino acid values and fixed [-4.5, +4.5] domain', () => {
    expect(KYTE_DOOLITTLE_VALUES).toEqual(EXPECTED_KD);
    expect(Object.keys(KYTE_DOOLITTLE_VALUES)).toHaveLength(20);
    expect(KYTE_DOOLITTLE_DOMAIN).toEqual([-4.5, 4.5]);
    expect(hydrophobicityValueForResidue('ARG')).toBe(-4.5);
    expect(hydrophobicityValueForResidue('ILE')).toBe(4.5);
  });

  it('exposes documented scale id, version and citation', () => {
    expect(KYTE_DOOLITTLE_SCALE_ID).toBe('kyte-doolittle-1982');
    expect(KYTE_DOOLITTLE_SCALE_VERSION).toBeTruthy();
    expect(HYDROPHOBICITY_SCALE_VERSION).toBe(KYTE_DOOLITTLE_SCALE_VERSION);
    expect(HYDROPHOBICITY_SCALES.map((s) => s.id)).toContain('kyte-doolittle-1982');
    expect(HYDROPHOBICITY_SCALES[0]!.citation).toContain('1982');
    expect(HYDROPHOBICITY_SCALES[0]!.citation).toContain('157');
  });

  it('maps hydrophobic and hydrophilic residues with the expected signs', () => {
    expect(hydrophobicityValueForResidue('ILE')).toBeGreaterThan(0);
    expect(hydrophobicityValueForResidue('LEU')).toBeGreaterThan(0);
    expect(hydrophobicityValueForResidue('ile')).toBe(4.5);
    expect(hydrophobicityValueForResidue('ARG')).toBeLessThan(0);
    expect(hydrophobicityValueForResidue('GLU')).toBeLessThan(0);
    expect(hydrophobicityValueForResidue('GLY')).toBe(-0.4);
    expect(hydrophobicityValueForResidue('PRO')).toBe(-1.6);
  });

  it('treats MSE, SEP, DA, MK1 and HOH deterministically as unmapped neutral grey', () => {
    expect(MISSING_HYDROPHOBICITY_VALUE).toBe(0);
    const midpoint = hydrophobicityColorForValue(0, 'blue-red');
    expect(UNMAPPED_HYDROPHOBICITY_COLOR.toLowerCase()).toBe('#b8b8b8');
    expect(UNMAPPED_HYDROPHOBICITY_COLOR).not.toBe(midpoint);
    for (const resn of ['MSE', 'SEP', 'DA', 'MK1', 'HOH']) {
      expect(isMappedHydrophobicityResidue(resn)).toBe(false);
      expect(hydrophobicityValueForResidue(resn)).toBe(MISSING_HYDROPHOBICITY_VALUE);
      expect(hydrophobicityColorForResidue(resn)).toBe('#b8b8b8');
    }
  });
});

describe('Diverging hydrophobicity palettes and range validation', () => {
  it('provides at least two diverging palettes with correct direction, endpoints and midpoint', () => {
    expect(HYDROPHOBICITY_PALETTES.length).toBeGreaterThanOrEqual(2);
    for (const palette of HYDROPHOBICITY_PALETTES) {
      const minColor = hydrophobicityColorForValue(-4.5, palette.id);
      const zeroColor = hydrophobicityColorForValue(0, palette.id);
      const maxColor = hydrophobicityColorForValue(4.5, palette.id);
      expect(minColor).toBe(palette.negativeColor);
      expect(maxColor).toBe(palette.positiveColor);
      expect(zeroColor).toBe(palette.midpointColor);
      expect(minColor).not.toBe(maxColor);
      expect(zeroColor).not.toBe(UNMAPPED_HYDROPHOBICITY_COLOR);
      // Negative direction = hydrophilic, positive = hydrophobic (labels on palette).
      expect(palette.negativeDirectionLabel.toLowerCase()).toContain('hydrophilic');
      expect(palette.positiveDirectionLabel.toLowerCase()).toContain('hydrophobic');
      // Colorbar CSS is derived from the exact same colors and range.
      const css = hydrophobicityColorbarCss(palette.id, [-4.5, 4.5]);
      expect(css).toContain(palette.negativeColor);
      expect(css).toContain(palette.midpointColor);
      expect(css).toContain(palette.positiveColor);
    }
    const blueRedMin = hexToRgb(hydrophobicityColorForValue(-4.5, 'blue-red'));
    const blueRedMax = hexToRgb(hydrophobicityColorForValue(4.5, 'blue-red'));
    expect(blueRedMin[2]).toBeGreaterThan(blueRedMin[0]); // blue at hydrophilic end
    expect(blueRedMax[0]).toBeGreaterThan(blueRedMax[2]); // red at hydrophobic end
    // Clamping outside range matches exact endpoints.
    expect(hydrophobicityColorForValue(-99, 'blue-red')).toBe(minColorHex('blue-red'));
    expect(hydrophobicityColorForValue(99, 'blue-red')).toBe(hydrophobicityColorForValue(4.5, 'blue-red'));
  });

  function minColorHex(id: 'blue-red' | 'gold-teal') {
    return hydrophobicityColorForValue(-4.5, id);
  }

  it('validates range min < max and finite numbers', () => {
    expect(normalizeHydrophobicityRange([-4.5, 4.5])).toEqual([-4.5, 4.5]);
    expect(normalizeHydrophobicityRange([-2, 3])).toEqual([-2, 3]);
    expect(() => normalizeHydrophobicityRange([-1, -1])).toThrow(/min < max/);
    expect(() => normalizeHydrophobicityRange([2, 1])).toThrow(/min < max/);
    expect(() => normalizeHydrophobicityRange([Number.NaN, 1])).toThrow();
  });
});

function makeAtom(over: Partial<Record<string, any>>) {
  return {
    key: over.key ?? 'a',
    chain: over.chain ?? 'A',
    resi: over.resi ?? '25',
    resSeq: over.resSeq ?? 25,
    insCode: over.insCode ?? '',
    resn: over.resn ?? 'ILE',
    altloc: over.altloc ?? '',
    isSolvent: over.isSolvent ?? false,
    x: over.x ?? 0,
    y: over.y ?? 0,
    z: over.z ?? 0,
  };
}

describe('Hydrophobicity residue grouping, altloc, insertion codes and caching', () => {
  it('groups altloc A and blank altloc into one residue, keeps 25 and 25A distinct', () => {
    const atoms = [
      makeAtom({ key: 'A|25|ILE|CA|', altloc: '' }),
      makeAtom({ key: 'A|25|ILE|CB|A', altloc: 'A' }),
      makeAtom({ key: 'A|25|ILE|CB|B', altloc: 'B' }),
      makeAtom({ key: 'A|25A|ILE|CA|', resi: normalizeResi(25, 'A'), insCode: 'A' }),
    ];
    expect(residueKeyOf('A', '25')).toBe('A|25');
    expect(residueKeyOf('A', normalizeResi(25, 'A'))).toBe('A|25A');
    const cache = new HydrophobicityMapCache();
    const fp = hydrophobicityStructureFingerprint(atoms, 1);
    const { entry, cacheHit } = cache.getOrCompute(fp, atoms, KYTE_DOOLITTLE_SCALE_ID);
    expect(cacheHit).toBe(false);
    expect(entry.residueCount).toBe(2);
    expect(entry.residues.has('A|25')).toBe(true);
    expect(entry.residues.has('A|25A')).toBe(true);
    expect(entry.residues.get('A|25')?.value).toBe(4.5);
    expect(entry.mappedResidueCount).toBe(2);
  });

  it('caches by structure fingerprint + scale id + version and invalidates on content/revision change', () => {
    const cache = new HydrophobicityMapCache(3);
    const atoms = [makeAtom({ key: 'A|1|ILE|CA', resi: '1' })];
    const fp1 = hydrophobicityStructureFingerprint(atoms, 1);
    const first = cache.getOrCompute(fp1, atoms, KYTE_DOOLITTLE_SCALE_ID);
    const second = cache.getOrCompute(fp1, atoms, KYTE_DOOLITTLE_SCALE_ID);
    expect(first.cacheHit).toBe(false);
    expect(second.cacheHit).toBe(true);
    expect(second.entry).toBe(first.entry);
    expect(cache.size).toBe(1);

    // Revision change (e.g. coordinates edited or atoms replaced).
    const fpRev2 = hydrophobicityStructureFingerprint(atoms, 2);
    expect(fpRev2).not.toBe(fp1);
    expect(cache.getOrCompute(fpRev2, atoms, KYTE_DOOLITTLE_SCALE_ID).cacheHit).toBe(false);

    // Composition change changes content fingerprint even with the same revision.
    const compChanged = [makeAtom({ key: 'A|1|ILE|CA', resi: '1', resn: 'ARG' })];
    const fpComp = hydrophobicityStructureFingerprint(compChanged, 1);
    expect(fpComp).not.toBe(fp1);
    const miss = cache.getOrCompute(fpComp, compChanged, KYTE_DOOLITTLE_SCALE_ID);
    expect(miss.cacheHit).toBe(false);
    expect(miss.entry.residues.get('A|1')?.value).toBe(-4.5);

    // LRU stays bounded at maxEntries.
    for (let i = 0; i < 5; i++) {
      cache.getOrCompute(`fp-extra-${i}`, atoms, KYTE_DOOLITTLE_SCALE_ID);
    }
    expect(cache.size).toBeLessThanOrEqual(3);
  });

  it('groups atom colors into <=21 hex layers, isolates unmapped grey and honors restrictKeys', () => {
    const atoms: ReturnType<typeof makeAtom>[] = [];
    Object.keys(EXPECTED_KD).forEach((resn, i) => {
      atoms.push(makeAtom({ key: `A|${i + 1}|${resn}|CA`, resi: `${i + 1}`, resn }));
    });
    atoms.push(makeAtom({ key: 'A|500|MSE|CA', resi: '500', resn: 'MSE' }));
    atoms.push(makeAtom({ key: 'A|600|MK1|C1', resi: '600', resn: 'MK1' }));
    atoms.push(makeAtom({ key: 'B|1|HOH|O', chain: 'B', resi: '1', resn: 'HOH', isSolvent: true }));

    const cache = new HydrophobicityMapCache();
    const fp = hydrophobicityStructureFingerprint(atoms);
    const all = computeHydrophobicityColorGroups(atoms, {
      structureFingerprint: fp,
      cache,
    });
    expect(all.layerColors.length).toBeGreaterThan(1);
    expect(all.layerColors.length).toBeLessThanOrEqual(21);
    const totalKeys = [...all.groupsByHex.values()].reduce((s, keys) => s + keys.length, 0);
    expect(totalKeys).toBe(atoms.length);
    expect(all.groupsByHex.get('#b8b8b8')).toEqual(
      expect.arrayContaining(['A|500|MSE|CA', 'A|600|MK1|C1', 'B|1|HOH|O']),
    );

    // Changing palette/range updates layer colors and full layer key while reusing composition cache.
    const alt = computeHydrophobicityColorGroups(atoms, {
      structureFingerprint: fp,
      paletteId: 'gold-teal',
      range: [-2, 2],
      cache,
    });
    expect(alt.cacheHit).toBe(true);
    expect(alt.layerCacheKey).not.toBe(all.layerCacheKey);
    expect(alt.layerColors).toEqual(expect.arrayContaining(['#b8b8b8']));

    const restrictedKeys = new Set(['A|1|ALA|CA']);
    const restricted = computeHydrophobicityColorGroups(atoms, {
      structureFingerprint: fp,
      cache,
      restrictKeys: restrictedKeys,
    });
    expect(restricted.groupsByHex.size).toBe(1);
    expect(restricted.groupsByHex.get([...restricted.groupsByHex.keys()][0]!)).toEqual([
      'A|1|ALA|CA',
    ]);
  });
});

const MINI_PDB = [
  'ATOM      1    N ILE A   1      11.104  13.207   9.500  1.00 20.00           N',
  'ATOM      2   CA ILE A   1      12.200  13.800  10.100  1.00 20.00           C',
  'ATOM      3    N ARG A   2      13.500  12.100  10.200  1.00 20.00           N',
  'ATOM      4   CA ARG A   2      14.100  13.300  11.100  1.00 20.00           C',
  'ATOM      5   CA GLY A  25      15.200  13.900  11.800  1.00 20.00           C',
  'ATOM      6   CA GLY A  25A     16.400  14.400  12.300  1.00 20.00           C',
  'HETATM    7   C1 MK1 A 800      20.100  20.200  20.300  1.00 20.00           C',
  'HETATM    8    O HOH A 900      30.100  30.200  30.300  1.00 20.00           O',
  'END',
].join('\n');

describe('StudioSession hydrophobicity surface delegates (domain state preservation)', () => {
  it('adds non-solvent atoms to surface masks and restores exact prior masks/colors on disable', async () => {
    const session = new StudioSession();
    const loaded = await session.openPdbText(MINI_PDB, 'mini');
    expect(loaded.status).toBe('ok');
    await session.setColor({ kind: 'all' }, 'red');
    const domainBefore = (session as any).domain as any;
    const colorsBefore = JSON.stringify([...domainBefore.colors.entries()].map(([id, m]: [string, Map<string, string>]) => [id, [...m.entries()]]));
    const objBefore = domainBefore.objects[0];
    const surfaceMaskBefore = new Set<string>(domainBefore.masks.get(objBefore.id)?.surface ?? []);

    const status = await session.setHydrophobicitySurface!({ target: 'all' });
    expect(status.active).toBe(true);
    expect(status.mappedResidueCount).toBeGreaterThanOrEqual(4);
    expect(status.unmappedResidueCount).toBeGreaterThanOrEqual(1);
    expect(status.objects[0]!.layerColors.length).toBeLessThanOrEqual(21);
    expect(status.objects[0]!.layerColors).toContain('#b8b8b8');

    const domainDuring = (session as any).domain as any;
    const colorsDuring = JSON.stringify([...domainDuring.colors.entries()].map(([id, m]: [string, Map<string, string>]) => [id, [...m.entries()]]));
    expect(colorsDuring).toBe(colorsBefore);
    const surfaceDuring: Set<string> = domainDuring.masks.get(objBefore.id)!.surface;
    // Non-solvent atoms included; solvent water HOH not auto-added.
    expect(surfaceDuring.size).toBeGreaterThan(surfaceMaskBefore.size);
    const waterKeys = objBefore.atoms.filter((a: any) => a.isSolvent).map((a: any) => a.key);
    for (const wk of waterKeys) expect(surfaceDuring.has(wk)).toBe(false);
    // Insertion code 25A and 25 both represented separately.
    expect(status.objects[0]!.residueCount).toBeGreaterThanOrEqual(5);

    const after = await session.clearHydrophobicitySurface!();
    expect(after.active).toBe(false);
    const domainAfter = (session as any).domain as any;
    const surfaceAfter: Set<string> = domainAfter.masks.get(objBefore.id)?.surface ?? new Set();
    expect([...surfaceAfter].sort()).toEqual([...surfaceMaskBefore].sort());
    const colorsAfter = JSON.stringify([...domainAfter.colors.entries()].map(([id, m]: [string, Map<string, string>]) => [id, [...m.entries()]]));
    expect(colorsAfter).toBe(colorsBefore);
  });

  it('supports selection target, rejects invalid ranges/empty selections without partial mutation', async () => {
    const session = new StudioSession();
    await session.openPdbText(MINI_PDB, 'mini');
    await expect(
      session.setHydrophobicitySurface!({ range: [2, -2] }),
    ).rejects.toThrow(/min < max/);
    await expect(
      session.setHydrophobicitySurface!({ target: 'selection' }),
    ).rejects.toThrow(/selection is empty/i);
    expect(session.getHydrophobicitySurface!().active).toBe(false);

    await session.executeCommand('select sele, resi 1');
    const status = await session.setHydrophobicitySurface!({ target: 'selection' });
    expect(status.active).toBe(true);
    expect(status.mappedResidueCount).toBe(1);
    await session.clearHydrophobicitySurface!();
  });
});
