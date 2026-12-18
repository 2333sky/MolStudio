import type { RigidTransform, Vec3 } from './rigid';
import { transformPoint } from './rigid';

/**
 * Rewrite Cartesian coordinates in a stored PDB/mmCIF source text using the
 * cumulative superpose transform. This keeps the rendered structure identical
 * to the transformed domain atom coordinates while leaving `sourceText` as the
 * untouched original. Returns the transformed text and the number of rewritten
 * coordinate rows.
 *
 * When `expectedIdentities` is provided (one `chain|resi|resn|name|altloc`
 * string per loaded atom, see `atomIdentity`), every coordinate row is also
 * reconciled against the loaded atom multiset, so a source whose rows merely
 * happen to match the atom count but describe different atoms is rejected.
 */
export function transformSourceCoordinates(
  format: 'pdb' | 'mmcif' | 'unknown',
  sourceText: string,
  transform: RigidTransform,
  expectedAtoms: number,
  expectedIdentities?: ReadonlyArray<string>,
): { text: string; changed: number } {
  if (format === 'pdb') return transformPdbCoordinates(sourceText, transform, expectedAtoms, expectedIdentities);
  if (format === 'mmcif') return transformCifCoordinates(sourceText, transform, expectedAtoms, expectedIdentities);
  throw new Error('Superpose coordinate rewrite supports PDB and mmCIF structures only.');
}

/** Identity string used to reconcile source coordinate rows with loaded atoms. */
export function atomIdentity(a: { chain: string; resi: string; resn: string; name: string; altloc?: string }): string {
  return `${a.chain}|${a.resi}|${a.resn}|${a.name}|${a.altloc ?? ''}`;
}

function identityMultiset(identities: ReadonlyArray<string> | undefined): Map<string, number> | null {
  if (!identities) return null;
  const counts = new Map<string, number>();
  for (const id of identities) counts.set(id, (counts.get(id) ?? 0) + 1);
  return counts;
}

function consumeIdentity(counts: Map<string, number> | null, candidates: string[], rowLabel: string): string | null {
  if (!counts) return null;
  for (const id of candidates) {
    const left = counts.get(id);
    if (left !== undefined && left > 0) {
      if (left === 1) counts.delete(id);
      else counts.set(id, left - 1);
      return null;
    }
  }
  return `${rowLabel} does not match any loaded atom (identity '${candidates[0] ?? ''}'); superpose cannot rewrite this structure safely.`;
}

function formatPdbCoord(value: number): string {
  if (value <= -1000 || value >= 10000) throw new Error(`Transformed coordinate ${value} does not fit the PDB 8.3 field.`);
  return value.toFixed(3).padStart(8, ' ');
}

function normalizeCode(value: string): string {
  const v = value.trim();
  return v === '.' || v === '?' ? '' : v;
}

