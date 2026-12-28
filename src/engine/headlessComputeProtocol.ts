/**
 * Wire protocol for the headless structure/valence/NCI Web Worker.
 *
 * Only structured-clone-safe payloads cross `postMessage`: strings, numbers,
 * plain objects, arrays and `Map`s of plain data. Mol* `Structure` and `Unit`
 * instances never leave the thread that created them.
 */
import type { AtomTable } from '../domain/atoms';
import type { AtomValenceHint } from '../tools/hydrogens';
import type { ViewerNativeInteraction } from './types';

export type HeadlessSourceFormat = 'pdb' | 'mmcif';

export interface HeadlessSourceSpec {
  objectId: string;
  format: HeadlessSourceFormat;
  sourceText: string;
  /** Session viewerSignature — guards worker cache against stale coordinates/edits. */
  signature: string;
}

export type HeadlessWorkerRequest =
  | {
      type: 'headless-load';
      id: number;
      source: HeadlessSourceSpec;
      includeTable: boolean;
    }
  | {
      type: 'headless-interactions';
      id: number;
      sources: HeadlessSourceSpec[];
      /** [objectId, ligandAtomKeys[]] entries preserving Set insertion order. */
      ligand: Array<[string, string[]]>;
      cutoff: number;
    }
  | {
      type: 'headless-cancel';
      id: number;
      targetId: number;
    }
  | {
      type: 'headless-invalidate';
      id: number;
      objectId?: string;
    };

export interface SerializedWorkerError {
  message: string;
  name: string;
  stack?: string;
}

export interface HeadlessLoadWorkerPayload {
  objectId: string;
  valenceHints: Map<string, AtomValenceHint>;
  /** Present when requested (`includeTable: true`). */
  table?: AtomTable;
}

export interface HeadlessInteractionsWorkerPayload {
  interactions: ViewerNativeInteraction[];
}

export type HeadlessWorkerResponse =
  | {
      type: 'headless-response';
      id: number;
      ok: true;
      kind: 'load';
      result: HeadlessLoadWorkerPayload;
    }
  | {
      type: 'headless-response';
      id: number;
      ok: true;
      kind: 'interactions';
      result: HeadlessInteractionsWorkerPayload;
    }
  | {
      type: 'headless-response';
      id: number;
      ok: false;
      error: SerializedWorkerError;
    };

export function serializeWorkerError(error: unknown): SerializedWorkerError {
  if (error instanceof Error) {
    return {
      message: error.message || String(error),
      name: error.name || 'Error',
      ...(error.stack ? { stack: error.stack } : {}),
    };
  }
  return { message: typeof error === 'string' ? error : String(error), name: 'Error' };
}

export function deserializeWorkerError(error: SerializedWorkerError | undefined): Error {
  const message = error?.message || 'Headless worker request failed.';
  const err = new Error(message);
  if (error?.name) err.name = error.name;
  if (error?.stack) err.stack = error.stack;
  return err;
}

export function headlessAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('The operation was aborted.', 'AbortError');
  }
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}
