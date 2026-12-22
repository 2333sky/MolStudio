import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAnalysisRequest, type TmolAnalysisRequest } from '@/tmol/analysis';
import {
  ANALYSIS_TIMEOUT_MS,
  analysisPendingCount,
  analysisWorkerActive,
  requestAnalysis,
  setAnalysisWorker,
  type AnalysisWorkerLike,
} from '@/tmol/analysisClient';
import type { TmolJobResult } from '@/tmol/types';

/**
 * Analysis client contract: the views are built in a worker when the platform
 * has one, and by the same pure function on the main thread when it does not.
 * A worker that cannot start, cannot be posted to, or dies mid-flight must
 * never strand the panel and must never change a number.
 */

function result(overrides: Partial<TmolJobResult> = {}): TmolJobResult {
  return {
    operation: 'tmol.score',
    totalScore: 3,
    scoreFunction: 'beta2016',
    terms: [{ name: 'fa_atr', value: -30, weight: 1 }],
    residues: [
      { chain: 'A', resi: '1', resn: 'ALA', score: -2 },
      { chain: 'A', resi: '2', resn: 'GLY', score: 5 },
    ],
    pairs: [],
    artifacts: [],
    device: 'cpu',
    seed: 1,
    tmolVersion: '1.1.0',
    ...overrides,
  };
}

const REQUEST: TmolAnalysisRequest = {
  result: result(),
  other: result({ residues: [{ chain: 'A', resi: '1', resn: 'ALA', score: -1 }] }),
  range: null,
};

type Behaviour = 'answer' | 'throw' | 'error' | 'empty' | 'silent';

interface FakeWorker {
  worker: AnalysisWorkerLike;
  posted: { id: number; request: TmolAnalysisRequest }[];
  terminated: () => number;
}

/** A worker double that answers asynchronously, like a real one. */
function fakeWorker(behaviour: Behaviour = 'answer'): FakeWorker {
  const posted: { id: number; request: TmolAnalysisRequest }[] = [];
  let terminated = 0;
  const worker: AnalysisWorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage(message) {
      const { id, request } = message as { id: number; request: TmolAnalysisRequest };
      posted.push({ id, request });
      if (behaviour === 'throw') throw new Error('structured clone failed');
      if (behaviour === 'error') {
        queueMicrotask(() => worker.onerror?.(new Error('worker died')));
        return;
      }
      // A reply that carries the id and no response at all.
      if (behaviour === 'empty') {
        queueMicrotask(() => worker.onmessage?.({ data: { id } }));
        return;
      }
      // A worker that takes the request and never answers it.
      if (behaviour === 'silent') return;
      queueMicrotask(() => worker.onmessage?.({ data: { id, response: runAnalysisRequest(request) } }));
    },
    terminate() {
      terminated += 1;
    },
  };
  return { worker, posted, terminated: () => terminated };
}

afterEach(() => {
  setAnalysisWorker(null);
});

describe('analysis client', () => {
  it('answers from the worker when one is installed', async () => {
    const fake = fakeWorker();
    setAnalysisWorker(fake.worker);
    expect(analysisWorkerActive()).toBe(true);

    const response = await requestAnalysis(REQUEST);

    expect(fake.posted).toHaveLength(1);
    expect(fake.posted[0].request).toBe(REQUEST);
    expect(response.view?.energy).toHaveLength(2);
    // The residue the other side does not carry is reported, never invented.
    expect(response.comparison?.rows.map((row) => row.delta)).toEqual([1, null]);
  });

  it('gives the same numbers with and without a worker', async () => {
    setAnalysisWorker(null);
    const inline = await requestAnalysis(REQUEST);

    setAnalysisWorker(fakeWorker().worker);
    const viaWorker = await requestAnalysis(REQUEST);

    expect(viaWorker).toEqual(inline);
    expect(inline).toEqual(runAnalysisRequest(REQUEST));
  });

  it('falls back to the main thread when the worker cannot be posted to', async () => {
    const fake = fakeWorker('throw');
    setAnalysisWorker(fake.worker);

    const response = await requestAnalysis(REQUEST);

    expect(fake.posted).toHaveLength(1);
    expect(response).toEqual(runAnalysisRequest(REQUEST));
  });

  it('answers what is waiting and stops asking a worker that died', async () => {
    const fake = fakeWorker('error');
    setAnalysisWorker(fake.worker);

    const response = await requestAnalysis(REQUEST);

    expect(response).toEqual(runAnalysisRequest(REQUEST));
    expect(fake.terminated()).toBe(1);
    expect(analysisWorkerActive()).toBe(false);

    // The next request goes straight to the main thread.
    const again = await requestAnalysis(REQUEST);
    expect(fake.posted).toHaveLength(1);
    expect(again).toEqual(response);
  });

  it('resolves rather than rejects when there is nothing to analyse', async () => {
    setAnalysisWorker(null);

    const response = await requestAnalysis({ result: null, other: null, range: null });

    expect(response).toEqual({ view: null, comparison: null });
  });

  it('fails a reply that carries no response, and stops waiting for it', async () => {
    setAnalysisWorker(fakeWorker('empty').worker);

    const outcome = await requestAnalysis(REQUEST).then(
      () => 'resolved',
      (error: Error) => error.message,
    );

    // Answering it as "nothing to show" would pin the panel on "Building…".
    expect(outcome).toMatch(/without a result/);
    expect(analysisPendingCount()).toBe(0);
  });

  it('fails a request the worker never answers, and stops waiting for it', async () => {
    setAnalysisWorker(fakeWorker('silent').worker);
    vi.useFakeTimers();
    try {
      const outcome = requestAnalysis(REQUEST).then(
        () => 'resolved',
        (error: Error) => error.message,
      );

      vi.advanceTimersByTime(ANALYSIS_TIMEOUT_MS);

      expect(await outcome).toMatch(/did not answer within/);
      expect(analysisPendingCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
