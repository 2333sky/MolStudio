/**
 * TMol revision tree.
 *
 * Every structure the tool displays is a revision: the input the user loaded
 * (v1) plus one entry per verified edit artifact. Each edit hangs off the
 * revision it was computed from, so an edit made on an older revision becomes a
 * branch instead of deleting the revisions that followed it. Switching the
 * displayed version is only allowed after the stored text hashes to the digest
 * recorded for it, so an undo can never resurrect unverified coordinates.
 */

import { digestsMatch, sha256Hex } from './sha256';
import { internStructureText } from './textPool';
import type { TmolRevision, TmolRevisionHistory } from './types';

/** Revisions kept per object; the oldest entries are dropped first. */
export const TMOL_HISTORY_LIMIT = 12;

export interface NewRevisionInput {
  label: string;
  operation: string;
  jobId: string | null;
  sha256: string;
  verified: boolean;
  text: string;
  format: 'pdb' | 'mmcif';
}

function makeRevision(index: number, parent: number | null, input: NewRevisionInput): TmolRevision {
  return {
    index,
    parent,
    label: input.label,
    operation: input.operation,
    jobId: input.jobId,
    sha256: input.sha256,
    verified: input.verified,
    // Identical structures share one string instance (see textPool).
    text: internStructureText(input.text),
    format: input.format,
    createdAt: Date.now(),
  };
}

export function createHistory(
  objectId: string,
  objectName: string,
  base: NewRevisionInput,
): TmolRevisionHistory {
  return {
    objectId,
    objectName,
    entries: [makeRevision(1, null, base)],
    index: 0,
    nextIndex: 2,
    path: {},
  };
}

export function currentRevision(history: TmolRevisionHistory | null | undefined): TmolRevision | null {
  if (!history) return null;
  return history.entries[history.index] ?? null;
}

function positionOf(history: TmolRevisionHistory, index: number): number {
  return history.entries.findIndex((entry) => entry.index === index);
}

function revisionAt(history: TmolRevisionHistory, index: number): TmolRevision | null {
  const position = positionOf(history, index);
  return position < 0 ? null : history.entries[position];
}

/** The revision an entry was computed from; null for a root or a trimmed parent. */
export function parentRevision(
  history: TmolRevisionHistory | null | undefined,
  revision: TmolRevision | null | undefined,
): TmolRevision | null {
  if (!history || !revision || revision.parent === null) return null;
  return revisionAt(history, revision.parent);
}

/** Every revision computed from `index`, oldest first. */
export function childRevisions(
  history: TmolRevisionHistory | null | undefined,
  index: number,
): TmolRevision[] {
  if (!history) return [];
  return history.entries
    .filter((entry) => entry.parent === index && positionOf(history, index) >= 0)
    .sort((a, b) => a.index - b.index);
}

export function canUndo(history: TmolRevisionHistory | null | undefined): boolean {
  return parentRevision(history, currentRevision(history)) !== null;
}

export function canRedo(history: TmolRevisionHistory | null | undefined): boolean {
  const shown = currentRevision(history);
  return Boolean(history && shown && childRevisions(history, shown.index).length > 0);
}

/**
 * Appends a revision computed from the displayed one. Nothing is deleted: the
 * revisions that followed the displayed one stay reachable as a sibling branch.
 * Returns a new history object; the input is never mutated.
 */
export function appendRevision(
  history: TmolRevisionHistory,
  input: NewRevisionInput,
): TmolRevisionHistory {
  const shown = history.entries[history.index] ?? null;
  const revision = makeRevision(history.nextIndex, shown ? shown.index : null, input);
  const entries = [...history.entries, revision];
  let index = entries.length - 1;
  const nextIndex = history.nextIndex + 1;
  // A dropped entry may be somebody's parent; such children read as roots, so
  // no revision ever points at text that is no longer kept.
  while (entries.length > TMOL_HISTORY_LIMIT) {
    entries.shift();
    index -= 1;
  }
  if (index < 0) index = 0;
  const present = new Set(entries.map((entry) => entry.index));
  const path: Record<number, number> = {};
  for (const [from, to] of Object.entries(history.path)) {
    if (present.has(Number(from)) && present.has(to)) path[Number(from)] = to;
  }
  // The new branch is the one a redo from its parent continues into.
  if (shown) path[shown.index] = revision.index;
  return { ...history, entries, index, nextIndex, path };
}

/**
 * Moves the displayed revision to its parent (`-1`) or into the branch it
 * continues into (`+1`); null when that step is not possible. Stepping back
 * remembers the child it came from, so a redo returns to the same branch.
 */
export function stepHistory(
  history: TmolRevisionHistory,
  delta: -1 | 1,
): TmolRevisionHistory | null {
  const shown = history.entries[history.index];
  if (!shown) return null;
  if (delta === -1) {
    const parent = parentRevision(history, shown);
    if (!parent) return null;
    return {
      ...history,
      index: positionOf(history, parent.index),
      path: { ...history.path, [parent.index]: shown.index },
    };
  }
  const children = childRevisions(history, shown.index);
  if (children.length === 0) return null;
  const preferred = history.path[shown.index];
  const next = children.find((child) => child.index === preferred) ?? children[children.length - 1];
  return { ...history, index: positionOf(history, next.index) };
}

/** The displayed revision and its ancestors, root first. */
export function revisionLineage(
  history: TmolRevisionHistory | null | undefined,
): TmolRevision[] {
  const shown = currentRevision(history);
  if (!history || !shown) return [];
  const chain: TmolRevision[] = [];
  const seen = new Set<number>();
  let cursor: TmolRevision | null = shown;
  while (cursor && !seen.has(cursor.index)) {
    seen.add(cursor.index);
    chain.unshift(cursor);
    cursor = parentRevision(history, cursor);
  }
  return chain;
}

export interface TmolRevisionNode {
  revision: TmolRevision;
  /** Position in `entries`, for the panel's active marker. */
  position: number;
  depth: number;
  children: TmolRevisionNode[];
}

/** The whole tree, roots first, each branch in creation order. */
export function revisionTree(
  history: TmolRevisionHistory | null | undefined,
): TmolRevisionNode[] {
  if (!history) return [];
  const present = new Set(history.entries.map((entry) => entry.index));
  const childrenOf = (index: number): TmolRevision[] =>
    history.entries
      .filter((entry) => entry.parent === index)
      .sort((a, b) => a.index - b.index);
  const build = (revision: TmolRevision, depth: number): TmolRevisionNode => ({
    revision,
    position: positionOf(history, revision.index),
    depth,
    children: childrenOf(revision.index).map((child) => build(child, depth + 1)),
  });
  const roots = history.entries
    .filter((entry) => entry.parent === null || !present.has(entry.parent))
    .sort((a, b) => a.index - b.index);
  return roots.map((root) => build(root, 0));
}

/** Re-hashes the stored text and compares it with the recorded digest. */
export async function verifyRevision(revision: TmolRevision): Promise<boolean> {
  try {
    const digest = await sha256Hex(revision.text);
    return digestsMatch(digest, revision.sha256);
  } catch {
    return false;
  }
}
