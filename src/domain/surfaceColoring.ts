/**
 * Persistent, domain-owned surface coloring state.
 *
 * Electrostatic potential, Kyte–Doolittle hydrophobicity and MLP lipophilicity
 * surfaces all render through this single slot on `DomainState`, so only one
 * surface coloring is active at a time and scene recall / undo / project save
 * capture it without mutating atom colors or representation masks.
 */

export type SurfaceSurfaceType = 'molecular-surface' | 'gaussian-surface';

export interface ElectrostaticsSurfaceColoring {
  kind: 'electrostatics';
  fieldKey: string;
  objectIds: string[];
  targetObjectId: string;
  paletteId: string;
  domain: [number, number];
  /** Normal offset along the surface normal in Å (ChimeraX default 1.4). */
  offset: number;
  surfaceType: SurfaceSurfaceType;
  probeRadius: number;
  opacity: number;
  jobId?: string;
  /** Fingerprint of the grid's source structure ('unassigned' for external OpenDX). */
  structureFingerprint: string;
  /** Fingerprint of the target structure onto which the surface is mapped. */
  targetFingerprint?: string;
  sourceKind: string;
  solverUrl?: string;
  showLegend?: boolean;
}

export interface HydrophobicitySurfaceColoring {
  kind: 'hydrophobicity';
  scaleId: string;
  paletteId: string;
  domain: [number, number];
  objectIds: string[];
  target: 'all' | 'selection';
  targetKeys: Record<string, string[]>;
  /** MLP grid registry key when scaleId === 'mlp'. */
  fieldKey?: string;
  /** Fingerprint of target atoms this MLP field was computed from (cross-project guard). */
  targetFingerprint?: string;
  surfaceType: SurfaceSurfaceType;
  probeRadius: number;
  opacity: number;
  showLegend?: boolean;
}

export type SurfaceColoringState =
  | { kind: 'none' }
  | ElectrostaticsSurfaceColoring
  | HydrophobicitySurfaceColoring;

export const DEFAULT_SURFACE_COLORING: SurfaceColoringState = { kind: 'none' };

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function surfaceTypeOf(value: unknown): SurfaceSurfaceType {
  return value === 'gaussian-surface' ? 'gaussian-surface' : 'molecular-surface';
}

function domainOf(value: unknown, fallback: [number, number]): [number, number] {
  if (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === 'number' &&
    Number.isFinite(value[0]) &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[1]) &&
    value[1] > value[0]
  ) {
    return [value[0], value[1]];
  }
  return [fallback[0], fallback[1]];
}

export function normalizeSurfaceColoring(raw: unknown): SurfaceColoringState {
  if (!raw || typeof raw !== 'object') return { kind: 'none' };
  const rec = raw as Record<string, unknown>;
  if (rec.kind === 'electrostatics') {
    if (typeof rec.fieldKey !== 'string' || !rec.fieldKey) return { kind: 'none' };
    const objectIds = stringList(rec.objectIds);
    if (!objectIds.length) return { kind: 'none' };
    const targetObjectId =
      typeof rec.targetObjectId === 'string' && rec.targetObjectId ? rec.targetObjectId : objectIds[0]!;
    const out: ElectrostaticsSurfaceColoring = {
      kind: 'electrostatics',
      fieldKey: rec.fieldKey,
      objectIds,
      targetObjectId,
      paletteId: typeof rec.paletteId === 'string' && rec.paletteId ? rec.paletteId : 'red-white-blue',
      domain: domainOf(rec.domain, [-10, 10]),
      offset: finiteOr(rec.offset, 1.4),
      surfaceType: surfaceTypeOf(rec.surfaceType),
      probeRadius: Math.max(0.1, finiteOr(rec.probeRadius, 1.4)),
      opacity: Math.min(1, Math.max(0, finiteOr(rec.opacity, 1))),
      structureFingerprint: typeof rec.structureFingerprint === 'string' ? rec.structureFingerprint : '',
      sourceKind: typeof rec.sourceKind === 'string' ? rec.sourceKind : 'solver',
    };
    if (typeof rec.targetFingerprint === 'string' && rec.targetFingerprint) {
      out.targetFingerprint = rec.targetFingerprint;
    }
    if (typeof rec.jobId === 'string' && rec.jobId) out.jobId = rec.jobId;
    if (typeof rec.solverUrl === 'string' && rec.solverUrl) out.solverUrl = rec.solverUrl;
    if (typeof rec.showLegend === 'boolean') out.showLegend = rec.showLegend;
    return out;
  }
  if (rec.kind === 'hydrophobicity') {
    const targetKeys: Record<string, string[]> = {};
    if (rec.targetKeys && typeof rec.targetKeys === 'object' && !Array.isArray(rec.targetKeys)) {
      for (const [objId, keys] of Object.entries(rec.targetKeys as Record<string, unknown>)) {
        const list = stringList(keys);
        if (list.length) targetKeys[objId] = list;
      }
    }
    const objectIds = stringList(rec.objectIds).filter((id) => (targetKeys[id]?.length ?? 0) > 0);
    const ids = objectIds.length ? objectIds : Object.keys(targetKeys);
    if (!ids.length) return { kind: 'none' };
    const out: HydrophobicitySurfaceColoring = {
      kind: 'hydrophobicity',
      scaleId: typeof rec.scaleId === 'string' && rec.scaleId ? rec.scaleId : 'mlp',
      paletteId: typeof rec.paletteId === 'string' && rec.paletteId ? rec.paletteId : 'lipophilicity',
      domain: domainOf(rec.domain, [-20, 20]),
      objectIds: ids,
      target: rec.target === 'selection' ? 'selection' : 'all',
      targetKeys,
      surfaceType: surfaceTypeOf(rec.surfaceType),
      probeRadius: Math.max(0.1, finiteOr(rec.probeRadius, 1.4)),
      opacity: Math.min(1, Math.max(0, finiteOr(rec.opacity, 1))),
    };
    if (typeof rec.showLegend === 'boolean') out.showLegend = rec.showLegend;
    if (typeof rec.fieldKey === 'string' && rec.fieldKey) out.fieldKey = rec.fieldKey;
    if (typeof rec.targetFingerprint === 'string' && rec.targetFingerprint) {
      out.targetFingerprint = rec.targetFingerprint;
    }
    return out;
  }
  return { kind: 'none' };
}

export function cloneSurfaceColoring(state: SurfaceColoringState | undefined): SurfaceColoringState {
  if (!state || state.kind === 'none') return { kind: 'none' };
  if (state.kind === 'electrostatics') {
    return {
      ...state,
      objectIds: [...state.objectIds],
      domain: [state.domain[0], state.domain[1]],
    };
  }
  const targetKeys: Record<string, string[]> = {};
  for (const [id, keys] of Object.entries(state.targetKeys)) targetKeys[id] = [...keys];
  return {
    ...state,
    objectIds: [...state.objectIds],
    domain: [state.domain[0], state.domain[1]],
    targetKeys,
  };
}
