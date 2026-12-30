/**
 * Worker-side task execution for headless structure loading, valence hints, NCI
 * interactions, SASA and pocket analyses.
 *
 * Holds parsed Mol* `Structure` instances (inside `HeadlessLoadedStructure`)
 * strictly inside this thread in a bounded LRU cache keyed by objectId +
 * `signature`, and compact uploaded `obj.atoms` arrays in a separate bounded
 * compute-atom LRU (keyed by `objectId` + `signature`). Pure JS / `Map` results
 * are posted back. This module never references `self` or DOM globals, so it
 * can also be unit-tested directly.
 *
 * Scheduling: priority-ordered queue (`high` < `normal` < `low`, FIFO within a
 * priority) with bounded concurrency, in-flight request deduplication with
 * per-subscriber replies, and cooperative cancellation (`isCancelled`) so
 * cancelling one subscriber never kills work shared by another.
 */
import {
  computeHeadlessInteractions,
  loadHeadlessStructure,
  type HeadlessLoadedStructure,
} from './molstarCore';
import { clearSpatialGridCache } from '../domain/spatialGrid';
import {
  shrakeRupleyAreasAsync,
} from '../tools/colorThemes';
import {
  analyzePocketAsync,
  type PocketAnalysis,
  type PocketComputeOptions,
  type PocketObjectLike,
  type PocketOptions,
} from '../tools/pocket';
import {
  HEADLESS_ATOM_CACHE_MISS_ERROR_NAME,
  serializeWorkerError,
  type HeadlessComputeAtom,
  type HeadlessComputeObjectSpec,
  type HeadlessSourceSpec,
  type HeadlessTaskPriority,
  type HeadlessWorkerRequest,
  type HeadlessWorkerResponse,
} from './headlessComputeProtocol';
import type { ViewerNativeInteraction } from './types';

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
export const DEFAULT_HEADLESS_WORKER_MAX_CONCURRENCY = 4;
export const DEFAULT_HEADLESS_COMPUTE_ATOM_ENTRIES = 8;
export const DEFAULT_HEADLESS_COMPUTE_ATOM_BYTES = 512 * 1024 * 1024;
const MAX_CANCELLED_IDS = 256;
const MAX_DEDUPE_KEY_CHARS = 256 * 1024;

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
  maxConcurrency?: number;
  maxComputeObjectEntries?: number;
  maxComputeObjectBytes?: number;
  /** Cooperative chunk sizes for SASA / pocket compute (tests can tune). */
  yieldEvery?: number;
  yieldControl?: () => Promise<void>;
  /** Test seams (default to the real implementations). */
  loadStructure?: (
    objectId: string,
    format: 'pdb' | 'mmcif',
    sourceText: string,
  ) => Promise<HeadlessLoadedStructure>;
  computeInteractions?: (
    loaded: Map<string, HeadlessCachedStructure>,
    ligand: Map<string, Set<string>>,
    cutoff: number,
  ) => Promise<ViewerNativeInteraction[]>;
  computeSasa?: (
    atoms: ReadonlyArray<HeadlessComputeAtom>,
    probeRadius: number,
    targetKeys: ReadonlySet<string>,
    isCancelled: () => boolean,
  ) => Promise<Map<string, number>>;
  analyzePocket?: (
    objects: ReadonlyArray<PocketObjectLike>,
    reference: ReadonlyMap<string, ReadonlySet<string>>,
    options: PocketOptions,
    runOptions: PocketComputeOptions,
  ) => Promise<PocketAnalysis>;
}

export interface HeadlessWorkerTaskRunner {
  handle(request: HeadlessWorkerRequest, post: (response: HeadlessWorkerResponse) => void): void;
  clearCache(): void;
  cachedObjectIds(): string[];
  cachedComputeObjectIds(): string[];
}

interface CacheEntry {
  signature: string;
  promise: Promise<HeadlessCachedStructure>;
  bytes: number;
}

interface ComputeAtomEntry {
  signature: string;
  atoms: HeadlessComputeAtom[];
  bytes: number;
}

interface ScheduledSubscriber {
  id: number;
  post: (response: HeadlessWorkerResponse) => void;
}

interface ScheduledTask {
  seq: number;
  key: string | null;
  priorityRank: number;
  subscribers: Map<number, ScheduledSubscriber>;
  cancelled: boolean;
  started: boolean;
  execute: (isCancelled: () => boolean) => Promise<HeadlessWorkerResponse>;
}

const CANCELLED_TASK = Symbol('headless-task-cancelled');

function priorityRankOf(priority: HeadlessTaskPriority | undefined): number {
  switch (priority) {
    case 'high':
      return 0;
    case 'low':
      return 2;
    case 'normal':
    default:
      return 1;
  }
}

