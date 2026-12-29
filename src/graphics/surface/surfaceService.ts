/**
 * SurfaceService: domain compute and surfaceColoring state orchestration.
 *
 * Explicit dependencies are injected by StudioSession. This module has no React
 * or Mol* imports; pure layer transition decisions live in domain/surface/plan.
 */
import type { AtomRecord, AtomSelection } from '../../domain/atoms';
import { findObject, type DomainState } from '../../domain/state';
import {
  DEFAULT_HYDROPHOBICITY_SCALE_ID,
  HydrophobicityMapCache,
  idleHydrophobicityStatus,
  hydrophobicityStructureFingerprint,
  isMlpScaleId,
  normalizeHydrophobicityRange,
  defaultPaletteForScale,
  defaultRangeForScale,
  computeHydrophobicityColorGroups,
  getHydrophobicityScale,
  type HydrophobicityPaletteId,
  type HydrophobicitySurfaceRequest,
  type HydrophobicitySurfaceStatus,
} from '../../domain/hydrophobicityScales';
import { isMlpFieldConsistentWithKey, type MlpField } from '../../domain/mlpField';
import { isMlpCancelledError, mlpCancelledError, planMlpField } from '../../domain/mlpFieldJob';
import {
  createMlpComputeRunner,
  type MlpComputeRunner,
  type MlpComputeRun,
} from '../../engine/mlpFieldClient';
import type { MlpComputeStatus } from '../../stores/mlpComputeStatus';
import {
  getSurfaceGridCacheStatus,
  setSurfaceGridCacheStatus,
  setSurfaceGridCacheStatusIfCurrent,
} from '../../persistence/surfaceGridStatus';
import {
  ElectrostaticGridError,
  createExternalDxReport,
  normalizeFieldReport,
  validateElectrostaticGrid,
  type ElectrostaticGridV1,
} from '../../domain/electrostatics';
import type { PaletteId } from '../electrostatics/palette';
import { emitElectrostaticsSurfaceCleared } from '../electrostatics/lifecycle';
import {
  VIEW_SURFACE_OWNER,
  fieldRepository,
} from '../fields/fieldRepository';
import {
  cloneSurfaceColoring,
  combinedEsLayerId,
  combinedHydroLayerId,
  electrostaticsSurfaceLayers,
  esLayerIdForObject,
  firstSurfaceLayer,
  hydroLayerIdForObject,
  hydrophobicitySurfaceLayers,
  isSurfaceLayerRevisionCurrent,
  normalizeSurfaceColoring,
  surfaceLayerFieldKey,
  surfaceLayerFieldOwner,
  type ElectrostaticsSurfaceLayer,
  type HydrophobicitySurfaceLayer,
  type SurfaceColoringState,
  type SurfaceComputeMode,
  type SurfaceLayerState,
} from '../../domain/surfaceColoring';
import {
  isSurfaceLayerStaleInDomain,
  patchSurfaceLayerInColoring,
  recolorElectrostaticsLayerInColoring,
  removeSurfaceLayersMatching,
  setActiveSurfaceLayerInColoring,
  setSurfaceLayerVisibilityInColoring,
  type SurfaceLayerPatch,
} from '../../domain/surface/plan';
import type { ViewerPort } from '../../engine/types';

export interface MlpCommitParams {
  jobId: string;
  scaleId: string;
  paletteId: HydrophobicityPaletteId;
  range: [number, number];
  objectIds: string[];
  target: 'all' | 'selection';
  targetKeys: Record<string, string[]>;
  targetFingerprint: string;
  surfaceType: 'molecular-surface' | 'gaussian-surface';
  probeRadius: number;
  opacity: number;
  showLegend: boolean;
  layerId?: string;
  mode?: SurfaceComputeMode;
  participants?: HydrophobicitySurfaceLayer['participants'];
  replaceLayerIds?: string[];
}

interface MlpJobToken {
  jobId: string;
  objectId: string;
  objectRevision: number;
  selectionSignature: string;
  projectEpoch: number;
  lastProgress: number;
  commit: MlpCommitParams;
}

let mlpJobSeqCounter = 0;

function mlpSelectionSignature(selection: AtomSelection): string {
  const parts: string[] = [];
  for (const [objectId, keys] of selection.entries()) {
    if (keys.size > 0) parts.push(`${objectId}:${Array.from(keys).sort().join(',')}`);
  }
  parts.sort();
  return parts.join('|');
}

export interface SurfaceServiceDeps {
  getDomain: () => DomainState;
  runDomainMutation: (fn: (work: DomainState) => boolean, undoable?: boolean) => boolean;
  getViewer: () => ViewerPort | null;
  publish: () => void;
  scheduleViewerSync: () => void;
  syncFieldOwnership: () => void;
  getProjectEpoch: () => number;
  getElectrostaticsFingerprintForObject: (objectId: string) => string | null;
  setMlpComputeStatus: (status: MlpComputeStatus) => void;
  getMlpComputeStatus: () => MlpComputeStatus;
  mlpComputeRunner?: MlpComputeRunner;
}

const IDLE_MLP_COMPUTE_STATUS: MlpComputeStatus = Object.freeze({ phase: 'idle', jobId: null, progress: 0 });

const HYDROPHOBICITY_PALETTE_IDS = new Set<string>(['lipophilicity', 'blue-red', 'gold-teal']);

