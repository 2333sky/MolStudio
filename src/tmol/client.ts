/**
 * HTTP client for the MolStudio TMol provider.
 *
 * The `fetch` implementation is injected (constructor option, or
 * `setTmolFetch()` for the app default), so unit tests drive the whole job
 * lifecycle without a network. Nothing here fabricates results: when no
 * provider is configured the caller must not construct a client at all.
 */

import { binding } from './workspace';
import { digestsMatch, sha256Hex } from './sha256';
import type {
  TmolArtifact,
  TmolCapabilities,
  TmolGroupScore,
  TmolIdentity,
  TmolInputFormat,
  TmolInspectReport,
  TmolJobOutcome,
  TmolJobResult,
  TmolJobState,
  TmolJobStatus,
  TmolResidueGradient,
  TmolResiduePair,
  TmolResidueScore,
  TmolScoreTerm,
  TmolTask,
  TmolWriteback,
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
  constructor(message: string, status: number) {
    super(message);
    this.name = 'TmolHttpError';
    this.status = status;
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

function parseResidueRef(value: unknown): { chain: string; resi: string; resn: string } | null {
  const record = asRecord(value);
  const resi = pickString(record, ['resi', 'res_seq', 'resSeq', 'resid', 'residue_number', 'seq']);
  const chain = pickString(record, ['chain', 'chain_id', 'chainId', 'asym', 'auth_asym_id']) ?? '';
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

  // An edit carries the provider's own verdict on whether the artifact may
  // replace the caller's structure; a missing verdict is not a permission.
  const identityRecord = record.identity;
  const identity: TmolIdentity | undefined = isRecord(identityRecord)
    ? {
        authority: pickString(identityRecord, ['authority', 'identity']),
        verified: identityRecord.verified === true,
        reason: pickString(identityRecord, ['reason', 'detail']),
      }
    : undefined;
  const writebackRecord = record.writeback;
  const writeback: TmolWriteback | undefined = isRecord(writebackRecord)
    ? {
        safe: writebackRecord.safe === true,
        reason: pickString(writebackRecord, ['reason', 'detail']),
        identity: pickString(writebackRecord, ['identity', 'authority']),
        notes: pickStringArray(writebackRecord, ['notes', 'warnings']),
      }
    : undefined;

  const groups: TmolGroupScore[] = [];
  for (const entry of pickArray(record, ['groups'])) {
    const group = asRecord(entry);
    const name = pickString(group, ['name', 'label']);
    const score = pickNumber(group, ['score', 'total', 'value']);
    if (!name || score === null) continue;
    groups.push({
      name,
      kind: pickString(group, ['kind', 'type']) ?? '',
      residues: pickNumber(group, ['residues', 'count', 'n']) ?? 0,
      score,
    });
  }

  const gradients: TmolResidueGradient[] = [];
  for (const entry of pickArray(record, ['gradients'])) {
    const ref = parseResidueRef(entry);
    const gradient = pickNumber(asRecord(entry), ['gradient', 'norm', 'value']);
    if (!ref || gradient === null) continue;
    gradients.push({
      ...ref,
      block: pickNumber(asRecord(entry), ['block', 'index']) ?? gradients.length,
      gradient,
    });
  }

  return {
    ...(typeof record.operation === 'string' ? { operation: record.operation } : {}),
    ...(typeof record.input_sha256 === 'string' ? { inputSha256: record.input_sha256 } : {}),
    totalScore: pickNumber(record, ['total_score', 'total', 'score', 'energy']),
    scoreFunction: pickString(record, ['score_function', 'scorefunction', 'sf', 'function']) ?? 'beta2016',
    terms,
    residues,
    pairs,
    artifacts,
    ...(identity ? { identity } : {}),
    ...(writeback ? { writeback } : {}),
    ...(groups.length > 0 ? { groups } : {}),
    ...(gradients.length > 0 ? { gradients } : {}),
    ...(typeof record.total_gradient_norm === 'number'
      ? { totalGradientNorm: record.total_gradient_norm }
      : {}),
    device: pickString(record, ['device']),
    tmolVersion: pickString(record, ['tmol']),
    torchVersion: pickString(record, ['torch']),
    computeMs: pickNumber(record, ['compute_ms']),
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
    identity: pickString(record, ['identity', 'authority']),
  };
}

export function parseCapabilities(body: unknown): TmolCapabilities {
  const record = asRecord(body);
  return {
    ...(typeof record.protocol === 'string' ? { protocol: record.protocol } : {}),
    version: pickString(record, ['version', 'api_version', 'tmol_version']) ?? 'unknown',
    operations: pickStringArray(record, ['operations', 'ops', 'supported_operations']),
    platform: pickString(record, ['platform', 'os', 'system']) ?? 'unknown',
    tmol_device: pickString(record, ['tmol_device', 'device', 'torch_device']) ?? 'unknown',
    ready: typeof record.ready === 'boolean' ? record.ready : null,
    formats: pickStringArray(record, ['formats']),
    maxResidues: pickNumber(record, ['max_residues']),
    maxAtoms: pickNumber(record, ['max_atoms']),
    maxBatch: pickNumber(record, ['max_batch']),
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
      throw new TmolHttpError(errorMessageFrom(decoded, fallback), status);
    }
    return decoded;
  }

  async capabilities(): Promise<TmolCapabilities> {
    return parseCapabilities(await this.request('/v1/capabilities', 'GET'));
  }

  /** Pre-flight check; `ok === false` means the provider refuses `tmol.*` jobs. */
  async inspect(structure: string, inputFormat: TmolInputFormat = 'pdb'): Promise<TmolInspectReport> {
    const body = await this.request('/v1/inspect', 'POST', { structure, input_format: inputFormat });
    return parseInspect(body);
  }

  async submit(task: TmolTask, idempotencyKey?: string): Promise<string> {
    const key = idempotencyKey ?? newIdempotencyKey();
    let body: unknown;
    if (binding && task.operation === 'tmol.score') {
      if (binding.provider !== this.baseUrl || await sha256Hex(task.structure) !== binding.sha) {
        throw new Error('Workspace input or provider changed');
      }
      body = await this.request(`/v1/projects/${binding.project}/structures/${binding.sha}/score`,
        'POST', { seed: task.seed, origin: binding.origin, request_id: key });
    } else {
      body = await this.request('/v1/jobs', 'POST', task, key);
    }
    if (typeof body === 'string' && body.trim()) return body.trim();
    const record = asRecord(body);
    const inner = isRecord(record.job) ? record.job : record;
    const jobId = pickString(inner, ['job_id', 'id', 'jobId']);
    if (!jobId) throw new TmolError('The TMol backend accepted the task but returned no job id.');
    return jobId;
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
   * Full lifecycle: inspect → submit → long-poll until a terminal state.
   * Resolves only for a succeeded job; every other outcome throws.
   */
  async execute(task: TmolTask, options: TmolExecuteOptions = {}): Promise<TmolJobOutcome> {
    const signal = options.signal;
    if (signal?.aborted) throw new TmolCancelledError();

    const report = await this.inspect(task.structure, task.input_format);
    if (!report.ok) throw new TmolBlockedError(report.blockers, report.warnings);

    const jobId = await this.submit(task, options.idempotencyKey);
    options.onJobId?.(jobId);
    if (signal?.aborted) {
      await this.cancel(jobId).catch(() => undefined);
      throw new TmolCancelledError();
    }

    const waitSeconds = options.waitSeconds ?? 2;
    const maxPollMs = options.maxPollMs ?? DEFAULT_MAX_POLL_MS;
    const startedAt = Date.now();
    for (;;) {
      let status: TmolJobStatus;
      try {
        status = await this.status(jobId, waitSeconds, signal);
      } catch (error) {
        if (signal?.aborted) await this.cancel(jobId).catch(() => undefined);
        throw error;
      }
      options.onProgress?.(status);
      if (status.state === 'succeeded') {
        if (!status.result) {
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
      if (signal?.aborted) {
        await this.cancel(jobId).catch(() => undefined);
        throw new TmolCancelledError();
      }
      if (Date.now() - startedAt > maxPollMs) {
        await this.cancel(jobId).catch(() => undefined);
        throw new TmolJobError(
          `The TMol job did not finish within ${Math.round(maxPollMs / 1000)} s and was cancelled.`,
          'failed',
        );
      }
    }
  }
}