function atomPairsKey(pairs: Array<[string, string[]]>): string {
  return JSON.stringify(pairs);
}

function objectSignaturesKey(objects: HeadlessComputeObjectSpec[]): string {
  // Distinguish cache-upload vs cache-only requests so a cache-only request
  // never joins an upload-free computation and vice versa. `name` participates
  // because pocket warnings interpolate object names.
  return JSON.stringify(
    objects.map((o) => [o.objectId, o.name, o.signature, o.atoms ? 1 : 0]),
  );
}

function computeDedupeKey(request: HeadlessWorkerRequest): string | null {
  let key: string | null = null;
  if (request.type === 'headless-interactions') {
    key = `nci|c:${request.cutoff}|s:${request.sources
      .map((s) => `${s.objectId}:${s.format}:${s.signature}`)
      .join(';')}|l:${atomPairsKey(request.ligand)}`;
  } else if (request.type === 'headless-sasa') {
    key = `sasa|p:${request.probeRadius}|o:${objectSignaturesKey(request.objects)}|t:${atomPairsKey(request.targets)}`;
  } else if (request.type === 'headless-pocket') {
    key = `pocket|c:${request.cutoff}|h:${request.heavyOnly ? 1 : 0}|b:${request.byres ? 1 : 0}|s:${
      request.scope ?? ''
    }|o:${objectSignaturesKey(request.objects)}|r:${atomPairsKey(request.reference)}`;
  }
  if (key === null || key.length > MAX_DEDUPE_KEY_CHARS) return null;
  return key;
}

