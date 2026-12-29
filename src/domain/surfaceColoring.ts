/**
 * Persistent, domain-owned surface layer state (`DomainState.surfaceColoring`).
 *
 * Multiple surface layers coexist, indexed by `layerId` on `layers`. Each layer
 * records its target object(s), optional selection/geometry parameters, field
 * reference (`fieldKey`), palette/domain, opacity, visibility, legend toggle and
 * compute mode (`independent` per object by default, or explicit `combined`).
 * Scene recall, undo/redo and project save capture this state without mutating
 * atom colors, `masks.surface` or overpaint layers.
 *
 * Backward compatibility: `normalizeSurfaceColoring` also accepts legacy
 * single-slot JSON (`{kind:'none'}`, `{kind:'electrostatics',...}`,
 * `{kind:'hydrophobicity',...}`) and migrates it to one preserved layer under
 * `LEGACY_SURFACE_LAYER_ID` without changing its field or visual parameters.
 */

export type SurfaceSurfaceType = 'molecular-surface' | 'gaussian-surface';
export type SurfaceComputeMode = 'independent' | 'combined';

export interface SurfaceLayerParticipant {
  objectId: string;
  revision: number;
  fingerprint?: string;
}

interface CommonSurfaceLayerFields {
  layerId: string;
  objectIds: string[];
  paletteId: string;
  domain: [number, number];
  surfaceType: SurfaceSurfaceType;
  probeRadius: number;
  opacity: number;
  /** Hidden layers keep their full config and fieldKey so re-show restores them. */
  visible: boolean;
  mode: SurfaceComputeMode;
  /** Participant object revisions recorded at compute time (drives stale checks). */
  participants?: SurfaceLayerParticipant[];
  showLegend?: boolean;
}

export interface ElectrostaticsSurfaceLayer extends CommonSurfaceLayerFields {
  kind: 'electrostatics';
  fieldKey: string;
  targetObjectId: string;
  /** Normal offset along the surface normal in Å (ChimeraX default 1.4). */
  offset: number;
  jobId?: string;
  /** Fingerprint of the grid's source structure ('unassigned' for external OpenDX). */
  structureFingerprint: string;
  /** Fingerprint of the target structure onto which the surface is mapped. */
  targetFingerprint?: string;
  sourceKind: string;
  solverUrl?: string;
}

export interface HydrophobicitySurfaceLayer extends CommonSurfaceLayerFields {
  kind: 'hydrophobicity';
  scaleId: string;
  target: 'all' | 'selection';
  targetKeys: Record<string, string[]>;
  /** MLP grid registry key when scaleId === 'mlp'. */
  fieldKey?: string;
  /** Fingerprint of target atoms this MLP field was computed from (cross-project guard). */
  targetFingerprint?: string;
}

export type SurfaceLayerState = ElectrostaticsSurfaceLayer | HydrophobicitySurfaceLayer;

/** Backward-compatible aliases for per-layer shapes. */
export type ElectrostaticsSurfaceColoring = ElectrostaticsSurfaceLayer;
export type HydrophobicitySurfaceColoring = HydrophobicitySurfaceLayer;

export interface SurfaceLayersState {
  kind: 'layers';
  layers: Record<string, SurfaceLayerState>;
  activeLayerId?: string | null;
}

export type SurfaceColoringState = SurfaceLayersState;

export const LEGACY_SURFACE_LAYER_ID = 'legacy-surface';
export const SURFACE_LAYER_OWNER_PREFIX = 'surface-layer:';

export const DEFAULT_SURFACE_COLORING: SurfaceColoringState = {
  kind: 'layers',
  layers: {},
  activeLayerId: null,
};

export function emptySurfaceColoring(): SurfaceColoringState {
  return { kind: 'layers', layers: {}, activeLayerId: null };
}

/** Per-layer FieldRepository ownerId convention (`surface-layer:<layerId>`). */
export function surfaceLayerFieldOwner(layerId: string): string {
  return `${SURFACE_LAYER_OWNER_PREFIX}${layerId}`;
}

/** Deterministic layerId for an independent ES layer on one object. */
export function esLayerIdForObject(objectId: string): string {
  return `es:${objectId}`;
}

/** Deterministic layerId for an independent hydrophobicity/MLP layer on one object. */
export function hydroLayerIdForObject(scaleId: string, objectId: string): string {
  return `hydro:${scaleId}:${objectId}`;
}

