/**
 * Framework-agnostic controller orchestrating electrostatics solver jobs,
 * bounded caches, theme application/recolor, staleness and external `.dx`
 * imports (PR-E4b). All network access goes through `ElectrostaticsClient`;
 * solver runs happen ONLY on explicit Calculate/Recalculate calls — never on
 * panel mount, scene load or scene recall.
 */
import {
  createExternalDxReport,
  ElectrostaticGridError,
  canonicalJson,
  parseDxGrid,
  validateElectrostaticGrid,
  type ElectrostaticCapabilities,
  type ElectrostaticGridV1,
  type ElectrostaticPrepParamsInput,
  type ElectrostaticSolverParamsInput,
} from '@/domain/electrostatics';
import {
  ElectrostaticsClient,
  SolverUnavailableError,
  isAbortError,
  type ElectrostaticClientError,
} from './client';
import {
  ELECTROSTATICS_THEME_NAME,
} from './theme';
import { DEFAULT_ELECTROSTATICS_PALETTE, type PaletteId } from './palette';
import {
  electrostaticGridStore,
  electrostaticRequestCache,
  electrostaticRequestCacheKey,
  gridBoundingBox,
  gridCoversBoxFraction,
  isEsGridValidForSurfaceColoring,
} from './sampling';
import {
  subscribeElectrostaticsSceneRecall,
  subscribeElectrostaticsSurfaceCleared,
} from './lifecycle';
import {
  ES_CONTROLLER_APPLIED_OWNER,
  fieldRepository,
} from '@/graphics/fields/fieldRepository';
import {
  getSurfaceGridCacheStatus,
  resetSurfaceGridStatusForTests,
  setSurfaceGridCacheStatus,
} from '@/persistence/surfaceGridStatus';
import { resetElectrostaticsThemeCoverage } from './theme';
import {
  defaultElectrostaticsRuntime,
  type ElectrostaticsRuntime,
} from './runtime';
import {
  effectiveRangeR,
  useElectrostaticsStore,
  type AppliedElectrostatics,
  type ElectrostaticsStoreState,
} from './store';
import { electrostaticsSurfaceLayers, normalizeSurfaceColoring, type ElectrostaticsSurfaceLayer } from '@/domain/surfaceColoring';

export const STALE_PARAMS_MESSAGE = 'Structure or parameters changed — Recalculate';
export const STALE_CACHE_MESSAGE = 'Cached potential grid not available or structure changed — Recalculate';
export const INVALID_PARAMS_MESSAGE = 'Current parameters are invalid — fix inputs and Recalculate (previous result still shown)';
export const EXTERNAL_DX_PROVENANCE = 'External OpenDX grid (user-imported)';

export type ClientFactory = (baseUrl: string, token?: string) => ElectrostaticsClient;

const defaultClientFactory: ClientFactory = (baseUrl, token) =>
  new ElectrostaticsClient({ baseUrl, token });

let capCheckSeq = 0;
let activeRunId = 0;
let sceneRecallGeneration = 0;
let esCandidateOwnerSeq = 0;
let activeAbort: AbortController | null = null;
let activeJobId: string | null = null;
let activeClient: ElectrostaticsClient | null = null;

function getStore(): ElectrostaticsStoreState {
  return useElectrostaticsStore.getState();
}

export function buildPrepInput(s: ElectrostaticsStoreState): ElectrostaticPrepParamsInput {
  if (!Number.isFinite(s.ph) || s.ph < 0 || s.ph > 14) {
    throw new Error(`pH must be between 0 and 14 (got ${s.ph}).`);
  }
  return {
    forcefield: s.forcefield,
    ph: s.ph,
    dropWater: Boolean(s.dropWater),
    titrationStateMethod: 'propka',
  };
}

export function parseTripleNumbers(text: string, label: string): [number, number, number] {
  const parts = text.split(/[\s,]+/).filter((p) => p.length > 0);
  if (parts.length !== 3) throw new Error(`${label} requires exactly 3 comma-separated numbers (e.g. 65, 65, 65).`);
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isFinite(n))) throw new Error(`${label} values must be finite numbers.`);
  return [nums[0], nums[1], nums[2]];
}

export function buildSolverInput(s: ElectrostaticsStoreState): ElectrostaticSolverParamsInput {
  const dime = parseTripleNumbers(s.dimeText, 'Grid dimensions (dime)');
  if (dime.some((n) => !Number.isInteger(n) || n < 9 || n > 513)) {
    throw new Error('Grid dimensions (dime) must be integers between 9 and 513.');
  }
  if (!(s.pdie > 0) || !(s.sdie > 0)) throw new Error('pdie and sdie must be positive.');
  if (!Number.isFinite(s.ionicStrength) || s.ionicStrength < 0 || s.ionicStrength > 10) {
    throw new Error('Ionic strength must be between 0 and 10 M.');
  }
  if (!(s.temperature > 0)) throw new Error('Temperature must be positive (K).');
  const out: ElectrostaticSolverParamsInput = {
    method: 'mg-auto',
    dime,
    pdie: s.pdie,
    sdie: s.sdie,
    ionicStrength: s.ionicStrength,
    temperature: s.temperature,
    bcfl: 'sdh',
    srad: 1.4,
  };
  const fg = s.fglenText.trim() ? parseTripleNumbers(s.fglenText, 'Fine grid length (fglen)') : null;
  const cg = s.cglenText.trim() ? parseTripleNumbers(s.cglenText, 'Coarse grid length (cglen)') : null;
  if (fg && fg.some((v) => v <= 0)) throw new Error('fglen values must be positive.');
  if (cg && cg.some((v) => v <= 0)) throw new Error('cglen values must be positive.');
  if (fg) out.fglen = fg;
  if (cg) out.cglen = cg;
  return out;
}

/**
 * True when prep/solver inputs changed since `applied` (palette/range excluded)
 * OR when current prep/solver inputs fail validation — invalid inputs can never
 * be reported as matching the applied result.
 */
export function hasParameterDrift(applied: AppliedElectrostatics): boolean {
  const s = getStore();
  try {
    const prep = buildPrepInput(s) as Record<string, string | number | boolean>;
    const solver = buildSolverInput(s) as Record<string, unknown>;
    return (
      canonicalJson(prep) !== canonicalJson(applied.requestedPrep) ||
      canonicalJson(solver) !== canonicalJson(applied.requestedSolver)
    );
  } catch {
    return true;
  }
}

