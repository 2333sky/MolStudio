import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TmolBlockedError,
  TmolCancelUnconfirmedError,
  TmolCancelledError,
  TmolClient,
  TmolHttpError,
  TmolIntegrityError,
  TmolJobError,
  setTmolFetch,
  type TmolFetch,
  type TmolRequestInit,
  type TmolResponseLike,
} from '@/tmol/client';
import { sha256Hex } from '@/tmol/sha256';
import type { TmolTask } from '@/tmol/types';

/**
 * Client contract against a fake fetch: no network, no demo payloads. Every
 * assertion is about what the client sends and how it reads a reply.
 */

interface Call {
  url: string;
  method: string;
  body: unknown;
  headers: Record<string, string>;
}

function jsonResponse(body: unknown, status = 200): TmolResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    text: async () => JSON.stringify(body),
  };
}

function textResponse(text: string, status = 200): TmolResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    arrayBuffer: async () => {
      const bytes = new TextEncoder().encode(text);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    },
  };
}

function fakeFetch(
  handler: (call: Call) => TmolResponseLike | Promise<TmolResponseLike>,
): { fetchImpl: TmolFetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl: TmolFetch = async (url: string, init?: TmolRequestInit) => {
    const call: Call = {
      url,
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(init.body) : null,
      headers: init?.headers ?? {},
    };
    calls.push(call);
    return handler(call);
  };
  return { fetchImpl, calls };
}

const TASK: TmolTask = {
  operation: 'tmol.score',
  seed: 7,
  output_format: 'pdb',
  pdb: 'ATOM      1  N   ALA A   1      11.104   6.134  -6.504  1.00  0.00           N\nEND\n',
};

const RESULT = {
  total_score: -12.5,
  score_function: 'beta2016',
  terms: [{ name: 'fa_atr', value: -30.2, weight: 1 }],
  residues: [{ chain: 'A', resi: '1', resn: 'ALA', score: -1.25 }],
  pairs: [],
  artifacts: [],
};

function statusBody(state: string, extra: Record<string, unknown> = {}) {
  return { job_id: 'job-1', state, ...extra };
}

afterEach(() => {
  setTmolFetch(null);
  vi.restoreAllMocks();
});

