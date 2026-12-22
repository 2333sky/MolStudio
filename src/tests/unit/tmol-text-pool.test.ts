import { beforeEach, describe, expect, it } from 'vitest';
import { appendRevision, createHistory } from '@/tmol/revisions';
import {
  internStructureText,
  resetTextPool,
  textPoolStats,
  TMOL_TEXT_POOL_LIMIT,
} from '@/tmol/textPool';

/**
 * Structure text pool: a revision tree keeps the coordinates of every revision
 * it can display, and the same structure keeps coming back (a repack that
 * changed nothing, a re-run, an undo). One canonical instance per distinct text
 * keeps memory flat; the key is the content, so a digest that disagrees with
 * its text can never make two different structures look like one.
 */

beforeEach(() => {
  resetTextPool();
});

describe('structure text pool', () => {
  it('returns the same instance for the same text and counts the reuse', () => {
    const first = internStructureText('ATOM      1  N   ALA A   1');
    const second = internStructureText('ATOM      1  N   ALA A   1');

    expect(second).toBe(first);
    expect(textPoolStats()).toEqual({
      entries: 1,
      hits: 1,
      misses: 1,
      characters: first.length,
    });
  });

  it('never shares two texts that only look alike', () => {
    const first = internStructureText('ATOM 1');
    const second = internStructureText('ATOM 2');

    expect(second).not.toBe(first);
    expect(textPoolStats().entries).toBe(2);
  });

  it('drops the least recently used text once the pool is full', () => {
    for (let index = 0; index < TMOL_TEXT_POOL_LIMIT; index += 1) {
      internStructureText(`text ${index}`);
    }
    // Touch the oldest one so it is no longer the least recently used.
    internStructureText('text 0');
    internStructureText('text new');

    expect(textPoolStats().entries).toBe(TMOL_TEXT_POOL_LIMIT);

    const misses = textPoolStats().misses;
    internStructureText('text 1');
    expect(textPoolStats().misses).toBe(misses + 1);
    internStructureText('text 0');
    expect(textPoolStats().misses).toBe(misses + 1);
  });

  it('lets two revisions that hold the same structure share one text', () => {
    const base = {
      label: 'input',
      operation: 'input',
      jobId: null,
      sha256: 'a'.repeat(64),
      verified: true,
      text: 'ATOM      1  N   ALA A   1',
      format: 'pdb' as const,
    };
    const history = appendRevision(createHistory('obj', '1ubq', base), {
      ...base,
      label: 'Repack',
      operation: 'tmol.repack',
    });

    expect(history.entries[1].text).toBe(history.entries[0].text);
    expect(textPoolStats()).toMatchObject({ entries: 1, hits: 1, misses: 1 });
  });
});
