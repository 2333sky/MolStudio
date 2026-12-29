/**
 * Pure surface-coloring planning and layer transition helpers.
 *
 * No React, zustand, Mol*, persistence or network imports: every function takes
 * a domain surface state / layer and returns a new value (or `null` when the
 * transition is a no-op). Ownership and viewer side effects belong to callers.
 */
import {
  cloneSurfaceColoring,
  electrostaticsSurfaceLayers,
  firstSurfaceLayer,
  hydrophobicitySurfaceLayers,
  isSurfaceLayerRevisionCurrent,
  normalizeSurfaceColoring,
  type HydrophobicitySurfaceLayer,
  type SurfaceColoringState,
  type SurfaceLayerState,
} from '../surfaceColoring';

export interface SurfaceLayerPatch {
  paletteId?: string;
  domain?: readonly number[];
  opacity?: number;
  visible?: boolean;
  showLegend?: boolean;
}

export function surfaceColoringRefsFor(
  objectId: string,
  layerId: string,
): { compRef: string; repRef: string } {
  const seg = encodeURIComponent(layerId);
  return {
    compRef: `ms/proj/${objectId}/surface-coloring/${seg}/comp`,
    repRef: `ms/proj/${objectId}/surface-coloring/${seg}/rep`,
  };
}

export function stripSurfaceKeySuffix(key: string): string {
  return key.replace(/#\d+$/, '');
}

export function surfaceSelectionIdentityFor(rawTarget: readonly string[] | undefined): string {
  if (!rawTarget || rawTarget.length === 0) return 'selection:empty';
  const sorted = rawTarget.map(stripSurfaceKeySuffix).sort();
  const joined = sorted.join('\n');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < joined.length; i++) {
    const c = joined.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
  }
  return `selection:${sorted.length}:${h1.toString(16)}:${h2.toString(16)}`;
}

export function hashSurfaceKeyList(keys: readonly string[]): number {
  let h = 2166136261;
  for (const key of keys) {
    for (let i = 0; i < key.length; i++) {
      h ^= key.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    h ^= 124;
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function surfacePolymerKeysForAtoms(
  atoms: readonly { key: string; isSolvent: boolean; isPolymer: boolean }[],
): string[] {
  const nonSolvent = atoms.filter((a) => !a.isSolvent);
  const polymer = nonSolvent.filter((a) => a.isPolymer !== false);
  const source = polymer.length > 0 ? polymer : nonSolvent;
  return [...new Set(source.map((a) => stripSurfaceKeySuffix(a.key)))];
}

export function resolveHydrophobicityLayer(
  scInput: SurfaceColoringState,
  layerId?: string,
): HydrophobicitySurfaceLayer | null {
  return layerId
    ? hydrophobicitySurfaceLayers(scInput).find((l) => l.layerId === layerId) ?? null
    : firstSurfaceLayer(scInput, 'hydrophobicity');
}

export function patchSurfaceLayerInColoring(
  current: SurfaceColoringState,
  layerId: string,
  patch: SurfaceLayerPatch,
): SurfaceColoringState | null {
  const sc = normalizeSurfaceColoring(current);
  const layer = sc.layers[layerId];
  if (!layer) return null;
  const next: SurfaceLayerState = { ...layer };
  let changed = false;
  if (patch.paletteId !== undefined && patch.paletteId !== layer.paletteId) {
    next.paletteId = patch.paletteId;
    changed = true;
  }
  if (
    patch.domain &&
    patch.domain.length === 2 &&
    Number.isFinite(patch.domain[0]) &&
    Number.isFinite(patch.domain[1]) &&
    patch.domain[1] > patch.domain[0] &&
    (layer.domain[0] !== patch.domain[0] || layer.domain[1] !== patch.domain[1])
  ) {
    next.domain = [patch.domain[0]!, patch.domain[1]!];
    changed = true;
  }
  if (patch.opacity !== undefined) {
    const clamped = Math.min(1, Math.max(0, patch.opacity));
    if (clamped !== layer.opacity) {
      next.opacity = clamped;
      changed = true;
    }
  }
  if (patch.visible !== undefined && patch.visible !== layer.visible) {
    next.visible = patch.visible;
    changed = true;
  }
  if (patch.showLegend !== undefined && patch.showLegend !== layer.showLegend) {
    next.showLegend = patch.showLegend;
    changed = true;
  }
  if (!changed) return null;
  sc.layers[layerId] = next;
  return sc;
}

export function setSurfaceLayerVisibilityInColoring(
  current: SurfaceColoringState,
  layerId: string,
  visible: boolean,
): SurfaceColoringState | null {
  const sc = normalizeSurfaceColoring(current);
  const layer = sc.layers[layerId];
  if (!layer || layer.visible === visible) return null;
  sc.layers[layerId] = { ...layer, visible };
  return sc;
}

export function setActiveSurfaceLayerInColoring(
  current: SurfaceColoringState,
  layerId: string,
): SurfaceColoringState | null {
  const sc = normalizeSurfaceColoring(current);
  if (!sc.layers[layerId] || sc.activeLayerId === layerId) return null;
  sc.activeLayerId = layerId;
  return sc;
}

/** Remove layers matching `predicate`, repairing activeLayerId and returning null on no-op. */
export function removeSurfaceLayersMatching(
  current: SurfaceColoringState,
  predicate: (layer: SurfaceLayerState) => boolean,
): SurfaceColoringState | null {
  const sc = cloneSurfaceColoring(current);
  let changed = false;
  for (const [id, layer] of Object.entries(sc.layers)) {
    if (predicate(layer)) {
      delete sc.layers[id];
      changed = true;
    }
  }
  if (!changed) return null;
  if (sc.activeLayerId && !sc.layers[sc.activeLayerId]) {
    sc.activeLayerId = Object.keys(sc.layers)[0] ?? null;
  }
  return sc;
}

export function recolorElectrostaticsLayerInColoring(
  current: SurfaceColoringState,
  layerId: string,
  paletteId: string,
  rangeR: number,
): SurfaceColoringState | null {
  const r = Math.abs(rangeR);
  if (!Number.isFinite(r) || r <= 0) return null;
  const layer = normalizeSurfaceColoring(current).layers[layerId];
  if (!layer || layer.kind !== 'electrostatics') return null;
  if (layer.paletteId === paletteId && layer.domain[0] === -r && layer.domain[1] === r) return null;
  const sc = normalizeSurfaceColoring(current);
  sc.layers[layerId] = { ...layer, paletteId, domain: [-r, r] };
  return sc;
}

export function setElectrostaticsLegendInColoring(
  current: SurfaceColoringState,
  layerId: string,
  show: boolean,
): SurfaceColoringState | null {
  const layer = normalizeSurfaceColoring(current).layers[layerId];
  if (!layer || layer.kind !== 'electrostatics') return null;
  if ((layer.showLegend ?? true) === show) return null;
  const sc = normalizeSurfaceColoring(current);
  sc.layers[layerId] = { ...layer, showLegend: show };
  return sc;
}

export function isSurfaceLayerStaleInDomain(
  objects: Parameters<typeof isSurfaceLayerRevisionCurrent>[0],
  sc: SurfaceColoringState,
  layerId: string,
): boolean {
  const layer = normalizeSurfaceColoring(sc).layers[layerId];
  if (!layer) return false;
  return !isSurfaceLayerRevisionCurrent(objects, layer);
}

export { electrostaticsSurfaceLayers, hydrophobicitySurfaceLayers, firstSurfaceLayer };
