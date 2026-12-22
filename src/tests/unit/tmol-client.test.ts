import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TmolBlockedError,
  TmolCancelUnconfirmedError,
  TmolCancelledError,
  TmolClient,
  TmolHttpError,
  TmolIntegrityError,
  TmolJobError,
  TmolStaleRevisionError,
  TmolUncertainSubmitError,
  setTmolFetch,
  type TmolFetch,
  type TmolRequestInit,
  type TmolResponseLike,
} from '@/tmol/client';
import { sha256Hex } from '@/tmol/sha256';
import { bindWorkspace } from '@/tmol/workspace';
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

const STRUCTURE = 'ATOM      1  N   ALA A   1      11.104   6.134  -6.504  1.00  0.00           N\nEND\n';

const TASK: TmolTask = {
  operation: 'tmol.score',
  seed: 7,
  structure: STRUCTURE,
  input_format: 'pdb',
  output_format: 'pdb',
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
  it('reads capabilities, protocol and limits', async () => {
    const { fetchImpl, calls } = fakeFetch(() =>
      jsonResponse({
        protocol: 'molstudio.compute/1',
        version: '1.1.0',
        operations: ['tmol.score', 'tmol.edit'],
        tmol_device: 'cpu',
        ready: true,
        formats: ['pdb', 'cif'],
        max_residues: 1024,
        max_atoms: 10000,
        max_batch: 16,
      }),
    );
    const client = new TmolClient({ baseUrl: 'http://tmol.test/', fetch: fetchImpl });
    const capabilities = await client.capabilities();
    expect(capabilities).toEqual({
      protocol: 'molstudio.compute/1',
      version: '1.1.0',
      operations: ['tmol.score', 'tmol.edit'],
      platform: 'unknown',
      tmol_device: 'cpu',
      ready: true,
      formats: ['pdb', 'cif'],
      maxResidues: 1024,
      maxAtoms: 10000,
      maxBatch: 16,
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
    // A provider that echoes no parameters leaves the field unset; nothing is
    // guessed for it.
    expect(outcome.status.result?.parameters).toBeUndefined();
    expect(seen).toEqual(['id:job-1', 'state:succeeded']);

    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'POST http://tmol.test/v1/inspect',
      'POST http://tmol.test/v1/jobs',
      'GET http://tmol.test/v1/jobs/job-1?wait_s=2',
    ]);
    // The pre-flight names the structure and the format the provider must read.
    expect(calls[0].body).toEqual({ structure: STRUCTURE, input_format: 'pdb' });
    const submit = calls[1];
    expect(submit.headers['idempotency-key']).toBe('key-1');
    expect(submit.body).toEqual({
      operation: 'tmol.score',
      seed: 7,
      structure: STRUCTURE,
      input_format: 'pdb',
      output_format: 'pdb',
    });
  });

  it('reads the writeback verdict, groups and gradients of a job', async () => {
    const { fetchImpl } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
      if (call.url.endsWith('/v1/jobs')) return jsonResponse({ job_id: 'job-1' });
      return jsonResponse(
        statusBody('succeeded', {
          result: {
            ...RESULT,
            operation: 'tmol.minimize',
            device: 'cpu',
            tmol: '1.1.0',
            torch: '2.15.0+cpu',
            compute_ms: 61.5,
            identity: { authority: 'auth', verified: true, reason: null },
            writeback: { safe: false, reason: 'PDB cannot carry label numbering', identity: 'label', notes: [] },
            groups: [{ name: 'chain A', kind: 'chain', residues: 1, score: -1.25 }],
            gradients: [{ chain: 'A', resi: '1', resn: 'ALA', block: 0, gradient: 18.5 }],
            total_gradient_norm: 35.8,
            artifacts: [{ name: 'final.pdb', sha256: 'a'.repeat(64), size: 12 }],
          },
        }),
      );
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    const { status } = await client.execute({ ...TASK, operation: 'tmol.minimize' });
    expect(status.result?.operation).toBe('tmol.minimize');
    expect(status.result?.identity).toEqual({ authority: 'auth', verified: true, reason: null });
    expect(status.result?.writeback).toEqual({
      safe: false,
      reason: 'PDB cannot carry label numbering',
      identity: 'label',
      notes: [],
    });
    expect(status.result?.groups).toEqual([{ name: 'chain A', kind: 'chain', residues: 1, score: -1.25 }]);
    expect(status.result?.gradients).toEqual([
      { chain: 'A', resi: '1', resn: 'ALA', block: 0, gradient: 18.5 },
    ]);
    expect(status.result?.totalGradientNorm).toBe(35.8);
    expect(status.result?.artifacts[0]).toEqual({ name: 'final.pdb', sha256: 'a'.repeat(64), size: 12 });
    expect(status.result?.computeMs).toBe(61.5);
  });

  it('reads the accepted parameters and the full residue identifier of a job', async () => {
    const { fetchImpl } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
      if (call.url.endsWith('/v1/jobs')) return jsonResponse({ job_id: 'job-1' });
      return jsonResponse(
        statusBody('succeeded', {
          result: {
            ...RESULT,
            operation: 'tmol.minimize',
            parameters: { repack: [], repack_all: false, space: 'chi', max_iterations: 50 },
            residues: [
              {
                chain: 'B',
                resi: '102A',
                resn: 'ALA',
                score: -1.25,
                ins_code: 'A',
                auth_chain: 'B',
                auth_seq: 102,
                label_chain: 'A',
                label_seq: 2,
              },
            ],
          },
        }),
      );
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    const { status } = await client.execute({ ...TASK, operation: 'tmol.minimize' });
    // The whole accepted parameter set travels with the result, exactly as the
    // provider echoed it.
    expect(status.result?.parameters).toEqual({
      repack: [],
      repack_all: false,
      space: 'chi',
      max_iterations: 50,
    });
    // The full identifier travels with the residue, so a comparison never has
    // to guess which numbering it is looking at.
    expect(status.result?.residues[0]).toEqual({
      chain: 'B',
      resi: '102A',
      resn: 'ALA',
      score: -1.25,
      insCode: 'A',
      authChain: 'B',
      authSeq: 102,
      labelChain: 'A',
      labelSeq: 2,
    });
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

  it('stops before submitting when the caller aborts during the pre-flight', async () => {
    const controller = new AbortController();
    const { fetchImpl, calls } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/inspect')) {
        controller.abort();
        throw new Error('The operation was aborted.');
      }
      throw new Error(`unexpected ${call.url}`);
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    await expect(client.execute(TASK, { signal: controller.signal })).rejects.toBeInstanceOf(
      TmolCancelledError,
    );
    expect(calls.map((call) => call.url)).toEqual(['http://tmol.test/v1/inspect']);
  });

  it('never submits when the abort lands between the pre-flight and the submit', async () => {
    const controller = new AbortController();
    const { fetchImpl, calls } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/inspect')) {
        controller.abort();
        return jsonResponse({ ok: true });
      }
      throw new Error(`unexpected ${call.url}`);
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    await expect(client.execute(TASK, { signal: controller.signal })).rejects.toBeInstanceOf(
      TmolCancelledError,
    );
    expect(calls.map((call) => call.url)).toEqual(['http://tmol.test/v1/inspect']);
  });

  it('recovers a submit whose answer it lost and cancels the job it created', async () => {
    const controller = new AbortController();
    const byKey = new Map<string, string>();
    const jobs = new Map<string, string>();
    const { fetchImpl, calls } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
      if (call.url.endsWith('/v1/jobs')) {
        const key = call.headers['idempotency-key'];
        if (!byKey.has(key)) {
          byKey.set(key, 'job-1');
          jobs.set('job-1', 'queued');
        }
        // The backend created the job, but the caller's abort lands before the
        // client can read the answer: whether it was submitted is unknown.
        if (calls.filter((entry) => entry.url.endsWith('/v1/jobs')).length === 1) {
          controller.abort();
          throw new Error('The operation was aborted.');
        }
        return jsonResponse({ job_id: byKey.get(key) });
      }
      if (call.url.endsWith('/cancel')) {
        jobs.set('job-1', 'cancelled');
        return jsonResponse({ ok: true });
      }
      throw new Error(`unexpected ${call.url}`);
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    await expect(client.execute(TASK, { signal: controller.signal })).rejects.toBeInstanceOf(
      TmolCancelledError,
    );

    const submits = calls.filter((call) => call.url.endsWith('/v1/jobs'));
    expect(submits).toHaveLength(2);
    expect(submits[0].headers['idempotency-key']).toBe(submits[1].headers['idempotency-key']);
    expect(jobs.get('job-1')).toBe('cancelled');
  });

  it('cancels the remote job when the long poll is aborted', async () => {
    const controller = new AbortController();
    const jobs = new Map<string, string>([['job-1', 'running']]);
    const { fetchImpl, calls } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
      if (call.url.endsWith('/v1/jobs')) return jsonResponse({ job_id: 'job-1' });
      if (call.url.endsWith('/cancel')) {
        jobs.set('job-1', 'cancelled');
        return jsonResponse({ ok: true });
      }
      if (call.url.includes('/v1/jobs/job-1')) {
        controller.abort();
        throw new Error('The operation was aborted.');
      }
      throw new Error(`unexpected ${call.url}`);
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    await expect(client.execute(TASK, { signal: controller.signal })).rejects.toBeInstanceOf(
      TmolCancelledError,
    );
    expect(calls.filter((call) => call.url.endsWith('/cancel'))).toHaveLength(1);
    expect(jobs.get('job-1')).toBe('cancelled');
  });

  it('cancels a batch job when its long poll is aborted', async () => {
    const controller = new AbortController();
    const jobs = new Map<string, string>([['job-2', 'running']]);
    const { fetchImpl } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
      if (call.url.endsWith('/v1/jobs')) return jsonResponse({ job_id: 'job-2' });
      if (call.url.endsWith('/cancel')) {
        jobs.set('job-2', 'cancelled');
        return jsonResponse({ ok: true });
      }
      if (call.url.includes('/v1/jobs/job-2')) {
        controller.abort();
        throw new Error('The operation was aborted.');
      }
      throw new Error(`unexpected ${call.url}`);
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    await expect(
      client.executeBatch(
        {
          operation: 'tmol.batch',
          batch_operation: 'tmol.score',
          seed: 1,
          output_format: 'pdb',
          inputs: [{ structure: STRUCTURE, input_format: 'pdb' }],
        },
        { signal: controller.signal },
      ),
    ).rejects.toBeInstanceOf(TmolCancelledError);
    expect(jobs.get('job-2')).toBe('cancelled');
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
    const text = STRUCTURE;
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

  it('aborts an artifact download when the caller cancels', async () => {
    let requests = 0;
    const fetchImpl: TmolFetch = (_url, init) => {
      requests += 1;
      // A download that never arrives, exactly like a stalled backend.
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('The operation was aborted.')));
      });
    };
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    const controller = new AbortController();

    const download = client.artifact('job-1', 'final.pdb', 'a'.repeat(64), controller.signal);
    controller.abort();

    await expect(download).rejects.toBeInstanceOf(TmolCancelledError);

    // A call whose signal is already aborted never reaches the backend.
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(
      client.artifact('job-1', 'final.pdb', 'a'.repeat(64), cancelled.signal),
    ).rejects.toBeInstanceOf(TmolCancelledError);
    expect(requests).toBe(1);
  });

  it('gives up on an artifact download that stalls', async () => {
    const fetchImpl: TmolFetch = async (_url, init) => ({
      ok: true,
      status: 200,
      text: async () => '',
      // The body is where a download stalls; it must be under the same clock.
      arrayBuffer: () =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('The operation was aborted.')));
        }),
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl, timeoutMs: 5 });

    await expect(client.artifact('job-1', 'final.pdb', 'a'.repeat(64))).rejects.toThrow(
      /Could not download artifact 'final\.pdb': the download timed out after 5 ms/,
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

  it('reads the pair matrix, the convergence trace, parse time and the worker warm-up', async () => {
    const { fetchImpl } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/capabilities')) {
        return jsonResponse({
          version: '1.1.0',
          operations: ['tmol.score'],
          tmol_device: 'cpu',
          workers: [
            {
              device: 'cpu',
              pid: 4321,
              processed: 3,
              busy: false,
              cuda_runtime: null,
              warmup: { ok: true, error: null, ms: 8094.08 },
            },
          ],
        });
      }
      if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
      if (call.url.endsWith('/v1/jobs')) return jsonResponse({ job_id: 'job-1' });
      return jsonResponse(
        statusBody('succeeded', {
          result: {
            ...RESULT,
            parse_ms: 1.5,
            pair_matrix: {
              size: 2,
              threshold: 0.05,
              kept: 1,
              total: 1,
              truncated: true,
              sum_kept: 0.5,
              sum_pairs: 0.5,
              sum_intra: -13,
              entries: [[0, 1, 0.5]],
            },
            convergence: {
              kind: 'minimize',
              truncated: false,
              runs: [{ index: 0, iterations: 4, evaluations: 9, points: [[0, 3], [9, 1]] }],
            },
          },
        }),
      );
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });

    const capabilities = await client.capabilities();
    expect(capabilities.workers).toEqual([
      {
        device: 'cpu',
        pid: 4321,
        processed: 3,
        busy: false,
        cudaRuntime: null,
        gpu: null,
        warmup: { ok: true, error: null, ms: 8094.08 },
      },
    ]);

    const { status } = await client.execute(TASK);
    expect(status.result?.parseMs).toBe(1.5);
    expect(status.result?.pairMatrix).toEqual({
      size: 2,
      threshold: 0.05,
      kept: 1,
      total: 1,
      truncated: true,
      sumKept: 0.5,
      sumPairs: 0.5,
      sumIntra: -13,
      entries: [{ a: 0, b: 1, value: 0.5 }],
    });
    expect(status.result?.convergence).toEqual({
      kind: 'minimize',
      truncated: false,
      runs: [{ index: 0, iterations: 4, evaluations: 9, points: [[0, 3], [9, 1]] }],
    });
  });

  it('reports every input of a batch, including the refused ones', async () => {
    const { fetchImpl, calls } = fakeFetch((call) => {
      if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
      if (call.url.endsWith('/v1/jobs')) return jsonResponse({ job_id: 'job-2' });
      return jsonResponse(
        statusBody('succeeded', {
          result: {
            operation: 'tmol.batch',
            batch_operation: 'tmol.score',
            seed: 1,
            device: 'cpu',
            tmol: '1.1.0',
            torch: '2.15.0+cpu',
            inputs_sha256: ['a'.repeat(64), 'b'.repeat(64)],
            succeeded: 1,
            failed: 1,
            duplicates: 1,
            results: [
              { index: 0, ok: true, error: null, result: RESULT },
              { index: 1, ok: false, error: 'Invalid atom', result: null },
            ],
          },
        }),
      );
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    const { status } = await client.executeBatch({
      operation: 'tmol.batch',
      batch_operation: 'tmol.score',
      seed: 1,
      output_format: 'pdb',
      inputs: [
        { structure: STRUCTURE, input_format: 'pdb' },
        { structure: `${STRUCTURE}ATOM\n`, input_format: 'pdb' },
      ],
    });

    expect(status.result).toBeNull();
    expect(status.batch?.batchOperation).toBe('tmol.score');
    expect(status.batch?.succeeded).toBe(1);
    expect(status.batch?.failed).toBe(1);
    expect(status.batch?.duplicates).toBe(1);
    expect(status.batch?.inputsSha256).toEqual(['a'.repeat(64), 'b'.repeat(64)]);
    expect(status.batch?.results[0].result?.totalScore).toBe(-12.5);
    expect(status.batch?.results[1]).toEqual({ index: 1, ok: false, error: 'Invalid atom', result: null });
    // One batch job carries both inputs; the pre-flight inspected each of them.
    expect(calls.filter((call) => call.url.endsWith('/v1/jobs')).length).toBe(1);
  });

  it('pages the job history newest first and never reads payloads', async () => {
    const { fetchImpl, calls } = fakeFetch(() =>
      jsonResponse({
        total: 3,
        limit: 1,
        offset: 1,
        jobs: [
          {
            job_id: 'job-3',
            state: 'succeeded',
            operation: 'tmol.score',
            created: 30,
            finished: 31,
            attempts: 1,
            device: 'cpu',
            cache_hit: true,
            error: null,
          },
        ],
      }),
    );
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    const page = await client.jobs({ limit: 1, offset: 1, state: 'succeeded' });

    expect(calls[0].url).toBe('http://tmol.test/v1/jobs?limit=1&offset=1&state=succeeded');
    expect(page).toEqual({
      total: 3,
      limit: 1,
      offset: 1,
      jobs: [
        {
          jobId: 'job-3',
          state: 'succeeded',
          operation: 'tmol.score',
          created: 30,
          finished: 31,
          attempts: 1,
          device: 'cpu',
          cacheHit: true,
          error: null,
        },
      ],
    });
  });
});

