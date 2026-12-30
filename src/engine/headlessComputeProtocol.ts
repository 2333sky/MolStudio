/**
 * Wire protocol for the headless structure/valence/NCI/SASA/pocket Web Worker.
 *
 * Only structured-clone-safe payloads cross `postMessage`: strings, numbers,
 * plain objects, arrays and `Map`s of plain data. Mol* `Structure` and `Unit`
 * instances never leave the thread that created them.
 */
import type { AtomTable } from '../domain/atoms';
import type { AtomValenceHint } from '../tools/hydrogens';
import type { PocketAnalysis, PocketScope } from '../tools/pocket';
import type { ViewerNativeInteraction } from './types';

export type HeadlessSourceFormat = 'pdb' | 'mmcif';

export type HeadlessTaskPriority = 'high' | 'normal' | 'low';

export interface HeadlessSourceSpec {
  objectId: string;
  format: HeadlessSourceFormat;
  sourceText: string;
  /** Session viewerSignature — guards worker cache against stale coordinates/edits. */
  signature: string;
}

/**
 * Compact atom payload for Worker SASA / pocket compute. Coordinates and flags
 * are taken verbatim from the main thread's `obj.atoms` so Worker results match
 * inline `obj.atoms` results bit-for-bit (never re-parsed/rounded source text).
 */
export interface HeadlessComputeAtom {
  key: string;
  x: number;
  y: number;
  z: number;
  elem: string;
  chain: string;
  resi: string;
  resn: string;
  residueKey: string;
  isHydrogen: boolean;
  isPolymer: boolean;
}

export interface HeadlessComputeObjectSpec {
  objectId: string;
  name: string;
  /** `viewerSignature(obj)` (includes `obj.revision` and structure hash). */
  signature: string;
  /** Sent only when uploading to (or refreshing) the worker atom cache. */
  atoms?: HeadlessComputeAtom[];
}

/** `error.name` used when a spec omitted `atoms` and the worker cache missed. */
export const HEADLESS_ATOM_CACHE_MISS_ERROR_NAME = 'HeadlessAtomCacheMissError';

export type HeadlessWorkerRequest =
  | {
      type: 'headless-load';
      id: number;
      source: HeadlessSourceSpec;
      includeTable: boolean;
      priority?: HeadlessTaskPriority;
    }
  | {
      type: 'headless-interactions';
      id: number;
      sources: HeadlessSourceSpec[];
      /** [objectId, ligandAtomKeys[]] entries preserving Set insertion order. */
      ligand: Array<[string, string[]]>;
      cutoff: number;
      priority?: HeadlessTaskPriority;
    }
  | {
      type: 'headless-sasa';
      id: number;
      objects: HeadlessComputeObjectSpec[];
      /** [objectId, targetAtomKeys[]] entries; omitted keys are not computed. */
      targets: Array<[string, string[]]>;
      probeRadius: number;
      priority?: HeadlessTaskPriority;
    }
  | {
      type: 'headless-pocket';
      id: number;
      /** All scene objects in `state.objects` order (order affects tie-breaks). */
      objects: HeadlessComputeObjectSpec[];
      reference: Array<[string, string[]]>;
      cutoff: number;
      heavyOnly: boolean;
      byres: boolean;
      scope?: PocketScope;
      priority?: HeadlessTaskPriority;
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

export interface HeadlessSasaWorkerPayload {
  areas: Array<[string, Map<string, number>]>;
}

export interface HeadlessPocketWorkerPayload {
  analysis: PocketAnalysis;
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
      ok: true;
      kind: 'sasa';
      result: HeadlessSasaWorkerPayload;
    }
  | {
      type: 'headless-response';
      id: number;
      ok: true;
      kind: 'pocket';
      result: HeadlessPocketWorkerPayload;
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
