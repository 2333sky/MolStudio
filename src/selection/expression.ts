/** PyMOL-style selection expressions: lexer, recursive-descent parser and AST. */
import { SelectionError } from './errors';

export interface ResiPoint {
  seq: number;
  ins?: string;
}

export type ResiTerm =
  | { kind: 'single'; start: ResiPoint }
  | { kind: 'range'; start: ResiPoint; end: ResiPoint };

export interface IdTerm {
  kind: 'single';
  start: number;
}
export interface IdRangeTerm {
  kind: 'range';
  start: number;
  end: number;
}
export type IdRange = IdTerm | IdRangeTerm;

export type ComparisonOp = '<' | '<=' | '>' | '>=' | '=';

export type SelectionExpr =
  | { kind: 'all' }
  | { kind: 'polymer' }
  | { kind: 'protein' }
  | { kind: 'nucleic' }
  | { kind: 'dna' }
  | { kind: 'rna' }
  | { kind: 'backbone' }
  | { kind: 'sidechain' }
  | { kind: 'organic' }
  | { kind: 'inorganic' }
  | { kind: 'metals' }
  | { kind: 'hetatm' }
  | { kind: 'hydro' }
  | { kind: 'solvent' }
  | { kind: 'chain'; values: string[] }
  | { kind: 'segi'; values: string[] }
  | { kind: 'alt'; values: string[] }
  | { kind: 'ss'; values: string[] }
  | { kind: 'resi'; terms: ResiTerm[] }
  | { kind: 'resn'; values: string[] }
  | { kind: 'name'; values: string[] }
  | { kind: 'elem'; values: string[] }
  | { kind: 'object'; values: string[] }
  | { kind: 'id'; terms: IdRange[] }
  | { kind: 'b'; op: ComparisonOp; value: number }
  | { kind: 'q'; op: ComparisonOp; value: number }
  | { kind: 'path'; raw: string; object?: string; segi?: string; chain?: string; resi?: ResiTerm; name?: string }
  | { kind: 'and'; left: SelectionExpr; right: SelectionExpr }
  | { kind: 'or'; left: SelectionExpr; right: SelectionExpr }
  | { kind: 'not'; expr: SelectionExpr }
  | { kind: 'byres'; expr: SelectionExpr }
  | { kind: 'bychain'; expr: SelectionExpr }
  | { kind: 'byobject'; expr: SelectionExpr }
  | { kind: 'bymolecule'; expr: SelectionExpr }
  | { kind: 'around'; expr: SelectionExpr; distance: number }
  | { kind: 'expand'; expr: SelectionExpr; distance: number }
  | { kind: 'within'; selection: SelectionExpr; distance: number; target: SelectionExpr }
  | { kind: 'near_to'; selection: SelectionExpr; distance: number; target: SelectionExpr }
  | { kind: 'neighbor'; expr: SelectionExpr }
  | { kind: 'bound_to'; expr: SelectionExpr }
  | { kind: 'named'; name: string };

export class SelectionParseError extends SelectionError {
  readonly position: number;
  constructor(message: string, position: number) {
    super(message);
    this.name = 'SelectionParseError';
    this.position = position;
  }
}

type TokType = 'word' | 'lparen' | 'rparen' | 'plus' | 'symbol' | 'op';
interface Tok {
  type: TokType;
  value: string;
  pos: number;
  quoted?: boolean;
}

type ValueField = 'chain' | 'segi' | 'alt' | 'ss' | 'resi' | 'resn' | 'name' | 'elem' | 'object';

const VALUE_ALIASES: Record<string, ValueField | null> = {
  chain: 'chain', 'c.': 'chain',
  segi: 'segi', 's.': 'segi',
  alt: 'alt', 'alt.': 'alt',
  ss: 'ss',
  resi: 'resi', 'i.': 'resi', resid: 'resi', residue: 'resi', residu: 'resi',
  resn: 'resn', 'r.': 'resn', resname: 'resn',
  name: 'name', 'n.': 'name',
  elem: 'elem', 'e.': 'elem',
  object: 'object', obj: 'object', 'obj.': 'object', model: 'object', 'm.': 'object',
};

