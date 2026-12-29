/**
 * SurfaceRenderer: consumes domain surface projection data and maintains Mol*
 * surface-coloring components/representations, color themes and KD indices.
 *
 * Boundary (Issue #72 AC2): this module NEVER imports IndexedDB / grid-cache
 * persistence, fieldRepository, fetch, or solver HTTP clients. Grids, field
 * pinning and rehydration are supplied explicitly through SurfaceRendererDeps.
 */
import { StateTransforms } from 'molstar/lib/mol-plugin-state/transforms.js';
import { createStructureRepresentationParams } from 'molstar/lib/mol-plugin-state/helpers/structure-representation-params.js';
import type { Structure } from 'molstar/lib/mol-model/structure.js';
import type { PluginUIContext } from 'molstar/lib/mol-plugin-ui/context.js';

import type { AtomRecord } from '../domain/atoms';
import type { ClipPlaneParam } from '../domain/clipping';
import type { ElectrostaticGridV1 } from '../domain/electrostatics';
import type { MlpField } from '../domain/mlpField';
import { isMlpFieldConsistentWithKey } from '../domain/mlpField';
import { hydrophobicityStructureFingerprint } from '../domain/hydrophobicityScales';
import {
  emptySurfaceColoring,
  normalizeSurfaceColoring,
  orderedSurfaceLayers,
  type ElectrostaticsSurfaceLayer,
  type HydrophobicitySurfaceLayer,
  type SurfaceColoringState,
  type SurfaceLayerState,
} from '../domain/surfaceColoring';
import {
  hashSurfaceKeyList,
  stripSurfaceKeySuffix as stripDuplicateSuffix,
  surfaceColoringRefsFor,
  surfacePolymerKeysForAtoms,
  surfaceSelectionIdentityFor,
} from '../domain/surface/plan';
import {
  ELECTROSTATICS_THEME_NAME,
  registerElectrostaticsColorTheme,
} from '../graphics/electrostatics/theme';
import { normalizePaletteId } from '../graphics/electrostatics/palette';
import {
  HYDROPHOBICITY_KD_THEME_NAME,
  HYDROPHOBICITY_MLP_THEME_NAME,
  clearHydrophobicityKdAtoms,
  ensureHydrophobicityKdAtoms,
  registerHydrophobicityColorThemes,
} from '../graphics/surfaceProperties/hydrophobicity/colorThemes';

export interface SurfaceRenderRecord {
  name: string;
  rootRef: string;
  structure: Structure;
  atoms: AtomRecord[];
  revision?: string | number;
}

export interface SurfaceColoringPlan {
  compRef: string;
  repRef: string;
  keys: string[];
  geometrySig: string;
  colorSig: string;
  themeName: string;
  colorParams: Record<string, unknown>;
  opacity: number;
  repParams: Record<string, any>;
}

export type SurfaceColoringPlanResult =
  | { status: 'ready'; plan: SurfaceColoringPlan }
  | { status: 'waiting' | 'invalid' };