function prevSurfaceTypeOf(layer: SurfaceLayerState | null | undefined): 'molecular-surface' | 'gaussian-surface' {
  return layer ? layer.surfaceType : 'molecular-surface';
}
function prevProbeRadiusOf(layer: SurfaceLayerState | null | undefined): number {
  return layer ? layer.probeRadius : 1.4;
}
function prevOpacityOf(layer: SurfaceLayerState | null | undefined): number {
  return layer ? layer.opacity : 1;
}

export class SurfaceService {
  private readonly deps: SurfaceServiceDeps;
  private hydrophobMapCache = new HydrophobicityMapCache();
  private mlpComputeRunner: MlpComputeRunner;
  private mlpActiveJob: { token: MlpJobToken; run: MlpComputeRun } | null = null;
  private readonly mlpJobStats = { started: 0, committed: 0, cancelled: 0, droppedStale: 0 };
  private disposed = false;

  constructor(deps: SurfaceServiceDeps) {
    this.deps = deps;
    this.mlpComputeRunner = deps.mlpComputeRunner ?? createMlpComputeRunner();
  }

  attach(): void {
    this.disposed = false;
  }

  dispose(): void {
    this.cancelActiveMlpJob();
    this.hydrophobMapCache.clear();
    this.disposed = true;
  }

  private getDomain(): DomainState {
    return this.deps.getDomain();
  }

  setMlpComputeRunner(runner: MlpComputeRunner | null): void {
    this.cancelActiveMlpJob();
    this.mlpComputeRunner = runner ?? createMlpComputeRunner();
  }

  onDomainCommitted(next: DomainState): void {
    if (this.disposed) return;
    if (this.mlpActiveJob && !this.isMlpJobTokenCurrent(this.mlpActiveJob.token, next)) {
      this.cancelActiveMlpJob();
    }
  }

  mlpTargetAtomsForColoring(coloring: HydrophobicitySurfaceLayer): AtomRecord[] {
    const out: AtomRecord[] = [];
    for (const obj of this.getDomain().objects) {
      const rawKeys = coloring.targetKeys[obj.id];
      if (!rawKeys || !rawKeys.length) continue;
      const keySet = new Set(rawKeys);
      for (const atom of obj.atoms) if (keySet.has(atom.key)) out.push(atom);
    }
    return out;
  }

  /** Cross-project / cross-structure guard for MLP field reuse on a domain layer. */
  isMlpColoringTargetCurrent(coloring: HydrophobicitySurfaceLayer): boolean {
    if (!coloring.targetFingerprint) return true;
    return hydrophobicityStructureFingerprint(this.mlpTargetAtomsForColoring(coloring)) === coloring.targetFingerprint;
  }

  /** Currency guard for active ES layer field pinning (stale grids never pinned to active view). */
  isEsLayerTargetCurrent(layer: ElectrostaticsSurfaceLayer): boolean {
    if (!layer.targetObjectId || !this.getDomain().objects.some((o) => o.id === layer.targetObjectId)) {
      return false;
    }
    if (!layer.targetFingerprint) return true;
    return this.deps.getElectrostaticsFingerprintForObject(layer.targetObjectId) === layer.targetFingerprint;
  }

