import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const testsRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function findDomTestFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...findDomTestFiles(full));
    } else if (entry.isFile() && /\.dom\.test\.tsx?$/.test(entry.name)) {
      found.push(full);
    }
  }
  return found.sort();
}

describe('DOM test environment guard', () => {
  it('keeps every *.dom.test.ts(x) file pinned to jsdom via a leading docblock pragma', () => {
    const domFiles = findDomTestFiles(testsRoot);
    expect(domFiles.length).toBeGreaterThan(0);

    const missing: string[] = [];
    for (const file of domFiles) {
      const source = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
      const firstComment = source.match(/^\s*(\/\*\*[\s\S]*?\*\/)/)?.[1] ?? '';
      if (!/@vitest-environment\s+jsdom\b/.test(firstComment)) {
        missing.push(relative(testsRoot, file));
      }
    }

    expect(missing).toEqual([]);
  });
});
