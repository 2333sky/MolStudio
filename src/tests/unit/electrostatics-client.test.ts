import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ElectrostaticGridError,
  computeElectrostaticCacheKey,
  parseDxGrid,
  validateElectrostaticGrid,
  type ElectrostaticGridV1,
  type ElectrostaticJobRequestBody,
  type ElectrostaticJobSnapshot,
} from '../../domain/electrostatics';
import {
  ElectrostaticClientError,
  ElectrostaticJobError,
  ElectrostaticsClient,
  SolverUnavailableError,
  isAbortError,
} from '../../graphics/electrostatics/client';

const FP = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const PREP = { forcefield: 'AMBER' as const, ph: 7, dropWater: true, titrationStateMethod: 'propka' as const };
const SOLVER_PARAMS = {
  method: 'mg-auto' as const,
  dime: [49, 49, 49] as [number, number, number],
  pdie: 2,
  sdie: 78.54,
  ionicStrength: 0.15,
  temperature: 298.15,
  bcfl: 'sdh' as const,
  srad: 1.4,
};

function requestBody(overrides: Partial<ElectrostaticJobRequestBody> = {}): ElectrostaticJobRequestBody {
  return {
    structure: 'ATOM      1  N   ALA A   1      10.000  10.000  10.000  1.00 20.00           N\nEND\n',
    format: 'pdb',
    structureFingerprint: FP,
    prep: { ...PREP },
    solver: { ...SOLVER_PARAMS, dime: [49, 49, 49] },
    ...overrides,
  };
}

function makeGrid(fp = FP, pdie = 2): ElectrostaticGridV1 {
  const values = Array.from({ length: 27 }, (_, i) => (i - 13) * 1.25);
  return {
    formatVersion: 1,
    origin: [-1, -1, -1],
    spacing: [1, 1, 1],
    dimensions: [3, 3, 3],
    units: 'kT/e',
    values,
    structureFingerprint: fp,
    prepParams: { ...PREP },
    solver: { name: 'APBS', version: '3.5.0', parameters: { ...SOLVER_PARAMS, pdie } },
    createdAt: '2026-12-01T00:00:00.000Z',
    cacheKey: computeElectrostaticCacheKey({
      structureFingerprint: fp,
      prepParams: PREP,
      solverVersion: '3.5.0',
      solverParameters: { ...SOLVER_PARAMS, pdie },
    }),
    provenance: {
      pdb2pqrVersion: '3.8.0',
      apbsInput: 'read\n  mol pqr pqr.pqr\n  mg-auto\n    dime 49 49 49\n  end\nend',
      apbsArgv: ['apbs', 'calculation.in'],
    },
  };
}

function makeSnapshot(jobId: string, status: ElectrostaticJobSnapshot['status'], grid: ElectrostaticGridV1 | null = null, extra: Partial<ElectrostaticJobSnapshot> = {}): ElectrostaticJobSnapshot {
  return {
    jobId,
    status,
    stage: status === 'running' || status === 'succeeded' ? 'solve' : null,
    cacheKey: grid?.cacheKey ?? 'ck-pending',
    structureFingerprint: grid?.structureFingerprint ?? FP,
    prepParams: PREP,
    solverParameters: { ...SOLVER_PARAMS },
    createdAt: '2026-12-01T00:00:00.000Z',
    startedAt: '2026-12-01T00:00:01.000Z',
    finishedAt: status === 'succeeded' || status === 'failed' ? '2026-12-01T00:00:05.000Z' : null,
    error: null,
    grid,
    ...extra,
  };
}

function jsonRes(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : status === 202 ? 'Accepted' : 'Error',
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function textRes(text: string, status = 200, statusText = 'OK'): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: async () => {
      throw new SyntaxError('Unexpected token < in JSON');
    },
    text: async () => text,
  } as unknown as Response;
}

