import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Docs and screenshots drift apart quietly: PR #8 renamed every evidence image
 * from .png to .webp and every reference in README.md / docs/ had to follow.
 * This check keeps the two in sync, so a dangling reference fails `npm test`
 * (and therefore CI) instead of only showing up in a rendered page.
 */
const ROOT = process.cwd();

function markdownFiles(dir: string): string[] {
  return readdirSync(resolve(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const relative = join(dir, entry.name);
    if (entry.isDirectory()) return markdownFiles(relative);
    return entry.name.endsWith('.md') ? [relative] : [];
  });
}

const DOCS = ['README.md', ...markdownFiles('docs')];

/** File names and patterns, including one brace group (`mol07-{before,after}-*.webp`). */
const IMAGE_TOKEN = /[\w.][\w./*-]*(?:\{[^{}]*\})?[\w./*-]*\.(?:webp|png|jpe?g|gif|svg)\b/g;

/** Mentions that are deliberately not repo assets; each one needs a reason. */
const NOT_REPO_ASSETS = new Map<string, string>([
  ['01..14-*.png', 'external capture set, copied into docs/screenshots/light-*.webp'],
  ['integrated-capture-2x.png', 'file name the Capture dialog downloads during e2e'],
  ['docs/studio.png', 'upstream MolBridge file listed as excluded in docs/molbridge-migration.md, never a repo asset'],
  ['mol07-before/after-*.webp', 'prose shorthand for mol07-before-*.webp / mol07-after-*.webp'],
]);

function expandBraces(token: string): string[] {
  const group = /\{([^{}]*)\}/.exec(token);
  if (!group) return [token];
  return group[1]
    .split(',')
    .flatMap((alternative) =>
      expandBraces(token.slice(0, group.index) + alternative + token.slice(group.index + group[0].length)),
    );
}

function globMatches(pattern: string): boolean {
  const dir = resolve(ROOT, dirname(pattern));
  if (!existsSync(dir)) return false;
  const source = `^${basename(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')}$`;
  return readdirSync(dir).some((entry) => new RegExp(source).test(entry));
}

/** A token resolves when it names a tracked file, as a path or as a pattern. */
function resolves(doc: string, token: string): boolean {
  return expandBraces(token).some((pattern) =>
    [pattern, join(dirname(doc), pattern), join('docs/screenshots', pattern)].some((candidate) =>
      pattern.includes('*') ? globMatches(candidate) : existsSync(resolve(ROOT, candidate)),
    ),
  );
}

const referenced = new Set<string>();
const missing: string[] = [];

for (const doc of DOCS) {
  // URLs are not repo assets; drop them before tokenizing.
  const text = readFileSync(resolve(ROOT, doc), 'utf8').replace(/https?:\/\/\S+/g, ' ');
  for (const token of text.match(IMAGE_TOKEN) ?? []) {
    referenced.add(token);
    // `...-before-menu.webp` is prose shorthand and `test-results/` is Playwright output.
    if (token.includes('...') || token.startsWith('test-results/')) continue;
    if (NOT_REPO_ASSETS.has(token)) continue;
    if (!resolves(doc, token)) missing.push(`${doc}: ${token}`);
  }
}

describe('documentation screenshot references', () => {
  it('every image reference in README.md and docs/ points at a tracked file', () => {
    expect(missing).toEqual([]);
  });

  it('keeps the not-a-repo-asset list free of stale entries', () => {
    expect([...NOT_REPO_ASSETS.keys()].filter((token) => !referenced.has(token))).toEqual([]);
  });
});

