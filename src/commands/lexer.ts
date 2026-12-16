/** Command lexing helpers: comments, statements and top-level comma splitting. */

export function stripComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

/** Split a script into non-empty statements (one per line, comments stripped). */
export function splitStatements(text: string): string[] {
  const out: string[] = [];
  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    const line = stripComment(raw).trim();
    if (line) out.push(line);
  }
  return out;
}

/**
 * Split a command argument list at top-level commas, respecting quotes, parentheses
 * and bracketed lists (e.g. `[0.2, 0.5, 0.9]`). Never a naive `split(',')`.
 */
export function splitArgs(rest: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: string | null = null;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < rest.length) {
        current += rest[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '{') brace++;
    else if (ch === '}') brace = Math.max(0, brace - 1);
    if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) {
      args.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (quote) throw new Error('Unterminated string literal in command arguments');
  if (paren !== 0 || bracket !== 0 || brace !== 0) {
    throw new Error('Unbalanced parentheses or brackets in command arguments');
  }
  args.push(current.trim());
  // Drop a single trailing empty argument produced by a trailing comma.
  if (args.length > 1 && args[args.length - 1] === '') args.pop();
  return args;
}

/** Remove one layer of surrounding quotes and unescape the content. */
export function unquote(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length >= 2) {
    const q = trimmed[0];
    if ((q === '"' || q === "'") && trimmed[trimmed.length - 1] === q) {
      let out = '';
      for (let i = 1; i < trimmed.length - 1; i++) {
        const ch = trimmed[i];
        if (ch === '\\' && i + 1 < trimmed.length - 1) out += trimmed[++i];
        else out += ch;
      }
      return out;
    }
  }
  return trimmed;
}

export function quoteWord(value: string): string {
  if (/^[A-Za-z0-9_.\-]+$/.test(value)) return value;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}
