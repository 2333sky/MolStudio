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
 * Byte budget for retained `HeadlessCachedStructure` graphs in the worker LRU.
 * Cached entries drop `rawAtoms`, `bonds` (raw rows)
 * and `unitRanges` after load and use a lazy `posByKey` view instead of an
 * eager `{x, y, z}` Map, retaining only what `includeTable`, valence hints and
 * NCI computation read. Measured narrowed retained heap (`--expose-gc`
 * double-GC delta, Node v22 Linux x86_64; see
 * `docs/benchmarks/million-atoms-issue85-2026-12-30.md`) is ~63.4 MiB for 6FVV
 * (110,420 atoms; down from ~116.4 MiB baseline worker cache), ~13.1 MiB for
 * 3HYW (22,002 atoms; down from ~23.8 MiB), and ~1.2 MiB for 11FB (down from
 * ~1.9 MiB). Default 512 MiB bounds multi-structure retention while keeping
 * several medium structures.
 */
export const DEFAULT_HEADLESS_WORKER_CACHE_BYTES = 512 * 1024 * 1024;
const MAX_CANCELLED_IDS = 256;

/** Cached subset of `HeadlessLoadedStructure` retained by the worker LRU. */
export type HeadlessCachedStructure = Pick<
  HeadlessLoadedStructure,
  'objectId' | 'structure' | 'table' | 'atomsByUnit' | 'posByKey' | 'valenceHints'
>;

/**
 * Conservative post-load retained-heap estimate in bytes for the narrowed
 * worker cache entry. Source text is no longer retained once parsed, so only
 * table atoms/bonds and a fixed graph/Mol* base overhead are budgeted.
 * Intentionally over-estimates measured narrowed retained heap (~1.40–1.48×
 * on medium/large synthetic and real mmCIF tiers, ~1.70× on tiny 11FB) so the
 * byte budget never under-counts and over-admits cache entries.
 */
export function estimateHeadlessLoadedBytes(
  loaded: Pick<HeadlessLoadedStructure, 'table'>,
  _sourceTextLength?: number,
): number {
  const atoms = loaded.table.atoms.length;
  const bonds = loaded.table.bonds.length;
  return atoms * 800 + bonds * 64 + 768 * 1024;
}

/**
 * Project a freshly loaded structure onto the narrowed graph retained by the
 * worker LRU. Drops `rawAtoms`, `bonds` (raw rows) and `unitRanges`, which no
 * worker request handler reads after load.
 */
export function toHeadlessCachedStructure(loaded: HeadlessLoadedStructure): HeadlessCachedStructure {
  const { rawAtoms: _rawAtoms, bonds: _bonds, unitRanges: _unitRanges, ...runtime } = loaded;
  return runtime;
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
  promise: Promise<HeadlessCachedStructure>;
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

  function ensureLoaded(source: HeadlessSourceSpec): Promise<HeadlessCachedStructure> {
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
      promise: loadHeadlessStructure(source.objectId, source.format, source.sourceText).then(
        toHeadlessCachedStructure,
      ),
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
            const loaded = new Map<string, HeadlessCachedStructure>();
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
