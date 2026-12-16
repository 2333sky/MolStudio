/** PyMOL-style selection expressions: lexer, recursive-descent parser and AST. */

export interface ResiPoint {
  seq: number;
  ins?: string;
}

export type ResiTerm =
  | { kind: 'single'; start: ResiPoint }
  | { kind: 'range'; start: ResiPoint; end: ResiPoint };

export type SelectionExpr =
  | { kind: 'all' }
  | { kind: 'polymer' }
  | { kind: 'organic' }
  | { kind: 'solvent' }
  | { kind: 'chain'; values: string[] }
  | { kind: 'resi'; terms: ResiTerm[] }
  | { kind: 'resn'; values: string[] }
  | { kind: 'name'; values: string[] }
  | { kind: 'elem'; values: string[] }
  | { kind: 'object'; values: string[] }
  | { kind: 'and'; left: SelectionExpr; right: SelectionExpr }
  | { kind: 'or'; left: SelectionExpr; right: SelectionExpr }
  | { kind: 'not'; expr: SelectionExpr }
  | { kind: 'byres'; expr: SelectionExpr }
  | { kind: 'around'; target: SelectionExpr; distance: number }
  | { kind: 'within'; selection: SelectionExpr; distance: number; target: SelectionExpr }
  | { kind: 'named'; name: string };

export class SelectionParseError extends Error {
  readonly position: number;
  constructor(message: string, position: number) {
    super(message);
    this.name = 'SelectionParseError';
    this.position = position;
  }
}

type TokType = 'word' | 'lparen' | 'rparen' | 'plus';
interface Tok {
  type: TokType;
  value: string;
  pos: number;
  quoted?: boolean;
}

const VALUE_ALIASES: Record<string, 'chain' | 'resi' | 'resn' | 'name' | 'elem' | 'object' | null> = {
  chain: 'chain', 'c.': 'chain',
  resi: 'resi', 'i.': 'resi', resid: 'resi', residue: 'resi', residu: 'resi',
  resn: 'resn', 'r.': 'resn', resname: 'resn',
  name: 'name', 'n.': 'name',
  elem: 'elem', 'e.': 'elem',
  object: 'object', obj: 'object',
};
const STOP_WORDS = new Set([
  'and', 'or', 'not', 'within', 'around', 'of', 'to', 'byres', 'byresidue', 'br.',
  'near_to', 'bycalpha', 'bca.', 'w.', 'a.',
  'all', 'polymer', 'organic', 'solvent', 'chain', 'c.', 'resi', 'i.', 'resid',
  'residue', 'resn', 'r.', 'resname', 'name', 'n.', 'elem', 'e.', 'object', 'obj',
]);

function tokenize(source: string): Tok[] {
  const tokens: Tok[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen', value: '(', pos: i });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen', value: ')', pos: i });
      i++;
      continue;
    }
    if (ch === '+') {
      tokens.push({ type: 'plus', value: '+', pos: i });
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i++;
      let value = '';
      let closed = false;
      while (i < source.length) {
        const c = source[i];
        if (c === '\\' && i + 1 < source.length) {
          value += source[i + 1];
          i += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          i++;
          break;
        }
        value += c;
        i++;
      }
      if (!closed) throw new SelectionParseError('Unterminated string in selection expression', start);
      tokens.push({ type: 'word', value, pos: start, quoted: true });
      continue;
    }
    const start = i;
    while (i < source.length) {
      const c = source[i];
      if (/\s/.test(c) || c === '(' || c === ')' || c === '+') break;
      i++;
    }
    tokens.push({ type: 'word', value: source.slice(start, i), pos: start });
  }
  return tokens;
}

function isStop(tok: Tok): boolean {
  if (tok.type !== 'word') return true;
  if (tok.quoted) return false;
  return STOP_WORDS.has(tok.value.toLowerCase());
}

class Parser {
  private i = 0;
  constructor(private readonly tokens: Tok[], private readonly sourceLength: number) {}

  private peek(): Tok | undefined {
    return this.tokens[this.i];
  }

  private next(): Tok | undefined {
    return this.tokens[this.i++];
  }

  private eofPos(): number {
    return this.sourceLength;
  }

  private isWord(tok: Tok | undefined, word: string): boolean {
    return !!tok && tok.type === 'word' && !tok.quoted && tok.value.toLowerCase() === word;
  }

  private fail(tok: Tok | undefined, message: string): never {
    throw new SelectionParseError(message, tok ? tok.pos : this.eofPos());
  }

