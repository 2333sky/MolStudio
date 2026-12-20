import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { splitScriptLines } from '@/commands/lexer';
import { StudioSession } from '@/stores/session';

const ROOT = process.cwd();
const UBQ = readFileSync(resolve(ROOT, 'tests/fixtures/selection/1ubq.pdb'), 'utf8');

function selectionNames(session: StudioSession): string[] {
  const domain = (session as unknown as {
    domain: { selections: { name: string }[] };
  }).domain;
  return domain.selections.map((selection) => selection.name);
}

describe('splitScriptLines unterminated string handling', () => {
  it('keeps an unclosed double-quoted statement and later lines', () => {
    const statements = splitScriptLines('select x, resn "MK1\nselect y, chain A\n');
    expect(statements).toEqual([
      { line: 'select x, resn "MK1', lineNumber: 1, column: 1 },
      { line: 'select y, chain A', lineNumber: 2, column: 1 },
    ]);
  });

  it('keeps an unclosed single-quoted statement with its column', () => {
    const statements = splitScriptLines("  select x, resn 'MK1\nselect y, chain A");
    expect(statements).toEqual([
      { line: "select x, resn 'MK1", lineNumber: 1, column: 3 },
      { line: 'select y, chain A', lineNumber: 2, column: 1 },
    ]);
  });

  it('keeps a single-line unclosed quote instead of dropping the line', () => {
    expect(splitScriptLines('select x, resn "MK1')).toEqual([
      { line: 'select x, resn "MK1', lineNumber: 1, column: 1 },
    ]);
  });

  it('keeps a statement whose quoted string ends with a trailing backslash', () => {
    const first = 'select x, resn "abc\\';
    const statements = splitScriptLines(`${first}\nselect y, chain A`);
    expect(statements).toEqual([
      { line: first, lineNumber: 1, column: 1 },
      { line: 'select y, chain A', lineNumber: 2, column: 1 },
    ]);
  });

  it('does not split semicolons or comments inside quotes and respects escaped quotes', () => {
    const text = 'select x, resn "A;B"; select y, resn "A\\"B#C"; select z, chain A # trailing';
    const statements = splitScriptLines(text);
    expect(statements.map((statement) => statement.line)).toEqual([
      'select x, resn "A;B"',
      'select y, resn "A\\"B#C"',
      'select z, chain A',
    ]);
    expect(statements[0]).toMatchObject({ lineNumber: 1, column: 1 });
    expect(statements[1].column).toBe(text.indexOf('select y') + 1);
    expect(statements[2].column).toBe(text.indexOf('select z') + 1);
  });

  it('keeps #rgb / #rrggbb color literals but still strips real comments', () => {
    const statements = splitScriptLines(
      'color #ff0000, polymer; set_color foo, #123456; color red # trailing comment',
    );
    expect(statements.map((statement) => statement.line)).toEqual([
      'color #ff0000, polymer',
      'set_color foo, #123456',
      'color red',
    ]);
  });
});

describe('unterminated script literals report line/column and stop execution', () => {
  it('reports the unclosed quote on its line and never runs later lines', async () => {
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'ubq');
    const outcomes = await session.executeScript('select x, resn "MK1\nselect y, chain A');
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].status).toBe('error');
    expect(outcomes[0].line).toBe(1);
    expect(outcomes[0].column).toBe(16);
    expect(outcomes[0].message).toContain('Unterminated string literal');
    expect(selectionNames(session)).not.toContain('x');
    expect(selectionNames(session)).not.toContain('y');
    expect(session.getView().scriptLines).toEqual([]);
  });

  it('keeps prefix semantics for a later unterminated quote and rolls back atomic batches', async () => {
    const script = 'select sel1, chain A\nselect bad, resn "MK1\nselect later, chain B';
    const prefix = new StudioSession();
    await prefix.openPdbText(UBQ, 'ubq');
    const outcomes = await prefix.executeScript(script);
    expect(outcomes).toHaveLength(2);
    expect(outcomes[0].status).toBe('ok');
    expect(outcomes[1].status).toBe('error');
    expect(outcomes[1].line).toBe(2);
    expect(outcomes[1].column).toBe(18);
    expect(outcomes[1].message).toContain('Unterminated string literal');
    expect(selectionNames(prefix)).toContain('sel1');
    expect(selectionNames(prefix)).not.toContain('bad');
    expect(selectionNames(prefix)).not.toContain('later');

    const atomic = new StudioSession();
    await atomic.openPdbText(UBQ, 'ubq');
    const rolledBack = await atomic.executeScript(script, { atomic: true });
    expect(rolledBack.map((outcome) => outcome.status)).toEqual(['ok', 'error']);
    expect(selectionNames(atomic)).toEqual([]);
  });

  it('reports single-quoted and trailing-backslash literals with source positions', async () => {
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'ubq');
    const single = await session.executeScript("select s, resn 'MK1");
    expect(single).toHaveLength(1);
    expect(single[0]).toMatchObject({ status: 'error', line: 1, column: 16 });
    expect(single[0].message).toContain('Unterminated string literal');

    const backslashScript = ['select t, resn "abc\\', 'select u, chain A'].join('\n');
    const backslash = await session.executeScript(backslashScript);
    expect(backslash).toHaveLength(1);
    expect(backslash[0]).toMatchObject({ status: 'error', line: 1, column: 16 });
    expect(backslash[0].message).toContain('Unterminated string literal');
    expect(selectionNames(session)).not.toContain('s');
    expect(selectionNames(session)).not.toContain('t');
    expect(selectionNames(session)).not.toContain('u');
  });

  it('PML preflight rejects unterminated literals at line/column before running anything', async () => {
    const session = new StudioSession();
    await session.openPdbText(UBQ, 'ubq');
    await expect(
      session.importPml('select ok, chain A\nselect bad, resn "MK1\nselect later, chain B'),
    ).rejects.toThrow(/rejected at line 2, column 18: Unterminated string literal in command arguments/);
    expect(selectionNames(session)).not.toContain('ok');
    expect(selectionNames(session)).not.toContain('bad');
    expect(selectionNames(session)).not.toContain('later');
    expect(session.getView().scriptLines).toEqual([]);
  });
});
