/**
 * Main-thread client for the headless structure / valence / NCI / SASA / pocket
 * Web Worker.
 *
 * - Uses Vite's module-worker pattern (`new Worker(new URL(...), { type: 'module' })`).
 * - Pairs replies by monotonically increasing request id; ignores unknown, stale,
 *   or cancelled replies.
 * - Distinguishes deterministic **compute errors** (worker replies `ok: false` →
 *   rehydrates and rejects `Error`) from **infrastructure failures** (no Worker,
 *   constructor/postMessage crash, `onerror`/`messageerror`, or response timeout →
 *   disables that worker and answers pending callers inline on the main thread).
 * - Tracks which `(objectId, signature)` compact atom arrays are resident in the
 *   worker's atom LRU. On `HeadlessAtomCacheMissError` (e.g. worker-side LRU
 *   eviction or external invalidation) a SASA/pocket request re-uploads atoms and
 *   retries exactly once on the same worker before considering other fallbacks.
 * - Supports `AbortSignal` cancellation; never clones Mol* `Structure`/`Unit`.
 */
import type { HeadlessLoadedStructure } from './molstarCore';
import type { AtomValenceHint } from '../tools/hydrogens';
import { shrakeRupleyAreasAsync } from '../tools/colorThemes';
import {
  analyzePocketAsync,
  type PocketAnalysis,
  type PocketOptions,
} from '../tools/pocket';
import type { ViewerNativeInteraction } from './types';
import {
  HEADLESS_ATOM_CACHE_MISS_ERROR_NAME,
  deserializeWorkerError,
  headlessAbortError,
  type HeadlessComputeAtom,
  type HeadlessLoadWorkerPayload,
  type HeadlessSourceFormat,
  type HeadlessSourceSpec,
  type HeadlessTaskPriority,
  type HeadlessWorkerRequest,
  type HeadlessWorkerResponse,
} from './headlessComputeProtocol';

export const HEADLESS_WORKER_TIMEOUT_MS = 120_000;

/** The subset of `Worker` used by the client; unit tests supply test doubles. */
export interface HeadlessWorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror?: ((event: unknown) => void) | null;
  onmessageerror?: ((event: unknown) => void) | null;
  postMessage(message: unknown): void;
  terminate(): void;
}

type MolstarCoreModule = Pick<
  typeof import('./molstarCore'),
  'loadHeadlessStructure' | 'computeHeadlessInteractions'
>;

export interface HeadlessComputeClientOptions {
  /** Custom worker factory (defaults to Vite `new Worker` when `Worker` exists). */
  workerFactory?: () => HeadlessWorkerLike | null;
  timeoutMs?: number;
  coreLoader?: () => Promise<MolstarCoreModule>;
}

export interface HeadlessLoadResult {
  objectId: string;
  valenceHints: Map<string, AtomValenceHint>;
  table?: HeadlessLoadWorkerPayload['table'];
  /** Present only when answered inline (no worker or inline fallback). */
  inlineRecord?: HeadlessLoadedStructure;
}

/** Object descriptor + lazy atom extractor for SASA / pocket compute. */
export interface HeadlessComputeObjectInput {
  objectId: string;
  name: string;
  signature: string;
  loadAtoms: () => HeadlessComputeAtom[];
}

interface PendingBase {
  id: number;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

type PendingLoad = PendingBase & {
  kind: 'load';
  request: Extract<HeadlessWorkerRequest, { type: 'headless-load' }>;
  resolve: (value: HeadlessLoadResult) => void;
  reject: (reason: unknown) => void;
};

type PendingInteractions = PendingBase & {
  kind: 'interactions';
  request: Extract<HeadlessWorkerRequest, { type: 'headless-interactions' }>;
  resolve: (value: ViewerNativeInteraction[]) => void;
  reject: (reason: unknown) => void;
};

type PendingSasa = PendingBase & {
  kind: 'sasa';
  request: Extract<HeadlessWorkerRequest, { type: 'headless-sasa' }>;
  resolve: (value: Map<string, Map<string, number>>) => void;
  reject: (reason: unknown) => void;
  /** Main-thread atom extractors (never sent via `postMessage`). */
  loaders: Map<string, () => HeadlessComputeAtom[]>;
  allowRetry: boolean;
};

type PendingPocket = PendingBase & {
  kind: 'pocket';
  request: Extract<HeadlessWorkerRequest, { type: 'headless-pocket' }>;
  resolve: (value: PocketAnalysis) => void;
  reject: (reason: unknown) => void;
  loaders: Map<string, () => HeadlessComputeAtom[]>;
  allowRetry: boolean;
};

type PendingEntry = PendingLoad | PendingInteractions | PendingSasa | PendingPocket;

export class HeadlessComputeClient {
  private readonly options: HeadlessComputeClientOptions;
  private readonly timeoutMs: number;
  private readonly coreLoader: () => Promise<MolstarCoreModule>;
  private worker: HeadlessWorkerLike | null = null;
  private workerUnavailable = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingEntry>();
  /** `(objectId -> signature)` believed to be in the worker's compute-atom LRU. */
  private readonly knownWorkerSignatures = new Map<string, string>();

