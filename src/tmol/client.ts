/**
 * HTTP client for a MolBridge-compatible TMol backend.
 *
 * The `fetch` implementation is injected (constructor option, or
 * `setTmolFetch()` for the app default), so unit tests drive the whole job
 * lifecycle without a network. Nothing here fabricates results: when no
 * backend is configured the caller must not construct a client at all.
 */

import { binding } from './workspace';
import { digestsMatch, sha256Hex } from './sha256';
import type {
  TmolArtifact,
  TmolCapabilities,
  TmolInspectReport,
  TmolJobOutcome,
  TmolJobResult,
  TmolJobState,
  TmolJobStatus,
  TmolResiduePair,
  TmolResidueScore,
  TmolScoreTerm,
  TmolStructureRef,
  TmolTask,
} from './types';

export interface TmolRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

/** The subset of `Response` this client needs; the global `fetch` satisfies it. */
export interface TmolResponseLike {
  ok: boolean;
  status: number;
  statusText?: string;
  text(): Promise<string>;
  arrayBuffer?(): Promise<ArrayBuffer>;
  headers?: { get(name: string): string | null };
}

export type TmolFetch = (url: string, init?: TmolRequestInit) => Promise<TmolResponseLike>;

export class TmolError extends Error {}

export class TmolHttpError extends TmolError {
  readonly status: number;
  /** Decoded error body, when the backend sent one. */
  readonly body: unknown;
  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = 'TmolHttpError';
    this.status = status;
    this.body = body ?? null;
  }
}

/** Pre-flight `POST /v1/inspect` refused the structure. */
export class TmolBlockedError extends TmolError {
  readonly blockers: string[];
  readonly warnings: string[];
  constructor(blockers: string[], warnings: string[] = []) {
    super(
      blockers.length > 0
        ? `The backend refused this structure: ${blockers.join(' ')}`
        : 'The backend refused this structure.',
    );
    this.name = 'TmolBlockedError';
    this.blockers = blockers;
    this.warnings = warnings;
  }
}

export class TmolJobError extends TmolError {
  readonly state: TmolJobState;
  constructor(message: string, state: TmolJobState) {
    super(message);
    this.name = 'TmolJobError';
    this.state = state;
  }
}

export class TmolCancelledError extends TmolError {
  constructor(message = 'The TMol job was cancelled.') {
    super(message);
    this.name = 'TmolCancelledError';
  }
}

/**
 * The backend refused a NEW workspace Score because the shared selection moved
 * past the revision the view confirmed. Nothing was submitted, and nothing is
 * retried here: the caller decides whether to share the newer selection and
 * score again.
 */
export class TmolStaleRevisionError extends TmolError {
  readonly requestId: string;
  readonly submittedRevision: number;
  readonly currentRevision: number | null;
  constructor(requestId: string, submittedRevision: number, currentRevision: number | null) {
    super(
      `The shared selection changed before this Score was submitted (the view shared revision ` +
        `${submittedRevision}, the workspace is at ${currentRevision ?? 'a newer revision'}). ` +
        `Nothing was submitted; re-run the Score to record the selection you mean.`,
    );
    this.name = 'TmolStaleRevisionError';
    this.requestId = requestId;
    this.submittedRevision = submittedRevision;
    this.currentRevision = currentRevision;
  }
}

/**
 * A cancelled submit could not be proven to have left the backend idle: the
 * retry that would reveal (or create) the job failed, or the job was found and
 * could not be cancelled. This is deliberately not a `TmolCancelledError`,
 * because the job may still be running and the caller has to be able to see
 * which request it belongs to.
 */
export class TmolUncertainSubmitError extends TmolError {
  readonly requestId: string;
  readonly jobId: string | null;
  constructor(requestId: string, jobId: string | null, cause?: unknown) {
    super(
      `The Score request ${requestId} was interrupted and could not be confirmed cancelled` +
        `${jobId ? ` (job ${jobId})` : ''}; a job for it may still be running on the backend. ` +
        `Check the backend and cancel it before running another Score.`,
      { cause },
    );
    this.name = 'TmolUncertainSubmitError';
    this.requestId = requestId;
    this.jobId = jobId;
  }
}

/**
 * The caller stopped waiting for a job, but the backend did not confirm the
 * cancellation. The job may still be running, so callers must never report it
 * as stopped on the strength of a failed `/cancel` request.
 */
