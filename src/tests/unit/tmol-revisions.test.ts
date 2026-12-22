import { describe, expect, it } from 'vitest';
import {
  TMOL_HISTORY_LIMIT,
  appendRevision,
  canRedo,
  canUndo,
  createHistory,
  currentRevision,
  stepHistory,
  verifyRevision,
} from '@/tmol/revisions';
import { sha256Hex } from '@/tmol/sha256';

/**
 * Revision history: undo/redo only moves along entries whose stored text still
 * hashes to the digest recorded for it.
 */

async function entry(label: string, text: string) {
  return {
    label,
    operation: 'tmol.edit',
    jobId: `job-${label}`,
    sha256: await sha256Hex(text),
    verified: true,
    text,
    format: 'pdb' as const,
  };
}

describe('revision history', () => {
  it('starts at v1 and appends verified edits', async () => {
    const base = await entry('Input', 'INPUT');
    const history = createHistory('obj', '1ubq', base);
    expect(currentRevision(history)?.index).toBe(1);
    expect(canUndo(history)).toBe(false);

    const next = appendRevision(history, await entry('Repack', 'EDIT 1'));
    expect(next.entries.map((revision) => revision.index)).toEqual([1, 2]);
    expect(currentRevision(next)?.label).toBe('Repack');
    expect(canUndo(next)).toBe(true);
    expect(canRedo(next)).toBe(false);
  });

  it('steps back and forward and stops at both ends', async () => {
    let history = createHistory('obj', '1ubq', await entry('Input', 'INPUT'));
    history = appendRevision(history, await entry('Minimize', 'EDIT 1'));
    history = appendRevision(history, await entry('Mutate', 'EDIT 2'));

    const back = stepHistory(history, -1);
    expect(back && currentRevision(back)?.label).toBe('Minimize');
    expect(stepHistory(back!, -1)?.entries[stepHistory(back!, -1)!.index].label).toBe('Input');
    expect(stepHistory(back!, -1) && stepHistory(stepHistory(back!, -1)!, -1)).toBeNull();
    expect(stepHistory(history, 1)).toBeNull();
  });

  it('drops the redo tail when a new edit lands on an older revision', async () => {
    let history = createHistory('obj', '1ubq', await entry('Input', 'INPUT'));
    history = appendRevision(history, await entry('Repack', 'EDIT 1'));
    history = stepHistory(history, -1)!;
    const next = appendRevision(history, await entry('Mutate', 'EDIT 2'));

    expect(next.entries.map((revision) => revision.label)).toEqual(['Input', 'Mutate']);
    expect(next.index).toBe(1);
    expect(canRedo(next)).toBe(false);
  });

  it('keeps revision numbers stable when the oldest entries are trimmed', async () => {
    let history = createHistory('obj', '1ubq', await entry('Input', 'INPUT'));
    for (let i = 0; i < TMOL_HISTORY_LIMIT; i += 1) {
      history = appendRevision(history, await entry(`Edit ${i}`, `EDIT ${i}`));
    }
    expect(history.entries).toHaveLength(TMOL_HISTORY_LIMIT);
    expect(history.entries[0].label).not.toBe('Input');
    expect(history.entries[history.entries.length - 1].index).toBe(TMOL_HISTORY_LIMIT + 1);
    expect(history.index).toBe(history.entries.length - 1);
  });

  it('verifies a revision against its recorded digest', async () => {
    const revision = { ...(await entry('Repack', 'EDIT 1')), index: 2, createdAt: 0 };
    expect(await verifyRevision(revision)).toBe(true);
    expect(await verifyRevision({ ...revision, text: 'TAMPERED' })).toBe(false);
    expect(await verifyRevision({ ...revision, sha256: 'not-a-digest' })).toBe(false);
  });
});
