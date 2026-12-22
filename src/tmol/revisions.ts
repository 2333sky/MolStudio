/**
 * TMol revision history.
 *
 * Every structure the tool displays is a revision: the input the user loaded
 * (v1) plus one entry per verified edit artifact. Switching the displayed
 * version is only allowed after the stored text hashes to the digest recorded
 * for it, so an undo can never resurrect unverified coordinates.
 */

import { digestsMatch, sha256Hex } from './sha256';
import type { TmolRevision, TmolRevisionHistory } from './types';

/** Revisions kept per object; older entries are dropped from the front. */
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

function makeRevision(index: number, input: NewRevisionInput): TmolRevision {
  return {
    index,
    label: input.label,
    operation: input.operation,
    jobId: input.jobId,
    sha256: input.sha256,
    verified: input.verified,
    text: input.text,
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
    entries: [makeRevision(1, base)],
    index: 0,
    nextIndex: 2,
  };
}

export function currentRevision(history: TmolRevisionHistory | null | undefined): TmolRevision | null {
  if (!history) return null;
  return history.entries[history.index] ?? null;
}

export function canUndo(history: TmolRevisionHistory | null | undefined): boolean {
  return Boolean(history && history.index > 0);
}

export function canRedo(history: TmolRevisionHistory | null | undefined): boolean {
  return Boolean(history && history.index < history.entries.length - 1);
}

/**
 * Appends a revision after the displayed one, dropping any redo tail. Returns
 * a new history object; the input is never mutated.
 */
export function appendRevision(
  history: TmolRevisionHistory,
  input: NewRevisionInput,
): TmolRevisionHistory {
  const kept = history.entries.slice(0, history.index + 1);
  const revision = makeRevision(history.nextIndex, input);
  const entries = [...kept, revision];
  let index = entries.length - 1;
  let nextIndex = history.nextIndex + 1;
  while (entries.length > TMOL_HISTORY_LIMIT) {
    entries.shift();
    index -= 1;
  }
  if (index < 0) index = 0;
  return { ...history, entries, index, nextIndex };
}

/** Moves the displayed revision by `delta`; null when that step is not possible. */
export function stepHistory(
  history: TmolRevisionHistory,
  delta: -1 | 1,
): TmolRevisionHistory | null {
  const index = history.index + delta;
  if (index < 0 || index >= history.entries.length) return null;
  return { ...history, index };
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