export class TmolCancelUnconfirmedError extends TmolError {
  readonly jobId: string;
  readonly reason: string;
  constructor(jobId: string, reason: string) {
    super(
      `The TMol job was abandoned here, but the backend did not confirm the cancellation (${reason}); it may still be running.`,
    );
    this.name = 'TmolCancelUnconfirmedError';
    this.jobId = jobId;
    this.reason = reason;
  }
}

/** Downloaded bytes did not hash to the digest the backend reported. */
export class TmolIntegrityError extends TmolError {
  readonly expected: string;
  readonly actual: string;
  constructor(name: string, expected: string, actual: string) {
    super(
      `Artifact '${name}' failed its SHA-256 check (expected ${expected}, got ${actual}); the scene was left unchanged.`,
    );
    this.name = 'TmolIntegrityError';
    this.expected = expected;
    this.actual = actual;
  }
}

export interface TmolClientOptions {
  /** Base URL of the backend, e.g. `http://127.0.0.1:8000`. */
  baseUrl: string;
  fetch?: TmolFetch;
  /** Per-request timeout in ms (0 disables it). */
  timeoutMs?: number;
  /** Extra headers sent with every request (auth, tenant, …). */
  headers?: Record<string, string>;
}

export interface TmolExecuteOptions {
  signal?: AbortSignal;
  onProgress?: (status: TmolJobStatus) => void;
  /** Called once the backend accepted the task and assigned a job id. */
  onJobId?: (jobId: string) => void;
  idempotencyKey?: string;
  /** Long-poll window passed as `?wait_s=` (default 2 s). */
  waitSeconds?: number;
  /** Safety net for a backend that never reaches a terminal state. */
  maxPollMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_POLL_MS = 20 * 60_000;

let defaultFetch: TmolFetch | null = null;

/** Overrides the fetch used by clients that do not inject their own (tests). */
export function setTmolFetch(fetchImpl: TmolFetch | null): void {
  defaultFetch = fetchImpl;
}

export function getTmolFetch(): TmolFetch | null {
  return defaultFetch ?? (typeof globalThis.fetch === 'function' ? (globalThis.fetch.bind(globalThis) as unknown as TmolFetch) : null);
}

function joinUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${base}${suffix}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function pickString(source: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/**
 * Identifier fields (residue numbers, chain ids) arrive as JSON numbers from
 * backends that model them as integers, so a number is read as its decimal
 * text instead of being dropped.
 */
function pickIdentifier(source: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return null;
}

function pickNumber(source: Record<string, unknown>, keys: string[]): number | null {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  }
  return null;
}

function pickStringArray(source: Record<string, unknown>, keys: string[]): string[] {
  for (const key of keys) {
    const value = source[key];
    if (Array.isArray(value)) {
      return value.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '');
    }
  }
  return [];
}

function pickArray(source: Record<string, unknown>, keys: string[]): unknown[] {
  for (const key of keys) {
    const value = source[key];
    if (Array.isArray(value)) return value;
  }
  return [];
}

function errorMessageFrom(body: unknown, fallback: string): string {
  const record = asRecord(body);
  const message = pickString(record, ['detail', 'error', 'message', 'title']);
  return message ?? fallback;
}

/**
 * Reads the current revision out of a `409 {"detail": "stale_revision"}`
 * reply. Any other 409 is a different conflict and stays an HTTP error.
 */
function staleRevisionFrom(error: unknown): { current: number | null } | null {
  if (!(error instanceof TmolHttpError) || error.status !== 409) return null;
  const record = asRecord(error.body);
  const detail = pickString(record, ['detail']);
  if (!detail || detail.toLowerCase() !== 'stale_revision') return null;
  return { current: pickNumber(record, ['revision']) };
}

function jobIdFrom(body: unknown): string {
  if (typeof body === 'string' && body.trim()) return body.trim();
  const record = asRecord(body);
  const inner = isRecord(record.job) ? record.job : record;
  const jobId = pickString(inner, ['job_id', 'id', 'jobId']);
  if (!jobId) throw new TmolError('The TMol backend accepted the task but returned no job id.');
  return jobId;
}

function parseResidueRef(value: unknown): { chain: string; resi: string; resn: string } | null {
  const record = asRecord(value);
  const resi = pickIdentifier(record, ['resi', 'res_seq', 'resSeq', 'resid', 'residue_number', 'seq']);
  const chain = pickIdentifier(record, ['chain', 'chain_id', 'chainId', 'asym', 'auth_asym_id']) ?? '';
  const resn = pickString(record, ['resn', 'resname', 'res_name', 'residue_name']) ?? '';
  if (resi === null) return null;
  return { chain, resi, resn: resn.toUpperCase() };
}