  constructor(options: HeadlessComputeClientOptions = {}) {
    this.options = options;
    this.timeoutMs = options.timeoutMs ?? HEADLESS_WORKER_TIMEOUT_MS;
    this.coreLoader = options.coreLoader ?? (() => import('./molstarCore'));
  }

  private createWorker(): HeadlessWorkerLike | null {
    if (this.options.workerFactory) {
      try {
        return this.options.workerFactory();
      } catch {
        return null;
      }
    }
    if (typeof Worker === 'undefined') return null;
    try {
      return new Worker(new URL('./headlessCompute.worker.ts', import.meta.url), {
        type: 'module',
      }) as unknown as HeadlessWorkerLike;
    } catch {
      return null;
    }
  }

  private ensureWorker(): HeadlessWorkerLike | null {
    if (this.workerUnavailable) return null;
    if (this.worker) return this.worker;
    const created = this.createWorker();
    if (!created) {
      this.workerUnavailable = true;
      return null;
    }
    this.worker = this.attach(created);
    return this.worker;
  }

  private attach(candidate: HeadlessWorkerLike): HeadlessWorkerLike {
    candidate.onmessage = (event) => {
      const data = event?.data as HeadlessWorkerResponse | null | undefined;
      if (!data || data.type !== 'headless-response' || typeof data.id !== 'number') return;
      const entry = this.pending.get(data.id);
      if (!entry) return; // Unknown, already-settled, or cancelled/stale reply.
      if (!data.ok) {
        if (
          (entry.kind === 'sasa' || entry.kind === 'pocket') &&
          entry.allowRetry &&
          data.error?.name === HEADLESS_ATOM_CACHE_MISS_ERROR_NAME
        ) {
          this.retryComputeWithUpload(entry);
          return;
        }
        this.removePending(entry.id);
        entry.reject(deserializeWorkerError(data.error));
        return;
      }
      if (data.kind === 'load' && entry.kind === 'load' && data.result && data.result.valenceHints instanceof Map) {
        const result: HeadlessLoadResult = {
          objectId: data.result.objectId ?? entry.request.source.objectId,
          valenceHints: data.result.valenceHints,
          ...(data.result.table ? { table: data.result.table } : {}),
        };
        this.removePending(entry.id);
        entry.resolve(result);
        return;
      }
      if (data.kind === 'interactions' && entry.kind === 'interactions' && data.result && Array.isArray(data.result.interactions)) {
        this.removePending(entry.id);
        entry.resolve(data.result.interactions);
        return;
      }
      if (data.kind === 'sasa' && entry.kind === 'sasa' && data.result && Array.isArray(data.result.areas)) {
        this.rememberWorkerAtoms(entry.request.objects);
        this.removePending(entry.id);
        entry.resolve(new Map(data.result.areas));
        return;
      }
      if (
        data.kind === 'pocket' &&
        entry.kind === 'pocket' &&
        data.result?.analysis &&
        Array.isArray(data.result.analysis.rows) &&
        data.result.analysis.pocket instanceof Map
      ) {
        this.rememberWorkerAtoms(entry.request.objects);
        this.removePending(entry.id);
        entry.resolve(data.result.analysis);
        return;
      }
      // Malformed/mismatched reply: treat as worker infrastructure failure and answer inline.
      this.handleInfrastructureFailure();
    };
    const onWorkerFailure = (event?: unknown) => {
      const prevent = (event as { preventDefault?: () => void } | undefined)?.preventDefault;
      if (typeof prevent === 'function') {
        try { prevent.call(event); } catch { /* ignore */ }
      }
      this.handleInfrastructureFailure();
    };
    candidate.onerror = onWorkerFailure;
    candidate.onmessageerror = onWorkerFailure;
    return candidate;
  }

