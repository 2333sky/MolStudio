/**
 * Client side of the analysis worker.
 *
 * `requestAnalysis` answers from a worker when the platform has one and from
 * the same pure function on the main thread when it does not (unit tests, a
 * browser without module workers), so the panel never waits on a worker that
 * cannot start and never shows a different number because of it.
 */

import { runAnalysisRequest, type TmolAnalysisRequest, type TmolAnalysisResponse } from './analysis';

/** The part of `Worker` this module uses; a test double satisfies it. */
export interface AnalysisWorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror?: ((event: unknown) => void) | null;
  postMessage(message: unknown): void;
  terminate(): void;
}

interface PendingRequest {
  request: TmolAnalysisRequest;
  resolve(response: TmolAnalysisResponse): void;
}

let worker: AnalysisWorkerLike | null = null;
let workerUnavailable = false;
let nextId = 1;
const pending = new Map<number, PendingRequest>();

function answerInline(): void {
  for (const [id, entry] of [...pending]) {
    pending.delete(id);
    entry.resolve(runAnalysisRequest(entry.request));
  }
}

function attach(candidate: AnalysisWorkerLike): AnalysisWorkerLike {
  candidate.onmessage = (event) => {
    const data = event?.data as { id?: number; response?: TmolAnalysisResponse } | null;
    if (!data || typeof data.id !== 'number') return;
    const entry = pending.get(data.id);
    if (!entry) return;
    pending.delete(data.id);
    entry.resolve(data.response ?? { view: null, comparison: null });
  };
  candidate.onerror = () => {
    // A broken worker must not strand a panel: answer what is waiting inline
    // and stop asking this worker.
    worker?.terminate();
    worker = null;
    workerUnavailable = true;
    answerInline();
  };
  return candidate;
}

function createWorker(): AnalysisWorkerLike | null {
  if (typeof Worker === 'undefined') return null;
  try {
    return new Worker(new URL('./analysis.worker.ts', import.meta.url), {
      type: 'module',
    }) as unknown as AnalysisWorkerLike;
  } catch {
    return null;
  }
}

function ensureWorker(): AnalysisWorkerLike | null {
  if (workerUnavailable) return null;
  if (!worker) {
    const created = createWorker();
    if (!created) {
      workerUnavailable = true;
      return null;
    }
    worker = attach(created);
  }
  return worker;
}

/** One analysis pass; resolves with the views, never rejects. */
export function requestAnalysis(request: TmolAnalysisRequest): Promise<TmolAnalysisResponse> {
  const active = ensureWorker();
  if (!active) return Promise.resolve(runAnalysisRequest(request));
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, { request, resolve });
    try {
      active.postMessage({ id, request });
    } catch {
      pending.delete(id);
      resolve(runAnalysisRequest(request));
    }
  });
}

/** Test seam: swap the worker, or pass `null` to force the inline path. */
export function setAnalysisWorker(next: AnalysisWorkerLike | null): void {
  worker?.terminate();
  worker = next ? attach(next) : null;
  workerUnavailable = next === null;
  answerInline();
}

/** Whether requests currently go to a worker. */
export function analysisWorkerActive(): boolean {
  return worker !== null;
}
