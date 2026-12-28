/**
 * Headless scientific compute controller for `StudioSession` — extracted from
 * `src/stores/session.ts` with unchanged behavior.
 *
 * Owns the session-level headless cache (valence hints / inline Mol* records),
 * `molstarCore` lazy import, worker NCI/valence/table scheduling and cache/worker
 * invalidation. Depends on session only through explicit injected callbacks
 * (`viewerSourceFor`) and pure domain helpers; never touches the viewer itself.
 */
import { cloneSelection, type AtomSelection, type AtomTable } from '../../domain/atoms';
import { MULTI_MODEL_WARNING } from '../../domain/constants';
import { findObject, type DomainObject, type DomainState } from '../../domain/state';
import { detectMmcifModelCountAsync } from '../../domain/mmcif';
import type { ParsedStructureParams } from '../../commands/context';
import type { ViewerNativeInteraction, ViewerInteractionThreshold } from '../../engine/types';
import type { HeadlessLoadedStructure } from '../../engine/molstarCore';
import { headlessComputeClient } from '../../engine/headlessComputeClient';
import type { AtomValenceHint } from '../../tools/hydrogens';

export interface SessionHeadlessValue {
  objectId: string;
  valenceHints: Map<string, AtomValenceHint>;
  table?: AtomTable;
  /** Present only when the load ran inline on the main thread. */
  inlineRecord?: HeadlessLoadedStructure;
}

export interface ViewerSourceData {
  format: 'pdb' | 'mmcif';
  sourceText: string;
  signature: string;
}

export interface SessionHeadlessComputeDeps {
  viewerSourceFor: (obj: DomainObject) => ViewerSourceData;
}

export class SessionHeadlessCompute {
  private readonly headlessStructures = new Map<
    string,
    { signature: string; inline: boolean; promise: Promise<SessionHeadlessValue> }
  >();
  private molstarCorePromise: Promise<typeof import('../../engine/molstarCore')> | null = null;
  private headlessThresholds: ((cutoff: number) => ViewerInteractionThreshold[]) | null = null;

  constructor(private readonly deps: SessionHeadlessComputeDeps) {}

  loadMolstarCore(): Promise<typeof import('../../engine/molstarCore')> {
    if (!this.molstarCorePromise) {
      this.molstarCorePromise = import('../../engine/molstarCore').then((mod) => {
        this.headlessThresholds = mod.describeInteractionThresholds;
        return mod;
      });
    }
    return this.molstarCorePromise;
  }

  /** Drop cached session entry (if any) and invalidate the worker cache for `objectId`. */
  invalidate(objectId: string): void {
    this.headlessStructures.delete(objectId);
    headlessComputeClient.invalidate(objectId);
  }

  /**
   * Cached headless compute result for `obj` (valence hints always; inline Mol*
   * `HeadlessLoadedStructure` only when `forceInline` or the worker is unavailable),
   * keyed by `viewerSignature(obj)` so edits/transforms/undo never read stale data.
   */
  async headlessRecordFor(
    state: DomainState,
    obj: DomainObject,
    forceInline = false,
  ): Promise<SessionHeadlessValue | null> {
    if (obj.format === 'unknown') return null;
    const liveIds = new Set(state.objects.map((o) => o.id));
    for (const id of Array.from(this.headlessStructures.keys())) {
      if (!liveIds.has(id)) this.invalidate(id);
    }
    const source = this.deps.viewerSourceFor(obj);
    const cached = this.headlessStructures.get(obj.id);
    if (cached && cached.signature === source.signature && (!forceInline || cached.inline)) {
      return cached.promise;
    }
    const promise = (forceInline
      ? this.loadMolstarCore().then(async (core): Promise<SessionHeadlessValue> => {
          const rec = await core.loadHeadlessStructure(obj.id, source.format, source.sourceText);
          return { objectId: rec.objectId, valenceHints: rec.valenceHints, table: rec.table, inlineRecord: rec };
        })
      : headlessComputeClient
          .load(obj.id, source.format, source.sourceText, source.signature, { includeTable: false })
          .then((result): SessionHeadlessValue => ({
            objectId: result.objectId,
            valenceHints: result.valenceHints,
            ...(result.table ? { table: result.table } : {}),
            ...(result.inlineRecord ? { inlineRecord: result.inlineRecord } : {}),
          }))
    ).catch((err) => {
      if (this.headlessStructures.get(obj.id)?.promise === promise) {
        this.headlessStructures.delete(obj.id);
      }
      throw err;
    });
    this.headlessStructures.set(obj.id, {
      signature: source.signature,
      inline: forceInline || (!headlessComputeClient.canUseWorker()),
      promise,
    });
    return promise;
  }

