import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { COMMAND_SPECS } from '@/commands/registry';

const ROOT = process.cwd();
const MATRIX = readFileSync(resolve(ROOT, 'docs/support-matrix.md'), 'utf8');

interface SummaryRow {
  name: string;
  phase: string;
  tag: string;
}

function summaryRows(): SummaryRow[] {
  const rows: SummaryRow[] = [];
  const pattern = /^\| `([a-z_]+)` \| (p0|extension|p1) \| (exact|approximate|extension|unsupported) \|/gm;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(MATRIX)) !== null) {
    rows.push({ name: match[1], phase: match[2], tag: match[3] });
  }
  return rows;
}

describe('parameter-level support matrix', () => {
  it('lists every registered command with its registry phase and compatibility tag', () => {
    const rows = summaryRows();
    const byName = new Map(rows.map((row) => [row.name, row]));
    expect(byName.size).toBe(rows.length);
    for (const spec of COMMAND_SPECS) {
      const row = byName.get(spec.name);
      expect(row, `missing matrix row for ${spec.name}`).toBeDefined();
      expect(row?.phase).toBe(spec.phase);
      expect(row?.tag).toBe(spec.compatibility);
    }
    expect([...byName.keys()].sort()).toEqual(COMMAND_SPECS.map((spec) => spec.name).sort());
  });

  it('documents PyMOL-tolerant extensions and the beyond rejection as non-exact rows', () => {
    expect(MATRIX).toMatch(/\| 独立 `within` \| `within 5 of \(\.\.\.\)`（省略左侧选区） \| extension \|/);
    expect(MATRIX).toMatch(/\| `near_to \.\.\. of \.\.\.` \| `<sel> near_to <Å> of <sel>` \| extension \|/);
    expect(MATRIX).toMatch(/\| 4 段斜杠路径 \| `\/obj\/chain\/resi\/name` \| extension \|/);
    expect(MATRIX).toMatch(/\| `beyond` \| `beyond \.\.\.` \| unsupported \|/);
  });

  it('records neighbor/bound_to as approximate and the 4HHB FE divergence as a known difference', () => {
    expect(MATRIX).toMatch(
      /\| `neighbor` \/ `bound_to` \| `neighbor <sel>`、`bound_to <sel>` \| approximate \|/,
    );
    expect(MATRIX).toContain('4HHB HEM FE–N 为已知差异/oracle 负样本');
    expect(MATRIX).toContain('PyMOL 返回 20 个配位 N');
    expect(MATRIX).toContain('纯 headless PDB fallback 无金属配位推断，返回 0');
  });

  it('uses only the four published compatibility grades in parameter tables', () => {
    const grades = new Set(['exact', 'approximate', 'extension', 'unsupported']);
    const bad: string[] = [];
    for (const line of MATRIX.split('\n')) {
      if (!line.startsWith('| `')) continue;
      const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
      if (cells.length < 4) continue;
      const tag = cells[2];
      if (!grades.has(tag) && !/^exact\/no-op$/.test(tag) && !tag.includes('（')) {
        bad.push(line);
      }
    }
    expect(bad).toEqual([]);
  });
});
