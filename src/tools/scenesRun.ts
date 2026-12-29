import type { DomainState } from '../domain/state';
import {
  canonicalSceneGraphics,
  cloneCameraSnapshot,
  cloneScene,
  isCameraSnapshot,
  type SceneObjectStyle,
  type SceneRecord,
} from '../domain/scenes';
import { ensureRepColors, findObject, nextId, REP_KINDS } from '../domain/state';
import type { RepKind } from '../domain/types';
import { syncGraphicsWithViewSettings } from '../domain/graphicsSettings';
import { cloneSurfaceColoring, DEFAULT_SURFACE_COLORING } from '../domain/surfaceColoring';

/** Build a complete scene snapshot of the visual domain state plus a live camera (if available). */
export function snapshotScene(state: DomainState, name: string, rawCamera: unknown): SceneRecord {
  const objects: Record<string, SceneObjectStyle> = {};
  for (const obj of state.objects) {
    // Built from REP_KINDS so representations added later are always captured.
    const masks = Object.fromEntries(REP_KINDS.map((kind) => [kind, [] as string[]])) as Record<RepKind, string[]>;
    const mask = state.masks.get(obj.id);
    if (mask) {
      for (const kind of REP_KINDS) masks[kind] = [...(mask[kind] ?? [])].sort();
    }
    const repColors: Partial<Record<RepKind, Record<string, string>>> = {};
    for (const [kind, map] of state.repColors.get(obj.id) ?? []) {
      if (map.size) repColors[kind] = Object.fromEntries(map);
    }
    objects[obj.id] = {
      visible: state.objectVisible.get(obj.id) ?? true,
      masks,
      colors: Object.fromEntries(state.colors.get(obj.id) ?? []),
      labels: Object.fromEntries(state.labels.get(obj.id) ?? []),
      ...(Object.keys(repColors).length ? { repColors } : {}),
      ...(state.objectColors.has(obj.id) ? { objectColor: state.objectColors.get(obj.id) as string } : {}),
    };
  }
  return {
    id: nextId(state, 'scene'),
    name,
    createdAt: new Date().toISOString(),
    camera: isCameraSnapshot(rawCamera) ? cloneCameraSnapshot(rawCamera) : null,
    cameraMode: state.cameraMode,
    clipping: { ...state.clipping },
    stickRadius: state.stickRadius,
    lighting: { ...state.lighting },
    graphics: canonicalSceneGraphics(state.graphics, state.lighting, state.cameraMode),
    surfaceColoring: cloneSurfaceColoring(state.surfaceColoring),
    objects,
  };
}

export function findSceneByName(state: DomainState, name: string): SceneRecord | undefined {
  return state.scenes.find((scene) => scene.name === name);
}

export function requireSceneByName(state: DomainState, name: string): SceneRecord {
  const scene = findSceneByName(state, name);
  if (!scene) throw new Error(`Scene '${name}' was not found.`);
  return scene;
}

export function requireSceneById(state: DomainState, sceneId: string): SceneRecord {
  const scene = state.scenes.find((item) => item.id === sceneId);
  if (!scene) throw new Error(`Scene '${sceneId}' was not found.`);
  return scene;
}

/**
 * Apply a scene's visual snapshot to `state` in place (clipping, camera mode,
 * stick radius, lighting, object visibility / representations / colors / labels).
 */
export function applySceneToState(state: DomainState, scene: SceneRecord): void {
  const source = cloneScene(scene);
  state.clipping = { ...source.clipping };
  state.surfaceColoring = cloneSurfaceColoring(source.surfaceColoring ?? DEFAULT_SURFACE_COLORING);
  state.cameraMode = source.cameraMode;
  state.stickRadius = source.stickRadius;
  state.lighting = { ...source.lighting };
  state.graphics = syncGraphicsWithViewSettings(
    source.graphics ?? state.graphics,
    source.lighting.background,
    source.cameraMode,
  );
  for (const [objectId, style] of Object.entries(source.objects)) {
    const live = findObject(state, objectId);
    if (!live) continue;
    state.objectVisible.set(objectId, style.visible);
    const masks = {} as Record<RepKind, Set<string>>;
    for (const kind of REP_KINDS) {
      masks[kind] = new Set((style.masks[kind] ?? []).filter((key) => live.byKey.has(key)));
    }
    state.masks.set(objectId, masks);
    const colors = new Map<string, string>();
    for (const [key, value] of Object.entries(style.colors)) if (live.byKey.has(key)) colors.set(key, value);
    if (colors.size) state.colors.set(objectId, colors);
    else state.colors.delete(objectId);
    const labels = new Map<string, string>();
    for (const [key, value] of Object.entries(style.labels)) if (live.byKey.has(key)) labels.set(key, value);
    if (labels.size) state.labels.set(objectId, labels);
    else state.labels.delete(objectId);
    if (style.objectColor) state.objectColors.set(objectId, style.objectColor);
    else state.objectColors.delete(objectId);
    state.repColors.delete(objectId);
    for (const kind of REP_KINDS) {
      const overrides = style.repColors?.[kind];
      if (!overrides) continue;
      const entries = Object.entries(overrides).filter(([key]) => live.byKey.has(key));
      if (!entries.length) continue;
      const map = ensureRepColors(state, objectId, kind);
      for (const [key, value] of entries) map.set(key, value);
    }
  }
}