  private rememberWorkerAtoms(
    objects: ReadonlyArray<{ objectId: string; signature: string }>,
  ): void {
    for (const o of objects) this.knownWorkerSignatures.set(o.objectId, o.signature);
  }

  private retryComputeWithUpload(entry: PendingSasa | PendingPocket): void {
    entry.allowRetry = false;
    for (const o of entry.request.objects) {
      if (!entry.loaders.has(o.objectId) && !o.atoms) {
        this.removePending(entry.id);
        entry.reject(deserializeWorkerError({
          name: HEADLESS_ATOM_CACHE_MISS_ERROR_NAME,
          message: `Headless compute atom cache miss for '${o.objectId}'.`,
        }));
        return;
      }
    }
    const nextObjects = entry.request.objects.map((o) => {
      this.knownWorkerSignatures.delete(o.objectId);
      const loader = entry.loaders.get(o.objectId);
      return { ...o, atoms: loader ? loader() : o.atoms! };
    });
    entry.request = { ...entry.request, objects: nextObjects };
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (this.pending.has(entry.id)) this.handleInfrastructureFailure();
    }, this.timeoutMs);
    const active = this.worker;
    if (!active) {
      this.removePending(entry.id);
      void this.answerEntryInline(entry);
      return;
    }
    try {
      active.postMessage(entry.request);
    } catch {
      this.handleInfrastructureFailure();
    }
  }

  private removePending(id: number): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
  }

  /**
   * Worker crashed/timed out: terminate it, stop using it for future calls, and
   * answer every currently pending request inline so callers never hang.
   */
  private handleInfrastructureFailure(): void {
    const current = this.worker;
    this.worker = null;
    this.workerUnavailable = true;
    this.knownWorkerSignatures.clear();
    if (current) {
      try { current.terminate(); } catch { /* ignore */ }
    }
    const entries = [...this.pending.values()];
    for (const entry of entries) {
      this.removePending(entry.id);
      void this.answerEntryInline(entry);
    }
  }

  private async loadInline(
    source: HeadlessSourceSpec,
    signal?: AbortSignal,
  ): Promise<HeadlessLoadResult> {
    if (signal?.aborted) throw headlessAbortError();
    const core = await this.coreLoader();
    const rec = await core.loadHeadlessStructure(source.objectId, source.format, source.sourceText);
    if (signal?.aborted) throw headlessAbortError();
    return {
      objectId: rec.objectId,
      valenceHints: rec.valenceHints,
      table: rec.table,
      inlineRecord: rec,
    };
  }

  private async interactionsInline(
    request: Extract<HeadlessWorkerRequest, { type: 'headless-interactions' }>,
    signal?: AbortSignal,
  ): Promise<ViewerNativeInteraction[]> {
    if (signal?.aborted) throw headlessAbortError();
    const core = await this.coreLoader();
    const loaded = new Map<string, HeadlessLoadedStructure>();
    for (const source of request.sources) {
      loaded.set(
        source.objectId,
        await core.loadHeadlessStructure(source.objectId, source.format, source.sourceText),
      );
    }
    const ligandMap = new Map<string, Set<string>>();
    for (const [objectId, keys] of request.ligand) {
      ligandMap.set(objectId, new Set(keys));
    }
    if (signal?.aborted) throw headlessAbortError();
    return core.computeHeadlessInteractions(loaded, ligandMap, request.cutoff);
  }

  private async sasaInline(
    request: Extract<HeadlessWorkerRequest, { type: 'headless-sasa' }>,
    loaders: Map<string, () => HeadlessComputeAtom[]>,
    signal?: AbortSignal,
  ): Promise<Map<string, Map<string, number>>> {
    if (signal?.aborted) throw headlessAbortError();
    const targetsMap = new Map<string, Set<string>>();
    for (const [objectId, keys] of request.targets) {
      targetsMap.set(objectId, new Set(keys));
    }
    const atomsCache = new Map<string, HeadlessComputeAtom[]>();
    const areas = new Map<string, Map<string, number>>();
    for (const o of request.objects) {
      if (signal?.aborted) throw headlessAbortError();
      let atoms = o.atoms ?? atomsCache.get(o.objectId);
      if (!atoms) {
        const loader = loaders.get(o.objectId);
        atoms = loader ? loader() : undefined;
      }
      if (!atoms) throw new Error(`Missing atoms for SASA object '${o.objectId}'.`);
      atomsCache.set(o.objectId, atoms);
      const objectAreas = await shrakeRupleyAreasAsync(atoms, request.probeRadius, {
        targetKeys: targetsMap.get(o.objectId) ?? new Set<string>(),
        ...(signal ? { signal } : {}),
      });
      if (signal?.aborted) throw headlessAbortError();
      areas.set(o.objectId, objectAreas);
    }
    return areas;
  }

  private async pocketInline(
    request: Extract<HeadlessWorkerRequest, { type: 'headless-pocket' }>,
    loaders: Map<string, () => HeadlessComputeAtom[]>,
    signal?: AbortSignal,
  ): Promise<PocketAnalysis> {
    if (signal?.aborted) throw headlessAbortError();
    const atomsCache = new Map<string, HeadlessComputeAtom[]>();
    const objects = request.objects.map((o) => {
      let atoms = o.atoms ?? atomsCache.get(o.objectId);
      if (!atoms) {
        const loader = loaders.get(o.objectId);
        atoms = loader ? loader() : undefined;
      }
      if (!atoms) throw new Error(`Missing atoms for pocket object '${o.objectId}'.`);
      atomsCache.set(o.objectId, atoms);
      return { id: o.objectId, name: o.name, atoms };
    });
    const referenceMap = new Map<string, Set<string>>();
    for (const [objectId, keys] of request.reference) {
      referenceMap.set(objectId, new Set(keys));
    }
    const analysis = await analyzePocketAsync(
      objects,
      referenceMap,
      {
        cutoff: request.cutoff,
        heavyOnly: request.heavyOnly,
        byres: request.byres,
        ...(request.scope !== undefined ? { scope: request.scope } : {}),
      },
      { ...(signal ? { signal } : {}) },
    );
    if (signal?.aborted) throw headlessAbortError();
    return analysis;
  }

  private async answerEntryInline(entry: PendingEntry): Promise<void> {
    try {
      if (entry.kind === 'load') {
        entry.resolve(await this.loadInline(entry.request.source, entry.signal));
      } else if (entry.kind === 'interactions') {
        entry.resolve(await this.interactionsInline(entry.request, entry.signal));
      } else if (entry.kind === 'sasa') {
        entry.resolve(await this.sasaInline(entry.request, entry.loaders, entry.signal));
      } else {
        entry.resolve(await this.pocketInline(entry.request, entry.loaders, entry.signal));
      }
    } catch (error) {
      entry.reject(error);
    }
  }

  /** Load headless structure data in the worker (or inline fallback). */
  load(
    objectId: string,
    format: HeadlessSourceFormat,
    sourceText: string,
    signature: string,
    options: { includeTable?: boolean; signal?: AbortSignal; priority?: HeadlessTaskPriority } = {},
  ): Promise<HeadlessLoadResult> {
    const signal = options.signal;
    if (signal?.aborted) return Promise.reject(headlessAbortError());
    const source: HeadlessSourceSpec = { objectId, format, sourceText, signature };
    const active = this.ensureWorker();
    if (!active) return this.loadInline(source, signal);

    const id = this.nextId++;
    const request: Extract<HeadlessWorkerRequest, { type: 'headless-load' }> = {
      type: 'headless-load',
      id,
      source,
      includeTable: !!options.includeTable,
      ...(options.priority ? { priority: options.priority } : {}),
    };
    return new Promise<HeadlessLoadResult>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.removePending(id);
        try {
          active.postMessage({ type: 'headless-cancel', id: this.nextId++, targetId: id });
        } catch { /* worker already gone */ }
        reject(headlessAbortError());
      };
      const timer = setTimeout(() => {
        if (this.pending.has(id)) this.handleInfrastructureFailure();
      }, this.timeoutMs);
      const entry: PendingLoad = { kind: 'load', id, request, resolve, reject, timer, signal, onAbort };
      this.pending.set(id, entry);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      try {
        active.postMessage(request);
      } catch {
        this.handleInfrastructureFailure();
      }
    });
  }

  /** Compute per-object NCI in the worker (or inline fallback on infra failure). */
  interactions(
    sources: HeadlessSourceSpec[],
    ligand: ReadonlyMap<string, ReadonlySet<string>>,
    cutoff: number,
    options: { signal?: AbortSignal; priority?: HeadlessTaskPriority } = {},
  ): Promise<ViewerNativeInteraction[]> {
    const signal = options.signal;
    if (signal?.aborted) return Promise.reject(headlessAbortError());
    const ligandEntries: Array<[string, string[]]> = [];
    for (const [objectId, keys] of ligand) ligandEntries.push([objectId, Array.from(keys)]);
    const active = this.ensureWorker();
    const request: Extract<HeadlessWorkerRequest, { type: 'headless-interactions' }> = {
      type: 'headless-interactions',
      id: 0,
      sources,
      ligand: ligandEntries,
      cutoff,
      ...(options.priority ? { priority: options.priority } : {}),
    };
    if (!active) {
      request.id = this.nextId++;
      return this.interactionsInline(request, signal);
    }

    const id = this.nextId++;
    request.id = id;
    return new Promise<ViewerNativeInteraction[]>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.removePending(id);
        try {
          active.postMessage({ type: 'headless-cancel', id: this.nextId++, targetId: id });
        } catch { /* worker already gone */ }
        reject(headlessAbortError());
      };
      const timer = setTimeout(() => {
        if (this.pending.has(id)) this.handleInfrastructureFailure();
      }, this.timeoutMs);
      const entry: PendingInteractions = { kind: 'interactions', id, request, resolve, reject, timer, signal, onAbort };
      this.pending.set(id, entry);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      try {
        active.postMessage(request);
      } catch {
        this.handleInfrastructureFailure();
      }
    });
  }

  /**
   * Shrake–Rupley SASA per object in the worker (or inline on infra failure).
   * Only `targets` keys are computed per object; all of each object's atoms
   * occlude. Returns `objectId -> (atomKey -> area)`.
   */
  sasa(
    items: ReadonlyArray<HeadlessComputeObjectInput>,
    targets: ReadonlyMap<string, ReadonlySet<string>>,
    probeRadius: number,
    options: { signal?: AbortSignal; priority?: HeadlessTaskPriority } = {},
  ): Promise<Map<string, Map<string, number>>> {
    const signal = options.signal;
    if (signal?.aborted) return Promise.reject(headlessAbortError());
    const loaders = new Map(items.map((it) => [it.objectId, it.loadAtoms] as const));
    const targetEntries: Array<[string, string[]]> = [];
    for (const [objectId, keys] of targets) targetEntries.push([objectId, Array.from(keys)]);
    const active = this.ensureWorker();
    const request: Extract<HeadlessWorkerRequest, { type: 'headless-sasa' }> = {
      type: 'headless-sasa',
      id: 0,
      objects: items.map((it) =>
        active && this.knownWorkerSignatures.get(it.objectId) === it.signature
          ? { objectId: it.objectId, name: it.name, signature: it.signature }
          : {
              objectId: it.objectId,
              name: it.name,
              signature: it.signature,
              ...(active ? { atoms: it.loadAtoms() } : {}),
            },
      ),
      targets: targetEntries,
      probeRadius,
      priority: options.priority ?? 'high',
    };
    if (!active) {
      request.id = this.nextId++;
      return this.sasaInline(request, loaders, signal);
    }

    const id = this.nextId++;
    request.id = id;
    return new Promise<Map<string, Map<string, number>>>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.removePending(id);
        try {
          active.postMessage({ type: 'headless-cancel', id: this.nextId++, targetId: id });
        } catch { /* worker already gone */ }
        reject(headlessAbortError());
      };
      const timer = setTimeout(() => {
        if (this.pending.has(id)) this.handleInfrastructureFailure();
      }, this.timeoutMs);
      const entry: PendingSasa = {
        kind: 'sasa',
        id,
        request,
        resolve,
        reject,
        timer,
        signal,
        onAbort,
        loaders,
        allowRetry: true,
      };
      this.pending.set(id, entry);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      try {
        active.postMessage(request);
      } catch {
        this.handleInfrastructureFailure();
      }
    });
  }

  /**
   * Pocket neighbourhood analysis over `items` (pass all scene objects in
   * `state.objects` order so cross-object tie-breaks and `searchedObjectIds`
   * match inline `analyzePocket`).
   */
  pocket(
    items: ReadonlyArray<HeadlessComputeObjectInput>,
    reference: ReadonlyMap<string, ReadonlySet<string>>,
    pocketOptions: PocketOptions,
    options: { signal?: AbortSignal; priority?: HeadlessTaskPriority } = {},
  ): Promise<PocketAnalysis> {
    const signal = options.signal;
    if (signal?.aborted) return Promise.reject(headlessAbortError());
    const loaders = new Map(items.map((it) => [it.objectId, it.loadAtoms] as const));
    const referenceEntries: Array<[string, string[]]> = [];
    for (const [objectId, keys] of reference) referenceEntries.push([objectId, Array.from(keys)]);
    const active = this.ensureWorker();
    const request: Extract<HeadlessWorkerRequest, { type: 'headless-pocket' }> = {
      type: 'headless-pocket',
      id: 0,
      objects: items.map((it) =>
        active && this.knownWorkerSignatures.get(it.objectId) === it.signature
          ? { objectId: it.objectId, name: it.name, signature: it.signature }
          : {
              objectId: it.objectId,
              name: it.name,
              signature: it.signature,
              ...(active ? { atoms: it.loadAtoms() } : {}),
            },
      ),
      reference: referenceEntries,
      cutoff: pocketOptions.cutoff,
      heavyOnly: pocketOptions.heavyOnly,
      byres: pocketOptions.byres,
      ...(pocketOptions.scope !== undefined ? { scope: pocketOptions.scope } : {}),
      priority: options.priority ?? 'high',
    };
    if (!active) {
      request.id = this.nextId++;
      return this.pocketInline(request, loaders, signal);
    }

    const id = this.nextId++;
    request.id = id;
    return new Promise<PocketAnalysis>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.removePending(id);
        try {
          active.postMessage({ type: 'headless-cancel', id: this.nextId++, targetId: id });
        } catch { /* worker already gone */ }
        reject(headlessAbortError());
      };
      const timer = setTimeout(() => {
        if (this.pending.has(id)) this.handleInfrastructureFailure();
      }, this.timeoutMs);
      const entry: PendingPocket = {
        kind: 'pocket',
        id,
        request,
        resolve,
        reject,
        timer,
        signal,
        onAbort,
        loaders,
        allowRetry: true,
      };
      this.pending.set(id, entry);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      try {
        active.postMessage(request);
      } catch {
        this.handleInfrastructureFailure();
      }
    });
  }

  /** Fire-and-forget worker cache invalidation (`objectId` omitted clears all). */
  invalidate(objectId?: string): void {
    if (objectId !== undefined) this.knownWorkerSignatures.delete(objectId);
    else this.knownWorkerSignatures.clear();
    if (!this.worker) return;
    try {
      this.worker.postMessage({
        type: 'headless-invalidate',
        id: this.nextId++,
        ...(objectId !== undefined ? { objectId } : {}),
      });
    } catch { /* ignore */ }
  }

  /** Whether requests can currently go to a worker (spawns lazily). */
  canUseWorker(): boolean {
    return this.ensureWorker() !== null;
  }

  /**
   * Test seam: swap the active worker, pass `null` to force inline mode, or pass
   * `undefined` to restore the default lazy `Worker` factory state.
   */
  setWorkerForTests(next?: HeadlessWorkerLike | null): void {
    const previous = this.worker;
    this.worker = null;
    this.knownWorkerSignatures.clear();
    if (previous) {
      try { previous.terminate(); } catch { /* ignore */ }
    }
    this.workerUnavailable = next === null;
    if (next) this.worker = this.attach(next);
    const entries = [...this.pending.values()];
    for (const entry of entries) {
      this.removePending(entry.id);
      void this.answerEntryInline(entry);
    }
  }

  /** Test seam: how many requests are still waiting for a reply. */
  pendingCount(): number {
    return this.pending.size;
  }

  dispose(): void {
    this.handleInfrastructureFailure();
    this.workerUnavailable = true;
  }
}

/** Shared client used by `StudioSession`. */
export const headlessComputeClient = new HeadlessComputeClient();