// Operators/reserved words that can never be used as an unquoted value or start
// an implicit-OR operand.
const OPERATOR_WORDS = new Set([
  'and', 'or', 'not', 'within', 'near_to', 'nto.', 'w.', 'of', 'to',
  'around', 'a.', 'expand', 'x.', 'byres', 'byresidue', 'br.',
  'bychain', 'bc.', 'byobject', 'bo.', 'bymolecule', 'bymol', 'bm.',
  'neighbor', 'nbr.', 'bound_to', 'bto.',
]);

// Explicitly unsupported PyMOL syntax: fail loudly instead of silently treating
// the token as a named selection.
const UNSUPPORTED_TOKENS = new Set([
  'byfragment', 'byring', 'bycell', 'bycalpha', 'bca.',
  'extend', 'xt.', 'gap', 'beyond', 'be.', 'index', 'idx.', 'rank',
  'pepseq', 'ps.', 'label', 'stereo', 'pc.', 'fc.', 'p.',
  'tt.', 'nt.', 'don.', 'acc.', 'first', 'last', 'enabled', 'in', 'like',
  'polymer.protein', 'polymer.nucleic',
  'style', 'state', 'x', 'y', 'z',
]);

const COMPARISON_OPS = new Set(['<', '<=', '>', '>=', '=']);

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
    if (ch === '&' || ch === '|' || ch === '!') {
      tokens.push({ type: 'symbol', value: ch, pos: i });
      i++;
      continue;
    }
    if (ch === '<' || ch === '>' || ch === '=') {
      const start = i;
      if (i + 1 < source.length && source[i + 1] === '=') i++;
      tokens.push({ type: 'op', value: source.slice(start, i + 1), pos: start });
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
      if (/\s/.test(c) || c === '(' || c === ')' || c === '+' || c === '&' || c === '|' || c === '!' || c === '<' || c === '>' || c === '=') break;
      i++;
    }
    tokens.push({ type: 'word', value: source.slice(start, i), pos: start });
  }
  return tokens;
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

  private isSymbol(tok: Tok | undefined, symbol: string): boolean {
    return !!tok && tok.type === 'symbol' && tok.value === symbol;
  }

  private isOperator(tok: Tok | undefined): boolean {
    if (!tok || tok.type !== 'word' || tok.quoted) return false;
    return OPERATOR_WORDS.has(tok.value.toLowerCase());
  }

  private fail(tok: Tok | undefined, message: string): never {
    throw new SelectionParseError(message, tok ? tok.pos : this.eofPos());
  }

  private unsupported(tok: Tok): never {
    throw new SelectionParseError(`Unsupported selection token '${tok.value}' at position ${tok.pos}.`, tok.pos);
  }

  parse(): SelectionExpr {
    if (!this.tokens.length) throw new SelectionParseError('Empty selection expression', 0);
    const expr = this.parseOr();
    const rest = this.peek();
    if (rest) this.fail(rest, `Unexpected token '${rest.value}' in selection expression`);
    return expr;
  }

  private canStartExpression(tok: Tok | undefined): boolean {
    if (!tok) return false;
    if (tok.type === 'lparen') return true;
    if (tok.type !== 'word') return false;
    if (tok.quoted) return true;
    const lower = tok.value.toLowerCase();
    if (OPERATOR_WORDS.has(lower) && !['byres', 'byresidue', 'br.', 'bychain', 'bc.', 'byobject', 'bo.', 'neighbor', 'nbr.', 'bound_to', 'bto.', 'not'].includes(lower)) {
      return false;
    }
    return lower !== 'plus' && lower !== 'rparen';
  }

  private parseOr(): SelectionExpr {
    let left = this.parseAnd();
    for (;;) {
      const tok = this.peek();
      if (this.isWord(tok, 'or') || this.isSymbol(tok, '|')) {
        this.next();
        const right = this.parseAnd();
        left = { kind: 'or', left, right };
      } else if (this.canStartExpression(tok)) {
        // PyMOL treats adjacent selections as an implicit OR.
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
      if (this.isWord(tok, 'and') || this.isSymbol(tok, '&')) {
        this.next();
        const right = this.parseNot();
        left = { kind: 'and', left, right };
      } else break;
    }
    return left;
  }

  private parseNot(): SelectionExpr {
    const tok = this.peek();
    if (this.isWord(tok, 'not') || this.isSymbol(tok, '!')) {
      this.next();
      const expr = this.parseNot();
      return { kind: 'not', expr };
    }
    if (this.isWord(tok, 'neighbor') || this.isWord(tok, 'nbr.')) {
      this.next();
      return { kind: 'neighbor', expr: this.parseNot() };
    }
    if (this.isWord(tok, 'bound_to') || this.isWord(tok, 'bto.')) {
      this.next();
      return { kind: 'bound_to', expr: this.parseNot() };
    }
    return this.parseByresAware();
  }

  /** byres/bychain/byobject bind weakly: their operand is a full OR expression. */
  private parseByresAware(): SelectionExpr {
    const tok = this.peek();
    if (this.isWord(tok, 'byres') || this.isWord(tok, 'byresidue') || this.isWord(tok, 'br.')) {
      this.next();
      return { kind: 'byres', expr: this.parseOr() };
    }
    if (this.isWord(tok, 'bychain') || this.isWord(tok, 'bc.')) {
      this.next();
      return { kind: 'bychain', expr: this.parseOr() };
    }
    if (this.isWord(tok, 'byobject') || this.isWord(tok, 'bo.')) {
      this.next();
      return { kind: 'byobject', expr: this.parseOr() };
    }
    if (this.isWord(tok, 'bymolecule') || this.isWord(tok, 'bymol') || this.isWord(tok, 'bm.')) {
      this.next();
      return { kind: 'bymolecule', expr: this.parseOr() };
    }
    return this.parseCompare();
  }

  private parseCompare(): SelectionExpr {
    const first = this.peek();
    if (this.isWord(first, 'within') || this.isWord(first, 'near_to') || this.isWord(first, 'w.') || this.isWord(first, 'nto.')) {
      const kind = this.isWord(first, 'near_to') || this.isWord(first, 'nto.') ? 'near_to' : 'within';
      this.next();
      const distance = this.parseNumber();
      this.expectOf();
      const target = this.parsePostfix();
      return { kind, selection: { kind: 'all' }, distance, target };
    }
    const left = this.parsePostfix();
    const tok = this.peek();
    if (this.isWord(tok, 'within') || this.isWord(tok, 'near_to') || this.isWord(tok, 'w.') || this.isWord(tok, 'nto.')) {
      const kind = this.isWord(tok, 'near_to') || this.isWord(tok, 'nto.') ? 'near_to' : 'within';
      this.next();
      const distance = this.parseNumber();
      this.expectOf();
      const target = this.parsePostfix();
      return { kind, selection: left, distance, target };
    }
    return left;
  }

  private expectOf(): void {
    const ofTok = this.peek();
    if (!this.isWord(ofTok, 'of')) this.fail(ofTok, "Expected 'of' after within-distance (e.g. within 5 of ligand)");
    this.next();
  }

  private parsePostfix(): SelectionExpr {
    let expr = this.parsePrimary();
    for (;;) {
      const tok = this.peek();
      if (this.isWord(tok, 'around') || this.isWord(tok, 'a.')) {
        this.next();
        expr = { kind: 'around', expr, distance: this.parseNumber() };
      } else if (this.isWord(tok, 'expand') || this.isWord(tok, 'x.')) {
        this.next();
        expr = { kind: 'expand', expr, distance: this.parseNumber() };
      } else break;
    }
    return expr;
  }

  private parseNumber(): number {
    const tok = this.next();
    if (!tok || tok.type !== 'word' || tok.quoted || !/^[0-9]+(?:\.[0-9]+)?$/.test(tok.value)) {
      this.fail(tok, `Expected a non-negative number, got '${tok?.value ?? ''}'`);
    }
    return Number.parseFloat(tok.value);
  }

  private parseSignedNumber(): number {
    const tok = this.next();
    if (!tok || tok.type !== 'word' || tok.quoted || !/^-?[0-9]+(?:\.[0-9]+)?$/.test(tok.value)) {
      this.fail(tok, `Expected a number, got '${tok?.value ?? ''}'`);
    }
    return Number.parseFloat(tok.value);
  }

  private isValueToken(tok: Tok | undefined): tok is Tok {
    if (!tok || tok.type !== 'word') return false;
    if (tok.quoted) return true;
    return !OPERATOR_WORDS.has(tok.value.toLowerCase());
  }

  private expectValueToken(): Tok {
    const tok = this.next();
    if (!this.isValueToken(tok)) this.fail(tok, 'Expected at least one value after selector');
    return tok;
  }

  private parseValueList(): { values: string[]; positions: number[] } {
    const values: string[] = [];
    const positions: number[] = [];
    const first = this.expectValueToken();
    values.push(first.value);
    positions.push(first.pos);
    for (;;) {
      const tok = this.peek();
      if (tok && tok.type === 'plus') {
        this.next();
        const v = this.expectValueToken();
        values.push(v.value);
        positions.push(v.pos);
        continue;
      }
      break;
    }
    return { values, positions };
  }

  private parseResiList(): ResiTerm[] {
    const { values, positions } = this.parseValueList();
    const terms: ResiTerm[] = [];
    for (let k = 0; k < values.length; k++) {
      const term = parseResiTerm(values[k]);
      if (!term) {
        throw new SelectionParseError(`Invalid residue identifier '${values[k]}'`, positions[k]);
      }
      terms.push(term);
    }
    return terms;
  }

  private parseIdList(): IdRange[] {
    const { values, positions } = this.parseValueList();
    const terms: IdRange[] = [];
    for (let k = 0; k < values.length; k++) {
      const term = parseIdTerm(values[k]);
      if (!term) {
        throw new SelectionParseError(`Invalid atom id '${values[k]}'`, positions[k]);
      }
      terms.push(term);
    }
    return terms;
  }

  private parseComparison(field: 'b' | 'q'): SelectionExpr {
    const opTok = this.peek();
    if (!opTok || opTok.type !== 'op' || !COMPARISON_OPS.has(opTok.value)) {
      this.fail(opTok, `Expected comparison operator after '${field}' (e.g. ${field} > 50)`);
    }
    this.next();
    const value = this.parseSignedNumber();
    return { kind: field, op: opTok.value as ComparisonOp, value };
  }

  private parsePath(tok: Tok): SelectionExpr {
    const raw = tok.value;
    const body = raw.startsWith('/') ? raw.slice(1) : raw;
    const parts = body.split('/');
    if (parts.length !== 4 && parts.length !== 5) {
      throw new SelectionParseError(
        'Slash path needs 4 fields (/object/chain/resi/name) or 5 (/object/segi/chain/resi/name)',
        tok.pos,
      );
    }
    const wildcard = (v: string) => v === '' || v === '*';
    const makeResi = (v: string, fallback: boolean): ResiTerm | undefined => {
      if (wildcard(v)) return undefined;
      const term = parseResiTerm(v);
      if (term) return term;
      if (fallback) return undefined;
      throw new SelectionParseError(`Invalid residue selector '${v}' in slash path`, tok.pos);
    };
    if (parts.length === 5) {
      const resiText = parts[3];
      if (!wildcard(resiText) && !parseResiTerm(resiText)) {
        throw new SelectionParseError(`Invalid residue selector '${resiText}' in slash path`, tok.pos);
      }
      return {
        kind: 'path',
        raw,
        object: wildcard(parts[0]) ? undefined : parts[0],
        segi: wildcard(parts[1]) ? undefined : parts[1],
        chain: wildcard(parts[2]) ? undefined : parts[2],
        resi: makeResi(resiText, false),
        name: wildcard(parts[4]) ? undefined : parts[4],
      };
    }
    // 4-field MolStudio extension: /object/chain/resi/name. If the third field
    // is not a residue selector, fall back to PyMOL's right-aligned 5-slot form
    // (/object/segi/chain/resi) with no atom-name constraint.
    const third = parts[2];
    const thirdIsResi = wildcard(third) || !!parseResiTerm(third);
    if (thirdIsResi) {
      return {
        kind: 'path',
        raw,
        object: wildcard(parts[0]) ? undefined : parts[0],
        chain: wildcard(parts[1]) ? undefined : parts[1],
        resi: makeResi(third, false),
        name: wildcard(parts[3]) ? undefined : parts[3],
      };
    }
    const fourth = parts[3];
    if (!wildcard(fourth) && !parseResiTerm(fourth)) {
      throw new SelectionParseError(`Invalid residue selector '${third}' in slash path`, tok.pos);
    }
    return {
      kind: 'path',
      raw,
      object: wildcard(parts[0]) ? undefined : parts[0],
      segi: wildcard(parts[1]) ? undefined : parts[1],
      chain: wildcard(parts[2]) ? undefined : parts[2],
      resi: makeResi(fourth, false),
      name: undefined,
    };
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
    if (tok.type === 'symbol') this.fail(tok, `Unexpected operator '${tok.value}' in selection expression`);
    if (tok.type === 'op') this.fail(tok, `Unexpected operator '${tok.value}' in selection expression`);
    if (tok.quoted) return { kind: 'named', name: tok.value };
    if (tok.value.startsWith('%') || tok.value.startsWith('?')) this.unsupported(tok);
    const lower = tok.value.toLowerCase();
    if (UNSUPPORTED_TOKENS.has(lower) || lower.startsWith('p.')) this.unsupported(tok);
    if (tok.value.startsWith('/')) return this.parsePath(tok);
    if (lower === 'all' || tok.value === '*') return { kind: 'all' };
    if (lower === 'polymer') return { kind: 'polymer' };
    if (lower === 'protein') return { kind: 'protein' };
    if (lower === 'nucleic') return { kind: 'nucleic' };
    if (lower === 'dna') return { kind: 'dna' };
    if (lower === 'rna') return { kind: 'rna' };
    if (lower === 'backbone' || lower === 'bb.') return { kind: 'backbone' };
    if (lower === 'sidechain' || lower === 'sc.') return { kind: 'sidechain' };
    if (lower === 'organic') return { kind: 'organic' };
    if (lower === 'inorganic') return { kind: 'inorganic' };
    if (lower === 'metals') return { kind: 'metals' };
    if (lower === 'hetatm') return { kind: 'hetatm' };
    if (lower === 'hydro' || lower === 'h.' || lower === 'hydrogens') return { kind: 'hydro' };
    if (lower === 'solvent') return { kind: 'solvent' };
    if (lower === 'none') return { kind: 'not', expr: { kind: 'all' } };
    if (lower === 'b' || lower === 'q' || lower === 'b.' || lower === 'q.') {
      return this.parseComparison(lower === 'q' || lower === 'q.' ? 'q' : 'b');
    }
    if (lower === 'id' || lower === 'id.') {
      return { kind: 'id', terms: this.parseIdList() };
    }
    const field = VALUE_ALIASES[lower];
    if (field) {
      if (field === 'resi') return { kind: 'resi', terms: this.parseResiList() };
      const { values } = this.parseValueList();
      return { kind: field, values } as SelectionExpr;
    }
    if (OPERATOR_WORDS.has(lower)) {
      this.fail(tok, `Unexpected operator '${tok.value}' in selection expression`);
    }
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
  const range = /^(-?\d+)([A-Za-z])?-(-?\d+)([A-Za-z])?$/.exec(value);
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

export function parseIdTerm(value: string): IdRange | null {
  const range = /^(\d+)-(\d+)$/.exec(value);
  if (range) {
    const start = Number.parseInt(range[1], 10);
    const end = Number.parseInt(range[2], 10);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    return { kind: 'range', start, end };
  }
  const single = /^(-?\d+)$/.exec(value);
  if (!single) return null;
  const start = Number.parseInt(single[1], 10);
  if (!Number.isFinite(start)) return null;
  return { kind: 'single', start };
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
    case 'protein': return 'protein';
    case 'nucleic': return 'nucleic';
    case 'dna': return 'dna';
    case 'rna': return 'rna';
    case 'backbone': return 'backbone';
    case 'sidechain': return 'sidechain';
    case 'organic': return 'organic';
    case 'inorganic': return 'inorganic';
    case 'metals': return 'metals';
    case 'hetatm': return 'hetatm';
    case 'hydro': return 'hydro';
    case 'solvent': return 'solvent';
    case 'chain': return `chain ${formatValueList(expr.values)}`;
    case 'segi': return `segi ${formatValueList(expr.values)}`;
    case 'alt': return `alt ${formatValueList(expr.values)}`;
    case 'ss': return `ss ${formatValueList(expr.values)}`;
    case 'resi': return `resi ${expr.terms.map(formatResiTerm).join('+')}`;
    case 'resn': return `resn ${formatValueList(expr.values)}`;
    case 'name': return `name ${formatValueList(expr.values)}`;
    case 'elem': return `elem ${formatValueList(expr.values)}`;
    case 'object': return `object ${formatValueList(expr.values)}`;
    case 'id': return `id ${expr.terms.map((t) => t.kind === 'single' ? String(t.start) : `${t.start}-${t.end}`).join('+')}`;
    case 'b': return `b ${expr.op} ${expr.value}`;
    case 'q': return `q ${expr.op} ${expr.value}`;
    case 'path': return expr.raw;
    case 'and': return `(${formatSelection(expr.left)} and ${formatSelection(expr.right)})`;
    case 'or': return `(${formatSelection(expr.left)} or ${formatSelection(expr.right)})`;
    case 'not': return `not (${formatSelection(expr.expr)})`;
    case 'byres': return `byres (${formatSelection(expr.expr)})`;
    case 'bychain': return `bychain (${formatSelection(expr.expr)})`;
    case 'byobject': return `byobject (${formatSelection(expr.expr)})`;
    case 'bymolecule': return `bymolecule (${formatSelection(expr.expr)})`;
    case 'around': return `(${formatSelection(expr.expr)} around ${expr.distance})`;
    case 'expand': return `(${formatSelection(expr.expr)} expand ${expr.distance})`;
    case 'within': return `(${formatSelection(expr.selection)} within ${expr.distance} of ${formatSelection(expr.target)})`;
    case 'near_to': return `(${formatSelection(expr.selection)} near_to ${expr.distance} of ${formatSelection(expr.target)})`;
    case 'neighbor': return `neighbor (${formatSelection(expr.expr)})`;
    case 'bound_to': return `bound_to (${formatSelection(expr.expr)})`;
    case 'named': return expr.name;
  }
}

function formatResiTerm(t: ResiTerm): string {
  if (t.kind === 'single') return pointText(t.start);
  return `${pointText(t.start)}-${pointText(t.end)}`;
}

function formatValueList(values: string[]): string {
  return values.map(formatValue).join('+');
}

function formatValue(value: string): string {
  if (value === '') return '""';
  const lower = value.toLowerCase();
  if (
    /[\s()+"'&|!<>=]/.test(value) ||
    value.startsWith('/') ||
    OPERATOR_WORDS.has(lower) ||
    VALUE_ALIASES[lower] !== undefined ||
    ['all', 'none', 'polymer', 'protein', 'organic', 'solvent', 'b', 'q', 'id'].includes(lower) ||
    UNSUPPORTED_TOKENS.has(lower)
  ) {
    return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return value;
}

function pointText(p: ResiPoint): string {
  return `${p.seq}${p.ins ?? ''}`;
}
