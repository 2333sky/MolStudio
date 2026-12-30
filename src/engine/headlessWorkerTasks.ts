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
/**
 * Byte budget for retained `HeadlessLoadedStructure` graphs across cached entries.
 * Measured retained heap for 6FVV (110,420 atoms, 112,345 bonds) is ~122 MiB
 * (formula estimates ~150 MiB; ~1.15 KB/atom plus bond/source-text footprint),
 * so 6 large entries by count alone
 * could retain ~1 GiB+ in the worker. Default 512 MiB holds several medium structures
 * while evicting older ones before multi-gigabyte structures accumulate.
 */
export const DEFAULT_HEADLESS_WORKER_CACHE_BYTES = 512 * 1024 * 1024;
const MAX_CANCELLED_IDS = 256;

/** Conservative post-load retained-heap estimate in bytes (V8 sliced strings may retain source text). */
export function estimateHeadlessLoadedBytes(
  loaded: HeadlessLoadedStructure,
  sourceTextLength: number,
): number {
  const atoms = loaded.table.atoms.length;
  const bonds = loaded.table.bonds.length;
  return atoms * 1150 + bonds * 64 + sourceTextLength * 2;
}

export interface HeadlessWorkerTaskRunnerOptions {
  maxCacheEntries?: number;
  maxCacheBytes?: number;
}

export interface HeadlessWorkerTaskRunner {
  handle(request: HeadlessWorkerRequest, post: (response: HeadlessWorkerResponse) => void): void;
  clearCache(): void;
  cachedObjectIds(): string[];
}

interface CacheEntry {
  signature: string;
  promise: Promise<HeadlessLoadedStructure>;
  bytes: number;
}

export function createHeadlessWorkerTaskRunner(
  options: HeadlessWorkerTaskRunnerOptions = {},
): HeadlessWorkerTaskRunner {
  const maxCacheEntries = Math.max(1, options.maxCacheEntries ?? DEFAULT_HEADLESS_WORKER_CACHE_SIZE);
  const maxCacheBytes = Math.max(1, options.maxCacheBytes ?? DEFAULT_HEADLESS_WORKER_CACHE_BYTES);
  const cache = new Map<string, CacheEntry>();
  const cancelledIds = new Set<number>();

  function rememberCancelled(id: number): void {
    cancelledIds.add(id);
    while (cancelledIds.size > MAX_CANCELLED_IDS) {
      const oldest = cancelledIds.values().next().value as number | undefined;
      if (oldest === undefined) break;
      cancelledIds.delete(oldest);
    }
  }

  function evictToBudget(protectedKey: string): void {
    const overBudget = (): boolean => {
      if (cache.size <= 1) return false;
      if (cache.size > maxCacheEntries) return true;
      let totalBytes = 0;
      for (const entry of cache.values()) totalBytes += entry.bytes;
      return totalBytes > maxCacheBytes;
    };
    // Insertion order = LRU recency order (most recently touched entries last).
    // Never evict `protectedKey`, and never evict the last remaining entry.
    for (const key of [...cache.keys()]) {
      if (!overBudget()) break;
      if (key === protectedKey) continue;
      cache.delete(key);
    }
  }

  function touch(key: string, entry: CacheEntry): void {
    cache.delete(key);
    cache.set(key, entry);
    evictToBudget(key);
  }

  function ensureLoaded(source: HeadlessSourceSpec): Promise<HeadlessLoadedStructure> {
    const cached = cache.get(source.objectId);
    if (cached && cached.signature === source.signature) {
      touch(source.objectId, cached);
      return cached.promise;
    }
    const sourceChars = source.sourceText.length;
    const entry: CacheEntry = {
      signature: source.signature,
      // Pre-load footprint estimate until parsing completes and refines it.
      bytes: sourceChars * 12 + 64 * 1024,
      promise: loadHeadlessStructure(source.objectId, source.format, source.sourceText),
    };
    entry.promise = entry.promise.then(
      (loaded) => {
        entry.bytes = estimateHeadlessLoadedBytes(loaded, sourceChars);
        if (cache.get(source.objectId) === entry) evictToBudget(source.objectId);
        return loaded;
      },
      (err) => {
        if (cache.get(source.objectId)?.promise === entry.promise) cache.delete(source.objectId);
        throw err;
      },
    );
    touch(source.objectId, entry);
    return entry.promise;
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
