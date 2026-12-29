/**
 * Typed client for the MolStudio electrostatics service (FastAPI PDB2PQR + APBS)
 * with cancellable high-level job orchestration (issue #22 PR-E4b).
 *
 * Guarantees:
 * - Caller `AbortSignal` is attached to EVERY fetch and EVERY poll sleep.
 * - Never resolves a result after abort/cancel or for a stale structure:
 *   checks `signal.aborted` after submit, after each poll, and immediately
 *   before returning; validates `validateElectrostaticGrid(grid, fingerprint)`.
 * - 503 / `solver_unavailable` throws `SolverUnavailableError` carrying
 *   `missing`, `reasons` and prerequisite pointer — NEVER a fabricated grid.
 * - Cancel is caller-orchestrated via `cancelJob(jobId)` (uses a fresh short-lived
 *   non-aborted fetch signal so `/cancel` still reaches the server after the
 *   caller aborts its polling signal).
 */
import {
  ElectrostaticGridError,
  parseDxGrid,
  validateElectrostaticGrid,
  type ElectrostaticCapabilities,
  type ElectrostaticGridV1,
  type ElectrostaticJobRequestBody,
  type ElectrostaticJobSnapshot,
  type ElectrostaticSubmitResponse,
} from '@/domain/electrostatics';

export class ElectrostaticClientError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = 'ElectrostaticClientError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export class SolverUnavailableError extends ElectrostaticClientError {
  readonly available = false;
  readonly missing: string[];
  readonly reasons: string[];
  readonly prerequisite?: string;

  constructor(
    message: string,
    details: { missing?: string[]; reasons?: string[]; prerequisite?: string; status?: number } = {},
  ) {
    super('solver_unavailable', message, details.status);
    this.name = 'SolverUnavailableError';
    this.missing = Array.isArray(details.missing) ? details.missing.filter((x) => typeof x === 'string') : [];
    this.reasons = Array.isArray(details.reasons)
      ? details.reasons.filter((x) => typeof x === 'string')
      : [];
    if (!this.reasons.length && message) this.reasons.push(message);
    this.prerequisite = details.prerequisite;
  }
}

export class ElectrostaticJobError extends ElectrostaticClientError {
  readonly jobId: string;

  constructor(code: string, message: string, jobId: string) {
    super(code, message);
    this.name = 'ElectrostaticJobError';
    this.jobId = jobId;
  }
}

export function createAbortError(): Error {
  const err = new Error('Electrostatics calculation cancelled');
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { name?: unknown }).name === 'AbortError';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError();
}

export function normalizeSolverBaseUrl(baseUrl: string): string {
  const trimmed = (baseUrl ?? '').trim();
  if (!trimmed) throw new ElectrostaticClientError('invalid_base_url', 'Solver URL is required');
  return trimmed.replace(/\/+$/, '');
}

export interface ElectrostaticClientOptions {
  baseUrl: string;
  token?: string;
  fetchImpl?: typeof fetch;
}

export interface ElectrostaticProgressEvent {
  phase: 'submitted' | 'polling' | 'cached';
  jobId: string;
  status: ElectrostaticJobSnapshot['status'];
  stage?: string | null;
  cacheHit?: boolean;
  message?: string;
}