function transformPdbCoordinates(
  sourceText: string,
  transform: RigidTransform,
  expectedAtoms: number,
  expectedIdentities?: ReadonlyArray<string>,
): { text: string; changed: number } {
  const lines = sourceText.split('\n');
  const counts = identityMultiset(expectedIdentities);
  let identityError: string | null = null;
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
    if (counts) {
      const name = line.slice(12, 16).trim();
      const altloc = normalizeCode(line.slice(16, 17));
      const resn = line.slice(17, 20).trim().toUpperCase();
      const chain = line.slice(21, 22).trim();
      const resSeq = Number.parseInt(line.slice(22, 26).trim(), 10);
      const ins = normalizeCode(line.slice(26, 27));
      const identity = `${chain}|${resSeq}${ins}|${resn}|${name}|${altloc}`;
      identityError ??= consumeIdentity(counts, [identity], `PDB atom line ${i + 1}`);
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
  if (identityError) throw new Error(identityError);
  return { text: lines.join('\n'), changed };
}

function formatCifCoord(value: number): string {
  if (!Number.isFinite(value)) throw new Error('Transformed coordinate is not finite.');
  return value.toFixed(3);
}

// ---------------------------------------------------------------------------
// CIF 1.1 tokenizer: position-tracking tokens over the whole text so coordinate
// values can be replaced in place while every other byte is preserved. Handles
// quoted strings, `;` multi-line text fields, comments, and reserved words;
// blank lines and line wrapping carry no structural meaning.

interface CifToken {
  /** Raw token text including quotes / semicolon delimiters. */
  raw: string;
  start: number;
  end: number;
}

function tokenizeCif(text: string): CifToken[] {
  const tokens: CifToken[] = [];
  const n = text.length;
  let i = 0;
  let lineStart = true;
  const isWs = (c: string) => c === ' ' || c === '\t' || c === '\r' || c === '\n';
  while (i < n) {
    const c = text[i];
    if (c === '\n') {
      lineStart = true;
      i++;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      lineStart = false;
      i++;
      continue;
    }
    if (c === '#') {
      while (i < n && text[i] !== '\n') i++;
      lineStart = false;
      continue;
    }
    if (c === ';' && lineStart) {
      const start = i;
      i++;
      // Closing delimiter is a ';' at the start of a later line.
      while (i < n) {
        if (text[i] === '\n' && i + 1 < n && text[i + 1] === ';') {
          i += 2;
          break;
        }
        i++;
      }
      tokens.push({ raw: text.slice(start, i), start, end: i });
      lineStart = false;
      continue;
    }
    if (c === "'" || c === '"') {
      const start = i;
      const quote = c;
      i++;
      while (i < n && !(text[i] === quote && (i + 1 >= n || isWs(text[i + 1])))) i++;
      if (i < n) i++;
      tokens.push({ raw: text.slice(start, i), start, end: i });
      lineStart = false;
      continue;
    }
    const start = i;
    while (i < n && !isWs(text[i])) i++;
    tokens.push({ raw: text.slice(start, i), start, end: i });
    lineStart = false;
  }
  return tokens;
}

/** Unquoted semantic value of a token (quotes / text-field delimiters stripped). */
function cifTokenValue(token: CifToken): string {
  const raw = token.raw;
  if (raw.length >= 2 && (raw[0] === "'" || raw[0] === '"') && raw[raw.length - 1] === raw[0]) {
    return raw.slice(1, -1);
  }
  if (raw[0] === ';') {
    const inner = raw.slice(1, raw.endsWith(';') ? -1 : undefined);
    return inner.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
  }
  return raw;
}

function isQuotedOrText(token: CifToken): boolean {
  const c = token.raw[0];
  return c === "'" || c === '"' || c === ';';
}

function isReservedWord(token: CifToken): boolean {
  if (isQuotedOrText(token)) return false;
  const lower = token.raw.toLowerCase();
  return lower === 'loop_' || lower === 'stop_' || lower === 'global_' || lower.startsWith('data_') || lower.startsWith('save_');
}

function isTag(token: CifToken): boolean {
  return !isQuotedOrText(token) && token.raw.startsWith('_');
}

function transformCifCoordinates(
  sourceText: string,
  transform: RigidTransform,
  expectedAtoms: number,
  expectedIdentities?: ReadonlyArray<string>,
): { text: string; changed: number } {
  const tokens = tokenizeCif(sourceText);
  const counts = identityMultiset(expectedIdentities);
  const edits: { start: number; end: number; text: string }[] = [];
  let identityError: string | null = null;
  let changed = 0;
  let foundLoop = false;
  let i = 0;

  while (i < tokens.length) {
    const token = tokens[i];
    if (isQuotedOrText(token) || token.raw.toLowerCase() !== 'loop_') {
      i++;
      continue;
    }
    i++;
    const headers: string[] = [];
    while (i < tokens.length && isTag(tokens[i])) {
      headers.push(tokens[i].raw);
      i++;
    }
    if (headers.length === 0) throw new Error('mmCIF loop_ without column tags; superpose cannot rewrite it safely.');
    const lower = headers.map((h) => h.toLowerCase());
    const isAtomSite = lower.some((h) => h.startsWith('_atom_site.'));
    const valueEnd = (): boolean =>
      i >= tokens.length || isReservedWord(tokens[i]) || isTag(tokens[i]);

    if (!isAtomSite) {
      while (!valueEnd()) i++;
      continue;
    }
    const ix = lower.indexOf('_atom_site.cartn_x');
    const iy = lower.indexOf('_atom_site.cartn_y');
    const iz = lower.indexOf('_atom_site.cartn_z');
    if (ix < 0 || iy < 0 || iz < 0) {
      throw new Error('mmCIF atom_site loop lacks Cartesian x/y/z columns.');
    }
    foundLoop = true;
    const col = (name: string): number => lower.indexOf(name);
    const cAuthChain = col('_atom_site.auth_asym_id');
    const cLabelChain = col('_atom_site.label_asym_id');
    const cAuthSeq = col('_atom_site.auth_seq_id');
    const cIns = col('_atom_site.pdbx_pdb_ins_code');
    const cLabelSeq = col('_atom_site.label_seq_id');
    const cComp = col('_atom_site.label_comp_id');
    const cAuthName = col('_atom_site.auth_atom_id');
    const cLabelName = col('_atom_site.label_atom_id');
    const cAlt = col('_atom_site.label_alt_id');

    while (!valueEnd()) {
      if (i + headers.length > tokens.length) {
        throw new Error('mmCIF atom_site loop ends mid-row; superpose cannot rewrite it safely.');
      }
      const row = tokens.slice(i, i + headers.length);
      for (const t of row) {
        if (isReservedWord(t) || isTag(t)) {
          throw new Error('mmCIF atom_site row is interrupted by a tag or reserved word; superpose cannot rewrite it safely.');
        }
      }
      i += headers.length;
      const cell = (index: number): string => (index >= 0 ? cifTokenValue(row[index]) : '');
      const code = (index: number): string => normalizeCode(cell(index));

      if (counts) {
        const comp = cell(cComp).trim().toUpperCase();
        const alt = code(cAlt);
        const chains = [...new Set([code(cAuthChain), code(cLabelChain)].filter((c) => c !== ''))];
        const authSeqRaw = cell(cAuthSeq).trim();
        const authSeq = Number.parseInt(authSeqRaw, 10);
        const labelSeqRaw = cell(cLabelSeq).trim();
        const labelSeq = Number.parseInt(labelSeqRaw, 10);
        const seqs = [
          ...(Number.isFinite(authSeq) ? [`${authSeq}${code(cIns)}`] : []),
          ...(Number.isFinite(labelSeq) ? [`${labelSeq}`] : []),
        ];
        const names = [...new Set([cell(cAuthName).trim(), cell(cLabelName).trim()].filter((nm) => nm !== ''))];
        const candidates: string[] = [];
        for (const chain of chains.length ? chains : ['']) {
          for (const seq of seqs) {
            for (const name of names) {
              candidates.push(`${chain}|${seq}|${comp}|${name}|${alt}`);
            }
          }
        }
        identityError ??= consumeIdentity(counts, candidates, `mmCIF atom_site row ${changed + 1}`);
      }

      const x = Number(cifTokenValue(row[ix]));
      const y = Number(cifTokenValue(row[iy]));
      const z = Number(cifTokenValue(row[iz]));
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        throw new Error(`mmCIF atom_site row ${changed + 1} has non-numeric coordinates.`);
      }
      const p = transformPoint(transform, [x, y, z]);
      edits.push({ start: row[ix].start, end: row[ix].end, text: formatCifCoord(p[0]) });
      edits.push({ start: row[iy].start, end: row[iy].end, text: formatCifCoord(p[1]) });
      edits.push({ start: row[iz].start, end: row[iz].end, text: formatCifCoord(p[2]) });
      changed++;
    }
  }
  if (!foundLoop) throw new Error('No _atom_site Cartesian coordinate loop found in mmCIF source.');
  if (changed !== expectedAtoms) {
    throw new Error(
      `mmCIF coordinate rows (${changed}) do not match loaded atoms (${expectedAtoms}); superpose cannot rewrite this structure.`,
    );
  }
  if (identityError) throw new Error(identityError);
  let text = '';
  let cursor = 0;
  for (const edit of edits) {
    text += sourceText.slice(cursor, edit.start) + edit.text;
    cursor = edit.end;
  }
  text += sourceText.slice(cursor);
  return { text, changed };
}

