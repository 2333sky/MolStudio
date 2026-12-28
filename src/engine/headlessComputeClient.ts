/**
 * Main-thread client for the headless structure / valence / NCI Web Worker.
 *
 * - Uses Vite's module-worker pattern (`new Worker(new URL(...), { type: 'module' })`).
 * - Pairs replies by monotonically increasing request id; ignores unknown, stale,
 *   or cancelled replies.
 * - Distinguishes deterministic **compute errors** (worker replies `ok: false` →
 *   rehydrates and rejects `Error`) from **infrastructure failures** (no Worker,
 *   constructor/postMessage crash, `onerror`/`messageerror`, or response timeout →
 *   disables that worker and answers pending callers inline on the main thread).
 * - Supports `AbortSignal` cancellation; never clones Mol* `Structure`/`Unit`.
 */
import type { HeadlessLoadedStructure } from './molstarCore';
import type { AtomValenceHint } from '../tools/hydrogens';
import type { ViewerNativeInteraction } from './types';
import {
  deserializeWorkerError,
  headlessAbortError,
  type HeadlessLoadWorkerPayload,
  type HeadlessSourceFormat,
  type HeadlessSourceSpec,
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

type PendingEntry = PendingLoad | PendingInteractions;

export class HeadlessComputeClient {
  private readonly options: HeadlessComputeClientOptions;
  private readonly timeoutMs: number;
  private readonly coreLoader: () => Promise<MolstarCoreModule>;
  private worker: HeadlessWorkerLike | null = null;
  private workerUnavailable = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingEntry>();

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

  private async answerEntryInline(entry: PendingEntry): Promise<void> {
    try {
      if (entry.kind === 'load') {
        entry.resolve(await this.loadInline(entry.request.source, entry.signal));
      } else {
        entry.resolve(await this.interactionsInline(entry.request, entry.signal));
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
    options: { includeTable?: boolean; signal?: AbortSignal } = {},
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
    options: { signal?: AbortSignal } = {},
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

  /** Fire-and-forget worker cache invalidation (`objectId` omitted clears all). */
  invalidate(objectId?: string): void {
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