  async setHydrophobicitySurface(
    request: HydrophobicitySurfaceRequest = {},
  ): Promise<HydrophobicitySurfaceStatus> {
    if (this.disposed) return this.getHydrophobicitySurface();
    const scale = getHydrophobicityScale(request.scaleId ?? DEFAULT_HYDROPHOBICITY_SCALE_ID);
    const paletteId: HydrophobicityPaletteId =
      request.paletteId && HYDROPHOBICITY_PALETTE_IDS.has(request.paletteId)
        ? request.paletteId
        : defaultPaletteForScale(scale.id);
    const range = normalizeHydrophobicityRange(request.range ?? defaultRangeForScale(scale.id));
    const target = request.target ?? 'all';
    const mode: SurfaceComputeMode = request.mode === 'combined' ? 'combined' : 'independent';
    const state = this.getDomain();
    const explicitIds = request.objectIds ? new Set(request.objectIds) : null;

    const targetKeys: Record<string, string[]> = {};
    for (const obj of state.objects) {
      if (explicitIds ? !explicitIds.has(obj.id) : target === 'all' && state.objectVisible.get(obj.id) === false) continue;
      const sel = target === 'selection' ? state.currentSelection.get(obj.id) : null;
      if (target === 'selection' && (!sel || sel.size === 0)) continue;
      const keys: string[] = [];
      for (const atom of obj.atoms) {
        if (!atom.isPolymer || atom.isSolvent) continue;
        if (sel && !sel.has(atom.key)) continue;
        keys.push(atom.key);
      }
      if (keys.length) targetKeys[obj.id] = keys;
    }

    const objectIds = Object.keys(targetKeys);
    if (objectIds.length === 0) {
      throw new Error(
        target === 'selection'
          ? 'Current selection contains no polymer residues. Select polymer residues before enabling hydrophobicity.'
          : 'No visible polymer objects available for hydrophobicity surface.',
      );
    }

    const prevColoring = state.surfaceColoring;
    const prevLayer =
      firstSurfaceLayer(prevColoring, 'hydrophobicity') ??
      hydrophobicitySurfaceLayers(prevColoring)[0] ??
      null;
    const surfaceType = request.surfaceType ?? prevSurfaceTypeOf(prevLayer);
    const probeRadius = request.probeRadius ?? prevProbeRadiusOf(prevLayer);
    const opacity = request.opacity ?? prevOpacityOf(prevLayer);
    const showLegend = request.showLegend ?? prevLayer?.showLegend ?? true;

    const atomsForKeys = (keysByObj: Record<string, string[]>): AtomRecord[] => {
      const out: AtomRecord[] = [];
      for (const obj of state.objects) {
        const keys = keysByObj[obj.id];
        if (!keys) continue;
        const keySet = new Set(keys);
        for (const atom of obj.atoms) if (keySet.has(atom.key)) out.push(atom);
      }
      return out;
    };

    interface HydroDraft {
      layerId: string;
      ids: string[];
      keys: Record<string, string[]>;
      atoms: AtomRecord[];
      participants: HydrophobicitySurfaceLayer['participants'];
    }
    const drafts: HydroDraft[] = [];
    const mlpOpts = {
      ...(request.maxGridBytes !== undefined ? { maxGridBytes: request.maxGridBytes } : {}),
      ...(request.spacing !== undefined ? { spacing: request.spacing } : {}),
      ...(request.maxDistance !== undefined ? { maxDistance: request.maxDistance } : {}),
      ...(request.gridMargin !== undefined ? { gridMargin: request.gridMargin } : {}),
    };

    if (mode === 'combined') {
      const combinedAtoms = atomsForKeys(targetKeys);
      drafts.push({
        layerId: combinedHydroLayerId(scale.id, objectIds),
        ids: [...objectIds],
        keys: targetKeys,
        atoms: combinedAtoms,
        participants: objectIds.map((id) => ({
          objectId: id,
          revision: findObject(state, id)!.revision,
          fingerprint: hydrophobicityStructureFingerprint(atomsForKeys({ [id]: targetKeys[id]! })),
        })),
      });
    } else {
      for (const objId of objectIds) {
        const obj = findObject(state, objId)!;
        const subKeys = { [objId]: targetKeys[objId]! };
        drafts.push({
          layerId: hydroLayerIdForObject(scale.id, objId),
          ids: [objId],
          keys: subKeys,
          atoms: atomsForKeys(subKeys),
          participants: [{ objectId: objId, revision: obj.revision }],
        });
      }
    }

    const draftIds = drafts.map((d) => d.layerId);
    const replaceIdsBase = (request.replaceLayerIds ?? []).filter((id) => !draftIds.includes(id));

    if (isMlpScaleId(scale.id)) {
      // Validate budget/geometry synchronously for every draft before starting any worker job.
      for (const d of drafts) planMlpField(d.atoms, mlpOpts);
      // Sequential jobs share the single worker slot without superseding each other.
      for (let i = 0; i < drafts.length; i++) {
        const d = drafts[i]!;
        await this.startMlpSurfaceJob(
          {
            scaleId: scale.id,
            paletteId,
            range: [range[0], range[1]],
            objectIds: d.ids,
            target,
            targetKeys: d.keys,
            surfaceType,
            probeRadius,
            opacity,
            showLegend,
            layerId: d.layerId,
            mode,
            participants: d.participants,
            replaceLayerIds: i === 0 ? replaceIdsBase : [],
          },
          d.atoms,
          mlpOpts,
        );
      }
      return this.getHydrophobicitySurface();
    }

    this.cancelActiveMlpJob();

    this.deps.runDomainMutation((work) => {
      const sc = cloneSurfaceColoring(work.surfaceColoring);
      for (const id of replaceIdsBase) delete sc.layers[id];
      for (const d of drafts) {
        sc.layers[d.layerId] = {
          kind: 'hydrophobicity',
          layerId: d.layerId,
          scaleId: scale.id,
          paletteId,
          domain: [range[0], range[1]],
          objectIds: [...d.ids],
          target,
          targetKeys: { ...d.keys },
          surfaceType,
          probeRadius,
          opacity,
          visible: true,
          mode,
          participants: d.participants,
          showLegend,
        };
      }
      sc.activeLayerId = draftIds[draftIds.length - 1] ?? sc.activeLayerId ?? null;
      work.surfaceColoring = sc;
      return true;
    }, true);
    fieldRepository.releaseOwner(VIEW_SURFACE_OWNER);
    return this.getHydrophobicitySurface();
  }