/** Validation error message for current prep/solver draft inputs, or null when valid. */
export function getParameterValidationError(): string | null {
  const s = getStore();
  try {
    buildPrepInput(s);
    buildSolverInput(s);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Check whether currently applied target structure fingerprint still matches. */
export function isAppliedStructureCurrent(runtime: ElectrostaticsRuntime = defaultElectrostaticsRuntime): boolean {
  const { applied } = getStore();
  if (!applied) return true;
  const fp = runtime.getFingerprint(applied.targetObjectId);
  return fp !== null && fp === (applied.targetFingerprint ?? applied.structureFingerprint);
}

/**
 * Explicit solver connectivity check (GET /capabilities). Safe to call on
 * mount or URL change; never submits a job or touches surface colors.
 */
export async function checkElectrostaticsSolver(options?: {
  signal?: AbortSignal;
  clientFactory?: ClientFactory;
}): Promise<ElectrostaticCapabilities | null> {
  const seq = ++capCheckSeq;
  const s = getStore();
  const factory = options?.clientFactory ?? defaultClientFactory;
  const client = factory(s.solverUrl, s.solverToken || undefined);
  useElectrostaticsStore.setState({ solverStatus: 'checking', solverStatusMessage: null });
  try {
    const caps = await client.getCapabilities(options?.signal);
    if (seq !== capCheckSeq) return caps;
    if (caps.available) {
      const apbs = caps.versions?.apbs ?? 'unknown';
      const pqr = caps.versions?.pdb2pqr ?? 'unknown';
      useElectrostaticsStore.setState({
        solverStatus: 'available',
        capabilities: caps,
        solverStatusMessage: `Connected · APBS ${apbs} · PDB2PQR ${pqr}`,
      });
    } else {
      useElectrostaticsStore.setState({
        solverStatus: 'unavailable',
        capabilities: caps,
        solverStatusMessage: caps.reasons.join('; ') || 'Solver prerequisites are missing.',
      });
    }
    return caps;
  } catch (err) {
    if (isAbortError(err) || options?.signal?.aborted || seq !== capCheckSeq) return null;
    if (err instanceof SolverUnavailableError) {
      const caps: ElectrostaticCapabilities = {
        available: false,
        missing: err.missing,
        reasons: err.reasons,
        versions: { apbs: null, pdb2pqr: null },
      };
      useElectrostaticsStore.setState({
        solverStatus: 'unavailable',
        capabilities: caps,
        solverStatusMessage: err.reasons.join('; ') || err.message,
      });
      return caps;
    }
    useElectrostaticsStore.setState({
      solverStatus: 'unreachable',
      capabilities: null,
      solverStatusMessage: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Debounced mount / solverUrl auto-check. Skips firing if another capability
 * check already started since scheduling so explicit checks (and subsequent
 * Calculate submissions) never race a redundant background probe.
 */
export function scheduleElectrostaticsSolverAutoCheck(delayMs = 200): () => void {
  const seqAtSchedule = capCheckSeq;
  const timer = setTimeout(() => {
    if (capCheckSeq !== seqAtSchedule) return;
    void checkElectrostaticsSolver();
  }, delayMs);
  return () => clearTimeout(timer);
}

function autoRangeFromGrid(
  fieldKey: string,
  grid: ElectrostaticGridV1,
  runtime: ElectrostaticsRuntime,
  targetObjectId: string,
): number {
  const sampler = electrostaticGridStore.peek(fieldKey);
  const statsAbsmax = grid.provenance?.gridStatistics?.absmax;
  const fallbackR = statsAbsmax && Number.isFinite(statsAbsmax) && statsAbsmax > 0 ? statsAbsmax : 10;
  const points = runtime.getSurfaceSamplePoints?.(targetObjectId);
  if (sampler && points && points.length) {
    const vals: number[] = [];
    for (const [x, y, z] of points) {
      const v = sampler.sample(x, y, z);
      if (Number.isFinite(v)) vals.push(Math.abs(v));
    }
    if (vals.length) {
      vals.sort((a, b) => a - b);
      const q = vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.98))] ?? 0;
      const peak = Math.max(q, vals[vals.length - 1] ? Math.min(vals[vals.length - 1]!, q * 1.5) : 0);
      return Math.max(1, Math.ceil((peak || vals[vals.length - 1]!) * 10) / 10);
    }
  }
  if (sampler) return Math.max(1, Math.abs(sampler.min), Math.abs(sampler.max), fallbackR * 0) || fallbackR;
  let m = 0;
  for (let i = 0; i < grid.values.length; i++) {
    const a = Math.abs(grid.values[i] as number);
    if (a > m) m = a;
  }
  return m || fallbackR;
}

async function attachGridToViewer(
  grid: ElectrostaticGridV1,
  targetObjectId: string,
  targetStructureFingerprint: string,
  runtime: ElectrostaticsRuntime,
  jobId: string | null = null,
  isCurrent?: () => boolean,
  mode: 'independent' | 'combined' = 'independent',
  participantObjectIds?: string[],
): Promise<AppliedElectrostatics | null> {
  const isAlive = () => (isCurrent ? isCurrent() : true);
  if (!isAlive()) return null;

  const candidateOwner = `es:controller:candidate:${++esCandidateOwnerSeq}`;
  const registered = fieldRepository.register({
    kind: 'es',
    grid,
    persist: false,
    structureFingerprint: grid.structureFingerprint,
    targetFingerprint: targetStructureFingerprint,
  });
  const fieldKey = registered.fieldKey;
  // Keep candidate owned while applyTheme runs so LRU eviction cannot drop it,
  // but defer controller applied-ownership commit until apply succeeds and this
  // request is still current. Candidate owner is unique per apply so rollback
  // never unpins pre-existing owners or session `view:surface` refs.
  fieldRepository.acquire(fieldKey, candidateOwner);
  const releaseCandidate = () => {
    fieldRepository.release(fieldKey, candidateOwner);
  };

  const s = getStore();
  const sourceKind = grid.provenance?.generator === 'external-openDx-import' ? 'external-dx' : 'solver';
  const autoRangeR = autoRangeFromGrid(fieldKey, grid, runtime, targetObjectId);
  const rangeR = effectiveRangeR(s.rangeMode, s.manualR, autoRangeR);
  let res: { objectIds: string[] };
  try {
    res = await runtime.applyTheme({
      grid,
      objectIds:
        mode === 'combined' && participantObjectIds?.length
          ? [...participantObjectIds]
          : [targetObjectId],
      paletteId: s.paletteId,
      rangeR,
      offset: 1.4,
      solverUrl: s.solverUrl,
      jobId,
      sourceKind,
      ...(mode === 'independent' ? { targetFingerprint: targetStructureFingerprint } : {}),
      mode,
    });
  } catch (err) {
    releaseCandidate();
    throw err;
  }

  if (!isAlive()) {
    releaseCandidate();
    return null;
  }

  releaseCandidate();
  fieldRepository.acquire(fieldKey, ES_CONTROLLER_APPLIED_OWNER);
  fieldRepository.releaseOwnerExcept(ES_CONTROLLER_APPLIED_OWNER, fieldKey);
  // Single-flight/dedup persistence in FieldRepository coalesces with session persist.
  void fieldRepository
    .persist('es', fieldKey, {
      meta: {
        solverUrl: s.solverUrl,
        ...(jobId ? { jobId } : {}),
      },
    })
    .catch(() => false);
  const appliedIds = res.objectIds.length ? res.objectIds : [targetObjectId];
  const apbsVersion = sourceKind === 'solver' ? grid.solver.version || null : null;
  const pqrVersion =
    sourceKind === 'solver' && typeof grid.provenance?.pdb2pqrVersion === 'string'
      ? grid.provenance.pdb2pqrVersion
      : null;

  return {
    fieldKey,
    grid,
    structureFingerprint: grid.structureFingerprint,
    targetFingerprint: targetStructureFingerprint,
    targetObjectId,
    objectIds: [...appliedIds],
    mode,
    sourceKind,
    sourceLabel: sourceKind === 'external-dx' ? EXTERNAL_DX_PROVENANCE : 'APBS solver service',
    paletteId: s.paletteId,
    rangeR,
    autoRangeR,
    requestKey: null,
    requestedPrep: { ...grid.prepParams },
    requestedSolver: { ...grid.solver.parameters },
    apbsVersion,
    pdb2pqrVersion: pqrVersion,
    jobId,
  };
}

/**
 * Explicit Calculate / Recalculate action. Reuses bounded request cache for
 * identical inputs (0 `submitJob` calls); otherwise runs PDB2PQR+APBS via client
 * with cancellation and stale/aborted result guards.
 */
export async function runElectrostaticsCalculation(options?: {
  runtime?: ElectrostaticsRuntime;
  clientFactory?: ClientFactory;
  forceSolver?: boolean;
  mode?: 'independent' | 'combined';
}): Promise<{ ok: boolean; grid?: ElectrostaticGridV1; fromCache?: boolean; error?: { code: string; message: string } }> {
  const runtime = options?.runtime ?? defaultElectrostaticsRuntime;
  const isCombined = options?.mode === 'combined';
  const factory = options?.clientFactory ?? defaultClientFactory;
  const generationAtEntry = activeRunId;
  let s = getStore();

  // AC6 guard: never submit or color when solver is unavailable.
  if (s.solverStatus !== 'available' || !s.capabilities?.available) {
    await checkElectrostaticsSolver({ clientFactory: factory });
    if (activeRunId !== generationAtEntry) {
      return { ok: false, error: { code: 'cancelled', message: 'Calculation superseded or cancelled during solver check' } };
    }
    s = getStore();
    if (s.solverStatus !== 'available' || !s.capabilities?.available) {
      useElectrostaticsStore.setState({
        jobStatus: 'idle',
        jobError: {
          code: 'solver_unavailable',
          message: s.solverStatusMessage || 'Electrostatics solver prerequisites are not satisfied.',
        },
      });
      return { ok: false, error: { code: 'solver_unavailable', message: s.solverStatusMessage || 'Solver unavailable' } };
    }
  }

  let prepInput: ElectrostaticPrepParamsInput;
  let solverInput: ElectrostaticSolverParamsInput;
  let info: ReturnType<ElectrostaticsRuntime['getStructureInfo']>;
  try {
    prepInput = buildPrepInput(s);
    solverInput = buildSolverInput(s);
    if (isCombined && runtime.getCombinedStructureInfo) {
      const ids = runtime.listObjects().map((o) => o.objectId);
      if (!ids.length) throw new Error('Load a protein structure before calculating electrostatic potential.');
      info = runtime.getCombinedStructureInfo(ids);
    } else {
      info = runtime.getStructureInfo(s.targetObjectId);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    useElectrostaticsStore.setState({ jobStatus: 'failed', jobError: { code: 'invalid_parameters', message } });
    return { ok: false, error: { code: 'invalid_parameters', message } };
  }

  const client = factory(s.solverUrl, s.solverToken || undefined);
  const solverVersion = s.capabilities?.versions?.apbs ?? 'unknown';
  const prepRecord = prepInput as Record<string, string | number | boolean>;
  const solverRecord = solverInput as Record<string, unknown>;
  const requestKey = electrostaticRequestCacheKey({
    structureFingerprint: info.fingerprint,
    prepParams: prepRecord,
    solverParameters: solverRecord,
    solverVersion,
  });

  // One generation token owns BOTH memory-cache-hit application and solver
  // execution; Clear / Cancel / any newer run increments activeRunId and aborts ac.
  const runId = ++activeRunId;
  const ac = new AbortController();
  activeAbort = ac;
  activeJobId = null;
  activeClient = client;
  const isRunCurrent = () => runId === activeRunId && !ac.signal.aborted;

  try {
    // Bounded request cache hit: reuse in-memory validated grid without submitJob,
    // protected by the exact same generation checks after every async boundary.
    if (!options?.forceSolver) {
      const cached = electrostaticRequestCache.lookup(requestKey, electrostaticGridStore);
      if (cached) {
        let validatedCached: ElectrostaticGridV1 | null = null;
        try {
          validatedCached = validateElectrostaticGrid(cached.grid, info.fingerprint);
        } catch {
          // Cache entry invalid -> clear request index and fall through to solver.
          electrostaticRequestCache.clear();
        }
        if (validatedCached) {
          if (!isRunCurrent()) {
            return { ok: false, error: { code: 'cancelled', message: 'Calculation superseded or cancelled before cached apply' } };
          }
          if (!isCombined && runtime.getFingerprint(info.objectId) !== info.fingerprint) {
            const message = 'Target structure changed before cached grid application (stale result rejected)';
            useElectrostaticsStore.setState({
              jobStatus: 'failed',
              jobError: { code: 'FINGERPRINT_MISMATCH', message },
            });
            if (activeRunId === runId) {
              activeAbort = null;
              activeClient = null;
              activeJobId = null;
            }
            return { ok: false, error: { code: 'FINGERPRINT_MISMATCH', message } };
          }
          useElectrostaticsStore.setState({
            jobStatus: 'running',
            jobStage: null,
            jobMessage: 'Applying cached potential grid…',
            jobError: null,
            jobId: null,
          });
          const applied = await attachGridToViewer(
            validatedCached,
            info.objectId,
            info.fingerprint,
            runtime,
            null,
            isRunCurrent,
            isCombined ? 'combined' : 'independent',
            isCombined ? (info as { objectIds?: string[] }).objectIds ?? runtime.listObjects().map((o) => o.objectId) : undefined,
          );
          if (!applied || !isRunCurrent()) {
            return { ok: false, error: { code: 'cancelled', message: 'Calculation superseded or cancelled during cached grid application' } };
          }
          if (!isCombined && runtime.getFingerprint(info.objectId) !== info.fingerprint) {
            await runtime.clearTheme({ hideAutoShownSurface: false });
            fieldRepository.release(applied.fieldKey, ES_CONTROLLER_APPLIED_OWNER);
            const message = 'Target structure changed while applying cached grid (stale result rejected)';
            useElectrostaticsStore.setState({
              applied: null,
              themeAttached: false,
              jobStatus: 'failed',
              jobError: { code: 'FINGERPRINT_MISMATCH', message },
            });
            return { ok: false, error: { code: 'FINGERPRINT_MISMATCH', message } };
          }
          applied.requestKey = requestKey;
          applied.requestedPrep = { ...prepRecord };
          applied.requestedSolver = { ...solverRecord };
          applied.sourceKind = 'solver';
          applied.sourceLabel = 'APBS solver service';
          applied.apbsVersion = validatedCached.solver.version || null;
          applied.pdb2pqrVersion =
            typeof validatedCached.provenance?.pdb2pqrVersion === 'string'
              ? validatedCached.provenance.pdb2pqrVersion
              : null;
          if (activeRunId === runId) {
            activeAbort = null;
            activeClient = null;
            activeJobId = null;
          }
          useElectrostaticsStore.setState({
            applied,
            themeAttached: true,
            staleInfo: null,
            pendingExternal: null,
            jobStatus: 'succeeded',
            jobStage: null,
            jobId: null,
            jobError: null,
            jobMessage: 'Applied cached potential grid from memory (no new solver run)',
          });
          return { ok: true, grid: validatedCached, fromCache: true };
        }
      }
    }

    useElectrostaticsStore.setState({
      jobStatus: 'submitting',
      jobStage: null,
      jobMessage: 'Submitting PDB2PQR + APBS job…',
      jobError: null,
      jobId: null,
    });

    const grid = await client.runCalculation(
      {
        structure: info.pdbText,
        format: 'pdb',
        structureFingerprint: info.fingerprint,
        prep: prepInput,
        solver: solverInput,
      },
      {
        signal: ac.signal,
        onSubmitted: ({ jobId }) => {
          activeJobId = jobId;
          if (isRunCurrent()) {
            useElectrostaticsStore.setState({ jobId });
          }
        },
        onProgress: (ev) => {
          if (!isRunCurrent()) return;
          const status =
            ev.status === 'queued' || ev.status === 'running'
              ? ev.status
              : ev.status === 'succeeded'
                ? 'succeeded'
                : 'submitting';
          useElectrostaticsStore.setState({
            jobStatus: status,
            jobStage: ev.stage ?? null,
            jobMessage: ev.message ?? null,
          });
        },
      },
    );

    // RequestId + signal guard: late completion after Cancel/newer run never applies.
    if (!isRunCurrent()) {
      return { ok: false, error: { code: 'cancelled', message: 'Calculation superseded or cancelled' } };
    }
    if (!isCombined && runtime.getFingerprint(info.objectId) !== info.fingerprint) {
      throw new ElectrostaticGridError(
        'FINGERPRINT_MISMATCH',
        'Target structure changed while solver job was running (stale result rejected)',
      );
    }

    const validated = validateElectrostaticGrid(grid, info.fingerprint);
    const jobIdAtAttach = activeJobId ?? null;
    const applied = await attachGridToViewer(
      validated,
      info.objectId,
      info.fingerprint,
      runtime,
      jobIdAtAttach,
      isRunCurrent,
      isCombined ? 'combined' : 'independent',
      isCombined ? (info as { objectIds?: string[] }).objectIds ?? runtime.listObjects().map((o) => o.objectId) : undefined,
    );
    const stillCurrentRun = isRunCurrent();
    const fpAfterAttach = runtime.getFingerprint(info.objectId);
    if (!stillCurrentRun || !applied || (!isCombined && fpAfterAttach !== info.fingerprint)) {
      if (!stillCurrentRun || !applied) {
        if (applied) fieldRepository.release(applied.fieldKey, ES_CONTROLLER_APPLIED_OWNER);
        return { ok: false, error: { code: 'cancelled', message: 'Calculation superseded or cancelled during apply' } };
      }
      fieldRepository.release(applied.fieldKey, ES_CONTROLLER_APPLIED_OWNER);
      await runtime.clearTheme({ hideAutoShownSurface: false });
      const message = 'Target structure changed while applying surface grid (stale result rejected)';
      useElectrostaticsStore.setState({
        applied: null,
        themeAttached: false,
        jobStatus: 'failed',
        jobStage: null,
        jobId: null,
        jobMessage: null,
        jobError: { code: 'FINGERPRINT_MISMATCH', message },
      });
      return { ok: false, error: { code: 'FINGERPRINT_MISMATCH', message } };
    }
    applied.requestKey = requestKey;
    applied.requestedPrep = { ...prepRecord };
    applied.requestedSolver = { ...solverRecord };
    applied.apbsVersion = validated.solver.version || null;
    applied.pdb2pqrVersion =
      typeof validated.provenance?.pdb2pqrVersion === 'string' ? validated.provenance.pdb2pqrVersion : null;

    electrostaticRequestCache.put(requestKey, applied.fieldKey, validated.cacheKey);
    if (activeRunId === runId) {
      activeAbort = null;
      activeClient = null;
      activeJobId = null;
    }
    useElectrostaticsStore.setState({
      applied,
      themeAttached: true,
      staleInfo: null,
      pendingExternal: null,
      jobStatus: 'succeeded',
      jobStage: null,
      jobId: null,
      jobError: null,
      jobMessage: 'Electrostatic potential surface applied',
    });
    return { ok: true, grid: validated, fromCache: false };
  } catch (err) {
    if (activeRunId === runId) {
      activeAbort = null;
      activeClient = null;
      activeJobId = null;
    }
    // Superseded by a newer request or explicit Cancel: never clobber newer UI state.
    if (runId !== activeRunId) {
      return { ok: false, error: { code: 'cancelled', message: 'Superseded by a newer calculation' } };
    }
    if (isAbortError(err) || ac.signal.aborted) {
      useElectrostaticsStore.setState({
        jobStatus: 'cancelled',
        jobStage: null,
        jobId: null,
        jobError: null,
        jobMessage: 'Calculation cancelled',
      });
      return { ok: false, error: { code: 'cancelled', message: 'Calculation cancelled' } };
    }
    if (err instanceof SolverUnavailableError) {
      // Invalidate any in-flight /capabilities probe started before this failure
      // so its late resolution cannot flip solverStatus back to 'available'.
      capCheckSeq++;
      useElectrostaticsStore.setState({
        solverStatus: 'unavailable',
        capabilities: {
          available: false,
          missing: err.missing,
          reasons: err.reasons,
          versions: getStore().capabilities?.versions ?? { apbs: null, pdb2pqr: null },
        },
        solverStatusMessage: err.reasons.join('; ') || err.message,
        jobStatus: 'failed',
        jobStage: null,
        jobMessage: null,
        jobError: { code: 'solver_unavailable', message: err.message },
      });
      return { ok: false, error: { code: 'solver_unavailable', message: err.message } };
    }
    const code =
      err instanceof ElectrostaticGridError
        ? err.code
        : ((err as ElectrostaticClientError | undefined)?.code ?? 'electrostatics_error');
    const message = err instanceof Error ? err.message : String(err);
    useElectrostaticsStore.setState({
      jobStatus: 'failed',
      jobStage: null,
      jobMessage: null,
      jobError: { code, message },
    });
    return { ok: false, error: { code, message } };
  }
}

/** Cancel button: request server `/cancel` first, then abort local fetches/sleeps. */
export function cancelElectrostaticsCalculation(): void {
  activeRunId++;
  const jobId = getStore().jobId || activeJobId;
  const client = activeClient;
  const ac = activeAbort;
  activeAbort = null;
  activeClient = null;
  activeJobId = null;
  if (jobId && client) {
    void client.cancelJob(jobId);
  }
  ac?.abort();
  useElectrostaticsStore.setState({
    jobStatus: 'cancelled',
    jobStage: null,
    jobId: null,
    jobError: null,
    jobMessage: 'Calculation cancelled',
  });
}

/** Recolor already-applied surface (palette/range change): ZERO network calls. */
export async function recolorElectrostaticsDisplay(
  partial: { paletteId?: PaletteId; rangeMode?: 'auto' | 'manual'; manualR?: number },
  runtime: ElectrostaticsRuntime = defaultElectrostaticsRuntime,
): Promise<boolean> {
  if (partial.paletteId !== undefined) useElectrostaticsStore.getState().setPaletteId(partial.paletteId);
  if (partial.rangeMode !== undefined) useElectrostaticsStore.getState().setRangeMode(partial.rangeMode);
  if (partial.manualR !== undefined) useElectrostaticsStore.getState().setManualR(partial.manualR);

  const s = getStore();
  const { applied } = s;
  if (!applied) return false;

  const fp = runtime.getFingerprint(applied.targetObjectId);
  if (fp !== (applied.targetFingerprint ?? applied.structureFingerprint)) {
    await runtime.clearTheme({ hideAutoShownSurface: false, targetObjectId: applied.targetObjectId });
    useElectrostaticsStore.setState({ themeAttached: false, staleInfo: STALE_PARAMS_MESSAGE });
    return false;
  }

  const paletteId = s.paletteId;
  const rangeR = effectiveRangeR(s.rangeMode, s.manualR, applied.autoRangeR);
  const nextApplied: AppliedElectrostatics = { ...applied, paletteId, rangeR };
  useElectrostaticsStore.setState({ applied: nextApplied });

  if (!s.themeAttached) return false;
  const ok = await runtime.recolorTheme({ paletteId, rangeR });
  return ok;
}

/** Clear / Disable: restore prior surface colors, domain overpaint and reps. */
export async function clearElectrostaticsSurface(
  runtime: ElectrostaticsRuntime = defaultElectrostaticsRuntime,
  options?: { layerId?: string; targetObjectId?: string },
): Promise<void> {
  if (options?.layerId || options?.targetObjectId) {
    await runtime.clearTheme({
      hideAutoShownSurface: false,
      ...(options.layerId ? { layerId: options.layerId } : {}),
      ...(options.targetObjectId ? { targetObjectId: options.targetObjectId } : {}),
    });
    const { useStudio } = await import('@/stores/studioStore');
    const remaining = electrostaticsSurfaceLayers(useStudio.getState().surfaceColoring);
    if (!remaining.length) {
      useElectrostaticsStore.setState({ applied: null, themeAttached: false });
    }
    return;
  }
  // Unconditionally invalidate any in-flight run/recall (even if store status lagged)
  // so a late solver or rehydration result can never recreate the surface.
  cancelElectrostaticsCalculation();
  sceneRecallGeneration++;
  await runtime.clearTheme({ hideAutoShownSurface: false });
  fieldRepository.releaseOwner(ES_CONTROLLER_APPLIED_OWNER);
  useElectrostaticsStore.setState({
    applied: null,
    themeAttached: false,
    staleInfo: null,
    pendingExternal: null,
    jobStatus: 'idle',
    jobStage: null,
    jobId: null,
    jobError: null,
    jobMessage: null,
  });
}

/**
 * Structure revision watcher: detaches ES theme when target structure identity
 * changes so stale potentials never stay painted on new coordinates.
 * Returns an unsubscribe function. Never calls the solver.
 */
export function watchElectrostaticsStructureChanges(
  runtime: ElectrostaticsRuntime = defaultElectrostaticsRuntime,
): () => void {
  if (!runtime.subscribeObjects) return () => {};
  let lastSig = '';
  let checking = false;
  const checkTarget = () => {
    if (checking) return;
    const currentApplied = getStore().applied;
    const targetId = currentApplied?.targetObjectId;
    const sig = signatureForTarget(runtime, targetId);
    if (sig === lastSig) return;
    lastSig = sig;
    if (!currentApplied || !targetId) return;
    if (currentApplied.mode === 'combined') return;
    checking = true;
    void (async () => {
      try {
        const fp = runtime.getFingerprint(targetId);
        if (fp !== (currentApplied.targetFingerprint ?? currentApplied.structureFingerprint)) {
          await runtime.clearTheme({ hideAutoShownSurface: false, targetObjectId: targetId });
          useElectrostaticsStore.setState({ themeAttached: false, staleInfo: STALE_PARAMS_MESSAGE });
        }
      } finally {
        checking = false;
      }
    })();
  };
  // Check immediately on mount as well: the target may have been deleted or
  // edited while the rail panel was closed/unmounted.
  checkTarget();
  return runtime.subscribeObjects(checkTarget);
}

function signatureForTarget(runtime: ElectrostaticsRuntime, targetObjectId: string | undefined): string {
  if (!targetObjectId) return 'none';
  const obj = runtime.listObjects().find((o) => o.objectId === targetObjectId);
  if (!obj) return 'missing';
  return `${obj.objectId}:${obj.revision}:${obj.atomCount}:${runtime.getFingerprint(targetObjectId) ?? ''}`;
}

/**
 * Scene recall / panel remount restore:
 * - Never calls `runtime.applyTheme` and never submits a solver job.
 * - Rehydrates the in-memory grid store from memory, IndexedDB, or the solver's
 *   already-computed binary result (`GET` metadata + `GET values.f32`), then lets
 *   domain `surfaceColoring` drive the Mol* theme through normal projection sync.
 */
interface RehydratedElectrostaticGrid {
  grid: ElectrostaticGridV1;
  storageKey: string;
}

type DomainEsColoring = ElectrostaticsSurfaceLayer;

function isDomainGridCurrent(
  grid: ElectrostaticGridV1,
  domainEs: DomainEsColoring,
  runtime: ElectrostaticsRuntime,
): boolean {
  const currentFp = domainEs.mode === 'combined' ? undefined : runtime.getFingerprint(domainEs.targetObjectId);
  return isEsGridValidForSurfaceColoring(grid, domainEs, currentFp);
}

async function rehydrateGridForDomain(
  domainEs: DomainEsColoring,
  runtime: ElectrostaticsRuntime,
  isCurrent: () => boolean,
): Promise<RehydratedElectrostaticGrid | null> {
  const claimOwner = (fieldKey: string): void => {
    fieldRepository.acquire(fieldKey, ES_CONTROLLER_APPLIED_OWNER);
  };

  const inMem = fieldRepository.peekSampler(domainEs.fieldKey);
  if (inMem) {
    if (!isCurrent()) return null;
    if (isDomainGridCurrent(inMem.grid, domainEs, runtime)) {
      claimOwner(domainEs.fieldKey);
      return { grid: inMem.grid, storageKey: domainEs.fieldKey };
    }
  }

  const loaded = await fieldRepository.loadFromCache('es', domainEs.fieldKey, {
    isCurrent,
    validate: (grid) => isDomainGridCurrent(grid, domainEs, runtime),
  });
  if (!isCurrent()) return null;
  if (loaded) {
    claimOwner(loaded.fieldKey);
    return { grid: loaded.grid, storageKey: domainEs.fieldKey };
  }

  const memNow = fieldRepository.peekSampler(domainEs.fieldKey);
  if (memNow) {
    if (!isCurrent()) return null;
    if (isDomainGridCurrent(memNow.grid, domainEs, runtime)) {
      claimOwner(domainEs.fieldKey);
      return { grid: memNow.grid, storageKey: domainEs.fieldKey };
    }
  }

  const solverUrl = domainEs.solverUrl || getStore().solverUrl;
  const jobId = domainEs.jobId;
  if (solverUrl && jobId) {
    try {
      const client = defaultClientFactory(solverUrl, getStore().solverToken || undefined);
      const snap = await client.getJob(jobId);
      if (!isCurrent()) return null;
      if (snap.status === 'succeeded' && snap.grid) {
        const values = await client.fetchJobValuesF32(jobId);
        if (!isCurrent()) return null;
        const candidate = {
          ...snap.grid,
          values: values instanceof Float32Array ? values : new Float32Array(values as ArrayLike<number>),
        } as ElectrostaticGridV1;
        if (isDomainGridCurrent(candidate, domainEs, runtime) && isCurrent()) {
          fieldRepository.register({
            kind: 'es',
            fieldKey: domainEs.fieldKey,
            grid: candidate,
            persist: false,
          });
          claimOwner(domainEs.fieldKey);
          return { grid: candidate, storageKey: domainEs.fieldKey };
        }
      }
    } catch {
      // Fall through to stale/missing state (superseded callers already returned above).
    }
  }
  void runtime;
  return null;
}

export async function handleElectrostaticsSceneRecall(
  runtime: ElectrostaticsRuntime = defaultElectrostaticsRuntime,
): Promise<void> {
  const generation = ++sceneRecallGeneration;
  const { useStudio, session } = await import('@/stores/studioStore');
  const readEsLayers = (): ElectrostaticsSurfaceLayer[] =>
    electrostaticsSurfaceLayers(normalizeSurfaceColoring(useStudio.getState().surfaceColoring));
  const esLayers = readEsLayers();
  if (!esLayers.length) {
    if (generation === sceneRecallGeneration) {
      fieldRepository.releaseOwner(ES_CONTROLLER_APPLIED_OWNER);
      useElectrostaticsStore.setState({ applied: null, themeAttached: false });
    }
    return;
  }

  const matchingCurrentLayer = (snapshotLayer: ElectrostaticsSurfaceLayer): ElectrostaticsSurfaceLayer | null => {
    if (generation !== sceneRecallGeneration) return null;
    const found = readEsLayers().find((l) => l.layerId === snapshotLayer.layerId);
    if (
      !found ||
      found.fieldKey !== snapshotLayer.fieldKey ||
      found.targetObjectId !== snapshotLayer.targetObjectId ||
      found.structureFingerprint !== snapshotLayer.structureFingerprint
    ) {
      return null;
    }
    return found;
  };

  const ready: Array<{ layer: ElectrostaticsSurfaceLayer; grid: ElectrostaticGridV1 }> = [];
  for (const snapshotLayer of esLayers) {
    const isLayerCurrent = () => matchingCurrentLayer(snapshotLayer) !== null;
    if (!electrostaticGridStore.peek(snapshotLayer.fieldKey)) {
      setSurfaceGridCacheStatus(snapshotLayer.fieldKey, 'restoring');
    }
    const rehydrated = await rehydrateGridForDomain(snapshotLayer, runtime, isLayerCurrent);
    if (!isLayerCurrent()) return;
    let latest = matchingCurrentLayer(snapshotLayer)!;

    if (rehydrated && rehydrated.storageKey !== latest.fieldKey) {
      session.rebindElectrostaticsSurfaceFieldKey(latest.fieldKey, rehydrated.storageKey);
      const after = readEsLayers().find((l) => l.layerId === snapshotLayer.layerId);
      if (after && after.fieldKey === rehydrated.storageKey) {
        latest = after;
      } else {
        // Fake runtimes in unit tests may mirror only `useStudio`; accept if still original.
        if (latest.fieldKey !== snapshotLayer.fieldKey) return;
      }
    }

    if (!rehydrated || !isDomainGridCurrent(rehydrated.grid, latest, runtime)) {
      if (!isLayerCurrent()) return;
      setSurfaceGridCacheStatus(snapshotLayer.fieldKey, 'missing', STALE_CACHE_MESSAGE);
      continue;
    }
    ready.push({ layer: { ...latest, fieldKey: rehydrated.storageKey }, grid: rehydrated.grid });
    if (getSurfaceGridCacheStatus(rehydrated.storageKey)?.state !== 'unpersisted') {
      setSurfaceGridCacheStatus(rehydrated.storageKey, 'persisted');
    }
  }

  if (generation !== sceneRecallGeneration) return;
  fieldRepository.releaseOwnerExcept(
    ES_CONTROLLER_APPLIED_OWNER,
    ready.map((r) => r.layer.fieldKey),
  );

  if (!ready.length) {
    useElectrostaticsStore.setState({ themeAttached: false, staleInfo: STALE_CACHE_MESSAGE });
    return;
  }

  const primary = ready[0]!;
  const primaryLayer = primary.layer;
  const grid = primary.grid;
  const fpNow = runtime.getFingerprint(primaryLayer.targetObjectId);
  const prev = getStore().applied;
  const rangeR = prev && prev.paletteId === primaryLayer.paletteId
    ? prev.rangeR
    : Math.max(1, -primaryLayer.domain[0], primaryLayer.domain[1]);
  const sourceKind = primaryLayer.sourceKind === 'external-dx' ? 'external-dx' : 'solver';
  const rebuilt: AppliedElectrostatics = {
    fieldKey: primaryLayer.fieldKey,
    grid,
    structureFingerprint: grid.structureFingerprint,
    targetFingerprint: primaryLayer.targetFingerprint || fpNow || grid.structureFingerprint,
    targetObjectId: primaryLayer.targetObjectId,
    objectIds: [...primaryLayer.objectIds],
    mode: primaryLayer.mode,
    sourceKind,
    sourceLabel: sourceKind === 'external-dx' ? EXTERNAL_DX_PROVENANCE : 'APBS solver service',
    paletteId: (primaryLayer.paletteId === 'blue-white-red' ? 'blue-white-red' : 'red-white-blue') as PaletteId,
    rangeR,
    autoRangeR: rangeR,
    requestKey: null,
    requestedPrep: { ...grid.prepParams },
    requestedSolver: { ...grid.solver.parameters },
    apbsVersion: sourceKind === 'solver' ? grid.solver.version || null : null,
    pdb2pqrVersion:
      sourceKind === 'solver' && typeof grid.provenance?.pdb2pqrVersion === 'string'
        ? grid.provenance.pdb2pqrVersion
        : null,
    jobId: primaryLayer.jobId ?? prev?.jobId ?? null,
  };
  useElectrostaticsStore.setState({
    applied: rebuilt,
    paletteId: rebuilt.paletteId,
    themeAttached: true,
    staleInfo: null,
    ...(rebuilt.jobId ? { jobId: rebuilt.jobId } : {}),
  });
  // Force a recolor pass so an adapter whose colorSig previously lacked the grid
  // re-evaluates now that `electrostaticGridStore` holds the grid.
  await runtime.recolorTheme({ paletteId: rebuilt.paletteId, rangeR: rebuilt.rangeR });
}

const esWatchers = new Map<ElectrostaticsRuntime, { refs: number; unsubscribe: () => void }>();

/**
 * Reference-counted structure watcher per runtime. App bootstrap and any mounted
 * Electrostatics panel (including custom test runtimes) share a single watcher
 * per runtime instance; the returned disposer releases one reference.
 */
export function ensureElectrostaticsWatcher(
  runtime: ElectrostaticsRuntime = defaultElectrostaticsRuntime,
): () => void {
  let entry = esWatchers.get(runtime);
  if (!entry) {
    entry = { refs: 0, unsubscribe: watchElectrostaticsStructureChanges(runtime) };
    esWatchers.set(runtime, entry);
  }
  entry.refs += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const cur = esWatchers.get(runtime);
    if (!cur) return;
    cur.refs -= 1;
    if (cur.refs <= 0) {
      cur.unsubscribe();
      esWatchers.delete(runtime);
    }
  };
}

export function resetElectrostaticsWatcherForTests(): void {
  for (const entry of esWatchers.values()) entry.unsubscribe();
  esWatchers.clear();
}

// Subscribe once per controller module lifetime (no network on recall).
subscribeElectrostaticsSceneRecall(() => {
  void handleElectrostaticsSceneRecall(defaultElectrostaticsRuntime).catch(() => {});
});
subscribeElectrostaticsSurfaceCleared(() => {
  activeRunId++;
  sceneRecallGeneration++;
  fieldRepository.releaseOwner(ES_CONTROLLER_APPLIED_OWNER);
  activeAbort?.abort();
  activeAbort = null;
  activeClient = null;
  activeJobId = null;
  const jobStatus = getStore().jobStatus;
  if (jobStatus === 'submitting' || jobStatus === 'queued' || jobStatus === 'running') {
    useElectrostaticsStore.setState({
      jobStatus: 'cancelled',
      jobStage: null,
      jobId: null,
      jobError: null,
      jobMessage: 'Calculation cancelled',
    });
  }
});

/** Parse external `.dx` (no solver needed) and stage confirmation banner data. */
export function prepareExternalDxImport(
  text: string,
  fileName: string,
  runtime: ElectrostaticsRuntime = defaultElectrostaticsRuntime,
): { ok: boolean; error?: string } {
  try {
    const s = getStore();
    const info = runtime.getStructureInfo(s.targetObjectId);
    const grid = parseDxGrid(text, {
      lengthUnits: 'angstrom',
      // External DX provenance is never asserted to be the target's fingerprint.
      structureFingerprint: 'unassigned',
      prepParams: buildPrepInput(s) as Record<string, string | number | boolean>,
      solverVersion: 'not-asserted',
      solverParameters: {},
      provenance: {
        generator: 'external-openDx-import',
        inputFormat: 'OpenDX',
        dxLengthUnits: 'angstrom',
        sourceUnverified: true,
      },
    });
    const validated = validateElectrostaticGrid(grid);
    const box = gridBoundingBox(validated);
    const boxFraction = gridCoversBoxFraction(box, info.bounds);
    const fmtBox = (v: readonly number[]) => v.map((n) => Number(n.toFixed(3))).join(', ');
    const warning =
      `Grid origin [${fmtBox(box.min)}] Å, dimensions [${validated.dimensions.join(', ')}], ` +
      `spacing [${fmtBox(validated.spacing)}] Å covers ${(boxFraction * 100).toFixed(1)}% of structure bounding box. ` +
      `External grids are not verified against this structure by a solver.`;
    useElectrostaticsStore.getState().setPendingExternal({
      grid: validated,
      fileName,
      targetObjectId: info.objectId,
      targetFingerprint: info.fingerprint,
      boxFraction,
      origin: box.min,
      dimensions: [...validated.dimensions] as [number, number, number],
      warning,
    });
    return { ok: true };
  } catch (err) {
    useElectrostaticsStore.getState().setPendingExternal(null);
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

/** Apply staged external `.dx` after user confirmation. Works with solver offline. */
export async function applyExternalDxImport(
  confirmed: boolean,
  runtime: ElectrostaticsRuntime = defaultElectrostaticsRuntime,
): Promise<{ ok: boolean; error?: string }> {
  const pending = getStore().pendingExternal;
  if (!pending) return { ok: false, error: 'No external .dx grid is staged.' };
  if (!confirmed) return { ok: false, error: 'Confirm that the grid matches the loaded structure first.' };

  // External DX apply follows the same generation ownership as solver/cache-hit runs:
  // Clear, Cancel or any newer run invalidates a pending DX apply.
  const runId = ++activeRunId;
  const ac = new AbortController();
  activeAbort = ac;
  activeJobId = null;
  activeClient = null;
  const isRunCurrent = () => runId === activeRunId && !ac.signal.aborted;

  try {
    const info = runtime.getStructureInfo(pending.targetObjectId);
    const fpNow = runtime.getFingerprint(info.objectId) ?? info.fingerprint;
    if (pending.targetFingerprint && fpNow !== pending.targetFingerprint) {
      throw new ElectrostaticGridError(
        'FINGERPRINT_MISMATCH',
        `Target structure changed after external .dx staging ('${pending.targetFingerprint}' -> '${fpNow}')`,
      );
    }
    const validated = validateElectrostaticGrid(pending.grid);
    // Snapshot requested params BEFORE awaiting attach so a draft validation
    // failure cannot throw after the theme has already been applied.
    let requestedPrep: Record<string, string | number | boolean>;
    let requestedSolver: Record<string, unknown>;
    try {
      requestedPrep = { ...(buildPrepInput(getStore()) as Record<string, string | number | boolean>) };
    } catch {
      requestedPrep = { ...(validated.prepParams as Record<string, string | number | boolean>) };
    }
    try {
      requestedSolver = { ...(buildSolverInput(getStore()) as Record<string, unknown>) };
    } catch {
      requestedSolver = { ...(validated.solver.parameters as Record<string, unknown>) };
    }

    if (!isRunCurrent()) {
      return { ok: false, error: 'External .dx application superseded or cancelled' };
    }
    const applied = await attachGridToViewer(validated, info.objectId, fpNow, runtime, null, isRunCurrent);
    if (!applied || !isRunCurrent()) {
      return { ok: false, error: 'External .dx application superseded or cancelled' };
    }
    if (runtime.getFingerprint(info.objectId) !== fpNow) {
      fieldRepository.release(applied.fieldKey, ES_CONTROLLER_APPLIED_OWNER);
      await runtime.clearTheme({ hideAutoShownSurface: false });
      const message = 'Target structure changed while applying external .dx (stale result rejected)';
      useElectrostaticsStore.setState({
        applied: null,
        themeAttached: false,
        jobStatus: 'failed',
        jobStage: null,
        jobId: null,
        jobMessage: null,
        jobError: { code: 'FINGERPRINT_MISMATCH', message },
      });
      return { ok: false, error: message };
    }
    applied.sourceKind = 'external-dx';
    applied.sourceLabel = EXTERNAL_DX_PROVENANCE;
    applied.fileName = pending.fileName;
    applied.apbsVersion = null;
    applied.pdb2pqrVersion = null;
    const { session } = await import('@/stores/studioStore');
    session.setFieldReport(applied.fieldKey, createExternalDxReport(validated, { fileName: pending.fileName }));
    applied.requestKey = null;
    applied.requestedPrep = requestedPrep;
    applied.requestedSolver = requestedSolver;
    if (activeRunId === runId) {
      activeAbort = null;
      activeClient = null;
      activeJobId = null;
    }
    useElectrostaticsStore.setState({
      applied,
      themeAttached: true,
      staleInfo: null,
      pendingExternal: null,
      jobStatus: 'idle',
      jobStage: null,
      jobId: null,
      jobError: null,
      jobMessage: null,
    });
    return { ok: true };
  } catch (err) {
    if (activeRunId === runId) {
      activeAbort = null;
      activeClient = null;
      activeJobId = null;
    }
    const message = err instanceof Error ? err.message : String(err);
    // Superseded by Clear / Cancel / a newer run: never clobber cleared or newer state.
    if (runId !== activeRunId) {
      return { ok: false, error: message };
    }
    if (isAbortError(err) || ac.signal.aborted) {
      useElectrostaticsStore.setState({
        jobStatus: 'cancelled',
        jobStage: null,
        jobId: null,
        jobError: null,
        jobMessage: 'External .dx application cancelled',
      });
      return { ok: false, error: message };
    }
    const code = err instanceof ElectrostaticGridError ? err.code : 'EXTERNAL_GRID_ERROR';
    useElectrostaticsStore.setState({ jobError: { code, message }, jobStatus: 'failed' });
    return { ok: false, error: message };
  }
}

/** Exported for tests/diagnostics (theme name assertion without adapter import). */
export const ELECTROSTATICS_THEME_REGISTRY_NAME = ELECTROSTATICS_THEME_NAME;
export const DEFAULT_PALETTE_ID = DEFAULT_ELECTROSTATICS_PALETTE;

/** Test helper: cancel anything in flight and reset store + caches cleanly. */
export function resetElectrostaticsStateForTests(): void {
  activeRunId++;
  sceneRecallGeneration++;
  capCheckSeq++;
  activeAbort?.abort();
  activeAbort = null;
  activeClient = null;
  activeJobId = null;
  resetElectrostaticsWatcherForTests();
  fieldRepository.releaseOwner(ES_CONTROLLER_APPLIED_OWNER);
  electrostaticGridStore.clear();
  electrostaticRequestCache.clear();
  resetSurfaceGridStatusForTests();
  useElectrostaticsStore.setState({
    solverStatus: 'idle',
    capabilities: null,
    solverStatusMessage: null,
    targetObjectId: null,
    forcefield: 'AMBER',
    ph: 7,
    dropWater: true,
    pdie: 2,
    sdie: 78.54,
    ionicStrength: 0.15,
    temperature: 298.15,
    dimeText: '65, 65, 65',
    fglenText: '',
    cglenText: '',
    paletteId: DEFAULT_ELECTROSTATICS_PALETTE,
    rangeMode: 'auto',
    manualR: 5,
    showLegend: true,
    jobStatus: 'idle',
    jobStage: null,
    jobMessage: null,
    jobId: null,
    jobError: null,
    applied: null,
    themeAttached: false,
    staleInfo: null,
    pendingExternal: null,
    solverToken: '',
  });
  resetElectrostaticsThemeCoverage();
}
