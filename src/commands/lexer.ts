/** Command lexing helpers: comments, statements and top-level comma splitting. */

/**
 * `#` starts a comment unless it opens a `#rgb` / `#rrggbb` color literal in
 * argument position — the color syntax the command handlers accept.
 */
function isHexColorAt(line: string, index: number): boolean {
  if (index > 0 && !/[\s,([{]/.test(line[index - 1])) return false;
  return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})(?![0-9a-zA-Z_])/.test(line.slice(index));
}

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
    if (ch === '#' && !isHexColorAt(line, i)) return line.slice(0, i);
  }
  return line;
}

export interface ScriptStatement {
  /** Statement text without surrounding whitespace/comments. */
  line: string;
  /** 1-based source line number. */
  lineNumber: number;
  /** 1-based column of the first non-whitespace character on that line. */
  column: number;
}

function splitLineStatements(raw: string): { text: string; offset: number }[] {
  const out: { text: string; offset: number }[] = [];
  const push = (start: number, end: number): void => {
    const segment = raw.slice(start, end);
    const stripped = segment.trim();
    if (!stripped) return;
    out.push({ text: stripped, offset: start + segment.indexOf(stripped) });
  };
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\') {
        // Skip the escaped character. A trailing backslash leaves the quote
        // open, and the remaining statement is still emitted below so the
        // parser reports the unterminated literal instead of dropping the line.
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
    if (ch === '#' && !isHexColorAt(raw, i)) {
      // Rest of the line is a comment; terminate the current statement.
      push(start, i);
      return out;
    }
    if (ch === ';') {
      push(start, i);
      start = i + 1;
    }
  }
  push(start, raw.length);
  return out;
}

/**
 * Split a multi-line script into non-empty statements, supporting several
 * statements per line separated by top-level semicolons. Comments start with
 * `#` outside quotes. Line and column are 1-based for error reporting.
 */
export function splitScriptLines(text: string): ScriptStatement[] {
  const out: ScriptStatement[] = [];
  const lines = text.split(/\r?\n/);
  for (let li = 0; li < lines.length; li++) {
    for (const part of splitLineStatements(lines[li])) {
      out.push({ line: part.text, lineNumber: li + 1, column: part.offset + 1 });
    }
  }
  return out;
}

/** Split a script into non-empty statements (comments stripped, semicolons split). */
export function splitStatements(text: string): string[] {
  return splitScriptLines(text).map((entry) => entry.line);
}

/**
 * Split a command argument list at top-level commas, respecting quotes, parentheses
 * and bracketed lists (e.g. `[0.2, 0.5, 0.9]`). Never a naive `split(',')`.
 */
export class CommandLexError extends Error {
  readonly position: number;
  constructor(message: string, position: number) {
    super(message);
    this.name = 'CommandLexError';
    this.position = position;
  }
}

export function splitArgs(rest: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: string | null = null;
  let quoteStart = -1;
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
      quoteStart = i;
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
  if (quote) throw new CommandLexError('Unterminated string literal in command arguments', Math.max(0, quoteStart));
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
