/**
 * Framework-agnostic controller orchestrating electrostatics solver jobs,
 * bounded caches, theme application/recolor, staleness and external `.dx`
 * imports (PR-E4b). All network access goes through `ElectrostaticsClient`;
 * solver runs happen ONLY on explicit Calculate/Recalculate calls — never on
 * panel mount, scene load or scene recall.
 */
import {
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
} from './sampling';
import { subscribeElectrostaticsSceneRecall } from './lifecycle';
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

export const STALE_PARAMS_MESSAGE = 'Structure or parameters changed — Recalculate';
export const STALE_CACHE_MESSAGE = 'Cached potential grid not available or structure changed — Recalculate';
export const EXTERNAL_DX_PROVENANCE = 'External OpenDX grid (user-imported)';

export type ClientFactory = (baseUrl: string, token?: string) => ElectrostaticsClient;

const defaultClientFactory: ClientFactory = (baseUrl, token) =>
  new ElectrostaticsClient({ baseUrl, token });

let capCheckSeq = 0;
let activeRunId = 0;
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

/** True when prep/solver inputs changed since `applied` (palette/range excluded). */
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

/** Check whether currently applied target structure fingerprint still matches. */
export function isAppliedStructureCurrent(runtime: ElectrostaticsRuntime = defaultElectrostaticsRuntime): boolean {
  const { applied } = getStore();
  if (!applied) return true;
  const fp = runtime.getFingerprint(applied.targetObjectId);
  return fp !== null && fp === applied.structureFingerprint;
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

function autoRangeFromGrid(fieldKey: string, grid: ElectrostaticGridV1): number {
  const sampler = electrostaticGridStore.peek(fieldKey);
  if (sampler) return Math.max(Math.abs(sampler.min), Math.abs(sampler.max)) || 5;
  let m = 0;
  for (let i = 0; i < grid.values.length; i++) {
    const a = Math.abs(grid.values[i] as number);
    if (a > m) m = a;
  }
  return m || 5;
}

async function attachGridToViewer(
  grid: ElectrostaticGridV1,
  targetObjectId: string,
  structureFingerprint: string,
  runtime: ElectrostaticsRuntime,
  jobId: string | null = null,
): Promise<AppliedElectrostatics> {
  const s = getStore();
  const fieldKey = electrostaticGridStore.put(grid);
  const autoRangeR = autoRangeFromGrid(fieldKey, grid);
  const rangeR = effectiveRangeR(s.rangeMode, s.manualR, autoRangeR);
  const res = await runtime.applyTheme({
    grid,
    objectIds: [targetObjectId],
    paletteId: s.paletteId,
    rangeR,
  });
  const appliedIds = res.objectIds.length ? res.objectIds : [targetObjectId];

  const sourceKind = grid.provenance?.generator === 'external-openDx-import' ? 'external-dx' : 'solver';
  const apbsVersion = sourceKind === 'solver' ? grid.solver.version || null : null;
  const pqrVersion =
    sourceKind === 'solver' && typeof grid.provenance?.pdb2pqrVersion === 'string'
      ? grid.provenance.pdb2pqrVersion
      : null;

  return {
    fieldKey,
    grid,
    structureFingerprint,
    targetObjectId,
    objectIds: [...appliedIds],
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
}): Promise<{ ok: boolean; grid?: ElectrostaticGridV1; fromCache?: boolean; error?: { code: string; message: string } }> {
  const runtime = options?.runtime ?? defaultElectrostaticsRuntime;
  const factory = options?.clientFactory ?? defaultClientFactory;
  let s = getStore();

  // AC6 guard: never submit or color when solver is unavailable.
  if (s.solverStatus !== 'available' || !s.capabilities?.available) {
    await checkElectrostaticsSolver({ clientFactory: factory });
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
    info = runtime.getStructureInfo(s.targetObjectId);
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

  // Bounded request cache hit: reuse in-memory validated grid without submitJob.
  if (!options?.forceSolver) {
    const cached = electrostaticRequestCache.lookup(requestKey, electrostaticGridStore);
    if (cached) {
      try {
        const grid = validateElectrostaticGrid(cached.grid, info.fingerprint);
        const applied = await attachGridToViewer(grid, info.objectId, info.fingerprint, runtime);
        applied.requestKey = requestKey;
        applied.requestedPrep = { ...prepRecord };
        applied.requestedSolver = { ...solverRecord };
        applied.sourceKind = 'solver';
        applied.sourceLabel = 'APBS solver service';
        applied.apbsVersion = grid.solver.version || null;
        applied.pdb2pqrVersion =
          typeof grid.provenance?.pdb2pqrVersion === 'string' ? grid.provenance.pdb2pqrVersion : null;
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
        return { ok: true, grid, fromCache: true };
      } catch (err) {
        // Cache entry invalid -> clear request index and fall through to solver.
        void err;
        electrostaticRequestCache.clear();
      }
    }
  }

  const runId = ++activeRunId;
  const ac = new AbortController();
  activeAbort = ac;
  activeJobId = null;
  activeClient = client;

  useElectrostaticsStore.setState({
    jobStatus: 'submitting',
    jobStage: null,
    jobMessage: 'Submitting PDB2PQR + APBS job…',
    jobError: null,
    jobId: null,
  });

  try {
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
          if (runId === activeRunId && !ac.signal.aborted) {
            useElectrostaticsStore.setState({ jobId });
          }
        },
        onProgress: (ev) => {
          if (runId !== activeRunId || ac.signal.aborted) return;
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
    if (runId !== activeRunId || ac.signal.aborted) {
      return { ok: false, error: { code: 'cancelled', message: 'Calculation superseded or cancelled' } };
    }

    const validated = validateElectrostaticGrid(grid, info.fingerprint);
    const applied = await attachGridToViewer(validated, info.objectId, info.fingerprint, runtime, grid.cacheKey ? (activeJobId ?? null) : null);
    applied.requestKey = requestKey;
    applied.requestedPrep = { ...prepRecord };
    applied.requestedSolver = { ...solverRecord };
    applied.apbsVersion = validated.solver.version || null;
    applied.pdb2pqrVersion =
      typeof validated.provenance?.pdb2pqrVersion === 'string' ? validated.provenance.pdb2pqrVersion : null;

    electrostaticRequestCache.put(requestKey, applied.fieldKey, validated.cacheKey);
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
    if (activeRunId === runId) {
      activeAbort = null;
      activeClient = null;
      activeJobId = null;
    }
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
  if (fp !== applied.structureFingerprint) {
    await runtime.clearTheme({ hideAutoShownSurface: false });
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
): Promise<void> {
  if (getStore().jobStatus === 'submitting' || getStore().jobStatus === 'queued' || getStore().jobStatus === 'running') {
    cancelElectrostaticsCalculation();
  }
  await runtime.clearTheme({ hideAutoShownSurface: true });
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
    checking = true;
    void (async () => {
      try {
        const fp = runtime.getFingerprint(targetId);
        if (fp !== currentApplied.structureFingerprint) {
          await runtime.clearTheme({ hideAutoShownSurface: false });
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
  return obj ? `${obj.objectId}:${obj.revision}:${obj.atomCount}` : 'missing';
}

/**
 * Scene recall: re-applies cached grid coloring ONLY when fingerprint unchanged
 * and grid still in bounded LRU cache; otherwise explicit stale state. NEVER
 * submits a solver job and never reads grid arrays from scene JSON.
 */
export async function handleElectrostaticsSceneRecall(
  runtime: ElectrostaticsRuntime = defaultElectrostaticsRuntime,
): Promise<void> {
  const { applied } = getStore();
  if (!applied) return;
  const fp = runtime.getFingerprint(applied.targetObjectId);
  const cachedEntry = electrostaticGridStore.peek(applied.fieldKey);
  if (fp && fp === applied.structureFingerprint && cachedEntry && cachedEntry.grid.cacheKey === applied.grid.cacheKey) {
    const rangeR = applied.rangeR;
    await runtime.applyTheme({
      grid: cachedEntry.grid,
      objectIds: applied.objectIds.length ? applied.objectIds : [applied.targetObjectId],
      paletteId: applied.paletteId,
      rangeR,
    });
    useElectrostaticsStore.setState({ themeAttached: true, staleInfo: null });
    return;
  }

  await runtime.clearTheme({ hideAutoShownSurface: false });
  useElectrostaticsStore.setState({ themeAttached: false, staleInfo: STALE_CACHE_MESSAGE });
}

// Subscribe once per controller module lifetime (no network on recall).
subscribeElectrostaticsSceneRecall(() => {
  void handleElectrostaticsSceneRecall(defaultElectrostaticsRuntime).catch(() => {});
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
      structureFingerprint: info.fingerprint,
      prepParams: buildPrepInput(s) as Record<string, string | number | boolean>,
      solverVersion: 'not-asserted',
      solverParameters: {},
      provenance: {
        generator: 'external-openDx-import',
        inputFormat: 'OpenDX',
        dxLengthUnits: 'angstrom',
      },
    });
    const validated = validateElectrostaticGrid(grid, info.fingerprint);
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
  try {
    const info = runtime.getStructureInfo(pending.targetObjectId);
    const validated = validateElectrostaticGrid(pending.grid, info.fingerprint);
    const applied = await attachGridToViewer(validated, info.objectId, info.fingerprint, runtime);
    applied.sourceKind = 'external-dx';
    applied.sourceLabel = EXTERNAL_DX_PROVENANCE;
    applied.fileName = pending.fileName;
    applied.apbsVersion = null;
    applied.pdb2pqrVersion = null;
    applied.requestKey = null;
    applied.requestedPrep = { ...(buildPrepInput(getStore()) as Record<string, string | number | boolean>) };
    applied.requestedSolver = { ...(buildSolverInput(getStore()) as Record<string, unknown>) };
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
    const code = err instanceof ElectrostaticGridError ? err.code : 'EXTERNAL_GRID_ERROR';
    const message = err instanceof Error ? err.message : String(err);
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
  capCheckSeq++;
  activeAbort?.abort();
  activeAbort = null;
  activeClient = null;
  activeJobId = null;
  electrostaticGridStore.clear();
  electrostaticRequestCache.clear();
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
}