/**
 * Remove hydrogen (and deuterium) atom rows from a stored PDB/mmCIF source.
 * Used by the object panel's "Remove hydrogens" action; the caller re-parses
 * the returned text through the normal load path.
 */
export function stripHydrogensFromSource(
  format: 'pdb' | 'mmcif' | 'unknown',
  sourceText: string,
): { text: string; removed: number } {
  if (format === 'pdb') return stripPdbHydrogens(sourceText);
  if (format === 'mmcif') return stripCifHydrogens(sourceText);
  throw new Error('Hydrogen removal supports PDB and mmCIF structures only.');
}

function pdbAtomIsHydrogen(line: string): boolean {
  const element = line.slice(76, 78).trim().toUpperCase();
  if (element === 'H' || element === 'D') return true;
  if (element !== '') return false;
  // Older PDB files leave the element column blank: fall back to the name
  // convention (leading H, or a digit followed by H, e.g. "1HB ").
  const name = line.slice(12, 16).trim().toUpperCase();
  return /^H/.test(name) || /^\dH/.test(name) || name === 'D';
}

function stripPdbHydrogens(sourceText: string): { text: string; removed: number } {
  const lines = sourceText.split('\n');
  const kept: string[] = [];
  const removedSerials = new Set<string>();
  let removed = 0;
  for (const line of lines) {
    const record = line.slice(0, 6);
    if ((record === 'ATOM  ' || record === 'HETATM') && pdbAtomIsHydrogen(line)) {
      removedSerials.add(line.slice(6, 11).trim());
      removed++;
      continue;
    }
    kept.push(line);
  }
  if (removedSerials.size > 0) {
    // Drop CONECT records that reference removed atoms so no dangling bond
    // serials survive the rewrite.
    for (let i = kept.length - 1; i >= 0; i--) {
      if (kept[i].slice(0, 6) !== 'CONECT') continue;
      const fields = kept[i].slice(6).match(/.{1,5}/g) ?? [];
      if (fields.some((f) => removedSerials.has(f.trim()))) {
        kept.splice(i, 1);
      }
    }
  }
  return { text: kept.join('\n'), removed };
}