function parseResult(value: unknown): TmolJobResult {
  const record = asRecord(value);
  const terms: TmolScoreTerm[] = [];
  for (const entry of pickArray(record, ['terms', 'weighted_terms', 'score_terms'])) {
    const term = asRecord(entry);
    const name = pickString(term, ['name', 'term', 'key']);
    const value2 = pickNumber(term, ['value', 'score', 'energy', 'weighted']);
    if (!name || value2 === null) continue;
    terms.push({ name, value: value2, weight: pickNumber(term, ['weight', 'w']) });
  }

  const residues: TmolResidueScore[] = [];
  for (const entry of pickArray(record, ['residues', 'per_residue', 'residue_scores', 'decomposition'])) {
    const ref = parseResidueRef(entry);
    if (!ref) continue;
    const score = pickNumber(asRecord(entry), ['score', 'total', 'value', 'energy']);
    if (score === null) continue;
    residues.push({ ...ref, score });
  }

  const pairs: TmolResiduePair[] = [];
  for (const entry of pickArray(record, ['pairs', 'residue_pairs', 'top_pairs'])) {
    const record2 = asRecord(entry);
    const a = parseResidueRef(record2.a ?? record2.residue_a ?? record2.first ?? record2.i);
    const b = parseResidueRef(record2.b ?? record2.residue_b ?? record2.second ?? record2.j);
    const score = pickNumber(record2, ['score', 'value', 'energy']);
    if (!a || !b || score === null) continue;
    pairs.push({ a, b, score });
  }

  const artifacts: TmolArtifact[] = [];
  for (const entry of pickArray(record, ['artifacts', 'files', 'outputs'])) {
    const artifact = asRecord(entry);
    const name = pickString(artifact, ['name', 'file', 'filename', 'path']);
    const sha256 = pickString(artifact, ['sha256', 'sha_256', 'digest', 'checksum']);
    if (!name || !sha256) continue;
    const size = pickNumber(artifact, ['size', 'bytes', 'size_bytes']);
    artifacts.push({ name, sha256, ...(size !== null ? { size } : {}) });
  }

  return {
    ...(typeof record.input_sha256 === 'string' ? { inputSha256: record.input_sha256 } : {}),
    totalScore: pickNumber(record, ['total_score', 'total', 'score', 'energy']),
    scoreFunction: pickString(record, ['score_function', 'scorefunction', 'sf', 'function']) ?? 'beta2016',
    terms,
    residues,
    pairs,
    artifacts,
  };
}

const JOB_STATES: readonly TmolJobState[] = ['queued', 'running', 'succeeded', 'failed', 'cancelled'];

