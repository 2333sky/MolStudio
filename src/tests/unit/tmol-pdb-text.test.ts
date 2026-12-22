import { describe, expect, it } from 'vitest';
import { parsePdbStructureFallback } from '@/domain/pdb';
import { toPdbText } from '@/tmol/pdbText';
import type { AtomRecord } from '@/domain/atoms';

/**
 * The structure that leaves the app must survive a round trip through
 * MolStudio's own PDB parser: same atoms, same residue identity, same numbers.
 */

const SOURCE = [
  'ATOM      1  N   ALA A   1      11.104   6.134  -6.504  1.00  0.00           N  ',
  'ATOM      2  CA  ALA A   1      11.639   6.071  -5.147  1.00 12.34           C  ',
  'ATOM      3  C   ALA A   1      12.010   4.626  -4.862  1.00  0.00           C  ',
  'ATOM      4  O   ALA A   1      12.867   4.054  -5.601  0.50  0.00           O  ',
  'ATOM      5  N   ASP A   2      11.352   4.040  -3.839  1.00  0.00           N  ',
  'ATOM      6  CA AASP A   2      11.606   2.655  -3.459  1.00  0.00           C  ',
  'HETATM    7  C1  LIG A 101      15.000  10.000  -2.000  1.00 20.00           C  ',
  'HETATM    8  O   HOH A 201      20.000  20.000  20.000  1.00  0.00           O  ',
  'END',
  '',
].join('\n');

function atomsOf(text: string, objectId = 'obj'): AtomRecord[] {
  return parsePdbStructureFallback(text, objectId).table.atoms;
}

describe('toPdbText', () => {
  it('round-trips atoms through the app parser', () => {
    const original = atomsOf(SOURCE);
    const written = toPdbText(original);
    const reparsed = atomsOf(written);

    expect(reparsed).toHaveLength(original.length);
    for (const [index, atom] of reparsed.entries()) {
      const expected = original[index];
      expect(atom.chain).toBe(expected.chain);
      expect(atom.resi).toBe(expected.resi);
      expect(atom.resn).toBe(expected.resn);
      expect(atom.name).toBe(expected.name);
      expect(atom.altloc).toBe(expected.altloc);
      expect(atom.elem).toBe(expected.elem);
      expect(atom.isPolymer).toBe(expected.isPolymer);
      expect(atom.isSolvent).toBe(expected.isSolvent);
      expect(atom.x).toBeCloseTo(expected.x, 3);
      expect(atom.y).toBeCloseTo(expected.y, 3);
      expect(atom.z).toBeCloseTo(expected.z, 3);
      expect(atom.occupancy).toBeCloseTo(expected.occupancy, 2);
      expect(atom.bfactor).toBeCloseTo(expected.bfactor, 2);
    }
  });

  it('keeps the record type and the fixed columns the parser reads', () => {
    const written = toPdbText(atomsOf(SOURCE));
    const lines = written.trimEnd().split('\n');

    expect(lines[4].slice(0, 6)).toBe('ATOM  ');
    expect(lines[4].slice(17, 20).trim()).toBe('ASP');
    expect(lines[4].slice(21, 22)).toBe('A');
    expect(lines[4].slice(22, 26).trim()).toBe('2');

    // AltLoc stays in column 17.
    expect(lines[5].slice(16, 17)).toBe('A');

    expect(lines[6].slice(0, 6)).toBe('HETATM');
    expect(lines[6].slice(12, 16).trim()).toBe('C1');
    expect(lines[6].slice(17, 20).trim()).toBe('LIG');
    expect(lines[6].slice(22, 26).trim()).toBe('101');

    expect(lines[7].slice(0, 6)).toBe('HETATM');
    expect(lines[7].slice(17, 20).trim()).toBe('HOH');

    expect(lines[lines.length - 1]).toBe('END');
  });

  it('refuses fields the PDB format cannot carry', () => {
    const atoms = atomsOf(SOURCE);
    const longChain = atoms.map((atom) => ({ ...atom, chain: 'AA' }));
    expect(() => toPdbText(longChain)).toThrow(/one character/);

    const longResn = atoms.map((atom) => ({ ...atom, resn: 'LIG1' }));
    expect(() => toPdbText(longResn)).toThrow(/does not fit the PDB format/);

    const hugeX = atoms.map((atom) => ({ ...atom, x: 1e7 }));
    expect(() => toPdbText(hugeX)).toThrow(/does not fit 8 columns/);
  });
});