  private expectWord(): Tok {
    const tok = this.next();
    if (!tok || tok.type !== 'word') this.fail(tok, 'Expected a value in selection expression');
    return tok;
  }

  parse(): SelectionExpr {
    if (!this.tokens.length) throw new SelectionParseError('Empty selection expression', 0);
    const expr = this.parseOr();
    const rest = this.peek();
    if (rest) this.fail(rest, `Unexpected token '${rest.value}' in selection expression`);
    return expr;
  }

  private parseOr(): SelectionExpr {
    let left = this.parseAnd();
    for (;;) {
      const tok = this.peek();
      if (this.isWord(tok, 'or')) {
        this.next();
        const right = this.parseAnd();
        left = { kind: 'or', left, right };
      } else if (tok && tok.type === 'word' && !tok.quoted && tok.value === '|') {
        this.next();
        const right = this.parseAnd();
        left = { kind: 'or', left, right };
      } else break;
    }
    return left;
  }

  private parseAnd(): SelectionExpr {
    let left = this.parseNot();
    for (;;) {
      const tok = this.peek();
      if (this.isWord(tok, 'and')) {
        this.next();
        const right = this.parseNot();
        left = { kind: 'and', left, right };
      } else if (tok && tok.type === 'word' && !tok.quoted && tok.value === '&') {
        this.next();
        const right = this.parseNot();
        left = { kind: 'and', left, right };
      } else break;
    }
    return left;
  }

  private parseNot(): SelectionExpr {
    const tok = this.peek();
    if (this.isWord(tok, 'not') || (tok && tok.type === 'word' && !tok.quoted && tok.value === '!')) {
      this.next();
      const expr = this.parseNot();
      return { kind: 'not', expr };
    }
    return this.parseCompare();
  }

  private parseCompare(): SelectionExpr {
    const left = this.parseByres();
    const tok = this.peek();
    if (this.isWord(tok, 'within') || this.isWord(tok, 'near_to')) {
      const nearTo = this.isWord(tok, 'near_to');
      this.next();
      const distance = this.parseNumber();
      const ofTok = this.peek();
      if (!this.isWord(ofTok, 'of')) this.fail(ofTok, "Expected 'of' after within-distance (e.g. within 5 of ligand)");
      this.next();
      const target = this.parseByres();
      void nearTo;
      return { kind: 'within', selection: left, distance, target };
    }
    return left;
  }

  private parseByres(): SelectionExpr {
    const tok = this.peek();
    if (this.isWord(tok, 'byres') || this.isWord(tok, 'byresidue') || this.isWord(tok, 'br.')) {
      this.next();
      const expr = this.parseByres();
      return { kind: 'byres', expr };
    }
    if (this.isWord(tok, 'bymolecule') || this.isWord(tok, 'bymol')) {
      this.fail(tok, "Operator 'bymolecule' is not supported in MolStudio P0");
    }
    return this.parseAround();
  }

  private parseAround(): SelectionExpr {
    let base = this.parsePrimary();
    for (;;) {
      const tok = this.peek();
      if (this.isWord(tok, 'around') || this.isWord(tok, 'a.')) {
        this.next();
        const distance = this.parseNumber();
        base = { kind: 'around', target: base, distance };
      } else break;
    }
    return base;
  }

  private parseNumber(): number {
    const tok = this.expectWord();
    if (tok.quoted || !/^[0-9]*\.?[0-9]+$/.test(tok.value)) {
      this.fail(tok, `Expected a non-negative number, got '${tok.value}'`);
    }
    return Number.parseFloat(tok.value);
  }

  private parseValueList(): string[] {
    const values: string[] = [];
    for (;;) {
      const tok = this.peek();
      if (!tok || tok.type === 'rparen') break;
      if (tok.type === 'plus') {
        if (!values.length) this.fail(tok, "Unexpected '+' in selection expression");
        this.next();
        const v = this.expectWord();
        values.push(v.value);
        continue;
      }
      if (tok.type !== 'word') break;
      if (isStop(tok)) break;
      if (!values.length) {
        this.next();
        values.push(tok.value);
        continue;
      }
      // Another bare word directly after a value: allow PyMOL-style space-separated lists
      // only when separated by '+' is not used; in practice parser keeps it as part of list.
      const prev = this.tokens[this.i - 1];
      if (prev && prev.type === 'plus') {
        this.next();
        values.push(tok.value);
        continue;
      }
      // Stop so that a bare named selection can not silently be swallowed.
      break;
    }
    if (!values.length) this.fail(this.peek(), 'Expected at least one value after selector');
    return values;
  }

