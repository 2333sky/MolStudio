/**
 * Main-thread client for MLP field computation in a cancellable Web Worker.
 *
 * - Uses one short-lived module Worker per job so cancel/supersede can
 *   immediately `terminate()` the worker and stop CPU usage, and every finished
 *   or failed worker is always terminated (no worker pool leaks).
 * - Transfers compact `coords` / `weights` Float64 buffers and receives the
 *   result `Float32Array` by transfer (no structured-clone array copies).
 * - Filters all replies by `jobId` and settles at most once; even a misbehaving
 *   worker that delivers `done` after `cancel()` is ignored.
 * - When `Worker` is unavailable (Node / jsdom unit tests) or fails to start
 *   before producing a result, falls back to a cooperative chunked runner on
 *   the main thread that yields between Z-slab chunks and honours `cancel()`.
 */
import type { MlpField } from '../domain/mlpField';
import {
  isMlpCancelledError,
  mlpCancelledError,
  planMlpField,
  runMlpFieldChunks,
  type MlpFieldPlan,
  type MlpWorkerRequest,
  type MlpWorkerResponse,
} from '../domain/mlpFieldJob';

export interface MlpWorkerLike {
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror?: ((event: unknown) => void) | null;
  onmessageerror?: ((event: unknown) => void) | null;
  postMessage(message: MlpWorkerRequest, transfer?: Transferable[]): void;
  terminate(): void;
}

export interface MlpComputeCallbacks {
  /** Fraction in [0, 1]; session additionally enforces monotonicity per job. */
  onProgress: (fraction: number) => void;
  /** Optional worker-reported timing / peak heap metrics (benchmark diagnostics). */
  onMetrics?: (metrics: { workerComputeMs?: number; workerPeakHeapBytes?: number }) => void;
}

export interface MlpComputeRun {
  promise: Promise<MlpField>;
  cancel: () => void;
}

export type MlpComputeRunner = (
  job: { jobId: string; plan: MlpFieldPlan },
  callbacks: MlpComputeCallbacks,
) => MlpComputeRun;

export interface MlpComputeRunnerOptions {
  /** Custom worker factory (return null to use cooperative main-thread fallback). */
  workerFactory?: () => MlpWorkerLike | null;
  /** Cooperative yield override for the fallback runner (tests). */
  yieldControl?: () => Promise<void>;
}

function planToStartRequest(jobId: string, plan: MlpFieldPlan): MlpWorkerStartRequestWithBuffers {
  return {
    type: 'start',
    jobId,
    coords: plan.coords,
    weights: plan.weights,
    origin: plan.origin,
    dims: plan.dimensions,
    spacing: plan.spacing,
    maxDistance: plan.maxDistance,
  };
}
type MlpWorkerStartRequestWithBuffers = Extract<MlpWorkerRequest, { type: 'start' }>;

function startInlineRun(
  job: { jobId: string; plan: MlpFieldPlan },
  callbacks: MlpComputeCallbacks,
  yieldControl?: () => Promise<void>,
): MlpComputeRun {
  let cancelled = false;
  const promise = runMlpFieldChunks(
    {
      jobId: job.jobId,
      coords: job.plan.coords,
      weights: job.plan.weights,
      origin: job.plan.origin,
      dims: job.plan.dimensions,
      spacing: job.plan.spacing,
      maxDistance: job.plan.maxDistance,
    },
    {
      shouldCancel: () => cancelled,
      onProgress: (completed, total) => {
        if (!cancelled && total > 0) callbacks.onProgress(Math.min(1, Math.max(0, completed / total)));
      },
      ...(yieldControl ? { yieldControl } : {}),
    },
  ).then(
    (r) => r.field,
    (err) => {
      if (isMlpCancelledError(err)) throw mlpCancelledError();
      throw err;
    },
  );
  return {
    promise,
    cancel: () => {
      cancelled = true;
    },
  };
}

export function createMlpComputeRunner(options: MlpComputeRunnerOptions = {}): MlpComputeRunner {
  const createDefaultWorker = (): MlpWorkerLike | null => {
    if (options.workerFactory) {
      try {
        return options.workerFactory();
      } catch {
        return null;
      }
    }
    if (typeof Worker === 'undefined') return null;
    try {
      return new Worker(new URL('./mlpField.worker.ts', import.meta.url), {
        type: 'module',
      }) as unknown as MlpWorkerLike;
    } catch {
      return null;
    }
  };

  return (job, callbacks): MlpComputeRun => {
    const worker = createDefaultWorker();
    if (!worker) {
      return startInlineRun(job, callbacks, options.yieldControl);
    }

    const { jobId } = job;
    let settled = false;
    let cancelled = false;
    let resolveDone!: (field: MlpField) => void;
    let rejectDone!: (err: unknown) => void;

    const promise = new Promise<MlpField>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    // Avoid unhandled rejection warnings if a caller cancels and only awaits later.
    void promise.catch(() => {});

    const terminateWorker = () => {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      try {
        worker.terminate();
      } catch {
        // ignore
      }
    };

    worker.onmessage = (event) => {
      if (settled) return;
      const data = event?.data as MlpWorkerResponse | null | undefined;
      if (!data || typeof data !== 'object' || data.jobId !== jobId) return;
      if (data.type === 'progress') {
        if (data.total > 0 && Number.isFinite(data.completed)) {
          callbacks.onProgress(Math.min(1, Math.max(0, data.completed / data.total)));
        }
        return;
      }
      if (data.type === 'done') {
        if (!data.values || data.values.length !== data.dims[0] * data.dims[1] * data.dims[2]) {
          settled = true;
          terminateWorker();
          rejectDone(new Error('MLP worker returned a malformed grid buffer.'));
          return;
        }
        settled = true;
        terminateWorker();
        if (data.computeMs !== undefined || data.peakHeapBytes !== undefined) {
          callbacks.onMetrics?.({
            ...(data.computeMs !== undefined ? { workerComputeMs: data.computeMs } : {}),
            ...(data.peakHeapBytes !== undefined ? { workerPeakHeapBytes: data.peakHeapBytes } : {}),
          });
        }
        resolveDone({
          origin: [data.origin[0], data.origin[1], data.origin[2]],
          spacing: data.spacing,
          dimensions: [data.dims[0], data.dims[1], data.dims[2]],
          values: data.values,
        });
        return;
      }
      if (data.type === 'error') {
        settled = true;
        terminateWorker();
        if (data.cancelled || cancelled) {
          rejectDone(mlpCancelledError());
        } else {
          rejectDone(new Error(data.message || 'MLP worker failed.'));
        }
      }
    };
    const onInfraError = (event?: unknown) => {
      const prevent = (event as { preventDefault?: () => void } | undefined)?.preventDefault;
      if (typeof prevent === 'function') {
        try { prevent.call(event); } catch { /* ignore */ }
      }
      if (settled) return;
      settled = true;
      terminateWorker();
      rejectDone(new Error('MLP Web Worker failed to compute the field.'));
    };
    worker.onerror = onInfraError;
    worker.onmessageerror = onInfraError;

    const request = planToStartRequest(jobId, job.plan);
    try {
      worker.postMessage(request, [request.coords.buffer, request.weights.buffer]);
    } catch {
      onInfraError();
    }

    return {
      promise,
      cancel: () => {
        if (settled) return;
        settled = true;
        cancelled = true;
        terminateWorker();
        rejectDone(mlpCancelledError());
      },
    };
  };
}

export { planMlpField };