export interface SurfaceRendererDeps {
  getPlugin: () => PluginUIContext | undefined;
  getRecords: () => ReadonlyMap<string, SurfaceRenderRecord>;
  getObjectVisible: () => ReadonlyMap<string, boolean>;
  getCurrentClipParam: () => ClipPlaneParam;
  deleteRefs: (refs: string[]) => Promise<void>;
  bundleForStructure: (structure: Structure, keys: ReadonlySet<string>) => any;
  getEsGrid: (fieldKey: string) => ElectrostaticGridV1 | undefined;
  isEsGridValid: (grid: ElectrostaticGridV1, layer: ElectrostaticsSurfaceLayer) => boolean;
  getMlpGrid: (fieldKey: string) => MlpField | undefined;
  requestEsGridReload: (fieldKey: string) => void;
  requestMlpGridReload: (fieldKey: string) => void;
  syncFieldOwnership?: () => void;
  setClipSignatures: (repRef: string, sig: string) => void;
  reportError: (message: string) => void;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class SurfaceRenderer {
  readonly coloringNodes = new Map<
    string,
    { compRef: string; repRef: string; geometrySig: string; colorSig: string; objectId: string }
  >();
  readonly kdIndexedObjects = new Set<string>();
  private readonly mlpTargetFpMemo = new Map<
    string,
    { count: number; atoms: readonly AtomRecord[]; ok: boolean }
  >();
  private esColoringGridCheckCache = new WeakMap<object, string>();
  private attached = true;
  private readonly deps: SurfaceRendererDeps;

  constructor(deps: SurfaceRendererDeps) {
    this.deps = deps;
  }

  attach(): void {
    this.attached = true;
  }

  dispose(): void {
    this.attached = false;
    for (const key of this.kdIndexedObjects) clearHydrophobicityKdAtoms(key);
    this.kdIndexedObjects.clear();
    this.coloringNodes.clear();
    this.mlpTargetFpMemo.clear();
    this.esColoringGridCheckCache = new WeakMap<object, string>();
  }

  private requirePlugin(): PluginUIContext {
    const plugin = this.deps.getPlugin();
    if (!plugin) throw new Error('3D viewer is not mounted.');
    return plugin;
  }

  coloringRefsFor(objectId: string, layerId: string): { compRef: string; repRef: string } {
    return surfaceColoringRefsFor(objectId, layerId);
  }

  async syncSurfaceColoring(projection: { objects: ReadonlyArray<{ objectId: string; visible: boolean }> },
    scInput: SurfaceColoringState): Promise<void> {
    const plugin = this.deps.getPlugin();
    if (!this.attached || !plugin) return;
    try {
      registerElectrostaticsColorTheme(plugin);
      registerHydrophobicityColorThemes(plugin);
    } catch {
      // Headless fakes without registries still exercise ref bookkeeping.
    }

    const sc = normalizeSurfaceColoring(scInput);
    const byId = new Map(projection.objects.map((o) => [o.objectId, o]));
    const keep = new Set<string>();
    const kdActiveKeys = new Set<string>();

    for (const layer of orderedSurfaceLayers(sc)) {
      if (layer.visible === false) continue;
      for (const objectId of layer.objectIds) {
        const nodeKey = `${layer.layerId}::${objectId}`;
        if (keep.has(nodeKey)) continue;
        const obj = byId.get(objectId);
        const record = this.deps.getRecords().get(objectId);
        if (!obj || obj.visible === false || !record) continue;
        if (this.deps.getObjectVisible().get(objectId) === false) continue;

        if (layer.kind === 'electrostatics') {
          const units = (record.structure as any)?.units;
          if (
            Array.isArray(units) &&
            units.some((u: any) => u?.conformation?.operator?.isIdentity !== true)
          ) {
            continue;
          }
        }

        const planned = this.planSurfaceColoring(layer, objectId, record);
        // Both 'waiting' (grid rehydrating) and 'invalid' leave nodeKey out of
        // `keep` so the cleanup pass removes any previously attached coloring rep.
        if (planned.status !== 'ready') continue;
        const plan = planned.plan;

        const existing = this.coloringNodes.get(nodeKey);
        if (existing && existing.geometrySig === plan.geometrySig) {
          if (existing.colorSig !== plan.colorSig) {
            await this.updateColoringRepInPlace(plan.repRef, plan);
            existing.colorSig = plan.colorSig;
          }
          keep.add(nodeKey);
          if (layer.kind === 'hydrophobicity' && layer.scaleId !== 'mlp') {
            kdActiveKeys.add(objectId);
          }
          continue;
        }

        const cells = plugin.state.data.cells;
        const hasStaleCells = Boolean(
          cells?.get(plan.repRef as any) || cells?.get(plan.compRef as any),
        );
        if (existing || hasStaleCells) {
          await this.deps.deleteRefs([plan.repRef, plan.compRef]);
        }

        const units = (record.structure as any)?.units;
        let bundle: any = { groups: [] };
        if (Array.isArray(units)) {
          const computed = this.deps.bundleForStructure(record.structure, new Set(plan.keys));
          if (!computed) continue;
          bundle = computed;
        }

        const b: any = plugin.state.data.build();
        if (typeof b.to !== 'function') {
          this.coloringNodes.set(nodeKey, {
            compRef: plan.compRef,
            repRef: plan.repRef,
            geometrySig: plan.geometrySig,
            colorSig: plan.colorSig,
            objectId,
          });
          keep.add(nodeKey);
          continue;
        }
        b.to(record.rootRef).apply(
          StateTransforms.Model.StructureComponent as any,
          {
            type: { name: 'bundle', params: bundle },
            nullIfEmpty: undefined,
            label: `${record.name} surface coloring (${layer.layerId})`,
          } as any,
          { ref: plan.compRef },
        );
        b.to(plan.compRef).apply(
          StateTransforms.Representation.StructureRepresentation3D as any,
          plan.repParams as any,
          { ref: plan.repRef },
        );
        await Promise.resolve(b.commit());
        this.coloringNodes.set(nodeKey, {
          compRef: plan.compRef,
          repRef: plan.repRef,
          geometrySig: plan.geometrySig,
          colorSig: plan.colorSig,
          objectId,
        });
        const builtClipSig = JSON.stringify((plan.repParams as any).type?.params?.clip);
        this.deps.setClipSignatures(plan.repRef, builtClipSig);
        keep.add(nodeKey);
        if (layer.kind === 'hydrophobicity' && layer.scaleId !== 'mlp') {
          kdActiveKeys.add(objectId);
        }
      }
    }

    for (const [nodeKey, node] of [...this.coloringNodes]) {
      if (keep.has(nodeKey)) continue;
      await this.deps.deleteRefs([node.repRef, node.compRef]);
      this.coloringNodes.delete(nodeKey);
    }

    // Only KD coloring uses spatial indexes (keyed by objectId); clear all others.
    for (const kdKey of [...this.kdIndexedObjects]) {
      if (!kdActiveKeys.has(kdKey)) {
        clearHydrophobicityKdAtoms(kdKey);
        this.kdIndexedObjects.delete(kdKey);
      }
    }
    for (const kdKey of kdActiveKeys) this.kdIndexedObjects.add(kdKey);
    this.deps.syncFieldOwnership?.();
  }

  polymerKeysForRecord(record: SurfaceRenderRecord): string[] {
    const nonSolvent = record.atoms.filter((a) => !a.isSolvent);
    const polymer = nonSolvent.filter((a) => a.isPolymer !== false);
    const source = polymer.length > 0 ? polymer : nonSolvent;
    return [...new Set(source.map((a) => stripDuplicateSuffix(a.key)))];
  }

  planSurfaceColoring(
    layer: SurfaceLayerState,
    objectId: string,
    record: SurfaceRenderRecord,
  ): SurfaceColoringPlanResult {
    const { compRef, repRef } = this.coloringRefsFor(objectId, layer.layerId);
    const surfaceType = layer.surfaceType;
    const typeParams: Record<string, unknown> = {
      alpha: layer.opacity,
      solidInterior: false,
      smoothColors: { name: 'off', params: {} },
      clip: this.deps.getCurrentClipParam(),
    };
    if (surfaceType === 'gaussian-surface') {
      typeParams.radiusOffset = Math.max(0, layer.probeRadius - 1.4);
    } else {
      typeParams.probeRadius = layer.probeRadius;
    }

    let themeName: string;
    let colorParams: Record<string, unknown>;
    let keys: string[];
    let extraSig: unknown = null;

    if (layer.kind === 'electrostatics') {
      if (!layer.fieldKey) return { status: 'invalid' };
      const grid = this.deps.getEsGrid(layer.fieldKey);
      if (!grid) {
        this.deps.requestEsGridReload(layer.fieldKey);
        return { status: 'waiting' };
      }
      if (!this.isEsGridUsableForColoring(grid, layer)) {
        return { status: 'invalid' };
      }
      themeName = ELECTROSTATICS_THEME_NAME;
      colorParams = {
        fieldKey: layer.fieldKey,
        paletteId: normalizePaletteId(layer.paletteId),
        domain: [layer.domain[0], layer.domain[1]],
        offset: layer.offset,
      };
      keys = this.polymerKeysForRecord(record);
    } else if (layer.scaleId === 'mlp') {
      const fieldKey = layer.fieldKey ?? '';
      if (!fieldKey) return { status: 'invalid' };
      if (!this.isMlpColoringTargetCurrent(layer)) return { status: 'invalid' };
      const field = this.deps.getMlpGrid(fieldKey);
      if (!isMlpFieldConsistentWithKey(field, fieldKey)) {
        if (!field) this.deps.requestMlpGridReload(fieldKey);
        return { status: field ? 'invalid' : 'waiting' };
      }
      themeName = HYDROPHOBICITY_MLP_THEME_NAME;
      colorParams = {
        fieldKey,
        paletteId: layer.paletteId,
        domain: [layer.domain[0], layer.domain[1]],
      };
      const rawTarget = layer.targetKeys[objectId];
      keys =
        rawTarget && rawTarget.length > 0
          ? [...new Set(rawTarget.map(stripDuplicateSuffix))]
          : this.polymerKeysForRecord(record);
    } else {
      const rawTarget = layer.targetKeys[objectId];
      const selectionMode = layer.target === 'selection';
      const selSet = selectionMode ? new Set((rawTarget ?? []).map(stripDuplicateSuffix)) : null;
      const kdAtoms = selSet
        ? record.atoms.filter((a) => selSet.has(stripDuplicateSuffix(a.key)))
        : record.atoms;
      const kd = ensureHydrophobicityKdAtoms(objectId, kdAtoms, layer.scaleId, {
        selectionKey: selectionMode ? surfaceSelectionIdentityFor(rawTarget) : 'all',
        revision: (record as { revision?: string | number }).revision ?? '',
      });
      extraSig = kd.version;
      themeName = HYDROPHOBICITY_KD_THEME_NAME;
      colorParams = {
        objectId,
        scaleId: layer.scaleId,
        paletteId: layer.paletteId,
        domain: [layer.domain[0], layer.domain[1]],
      };
      keys =
        rawTarget && rawTarget.length > 0
          ? [...new Set(rawTarget.map(stripDuplicateSuffix))]
          : this.polymerKeysForRecord(record);
    }

    if (keys.length === 0) return { status: 'invalid' };

    let repParams: Record<string, any>;
    try {
      repParams = createStructureRepresentationParams(this.requirePlugin(), record.structure, {
        type: surfaceType,
        typeParams,
        color: themeName,
        colorParams,
      } as any) as Record<string, any>;
    } catch (err) {
      this.deps.reportError(`Failed to prepare surface coloring for ${record.name}: ${errMessage(err)}`);
      return { status: 'invalid' };
    }

    const recordRevision = (record as { revision?: string | number }).revision ?? '';
    const geometrySig = JSON.stringify([
      layer.layerId,
      layer.kind,
      objectId,
      recordRevision,
      surfaceType,
      layer.probeRadius,
      keys.length,
      hashSurfaceKeyList(keys),
    ]);
    const colorSig = JSON.stringify([
      themeName,
      colorParams,
      layer.opacity,
      extraSig,
    ]);

    return {
      status: 'ready',
      plan: {
        compRef,
        repRef,
        keys,
        geometrySig,
        colorSig,
        themeName,
        colorParams,
        opacity: layer.opacity,
        repParams,
      },
    };
  }

  private async updateColoringRepInPlace(
    repRef: string,
    plan: SurfaceColoringPlan,
  ): Promise<void> {
    const plugin = this.deps.getPlugin();
    if (!plugin) return;
    try {
      const b: any = plugin.state.data.build();
      if (typeof b.to !== 'function') return;
      const clip = this.deps.getCurrentClipParam();
      b.to(repRef as any).update((draft: any) => ({
        ...draft,
        colorTheme: {
          name: plan.themeName,
          params: { ...draft?.colorTheme?.params, ...plan.colorParams },
        },
        type: {
          ...draft?.type,
          params: {
            ...draft?.type?.params,
            alpha: plan.opacity,
            smoothColors: { name: 'off', params: {} },
            solidInterior: false,
            clip,
          },
        },
      }));
      await Promise.resolve(b.commit());
      this.deps.setClipSignatures(repRef, JSON.stringify(clip));
    } catch (err) {
      this.deps.reportError(`Failed to recolor surface: ${errMessage(err)}`);
    }
  }

  private isEsGridUsableForColoring(
    grid: ElectrostaticGridV1,
    coloring: ElectrostaticsSurfaceLayer,
  ): boolean {
    const sig = `${coloring.fieldKey}|${coloring.structureFingerprint}|${coloring.targetFingerprint ?? ''}|${coloring.sourceKind}`;
    if (this.esColoringGridCheckCache.get(grid as object) === sig) return true;
    const ok = this.deps.isEsGridValid(grid, coloring);
    if (ok) this.esColoringGridCheckCache.set(grid as object, sig);
    return ok;
  }

  isMlpColoringTargetCurrent(coloring: HydrophobicitySurfaceLayer): boolean {
    if (!coloring.targetFingerprint) return true;
    const atoms: AtomRecord[] = [];
    const recordsKey: string[] = [];
    for (const objectId of coloring.objectIds) {
      const record = this.deps.getRecords().get(objectId);
      if (!record) return false;
      recordsKey.push(objectId);
      const rawKeys = coloring.targetKeys[objectId];
      if (!rawKeys || !rawKeys.length) continue;
      const keySet = new Set(rawKeys.map(stripDuplicateSuffix));
      for (const atom of record.atoms) {
        if (keySet.has(stripDuplicateSuffix(atom.key))) atoms.push(atom);
      }
    }
    const memoKey = `${coloring.fieldKey}|${coloring.targetFingerprint}|${recordsKey.join(',')}|${atoms.length}`;
    const cached = this.mlpTargetFpMemo.get(memoKey);
    if (cached && cached.count === atoms.length && cached.atoms.every((a, i) => a === atoms[i])) {
      return cached.ok;
    }
    const ok = hydrophobicityStructureFingerprint(atoms) === coloring.targetFingerprint;
    if (this.mlpTargetFpMemo.size > 8) this.mlpTargetFpMemo.clear();
    this.mlpTargetFpMemo.set(memoKey, { count: atoms.length, atoms, ok });
    return ok;
  }

}