function parseState(value: unknown): TmolJobState {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if ((JOB_STATES as readonly string[]).includes(raw)) return raw as TmolJobState;
  if (raw === 'done' || raw === 'complete' || raw === 'completed' || raw === 'success') return 'succeeded';
  if (raw === 'error' || raw === 'failure') return 'failed';
  if (raw === 'canceled' || raw === 'aborted') return 'cancelled';
  if (raw === 'pending' || raw === 'submitted') return 'queued';
  if (raw === 'in_progress' || raw === 'active') return 'running';
  return 'queued';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function parseJobStatus(jobId: string, body: unknown): TmolJobStatus {
  const record = asRecord(body);
  // A backend may answer flat (`{status, result}`) or wrapped (`{job: {...}}`).
  const inner = isRecord(record.job) ? record.job : record;
  const id = pickString(inner, ['job_id', 'id', 'jobId']) ?? jobId;
  const rawProgress = pickNumber(inner, ['progress', 'fraction', 'percent', 'completion']);
  const progress =
    rawProgress === null ? null : rawProgress > 1 ? Math.min(1, rawProgress / 100) : Math.max(0, rawProgress);
  const rawResult = inner.result ?? inner.output ?? inner.outputs ?? inner.data;
  const result = isRecord(rawResult) ? parseResult(rawResult) : null;
  return {
    jobId: id,
    state: parseState(inner.state ?? inner.status ?? record.state ?? record.status),
    progress,
    message: pickString(inner, ['message', 'detail', 'stage', 'info']),
    error: pickString(inner, ['error', 'failure', 'reason']),
    result,
  };
}

export function parseInspect(body: unknown): TmolInspectReport {
  const record = asRecord(body);
  const blockers = pickStringArray(record, ['blockers', 'blocking', 'errors', 'failures']);
  const warnings = pickStringArray(record, ['warnings', 'notes', 'hints']);
  const okFlag = record.ok ?? record.valid ?? record.ready;
  const ok = typeof okFlag === 'boolean' ? okFlag : blockers.length === 0;
  return {
    ok,
    blockers,
    warnings,
    atomCount: pickNumber(record, ['atom_count', 'atoms', 'n_atoms']) ?? 0,
    residueCount: pickNumber(record, ['residue_count', 'residues', 'n_residues']) ?? 0,
    chains: pickStringArray(record, ['chains', 'chain_ids']),
  };
}

export function parseCapabilities(body: unknown): TmolCapabilities {
  const record = asRecord(body);
  return {
    ...(typeof record.protocol === 'string' ? { protocol: record.protocol } : {}),
    version: pickString(record, ['version', 'api_version', 'molbridge_version']) ?? 'unknown',
    operations: pickStringArray(record, ['operations', 'ops', 'supported_operations']),
    platform: pickString(record, ['platform', 'os', 'system']) ?? 'unknown',
    tmol_device: pickString(record, ['tmol_device', 'device', 'torch_device']) ?? 'unknown',
  };
}

function newIdempotencyKey(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') return cryptoObj.randomUUID();
  return `tmol-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export class TmolClient {
  readonly baseUrl: string;
  private readonly fetchImpl: TmolFetch;
  private readonly timeoutMs: number;
  private readonly extraHeaders: Record<string, string>;

  constructor(options: TmolClientOptions) {
    const baseUrl = options.baseUrl?.trim().replace(/\/+$/, '') ?? '';
    if (!baseUrl) throw new Error('A TMol backend URL is required.');
    const fetchImpl = options.fetch ?? getTmolFetch();
    if (!fetchImpl) {
      throw new Error('No fetch implementation is available for TMol requests.');
    }
    this.baseUrl = baseUrl;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.extraHeaders = options.headers ?? {};
  }

  /**
   * One HTTP round trip against the backend. Returns the decoded JSON body
   * (`null` for an empty body) and throws `TmolHttpError` on a non-2xx reply.
   */
  async request(
    path: string,
    method: 'GET' | 'POST' | 'DELETE' = 'GET',
    body?: unknown,
    idempotencyKey?: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) throw new TmolCancelledError();
    const url = joinUrl(this.baseUrl, path);
    const headers: Record<string, string> = { accept: 'application/json', ...this.extraHeaders };
    let payload: string | undefined;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;

    const controller = this.timeoutMs > 0 && typeof AbortController === 'function' ? new AbortController() : null;
    const timer =
      controller && this.timeoutMs > 0
        ? setTimeout(() => controller.abort(), this.timeoutMs)
        : null;
    const onAbort = () => controller?.abort();
    signal?.addEventListener('abort', onAbort);

    let response: TmolResponseLike;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        ...(payload !== undefined ? { body: payload } : {}),
        ...(controller ? { signal: controller.signal } : signal ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw new TmolCancelledError();
      const reason = error instanceof Error ? error.message : String(error);
      throw new TmolError(`TMol backend ${this.baseUrl} is unreachable: ${reason}`);
    } finally {
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }

    const text = await response.text();
    let decoded: unknown = null;
    if (text.trim()) {
      try {
        decoded = JSON.parse(text);
      } catch {
        decoded = text;
      }
    }

    if (!response.ok) {
      const status = response.status;
      const fallback = `TMol backend returned HTTP ${status}${response.statusText ? ` ${response.statusText}` : ''}.`;
      throw new TmolHttpError(errorMessageFrom(decoded, fallback), status, decoded);
    }
    return decoded;
  }

  async capabilities(): Promise<TmolCapabilities> {
    return parseCapabilities(await this.request('/v1/capabilities', 'GET'));
  }

  /** Pre-flight check; `ok === false` means the backend refuses `tmol.*` jobs. */
  async inspect(pdb: TmolStructureRef, signal?: AbortSignal): Promise<TmolInspectReport> {
    const body = await this.request('/v1/inspect', 'POST', { pdb }, undefined, signal);
    return parseInspect(body);
  }

  async submit(task: TmolTask, idempotencyKey?: string, signal?: AbortSignal): Promise<string> {
    const post = await this.prepare(task, idempotencyKey ?? newIdempotencyKey());
    return post(signal);
  }

  /**
   * Captures everything one submission needs before the first POST and returns
   * the sender for it. The sender repeats exactly that request, so a retry
   * after an ambiguous submit can neither flush the selection a second time
   * nor follow a binding that changed in the meantime.
   */
  private async prepare(
    task: TmolTask,
    key: string,
  ): Promise<(signal?: AbortSignal) => Promise<string>> {
    const bound = binding;
    if (!bound || task.operation !== 'tmol.score') {
      return async (signal) => jobIdFrom(await this.request('/v1/jobs', 'POST', task, key, signal));
    }
    if (bound.provider !== this.baseUrl || typeof task.pdb !== 'string' ||
        await sha256Hex(task.pdb) !== bound.sha) throw new Error('Workspace input or provider changed');
    // The revision the provider acknowledged for the selection this view holds.
    // It travels with the request so the backend can refuse a job that would
    // record a selection the viewer never shared.
    const revision = await bound.flush();
    if (typeof revision !== 'number' || !Number.isFinite(revision) || revision < 0) {
      throw new Error('The workspace did not confirm a selection revision for this Score.');
    }
    const url = `/v1/projects/${bound.project}/structures/${bound.sha}/score`;
    const body = { seed: task.seed, origin: bound.origin, request_id: key, revision };
    return async (signal) => {
      let payload: unknown;
      try {
        payload = await this.request(url, 'POST', body, undefined, signal);
      } catch (error) {
        const stale = staleRevisionFrom(error);
        if (stale) throw new TmolStaleRevisionError(key, revision, stale.current);
        throw error;
      }
      return jobIdFrom(payload);
    };
  }

  async status(jobId: string, waitSeconds = 2, signal?: AbortSignal): Promise<TmolJobStatus> {
    const wait = Math.max(0, Math.min(30, waitSeconds));
    const body = await this.request(`/v1/jobs/${encodeURIComponent(jobId)}?wait_s=${wait}`, 'GET', undefined, undefined, signal);
    return parseJobStatus(jobId, body);
  }

  async cancel(jobId: string): Promise<void> {
    try {
      await this.request(`/v1/jobs/${encodeURIComponent(jobId)}/cancel`, 'POST', {});
    } catch (error) {
      // A job that already finished cannot be cancelled; that is not a failure.
      if (error instanceof TmolHttpError && (error.status === 404 || error.status === 409)) return;
      throw error;
    }
  }

  /**
   * Cancels a job this client stopped waiting for. Resolves only when the
   * backend confirmed (or reports the job already gone); otherwise throws
   * `TmolCancelUnconfirmedError`, because the job may still be running and
   * saying otherwise would be a guess.
   */
  private async cancelOrReport(jobId: string): Promise<void> {
    try {
      await this.cancel(jobId);
    } catch (error) {
      throw new TmolCancelUnconfirmedError(
        jobId,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  /**
   * Downloads one artifact and verifies it against the digest the backend
   * reported. Throws `TmolIntegrityError` instead of returning unverifiable
   * bytes, so callers can never display an unverified structure.
   */
  async artifact(
    jobId: string,
    name: string,
    expectedSha256: string,
  ): Promise<{ text: string; sha256: string }> {
    const url = joinUrl(this.baseUrl, `/v1/jobs/${encodeURIComponent(jobId)}/artifacts/${encodeURIComponent(name)}`);
    let response: TmolResponseLike;
    try {
      response = await this.fetchImpl(url, { method: 'GET', headers: { ...this.extraHeaders } });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new TmolError(`Could not download artifact '${name}': ${reason}`);
    }
    if (!response.ok) {
      throw new TmolHttpError(
        `Could not download artifact '${name}' (HTTP ${response.status}).`,
        response.status,
      );
    }
    let bytes: Uint8Array;
    let text: string;
    if (typeof response.arrayBuffer === 'function') {
      const buffer = await response.arrayBuffer();
      bytes = new Uint8Array(buffer);
      text = new TextDecoder().decode(bytes);
    } else {
      text = await response.text();
      bytes = new TextEncoder().encode(text);
    }
    const digest = await sha256Hex(bytes);
    if (!digestsMatch(digest, expectedSha256)) {
      throw new TmolIntegrityError(name, expectedSha256, digest);
    }
    return { text, sha256: digest };
  }

  /**
   * Submits a task and guarantees that a cancelled call leaves no job running.
   *
   * A submit that is aborted may or may not have reached the backend. Posting
   * the same request again returns the job the backend already has — or creates
   * the one the first attempt never delivered — so the job can be cancelled
   * before the call reports the cancellation.
   */
  private async submitOrCancel(
    post: (signal?: AbortSignal) => Promise<string>,
    requestId: string,
    signal: AbortSignal | undefined,
    onJobId?: (jobId: string) => void,
  ): Promise<string> {
    if (signal?.aborted) throw new TmolCancelledError();
    let jobId: string;
    try {
      jobId = await post(signal);
    } catch (error) {
      if (!signal?.aborted) throw error;
      await this.stopAmbiguousSubmit(post, requestId);
      throw new TmolCancelledError();
    }
    onJobId?.(jobId);
    if (signal?.aborted) {
      await this.cancelOrReport(jobId);
      throw new TmolCancelledError();
    }
    return jobId;
  }

  /**
   * Stops the job behind a submit that was interrupted before it answered.
   *
   * The sender repeats the original request: the backend answers with the job
   * it already captured for that request id, or creates the one the first
   * attempt never delivered. Nothing here re-reads the binding or flushes
   * again, so a workspace that changed in the meantime cannot hide a job that
   * is already running — and a recovery that fails is reported as uncertain
   * rather than as a cancellation.
   */
  private async stopAmbiguousSubmit(
    post: (signal?: AbortSignal) => Promise<string>,
    requestId: string,
  ): Promise<void> {
    let jobId: string;
    try {
      jobId = await post();
    } catch (error) {
      // A stale revision means the backend refused this submission outright: a
      // retry that reused the request id would have returned the captured job
      // instead, so nothing was created and there is nothing to cancel.
      if (error instanceof TmolStaleRevisionError) return;
      throw new TmolUncertainSubmitError(requestId, null, error);
    }
    try {
      await this.cancel(jobId);
    } catch (error) {
      throw new TmolUncertainSubmitError(requestId, jobId, error);
    }
  }

  /**
   * Long-polls one job until it reaches a terminal state. Resolves for a
   * succeeded job and throws for every other outcome.
   */
  private async awaitTerminal(
    jobId: string,
    options: TmolExecuteOptions,
    accept: (status: TmolJobStatus) => boolean,
  ): Promise<TmolJobOutcome> {
    const signal = options.signal;
    const waitSeconds = options.waitSeconds ?? 2;
    const maxPollMs = options.maxPollMs ?? DEFAULT_MAX_POLL_MS;
    const startedAt = Date.now();
    try {
      for (;;) {
        const status = await this.status(jobId, waitSeconds, signal);
        options.onProgress?.(status);
        if (signal?.aborted) throw new TmolCancelledError();
        if (status.state === 'succeeded') {
          if (!accept(status)) {
            throw new TmolJobError('The TMol job finished without a result payload.', 'succeeded');
          }
          return { jobId, status };
        }
        if (status.state === 'failed') {
          throw new TmolJobError(status.error ?? status.message ?? 'The TMol job failed.', 'failed');
        }
        if (status.state === 'cancelled') {
          throw new TmolCancelledError(status.message ?? 'The TMol job was cancelled.');
        }
        if (signal?.aborted) throw new TmolCancelledError();
        if (Date.now() - startedAt > maxPollMs) {
          await this.cancelOrReport(jobId);
          throw new TmolJobError(
            `The TMol job did not finish within ${Math.round(maxPollMs / 1000)} s and was cancelled.`,
            'failed',
          );
        }
      }
    } catch (error) {
      // A poll that was aborted throws before the caller can cancel anything,
      // so every way out of a cancelled call stops the remote job here.
      if (signal?.aborted) await this.cancelOrReport(jobId);
      throw error;
    }
  }

  /**
   * Full lifecycle: inspect → submit → long-poll until a terminal state.
   * Resolves only for a succeeded job; every other outcome throws.
   */
  async execute(task: TmolTask, options: TmolExecuteOptions = {}): Promise<TmolJobOutcome> {
    const signal = options.signal;
    if (signal?.aborted) throw new TmolCancelledError();

    const report = await this.inspect(task.pdb, signal);
    if (!report.ok) throw new TmolBlockedError(report.blockers, report.warnings);
    if (signal?.aborted) throw new TmolCancelledError();

    const key = options.idempotencyKey ?? newIdempotencyKey();
    const post = await this.prepare(task, key);
    const jobId = await this.submitOrCancel(post, key, signal, options.onJobId);
    return this.awaitTerminal(jobId, options, (status) => Boolean(status.result));
  }

}