describe('a workspace score records the selection it was asked for', () => {
  afterEach(() => {
    bindWorkspace(undefined);
  });

  it('shares a selection the view has not written yet before it submits', async () => {
    const sha = await sha256Hex(STRUCTURE);
    const order: string[] = [];
    const { fetchImpl, calls } = fakeFetch((call) => {
      if (!call.url.endsWith('/score')) throw new Error(`unexpected ${call.url}`);
      order.push('submit');
      return jsonResponse({ job_id: 'job-1' });
    });
    bindWorkspace({
      project: 'lab', sha, origin: 'view-1', provider: 'http://tmol.test',
      flush: async () => { order.push('flush'); return 3; },
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    await client.submit(TASK, 'request-1');
    expect(order).toEqual(['flush', 'submit']);
    expect(calls[0].url).toBe(`http://tmol.test/v1/projects/lab/structures/${sha}/score`);
    expect(calls[0].body).toEqual({ seed: 7, origin: 'view-1', request_id: 'request-1', revision: 3 });
  });

  it('does not submit when the selection cannot be shared', async () => {
    const sha = await sha256Hex(STRUCTURE);
    const { fetchImpl, calls } = fakeFetch((call) => {
      throw new Error(`unexpected ${call.url}`);
    });
    bindWorkspace({
      project: 'lab', sha, origin: 'view-1', provider: 'http://tmol.test',
      flush: async () => { throw new Error('resolve the conflict before scoring'); },
    });
    const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
    await expect(client.submit(TASK, 'request-1')).rejects.toThrow('resolve the conflict before scoring');
    expect(calls).toEqual([]);
  });
});

// Workspace provenance is flushed before sending the score request, and the
// revision the flush confirmed travels with it.
it('sends the revision the flush confirmed with the score request', async () => {
  const order: string[] = [];
  const sha = await sha256Hex(TASK.structure);
  const { fetchImpl, calls } = fakeFetch(() => { order.push('submit'); return jsonResponse({ job_id: 'job-1' }); });
  bindWorkspace({ project: 'p', sha, provider: 'http://tmol.test', origin: 'view', flush: async () => { order.push('flush'); return 4; } });
  const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
  await client.submit(TASK, 'request-1');
  expect(order).toEqual(['flush', 'submit']);
  expect(calls[0].url).toBe(`http://tmol.test/v1/projects/p/structures/${sha}/score`);
  expect(calls[0].body).toEqual({ seed: 7, origin: 'view', request_id: 'request-1', revision: 4 });
});

it('reports a stale revision without flushing or submitting again', async () => {
  const sha = await sha256Hex(TASK.structure);
  let flushes = 0;
  bindWorkspace({ project: 'p', sha, provider: 'http://tmol.test', origin: 'view', flush: async () => { flushes += 1; return 4; } });
  const { fetchImpl, calls } = fakeFetch((call) => {
    if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
    return jsonResponse({ detail: 'stale_revision', revision: 5 }, 409);
  });
  const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
  const error = await client.execute(TASK, { idempotencyKey: 'request-1' }).catch((e) => e);
  expect(error).toBeInstanceOf(TmolStaleRevisionError);
  expect(error.requestId).toBe('request-1');
  expect(error.submittedRevision).toBe(4);
  expect(error.currentRevision).toBe(5);
  expect(error.message).toMatch(/re-run/i);
  // One flush, one submission: the caller decides whether to share again.
  expect(flushes).toBe(1);
  expect(calls.filter((call) => call.url.endsWith('/score'))).toHaveLength(1);
});

it('keeps an unrelated 409 an HTTP error', async () => {
  const sha = await sha256Hex(TASK.structure);
  bindWorkspace({ project: 'p', sha, provider: 'http://tmol.test', origin: 'view', flush: async () => 4 });
  const { fetchImpl } = fakeFetch((call) => {
    if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
    return jsonResponse({ detail: 'another conflict' }, 409);
  });
  const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
  const error = await client.execute(TASK, { idempotencyKey: 'request-1' }).catch((e) => e);
  expect(error).toBeInstanceOf(TmolHttpError);
  expect(error).not.toBeInstanceOf(TmolStaleRevisionError);
  expect(error.message).toBe('another conflict');
});

it('retries the original request when a submit is interrupted', async () => {
  const controller = new AbortController();
  const sha = await sha256Hex(TASK.structure);
  let flushes = 0;
  bindWorkspace({ project: 'p', sha, provider: 'http://tmol.test', origin: 'view', flush: async () => { flushes += 1; return 4; } });
  const { fetchImpl, calls } = fakeFetch((call) => {
    if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
    if (call.url.endsWith('/score')) {
      if (!controller.signal.aborted) {
        controller.abort();
        throw new Error('connection reset');
      }
      return jsonResponse({ job_id: 'job-9' });
    }
    if (call.url.endsWith('/cancel')) return jsonResponse({ ok: true });
    throw new Error(`unexpected ${call.url}`);
  });
  const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
  await expect(
    client.execute(TASK, { signal: controller.signal, idempotencyKey: 'request-1' }),
  ).rejects.toBeInstanceOf(TmolCancelledError);
  const posts = calls.filter((call) => call.url.endsWith('/score'));
  expect(posts).toHaveLength(2);
  expect(posts[0].body).toEqual({ seed: 7, origin: 'view', request_id: 'request-1', revision: 4 });
  expect(posts[1].body).toEqual(posts[0].body);
  // The retry repeats the request, so the selection is not shared a second time.
  expect(flushes).toBe(1);
  expect(calls.some((call) => call.url.endsWith('/v1/jobs/job-9/cancel'))).toBe(true);
});

it('recovers the original request after the workspace binding changed', async () => {
  const controller = new AbortController();
  const sha = await sha256Hex(TASK.structure);
  const switched: string[] = [];
  bindWorkspace({ project: 'p', sha, provider: 'http://tmol.test', origin: 'view', flush: async () => 4 });
  const { fetchImpl, calls } = fakeFetch((call) => {
    if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
    if (call.url.endsWith('/score')) {
      if (!controller.signal.aborted) {
        controller.abort();
        // Another structure is bound while the interrupted request is in flight.
        bindWorkspace({
          project: 'other', sha: 'b'.repeat(64), provider: 'http://other.test', origin: 'other-view',
          flush: async () => { switched.push('flush'); return 9; },
        });
        throw new Error('connection reset');
      }
      return jsonResponse({ job_id: 'job-9' });
    }
    if (call.url.endsWith('/cancel')) return jsonResponse({ ok: true });
    throw new Error(`unexpected ${call.url}`);
  });
  const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
  await expect(
    client.execute(TASK, { signal: controller.signal, idempotencyKey: 'request-1' }),
  ).rejects.toBeInstanceOf(TmolCancelledError);
  const posts = calls.filter((call) => call.url.endsWith('/score'));
  expect(posts).toHaveLength(2);
  expect(posts[1].url).toBe(`http://tmol.test/v1/projects/p/structures/${sha}/score`);
  expect(posts[1].body).toEqual({ seed: 7, origin: 'view', request_id: 'request-1', revision: 4 });
  expect(switched).toEqual([]);
  expect(calls.some((call) => call.url.endsWith('/v1/jobs/job-9/cancel'))).toBe(true);
});

it('reports the request id when an interrupted submit cannot be recovered', async () => {
  const controller = new AbortController();
  const sha = await sha256Hex(TASK.structure);
  bindWorkspace({ project: 'p', sha, provider: 'http://tmol.test', origin: 'view', flush: async () => 4 });
  const { fetchImpl, calls } = fakeFetch((call) => {
    if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
    if (call.url.endsWith('/score')) {
      controller.abort();
      throw new Error('connection reset');
    }
    throw new Error(`unexpected ${call.url}`);
  });
  const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
  const error = await client
    .execute(TASK, { signal: controller.signal, idempotencyKey: 'request-1' })
    .catch((e) => e);
  expect(error).toBeInstanceOf(TmolUncertainSubmitError);
  expect(error).not.toBeInstanceOf(TmolCancelledError);
  expect(error.requestId).toBe('request-1');
  expect(error.message).toMatch(/request-1/);
  expect(error.message).toMatch(/may still be running/i);
  expect(calls.some((call) => call.url.includes('/cancel'))).toBe(false);
});

it('reports the request id when a recovered job cannot be cancelled', async () => {
  const controller = new AbortController();
  const sha = await sha256Hex(TASK.structure);
  bindWorkspace({ project: 'p', sha, provider: 'http://tmol.test', origin: 'view', flush: async () => 4 });
  const { fetchImpl } = fakeFetch((call) => {
    if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
    if (call.url.endsWith('/score')) {
      if (!controller.signal.aborted) {
        controller.abort();
        throw new Error('connection reset');
      }
      return jsonResponse({ job_id: 'job-9' });
    }
    if (call.url.endsWith('/cancel')) return jsonResponse({ detail: 'cancel refused' }, 500);
    throw new Error(`unexpected ${call.url}`);
  });
  const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
  const error = await client
    .execute(TASK, { signal: controller.signal, idempotencyKey: 'request-1' })
    .catch((e) => e);
  expect(error).toBeInstanceOf(TmolUncertainSubmitError);
  expect(error.requestId).toBe('request-1');
  expect(error.jobId).toBe('job-9');
});

it('stops without cancelling when the recovery retry is refused as stale', async () => {
  const controller = new AbortController();
  const sha = await sha256Hex(TASK.structure);
  bindWorkspace({ project: 'p', sha, provider: 'http://tmol.test', origin: 'view', flush: async () => 4 });
  const { fetchImpl, calls } = fakeFetch((call) => {
    if (call.url.endsWith('/v1/inspect')) return jsonResponse({ ok: true });
    if (call.url.endsWith('/score')) {
      if (!controller.signal.aborted) {
        controller.abort();
        throw new Error('connection reset');
      }
      // A retry that reuses the request id returns the captured job, so a
      // stale refusal proves nothing was ever created for it.
      return jsonResponse({ detail: 'stale_revision', revision: 5 }, 409);
    }
    throw new Error(`unexpected ${call.url}`);
  });
  const client = new TmolClient({ baseUrl: 'http://tmol.test', fetch: fetchImpl });
  await expect(
    client.execute(TASK, { signal: controller.signal, idempotencyKey: 'request-1' }),
  ).rejects.toBeInstanceOf(TmolCancelledError);
  expect(calls.some((call) => call.url.includes('/cancel'))).toBe(false);
});