function stripCifHydrogens(sourceText: string): { text: string; removed: number } {
  const tokens = tokenizeCif(sourceText);
  const edits: { start: number; end: number }[] = [];
  let removed = 0;
  let foundLoop = false;
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (isQuotedOrText(token) || token.raw.toLowerCase() !== 'loop_') {
      i++;
      continue;
    }
    i++;
    const headers: string[] = [];
    while (i < tokens.length && isTag(tokens[i])) {
      headers.push(tokens[i].raw);
      i++;
    }
    if (headers.length === 0) throw new Error('mmCIF loop_ without column tags; cannot remove hydrogens safely.');
    const lower = headers.map((h) => h.toLowerCase());
    const valueEnd = (): boolean =>
      i >= tokens.length || isReservedWord(tokens[i]) || isTag(tokens[i]);
    if (!lower.some((h) => h.startsWith('_atom_site.'))) {
      while (!valueEnd()) i++;
      continue;
    }
    const cType = lower.indexOf('_atom_site.type_symbol');
    if (cType < 0) throw new Error('mmCIF atom_site loop lacks a type_symbol column; cannot remove hydrogens safely.');
    foundLoop = true;
    while (!valueEnd()) {
      if (i + headers.length > tokens.length) {
        throw new Error('mmCIF atom_site loop ends mid-row; cannot remove hydrogens safely.');
      }
      const row = tokens.slice(i, i + headers.length);
      for (const t of row) {
        if (isReservedWord(t) || isTag(t)) {
          throw new Error('mmCIF atom_site row is interrupted by a tag or reserved word; cannot remove hydrogens safely.');
        }
      }
      i += headers.length;
      const symbol = cifTokenValue(row[cType]).trim().toUpperCase();
      if (symbol === 'H' || symbol === 'D') {
        const end = i < tokens.length ? tokens[i].start : row[row.length - 1].end;
        edits.push({ start: row[0].start, end });
        removed++;
      }
    }
  }
  if (!foundLoop) throw new Error('No _atom_site loop found in mmCIF source.');
  let text = '';
  let cursor = 0;
  for (const edit of edits) {
    text += sourceText.slice(cursor, edit.start);
    cursor = edit.end;
  }
  text += sourceText.slice(cursor);
  return { text, removed };
}

export function coordVecsMatch(a: Vec3, b: Vec3, tolerance = 0.0005): boolean {
  return Math.abs(a[0] - b[0]) <= tolerance && Math.abs(a[1] - b[1]) <= tolerance && Math.abs(a[2] - b[2]) <= tolerance;
}