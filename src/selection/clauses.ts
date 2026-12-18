import type { SelectionClauseInput } from '../domain/types';
import { SelectionError } from './errors';
import { parseResiTerm, type ResiTerm } from './expression';
import { quoteSel } from './apply';

export type { SelectionClauseInput } from '../domain/types';

function pointText(term: ResiTerm): string {
  if (term.kind === 'single') return `${term.start.seq}${term.start.ins ?? ''}`;
  return `${term.start.seq}${term.start.ins ?? ''}-${term.end.seq}${term.end.ins ?? ''}`;
}

function compileResi(input: string, clauseIndex: number): string {
  const tokens = input.trim().split(/[,\s+]+/).filter((part) => part.length > 0);
  if (!tokens.length) throw new SelectionError('Residue input is empty.', { clauseIndex, field: 'resi' });
  const terms: string[] = [];
  for (const token of tokens) {
    const term = parseResiTerm(token);
    if (!term) {
      throw new SelectionError(`Invalid residue input '${token}'.`, { clauseIndex, field: 'resi' });
    }
    terms.push(pointText(term));
  }
  return `resi ${terms.join('+')}`;
}

function compileClause(clause: SelectionClauseInput, clauseIndex: number): string | null {
  const parts: string[] = [];
  const objectId = clause.objectId?.trim();
  if (objectId) parts.push(`object ${quoteSel(objectId)}`);
  const chain = clause.chain?.trim();
  if (chain) parts.push(`chain ${quoteSel(chain)}`);
  const resi = clause.resi?.trim();
  if (resi) parts.push(compileResi(resi, clauseIndex));
  const resn = clause.resn?.trim();
  if (resn) parts.push(`resn ${quoteSel(resn)}`);
  const name = clause.name?.trim();
  if (name) parts.push(`name ${quoteSel(name)}`);
  const elem = clause.elem?.trim();
  if (elem) parts.push(`elem ${quoteSel(elem)}`);
  if (!parts.length) return null;
  const inner = parts.join(' and ');
  if (clause.negate) return `not (${inner})`;
  return parts.length === 1 ? parts[0] : `(${inner})`;
}

/**
 * Compile the visual selection builder's clauses into a PyMOL-style
 * expression. Empty clauses are ignored; the first remaining clause's
 * connector is ignored because it has no left-hand side.
 */
export function compileSelectionClauses(clauses: SelectionClauseInput[]): string {
  const pieces: { connector: 'and' | 'or'; expr: string }[] = [];
  clauses.forEach((clause, index) => {
    const compiled = compileClause(clause, index);
    if (compiled) pieces.push({ connector: clause.connector === 'or' ? 'or' : 'and', expr: compiled });
  });
  if (!pieces.length) return '';
  let out = pieces[0].expr;
  for (let i = 1; i < pieces.length; i++) {
    out = `(${out} ${pieces[i].connector} ${pieces[i].expr})`;
  }
  return out;
}