  /**
   * Validate budget/geometry synchronously (before any grid allocation or job
   * post), supersede any previous in-flight MLP job, then compute in a Worker.
   * Rejects with an `AbortError` when cancelled or superseded without touching
   * the existing surfaceColoring or grid store.
   */
  private async startMlpSurfaceJob(
    params: Omit<MlpCommitParams, 'jobId' | 'targetFingerprint'>,
    targetAtoms: readonly AtomRecord[],
    planOptions: Parameters<typeof planMlpField>[1],
  ): Promise<HydrophobicitySurfaceStatus> {
    const plan = planMlpField(targetAtoms, planOptions);
    this.cancelActiveMlpJob();

    const jobId = `mlp-job-${++mlpJobSeqCounter}`;
    const targetObject = findObject(this.getDomain(), params.objectIds[0]!);
    const token: MlpJobToken = {
      jobId,
      objectId: params.objectIds[0]!,
      objectRevision: targetObject?.revision ?? -1,
      selectionSignature: mlpSelectionSignature(this.getDomain().currentSelection),
      projectEpoch: this.deps.getProjectEpoch(),
      lastProgress: 0,
      commit: { ...params, jobId, targetFingerprint: hydrophobicityStructureFingerprint(targetAtoms) },
    };

    const run = this.mlpComputeRunner(
      { jobId, plan },
      {
        onProgress: (fraction) => {
          if (this.mlpActiveJob?.token.jobId !== jobId) return;
          if (!Number.isFinite(fraction)) return;
          const clamped = Math.min(1, Math.max(0, fraction));
          const next = Math.max(token.lastProgress, clamped);
          if (next === token.lastProgress) return;
          token.lastProgress = next;
          this.deps.setMlpComputeStatus({
            phase: 'running',
            jobId,
            progress: next,
            objectId: token.objectId,
          });
        },
      },
    );

    this.mlpActiveJob = { token, run };
    this.mlpJobStats.started += 1;
    this.deps.setMlpComputeStatus({ phase: 'running', jobId, progress: 0, objectId: token.objectId });

    let field: MlpField;
    try {
      field = await run.promise;
    } catch (err) {
      const wasCurrent = this.mlpActiveJob?.token.jobId === jobId;
      if (wasCurrent) {
        this.mlpActiveJob = null;
        if (isMlpCancelledError(err)) this.mlpJobStats.cancelled += 1;
        this.deps.setMlpComputeStatus(IDLE_MLP_COMPUTE_STATUS);
      }
      if (!wasCurrent && !isMlpCancelledError(err)) throw mlpCancelledError();
      if (isMlpCancelledError(err)) throw err;
      throw err;
    }

    if (
      this.mlpActiveJob?.token.jobId !== jobId ||
      !this.isMlpJobTokenCurrent(token, this.getDomain())
    ) {
      if (this.mlpActiveJob?.token.jobId === jobId) {
        this.mlpActiveJob = null;
        this.deps.setMlpComputeStatus(IDLE_MLP_COMPUTE_STATUS);
      }
      this.mlpJobStats.droppedStale += 1;
      throw mlpCancelledError();
    }

    // Valid result: clear active token first so commitDomain's guard does not
    // self-cancel, then atomically store/pin/persist and apply surfaceColoring.
    this.mlpActiveJob = null;
    return this.commitMlpFieldResult(field, token.commit);
  }

  /**
   * Single handoff point for a completed, staleness-verified MLP field into
   * #65 `fieldRepository` (registration, cache persistence and ownership) plus
   * domain `surfaceColoring`. `syncFieldOwnership` in `commitDomain` diffs and
   * releases the superseded field for view/history owners.
   */
  commitMlpFieldResult(field: MlpField, params: MlpCommitParams): HydrophobicitySurfaceStatus {
    if (this.disposed) return this.getHydrophobicitySurface();
    const mode: SurfaceComputeMode = params.mode === 'combined' ? 'combined' : 'independent';
    const layerId =
      params.layerId ??
      (mode === 'combined'
        ? combinedHydroLayerId(params.scaleId, params.objectIds)
        : hydroLayerIdForObject(params.scaleId, params.objectIds[0]!));
    const fieldKey = fieldRepository.register({
      kind: 'mlp',
      field,
      persist: true,
      targetFingerprint: params.targetFingerprint,
      structureFingerprint: params.targetFingerprint,
      ownerId: surfaceLayerFieldOwner(layerId),
    }).fieldKey;

    this.deps.runDomainMutation((work) => {
      const sc = cloneSurfaceColoring(work.surfaceColoring);
      for (const id of params.replaceLayerIds ?? []) {
        if (id !== layerId) delete sc.layers[id];
      }
      const layer: HydrophobicitySurfaceLayer = {
        kind: 'hydrophobicity',
        layerId,
        scaleId: params.scaleId,
        paletteId: params.paletteId,
        domain: [params.range[0], params.range[1]],
        objectIds: [...params.objectIds],
        target: params.target,
        targetKeys: { ...params.targetKeys },
        fieldKey,
        ...(mode !== 'combined' ? { targetFingerprint: params.targetFingerprint } : {}),
        surfaceType: params.surfaceType,
        probeRadius: params.probeRadius,
        opacity: params.opacity,
        visible: true,
        mode,
        ...(params.participants ? { participants: params.participants } : {}),
        showLegend: params.showLegend,
      };
      sc.layers[layerId] = layer;
      sc.activeLayerId = layerId;
      work.surfaceColoring = sc;
      return true;
    }, true);
    fieldRepository.releaseOwner(VIEW_SURFACE_OWNER);
    this.mlpJobStats.committed += 1;
    this.deps.setMlpComputeStatus({
      phase: 'done',
      jobId: params.jobId,
      progress: 1,
      objectId: params.objectIds[0],
    });
    return this.getHydrophobicitySurface();
  }

  /** Cancel the active MLP job (if any) and terminate its worker immediately. */
  cancelMlpCompute(): void {
    this.cancelActiveMlpJob();
  }

  getMlpComputeStatus(): MlpComputeStatus {
    return this.deps.getMlpComputeStatus();
  }

  /** Diagnostic counters used by unit tests and browser E2E to verify no stale writes. */
  getMlpComputeDebugStats(): { started: number; committed: number; cancelled: number; droppedStale: number; activeJobId: string | null } {
    return {
      ...this.mlpJobStats,
      activeJobId: this.mlpActiveJob?.token.jobId ?? null,
    };
  }

  cancelActiveMlpJob(): void {
    const active = this.mlpActiveJob;
    if (!active) return;
    this.mlpActiveJob = null;
    try {
      active.run.cancel();
    } catch {
      // ignore runner teardown errors
    }
    this.mlpJobStats.cancelled += 1;
    this.deps.setMlpComputeStatus(IDLE_MLP_COMPUTE_STATUS);
  }

