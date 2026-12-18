import type { RigidTransform, Vec3 } from './rigid';
import { transformPoint } from './rigid';

/**
 * Rewrite Cartesian coordinates in a stored PDB/mmCIF source text using the
 * cumulative superpose transform. This keeps the rendered structure identical
 * to the transformed domain atom coordinates while leaving `sourceText` as the
 * untouched original. Returns the transformed text and the number of rewritten
 * coordinate rows.
 */
export function transformSourceCoordinates(
  format: 'pdb' | 'mmcif' | 'unknown',
  sourceText: string,
  transform: RigidTransform,
  expectedAtoms: number,
): { text: string; changed: number } {
  if (format === 'pdb') return transformPdbCoordinates(sourceText, transform, expectedAtoms);
  if (format === 'mmcif') return transformCifCoordinates(sourceText, transform, expectedAtoms);
  throw new Error('Superpose coordinate rewrite supports PDB and mmCIF structures only.');
}

function formatPdbCoord(value: number): string {
  if (value <= -1000 || value >= 10000) throw new Error(`Transformed coordinate ${value} does not fit the PDB 8.3 field.`);
  return value.toFixed(3).padStart(8, ' ');
}

function transformPdbCoordinates(
  sourceText: string,
  transform: RigidTransform,
  expectedAtoms: number,
): { text: string; changed: number } {
  const lines = sourceText.split('\n');
  let changed = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const record = line.slice(0, 6);
    if (record !== 'ATOM  ' && record !== 'HETATM') continue;
    if (line.length < 30) throw new Error(`PDB atom line ${i + 1} is too short to hold coordinates.`);
    const x = Number(line.slice(30, 38));
    const y = Number(line.slice(38, 46));
    const z = Number(line.slice(46, 54));
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      throw new Error(`PDB atom line ${i + 1} has non-numeric coordinates.`);
    }
    const p = transformPoint(transform, [x, y, z]);
    const tail = line.length >= 54 ? line.slice(54) : '';
    lines[i] = `${line.slice(0, 30)}${formatPdbCoord(p[0])}${formatPdbCoord(p[1])}${formatPdbCoord(p[2])}${tail}`;
    changed++;
  }
  if (changed !== expectedAtoms) {
    throw new Error(
      `PDB coordinate rows (${changed}) do not match loaded atoms (${expectedAtoms}); superpose cannot rewrite this structure.`,
    );
  }
  return { text: lines.join('\n'), changed };
}

function formatCifCoord(value: number): string {
  if (!Number.isFinite(value)) throw new Error('Transformed coordinate is not finite.');
  return value.toFixed(3);
}

function tokenizeCifLine(line: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i])) i++;
    if (i >= line.length) break;
    if (line[i] === '#') break;
    if (line[i] === "'" || line[i] === '"') {
      const quote = line[i];
      const start = i;
      i++;
      while (i < line.length && !(line[i] === quote && (i + 1 >= line.length || /\s/.test(line[i + 1])))) i++;
      if (i < line.length) i++;
      tokens.push(line.slice(start, i));
    } else {
      const start = i;
      while (i < line.length && !/\s/.test(line[i])) i++;
      tokens.push(line.slice(start, i));
    }
  }
  return tokens;
}

function transformCifCoordinates(
  sourceText: string,
  transform: RigidTransform,
  expectedAtoms: number,
): { text: string; changed: number } {
  const lines = sourceText.split('\n');
  let inAtomSiteLoop = false;
  let inLoop = false;
  let foundLoop = false;
  let loopHeaders: string[] = [];
  let currentLoopHeaders: string[] = [];
  let columns: { x: number; y: number; z: number } | null = null;
  let changed = 0;
  const out: string[] = [];

  const finishLoop = () => {
    if (inLoop && inAtomSiteLoop) {
      inAtomSiteLoop = false;
      columns = null;
    }
    inLoop = false;
    currentLoopHeaders = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === 'loop_') {
      finishLoop();
      inLoop = true;
      currentLoopHeaders = [];
      out.push(line);
      continue;
    }
    if (inLoop && trimmed.startsWith('_')) {
      const header = trimmed.split(/\s+/)[0];
      currentLoopHeaders.push(header);
      loopHeaders = currentLoopHeaders;
      if (header.startsWith('_atom_site.')) inAtomSiteLoop = true;
      if (inAtomSiteLoop) {
        const side = loopHeaders;
        const ix = side.indexOf('_atom_site.Cartn_x');
        const iy = side.indexOf('_atom_site.Cartn_y');
        const iz = side.indexOf('_atom_site.Cartn_z');
        if (ix >= 0 && iy >= 0 && iz >= 0) columns = { x: ix, y: iy, z: iz };
      }
      out.push(line);
      continue;
    }
    if (inLoop && (trimmed.startsWith('#') || trimmed.startsWith('data_') || trimmed.startsWith('_'))) {
      finishLoop();
      out.push(line);
      continue;
    }
    if (inLoop && inAtomSiteLoop && trimmed.length > 0 && !trimmed.startsWith('_')) {
      const side = loopHeaders;
      const ix = side.indexOf('_atom_site.Cartn_x');
      const iy = side.indexOf('_atom_site.Cartn_y');
      const iz = side.indexOf('_atom_site.Cartn_z');
      if (ix < 0 || iy < 0 || iz < 0) {
        throw new Error('mmCIF atom_site loop lacks Cartesian x/y/z columns.');
      }
      const tokens = tokenizeCifLine(line);
      if (tokens.length < side.length) {
        throw new Error(`mmCIF atom_site row ${i + 1} is split or malformed; superpose cannot rewrite it safely.`);
      }
      const x = Number(tokens[ix]);
      const y = Number(tokens[iy]);
      const z = Number(tokens[iz]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        throw new Error(`mmCIF atom_site row ${i + 1} has non-numeric coordinates.`);
      }
      const p = transformPoint(transform, [x, y, z]);
      tokens[ix] = formatCifCoord(p[0]);
      tokens[iy] = formatCifCoord(p[1]);
      tokens[iz] = formatCifCoord(p[2]);
      out.push(tokens.join(' '));
      changed++;
      foundLoop = true;
      continue;
    }
    if (inLoop && !inAtomSiteLoop && !trimmed.startsWith('#') && !trimmed.startsWith('_') && trimmed.length > 0) {
      // Non-atom loop row; a blank line means the loop is continuing or ended.
      out.push(line);
      continue;
    }
    if (inLoop && trimmed.length === 0) {
      finishLoop();
      out.push(line);
      continue;
    }
    out.push(line);
  }
  if (!foundLoop) throw new Error('No _atom_site Cartesian coordinate loop found in mmCIF source.');
  if (changed !== expectedAtoms) {
    throw new Error(
      `mmCIF coordinate rows (${changed}) do not match loaded atoms (${expectedAtoms}); superpose cannot rewrite this structure.`,
    );
  }
  return { text: out.join('\n'), changed };
}

export function coordVecsMatch(a: Vec3, b: Vec3, tolerance = 0.0005): boolean {
  return Math.abs(a[0] - b[0]) <= tolerance && Math.abs(a[1] - b[1]) <= tolerance && Math.abs(a[2] - b[2]) <= tolerance;
}
