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
  TmolBatchEntry,
  TmolBatchResult,
  TmolBatchTask,
  TmolCapabilities,
  TmolComponentSupport,
  TmolConvergence,
  TmolConvergenceRun,
  TmolEnergyCoverage,
  TmolGroupScore,
  TmolIdentity,
  TmolInputFormat,
  TmolInspectReport,
  TmolJobOutcome,
  TmolJobPage,
  TmolJobResult,
  TmolJobState,
  TmolJobStatus,
  TmolJobSummary,
  TmolPairMatrix,
  TmolPairMatrixEntry,
  TmolResidueGradient,
  TmolResiduePair,
  TmolResidueRef,
  TmolResidueScore,
  TmolScoreTerm,
  TmolTask,
  TmolWorkerInfo,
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
  /**
   * Per-request timeout in ms (0 disables it). When omitted, the default 30 s
   * timeout is automatically extended with a network margin for long-polls
   * whose `waitSeconds` would otherwise exhaust the budget.
   */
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
/**
 * Extra budget added on top of a long-poll `wait_s` window (only when the
 * caller left `timeoutMs` at its default) so a full-length server hold does
 * not collide with the client's own timeout.
 */
export const LONG_POLL_MARGIN_MS = 5_000;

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
  if (message) return message;
  // FastAPI validation errors put a list of {msg, ...} objects in `detail`;
  // surface the field messages instead of hiding them behind a generic label.
  if (Array.isArray(record.detail)) {
    const msgs = record.detail
      .map((item) => (isRecord(item) ? pickString(item, ['msg', 'message']) : null))
      .filter((msg): msg is string => Boolean(msg));
    if (msgs.length > 0) return msgs.join('; ');
  }
  const detailRecord = isRecord(record.detail) ? record.detail : null;
  if (detailRecord) {
    const inner = pickString(detailRecord, ['message', 'error']);
    if (inner) return inner;
  }
  return fallback;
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

function parseResidueRef(value: unknown): TmolResidueRef | null {
  const record = asRecord(value);
  const resi = pickIdentifier(record, ['resi', 'res_seq', 'resSeq', 'resid', 'residue_number', 'seq']);
  const chain = pickIdentifier(record, ['chain', 'chain_id', 'chainId', 'asym', 'auth_asym_id']) ?? '';
  const resn = pickString(record, ['resn', 'resname', 'res_name', 'residue_name']) ?? '';
  if (resi === null) return null;
  // The full identifier travels with the residue: a comparison matches two
  // residues on authority, chain, sequence number and insertion code, so a
  // provider that did not send them is recorded as not having sent them.
  const insCode = typeof record.ins_code === 'string' ? record.ins_code.trim() : null;
  const authChain = pickString(record, ['auth_chain', 'authChain']);
  const authSeq = pickNumber(record, ['auth_seq', 'authSeq']);
  const labelChain = pickString(record, ['label_chain', 'labelChain']);
  const labelSeq = pickNumber(record, ['label_seq', 'labelSeq']);
  const chemCompId = pickString(record, ['chem_comp_id', 'chemCompId']);
  const componentKind = pickString(record, ['component_kind', 'componentKind']);
  return {
    chain,
    resi,
    resn: resn.toUpperCase(),
    ...(insCode !== null ? { insCode } : {}),
    ...(authChain !== null ? { authChain } : {}),
    ...(authSeq !== null ? { authSeq } : {}),
    ...(labelChain !== null ? { labelChain } : {}),
    ...(labelSeq !== null ? { labelSeq } : {}),
    ...(chemCompId !== null ? { chemCompId } : {}),
    ...(componentKind !== null ? { componentKind } : {}),
  };
}

