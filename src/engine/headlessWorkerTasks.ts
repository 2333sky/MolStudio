/**
 * Worker-side task execution for headless structure loading, valence hints, and
 * NCI interactions.
 *
 * Holds parsed Mol* `Structure` instances (inside `HeadlessLoadedStructure`)
 * strictly inside this thread in a bounded LRU cache keyed by objectId +
 * `signature`. Pure JS / `Map` results are posted back. This module never
 * references `self` or DOM globals, so it can also be unit-tested directly.
 */
import {
  computeHeadlessInteractions,
  loadHeadlessStructure,
  type HeadlessLoadedStructure,
} from './molstarCore';
import {
  serializeWorkerError,
  type HeadlessSourceSpec,
  type HeadlessWorkerRequest,
  type HeadlessWorkerResponse,
} from './headlessComputeProtocol';

export const DEFAULT_HEADLESS_WORKER_CACHE_SIZE = 6;
const MAX_CANCELLED_IDS = 256;

export interface HeadlessWorkerTaskRunnerOptions {
  maxCacheEntries?: number;
}

export interface HeadlessWorkerTaskRunner {
  handle(request: HeadlessWorkerRequest, post: (response: HeadlessWorkerResponse) => void): void;
  clearCache(): void;
  cachedObjectIds(): string[];
}

export function createHeadlessWorkerTaskRunner(
  options: HeadlessWorkerTaskRunnerOptions = {},
): HeadlessWorkerTaskRunner {
  const maxCacheEntries = Math.max(1, options.maxCacheEntries ?? DEFAULT_HEADLESS_WORKER_CACHE_SIZE);
  const cache = new Map<string, { signature: string; promise: Promise<HeadlessLoadedStructure> }>();
  const cancelledIds = new Set<number>();

  function rememberCancelled(id: number): void {
    cancelledIds.add(id);
    while (cancelledIds.size > MAX_CANCELLED_IDS) {
      const oldest = cancelledIds.values().next().value as number | undefined;
      if (oldest === undefined) break;
      cancelledIds.delete(oldest);
    }
  }

  function touch(key: string, entry: { signature: string; promise: Promise<HeadlessLoadedStructure> }): void {
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > maxCacheEntries) {
      const oldestKey = cache.keys().next().value as string | undefined;
      if (oldestKey === undefined || oldestKey === key) break;
      cache.delete(oldestKey);
    }
  }

  function ensureLoaded(source: HeadlessSourceSpec): Promise<HeadlessLoadedStructure> {
    const cached = cache.get(source.objectId);
    if (cached && cached.signature === source.signature) {
      touch(source.objectId, cached);
      return cached.promise;
    }
    const promise = loadHeadlessStructure(source.objectId, source.format, source.sourceText).catch((err) => {
      if (cache.get(source.objectId)?.promise === promise) cache.delete(source.objectId);
      throw err;
    });
    const entry = { signature: source.signature, promise };
    touch(source.objectId, entry);
    return promise;
  }

  function postIfNotCancelled(
    id: number,
    post: (response: HeadlessWorkerResponse) => void,
    build: () => HeadlessWorkerResponse,
  ): void {
    if (cancelledIds.delete(id)) return;
    try {
      post(build());
    } catch {
      // `postMessage` clone failures must not crash the worker loop.
      post({
        type: 'headless-response',
        id,
        ok: false,
        error: serializeWorkerError(new Error('Failed to serialize headless worker result.')),
      });
    }
  }

  return {
    handle(request, post) {
      if (!request || typeof request !== 'object') return;
      if (request.type === 'headless-cancel') {
        rememberCancelled(request.targetId);
        return;
      }
      if (request.type === 'headless-invalidate') {
        if (typeof request.objectId === 'string') cache.delete(request.objectId);
        else cache.clear();
        return;
      }
      if (request.type === 'headless-load') {
        void (async () => {
          try {
            const loaded = await ensureLoaded(request.source);
            const result = {
              objectId: loaded.objectId,
              valenceHints: loaded.valenceHints,
              ...(request.includeTable ? { table: loaded.table } : {}),
            };
            postIfNotCancelled(request.id, post, () => ({
              type: 'headless-response',
              id: request.id,
              ok: true,
              kind: 'load',
              result,
            }));
          } catch (error) {
            if (cancelledIds.has(request.id)) {
              cancelledIds.delete(request.id);
              return;
            }
            post({ type: 'headless-response', id: request.id, ok: false, error: serializeWorkerError(error) });
          }
        })();
        return;
      }
      if (request.type === 'headless-interactions') {
        void (async () => {
          try {
            const loaded = new Map<string, HeadlessLoadedStructure>();
            for (const source of request.sources) {
              loaded.set(source.objectId, await ensureLoaded(source));
            }
            const ligandMap = new Map<string, Set<string>>();
            for (const [objectId, keys] of request.ligand) {
              ligandMap.set(objectId, new Set(keys));
            }
            const interactions = await computeHeadlessInteractions(loaded, ligandMap, request.cutoff);
            postIfNotCancelled(request.id, post, () => ({
              type: 'headless-response',
              id: request.id,
              ok: true,
              kind: 'interactions',
              result: { interactions },
            }));
          } catch (error) {
            if (cancelledIds.has(request.id)) {
              cancelledIds.delete(request.id);
              return;
            }
            post({ type: 'headless-response', id: request.id, ok: false, error: serializeWorkerError(error) });
          }
        })();
      }
    },
    clearCache() {
      cache.clear();
    },
    cachedObjectIds() {
      return [...cache.keys()];
    },
  };
}
