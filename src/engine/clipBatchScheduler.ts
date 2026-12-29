/**
 * Animation-frame coalescer for high-frequency clipping preview updates.
 *
 * - Multiple `schedule()` calls within one animation frame coalesce into a
 *   single batch commit with the latest value.
 * - Commits run serially (each frame batch chains after the previous in-flight
 *   one) so an older commit can never land after a newer position.
 * - A failed commit keeps the scheduler dirty. It auto-retries once on the
 *   following animation frame (bounded: never loops on its own); further
 *   retries happen on the next `schedule()` or explicit `flushNow()`.
 * - `flushNow()` cancels any pending frame and commits the latest pending (or
 *   newly supplied) value, guaranteeing the final drag position is applied.
 * - Promises returned by `commit` are always caught; this class never produces
 *   unhandled rejections.
 */

export interface ClipBatchFlushResult {
  ok: boolean;
  committed: boolean;
}

export interface ClipBatchSchedulerOptions<T> {
  commit: (value: T, reason: 'frame' | 'retry' | 'flush') => Promise<boolean | { ok: boolean }>;
  requestFrame?: (callback: (time: number) => void) => number;
  cancelFrame?: (handle: number) => void;
}

const defaultRequestFrame = (callback: (time: number) => void): number => {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    return globalThis.requestAnimationFrame(callback);
  }
  return setTimeout(() => callback(Date.now()), 16) as unknown as number;
};

const defaultCancelFrame = (handle: number): void => {
  if (typeof globalThis.cancelAnimationFrame === 'function') {
    globalThis.cancelAnimationFrame(handle);
  } else {
    clearTimeout(handle);
  }
};

export class ClipBatchScheduler<T> {
  private readonly commitFn: ClipBatchSchedulerOptions<T>['commit'];
  private readonly requestFrameFn: NonNullable<ClipBatchSchedulerOptions<T>['requestFrame']>;
  private readonly cancelFrameFn: NonNullable<ClipBatchSchedulerOptions<T>['cancelFrame']>;

  private frameHandle: number | null = null;
  private pendingValue: T | undefined;
  private dirty = false;
  private dirtyVersion = 0;
  private autoRetried = false;
  private disposed = false;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(options: ClipBatchSchedulerOptions<T>) {
    this.commitFn = options.commit;
    this.requestFrameFn = options.requestFrame ?? defaultRequestFrame;
    this.cancelFrameFn = options.cancelFrame ?? defaultCancelFrame;
  }

  get hasPendingFrame(): boolean {
    return this.frameHandle !== null;
  }

  get isDirty(): boolean {
    return this.dirty;
  }

  schedule(value: T): void {
    if (this.disposed) return;
    this.pendingValue = value;
    this.dirty = true;
    this.dirtyVersion++;
    // A fresh user input grants a fresh bounded auto-retry budget.
    this.autoRetried = false;
    if (this.frameHandle === null) {
      this.frameHandle = this.requestFrameFn(() => this.onFrame());
    }
  }

  /** Cancel queued (not yet committed) preview work and stop auto-retry. */
  cancelPending(): void {
    if (this.frameHandle !== null) {
      this.cancelFrameFn(this.frameHandle);
      this.frameHandle = null;
    }
    this.dirty = false;
    this.pendingValue = undefined;
    this.dirtyVersion++;
    this.autoRetried = false;
  }

  /**
   * Commit the latest pending value (or `value` when supplied) immediately,
   * canceling any queued animation frame. Resolves after the commit attempt.
   */
  flushNow(value?: T): Promise<ClipBatchFlushResult> {
    if (this.disposed) return Promise.resolve({ ok: false, committed: false });
    if (value !== undefined || !this.dirty) {
      if (value !== undefined) {
        this.pendingValue = value;
        this.dirty = true;
        this.dirtyVersion++;
      }
    }
    if (this.frameHandle !== null) {
      this.cancelFrameFn(this.frameHandle);
      this.frameHandle = null;
    }
    this.autoRetried = false;
    const run = this.tail.then(() => this.runBatch('flush', false));
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  dispose(): void {
    this.cancelPending();
    this.disposed = true;
  }

  private onFrame(): void {
    this.frameHandle = null;
    if (this.disposed || !this.dirty) return;
    const run = this.tail.then(() => this.runBatch(this.autoRetried ? 'retry' : 'frame', true));
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
  }

  private async runBatch(reason: 'frame' | 'retry' | 'flush', allowAutoRetry: boolean): Promise<ClipBatchFlushResult> {
    if (this.disposed) return { ok: false, committed: false };
    if (!this.dirty) return { ok: true, committed: false };
    const value = this.pendingValue as T;
    const versionAtStart = this.dirtyVersion;
    let ok = false;
    try {
      const result = await this.commitFn(value, reason);
      ok = typeof result === 'boolean' ? result : Boolean(result?.ok);
    } catch {
      ok = false;
    }
    if (ok && this.dirtyVersion === versionAtStart) {
      this.dirty = false;
    }
    if (!ok && allowAutoRetry && !this.disposed && this.dirty) {
      if (reason === 'frame' && !this.autoRetried) {
        this.autoRetried = true;
        if (this.frameHandle === null) {
          this.frameHandle = this.requestFrameFn(() => this.onFrame());
        }
      }
    }
    return { ok, committed: ok };
  }
}
