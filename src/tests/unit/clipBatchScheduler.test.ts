import { describe, expect, it, vi } from 'vitest';
import { ClipBatchScheduler } from '@/engine/clipBatchScheduler';

function makeFrameHarness() {
  let seq = 0;
  const callbacks = new Map<number, (time: number) => void>();
  return {
    requestFrame: (cb: (time: number) => void) => {
      const id = ++seq;
      callbacks.set(id, cb);
      return id;
    },
    cancelFrame: (id: number) => {
      callbacks.delete(id);
    },
    pendingCount: () => callbacks.size,
    step: () => {
      const cbs = [...callbacks.values()];
      callbacks.clear();
      for (const cb of cbs) cb(seq);
    },
  };
}

async function settle(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

describe('ClipBatchScheduler rAF coalescing, retry and final flush', () => {
  it('coalesces any number of same-frame schedule calls into one batch commit', async () => {
    const h = makeFrameHarness();
    const commit = vi.fn(async (_value: number) => true);
    const s = new ClipBatchScheduler<number>({ commit, requestFrame: h.requestFrame, cancelFrame: h.cancelFrame });

    for (let i = 1; i <= 50; i++) s.schedule(i);
    expect(h.pendingCount()).toBe(1);
    expect(commit).not.toHaveBeenCalled();

    h.step();
    await settle();
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0][0]).toBe(50);
    expect(s.isDirty).toBe(false);
    expect(h.pendingCount()).toBe(0);

    s.schedule(60);
    h.step();
    await settle();
    expect(commit).toHaveBeenCalledTimes(2);
    expect(commit.mock.calls[1][0]).toBe(60);
  });

  it('commits at most once per frame across multiple frames in order', async () => {
    const h = makeFrameHarness();
    const seen: number[] = [];
    const s = new ClipBatchScheduler<number>({
      commit: async (v) => {
        seen.push(v);
        return true;
      },
      requestFrame: h.requestFrame,
      cancelFrame: h.cancelFrame,
    });
    for (let frame = 1; frame <= 5; frame++) {
      s.schedule(frame * 10);
      s.schedule(frame * 10 + 1);
      h.step();
      await settle();
    }
    expect(seen).toEqual([11, 21, 31, 41, 51]);
  });

  it('keeps dirty on failure and auto-retries once on the next animation frame', async () => {
    const h = makeFrameHarness();
    let calls = 0;
    const s = new ClipBatchScheduler<string>({
      commit: async () => {
        calls++;
        return calls > 1;
      },
      requestFrame: h.requestFrame,
      cancelFrame: h.cancelFrame,
    });
    s.schedule('position-1');
    h.step();
    await settle();
    expect(calls).toBe(1);
    expect(s.isDirty).toBe(true);
    // Bounded auto retry scheduled for the next frame.
    expect(h.pendingCount()).toBe(1);
    h.step();
    await settle();
    expect(calls).toBe(2);
    expect(s.isDirty).toBe(false);
    expect(h.pendingCount()).toBe(0);
  });

  it('stops auto-retrying after bounded failure and retries on next input or flushNow', async () => {
    const h = makeFrameHarness();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      let shouldFail = true;
      const values: string[] = [];
      const s = new ClipBatchScheduler<string>({
        commit: async (v) => {
          values.push(v);
          if (shouldFail) throw new Error('simulated commit failure');
          return true;
        },
        requestFrame: h.requestFrame,
        cancelFrame: h.cancelFrame,
      });
      s.schedule('a');
      h.step();
      await settle();
      expect(values).toEqual(['a']);
      h.step(); // auto retry -> fails again -> must NOT schedule another rAF
      await settle();
      expect(values).toEqual(['a', 'a']);
      expect(h.pendingCount()).toBe(0);
      expect(s.isDirty).toBe(true);

      // Next user input re-attempts with latest value and succeeds.
      shouldFail = false;
      s.schedule('b');
      expect(h.pendingCount()).toBe(1);
      h.step();
      await settle();
      expect(values).toEqual(['a', 'a', 'b']);
      expect(s.isDirty).toBe(false);

      // Explicit flushNow also retries a dirty state.
      shouldFail = true;
      s.schedule('c');
      h.step();
      await settle();
      h.step();
      await settle();
      expect(s.isDirty).toBe(true);
      shouldFail = false;
      await s.flushNow();
      expect(s.isDirty).toBe(false);
      expect(values[values.length - 1]).toBe('c');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('flushNow cancels pending rAF, serializes after in-flight commit and never loses final position', async () => {
    const h = makeFrameHarness();
    const started: number[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const s = new ClipBatchScheduler<number>({
      commit: async (value) => {
        started.push(value);
        if (started.length === 1) await firstGate;
        return true;
      },
      requestFrame: h.requestFrame,
      cancelFrame: h.cancelFrame,
    });

    s.schedule(1);
    h.step();
    await settle();
    expect(started).toEqual([1]);

    // More inputs arrive while first commit is still in flight.
    s.schedule(2);
    s.schedule(3);
    const flushPromise = s.flushNow(4);
    expect(h.pendingCount()).toBe(0);
    await settle();
    // Second batch must not start before first finishes.
    expect(started).toEqual([1]);

    releaseFirst();
    await flushPromise;
    await settle();
    expect(started).toEqual([1, 4]);
    expect(s.isDirty).toBe(false);

    // Stepping any leftover frames commits nothing further.
    h.step();
    await settle();
    expect(started).toEqual([1, 4]);
  });

  it('dispose cancels pending frame and suppresses all future commits', async () => {
    const h = makeFrameHarness();
    const commit = vi.fn(async () => true);
    const s = new ClipBatchScheduler<number>({ commit, requestFrame: h.requestFrame, cancelFrame: h.cancelFrame });
    s.schedule(1);
    expect(h.pendingCount()).toBe(1);
    s.dispose();
    expect(h.pendingCount()).toBe(0);
    s.schedule(2);
    await s.flushNow(3);
    h.step();
    await settle();
    expect(commit).not.toHaveBeenCalled();
  });

  it('cancelPending drops queued preview without committing it', async () => {
    const h = makeFrameHarness();
    const commit = vi.fn(async () => true);
    const s = new ClipBatchScheduler<number>({ commit, requestFrame: h.requestFrame, cancelFrame: h.cancelFrame });
    s.schedule(5);
    s.cancelPending();
    h.step();
    await settle();
    expect(commit).not.toHaveBeenCalled();
    expect(s.isDirty).toBe(false);
  });
});