/** The accepted request parameters the provider echoed, exactly as sent. */
function parseParameters(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  try {
    return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function parsePairMatrix(value: unknown): TmolPairMatrix | undefined {
  if (!isRecord(value)) return undefined;
  const entries: TmolPairMatrixEntry[] = [];
  for (const raw of pickArray(value, ['entries', 'pairs'])) {
    // The provider sends `[i, j, value]` triples to keep large matrices small.
    const triple = Array.isArray(raw) ? raw : null;
    const a = triple ? pickNumber({ v: triple[0] }, ['v']) : pickNumber(asRecord(raw), ['a', 'i', 'first']);
    const b = triple ? pickNumber({ v: triple[1] }, ['v']) : pickNumber(asRecord(raw), ['b', 'j', 'second']);
    const score = triple ? pickNumber({ v: triple[2] }, ['v']) : pickNumber(asRecord(raw), ['value', 'score']);
    if (a === null || b === null || score === null) continue;
    entries.push({ a, b, value: score });
  }
  const size = pickNumber(value, ['size', 'n', 'residues']);
  if (size === null) return undefined;
  return {
    size,
    threshold: pickNumber(value, ['threshold', 'cutoff']) ?? 0,
    kept: pickNumber(value, ['kept', 'count']) ?? entries.length,
    total: pickNumber(value, ['total', 'pairs']) ?? entries.length,
    truncated: value.truncated === true,
    sumKept: pickNumber(value, ['sum_kept']) ?? 0,
    sumPairs: pickNumber(value, ['sum_pairs']) ?? 0,
    sumIntra: pickNumber(value, ['sum_intra']) ?? 0,
    entries,
  };
}

function parseConvergence(value: unknown): TmolConvergence | undefined {
  if (!isRecord(value)) return undefined;
  const runs: TmolConvergenceRun[] = [];
  for (const raw of pickArray(value, ['runs', 'traces'])) {
    const run = asRecord(raw);
    const points: [number, number][] = [];
    for (const point of pickArray(run, ['points', 'trace'])) {
      const pair = Array.isArray(point) ? point : null;
      const step = pair ? pickNumber({ v: pair[0] }, ['v']) : pickNumber(asRecord(point), ['step', 'x']);
      const best = pair ? pickNumber({ v: pair[1] }, ['v']) : pickNumber(asRecord(point), ['best', 'energy', 'y']);
      if (step === null || best === null) continue;
      points.push([step, best]);
    }
    if (points.length === 0) continue;
    runs.push({
      index: pickNumber(run, ['index', 'run']) ?? runs.length,
      iterations: pickNumber(run, ['iterations', 'iters']) ?? 0,
      evaluations: pickNumber(run, ['evaluations', 'evals']) ?? points.length,
      points,
    });
  }
  if (runs.length === 0) return undefined;
  return {
    kind: pickString(value, ['kind', 'operation']) ?? 'minimize',
    runs,
    truncated: value.truncated === true,
  };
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

  const pairMatrix = parsePairMatrix(record.pair_matrix);
  const convergence = parseConvergence(record.convergence);
  const parameters = parseParameters(record.parameters);
  const energyCoverage = parseEnergyCoverage(record.energy_coverage);

  return {
    ...(typeof record.operation === 'string' ? { operation: record.operation } : {}),
    ...(typeof record.input_sha256 === 'string' ? { inputSha256: record.input_sha256 } : {}),
    ...(typeof record.input_format === 'string' ? { inputFormat: record.input_format } : {}),
    ...(typeof record.seed === 'number' ? { seed: record.seed } : {}),
    totalScore: pickNumber(record, ['total_score', 'total', 'score', 'energy']),
    scoreFunction: pickString(record, ['score_function', 'scorefunction', 'sf', 'function']) ?? 'beta2016',
    terms,
    residues,
    pairs,
    artifacts,
    ...(parameters ? { parameters } : {}),
    ...(identity ? { identity } : {}),
    ...(writeback ? { writeback } : {}),
    ...(groups.length > 0 ? { groups } : {}),
    ...(gradients.length > 0 ? { gradients } : {}),
    ...(typeof record.total_gradient_norm === 'number'
      ? { totalGradientNorm: record.total_gradient_norm }
      : {}),
    ...(pairMatrix ? { pairMatrix } : {}),
    ...(convergence ? { convergence } : {}),
    device: pickString(record, ['device']),
    tmolVersion: pickString(record, ['tmol']),
    torchVersion: pickString(record, ['torch']),
    computeMs: pickNumber(record, ['compute_ms']),
    parseMs: pickNumber(record, ['parse_ms']),
    peakRssBytes: pickNumber(record, ['peak_rss_bytes']),
    peakAllocatedBytes: pickNumber(record, ['peak_allocated_bytes']),
    ...(typeof record.score_scope === 'string' ? { scoreScope: record.score_scope } : {}),
    ...(energyCoverage ? { energyCoverage } : {}),
    ...(typeof record.score_caveat === 'string' ? { scoreCaveat: record.score_caveat } : {}),
  };
}

function parseEnergyCoverage(value: unknown): TmolEnergyCoverage | undefined {
  if (!isRecord(value)) return undefined;
  const countsRecord = isRecord(value.instance_counts) ? value.instance_counts : undefined;
  const instanceCounts: Record<string, number> | undefined = countsRecord
    ? Object.fromEntries(
        Object.entries(countsRecord).filter((entry): entry is [string, number] => typeof entry[1] === 'number'),
      )
    : undefined;
  const solventIncluded = typeof value.solvent_included === 'boolean' ? value.solvent_included : undefined;
  return {
    ...(pickStringArray(value, ['component_kinds', 'componentKinds']).length > 0
      ? { componentKinds: pickStringArray(value, ['component_kinds', 'componentKinds']) }
      : {}),
    ...(instanceCounts ? { instanceCounts } : {}),
    ...(pickStringArray(value, ['nonzero_terms', 'nonzeroTerms']).length > 0
      ? { nonzeroTerms: pickStringArray(value, ['nonzero_terms', 'nonzeroTerms']) }
      : {}),
    ...(typeof value.na_torsion === 'number' ? { naTorsion: value.na_torsion } : {}),
    ...(typeof value.na_torsion_well === 'number' ? { naTorsionWell: value.na_torsion_well } : {}),
    ...(typeof value.metal_coordination === 'number' ? { metalCoordination: value.metal_coordination } : {}),
    ...(solventIncluded !== undefined ? { solventIncluded } : {}),
    ...(typeof value.note === 'string' ? { note: value.note } : {}),
  };
}

/** A `tmol.batch` result: one entry per input, reported on its own. */
export function parseBatchResult(value: unknown): TmolBatchResult | null {
  const record = asRecord(value);
  if (!Array.isArray(record.results)) return null;
  const results: TmolBatchEntry[] = [];
  for (const raw of record.results) {
    const entry = asRecord(raw);
    const index = pickNumber(entry, ['index', 'position']);
    if (index === null) continue;
    const inner = entry.result;
    results.push({
      index,
      ok: entry.ok === true,
      error: pickString(entry, ['error', 'reason']),
      result: isRecord(inner) ? parseResult(inner) : null,
    });
  }
  return {
    batchOperation: pickString(record, ['batch_operation', 'operation']) ?? 'tmol.score',
    seed: pickNumber(record, ['seed']),
    device: pickString(record, ['device']),
    tmolVersion: pickString(record, ['tmol']),
    torchVersion: pickString(record, ['torch']),
    inputsSha256: pickStringArray(record, ['inputs_sha256']),
    succeeded: pickNumber(record, ['succeeded']) ?? results.filter((entry) => entry.ok).length,
    failed: pickNumber(record, ['failed']) ?? results.filter((entry) => !entry.ok).length,
    duplicates: pickNumber(record, ['duplicates']) ?? 0,
    results,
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
  const batch = isRecord(rawResult) ? parseBatchResult(rawResult) : null;
  const result = isRecord(rawResult) && !batch ? parseResult(rawResult) : null;
  return {
    jobId: id,
    state: parseState(inner.state ?? inner.status ?? record.state ?? record.status),
    progress,
    message: pickString(inner, ['message', 'detail', 'stage', 'info']),
    error: pickString(inner, ['error', 'failure', 'reason']),
    result,
    ...(batch ? { batch } : {}),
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

function parseWorkers(value: unknown): TmolWorkerInfo[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const workers: TmolWorkerInfo[] = [];
  for (const raw of value) {
    const worker = asRecord(raw);
    const device = pickString(worker, ['device']);
    if (!device) continue;
    const warmup = asRecord(worker.warmup);
    workers.push({
      device,
      pid: pickNumber(worker, ['pid']),
      processed: pickNumber(worker, ['processed']),
      busy: typeof worker.busy === 'boolean' ? worker.busy : null,
      cudaRuntime: pickString(worker, ['cuda_runtime']),
      gpu: pickString(worker, ['gpu']),
      warmup: 'ok' in warmup
        ? {
            ok: warmup.ok === true,
            error: pickString(warmup, ['error']),
            ms: pickNumber(warmup, ['ms']),
          }
        : null,
    });
  }
  return workers;
}

export function parseCapabilities(body: unknown): TmolCapabilities {
  const record = asRecord(body);
  const workers = parseWorkers(record.workers);
  const componentSupport = parseComponentSupport(record.component_support);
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
    ...(workers ? { workers } : {}),
    ...(componentSupport ? { componentSupport } : {}),
  };
}

function parseComponentSupport(value: unknown): Record<string, TmolComponentSupport> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, TmolComponentSupport> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!isRecord(raw)) continue;
    out[key] = {
      status: pickString(raw, ['status']) ?? 'unknown',
      supportedOperations: pickStringArray(raw, ['supported_operations']),
      batchSupported: typeof raw.batch_supported === 'boolean' ? raw.batch_supported : null,
      scope: pickString(raw, ['scope']),
      reason: pickString(raw, ['reason']),
      energyTerms: pickString(raw, ['energy_terms']),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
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
  private readonly explicitTimeoutMs?: number;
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
    this.explicitTimeoutMs = options.timeoutMs;
    this.extraHeaders = options.headers ?? {};
  }

  /**
   * One HTTP round trip against the backend. Returns the decoded JSON body
   * (`null` for an empty body) and throws `TmolHttpError` on a non-2xx reply.
   * The timeout and the caller's signal stay active until the response body
   * has been fully read and decoded, including non-2xx bodies.
   */
  async request(
    path: string,
    method: 'GET' | 'POST' | 'DELETE' = 'GET',
    body?: unknown,
    idempotencyKey?: string,
    signal?: AbortSignal,
    timeoutMsOverride?: number,
  ): Promise<unknown> {
    // A call whose signal is already aborted must not reach the backend: the
    // request would be sent anyway and its answer discarded.
    if (signal?.aborted) throw new TmolCancelledError();
    const url = joinUrl(this.baseUrl, path);
    const headers: Record<string, string> = { accept: 'application/json', ...this.extraHeaders };
    let payload: string | undefined;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;

    const effectiveTimeoutMs = timeoutMsOverride ?? this.timeoutMs;
    const controller = effectiveTimeoutMs > 0 && typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), effectiveTimeoutMs) : null;
    const onAbort = () => controller?.abort();
    signal?.addEventListener('abort', onAbort);

    try {
      const response: TmolResponseLike = await this.fetchImpl(url, {
        method,
        headers,
        ...(payload !== undefined ? { body: payload } : {}),
        ...(controller ? { signal: controller.signal } : signal ? { signal } : {}),
      });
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
    } catch (error) {
      if (signal?.aborted) throw new TmolCancelledError();
      // Keep HTTP errors (status, body for stale-revision detection) and other
      // deliberate client errors untouched rather than wrapping them below.
      if (error instanceof TmolError) throw error;
      if (controller?.signal.aborted) {
        throw new TmolError(`TMol request to ${this.baseUrl} timed out after ${effectiveTimeoutMs} ms`);
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new TmolError(`TMol backend ${this.baseUrl} is unreachable: ${reason}`);
    } finally {
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async capabilities(): Promise<TmolCapabilities> {
    return parseCapabilities(await this.request('/v1/capabilities', 'GET'));
  }

  /** Pre-flight check; `ok === false` means the provider refuses `tmol.*` jobs. */
  async inspect(
    structure: string,
    inputFormat: TmolInputFormat = 'pdb',
    signal?: AbortSignal,
  ): Promise<TmolInspectReport> {
    const body = await this.request(
      '/v1/inspect',
      'POST',
      { structure, input_format: inputFormat },
      undefined,
      signal,
    );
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
    if (bound.provider !== this.baseUrl || typeof task.structure !== 'string' ||
        await sha256Hex(task.structure) !== bound.sha) throw new Error('Workspace input or provider changed');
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

  /**
   * Long-polls a job for up to `waitSeconds` (clamped to 0..30 s). When the
   * caller did not set an explicit `timeoutMs`, the request timeout is
   * enlarged to `wait * 1000 + LONG_POLL_MARGIN_MS` if needed so a server
   * that holds the full window still has network/serialization margin.
   */
  async status(jobId: string, waitSeconds = 2, signal?: AbortSignal): Promise<TmolJobStatus> {
    const wait = Math.max(0, Math.min(30, waitSeconds));
    const timeoutMsOverride =
      this.explicitTimeoutMs === undefined && wait > 0
        ? Math.max(this.timeoutMs, wait * 1000 + LONG_POLL_MARGIN_MS)
        : undefined;
    const body = await this.request(
      `/v1/jobs/${encodeURIComponent(jobId)}?wait_s=${wait}`,
      'GET',
      undefined,
      undefined,
      signal,
      timeoutMsOverride,
    );
    return parseJobStatus(jobId, body);
  }

  /** One page of the provider's job history, newest first. */
  async jobs(options: { limit?: number; offset?: number; state?: TmolJobState } = {}): Promise<TmolJobPage> {
    const limit = Math.max(1, Math.min(100, Math.round(options.limit ?? 20)));
    const offset = Math.max(0, Math.round(options.offset ?? 0));
    const query = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (options.state) query.set('state', options.state);
    const body = await this.request(`/v1/jobs?${query.toString()}`, 'GET');
    const record = asRecord(body);
    const jobs: TmolJobSummary[] = [];
    for (const raw of pickArray(record, ['jobs', 'items', 'results'])) {
      const entry = asRecord(raw);
      const jobId = pickString(entry, ['job_id', 'id', 'jobId']);
      if (!jobId) continue;
      jobs.push({
        jobId,
        state: parseState(entry.state ?? entry.status),
        operation: pickString(entry, ['operation']),
        created: pickNumber(entry, ['created', 'created_at']),
        finished: pickNumber(entry, ['finished', 'finished_at']),
        attempts: pickNumber(entry, ['attempts']),
        device: pickString(entry, ['device']),
        cacheHit: entry.cache_hit === true || entry.hit === true,
        error: pickString(entry, ['error']),
      });
    }
    return {
      total: pickNumber(record, ['total', 'count']) ?? jobs.length,
      limit: pickNumber(record, ['limit']) ?? limit,
      offset: pickNumber(record, ['offset']) ?? offset,
      jobs,
    };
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
   *
   * A download is a request like any other: it honours the caller's signal (a
   * cancelled job must not leave an edit waiting on a stalled body) and it
   * gives up after the configured timeout.
   */
  async artifact(
    jobId: string,
    name: string,
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<{ text: string; sha256: string }> {
    // A call whose signal is already aborted must not reach the backend.
    if (signal?.aborted) throw new TmolCancelledError();
    const url = joinUrl(this.baseUrl, `/v1/jobs/${encodeURIComponent(jobId)}/artifacts/${encodeURIComponent(name)}`);
    const controller = this.timeoutMs > 0 && typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null;
    const onAbort = () => controller?.abort();
    signal?.addEventListener('abort', onAbort);

    let bytes: Uint8Array;
    let text: string;
    try {
      let response: TmolResponseLike;
      try {
        response = await this.fetchImpl(url, {
          method: 'GET',
          headers: { ...this.extraHeaders },
          ...(controller ? { signal: controller.signal } : signal ? { signal } : {}),
        });
      } catch (error) {
        if (signal?.aborted) throw new TmolCancelledError();
        const reason = controller?.signal.aborted
          ? `the download timed out after ${this.timeoutMs} ms`
          : error instanceof Error
            ? error.message
            : String(error);
        throw new TmolError(`Could not download artifact '${name}': ${reason}`);
      }
      if (!response.ok) {
        throw new TmolHttpError(
          `Could not download artifact '${name}' (HTTP ${response.status}).`,
          response.status,
        );
      }
      // The body is where a download stalls, so it is read under the same
      // clock and the same signal as the request itself.
      if (typeof response.arrayBuffer === 'function') {
        const buffer = await response.arrayBuffer();
        bytes = new Uint8Array(buffer);
        text = new TextDecoder().decode(bytes);
      } else {
        text = await response.text();
        bytes = new TextEncoder().encode(text);
      }
    } catch (error) {
      if (signal?.aborted) throw new TmolCancelledError();
      // A refusal the client already worded (HTTP status, unreachable backend)
      // keeps its own message.
      if (error instanceof TmolError) throw error;
      const reason = controller?.signal.aborted
        ? `the download timed out after ${this.timeoutMs} ms`
        : error instanceof Error
          ? error.message
          : String(error);
      throw new TmolError(`Could not download artifact '${name}': ${reason}`);
    } finally {
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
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

    const report = await this.inspect(task.structure, task.input_format, signal);
    if (!report.ok) throw new TmolBlockedError(report.blockers, report.warnings);
    if (signal?.aborted) throw new TmolCancelledError();

    const key = options.idempotencyKey ?? newIdempotencyKey();
    const post = await this.prepare(task, key);
    const jobId = await this.submitOrCancel(post, key, signal, options.onJobId);
    return this.awaitTerminal(jobId, options, (status) => Boolean(status.result));
  }

  /**
   * Batch lifecycle: every input is inspected first (identical structures are
   * inspected once), then one job runs the operation on each of them. A refused
   * input is named, and the provider reports every input on its own.
   */
  async executeBatch(task: TmolBatchTask, options: TmolExecuteOptions = {}): Promise<TmolJobOutcome> {
    const signal = options.signal;
    if (signal?.aborted) throw new TmolCancelledError();
    if (task.inputs.length === 0) throw new TmolError('A batch job needs at least one structure.');

    const seen = new Set<string>();
    for (const [position, input] of task.inputs.entries()) {
      const key = `${input.input_format}:${await sha256Hex(input.structure)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const report = await this.inspect(input.structure, input.input_format, signal);
      if (!report.ok) {
        throw new TmolBlockedError(
          report.blockers.map((blocker) => `Input ${position + 1}: ${blocker}`),
          report.warnings,
        );
      }
    }
    if (signal?.aborted) throw new TmolCancelledError();

    const key = options.idempotencyKey ?? newIdempotencyKey();
    const jobId = await this.submitOrCancel(
      (submitSignal) => this.submitBatch(task, key, submitSignal),
      key,
      signal,
      options.onJobId,
    );
    return this.awaitTerminal(jobId, options, (status) => Boolean(status.batch));
  }

  /** Posts one `tmol.batch` task; the workspace score path does not apply. */
  async submitBatch(task: TmolBatchTask, idempotencyKey?: string, signal?: AbortSignal): Promise<string> {
    const key = idempotencyKey ?? newIdempotencyKey();
    const body = await this.request('/v1/jobs', 'POST', task, key, signal);
    if (typeof body === 'string' && body.trim()) return body.trim();
    const record = asRecord(body);
    const inner = isRecord(record.job) ? record.job : record;
    const jobId = pickString(inner, ['job_id', 'id', 'jobId']);
    if (!jobId) throw new TmolError('The TMol backend accepted the batch but returned no job id.');
    return jobId;
  }
}
