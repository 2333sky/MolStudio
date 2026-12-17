/**
 * mmCIF files are parsed into atoms by Mol* (single extraction source). This
 * module only provides the pure pre-scan needed for metadata/warnings; Mol*'s
 * default `createModel` builds only the first model of a multi-model file.
 */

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
 * Counts the distinct `_atom_site.pdbx_PDB_model_num` values in an mmCIF
 * text. Returns 0 when the file has no `_atom_site` model-number column.
 */
export function detectMmcifModelCount(text: string): number {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim() !== 'loop_') continue;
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
      const t = lines[j]!.trim();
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
      if (value !== '?' && value !== '.') models.add(value);
    }
    if (models.size > 0) return models.size;
    i = j - 1;
  }
  return 0;
}
