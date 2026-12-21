/**
 * Minimal PDB writer.
 *
 * TMol jobs take a PDB structure (single model, asymmetric unit). A MolStudio
 * object can come from mmCIF or carry a rigid Superpose transform, so the
 * structure that leaves the app is serialized from the atoms the user sees
 * instead of from the original file.
 *
 * The columns follow the format MolStudio's own PDB parser reads back
 * (`src/domain/pdb.ts`): record 1-6, serial 7-11, name 13-16, altLoc 17,
 * resName 18-20, chain 22, resSeq 23-26, iCode 27, xyz 31-54, occupancy 55-60,
 * B 61-66, segId 73-76, element 77-78.
 */

import type { AtomRecord } from '@/domain/atoms';

function fixed(value: number, width: number, decimals: number, what: string): string {
  const text = value.toFixed(decimals);
  if (text.length > width) {
    throw new Error(
      `Cannot write ${what} '${text}' to PDB: it does not fit ${width} columns.`,
    );
  }
  return text.padStart(width, ' ');
}

function atomNameField(name: string, elem: string): string {
  const trimmed = name.trim();
  if (trimmed.length >= 4) return trimmed.slice(0, 4);
  if (elem.trim().length >= 2) return trimmed.padEnd(4, ' ');
  return ` ${trimmed.padEnd(3, ' ')}`;
}

/** Serializes atoms into PDB text. Throws when a field cannot be represented. */
export function toPdbText(atoms: readonly AtomRecord[]): string {
  const lines: string[] = [];
  let serial = 0;
  for (const atom of atoms) {
    serial += 1;
    if (serial > 99999) {
      throw new Error('Cannot write more than 99999 atoms to a PDB file.');
    }
    const resn = atom.resn.trim().toUpperCase();
    if (resn.length > 3) {
      throw new Error(
        `Residue name '${resn}' does not fit the PDB format; load a PDB object or rename the residue.`,
      );
    }
    const chain = atom.chain.trim();
    if (chain.length > 1) {
      throw new Error(
        `Chain id '${chain}' does not fit the PDB format (one character). Load the structure as PDB to run TMol jobs.`,
      );
    }
    const elem = atom.elem.trim().toUpperCase();
    const name = atomNameField(atom.name, elem);
    const record = atom.isPolymer ? 'ATOM  ' : 'HETATM';
    const altloc = atom.altloc.trim().slice(0, 1) || ' ';
    const insCode = atom.insCode.trim().slice(0, 1) || ' ';
    const segi = atom.segi.trim().slice(0, 4).padEnd(4, ' ');
    lines.push(
      `${record}${String(serial).padStart(5, ' ')} ${name}${altloc}${resn.padStart(3, ' ')} ${chain || ' '}` +
        `${fixed(atom.resSeq, 4, 0, 'residue number')}${insCode}   ` +
        `${fixed(atom.x, 8, 3, 'x')}${fixed(atom.y, 8, 3, 'y')}${fixed(atom.z, 8, 3, 'z')}` +
        `${fixed(atom.occupancy, 6, 2, 'occupancy')}${fixed(atom.bfactor, 6, 2, 'B-factor')}` +
        `      ${segi}${elem.padStart(2, ' ')}`,
    );
  }
  lines.push('END');
  return `${lines.join('\n')}\n`;
}