export function createHeadlessWorkerTaskRunner(
  options: HeadlessWorkerTaskRunnerOptions = {},
): HeadlessWorkerTaskRunner {
  const maxCacheEntries = Math.max(1, options.maxCacheEntries ?? DEFAULT_HEADLESS_WORKER_CACHE_SIZE);
  const maxCacheBytes = Math.max(1, options.maxCacheBytes ?? DEFAULT_HEADLESS_WORKER_CACHE_BYTES);
  const maxConcurrency = Math.max(1, options.maxConcurrency ?? DEFAULT_HEADLESS_WORKER_MAX_CONCURRENCY);
  const maxComputeObjectEntries = Math.max(
    1,
    options.maxComputeObjectEntries ?? DEFAULT_HEADLESS_COMPUTE_ATOM_ENTRIES,
  );
  const maxComputeObjectBytes = Math.max(
    1,
    options.maxComputeObjectBytes ?? DEFAULT_HEADLESS_COMPUTE_ATOM_BYTES,
  );
  const loadStructureImpl = options.loadStructure ?? loadHeadlessStructure;
  const computeInteractionsImpl = options.computeInteractions ?? computeHeadlessInteractions;

  const cache = new Map<string, CacheEntry>();
  const computeAtomCache = new Map<string, ComputeAtomEntry>();
  const cancelledIds = new Set<number>();

  const queue: ScheduledTask[] = [];
  const pendingTasksByKey = new Map<string, ScheduledTask>();
  const subscriberTask = new Map<number, ScheduledTask>();
  let activeCount = 0;
  let nextSeq = 1;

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
      promise: loadStructureImpl(source.objectId, source.format, source.sourceText).then(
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

  function computeAtomBytesTotal(): number {
    let total = 0;
    for (const entry of computeAtomCache.values()) total += entry.bytes;
    return total;
  }

  function evictComputeAtomsToBudget(protectedId: string): void {
    for (const key of [...computeAtomCache.keys()]) {
      if (computeAtomCache.size <= 1) break;
      if (computeAtomCache.size <= maxComputeObjectEntries && computeAtomBytesTotal() <= maxComputeObjectBytes) {
        break;
      }
      if (key === protectedId) continue;
      computeAtomCache.delete(key);
    }
  }

  function touchComputeAtom(objectId: string, entry: ComputeAtomEntry): void {
    computeAtomCache.delete(objectId);
    computeAtomCache.set(objectId, entry);
    evictComputeAtomsToBudget(objectId);
  }

  function atomCacheMiss(objectId: string): Error {
    const err = new Error(
      `Headless compute atom cache miss for '${objectId}' (re-upload atoms and retry).`,
    );
    err.name = HEADLESS_ATOM_CACHE_MISS_ERROR_NAME;
    return err;
  }

  /**
   * Resolve every requested object to `{ id, name, atoms }` synchronously at
   * task start. Returns fresh wrapper objects (current `spec.name` always wins)
   * around `entry.atoms` arrays which are never mutated in place, so LRU
   * eviction during `await` yields never disturbs an in-flight task.
   */
  function resolveComputeObjects(
    specs: ReadonlyArray<HeadlessComputeObjectSpec>,
  ): Array<{ id: string; name: string; atoms: HeadlessComputeAtom[] }> {
    const resolved: Array<{ id: string; name: string; atoms: HeadlessComputeAtom[] }> = [];
    for (const spec of specs) {
      const cached = computeAtomCache.get(spec.objectId);
      let entry: ComputeAtomEntry | undefined;
      if (cached && cached.signature === spec.signature) {
        entry = cached;
      } else {
        if (!spec.atoms) throw atomCacheMiss(spec.objectId);
        entry = {
          signature: spec.signature,
          atoms: spec.atoms,
          bytes: spec.atoms.length * 448 + spec.name.length * 2 + 1024,
        };
      }
      touchComputeAtom(spec.objectId, entry);
      resolved.push({ id: spec.objectId, name: spec.name, atoms: entry.atoms });
    }
    return resolved;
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

  function drain(): void {
    while (activeCount < maxConcurrency) {
      let bestIdx = -1;
      for (let i = 0; i < queue.length; i++) {
        const t = queue[i]!;
        if (t.cancelled || t.subscribers.size === 0) continue;
        if (bestIdx < 0) {
          bestIdx = i;
          continue;
        }
        const b = queue[bestIdx]!;
        if (t.priorityRank < b.priorityRank || (t.priorityRank === b.priorityRank && t.seq < b.seq)) {
          bestIdx = i;
        }
      }
      if (bestIdx < 0) return;
      const task = queue.splice(bestIdx, 1)[0]!;
      if (task.cancelled || task.subscribers.size === 0) continue;
      task.started = true;
      activeCount++;
      const isCancelled = () => task.cancelled || task.subscribers.size === 0;
      void (async () => {
        try {
          const template = await task.execute(isCancelled);
          if (isCancelled()) return;
          for (const sub of [...task.subscribers.values()]) {
            postIfNotCancelled(sub.id, sub.post, () => ({ ...template, id: sub.id }));
          }
        } catch (error) {
          if (isCancelled() || error === CANCELLED_TASK) return;
          for (const sub of [...task.subscribers.values()]) {
            postIfNotCancelled(sub.id, sub.post, () => ({
              type: 'headless-response',
              id: sub.id,
              ok: false,
              error: serializeWorkerError(error),
            }));
          }
        } finally {
          activeCount--;
          if (task.key && pendingTasksByKey.get(task.key) === task) {
            pendingTasksByKey.delete(task.key);
          }
          for (const subId of task.subscribers.keys()) {
            if (subscriberTask.get(subId) === task) subscriberTask.delete(subId);
          }
          drain();
        }
      })();
    }
  }

  function enqueueTask(
    request: HeadlessWorkerRequest,
    post: (response: HeadlessWorkerResponse) => void,
    execute: ScheduledTask['execute'],
  ): void {
    const dedupeKey = computeDedupeKey(request);
    if (dedupeKey !== null) {
      const existing = pendingTasksByKey.get(dedupeKey);
      if (existing && !existing.cancelled) {
        existing.subscribers.set(request.id, { id: request.id, post });
        subscriberTask.set(request.id, existing);
        const rank = priorityRankOf('priority' in request ? request.priority : undefined);
        if (rank < existing.priorityRank) existing.priorityRank = rank;
        drain();
        return;
      }
    }
    const task: ScheduledTask = {
      seq: nextSeq++,
      key: dedupeKey,
      priorityRank: priorityRankOf('priority' in request ? request.priority : undefined),
      subscribers: new Map([[request.id, { id: request.id, post }]]),
      cancelled: false,
      started: false,
      execute,
    };
    queue.push(task);
    if (dedupeKey !== null) pendingTasksByKey.set(dedupeKey, task);
    subscriberTask.set(request.id, task);
    drain();
  }

  return {
    handle(request, post) {
      if (!request || typeof request !== 'object') return;
      if (request.type === 'headless-cancel') {
        rememberCancelled(request.targetId);
        const task = subscriberTask.get(request.targetId);
        if (task) {
          task.subscribers.delete(request.targetId);
          subscriberTask.delete(request.targetId);
          if (task.subscribers.size === 0) {
            task.cancelled = true;
            if (!task.started) {
              const idx = queue.indexOf(task);
              if (idx >= 0) queue.splice(idx, 1);
            }
          }
        }
        drain();
        return;
      }
      if (request.type === 'headless-invalidate') {
        if (typeof request.objectId === 'string') {
          cache.delete(request.objectId);
          computeAtomCache.delete(request.objectId);
        } else {
          cache.clear();
          computeAtomCache.clear();
          clearSpatialGridCache();
        }
        return;
      }
      if (request.type === 'headless-load') {
        enqueueTask(request, post, async (isCancelled) => {
          const loaded = await ensureLoaded(request.source);
          if (isCancelled()) throw CANCELLED_TASK;
          return {
            type: 'headless-response',
            id: request.id,
            ok: true,
            kind: 'load',
            result: {
              objectId: loaded.objectId,
              valenceHints: loaded.valenceHints,
              ...(request.includeTable ? { table: loaded.table } : {}),
            },
          };
        });
        return;
      }
      if (request.type === 'headless-interactions') {
        enqueueTask(request, post, async (isCancelled) => {
          const loaded = new Map<string, HeadlessCachedStructure>();
          for (const source of request.sources) {
            loaded.set(source.objectId, await ensureLoaded(source));
            if (isCancelled()) throw CANCELLED_TASK;
          }
          const ligandMap = new Map<string, Set<string>>();
          for (const [objectId, keys] of request.ligand) {
            ligandMap.set(objectId, new Set(keys));
          }
          const interactions = await computeInteractionsImpl(loaded, ligandMap, request.cutoff);
          return {
            type: 'headless-response',
            id: request.id,
            ok: true,
            kind: 'interactions',
            result: { interactions },
          };
        });
        return;
      }
      if (request.type === 'headless-sasa') {
        enqueueTask(request, post, async (isCancelled) => {
          const resolved = resolveComputeObjects(request.objects);
          const targetsMap = new Map<string, Set<string>>();
          for (const [objectId, keys] of request.targets) {
            let set = targetsMap.get(objectId);
            if (!set) {
              set = new Set();
              targetsMap.set(objectId, set);
            }
            for (const key of keys) set.add(key);
          }
          const areasMap = new Map<string, Map<string, number>>();
          for (const obj of resolved) {
            if (isCancelled()) throw CANCELLED_TASK;
            const targetKeys = targetsMap.get(obj.id) ?? new Set<string>();
            const areas = options.computeSasa
              ? await options.computeSasa(obj.atoms, request.probeRadius, targetKeys, isCancelled)
              : await shrakeRupleyAreasAsync(obj.atoms, request.probeRadius, {
                  targetKeys,
                  isCancelled,
                  ...(options.yieldEvery !== undefined ? { yieldEvery: options.yieldEvery } : {}),
                  ...(options.yieldControl ? { yieldControl: options.yieldControl } : {}),
                });
            if (isCancelled()) throw CANCELLED_TASK;
            areasMap.set(obj.id, areas);
          }
          return {
            type: 'headless-response',
            id: request.id,
            ok: true,
            kind: 'sasa',
            result: { areas: [...areasMap.entries()] },
          };
        });
        return;
      }
      if (request.type === 'headless-pocket') {
        enqueueTask(request, post, async (isCancelled) => {
          const resolved = resolveComputeObjects(request.objects);
          const objects: PocketObjectLike[] = resolved.map((r) => ({
            id: r.id,
            name: r.name,
            atoms: r.atoms,
          }));
          const referenceMap = new Map<string, Set<string>>();
          for (const [objectId, keys] of request.reference) {
            let set = referenceMap.get(objectId);
            if (!set) {
              set = new Set();
              referenceMap.set(objectId, set);
            }
            for (const key of keys) set.add(key);
          }
          const pocketOptions: PocketOptions = {
            cutoff: request.cutoff,
            heavyOnly: request.heavyOnly,
            byres: request.byres,
            ...(request.scope !== undefined ? { scope: request.scope } : {}),
          };
          const runOptions: PocketComputeOptions = {
            isCancelled,
            ...(options.yieldEvery !== undefined ? { yieldEvery: options.yieldEvery } : {}),
            ...(options.yieldControl ? { yieldControl: options.yieldControl } : {}),
          };
          const analysis = options.analyzePocket
            ? await options.analyzePocket(objects, referenceMap, pocketOptions, runOptions)
            : await analyzePocketAsync(objects, referenceMap, pocketOptions, runOptions);
          if (isCancelled()) throw CANCELLED_TASK;
          return {
            type: 'headless-response',
            id: request.id,
            ok: true,
            kind: 'pocket',
            result: { analysis },
          };
        });
      }
    },
    clearCache() {
      cache.clear();
      computeAtomCache.clear();
      clearSpatialGridCache();
    },
    cachedObjectIds() {
      return [...cache.keys()];
    },
    cachedComputeObjectIds() {
      return [...computeAtomCache.keys()];
    },
  };
}
