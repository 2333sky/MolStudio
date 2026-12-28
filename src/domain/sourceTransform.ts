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
export interface HydrogenStripOptions {
  /**
   * When given and non-empty, remove H/D rows only belonging to these residues
   * (matched on chain/auth_asym_id, resSeq/auth_seq_id, insCode/pdbx_PDB_ins_code).
   * Default (omitted or empty) removes all H/D — byte-identical to legacy behavior.
   */
  residues?: ReadonlyArray<{ chain: string; resSeq: number; insCode?: string }>;
}

export function stripHydrogensFromSource(
  format: 'pdb' | 'mmcif' | 'unknown',
  sourceText: string,
  options?: HydrogenStripOptions,
): { text: string; removed: number } {
  const targets = options?.residues?.length
    ? new Set(options.residues.map((r) => `${r.chain}|${r.resSeq}|${(r.insCode || '').trim()}`))
    : null;
  if (format === 'pdb') return stripPdbHydrogens(sourceText, targets);
  if (format === 'mmcif') return stripCifHydrogens(sourceText, targets);
  throw new Error('Hydrogen removal supports PDB and mmCIF structures only.');
}

function pdbLineResidueKey(line: string): string {
  const chain = line.slice(21, 22).trim();
  const resSeq = Number.parseInt(line.slice(22, 26).trim(), 10);
  const ins = line.slice(26, 27).trim();
  return `${chain}|${resSeq}|${ins}`;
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

function stripPdbHydrogens(sourceText: string, targets: ReadonlySet<string> | null = null): { text: string; removed: number } {
  const lines = sourceText.split('\n');
  const kept: string[] = [];
  const removedSerials = new Set<string>();
  let removed = 0;
  for (const line of lines) {
    const record = line.slice(0, 6);
    if (
      (record === 'ATOM  ' || record === 'HETATM') &&
      pdbAtomIsHydrogen(line) &&
      (!targets || targets.has(pdbLineResidueKey(line)))
    ) {
      removedSerials.add(line.slice(6, 11).trim());
      removed++;
      continue;
    }
    kept.push(line);
  }
  if (removedSerials.size > 0) {
    if (!targets) {
      // Default full-strip path (legacy semantics unchanged): drop any CONECT
      // referencing removed serials.
      for (let i = kept.length - 1; i >= 0; i--) {
        if (kept[i].slice(0, 6) !== 'CONECT') continue;
        const fields = kept[i].slice(6).match(/.{1,5}/g) ?? [];
        if (fields.some((f) => removedSerials.has(f.trim()))) {
          kept.splice(i, 1);
        }
      }
    } else {
      // Targeted strip: drop only the removed H serials from CONECT records so
      // heavy-atom–heavy-atom CONECT bonds on surviving atoms are not lost.
      for (let i = kept.length - 1; i >= 0; i--) {
        const line = kept[i];
        if (line.slice(0, 6) !== 'CONECT') continue;
        const fields = (line.slice(6).match(/.{1,5}/g) ?? []).map((f) => f.trim()).filter(Boolean);
        if (fields.length === 0 || removedSerials.has(fields[0]!)) {
          kept.splice(i, 1);
          continue;
        }
        const filtered = fields.filter((f) => !removedSerials.has(f));
        if (filtered.length === fields.length) continue;
        if (filtered.length < 2) kept.splice(i, 1);
        else kept[i] = 'CONECT' + filtered.map((f) => f.padStart(5)).join('');
      }
    }
  }
  return { text: kept.join('\n'), removed };
}

function stripCifHydrogens(sourceText: string, targets: ReadonlySet<string> | null = null): { text: string; removed: number } {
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
      let matchesTarget = true;
      if (targets) {
        const cAuthChain = lower.indexOf('_atom_site.auth_asym_id');
        const cLabelChain = lower.indexOf('_atom_site.label_asym_id');
        const cAuthSeq = lower.indexOf('_atom_site.auth_seq_id');
        const cLabelSeq = lower.indexOf('_atom_site.label_seq_id');
        const cIns = lower.indexOf('_atom_site.pdbx_PDB_ins_code');
        const normIns = (v: string): string => {
          const t = v.trim();
          return t === '.' || t === '?' ? '' : t;
        };
        const chains = [cAuthChain, cLabelChain].filter((c) => c >= 0).map((c) => cifTokenValue(row[c]).trim());
        const seqs = [cAuthSeq, cLabelSeq].filter((c) => c >= 0).map((c) => cifTokenValue(row[c]).trim());
        const ins = cIns >= 0 ? normIns(cifTokenValue(row[cIns])) : '';
        matchesTarget = false;
        for (const key of targets) {
          const [tc, tSeq, tIns] = key.split('|');
          const seqMatch = seqs.includes(String(tSeq)) || seqs.some((s) => String(Number.parseInt(s, 10)) === tSeq);
          if (chains.includes(tc ?? '') && seqMatch && ins === (tIns ?? '')) {
            matchesTarget = true;
            break;
          }
        }
      }
      if ((symbol === 'H' || symbol === 'D') && matchesTarget) {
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

/** One formal charge write for a heavy source atom. */
export interface SourceFormalChargeUpdate {
  /** Atom serial / `_atom_site.id` when known (> 0 preferred for exact matching). */
  id?: number;
  name: string;
  chain: string;
  resSeq: number;
  insCode?: string;
  altloc?: string;
  /** Integer formal charge (e.g. +1, -1, 0). */
  charge: number;
}

/**
 * Write formal charges onto existing heavy-atom rows of a PDB (`[78:80]` `1+`/`1-`/
 * ` 0` per PDB spec) or mmCIF (`_atom_site.pdbx_formal_charge` integer tokens)
 * source without touching coordinates or any other columns. If an mmCIF loop
 * lacks `pdbx_formal_charge`, the tag and default `'?'` values are added cleanly.
 * `0` clears a previous formal charge so switching e.g. LYS -> LYN or HIP -> HIE
 * does not leave stale charge tokens. Returns original `sourceText` reference
 * when nothing changed.
 */
export function applyFormalChargesToSource(
  format: 'pdb' | 'mmcif' | 'unknown',
  sourceText: string,
  updates: ReadonlyArray<SourceFormalChargeUpdate>,
): { text: string; updated: number } {
  if (updates.length === 0) return { text: sourceText, updated: 0 };
  if (format === 'pdb') return applyPdbFormalCharges(sourceText, updates);
  if (format === 'mmcif') return applyCifFormalCharges(sourceText, updates);
  throw new Error('Formal charge write supports PDB and mmCIF structures only.');
}

function applyPdbFormalCharges(
  sourceText: string,
  updates: ReadonlyArray<SourceFormalChargeUpdate>,
): { text: string; updated: number } {
  const bySerial = new Map<number, SourceFormalChargeUpdate>();
  for (const u of updates) if (u.id !== undefined && u.id > 0) bySerial.set(u.id, u);
  const formatCharge = (q: number): string =>
    (q === 0 ? '0' : q > 0 ? `${q}+` : `${-q}-`).padStart(2).slice(-2);
  let updated = 0;
  const lines = sourceText.split('\n').map((line) => {
    const record = line.slice(0, 6);
    if (record !== 'ATOM  ' && record !== 'HETATM') return line;
    if (pdbAtomIsHydrogen(line)) return line;
    const serial = Number.parseInt(line.slice(6, 11).trim(), 10);
    const u = bySerial.get(serial);
    if (!u) return line;
    const token = formatCharge(u.charge);
    const padded = line.length < 80 ? line.padEnd(80) : line;
    if (padded.slice(78, 80) === token) return line;
    updated++;
    return `${padded.slice(0, 78)}${token}${padded.slice(80)}`;
  });
  return updated > 0 ? { text: lines.join('\n'), updated } : { text: sourceText, updated: 0 };
}

function applyCifFormalCharges(
  sourceText: string,
  updates: ReadonlyArray<SourceFormalChargeUpdate>,
): { text: string; updated: number } {
  const tokens = tokenizeCif(sourceText);
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (isQuotedOrText(token) || token.raw.toLowerCase() !== 'loop_') {
      i++;
      continue;
    }
    i++;
    const tagTokens: CifToken[] = [];
    while (i < tokens.length && isTag(tokens[i])) {
      tagTokens.push(tokens[i]!);
      i++;
    }
    if (tagTokens.length === 0) throw new Error('mmCIF loop_ without column tags; cannot write formal charges safely.');
    const headers = tagTokens.map((t) => t.raw);
    const lower = headers.map((h) => h.toLowerCase());
    const valueEnd = (): boolean => i >= tokens.length || isReservedWord(tokens[i]) || isTag(tokens[i]);
    if (!lower.some((h) => h.startsWith('_atom_site.'))) {
      while (!valueEnd()) i++;
      continue;
    }
    const col = (name: string): number => lower.indexOf(name);
    const cId = col('_atom_site.id');
    const cType = col('_atom_site.type_symbol');
    const cAuthName = col('_atom_site.auth_atom_id');
    const cLabelName = col('_atom_site.label_atom_id');
    const cAuthSeq = col('_atom_site.auth_seq_id');
    const cLabelSeq = col('_atom_site.label_seq_id');
    const cAuthChain = col('_atom_site.auth_asym_id');
    const cLabelChain = col('_atom_site.label_asym_id');
    const cIns = col('_atom_site.pdbx_PDB_ins_code');
    const cCharge = col('_atom_site.pdbx_formal_charge');
    const cell = (row: CifToken[], index: number): string => (index >= 0 ? cifTokenValue(row[index]).trim() : '');
    const normIns = (v: string): string => (v === '.' || v === '?' ? '' : v);

    const rows: CifToken[][] = [];
    while (!valueEnd()) {
      if (i + headers.length > tokens.length) throw new Error('mmCIF atom_site loop ends mid-row.');
      const row = tokens.slice(i, i + headers.length);
      i += headers.length;
      rows.push(row);
    }

    const findUpdate = (row: CifToken[]): SourceFormalChargeUpdate | undefined => {
      const symbol = cell(row, cType).toUpperCase();
      if (symbol === 'H' || symbol === 'D') return undefined;
      const fieldsMatch = (u: SourceFormalChargeUpdate): boolean => {
        const names = [cell(row, cAuthName), cell(row, cLabelName)];
        if (!names.includes(u.name)) return false;
        const seqs = [cell(row, cAuthSeq), cell(row, cLabelSeq)];
        if (!seqs.some((s) => s === String(u.resSeq) || Number.parseInt(s, 10) === u.resSeq)) return false;
        const chains = [cell(row, cAuthChain), cell(row, cLabelChain)];
        if (!chains.includes(u.chain)) return false;
        return normIns(cell(row, cIns)) === (u.insCode || '').trim();
      };
      if (cId >= 0) {
        const rowId = Number.parseInt(cell(row, cId), 10);
        const byId = updates.find((u) => u.id !== undefined && u.id > 0 && u.id === rowId && fieldsMatch(u));
        if (byId) return byId;
      }
      return updates.find(fieldsMatch);
    };

    let updated = 0;
    const edits: { pos: number; start?: number; end?: number; text: string }[] = [];
    const lastTag = tagTokens[tagTokens.length - 1]!;
    for (const row of rows) {
      const u = findUpdate(row);
      if (cCharge >= 0) {
        if (!u) continue;
        const desired = String(u.charge);
        if (cell(row, cCharge) === desired) continue;
        edits.push({ pos: row[cCharge]!.start, start: row[cCharge]!.start, end: row[cCharge]!.end, text: desired });
        updated++;
      } else {
        // Missing column: insert desired charge for target rows, '?' default for all others.
        const value = u ? String(u.charge) : '?';
        if (u) updated++;
        edits.push({ pos: row[row.length - 1]!.end, text: ` ${value}` });
      }
    }
    if (cCharge < 0 && updated > 0) {
      edits.push({ pos: lastTag.end, text: '\n_atom_site.pdbx_formal_charge' });
    }
    edits.sort((a, b) => b.pos - a.pos);
    let text = sourceText;
    for (const e of edits) {
      const start = e.start ?? e.pos;
      const end = e.end ?? e.pos;
      text = `${text.slice(0, start)}${e.text}${text.slice(end)}`;
    }
    return { text, updated };
  }
  throw new Error('No _atom_site loop found in mmCIF source.');
}

export function coordVecsMatch(a: Vec3, b: Vec3, tolerance = 0.0005): boolean {
  return Math.abs(a[0] - b[0]) <= tolerance && Math.abs(a[1] - b[1]) <= tolerance && Math.abs(a[2] - b[2]) <= tolerance;
}

// ---------------------------------------------------------------------------
// Hydrogen addition (`h_add`): append new hydrogen rows to a stored source.

/** One new hydrogen atom to append, in the source's original coordinate frame. */
export interface SourceHydrogen {
  /** Parent heavy-atom serial (`_atom_site.id`), 0 when absent. */
  parentId: number;
  parentName: string;
  chain: string;
  resSeq: number;
  insCode: string;
  resn: string;
  name: string;
  altloc?: string;
  x: number;
  y: number;
  z: number;
  polymer: boolean;
  solvent: boolean;
}

export function addHydrogensToSource(
  format: 'pdb' | 'mmcif' | 'unknown',
  sourceText: string,
  hydrogens: ReadonlyArray<SourceHydrogen>,
): { text: string; added: number } {
  if (hydrogens.length === 0) return { text: sourceText, added: 0 };
  if (format === 'pdb') return addPdbHydrogens(sourceText, hydrogens);
  if (format === 'mmcif') return addCifHydrogens(sourceText, hydrogens);
  throw new Error('Hydrogen addition supports PDB and mmCIF structures only.');
}

function addPdbHydrogens(sourceText: string, hydrogens: ReadonlyArray<SourceHydrogen>): { text: string; added: number } {
  const lines = sourceText.split('\n');
  let maxSerial = 0;
  let insertAt = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const record = lines[i].slice(0, 6);
    if (record === 'ATOM  ' || record === 'HETATM') {
      const serial = Number.parseInt(lines[i].slice(6, 11).trim(), 10);
      if (Number.isFinite(serial)) maxSerial = Math.max(maxSerial, serial);
    } else if (insertAt === lines.length && /^END/.test(record)) {
      insertAt = i;
    }
  }
  const added: string[] = [];
  let serial = maxSerial;
  for (const h of hydrogens) {
    serial++;
    const record = h.polymer ? 'ATOM  ' : 'HETATM';
    const name = h.name.length >= 4 ? h.name.slice(0, 4) : ` ${h.name.padEnd(3)}`;
    const alt = (h.altloc || ' ').slice(0, 1);
    const resn = h.resn.slice(0, 3).padStart(3);
    const chain = (h.chain || ' ').slice(0, 1);
    const resSeq = String(h.resSeq).padStart(4).slice(-4);
    const ins = (h.insCode || ' ').slice(0, 1);
    added.push(
      `${record}${String(serial).padStart(5)} ${name}${alt}${resn} ${chain}${resSeq}${ins}   ` +
        `${formatPdbCoord(h.x)}${formatPdbCoord(h.y)}${formatPdbCoord(h.z)}` +
        `  1.00  0.00          ${'H'.padStart(2)}`,
    );
  }
  lines.splice(insertAt, 0, ...added);
  return { text: lines.join('\n'), added: added.length };
}

function cifQuote(value: string): string {
  if (value === '') return '.';
  if (/[\s'"#]/.test(value) || value.startsWith('_') || value.startsWith('$') || /^(loop_|stop_|global_|data_|save_)/i.test(value)) {
    return value.includes("'") ? `"${value}"` : `'${value}'`;
  }
  return value;
}

function addCifHydrogens(sourceText: string, hydrogens: ReadonlyArray<SourceHydrogen>): { text: string; added: number } {
  const tokens = tokenizeCif(sourceText);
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
    if (headers.length === 0) throw new Error('mmCIF loop_ without column tags; cannot add hydrogens safely.');
    const lower = headers.map((h) => h.toLowerCase());
    const valueEnd = (): boolean => i >= tokens.length || isReservedWord(tokens[i]) || isTag(tokens[i]);
    if (!lower.some((h) => h.startsWith('_atom_site.'))) {
      while (!valueEnd()) i++;
      continue;
    }
    const col = (name: string): number => lower.indexOf(name);
    const cId = col('_atom_site.id');
    const cType = col('_atom_site.type_symbol');
    const cLabelName = col('_atom_site.label_atom_id');
    const cAuthName = col('_atom_site.auth_atom_id');
    const cAuthSeq = col('_atom_site.auth_seq_id');
    const cLabelSeq = col('_atom_site.label_seq_id');
    const cAuthChain = col('_atom_site.auth_asym_id');
    const cLabelChain = col('_atom_site.label_asym_id');
    const cX = col('_atom_site.cartn_x');
    const cY = col('_atom_site.cartn_y');
    const cZ = col('_atom_site.cartn_z');
    if (cType < 0 || cX < 0 || cY < 0 || cZ < 0 || (cLabelName < 0 && cAuthName < 0)) {
      throw new Error('mmCIF atom_site loop lacks required columns; cannot add hydrogens safely.');
    }
    const rows: CifToken[][] = [];
    while (!valueEnd()) {
      if (i + headers.length > tokens.length) {
        throw new Error('mmCIF atom_site loop ends mid-row; cannot add hydrogens safely.');
      }
      const row = tokens.slice(i, i + headers.length);
      for (const t of row) {
        if (isReservedWord(t) || isTag(t)) {
          throw new Error('mmCIF atom_site row is interrupted by a tag or reserved word; cannot add hydrogens safely.');
        }
      }
      rows.push(row);
      i += headers.length;
    }
    if (rows.length === 0) throw new Error('mmCIF atom_site loop is empty; cannot add hydrogens.');
    const cell = (row: CifToken[], index: number): string => (index >= 0 ? cifTokenValue(row[index]) : '');
    let maxId = 0;
    for (const row of rows) {
      const id = Number.parseInt(cell(row, cId).trim(), 10);
      if (Number.isFinite(id)) maxId = Math.max(maxId, id);
    }
    const findParent = (h: SourceHydrogen): CifToken[] | null => {
      if (h.parentId > 0 && cId >= 0) {
        const byId = rows.find((row) => cell(row, cId).trim() === String(h.parentId));
        if (byId) return byId;
      }
      return (
        rows.find((row) => {
          const names = [cell(row, cAuthName).trim(), cell(row, cLabelName).trim()];
          if (!names.includes(h.parentName)) return false;
          const seqs = [cell(row, cAuthSeq).trim(), cell(row, cLabelSeq).trim()];
          if (!seqs.includes(String(h.resSeq))) return false;
          const chains = [cell(row, cAuthChain).trim(), cell(row, cLabelChain).trim()];
          return chains.includes(h.chain);
        }) ?? null
      );
    };
    const newRows: string[] = [];
    let id = maxId;
    for (const h of hydrogens) {
      const parent = findParent(h);
      if (!parent) {
        throw new Error(`mmCIF source has no atom row matching hydrogen parent '${h.parentName}' (${h.chain}:${h.resSeq}); cannot add hydrogens safely.`);
      }
      id++;
      const values = parent.map((t) => cifTokenValue(t));
      const set = (index: number, value: string): void => {
        if (index >= 0) values[index] = value;
      };
      set(cId, String(id));
      set(cType, 'H');
      set(cLabelName, h.name);
      set(cAuthName, h.name);
      set(col('_atom_site.label_alt_id'), h.altloc || '.');
      set(cX, formatCifCoord(h.x));
      set(cY, formatCifCoord(h.y));
      set(cZ, formatCifCoord(h.z));
      set(col('_atom_site.occupancy'), '1.00');
      set(col('_atom_site.b_iso_or_equiv'), '0.00');
      set(col('_atom_site.group_pdb'), h.polymer || h.solvent ? 'ATOM' : 'HETATM');
      set(col('_atom_site.pdbx_formal_charge'), '?');
      newRows.push(values.map(cifQuote).join(' '));
    }
    const lastRow = rows[rows.length - 1];
    const insertPos = lastRow[lastRow.length - 1].end;
    const text = `${sourceText.slice(0, insertPos)}\n${newRows.join('\n')}${sourceText.slice(insertPos)}`;
    return { text, added: newRows.length };
  }
  throw new Error('No _atom_site loop found in mmCIF source.');
}