export interface RunCalculationOptions {
  signal?: AbortSignal;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  onProgress?: (event: ElectrostaticProgressEvent) => void;
  onSubmitted?: (info: { jobId: string; cacheKey: string; cacheHit: boolean }) => void;
  /** Injectable sleeper for fast deterministic unit tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(createAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function hasNumericValues(grid: ElectrostaticJobSnapshot['grid']): grid is ElectrostaticGridV1 {
  if (!grid || typeof grid !== 'object') return false;
  const values = grid.values;
  return (Array.isArray(values) || ArrayBuffer.isView(values)) && (values as ArrayLike<number>).length > 0;
}

export class ElectrostaticsClient {
  readonly baseUrl: string;
  readonly token?: string;
  private readonly fetchImpl?: typeof fetch;

  constructor(baseUrlOrOptions: string | ElectrostaticClientOptions, token?: string) {
    if (typeof baseUrlOrOptions === 'string') {
      this.baseUrl = normalizeSolverBaseUrl(baseUrlOrOptions);
      this.token = token;
    } else {
      this.baseUrl = normalizeSolverBaseUrl(baseUrlOrOptions.baseUrl);
      this.token = baseUrlOrOptions.token;
      this.fetchImpl = baseUrlOrOptions.fetchImpl;
    }
  }

  private doFetch(input: string, init?: RequestInit): Promise<Response> {
    const impl = this.fetchImpl ?? globalThis.fetch;
    if (!impl) return Promise.reject(new ElectrostaticClientError('network_error', 'Fetch API is unavailable'));
    try {
      return impl(input, init);
    } catch (err) {
      return Promise.reject(err);
    }
  }

  private headers(jsonBody = false, accept = 'application/json'): Record<string, string> {
    const h: Record<string, string> = { Accept: accept };
    if (jsonBody) h['Content-Type'] = 'application/json';
    if (this.token && this.token.trim()) h.Authorization = `Bearer ${this.token.trim()}`;
    return h;
  }

  private async networkGet(path: string, signal?: AbortSignal, accept?: string): Promise<Response> {
    throwIfAborted(signal);
    try {
      const res = await this.doFetch(`${this.baseUrl}${path}`, {
        method: 'GET',
        headers: this.headers(false, accept),
        signal,
      });
      throwIfAborted(signal);
      return res;
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw createAbortError();
      throw new ElectrostaticClientError(
        'network_error',
        `Solver unreachable at ${this.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async parseErrorResponse(res: Response): Promise<Error> {
    let raw = '';
    try {
      raw = await res.text();
    } catch {
      raw = '';
    }
    let data: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>;
    } catch {
      data = null;
    }
    const code =
      (typeof data?.code === 'string' && data.code) ||
      (typeof data?.error === 'string' && data.error) ||
      (data?.error && typeof data.error === 'object' && typeof (data.error as { code?: unknown }).code === 'string'
        ? ((data.error as { code: string }).code)
        : '') ||
      (res.status === 503 ? 'solver_unavailable' : `http_${res.status}`);

    const msgFromData =
      (typeof data?.message === 'string' && data.message) ||
      (typeof data?.detail === 'string' && data.detail) ||
      (data?.error && typeof data.error === 'object' && typeof (data.error as { message?: unknown }).message === 'string'
        ? (data.error as { message: string }).message
        : '') ||
      '';

    if (res.status === 503 || code === 'solver_unavailable' || data?.available === false) {
      const reasons = Array.isArray(data?.reasons) ? (data.reasons as string[]) : [];
      const message = msgFromData || reasons[0] || `Electrostatics solver unavailable (HTTP ${res.status})`;
      return new SolverUnavailableError(message, {
        missing: Array.isArray(data?.missing) ? (data.missing as string[]) : [],
        reasons: reasons.length ? reasons : [message],
        prerequisite: typeof data?.prerequisite === 'string' ? data.prerequisite : undefined,
        status: res.status,
      });
    }

    const message =
      msgFromData ||
      (typeof data?.error === 'string' && code !== data.error ? data.error : '') ||
      (res.statusText ? `HTTP ${res.status} ${res.statusText}` : `HTTP ${res.status}`);
    return new ElectrostaticClientError(code, message, res.status);
  }

  async getCapabilities(signal?: AbortSignal): Promise<ElectrostaticCapabilities> {
    const res = await this.networkGet('/capabilities', signal);
    if (!res.ok) throw await this.parseErrorResponse(res);
    let data: unknown;
    try {
      data = await res.json();
    } catch {
      throw new ElectrostaticClientError('invalid_response', 'Solver /capabilities did not return valid JSON', res.status);
    }
    throwIfAborted(signal);
    if (!data || typeof data !== 'object' || typeof (data as { available?: unknown }).available !== 'boolean') {
      throw new ElectrostaticClientError('invalid_response', 'Solver /capabilities response lacks boolean `available`');
    }
    const caps = data as ElectrostaticCapabilities;
    return {
      ...caps,
      missing: Array.isArray(caps.missing) ? caps.missing : [],
      reasons: Array.isArray(caps.reasons) ? caps.reasons : [],
      versions: caps.versions && typeof caps.versions === 'object' ? caps.versions : { apbs: null, pdb2pqr: null },
    };
  }

  async submitJob(
    body: ElectrostaticJobRequestBody,
    signal?: AbortSignal,
  ): Promise<ElectrostaticSubmitResponse> {
    throwIfAborted(signal);
    let res: Response;
    try {
      res = await this.doFetch(`${this.baseUrl}/v1/electrostatics/jobs`, {
        method: 'POST',
        headers: this.headers(true),
        body: JSON.stringify({ format: 'pdb', ...body }),
        signal,
      });
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw createAbortError();
      throw new ElectrostaticClientError(
        'network_error',
        `Could not submit electrostatics job to ${this.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    throwIfAborted(signal);
    if (!res.ok) throw await this.parseErrorResponse(res);
    let data: ElectrostaticSubmitResponse;
    try {
      data = (await res.json()) as ElectrostaticSubmitResponse;
    } catch {
      throw new ElectrostaticClientError('invalid_response', 'Submit response was not valid JSON', res.status);
    }
    throwIfAborted(signal);
    if (!data || typeof data.jobId !== 'string' || !data.jobId) {
      throw new ElectrostaticClientError('invalid_response', 'Submit response lacked jobId');
    }
    return data;
  }

  async getJob(jobId: string, signal?: AbortSignal): Promise<ElectrostaticJobSnapshot> {
    const res = await this.networkGet(`/v1/electrostatics/jobs/${encodeURIComponent(jobId)}`, signal);
    if (!res.ok) throw await this.parseErrorResponse(res);
    let data: ElectrostaticJobSnapshot;
    try {
      data = (await res.json()) as ElectrostaticJobSnapshot;
    } catch {
      throw new ElectrostaticClientError('invalid_response', 'Job status response was not valid JSON', res.status);
    }
    throwIfAborted(signal);
    if (!data || typeof data.status !== 'string') {
      throw new ElectrostaticClientError('invalid_response', 'Job status response lacked status');
    }
    return data;
  }

  /**
   * Request server-side cancellation. Deliberately uses its own short timeout
   * signal (NOT the caller's already-aborted signal) and never throws.
   */
  async cancelJob(jobId: string): Promise<ElectrostaticJobSnapshot | null> {
    if (!jobId) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await this.doFetch(`${this.baseUrl}/v1/electrostatics/jobs/${encodeURIComponent(jobId)}/cancel`, {
        method: 'POST',
        headers: this.headers(false),
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return (await res.json()) as ElectrostaticJobSnapshot;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async fetchJobDx(jobId: string, signal?: AbortSignal): Promise<string> {
    const res = await this.networkGet(`/v1/electrostatics/jobs/${encodeURIComponent(jobId)}/dx`, signal, 'text/plain');
    if (!res.ok) throw await this.parseErrorResponse(res);
    const text = await res.text();
    throwIfAborted(signal);
    return text;
  }

  /** Fetch raw little-endian Float32 potential values without JSON array overhead. */
  async fetchJobValuesF32(jobId: string, signal?: AbortSignal): Promise<Float32Array> {
    const res = await this.networkGet(
      `/v1/electrostatics/jobs/${encodeURIComponent(jobId)}/values.f32`,
      signal,
      'application/octet-stream',
    );
    if (!res.ok) throw await this.parseErrorResponse(res);
    const buf = await res.arrayBuffer();
    throwIfAborted(signal);
    if (buf.byteLength === 0 || buf.byteLength % 4 !== 0) {
      throw new ElectrostaticClientError(
        'invalid_response',
        `values.f32 byte length ${buf.byteLength} is not a positive multiple of 4`,
        res.status,
      );
    }
    return new Float32Array(buf);
  }

  async runCalculation(
    request: ElectrostaticJobRequestBody,
    options: RunCalculationOptions = {},
  ): Promise<ElectrostaticGridV1> {
    return runCalculation(this, request, options);
  }
}

function snapshotJobError(snapshot: ElectrostaticJobSnapshot): Error {
  if (snapshot.status === 'cancelled') return createAbortError();
  const code = snapshot.error?.code || 'job_failed';
  const message = snapshot.error?.message || `Electrostatics job failed (${snapshot.jobId})`;
  return new ElectrostaticJobError(code, `[${code}] ${message}`, snapshot.jobId);
}

async function resolveSucceededGrid(
  client: ElectrostaticsClient,
  snap: ElectrostaticJobSnapshot,
  expectedFingerprint: string | undefined,
  signal?: AbortSignal,
): Promise<ElectrostaticGridV1> {
  if (expectedFingerprint && snap.structureFingerprint && snap.structureFingerprint !== expectedFingerprint) {
    throw new ElectrostaticGridError(
      'FINGERPRINT_MISMATCH',
      `Job structureFingerprint '${snap.structureFingerprint}' does not match expected '${expectedFingerprint}'`,
    );
  }
  throwIfAborted(signal);

  if (hasNumericValues(snap.grid)) {
    const grid = validateElectrostaticGrid(snap.grid, expectedFingerprint);
    throwIfAborted(signal);
    return grid;
  }

  // Preferred binary path: snapshot carries metadata without `values`.
  if (snap.grid) {
    try {
      const values = await client.fetchJobValuesF32(snap.jobId, signal);
      throwIfAborted(signal);
      const candidate = { ...snap.grid, values };
      return validateElectrostaticGrid(candidate, expectedFingerprint);
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) throw createAbortError();
      // Fall through to OpenDX text fallback.
    }
  }

  // Fallback path: fetch OpenDX text.
  const dxText = await client.fetchJobDx(snap.jobId, signal);
  throwIfAborted(signal);
  const version = typeof snap.grid?.solver?.version === 'string' ? snap.grid.solver.version : 'unknown';
  const grid = parseDxGrid(dxText, {
    lengthUnits: 'angstrom',
    structureFingerprint: snap.structureFingerprint || expectedFingerprint,
    prepParams: snap.prepParams,
    solverVersion: version,
    solverParameters: snap.solverParameters,
    cacheKey: snap.cacheKey || undefined,
    createdAt: snap.finishedAt || snap.createdAt || undefined,
    provenance: snap.grid?.provenance,
  });
  const validated = validateElectrostaticGrid(grid, expectedFingerprint);
  throwIfAborted(signal);
  return validated;
}

/**
 * Submit (or reuse cached job) -> poll until terminal -> validate grid.
 * Cancellable via `options.signal`; never resolves a late/aborted result.
 */
export async function runCalculation(
  client: ElectrostaticsClient,
  request: ElectrostaticJobRequestBody,
  options: RunCalculationOptions = {},
): Promise<ElectrostaticGridV1> {
  const signal = options.signal;
  const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? 600);
  const maxWaitMs = Math.max(1000, options.maxWaitMs ?? 15 * 60 * 1000);
  const sleep = options.sleep ?? defaultSleep;
  const expectedFingerprint = request.structureFingerprint || undefined;

  throwIfAborted(signal);
  const submit = await client.submitJob(request, signal);
  throwIfAborted(signal);

  options.onSubmitted?.({ jobId: submit.jobId, cacheKey: submit.cacheKey, cacheHit: !!submit.cacheHit });
  options.onProgress?.({
    phase: submit.cacheHit ? 'cached' : 'submitted',
    jobId: submit.jobId,
    status: submit.status,
    stage: submit.job?.stage ?? null,
    cacheHit: !!submit.cacheHit,
    message: submit.cacheHit ? 'Reusing cached potential grid from server' : `Job submitted (${submit.jobId.slice(0, 8)})`,
  });

  const startedAt = Date.now();
  let first = true;

  for (;;) {
    throwIfAborted(signal);
    let snapshot: ElectrostaticJobSnapshot | null = null;

    // cacheHit: true (200) or an already-completed inline job snapshot needs zero polls.
    if (first && submit.job) {
      const inlineDone =
        (submit.cacheHit && submit.job.status === 'succeeded') || submit.status === 'succeeded';
      if (inlineDone) snapshot = submit.job;
    }
    first = false;

    if (!snapshot) {
      snapshot = await client.getJob(submit.jobId, signal);
      throwIfAborted(signal);
    }

    if (snapshot.status === 'succeeded') {
      // Re-check abort immediately before resolving so a completed-after-abort job never applies.
      throwIfAborted(signal);
      return await resolveSucceededGrid(client, snapshot, expectedFingerprint, signal);
    }
    if (snapshot.status === 'failed' || snapshot.status === 'cancelled') {
      throw snapshotJobError(snapshot);
    }

    options.onProgress?.({
      phase: 'polling',
      jobId: submit.jobId,
      status: snapshot.status,
      stage: snapshot.stage,
      message: snapshot.stage ? `Job ${snapshot.status} (${snapshot.stage})` : `Job ${snapshot.status}`,
    });

    if (Date.now() - startedAt > maxWaitMs) {
      throw new ElectrostaticClientError('timeout', `Electrostatics job timed out after ${Math.round(maxWaitMs / 1000)}s`);
    }
    await sleep(pollIntervalMs, signal);
    throwIfAborted(signal);
  }
}