function tinyDxText(): string {
  const grid = makeGrid();
  const lines: string[] = [
    'object 1 class gridpositions counts 3 3 3',
    'origin -1 -1 -1',
    'delta 1 0 0',
    'delta 0 1 0',
    'delta 0 0 1',
    'object 2 class gridconnections counts 3 3 3',
    `object 3 class array type double rank 0 items ${grid.values.length} data follows`,
  ];
  const vals = grid.values as number[];
  for (let i = 0; i < vals.length; i += 6) lines.push(vals.slice(i, i + 6).join(' '));
  lines.push('object "field" class field', 'end');
  return lines.join('\n');
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ElectrostaticsClient HTTP protocol and caching', () => {
  it('normalizes base URL trailing slash, passes caller AbortSignal to submit and poll, and sends Bearer token when set', async () => {
    const grid = makeGrid();
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      if (init?.method === 'POST') {
        return jsonRes({ jobId: 'j-1', status: 'queued', cacheKey: grid.cacheKey, cacheHit: false }, 202);
      }
      return jsonRes(makeSnapshot('j-1', 'succeeded', grid));
    }));
    const client = new ElectrostaticsClient('http://127.0.0.1:8795/', 'secret-token');
    const ac = new AbortController();
    const out = await client.runCalculation(requestBody(), { signal: ac.signal, pollIntervalMs: 10 });
    expect(out.cacheKey).toBe(grid.cacheKey);
    expect(calls.length).toBe(2); // 1 POST + 1 GET poll
    for (const c of calls) {
      expect(c.init?.signal).toBe(ac.signal);
      expect((c.init?.headers as Record<string, string>).Authorization).toBe('Bearer secret-token');
    }
    expect(calls[0]!.url).toBe('http://127.0.0.1:8795/v1/electrostatics/jobs');
  });

  it('202 -> polls queued/running stages -> succeeded returns validated grid', async () => {
    const grid = makeGrid();
    const seq = [
      makeSnapshot('j-poll', 'queued'),
      makeSnapshot('j-poll', 'running', null, { stage: 'prep' }),
      makeSnapshot('j-poll', 'running', null, { stage: 'solve' }),
      makeSnapshot('j-poll', 'succeeded', grid),
    ];
    let pollIdx = 0;
    const events: string[] = [];
    const sleeps: number[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonRes({ jobId: 'j-poll', status: 'queued', cacheKey: grid.cacheKey, cacheHit: false }, 202);
      const snap = seq[Math.min(pollIdx++, seq.length - 1)]!;
      return jsonRes(snap);
    }));
    const client = new ElectrostaticsClient('http://127.0.0.1:8795');
    const result = await client.runCalculation(requestBody(), {
      pollIntervalMs: 50,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      onProgress: (ev) => events.push(`${ev.phase}:${ev.status}:${ev.stage ?? ''}`),
    });
    expect(result).toEqual(grid);
    expect(pollIdx).toBe(4);
    expect(sleeps).toEqual([50, 50, 50]);
    expect(events.some((e) => e.includes('running:prep'))).toBe(true);
    expect(events.some((e) => e.includes('running:solve'))).toBe(true);
  });

  it('cacheHit: true 200 with inline job snapshot does 1 submitJob and 0 getJob polls', async () => {
    const grid = makeGrid();
    const fetchMock = vi.fn(async (_input: any, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return jsonRes({
          jobId: 'cached-job',
          status: 'succeeded',
          cacheKey: grid.cacheKey,
          cacheHit: true,
          job: makeSnapshot('cached-job', 'succeeded', grid),
        }, 200);
      }
      throw new Error('getJob poll must NOT happen on cacheHit');
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = new ElectrostaticsClient('http://127.0.0.1:8795');
    const getJobSpy = vi.spyOn(client, 'getJob');
    const submitSpy = vi.spyOn(client, 'submitJob');
    const result = await client.runCalculation(requestBody());
    expect(result.cacheKey).toBe(grid.cacheKey);
    expect(submitSpy).toHaveBeenCalledTimes(1);
    expect(getJobSpy).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('changes job cacheKey and POSTed solver params when parameters change (and canonicalizes 2 vs 2.0)', async () => {
    const receivedBodies: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: any, init?: RequestInit) => {
      if (init?.method !== 'POST') throw new Error('unexpected GET');
      const body = JSON.parse(String(init.body));
      receivedBodies.push(body);
      const ck = computeElectrostaticCacheKey({
        structureFingerprint: body.structureFingerprint,
        prepParams: body.prep,
        solverVersion: '3.5.0',
        solverParameters: body.solver,
      });
      const grid = { ...makeGrid(body.structureFingerprint, body.solver.pdie), cacheKey: ck };
      return jsonRes({ jobId: `job-${receivedBodies.length}`, status: 'succeeded', cacheKey: ck, cacheHit: false, job: makeSnapshot(`job-${receivedBodies.length}`, 'succeeded', grid) });
    }));
    const client = new ElectrostaticsClient('http://127.0.0.1:8795');
    const g1 = await client.runCalculation(requestBody({ solver: { ...SOLVER_PARAMS, pdie: 2 } }));
    const g2 = await client.runCalculation(requestBody({ solver: { ...SOLVER_PARAMS, pdie: 4 } }));
    const g2Again = await client.runCalculation(requestBody({ solver: { ...SOLVER_PARAMS, pdie: 4.0 } }));
    expect(g1.cacheKey).not.toBe(g2.cacheKey);
    expect(g2.cacheKey).toBe(g2Again.cacheKey);
    expect(receivedBodies[1].solver.pdie).toBe(4);
    expect(receivedBodies[0].solver.pdie).toBe(2);
  });

  it('rejects stale/wrong fingerprint on job snapshot or embedded grid with FINGERPRINT_MISMATCH', async () => {
    // Snapshot-level fingerprint mismatch
    const wrongSnapGrid = makeGrid('sha256:wrong-fingerprint');
    vi.stubGlobal('fetch', vi.fn(async (_input: any, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonRes({ jobId: 'stale1', status: 'succeeded', cacheKey: 'c', cacheHit: false, job: makeSnapshot('stale1', 'succeeded', wrongSnapGrid, { structureFingerprint: FP }) });
      throw new Error('no poll');
    }));
    const client = new ElectrostaticsClient('http://127.0.0.1:8795');
    await expect(client.runCalculation(requestBody())).rejects.toMatchObject({ code: 'FINGERPRINT_MISMATCH' });

    // Grid-level fingerprint mismatch even when snapshot field matches
    const mismatchedGrid = makeGrid('sha256:stale-grid-fp');
    vi.stubGlobal('fetch', vi.fn(async (_input: any, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonRes({ jobId: 'stale2', status: 'succeeded', cacheKey: 'c', cacheHit: false, job: makeSnapshot('stale2', 'succeeded', mismatchedGrid, { structureFingerprint: FP }) });
      throw new Error('no poll');
    }));
    await expect(client.runCalculation(requestBody())).rejects.toBeInstanceOf(ElectrostaticGridError);
    expect(validateElectrostaticGrid(makeGrid(), FP).structureFingerprint).toBe(FP);
  });

  it('prefers GET /values.f32 binary values without fetching /dx when snapshot omits numeric values', async () => {
    const grid = makeGrid();
    const { values: _omitted, ...meta } = grid;
    const bareGrid = { ...meta, values: [] };
    const f32 = Float32Array.from(grid.values);
    const buf = f32.buffer.slice(f32.byteOffset, f32.byteOffset + f32.byteLength);
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      if (init?.method === 'POST') {
        return jsonRes({ jobId: 'j-bin', status: 'succeeded', cacheKey: grid.cacheKey, cacheHit: false, job: makeSnapshot('j-bin', 'succeeded', bareGrid) });
      }
      if (url.endsWith('/values.f32')) {
        return { ok: true, status: 200, arrayBuffer: async () => buf } as unknown as Response;
      }
      throw new Error('unexpected GET ' + url);
    }));
    const client = new ElectrostaticsClient('http://127.0.0.1:8795');
    const result = await client.runCalculation(requestBody());
    expect(urls.some((u) => u.endsWith('/values.f32'))).toBe(true);
    expect(urls.some((u) => u.endsWith('/dx'))).toBe(false);
    expect(Array.from(result.values)).toEqual(grid.values);
    expect(result.units).toBe('kT/e');
    expect(result.structureFingerprint).toBe(FP);
    expect(result.cacheKey).toBe(grid.cacheKey);
  });

  it('rejects misaligned values.f32 byte length with invalid_response and falls back to /dx on values.f32 failure', async () => {
    const client = new ElectrostaticsClient('http://127.0.0.1:8795');
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new ArrayBuffer(6),
    } as unknown as Response)));
    await expect(client.fetchJobValuesF32('j-bad')).rejects.toMatchObject({ code: 'invalid_response' });

    const grid = makeGrid();
    const bareGrid = { ...grid, values: [] };
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      if (init?.method === 'POST') {
        return jsonRes({ jobId: 'j-dx', status: 'succeeded', cacheKey: grid.cacheKey, cacheHit: false, job: makeSnapshot('j-dx', 'succeeded', bareGrid) });
      }
      if (url.endsWith('/values.f32')) return textRes('not found', 404, 'Not Found');
      if (url.endsWith('/dx')) return textRes(tinyDxText());
      throw new Error('unexpected GET ' + url);
    }));
    const result = await client.runCalculation(requestBody());
    expect(urls.findIndex((u) => u.endsWith('/values.f32'))).toBeGreaterThanOrEqual(0);
    expect(urls.findIndex((u) => u.endsWith('/values.f32'))).toBeLessThan(urls.findIndex((u) => u.endsWith('/dx')));
    expect(result.units).toBe('kT/e');
    expect(Array.from(result.values)).toEqual(grid.values);
    expect(result.structureFingerprint).toBe(FP);
    expect(result.cacheKey).toBe(grid.cacheKey);
    expect(result.solver.version).toBe('3.5.0');
  });

  it('falls back to GET /dx OpenDX when snapshot omits numeric grid values and preserves provenance metadata', async () => {
    const grid = makeGrid();
    const bareGrid = { ...grid, values: [] };
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      if (init?.method === 'POST') {
        return jsonRes({ jobId: 'j-dx', status: 'succeeded', cacheKey: grid.cacheKey, cacheHit: false, job: makeSnapshot('j-dx', 'succeeded', bareGrid) });
      }
      if (url.endsWith('/values.f32')) return textRes('no binary endpoint', 404, 'Not Found');
      if (url.endsWith('/dx')) return textRes(tinyDxText());
      throw new Error('unexpected GET ' + url);
    }));
    const client = new ElectrostaticsClient('http://127.0.0.1:8795');
    const result = await client.runCalculation(requestBody());
    expect(urls.some((u) => u.endsWith('/v1/electrostatics/jobs/j-dx/dx'))).toBe(true);
    expect(result.units).toBe('kT/e');
    expect(Array.from(result.values)).toEqual(grid.values);
    expect(result.structureFingerprint).toBe(FP);
    expect(result.cacheKey).toBe(grid.cacheKey);
    expect(result.solver.version).toBe('3.5.0');
  });
});