  private isMlpJobTokenCurrent(token: MlpJobToken, state: DomainState): boolean {
    if (token.projectEpoch !== this.deps.getProjectEpoch()) return false;
    const obj = findObject(state, token.objectId);
    if (!obj || obj.revision !== token.objectRevision) return false;
    if (mlpSelectionSignature(state.currentSelection) !== token.selectionSignature) return false;
    return true;
  }

  async recolorHydrophobicitySurface(patch: {
    paletteId?: HydrophobicityPaletteId;
    range?: readonly number[];
    showLegend?: boolean;
    layerId?: string;
    opacity?: number;
  }): Promise<HydrophobicitySurfaceStatus> {
    if (this.disposed) return this.getHydrophobicitySurface();
    const curLayer = patch.layerId
      ? hydrophobicitySurfaceLayers(this.getDomain().surfaceColoring).find((l) => l.layerId === patch.layerId) ?? null
      : firstSurfaceLayer(this.getDomain().surfaceColoring, 'hydrophobicity');
    if (!curLayer) return idleHydrophobicityStatus();
    const layerId = curLayer.layerId;
    const paletteId =
      patch.paletteId && HYDROPHOBICITY_PALETTE_IDS.has(patch.paletteId)
        ? patch.paletteId
        : (curLayer.paletteId as HydrophobicityPaletteId);
    const range = patch.range ? normalizeHydrophobicityRange(patch.range) : curLayer.domain;
    const showLegend = patch.showLegend ?? curLayer.showLegend ?? true;
    const opacity = patch.opacity !== undefined ? Math.min(1, Math.max(0, patch.opacity)) : curLayer.opacity;
    this.deps.runDomainMutation((work) => {
      const c = normalizeSurfaceColoring(work.surfaceColoring);
      const target = c.layers[layerId];
      if (!target || target.kind !== 'hydrophobicity') return false;
      if (
        target.paletteId === paletteId &&
        target.domain[0] === range[0] &&
        target.domain[1] === range[1] &&
        (target.showLegend ?? true) === showLegend &&
        target.opacity === opacity
      ) {
        return false;
      }
      c.layers[layerId] = {
        ...target,
        paletteId,
        domain: [range[0], range[1]],
        showLegend,
        opacity,
      };
      work.surfaceColoring = c;
      return true;
    }, false);
    return this.getHydrophobicitySurface();
  }

  async clearHydrophobicitySurface(options?: {
    layerId?: string;
  }): Promise<HydrophobicitySurfaceStatus> {
    if (this.disposed) return this.getHydrophobicitySurface();
    this.cancelActiveMlpJob();
    const removeIds = new Set(
      hydrophobicitySurfaceLayers(this.getDomain().surfaceColoring)
        .filter((l) => !options?.layerId || l.layerId === options.layerId)
        .map((l) => l.layerId),
    );
    if (removeIds.size > 0) {
      this.deps.runDomainMutation((work) => {
        const sc = cloneSurfaceColoring(work.surfaceColoring);
        let changed = false;
        for (const id of removeIds) {
          const l = sc.layers[id];
          if (l && l.kind === 'hydrophobicity') {
            delete sc.layers[id];
            changed = true;
          }
        }
        if (!changed) return false;
        if (sc.activeLayerId && !sc.layers[sc.activeLayerId]) {
          sc.activeLayerId = Object.keys(sc.layers)[0] ?? null;
        }
        work.surfaceColoring = sc;
        return true;
      }, true);
    }
    fieldRepository.releaseOwner(VIEW_SURFACE_OWNER);
    return this.getHydrophobicitySurface();
  }

  getHydrophobicitySurface(): HydrophobicitySurfaceStatus {
    const layer = firstSurfaceLayer(this.getDomain().surfaceColoring, 'hydrophobicity');
    if (!layer) return idleHydrophobicityStatus();
    return this.computeDomainHydrophobicityStatus(layer);
  }

  private computeDomainHydrophobicityStatus(
    coloring: HydrophobicitySurfaceLayer,
  ): HydrophobicitySurfaceStatus {
    const scale = getHydrophobicityScale(coloring.scaleId);
    const paletteId = (HYDROPHOBICITY_PALETTE_IDS.has(coloring.paletteId as HydrophobicityPaletteId)
      ? coloring.paletteId
      : defaultPaletteForScale(scale.id)) as HydrophobicityPaletteId;
    const range = coloring.domain;
    const objects = coloring.objectIds
      .map((id) => findObject(this.getDomain(), id))
      .filter((o): o is NonNullable<typeof o> => Boolean(o))
      .map((obj) => {
        const keys = new Set(coloring.targetKeys[obj.id] ?? []);
        const atoms = obj.atoms.filter((a) => keys.has(a.key));
        const fingerprint = hydrophobicityStructureFingerprint(atoms, obj.revision);
        const groups = computeHydrophobicityColorGroups(atoms, {
          structureFingerprint: fingerprint,
          scaleId: scale.id,
          paletteId,
          range,
          cache: this.hydrophobMapCache,
        });
        let residueCount = 0;
        let mappedCount = 0;
        const seen = new Set<string>();
        for (const atom of atoms) {
          if (seen.has(atom.residueKey)) continue;
          seen.add(atom.residueKey);
          residueCount += 1;
          if (groups.map.residues.get(atom.residueKey)?.mapped) mappedCount += 1;
        }
        return {
          objectId: obj.id,
          structureFingerprint: fingerprint,
          cacheKey: groups.layerCacheKey,
          cacheHit: groups.cacheHit,
          surfaceRepPresent: false,
          smoothColors: 'off',
          residueCount,
          mappedResidueCount: mappedCount,
          unmappedResidueCount: Math.max(0, residueCount - mappedCount),
          colorLayerCount: 0,
          layerColors: [],
          overpaintRef: null,
        };
      });
    return {
      active: true,
      applied: true,
      scaleId: scale.id,
      scaleVersion: scale.version,
      paletteId,
      range: [range[0], range[1]],
      objectIds: objects.map((o) => o.objectId),
      residueCount: objects.reduce((s, o) => s + o.residueCount, 0),
      mappedResidueCount: objects.reduce((s, o) => s + o.mappedResidueCount, 0),
      unmappedResidueCount: objects.reduce((s, o) => s + o.unmappedResidueCount, 0),
      objects,
      cache: {
        size: this.hydrophobMapCache.size,
        hits: this.hydrophobMapCache.hits,
        misses: this.hydrophobMapCache.misses,
      },
    };
  }

