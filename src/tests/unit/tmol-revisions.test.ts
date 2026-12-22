import { describe, expect, it } from 'vitest';
import {
  TMOL_HISTORY_LIMIT,
  appendRevision,
  canRedo,
  canUndo,
  childRevisions,
  createHistory,
  currentRevision,
  parentRevision,
  revisionLineage,
  revisionTree,
  stepHistory,
  verifyRevision,
} from '@/tmol/revisions';
import { sha256Hex } from '@/tmol/sha256';

/**
 * Revision tree: an edit hangs off the revision it was computed from, undo and
 * redo only move along entries whose stored text still hashes to the digest
 * recorded for it, and nothing is deleted when an older revision is edited.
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

function labels(history: { entries: { label: string }[] }): string[] {
  return history.entries.map((revision) => revision.label);
}

describe('revision tree', () => {
  it('starts at v1 and appends verified edits', async () => {
    const base = await entry('Input', 'INPUT');
    const history = createHistory('obj', '1ubq', base);
    expect(currentRevision(history)?.index).toBe(1);
    expect(canUndo(history)).toBe(false);

    const next = appendRevision(history, await entry('Repack', 'EDIT 1'));
    expect(next.entries.map((revision) => revision.index)).toEqual([1, 2]);
    expect(currentRevision(next)?.label).toBe('Repack');
    expect(currentRevision(next)?.parent).toBe(1);
    expect(canUndo(next)).toBe(true);
    expect(canRedo(next)).toBe(false);
  });

  it('steps back and forward and stops at both ends', async () => {
    let history = createHistory('obj', '1ubq', await entry('Input', 'INPUT'));
    history = appendRevision(history, await entry('Minimize', 'EDIT 1'));
    history = appendRevision(history, await entry('Mutate', 'EDIT 2'));

    const back = stepHistory(history, -1);
    expect(back && currentRevision(back)?.label).toBe('Minimize');
    const root = stepHistory(back!, -1);
    expect(root && currentRevision(root)?.label).toBe('Input');
    expect(stepHistory(root!, -1)).toBeNull();
    expect(stepHistory(history, 1)).toBeNull();
  });

  it('keeps the later revisions as a branch when a new edit lands on an older revision', async () => {
    let history = createHistory('obj', '1ubq', await entry('Input', 'INPUT'));
    history = appendRevision(history, await entry('Repack', 'EDIT 1'));
    history = stepHistory(history, -1)!;
    const next = appendRevision(history, await entry('Mutate', 'EDIT 2'));

    expect(labels(next)).toEqual(['Input', 'Repack', 'Mutate']);
    expect(next.entries.map((revision) => revision.parent)).toEqual([null, 1, 1]);
    expect(next.index).toBe(2);
    expect(canRedo(next)).toBe(false);
    expect(childRevisions(next, 1).map((revision) => revision.label)).toEqual(['Repack', 'Mutate']);
  });

  it('returns to the branch an undo came from', async () => {
    let history = createHistory('obj', '1ubq', await entry('Input', 'INPUT'));
    history = appendRevision(history, await entry('Repack', 'EDIT 1'));
    history = stepHistory(history, -1)!;
    history = appendRevision(history, await entry('Mutate', 'EDIT 2'));
    // Undo twice from the new branch, then walk back into the first one.
    history = stepHistory(history, -1)!;
    expect(currentRevision(history)?.label).toBe('Input');
    const back = stepHistory(history, -1);
    expect(back).toBeNull();

    const onInput = { ...history, index: 0 };
    const intoMutate = stepHistory(onInput, 1);
    expect(intoMutate && currentRevision(intoMutate)?.label).toBe('Mutate');

    const fromRepack = stepHistory(
      { ...onInput, path: { 1: 2 } },
      1,
    );
    expect(fromRepack && currentRevision(fromRepack)?.label).toBe('Repack');
  });

  it('reports the lineage and the whole tree', async () => {
    let history = createHistory('obj', '1ubq', await entry('Input', 'INPUT'));
    history = appendRevision(history, await entry('Repack', 'EDIT 1'));
    history = appendRevision(history, await entry('Minimize', 'EDIT 2'));
    history = stepHistory(history, -1)!;
    history = appendRevision(history, await entry('Mutate', 'EDIT 3'));

    expect(revisionLineage(history).map((revision) => revision.label)).toEqual([
      'Input',
      'Repack',
      'Mutate',
    ]);
    const tree = revisionTree(history);
    expect(tree).toHaveLength(1);
    expect(tree[0].revision.label).toBe('Input');
    expect(tree[0].depth).toBe(0);
    expect(tree[0].children.map((node) => node.revision.label)).toEqual(['Repack']);
    expect(tree[0].children[0].children.map((node) => node.revision.label)).toEqual([
      'Minimize',
      'Mutate',
    ]);
    expect(tree[0].children[0].children.map((node) => node.depth)).toEqual([2, 2]);
    expect(parentRevision(history, currentRevision(history))?.label).toBe('Repack');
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
    // The trimmed parent is gone, so the oldest kept revision reads as a root.
    expect(parentRevision(history, history.entries[0])).toBeNull();
    expect(revisionTree(history)[0].revision.index).toBe(history.entries[0].index);
  });

  it('verifies a revision against its recorded digest', async () => {
    const revision = { ...(await entry('Repack', 'EDIT 1')), index: 2, parent: 1, createdAt: 0 };
    expect(await verifyRevision(revision)).toBe(true);
    expect(await verifyRevision({ ...revision, text: 'TAMPERED' })).toBe(false);
    expect(await verifyRevision({ ...revision, sha256: 'not-a-digest' })).toBe(false);
  });
});
