/**
 * mmCIF model-count inspection.
 *
 * `detectMmcifModelCountAsync` uses Mol*'s own `CIF.parseText` parser (full
 * PDBx/mmCIF spec). `detectMmcifModelCount` provides a synchronous fallback
 * (respecting `;...;` multiline blocks) for synchronous callers/tests.
 */
import { CIF } from 'molstar/lib/mol-io/reader/cif.js';

/**
 * Counts the distinct `_atom_site.pdbx_PDB_model_num` values in an mmCIF
 * text using Mol*'s CIF parser. Returns 0 when the file has no `_atom_site`
 * model-number column or cannot be parsed.
 */
export async function detectMmcifModelCountAsync(text: string): Promise<number> {
  const parsed = await CIF.parseText(text).run();
  if (parsed.isError) return 0;
  for (const block of parsed.result.blocks) {
    const atomSite = block.categories.atom_site;
    if (!atomSite) continue;
    const field = atomSite.getField('pdbx_PDB_model_num');
    if (!field) continue;
    const models = new Set<string>();
    for (let i = 0; i < field.rowCount; i++) {
      if (field.valueKind(i) !== 0) continue; // skip '.' and '?'
      const value = field.str(i);
      if (value) models.add(value);
    }
    if (models.size > 0) return models.size;
  }
  return 0;
}

function tokenizeCifLine(line: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i]!)) i++;
    if (i >= line.length) break;
    const ch = line[i]!;
    if (ch === '#') break;
    if (ch === "'" || ch === '"') {
      i++;
      const start = i;
      while (i < line.length) {
        if (line[i] === ch && (i + 1 >= line.length || /\s/.test(line[i + 1]!))) break;
        i++;
      }
      tokens.push(line.slice(start, i));
      if (i < line.length) i++;
      continue;
    }
    const start = i;
    while (i < line.length && !/\s/.test(line[i]!)) i++;
    tokens.push(line.slice(start, i));
  }
  return tokens;
}

function endsLoop(trimmed: string): boolean {
  return (
    trimmed.startsWith('#') ||
    trimmed.startsWith('_') ||
    trimmed === 'loop_' ||
    /^(data_|save_|stop_|global_)/.test(trimmed)
  );
}

/**
 * Synchronous `_atom_site.pdbx_PDB_model_num` counter (skips `;...;` multiline
 * text blocks). Prefer `detectMmcifModelCountAsync` when an async call is
 * available so Mol*'s full CIF parser is used directly.
 */
export function detectMmcifModelCount(text: string): number {
  const lines = text.split(/\r?\n/);
  let inMultiline = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (raw.startsWith(';')) {
      inMultiline = !inMultiline;
      continue;
    }
    if (inMultiline) continue;
    if (raw.trim() !== 'loop_') continue;
    const tags: string[] = [];
    let j = i + 1;
    while (j < lines.length) {
      const t = lines[j]!.trim();
      if (!t.startsWith('_')) break;
      tags.push(t.split(/\s+/, 1)[0]!);
      j++;
    }
    const col = tags.indexOf('_atom_site.pdbx_PDB_model_num');
    if (col < 0) {
      i = j - 1;
      continue;
    }
    const width = tags.length;
    const tokens: string[] = [];
    while (j < lines.length) {
      const line = lines[j]!;
      if (line.startsWith(';')) {
        // Consume multiline text field as one token.
        j++;
        while (j < lines.length && !lines[j]!.startsWith(';')) j++;
        tokens.push('');
        j++;
        continue;
      }
      const t = line.trim();
      if (!t) {
        j++;
        continue;
      }
      if (endsLoop(t)) break;
      tokens.push(...tokenizeCifLine(t));
      j++;
    }
    const models = new Set<string>();
    for (let k = col; k < tokens.length; k += width) {
      const value = tokens[k]!;
      if (value && value !== '?' && value !== '.') models.add(value);
    }
    if (models.size > 0) return models.size;
    i = j - 1;
  }
  return 0;
}