  async applyElectrostaticsSurfaceTheme(options: {
    grid: ElectrostaticGridV1;
    objectIds: string[];
    paletteId: PaletteId;
    rangeR: number;
    offset?: number;
    solverUrl?: string;
    jobId?: string | null;
    sourceKind?: 'solver' | 'external-dx';
    targetFingerprint?: string;
    mode?: SurfaceComputeMode;
    layerId?: string;
  }): Promise<{ objectIds: string[] }> {
    if (this.disposed) return { objectIds: [] };
    const rangeR = options.rangeR;
    if (!Number.isFinite(rangeR) || rangeR <= 0) {
      throw new Error('Electrostatic range R must be a positive finite number.');
    }
    const objectIds = [...new Set(options.objectIds)];
    if (!objectIds.length) throw new Error('No target object specified for electrostatics surface.');
    const targetObjectId = objectIds[0]!;
    const mode: SurfaceComputeMode = options.mode === 'combined' ? 'combined' : 'independent';
    const layerId =
      options.layerId ??
      (mode === 'combined' ? combinedEsLayerId(objectIds) : esLayerIdForObject(targetObjectId));
    const prevSc = normalizeSurfaceColoring(this.getDomain().surfaceColoring);
    const prevLayer =
      prevSc.layers[layerId] ?? firstSurfaceLayer(prevSc, 'electrostatics');

    const validated = validateElectrostaticGrid(options.grid);
    const sourceKind =
      options.sourceKind ??
      (validated.provenance?.generator === 'external-openDx-import' ? 'external-dx' : 'solver');
    const domainTargetFp = this.deps.getElectrostaticsFingerprintForObject(targetObjectId);
    if (
      mode !== 'combined' &&
      options.targetFingerprint &&
      domainTargetFp &&
      options.targetFingerprint !== domainTargetFp
    ) {
      throw new ElectrostaticGridError(
        'FINGERPRINT_MISMATCH',
        `Target structure fingerprint '${options.targetFingerprint}' does not match current target '${domainTargetFp}'.`,
      );
    }
    const effectiveTargetFp =
      mode === 'combined'
        ? null
        : domainTargetFp ?? options.targetFingerprint ?? null;
    if (sourceKind !== 'external-dx') {
      const gridFp = validated.structureFingerprint;
      if (!gridFp || gridFp === 'unassigned') {
        throw new ElectrostaticGridError(
          'FINGERPRINT_MISMATCH',
          'Solver electrostatic grid is missing a source structure fingerprint.',
        );
      }
      if (mode !== 'combined' && effectiveTargetFp && gridFp !== effectiveTargetFp) {
        throw new ElectrostaticGridError(
          'FINGERPRINT_MISMATCH',
          `Grid structureFingerprint '${gridFp}' does not match target structure '${effectiveTargetFp}'.`,
        );
      }
    }

    const structureFingerprint = validated.structureFingerprint;
    const fieldKey = fieldRepository.register({
      kind: 'es',
      grid: validated,
      persist: true,
      persistMeta: {
        ...(options.solverUrl ? { solverUrl: options.solverUrl } : {}),
        ...(options.jobId ? { jobId: options.jobId } : {}),
      },
      structureFingerprint,
      ...(effectiveTargetFp ? { targetFingerprint: effectiveTargetFp } : {}),
      ownerId: surfaceLayerFieldOwner(layerId),
    }).fieldKey;

    const showLegend = prevLayer?.showLegend ?? true;
    const layer: ElectrostaticsSurfaceLayer = {
      kind: 'electrostatics',
      layerId,
      fieldKey,
      objectIds: [...objectIds],
      targetObjectId,
      paletteId: options.paletteId,
      domain: [-Math.abs(rangeR), Math.abs(rangeR)],
      offset: options.offset ?? 1.4,
      surfaceType: prevLayer ? prevLayer.surfaceType : 'molecular-surface',
      probeRadius: prevLayer ? prevLayer.probeRadius : 1.4,
      opacity: prevLayer ? prevLayer.opacity : 1,
      visible: prevSc.layers[layerId]?.visible ?? true,
      mode,
      showLegend,
      structureFingerprint,
      ...(effectiveTargetFp ? { targetFingerprint: effectiveTargetFp } : {}),
      participants: objectIds.map((id) => {
        const obj = this.getDomain().objects.find((o) => o.id === id);
        return {
          objectId: id,
          revision: obj?.revision ?? 0,
          ...(id === targetObjectId && effectiveTargetFp ? { fingerprint: effectiveTargetFp } : {}),
        };
      }),
      sourceKind,
      ...(options.jobId ? { jobId: options.jobId } : {}),
      ...(options.solverUrl ? { solverUrl: options.solverUrl } : {}),
    };
    this.deps.runDomainMutation((work) => {
      const sc = cloneSurfaceColoring(work.surfaceColoring);
      sc.layers[layerId] = layer;
      sc.activeLayerId = layerId;
      work.surfaceColoring = sc;
      const report =
        sourceKind === 'external-dx'
          ? createExternalDxReport(validated)
          : validated.provenance?.report
            ? normalizeFieldReport(validated.provenance.report)
            : null;
      if (report) work.fieldReports = { ...(work.fieldReports ?? {}), [fieldKey]: report };
      return true;
    }, true);
    fieldRepository.releaseOwner(VIEW_SURFACE_OWNER);
    return { objectIds };
  }

