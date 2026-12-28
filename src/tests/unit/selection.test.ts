import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { parsePdbStructureFallback } from '@/domain/pdb';
import { StudioSession } from '@/stores/session';
import { createDomainObject, emptyDomain, type DomainState } from '@/domain/state';
import { parseResiTerm, parseSelection, formatSelection, SelectionParseError } from '@/selection/expression';
import {
  createSelectionEvalContext,
  evaluateSelectionText,
  SelectionError,
  type SelectionEvalContext,
} from '@/selection/evaluate';
import { compileSelectionClauses } from '@/selection/clauses';
import {
  resolveTargetSelection,
  selectionToExpression,
  targetToExpression,
} from '@/selection/targets';
import { cloneSelection, selectionSize, type AtomBond } from '@/domain/atoms';
import { loadHeadlessStructure } from '@/engine/molstarCore';

interface OracleQuery {
  count?: number;
  key_sha256?: string;
  error?: string;
}
interface OracleFixture {
  path: string;
  sha256: string;
  queries: Record<string, OracleQuery>;
}
interface OracleFile {
  fixtures: Record<string, OracleFixture>;
}

const ROOT = process.cwd();
const ORACLE = JSON.parse(
  readFileSync(resolve(ROOT, 'tests/oracle/selection-oracle.json'), 'utf8'),
) as OracleFile;

/**
 * Builds a fallback PDB state (keeping fallback `atoms`/`segi` untouched so oracle
 * `key_sha256` hashes match PyMOL's SEGID-based keys) with the Mol* bond table
 * (`loadHeadlessStructure` `table.bonds`, which includes metal coordination edges
 * and CONECT topology) mapped onto fallback atom keys via canonical atom identity.
 */
async function stateForFixture(objectId: string, relPath: string): Promise<DomainState> {
  const text = readFileSync(resolve(ROOT, relPath), 'utf8');
  const parsed = parsePdbStructureFallback(text, objectId);
  const mol = await loadHeadlessStructure(objectId, 'pdb', text);
  const norm = (v: string | undefined): string => {
    const t = (v ?? '').trim();
    return t === '.' || t === '?' ? '' : t;
  };
  const sig = (a: { chain: string; resSeq: number; insCode?: string; name: string; altloc?: string }): string =>
    `${a.chain}|${a.resSeq}|${norm(a.insCode)}|${a.name.trim()}|${norm(a.altloc)}`;
  const queues = new Map<string, string[]>();
  for (const a of parsed.table.atoms) {
    const s = sig(a);
    const q = queues.get(s) ?? [];
    q.push(a.key);
    queues.set(s, q);
  }
  const fallbackKeyByMolKey = new Map<string, string>();
  for (const a of mol.table.atoms) {
    const q = queues.get(sig(a));
    const key = q?.shift();
    if (!key) throw new Error(`No fallback atom matches Mol* atom ${a.key} in ${objectId}`);
    fallbackKeyByMolKey.set(a.key, key);
  }
  const mappedBonds: AtomBond[] = [];
  for (const bond of mol.table.bonds) {
    const a = fallbackKeyByMolKey.get(bond.a);
    const b = fallbackKeyByMolKey.get(bond.b);
    if (!a || !b) throw new Error(`Unmapped Mol* bond endpoint in ${objectId}: ${bond.a}-${bond.b}`);
    mappedBonds.push({
      a,
      b,
      ...(bond.order !== undefined ? { order: bond.order } : {}),
      ...(bond.aromatic ? { aromatic: true } : {}),
    });
  }
  const { object } = createDomainObject({
    id: objectId,
    name: objectId,
    format: 'pdb',
    sourceText: text,
    info: { ...parsed, warnings: parsed.warnings, bonds: mappedBonds },
  });
  const state = emptyDomain();
  state.objects.push(object);
  return state;
}