/** Deterministic layerId for a combined ES layer over explicit participant objects. */
export function combinedEsLayerId(objectIds: readonly string[]): string {
  return `es:combined:${[...objectIds].sort().join('+')}`;
}

/** Deterministic layerId for a combined hydrophobicity layer over participant objects. */
export function combinedHydroLayerId(scaleId: string, objectIds: readonly string[]): string {
  return `hydro:combined:${scaleId}:${[...objectIds].sort().join('+')}`;
}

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

function participantsOf(value: unknown): SurfaceLayerParticipant[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: SurfaceLayerParticipant[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.objectId !== 'string' || !rec.objectId) continue;
    const p: SurfaceLayerParticipant = {
      objectId: rec.objectId,
      revision: finiteOr(rec.revision, 0),
    };
    if (typeof rec.fingerprint === 'string' && rec.fingerprint) p.fingerprint = rec.fingerprint;
    out.push(p);
  }
  return out.length ? out : undefined;
}

function normalizeLayer(raw: unknown, fallbackLayerId: string): SurfaceLayerState | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const layerId =
    typeof rec.layerId === 'string' && rec.layerId ? rec.layerId : fallbackLayerId;
  if (!layerId) return null;

  const common = {
    layerId,
    visible: rec.visible !== false,
    mode: (rec.mode === 'combined' ? 'combined' : 'independent') as SurfaceComputeMode,
    ...(participantsOf(rec.participants)
      ? { participants: participantsOf(rec.participants)! }
      : {}),
  };

  if (rec.kind === 'electrostatics') {
    if (typeof rec.fieldKey !== 'string' || !rec.fieldKey) return null;
    const objectIds = stringList(rec.objectIds);
    if (!objectIds.length) return null;
    const targetObjectId =
      typeof rec.targetObjectId === 'string' && rec.targetObjectId ? rec.targetObjectId : objectIds[0]!;
    const out: ElectrostaticsSurfaceLayer = {
      kind: 'electrostatics',
      ...common,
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
    if (!ids.length) return null;
    const out: HydrophobicitySurfaceLayer = {
      kind: 'hydrophobicity',
      ...common,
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

  return null;
}

/**
 * Canonicalize any surface coloring state. Accepts canonical `{kind:'layers'}`
 * and legacy single-slot `{kind:'none'|'electrostatics'|'hydrophobicity'}` JSON.
 */
export function normalizeSurfaceColoring(raw: unknown): SurfaceColoringState {
  if (!raw || typeof raw !== 'object') return emptySurfaceColoring();
  const rec = raw as Record<string, unknown>;
  if (rec.kind === 'layers') {
    const layers: Record<string, SurfaceLayerState> = {};
    const rawLayers =
      rec.layers && typeof rec.layers === 'object' && !Array.isArray(rec.layers)
        ? (rec.layers as Record<string, unknown>)
        : {};
    for (const key of Object.keys(rawLayers)) {
      const normalized = normalizeLayer(rawLayers[key], key);
      if (normalized) layers[key] = { ...normalized, layerId: key } as SurfaceLayerState;
    }
    const keys = Object.keys(layers);
    const activeLayerId =
      typeof rec.activeLayerId === 'string' && layers[rec.activeLayerId]
        ? rec.activeLayerId
        : (keys[0] ?? null);
    return { kind: 'layers', layers, activeLayerId };
  }
  if (rec.kind === 'electrostatics' || rec.kind === 'hydrophobicity') {
    const legacyId =
      typeof rec.layerId === 'string' && rec.layerId ? rec.layerId : LEGACY_SURFACE_LAYER_ID;
    const layer = normalizeLayer({ ...rec, layerId: legacyId }, legacyId);
    if (!layer) return emptySurfaceColoring();
    return { kind: 'layers', layers: { [legacyId]: layer }, activeLayerId: legacyId };
  }
  return emptySurfaceColoring();
}

export function cloneLayer(layer: SurfaceLayerState): SurfaceLayerState {
  const base = {
    ...layer,
    objectIds: [...layer.objectIds],
    domain: [layer.domain[0], layer.domain[1]] as [number, number],
    ...(layer.participants ? { participants: layer.participants.map((p) => ({ ...p })) } : {}),
  };
  if (layer.kind === 'electrostatics') return base as ElectrostaticsSurfaceLayer;
  const targetKeys: Record<string, string[]> = {};
  for (const [id, keys] of Object.entries(layer.targetKeys)) targetKeys[id] = [...keys];
  return { ...base, targetKeys } as HydrophobicitySurfaceLayer;
}

export function cloneSurfaceColoring(state: SurfaceColoringState | undefined): SurfaceColoringState {
  if (!state || (state as { kind?: string }).kind !== 'layers') {
    return normalizeSurfaceColoring(state);
  }
  const layers: Record<string, SurfaceLayerState> = {};
  for (const [id, layer] of Object.entries(state.layers)) {
    layers[id] = cloneLayer({ ...layer, layerId: id });
  }
  const keys = Object.keys(layers);
  const activeLayerId =
    typeof state.activeLayerId === 'string' && layers[state.activeLayerId]
      ? state.activeLayerId
      : (keys[0] ?? null);
  return { kind: 'layers', layers, activeLayerId };
}

export function surfaceLayerFieldKey(layer: SurfaceLayerState): string | null {
  return typeof layer.fieldKey === 'string' && layer.fieldKey ? layer.fieldKey : null;
}

export function surfaceLayers(
  state: SurfaceColoringState | unknown,
): Record<string, SurfaceLayerState> {
  const sc = normalizeSurfaceColoring(state);
  return sc.layers;
}

export function hasSurfaceLayers(state: SurfaceColoringState | unknown): boolean {
  const sc = state && typeof state === 'object' ? (state as SurfaceColoringState) : null;
  if (sc && sc.kind === 'layers') return Object.keys(sc.layers).length > 0;
  return Object.keys(normalizeSurfaceColoring(state).layers).length > 0;
}

/** Stable display/panel order: activeLayerId first, then ascending layerId. */
export function orderedSurfaceLayers(state: SurfaceColoringState | unknown): SurfaceLayerState[] {
  const sc = normalizeSurfaceColoring(state);
  const list = Object.values(sc.layers);
  const activeId = sc.activeLayerId && sc.layers[sc.activeLayerId] ? sc.activeLayerId : null;
  list.sort((a, b) => {
    if (a.layerId === activeId) return -1;
    if (b.layerId === activeId) return 1;
    return a.layerId < b.layerId ? -1 : a.layerId > b.layerId ? 1 : 0;
  });
  return list;
}

export function electrostaticsSurfaceLayers(
  state: SurfaceColoringState | unknown,
): ElectrostaticsSurfaceLayer[] {
  return orderedSurfaceLayers(state).filter(
    (l): l is ElectrostaticsSurfaceLayer => l.kind === 'electrostatics',
  );
}

export function hydrophobicitySurfaceLayers(
  state: SurfaceColoringState | unknown,
): HydrophobicitySurfaceLayer[] {
  return orderedSurfaceLayers(state).filter(
    (l): l is HydrophobicitySurfaceLayer => l.kind === 'hydrophobicity',
  );
}

export function firstSurfaceLayer<K extends SurfaceLayerState['kind']>(
  state: SurfaceColoringState | unknown,
  kind: K,
): Extract<SurfaceLayerState, { kind: K }> | null {
  return (
    (orderedSurfaceLayers(state).find((l) => l.kind === kind) as
      | Extract<SurfaceLayerState, { kind: K }>
      | undefined) ?? null
  );
}

/** True when every recorded participant still has the same object revision. */
export function isSurfaceLayerRevisionCurrent(
  objects: ReadonlyArray<{ id: string; revision: number }>,
  layer: SurfaceLayerState,
): boolean {
  if (!layer.participants || !layer.participants.length) return true;
  for (const p of layer.participants) {
    const obj = objects.find((o) => o.id === p.objectId);
    if (!obj || obj.revision !== p.revision) return false;
  }
  return true;
}

/** Remove an object from a surface layers state (drops layers that used it). */
export function removeObjectFromSurfaceColoring(
  state: SurfaceColoringState,
  objectId: string,
): SurfaceColoringState {
  const sc = normalizeSurfaceColoring(state);
  let changed = false;
  const layers: Record<string, SurfaceLayerState> = {};
  for (const [id, layer] of Object.entries(sc.layers)) {
    const used =
      layer.objectIds.includes(objectId) ||
      (layer.kind === 'electrostatics' && layer.targetObjectId === objectId) ||
      layer.participants?.some((p) => p.objectId === objectId) === true;
    if (used) {
      changed = true;
      continue;
    }
    layers[id] = layer;
  }
  if (!changed) return sc;
  const activeLayerId =
    sc.activeLayerId && layers[sc.activeLayerId] ? sc.activeLayerId : (Object.keys(layers)[0] ?? null);
  return { kind: 'layers', layers, activeLayerId };
}