  async recolorElectrostaticsSurfaceTheme(options: {
    paletteId: PaletteId;
    rangeR: number;
    layerId?: string;
  }): Promise<boolean> {
    if (this.disposed) return false;
    const r = Math.abs(options.rangeR);
    if (!Number.isFinite(r) || r <= 0) return false;
    const cur = options.layerId
      ? normalizeSurfaceColoring(this.getDomain().surfaceColoring).layers[options.layerId]
      : firstSurfaceLayer(this.getDomain().surfaceColoring, 'electrostatics');
    if (!cur || cur.kind !== 'electrostatics') return false;
    const layerId = cur.layerId;
    return this.deps.runDomainMutation((work) => {
      const sc = normalizeSurfaceColoring(work.surfaceColoring);
      const layer = sc.layers[layerId];
      if (!layer || layer.kind !== 'electrostatics') return false;
      if (layer.paletteId === options.paletteId && layer.domain[0] === -r && layer.domain[1] === r) {
        return false;
      }
      sc.layers[layerId] = {
        ...layer,
        paletteId: options.paletteId,
        domain: [-r, r],
      };
      work.surfaceColoring = sc;
      return true;
    }, false);
  }

  async clearElectrostaticsSurfaceTheme(options?: {
    hideAutoShownSurface?: boolean;
    layerId?: string;
    targetObjectId?: string;
  }): Promise<void> {
    if (this.disposed) return;
    const curEs = electrostaticsSurfaceLayers(this.getDomain().surfaceColoring).filter((l) => {
      if (options?.layerId && l.layerId !== options.layerId) return false;
      if (options?.targetObjectId && l.targetObjectId !== options.targetObjectId) return false;
      return true;
    });
    // Explicit full Clear always invalidates in-flight ES runs/recalls and controller ownership.
    if (!options?.layerId && !options?.targetObjectId) {
      emitElectrostaticsSurfaceCleared();
    }
    if (!curEs.length) return;
    const ids = new Set(curEs.map((l) => l.layerId));
    this.deps.runDomainMutation((work) => {
      const sc = cloneSurfaceColoring(work.surfaceColoring);
      let changed = false;
      for (const id of ids) {
        const layer = sc.layers[id];
        if (layer && layer.kind === 'electrostatics') {
          delete sc.layers[id];
          changed = true;
        }
      }
      if (!changed) return false;
      if (sc.activeLayerId && !sc.layers[sc.activeLayerId]) {
        sc.activeLayerId = Object.keys(sc.layers)[0] ?? null;
      }
      work.surfaceColoring = sc;
      return true;
    }, false);
    fieldRepository.releaseOwner(VIEW_SURFACE_OWNER);
  }

  /**
   * Ensure every MLP grid referenced by active domain hydrophobicity layers is
   * available in memory (scene recall / undo / redo / project open).
   */
  async restoreMlpSurfaceGridForCurrentDomain(): Promise<void> {
    if (this.disposed) return;
    const mlpLayers = hydrophobicitySurfaceLayers(this.getDomain().surfaceColoring).filter(
      (l) => isMlpScaleId(l.scaleId) && l.fieldKey,
    );
    if (!mlpLayers.length) return;
    const epochAtStart = fieldRepository.getProjectEpoch();

    for (const snapshotLayer of mlpLayers) {
      const layerId = snapshotLayer.layerId;
      const fieldKey = snapshotLayer.fieldKey!;
      const isStillCurrent = (): boolean => {
        if (fieldRepository.getProjectEpoch() !== epochAtStart) return false;
        const cur = normalizeSurfaceColoring(this.getDomain().surfaceColoring).layers[layerId];
        return Boolean(
          cur &&
            cur.kind === 'hydrophobicity' &&
            isMlpScaleId(cur.scaleId) &&
            cur.fieldKey === fieldKey &&
            this.isMlpColoringTargetCurrent(cur),
        );
      };

      if (!this.isMlpColoringTargetCurrent(snapshotLayer)) {
        setSurfaceGridCacheStatus(fieldKey, 'missing');
        this.deps.publish();
        continue;
      }

      const inMem = fieldRepository.peekMlpField(fieldKey);
      if (inMem && isMlpFieldConsistentWithKey(inMem, fieldKey)) {
        fieldRepository.acquire(fieldKey, surfaceLayerFieldOwner(layerId));
        this.deps.syncFieldOwnership();
        const st = getSurfaceGridCacheStatus(fieldKey)?.state;
        if (st === 'missing' || st === 'restoring') {
          void fieldRepository.persist('mlp', fieldKey);
        }
        continue;
      }

      const seq = setSurfaceGridCacheStatus(fieldKey, 'restoring');
      const loaded = await fieldRepository.loadFromCache('mlp', fieldKey, {
        isCurrent: isStillCurrent,
        validate: (candidate) => isMlpFieldConsistentWithKey(candidate, fieldKey),
      });
      if (!isStillCurrent()) continue;

      if (loaded) {
        fieldRepository.acquire(fieldKey, surfaceLayerFieldOwner(layerId));
        this.deps.syncFieldOwnership();
        setSurfaceGridCacheStatusIfCurrent(fieldKey, seq, 'persisted');
        this.deps.publish();
        if (this.deps.getViewer()) this.deps.scheduleViewerSync();
        continue;
      }
      if (!setSurfaceGridCacheStatusIfCurrent(fieldKey, seq, 'missing')) {
        setSurfaceGridCacheStatus(fieldKey, 'missing');
      }
      this.deps.publish();
    }
  }