describe('ElectrostaticsClient cancellation, solver prerequisite and failure semantics', () => {
  it('cancelJob POSTs /cancel with a live (non-aborted) signal even when caller signal is already aborted', async () => {
    const seen: { url: string; signal?: AbortSignal | null }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      seen.push({ url: String(input), signal: init?.signal });
      return jsonRes(makeSnapshot('job-cancel', 'cancelled'));
    }));
    const client = new ElectrostaticsClient('http://127.0.0.1:8795');
    const ac = new AbortController();
    ac.abort();
    const snap = await client.cancelJob('job-cancel');
    expect(snap?.status).toBe('cancelled');
    expect(seen[0]!.url).toBe('http://127.0.0.1:8795/v1/electrostatics/jobs/job-cancel/cancel');
    expect(seen[0]!.signal?.aborted).toBe(false);
    // Also never throws when server /cancel fails.
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('server offline');
    }));
    await expect(client.cancelJob('job-cancel')).resolves.toBeNull();
  });

  it('aborts in-flight polling and NEVER resolves a late success arriving after Cancel/abort', async () => {
    const grid = makeGrid();
    const latePollResolvers: ((r: Response) => void)[] = [];
    let cancelCount = 0;
    const ac = new AbortController();

    vi.stubGlobal('fetch', vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/cancel')) {
        cancelCount++;
        return jsonRes(makeSnapshot('late-job', 'cancelled'));
      }
      if (init?.method === 'POST') {
        return jsonRes({ jobId: 'late-job', status: 'queued', cacheKey: 'ck', cacheHit: false }, 202);
      }
      // Deliberately IGNORE init.signal in this mock to simulate a late server response arriving after abort.
      return new Promise<Response>((resolve) => {
        latePollResolvers.push(resolve);
      });
    }));

    const client = new ElectrostaticsClient('http://127.0.0.1:8795');
    let resolvedGrid: ElectrostaticGridV1 | undefined;
    const runPromise = client.runCalculation(requestBody(), { signal: ac.signal, pollIntervalMs: 10 }).then((g) => {
      resolvedGrid = g;
      return g;
    });
    const rejection = expect(runPromise).rejects.toSatisfy((e: unknown) => isAbortError(e));

    // Wait until first poll GET is in flight.
    await vi.waitFor(() => expect(latePollResolvers.length).toBe(1));
    await client.cancelJob('late-job');
    ac.abort();
    // Deliver a late `succeeded` snapshot AFTER abort.
    latePollResolvers[0]!(jsonRes(makeSnapshot('late-job', 'succeeded', grid)));
    await rejection;
    expect(resolvedGrid).toBeUndefined();
    expect(cancelCount).toBe(1);
  });

  it('default sleeper aborts promptly during a long poll interval without waiting for timeout', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_input: any, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonRes({ jobId: 'slow-sleep', status: 'queued', cacheKey: 'ck', cacheHit: false }, 202);
      return jsonRes(makeSnapshot('slow-sleep', 'queued'));
    }));
    const client = new ElectrostaticsClient('http://127.0.0.1:8795');
    const ac = new AbortController();
    const t0 = performance.now();
    const p = client.runCalculation(requestBody(), { signal: ac.signal, pollIntervalMs: 60_000 });
    setTimeout(() => ac.abort(), 25);
    await expect(p).rejects.toSatisfy((e: unknown) => isAbortError(e));
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it('rejects server status=cancelled as AbortError', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_input: any, init?: RequestInit) => {
      if (init?.method === 'POST') return jsonRes({ jobId: 'jc', status: 'queued', cacheKey: 'ck', cacheHit: false }, 202);
      return jsonRes(makeSnapshot('jc', 'cancelled'));
    }));
    const client = new ElectrostaticsClient('http://127.0.0.1:8795');
    await expect(client.runCalculation(requestBody(), { sleep: async () => {} })).rejects.toSatisfy((e: unknown) => isAbortError(e));
  });

  it('surfaces 503 solver_unavailable as SolverUnavailableError with code, missing and reasons preserved', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_input: any, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return jsonRes({
          error: 'solver_unavailable',
          code: 'solver_unavailable',
          available: false,
          missing: ['apbs', 'pdb2pqr'],
          reasons: ['APBS binary not found in conda env', 'pdb2pqr module missing'],
          message: 'Electrostatic solver prerequisites are missing',
          prerequisite: 'services/electrostatics/README.md',
        }, 503);
      }
      return jsonRes({ available: true });
    }));
    const client = new ElectrostaticsClient('http://127.0.0.1:8795');
    let caught: unknown;
    try {
      await client.runCalculation(requestBody());
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SolverUnavailableError);
    expect(caught).toBeInstanceOf(ElectrostaticClientError);
    expect((caught as SolverUnavailableError).code).toBe('solver_unavailable');
    expect((caught as SolverUnavailableError).available).toBe(false);
    expect((caught as SolverUnavailableError).missing).toEqual(['apbs', 'pdb2pqr']);
    expect((caught as SolverUnavailableError).reasons[0]).toContain('APBS');
  });

  it('handles non-JSON 502 HTML cleanly, network errors as network_error, and failed job {code,message} as ElectrostaticJobError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => textRes('<html>Bad Gateway</html>', 502, 'Bad Gateway')));
    const client = new ElectrostaticsClient('http://127.0.0.1:8795');
    await expect(client.submitJob(requestBody())).rejects.toMatchObject({ code: 'http_502' });

    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('fetch failed: ECONNREFUSED');
    }));
    await expect(client.getCapabilities()).rejects.toMatchObject({ code: 'network_error' });
    await expect(client.submitJob(requestBody())).rejects.toMatchObject({ code: 'network_error' });

    vi.stubGlobal('fetch', vi.fn(async (_input: any, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return jsonRes({ jobId: 'jfail', status: 'failed', cacheKey: 'ck', cacheHit: false }, 202);
      }
      return jsonRes(
        makeSnapshot('jfail', 'failed', null, {
          error: { code: 'unsupported_residue', message: 'PDB2PQR failed on non-standard residue MSE', stage: 'prep' },
        }),
      );
    }));
    let failedErr: unknown;
    try {
      await client.runCalculation(requestBody(), { sleep: async () => {} });
    } catch (e) {
      failedErr = e;
    }
    expect(failedErr).toBeInstanceOf(ElectrostaticJobError);
    expect((failedErr as ElectrostaticJobError).code).toBe('unsupported_residue');
    expect((failedErr as Error).message).toContain('unsupported_residue');
    expect((failedErr as Error).message).toContain('MSE');
  });
});

// Keep parseDxGrid import exercised directly too for OpenDX unit parity.
it('parseDxGrid returns kT/e thermal potential label for e/kT alias header', () => {
  const g = parseDxGrid(tinyDxText().replace('"kT/e"', '"e/kT"').concat('\nattribute "units" string "e/kT"\n'), {
    structureFingerprint: FP,
    lengthUnits: 'angstrom',
    solverVersion: '3.5.0',
  });
  expect(g.units).toBe('kT/e');
});