function selectedKeyHash(sel: Map<string, Set<string>>, state: DomainState): string {
  const lines: string[] = [];
  for (const obj of state.objects) {
    const keys = sel.get(obj.id);
    if (!keys) continue;
    for (const atom of obj.atoms) {
      if (!keys.has(atom.key)) continue;
      lines.push(
        [
          atom.segi || '',
          atom.chain,
          atom.resi,
          atom.name,
          atom.altloc || '',
          atom.elem.toUpperCase(),
          atom.id,
        ].join('|'),
      );
    }
  }
  lines.sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

function ctxFor(state: DomainState): SelectionEvalContext {
  return createSelectionEvalContext(state);
}

describe('selection oracle comparison (PyMOL 3.2.0a)', () => {
  const bondDependent = /(^|\s)(neighbor|bound_to)\b/;

  for (const [objectId, fixture] of Object.entries(ORACLE.fixtures)) {
    const queries = Object.entries(fixture.queries).filter(([, expected]) => !expected.error);

    it(`matches PyMOL counts and normalized atom-key hashes for ${objectId}`, async () => {
      const state = await stateForFixture(objectId, fixture.path);
      const ctx = ctxFor(state);
      const mismatches: string[] = [];
      for (const [expr, expected] of queries) {
        const sel = evaluateSelectionText(expr, ctx);
        const count = selectionSize(sel);
        const hash = selectedKeyHash(sel, state);
        if (count !== expected.count || hash !== expected.key_sha256) {
          mismatches.push(
            `${expr}: expected count=${expected.count} hash=${expected.key_sha256}, got count=${count} hash=${hash}`,
          );
        }
      }
      expect(mismatches).toEqual([]);
    });
  }

  it('loads alt_ins through the real load path as object id altins and matches oracle keys and slash paths', async () => {
    const text = readFileSync(resolve(ROOT, 'tests/fixtures/selection/alt_ins.pdb'), 'utf8');
    const session = new StudioSession();
    const outcome = await session.openPdbText(text, 'alt_ins.pdb');
    expect(outcome.status).toBe('ok');
    const state = (session as unknown as { domain: DomainState }).domain;
    expect(state.objects.map((obj) => [obj.id, obj.name])).toEqual([['altins', 'alt_ins']]);
    const ctx = ctxFor(state);
    const expected = ORACLE.fixtures['altins'].queries['all'];
    const all = evaluateSelectionText('all', ctx);
    expect(selectionSize(all)).toBe(expected.count);
    expect(selectedKeyHash(all, state)).toBe(expected.key_sha256);
    const ins = evaluateSelectionText('resi 2A', ctx);
    expect(selectionSize(ins)).toBe(ORACLE.fixtures['altins'].queries['resi 2A'].count);
    expect(selectionSize(evaluateSelectionText('/altins//A/2A/CA', ctx))).toBe(1);
    expect(selectionSize(evaluateSelectionText('/altins/A/2A/CA', ctx))).toBe(1);
  });

  // Known boundary (#31 AC3/AC4, not in PR #21 scope): `bymolecule` BFS traverses
  // whatever edges are in `obj.bonds`. With the Mol* bond graph that includes
  // metal coordination edges, so on 4HHB `bymolecule (resn HEM and elem FE)`
  // expands to 3933 atoms here; real PyMOL 3.2.0a0.post5859 (checked in an
  // isolated venv without touching the oracle JSON) ALSO crosses Fe–N
  // coordination edges and returns 3938 atoms (molecule component boundaries
  // differ slightly). Exact component parity requires typed coordination-edge
  // metadata, so no guessed count is hardcoded or added to the oracle here.

  it('matches PyMOL 4hhb HEM FE metal-coordination neighbor/bound_to count, hash and exact keys', async () => {
    const fixture = ORACLE.fixtures['4hhb'];
    const state = await stateForFixture('4hhb', fixture.path);
    const ctx = ctxFor(state);
    const obj = state.objects[0]!;
    const feKeys = new Set(obj.atoms.filter((a) => a.resn === 'HEM' && a.elem === 'FE').map((a) => a.key));
    expect(feKeys.size).toBe(4);
    // Independent expected set from atom chemistry: 4 x HEM NA/NB/NC/ND + 4 His NE2 bonded to Fe.
    const expectedSet = new Set<string>();
    for (const a of obj.atoms) {
      const isHemeN = a.resn === 'HEM' && ['NA', 'NB', 'NC', 'ND'].includes(a.name);
      if (!isHemeN && !(a.resn === 'HIS' && a.name === 'NE2')) continue;
      const bondedToFe = obj.bonds.some(
        (b) => (feKeys.has(b.a) && b.b === a.key) || (feKeys.has(b.b) && b.a === a.key),
      );
      if (bondedToFe) expectedSet.add(a.key);
    }
    for (const expr of [
      'neighbor (resn HEM and elem FE)',
      'bound_to (resn HEM and elem FE)',
    ]) {
      expect(fixture.queries[expr]?.count).toBe(20);
      const sel = evaluateSelectionText(expr, ctx);
      expect(selectionSize(sel)).toBe(20);
      expect(selectedKeyHash(sel, state)).toBe(fixture.queries[expr]?.key_sha256);
      const actualKeys = new Set(sel.get('4hhb') ?? []);
      expect(actualKeys).toEqual(expectedSet);
      expect(expectedSet.size).toBe(20);
      const selectedAtoms = obj.atoms.filter((a) => actualKeys.has(a.key));
      expect(selectedAtoms.filter((a) => a.resn === 'HEM' && ['NA', 'NB', 'NC', 'ND'].includes(a.name))).toHaveLength(16);
      expect(selectedAtoms.filter((a) => a.resn === 'HIS' && a.name === 'NE2')).toHaveLength(4);
    }
  });

  it('documents bond-dependent oracle cases verified by PyMOL (unit bond graph covered separately)', () => {
    const expected: Record<string, number> = {};
    for (const [expr, q] of Object.entries(ORACLE.fixtures['1hsg'].queries)) {
      if (bondDependent.test(expr) && typeof q.count === 'number') expected[expr] = q.count;
    }
    expect(expected['neighbor (name CA & resi 10 & chain A)']).toBe(3);
    expect(expected['bound_to (name CA & resi 10 & chain A)']).toBe(3);
    expect(expected['neighbor (resi 10 & chain A)']).toBe(2);
    expect(expected['bound_to (resi 10 & chain A)']).toBe(10);
    expect(expected['neighbor (resi 10)']).toBe(4);
    expect(expected['bound_to (name CA+CB & resi 10)']).toBe(10);
  });
});

describe('selection parsing and evaluation semantics', () => {
  it('supports implicit OR, weak byres/bychain/byobject prefixes, and operator precedence', async () => {
    const state = await stateForFixture('1hsg', 'tests/e2e/fixtures/1hsg.pdb');
    const ctx = ctxFor(state);
    const implicit = evaluateSelectionText('name CA name CB', ctx);
    const explicit = evaluateSelectionText('name CA or name CB', ctx);
    const valueList = evaluateSelectionText('name CA+CB', ctx);
    expect(selectionSize(implicit)).toBe(370);
    expect(selectionSize(explicit)).toBe(370);
    expect(selectionSize(valueList)).toBe(370);
    expect(selectionSize(implicit)).toBe(selectionSize(explicit));

    const byresWeak = evaluateSelectionText('byres name CA or name CB', ctx);
    const byresParen = evaluateSelectionText('byres (name CA or name CB)', ctx);
    expect(selectionSize(byresWeak)).toBe(selectionSize(byresParen));
    expect(selectionSize(byresParen)).toBeGreaterThan(0);

    const precedence = evaluateSelectionText('resn HOH or name CA and chain A', ctx);
    const expected = evaluateSelectionText('resn HOH or (name CA and chain A)', ctx);
    expect(selectionSize(precedence)).toBe(selectionSize(expected));
  });

  it('keeps selector values case-sensitive and resolves case-insensitive object/named references', async () => {
    const state = await stateForFixture('1ubq', 'tests/fixtures/selection/1ubq.pdb');
    state.selections.push({
      id: 'sel-1',
      name: 'MyPick',
      source: 'command',
      members: cloneSelection(evaluateSelectionText('resi 10', ctxFor(state))),
      highlightEnabled: false,
    });
    const ctx = ctxFor(state);
    expect(selectionSize(evaluateSelectionText('name CA', ctx))).toBeGreaterThan(0);
    expect(selectionSize(evaluateSelectionText('name ca', ctx))).toBe(0);
    expect(selectionSize(evaluateSelectionText('chain A', ctx))).toBeGreaterThan(0);
    expect(selectionSize(evaluateSelectionText('chain a', ctx))).toBe(0);
    expect(selectionSize(evaluateSelectionText('mypick', ctx))).toBe(
      selectionSize(evaluateSelectionText('myPick', ctx)),
    );
    expect(() => evaluateSelectionText('name CA CA', ctx)).toThrowError(
      "Unknown selection name 'CA'",
    );
  });

  it('treats resi insertion codes strictly and matches altloc including empty', async () => {
    const state = await stateForFixture('altins', 'tests/fixtures/selection/alt_ins.pdb');
    const ctx = ctxFor(state);
    expect(selectionSize(evaluateSelectionText('all', ctx))).toBe(5);
    expect(selectionSize(evaluateSelectionText('alt A', ctx))).toBe(1);
    expect(selectionSize(evaluateSelectionText('alt B', ctx))).toBe(1);
    expect(selectionSize(evaluateSelectionText('alt ""', ctx))).toBe(3);
    expect(selectionSize(evaluateSelectionText('resi 1', ctx))).toBe(3);
    expect(selectionSize(evaluateSelectionText('resi 2A', ctx))).toBe(2);
    expect(selectionSize(evaluateSelectionText('resi 2', ctx))).toBe(0);
    expect(selectionSize(evaluateSelectionText('byres name CA', ctx))).toBe(5);
    expect(selectionSize(evaluateSelectionText('id 2', ctx))).toBe(1);
  });

  it('implements within, near_to, expand, and around distances', async () => {
    const state = await stateForFixture('dist3', 'tests/fixtures/selection/dist3.pdb');
    const ctx = ctxFor(state);
    expect(selectionSize(evaluateSelectionText('all within 4 of (resi 1)', ctx))).toBe(2);
    expect(selectionSize(evaluateSelectionText('all near_to 4 of (resi 1)', ctx))).toBe(1);
    expect(selectionSize(evaluateSelectionText('(resi 1) expand 4', ctx))).toBe(2);
    expect(selectionSize(evaluateSelectionText('(resi 1) around 4', ctx))).toBe(1);
    expect(selectionSize(evaluateSelectionText('(resi 3) near_to 4 of (resi 2)', ctx))).toBe(1);
    expect(selectionSize(evaluateSelectionText('(resi 1 or resi 2) near_to 4 of (resi 2)', ctx))).toBe(1);
  });

  it('implements neighbor and bound_to from the bond graph and errors without one', async () => {
    const state = await stateForFixture('dist3', 'tests/fixtures/selection/dist3.pdb');
    const obj = state.objects[0];
    const [a, b, c] = obj.atoms;
    obj.bonds = [
      { a: a.key, b: b.key },
      { a: b.key, b: c.key },
    ];
    const ctx = ctxFor(state);
    const neighbor = evaluateSelectionText('neighbor (resi 1 or resi 2)', ctx);
    expect(selectionSize(neighbor)).toBe(1);
    expect(Array.from(neighbor.get(obj.id) ?? [])).toEqual([c.key]);
    const bound = evaluateSelectionText('bound_to (resi 1 or resi 2)', ctx);
    expect(selectionSize(bound)).toBe(3);
    expect(selectionSize(evaluateSelectionText('bound_to (resi 1)', ctx))).toBe(1);
    expect(selectionSize(evaluateSelectionText('neighbor (resi 1)', ctx))).toBe(1);

    const noGraph: SelectionEvalContext = {
      objects: [{ id: 'x', atoms: obj.atoms }],
      currentSelection: new Map(),
      resolveNamed: () => undefined,
    };
    expect(() => evaluateSelectionText('neighbor resi 1', noGraph)).toThrowError(
      /Bond connectivity is unavailable/,
    );
  });

  it('supports 4-field extension and 5-field PyMOL slash paths with wildcards', async () => {
    const state = await stateForFixture('1hsg', 'tests/e2e/fixtures/1hsg.pdb');
    const ctx = ctxFor(state);
    expect(selectionSize(evaluateSelectionText('/1hsg/A/10/CA', ctx))).toBe(1);
    expect(selectionSize(evaluateSelectionText('/1hsg//A/10/CA', ctx))).toBe(1);
    expect(selectionSize(evaluateSelectionText('/1hsg//A/10', ctx))).toBe(8);
    expect(selectionSize(evaluateSelectionText('/*/*/*/*', ctx))).toBe(1686);
    expect(() => parseSelection('/1hsg/A')).toThrowError(
      /Slash path needs 4 fields/,
    );
  });

  it('rejects unsupported PyMOL tokens explicitly with position', async () => {
    const cases = ['byring 1', 'gap 5', 'index 1', 'p.prop 1', 'p.stick', '%foo', 'polymer.protein', 'polymer.nucleic'];
    for (const source of cases) {
      let caught: unknown;
      try {
        parseSelection(source);
      } catch (error) {
        caught = error;
      }
      expect(caught, source).toBeInstanceOf(SelectionParseError);
      expect((caught as SelectionParseError).message, source).toMatch(
        /^Unsupported selection token '.*' at position \d+\.$/,
      );
    }
    const state = await stateForFixture('dist3', 'tests/fixtures/selection/dist3.pdb');
    expect(() => evaluateSelectionText('bound_to_other', ctxFor(state))).toThrowError(SelectionError);
    // Negative residue ranges are supported (PyMOL allows negative resi).
    expect(parseResiTerm('-5--1')).toEqual({
      kind: 'range',
      start: { seq: -5, ins: undefined },
      end: { seq: -1, ins: undefined },
    });
    expect(() => parseSelection('resi 1-2-3')).toThrowError(/Invalid residue identifier/);
    expect(() => parseSelection('within 5 (resi 1)')).toThrowError(/Expected 'of'/);
    expect(() => parseSelection('')).toThrowError(/Empty selection expression/);
    expect(parseResiTerm('2A-3')).toEqual({
      kind: 'range',
      start: { seq: 2, ins: 'A' },
      end: { seq: 3, ins: undefined },
    });
  });

  it('formats parsed selections into parseable equivalent expressions', async () => {
    const state = await stateForFixture('1hsg', 'tests/e2e/fixtures/1hsg.pdb');
    const ctx = ctxFor(state);
    const expressions = [
      'name CA+CB',
      'resi 10-20+25A',
      'b >= 15 and q = 1',
      '(name CA) expand 5',
      '(name CA) around 5',
      '(name CA) within 5 of (resn HOH)',
      'polymer near_to 5 of organic',
      'byres name CA',
      'bychain (name CA and chain A)',
      'neighbor (name CA & resi 10)',
      'not resi 1',
      '/1hsg//A/10/CA',
    ];
    for (const source of expressions) {
      const ast = parseSelection(source);
      const round = evaluateSelectionText(formatSelection(ast), ctx);
      const original = evaluateSelectionText(source, ctx);
      expect(selectionSize(round), source).toBe(selectionSize(original));
    }
  });

  it('compiles builder clauses, ignores empty clauses, and reports clause errors', () => {
    expect(compileSelectionClauses([])).toBe('');
    expect(
      compileSelectionClauses([{ connector: 'and', negate: false, objectId: '  ', chain: '' }]),
    ).toBe('');
    expect(
      compileSelectionClauses([
        { connector: 'or', negate: false, objectId: '1hsg', chain: 'A' },
        { connector: 'or', negate: false },
        { connector: 'or', negate: true, resi: '10, 20-21', resn: 'GLY' },
        { connector: 'and', negate: false, name: 'CA', elem: 'C' },
      ]),
    ).toBe(
      '(((object "1hsg" and chain "A") or not (resi 10+20-21 and resn "GLY")) and (name "CA" and elem "C"))',
    );
    expect(() =>
      compileSelectionClauses([{ connector: 'and', negate: false, resi: 'oops' }]),
    ).toThrowError(/Invalid residue input 'oops'/);
    try {
      compileSelectionClauses([
        { connector: 'and', negate: false },
        { connector: 'and', negate: false, resi: '1-2-3' },
      ]);
    } catch (error) {
      expect(error).toBeInstanceOf(SelectionError);
      expect((error as SelectionError).clauseIndex).toBe(1);
      expect((error as SelectionError).field).toBe('resi');
    }
  });

  it('resolves expression targets and translates targets back to expressions', async () => {
    const state = await stateForFixture('1hsg', 'tests/e2e/fixtures/1hsg.pdb');
    const target = { kind: 'expression' as const, expression: 'name CA & chain A' };
    const resolved = resolveTargetSelection(target, state);
    const expected = selectionSize(evaluateSelectionText('name CA and chain A', ctxFor(state)));
    expect(expected).toBeGreaterThan(0);
    expect(selectionSize(resolved)).toBe(expected);
    expect(targetToExpression(target)).toBe('name CA & chain A');
    expect(targetToExpression({ kind: 'all' })).toBe('all');
    expect(targetToExpression({ kind: 'current-selection' })).toBe('sele');
    const expr = selectionToExpression(resolved, state.objects);
    expect(selectionSize(evaluateSelectionText(expr, ctxFor(state)))).toBe(expected);
    // Empty expression results stay empty (never fall back to all).
    expect(selectionSize(resolveTargetSelection(
      { kind: 'expression', expression: 'name NOPE' },
      state,
    ))).toBe(0);
    // Invalid expression propagates SelectionError.
    expect(() => resolveTargetSelection(
      { kind: 'expression', expression: 'byring 1' },
      state,
    )).toThrowError(SelectionError);
  });

});