  setElectrostaticsSurfaceLegendVisible(show: boolean, layerId?: string): void {
    if (this.disposed) return;
    const target = layerId
      ? normalizeSurfaceColoring(this.getDomain().surfaceColoring).layers[layerId]
      : firstSurfaceLayer(this.getDomain().surfaceColoring, 'electrostatics');
    if (!target || target.kind !== 'electrostatics') return;
    const id = target.layerId;
    this.deps.runDomainMutation((work) => {
      const sc = normalizeSurfaceColoring(work.surfaceColoring);
      const layer = sc.layers[id];
      if (!layer || layer.kind !== 'electrostatics') return false;
      if ((layer.showLegend ?? true) === show) return false;
      sc.layers[id] = { ...layer, showLegend: show };
      work.surfaceColoring = sc;
      return true;
    }, false);
  }

  /** Non-undoable rebind after rehydrating a grid whose storage key was recomputed. */
  rebindElectrostaticsSurfaceFieldKey(oldKey: string, newKey: string): void {
    if (this.disposed) return;
    if (!oldKey || !newKey || oldKey === newKey) return;
    const matching = electrostaticsSurfaceLayers(this.getDomain().surfaceColoring).filter(
      (l) => l.fieldKey === oldKey,
    );
    if (!matching.length) return;
    const ids = new Set(matching.map((l) => l.layerId));
    this.deps.runDomainMutation((work) => {
      const sc = normalizeSurfaceColoring(work.surfaceColoring);
      let changed = false;
      for (const id of ids) {
        const layer = sc.layers[id];
        if (layer && layer.kind === 'electrostatics' && layer.fieldKey === oldKey) {
          sc.layers[id] = { ...layer, fieldKey: newKey };
          changed = true;
        }
      }
      if (!changed) return false;
      work.surfaceColoring = sc;
      const rep = work.fieldReports?.[oldKey];
      if (rep) work.fieldReports = { ...(work.fieldReports ?? {}), [newKey]: rep };
      return true;
    }, false);
  }


  async updateSurfaceLayer(layerId: string, patch: SurfaceLayerPatch): Promise<void> {
    if (this.disposed) return;
    this.deps.runDomainMutation((work) => {
      const next = patchSurfaceLayerInColoring(work.surfaceColoring, layerId, patch);
      if (!next) return false;
      work.surfaceColoring = next;
      return true;
    }, false);
  }

  async setSurfaceLayerVisible(layerId: string, visible: boolean): Promise<void> {
    if (this.disposed) return;
    this.deps.runDomainMutation((work) => {
      const next = setSurfaceLayerVisibilityInColoring(work.surfaceColoring, layerId, visible);
      if (!next) return false;
      work.surfaceColoring = next;
      return true;
    }, true);
  }

  async setSurfaceLayerActive(layerId: string): Promise<void> {
    if (this.disposed) return;
    this.deps.runDomainMutation((work) => {
      const next = setActiveSurfaceLayerInColoring(work.surfaceColoring, layerId);
      if (!next) return false;
      work.surfaceColoring = next;
      return true;
    }, false);
  }

  async removeSurfaceLayer(layerId: string): Promise<void> {
    if (this.disposed) return;
    this.deps.runDomainMutation((work) => {
      const next = removeSurfaceLayersMatching(work.surfaceColoring, (l) => l.layerId === layerId);
      if (!next) return false;
      work.surfaceColoring = next;
      return true;
    }, true);
  }

  async clearSurfaceLayers(kind?: 'electrostatics' | 'hydrophobicity'): Promise<void> {
    if (this.disposed) return;
    if (kind === 'electrostatics' || !kind) {
      if (!kind && !electrostaticsSurfaceLayers(this.getDomain().surfaceColoring).length) {
        // fall through to generic removal below
      } else {
        emitElectrostaticsSurfaceCleared();
      }
    }
    this.deps.runDomainMutation((work) => {
      const next = removeSurfaceLayersMatching(work.surfaceColoring, (l) => !kind || l.kind === kind);
      if (!next) return false;
      work.surfaceColoring = next;
      return true;
    }, true);
    fieldRepository.releaseOwner(VIEW_SURFACE_OWNER);
  }

  isSurfaceLayerStale(layerId: string): boolean {
    return isSurfaceLayerStaleInDomain(this.getDomain().objects, this.getDomain().surfaceColoring, layerId);
  }

  hasCachedElectrostaticGrid(fieldKey: string): boolean {
    return fieldRepository.has(fieldKey, 'es');
  }
}