  private parsePrimary(): SelectionExpr {
    const tok = this.next();
    if (!tok) this.fail(tok, 'Unexpected end of selection expression');
    if (tok.type === 'lparen') {
      const expr = this.parseOr();
      const close = this.next();
      if (!close || close.type !== 'rparen') this.fail(close, "Missing closing ')' in selection expression");
      return expr;
    }
    if (tok.type === 'rparen') this.fail(tok, "Unexpected ')' in selection expression");
    if (tok.type === 'plus') this.fail(tok, "Unexpected '+' in selection expression");
    if (tok.quoted) return { kind: 'named', name: tok.value };
    const lower = tok.value.toLowerCase();
    if (lower === 'all') return { kind: 'all' };
    if (lower === 'polymer' || lower === 'protein') return { kind: 'polymer' };
    if (lower === 'organic') return { kind: 'organic' };
    if (lower === 'solvent') return { kind: 'solvent' };
    if (lower === 'none') return { kind: 'not', expr: { kind: 'all' } };
    const selKind = VALUE_ALIASES[lower];
    if (selKind) {
      const values = this.parseValueList();
      if (selKind === 'resi') {
        const terms: ResiTerm[] = [];
        for (const v of values) {
          const term = parseResiTerm(v);
          if (!term) this.fail(tok, `Invalid residue identifier '${v}'`);
          terms.push(term);
        }
        return { kind: 'resi', terms };
      }
      return { kind: selKind, values } as SelectionExpr;
    }
    if (lower === 'byres' || lower === 'byresidue' || lower === 'br.' || lower === 'within' || lower === 'around' || lower === 'a.' || lower === 'w.' || lower === 'of' || lower === 'and' || lower === 'or' || lower === 'not') {
      this.fail(tok, `Unexpected operator '${tok.value}' in selection expression`);
    }
    if (tok.value === '!') this.fail(tok, "Unexpected '!' in selection expression");
    return { kind: 'named', name: tok.value };
  }
}

function parsePoint(v: string): ResiPoint | null {
  const m = /^(-?\d+)([A-Za-z])?$/.exec(v);
  if (!m) return null;
  const seq = Number.parseInt(m[1], 10);
  if (!Number.isFinite(seq)) return null;
  return { seq, ins: m[2] ? m[2].toUpperCase() : undefined };
}

export function parseResiTerm(value: string): ResiTerm | null {
  const range = /^(\d+)([A-Za-z])?-(\d+)([A-Za-z])?$/.exec(value);
  if (range) {
    const start = parsePoint(range[1] + (range[2] ?? ''));
    const end = parsePoint(range[3] + (range[4] ?? ''));
    if (!start || !end) return null;
    return { kind: 'range', start, end };
  }
  const single = parsePoint(value);
  if (single) return { kind: 'single', start: single };
  return null;
}

export function parseSelection(source: string): SelectionExpr {
  const trimmed = source.trim();
  if (!trimmed) throw new SelectionParseError('Empty selection expression', 0);
  const tokens = tokenize(trimmed);
  return new Parser(tokens, trimmed.length).parse();
}

/** A compact, unambiguous rendering of the AST for UI expression display. */
export function formatSelection(expr: SelectionExpr): string {
  switch (expr.kind) {
    case 'all': return 'all';
    case 'polymer': return 'polymer';
    case 'organic': return 'organic';
    case 'solvent': return 'solvent';
    case 'chain': return `chain ${expr.values.join('+')}`;
    case 'resi': return `resi ${expr.terms.map((t) => t.kind === 'single' ? pointText(t.start) : `${pointText(t.start)}-${pointText(t.end)}`).join('+')}`;
    case 'resn': return `resn ${expr.values.join('+')}`;
    case 'name': return `name ${expr.values.join('+')}`;
    case 'elem': return `elem ${expr.values.join('+')}`;
    case 'object': return `object ${expr.values.join('+')}`;
    case 'and': return `(${formatSelection(expr.left)} and ${formatSelection(expr.right)})`;
    case 'or': return `(${formatSelection(expr.left)} or ${formatSelection(expr.right)})`;
    case 'not': return `not (${formatSelection(expr.expr)})`;
    case 'byres': return `byres (${formatSelection(expr.expr)})`;
    case 'around': return `(${formatSelection(expr.target)} around ${expr.distance})`;
    case 'within': return `(${formatSelection(expr.selection)} within ${expr.distance} of ${formatSelection(expr.target)})`;
    case 'named': return expr.name;
  }
}

function pointText(p: ResiPoint): string {
  return `${p.seq}${p.ins ?? ''}`;
}