describe('TmolClient', () => {
  it('reads capabilities', async () => {
    const { fetchImpl, calls } = fakeFetch(() =>
      jsonResponse({
        version: '0.4.2',
        operations: ['tmol.score', 'tmol.edit'],
        platform: 'linux',
        tmol_device: 'cpu',
      }),
    );
    const client = new TmolClient({ baseUrl: 'http://tmol.test/', fetch: fetchImpl });
    const capabilities = await client.capabilities();
    expect(capabilities).toEqual({
      version: '0.4.2',
      operations: ['tmol.score', 'tmol.edit'],
      platform: 'linux',
      tmol_device: 'cpu',
    });
    expect(calls[0].url).toBe('http://tmol.test/v1/capabilities');
    expect(calls[0].method).toBe('GET');
  });

  it('runs inspect → submit → poll and returns the parsed result', async () => {
    const { fetchImpl, calls } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/inspect')) {
        return jsonResponse({ ok: true, atom_count: 6, residue_count: 2, chains: ['A'] });
      }
      if (call.url.endsWith('/v1/jobs')) return jsonResponse({ job_id: 'job-1' });
      if (call.url.includes('/v1/jobs/job-1')) {
        return jsonResponse(statusBody('succeeded', { result: RESULT }));
      }
      throw new Error(`unexpected ${call.url}`);
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    const seen: string[] = [];
    const outcome = await client.execute(TASK, {
      idempotencyKey: 'key-1',
      onJobId: (id) => seen.push(`id:${id}`),
      onProgress: (status) => seen.push(`state:${status.state}`),
    });

    expect(outcome.jobId).toBe('job-1');
    expect(outcome.status.result?.totalScore).toBe(-12.5);
    expect(outcome.status.result?.terms[0]).toEqual({ name: 'fa_atr', value: -30.2, weight: 1 });
    expect(seen).toEqual(['id:job-1', 'state:succeeded']);

    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'POST http://tmol.test/v1/inspect',
      'POST http://tmol.test/v1/jobs',
      'GET http://tmol.test/v1/jobs/job-1?wait_s=2',
    ]);
    const submit = calls[1];
    expect(submit.headers['idempotency-key']).toBe('key-1');
    expect(submit.body).toMatchObject({ operation: 'tmol.score', seed: 7, output_format: 'pdb' });
  });

  it('reads a flat status payload and a bare job id', async () => {
    const { fetchImpl } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
      if (call.url.endsWith('/v1/jobs')) return jsonResponse('job-1');
      return jsonResponse({ status: 'succeeded', result: RESULT });
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    const outcome = await client.execute(TASK);
    expect(outcome.jobId).toBe('job-1');
    expect(outcome.status.state).toBe('succeeded');
    expect(outcome.status.result?.totalScore).toBe(-12.5);
  });

  it('sends an idempotency key even when the caller does not supply one', async () => {
    const { fetchImpl, calls } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
      if (call.url.endsWith('/v1/jobs')) return jsonResponse({ job_id: 'job-1' });
      return jsonResponse(statusBody('succeeded', { result: RESULT }));
    });
    await new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl }).execute(TASK);
    expect(calls[1].headers['idempotency-key']).toBeTruthy();
  });

  it('blocks the job when the pre-flight refuses the structure', async () => {
    const { fetchImpl, calls } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/inspect')) {
        return jsonResponse({ ok: false, blockers: ['missing backbone'], warnings: ['no hydrogens'] });
      }
      throw new Error('submit must not happen');
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    await expect(client.execute(TASK)).rejects.toBeInstanceOf(TmolBlockedError);
    expect(calls).toHaveLength(1);
  });

  it('turns a failed job into TmolJobError', async () => {
    const { fetchImpl } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
      if (call.url.endsWith('/v1/jobs')) return jsonResponse({ job_id: 'job-1' });
      return jsonResponse(statusBody('failed', { error: 'out of memory' }));
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    await expect(client.execute(TASK)).rejects.toBeInstanceOf(TmolJobError);
    await expect(client.execute(TASK)).rejects.toThrow('out of memory');
  });

  it('cancels the backend job when the caller aborts', async () => {
    const controller = new AbortController();
    const { fetchImpl, calls } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
      if (call.url.endsWith('/v1/jobs')) return jsonResponse({ job_id: 'job-1' });
      if (call.url.endsWith('/cancel')) return jsonResponse({ ok: true });
      return jsonResponse(statusBody('running', { progress: 0.4 }));
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    await expect(
      client.execute(TASK, {
        signal: controller.signal,
        onJobId: () => controller.abort(),
      }),
    ).rejects.toBeInstanceOf(TmolCancelledError);
    expect(calls.some((call) => call.url.endsWith('/v1/jobs/job-1/cancel'))).toBe(true);
  });

  it('cancels the remote job when the pending poll aborts', async () => {
    const controller = new AbortController();
    const { fetchImpl, calls } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
      if (call.url.endsWith('/v1/jobs')) return jsonResponse({ job_id: 'job-1' });
      if (call.url.endsWith('/cancel')) return jsonResponse({ ok: true });
      controller.abort();
      throw new Error('poll aborted');
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    await expect(client.execute(TASK, { signal: controller.signal })).rejects.toBeInstanceOf(TmolCancelledError);
    expect(calls.some(call => call.url.endsWith('/job-1/cancel'))).toBe(true);
  });

  it('does not claim the job stopped when the cancel endpoint fails', async () => {
    const controller = new AbortController();
    const { fetchImpl, calls } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
      if (call.url.endsWith('/v1/jobs')) return jsonResponse({ job_id: 'job-1' });
      if (call.url.endsWith('/cancel')) return jsonResponse({ detail: 'worker is busy' }, 500);
      return jsonResponse(statusBody('running', { progress: 0.4 }));
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });

    const failure = client.execute(TASK, {
      signal: controller.signal,
      onJobId: () => controller.abort(),
    });
    await expect(failure).rejects.toBeInstanceOf(TmolCancelUnconfirmedError);
    await expect(failure).rejects.not.toBeInstanceOf(TmolCancelledError);
    await expect(failure).rejects.toThrow(/may still be running/);
    expect(calls.some((call) => call.url.endsWith('/v1/jobs/job-1/cancel'))).toBe(true);
  });

  it('reads numeric residue numbers and chain ids', async () => {
    const { fetchImpl } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
      if (call.url.endsWith('/v1/jobs')) return jsonResponse({ job_id: 'job-1' });
      return jsonResponse(
        statusBody('succeeded', {
          result: {
            total_score: -3,
            score_function: 'beta2016',
            terms: [],
            residues: [{ chain: 'A', resi: 25, resn: 'ALA', score: -1.5 }],
            pairs: [
              {
                a: { chain: 'A', resi: 25, resn: 'ALA' },
                b: { chain: 1, resi: 26, resn: 'ASP' },
                score: 0.5,
              },
            ],
            artifacts: [],
          },
        }),
      );
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    const outcome = await client.execute(TASK);

    expect(outcome.status.result?.residues).toEqual([
      { chain: 'A', resi: '25', resn: 'ALA', score: -1.5 },
    ]);
    expect(outcome.status.result?.pairs).toEqual([
      {
        a: { chain: 'A', resi: '25', resn: 'ALA' },
        b: { chain: '1', resi: '26', resn: 'ASP' },
        score: 0.5,
      },
    ]);
  });

  it('keeps polling a running job and reports progress', async () => {
    let polls = 0;
    const { fetchImpl } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
      if (call.url.endsWith('/v1/jobs')) return jsonResponse({ job_id: 'job-1' });
      polls += 1;
      if (polls < 3) return jsonResponse(statusBody('running', { progress: 50 }));
      return jsonResponse(statusBody('succeeded', { result: RESULT }));
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    const progress: (number | null)[] = [];
    await client.execute(TASK, { onProgress: (status) => progress.push(status.progress) });
    expect(polls).toBe(3);
    expect(progress).toEqual([0.5, 0.5, null]);
  });

  it('surfaces an HTTP error with the backend message', async () => {
    const { fetchImpl } = fakeFetch(() => jsonResponse({ detail: 'unknown operation' }, 422));
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    await expect(client.capabilities()).rejects.toBeInstanceOf(TmolHttpError);
    await expect(client.capabilities()).rejects.toThrow('unknown operation');
  });

  it('verifies an artifact against its SHA-256', async () => {
    const text = 'ATOM      1  N   ALA A   1      11.104   6.134  -6.504  1.00  0.00           N\nEND\n';
    const digest = await sha256Hex(text);
    const { fetchImpl, calls } = fakeFetch(() => textResponse(text));
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    const artifact = await client.artifact('job-1', 'final.pdb', digest.toUpperCase());
    expect(artifact.text).toBe(text);
    expect(artifact.sha256).toBe(digest);
    expect(calls[0].url).toBe('http://tmol.test/v1/jobs/job-1/artifacts/final.pdb');
  });

  it('refuses an artifact whose digest does not match', async () => {
    const { fetchImpl } = fakeFetch(() => textResponse('tampered'));
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    await expect(client.artifact('job-1', 'final.pdb', 'a'.repeat(64))).rejects.toBeInstanceOf(
      TmolIntegrityError,
    );
  });

  it('uses the injected fetch over the module default', async () => {
    const fallback = vi.fn();
    setTmolFetch(fallback as unknown as TmolFetch);
    const { fetchImpl } = fakeFetch(() => jsonResponse({ version: '1.0' }));
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    await client.capabilities();
    expect(fallback).not.toHaveBeenCalled();
  });
});