  /** Headless (no-viewer) branch of `CommandContext.computeInteractions`. */
  async computeInteractions(
    state: DomainState,
    ligand: AtomSelection,
    cutoff: number,
  ): Promise<ViewerNativeInteraction[] | null> {
    const ligandSelection = cloneSelection(ligand);
    if (headlessComputeClient.canUseWorker()) {
      const sources: Array<{ objectId: string; format: 'pdb' | 'mmcif'; sourceText: string; signature: string }> = [];
      for (const objId of ligand.keys()) {
        const obj = findObject(state, objId);
        if (!obj || obj.format === 'unknown' || (ligandSelection.get(objId)?.size ?? 0) === 0) continue;
        const source = this.deps.viewerSourceFor(obj);
        sources.push({ objectId: obj.id, format: source.format, sourceText: source.sourceText, signature: source.signature });
      }
      if (sources.length === 0) return null;
      // Keep describeInteractionThresholds populated without running compute on main thread.
      void this.loadMolstarCore().catch(() => {});
      return headlessComputeClient.interactions(sources, ligandSelection, cutoff);
    }
    const loaded = new Map<string, HeadlessLoadedStructure>();
    for (const objId of ligand.keys()) {
      const obj = findObject(state, objId);
      if (!obj || (ligand.get(objId)?.size ?? 0) === 0) continue;
      const record = await this.headlessRecordFor(state, obj, true);
      if (record?.inlineRecord) loaded.set(objId, record.inlineRecord);
    }
    if (loaded.size === 0) return null;
    const core = await this.loadMolstarCore();
    return core.computeHeadlessInteractions(loaded, cloneSelection(ligand), cutoff);
  }

  /** Headless branch of `CommandContext.describeInteractionThresholds`. */
  describeInteractionThresholds(cutoff: number): ViewerInteractionThreshold[] | null {
    return this.headlessThresholds ? this.headlessThresholds(cutoff) : null;
  }

  /** Headless (no-viewer) branch of `CommandContext.computeValenceHints`. */
  async computeValenceHints(
    state: DomainState,
    objectId: string,
  ): Promise<Map<string, AtomValenceHint> | null> {
    const obj = findObject(state, objectId);
    if (!obj) return null;
    const record = await this.headlessRecordFor(state, obj);
    return record ? new Map(record.valenceHints) : null;
  }

  /**
   * Non-viewer mmCIF load in `parseStructureFor`: loads table via headless compute
   * client (worker or inline) and seeds the headless cache when `!probe`.
   */
  async loadNonViewerMmcif(
    params: ParsedStructureParams,
    probe: boolean,
  ): Promise<{ table: AtomTable; warnings: string[]; hasLigand: boolean; hasPlddt: boolean }> {
    const signature = `${params.sourceHash ?? ''}:${params.revision ?? 0}`;
    const headless = await headlessComputeClient.load(params.objectId, 'mmcif', params.sourceText, signature, {
      includeTable: true,
    });
    const table = headless.table;
    if (!table) throw new Error('Headless load did not return an atom table.');
    const hasLigand = table.atoms.some((atom) => atom.isOrganic);
    const hasPlddt =
      /alphafold|esmfold/i.test(params.sourceText.slice(0, 4000)) ||
      /_ma_qa_metric_local\./.test(params.sourceText);
    const warnings: string[] = [];
    if ((await detectMmcifModelCountAsync(params.sourceText)) > 1) warnings.push(MULTI_MODEL_WARNING);
    if (!probe) {
      this.headlessStructures.set(params.objectId, {
        signature,
        inline: !!headless.inlineRecord,
        promise: Promise.resolve({
          objectId: headless.objectId,
          valenceHints: headless.valenceHints,
          table,
          ...(headless.inlineRecord ? { inlineRecord: headless.inlineRecord } : {}),
        }),
      });
    }
    return { table, warnings, hasLigand, hasPlddt };
  }
}
