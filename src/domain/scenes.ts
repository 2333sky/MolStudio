import type { ClippingSettings, LightingSettings, RepKind, SceneView } from './types';
import { REP_KINDS } from './state';
import { normalizeClipping } from './clipping';
import { cloneSurfaceColoring, normalizeSurfaceColoring, type SurfaceColoringState } from './surfaceColoring';
import { clampStickRadius } from './constants';
import {
  legacyLightingToGraphicsSettings,
  normalizeGraphicsSettings,
  syncGraphicsWithViewSettings,
  type GraphicsSettingsV1,
} from './graphicsSettings';

/** Canonical graphics stored on a scene: graphics.background/camera agree with scene lighting/cameraMode. */
export function canonicalSceneGraphics(
  graphics: unknown,
  lighting: LightingSettings,
  cameraMode: 'perspective' | 'orthographic',
): GraphicsSettingsV1 {
  const base =
    graphics !== undefined && graphics !== null
      ? normalizeGraphicsSettings(graphics)
      : legacyLightingToGraphicsSettings(lighting);
  return syncGraphicsWithViewSettings(base, lighting.background, cameraMode);
}

/** Serializable Mol* camera state (see engine/molstarAdapter setCameraSnapshot). */
export interface CameraSnapshot {
  mode: 'perspective' | 'orthographic';
  position: [number, number, number];
  target: [number, number, number];
  up: [number, number, number];
  fov: number;
  radius: number;
  radiusMax: number;
  clipFar: boolean;
  fog?: number;
  minNear: number;
  minFar: number;
}

export interface SceneObjectStyle {
  visible: boolean;
  masks: Record<RepKind, string[]>;
  colors: Record<string, string>;
  labels: Record<string, string>;
  /** Atom-level `<rep>_color` overrides (absent means "follow atom colors"). */
  repColors?: Partial<Record<RepKind, Record<string, string>>>;
  /** PyMOL's object-level color (absent means "no object color"). */
  objectColor?: string;
}

export interface SceneRecord {
  id: string;
  name: string;
  createdAt: string;
  camera: CameraSnapshot | null;
  cameraMode: 'perspective' | 'orthographic';
  clipping: ClippingSettings;
  stickRadius: number;
  lighting: LightingSettings;
  /** Optional on manually built literals; always populated by cloneScene/snapshot/parse. */
  graphics?: GraphicsSettingsV1;
  /** Optional so legacy scenes/checksums without surface coloring stay unchanged. */
  surfaceColoring?: SurfaceColoringState;
  objects: Record<string, SceneObjectStyle>;
}

export function sceneSummary(scene: SceneRecord): SceneView {
  return {
    id: scene.id,
    name: scene.name,
    createdAt: scene.createdAt,
    hasCamera: scene.camera !== null,
    clipping: { ...scene.clipping },
  };
}

export function cloneScene(scene: SceneRecord): SceneRecord {
  return {
    ...scene,
    camera: scene.camera
      ? {
          ...scene.camera,
          position: [...scene.camera.position] as [number, number, number],
          target: [...scene.camera.target] as [number, number, number],
          up: [...scene.camera.up] as [number, number, number],
        }
      : null,
    clipping: { ...scene.clipping },
    lighting: { ...scene.lighting },
    graphics: canonicalSceneGraphics(scene.graphics, scene.lighting, scene.cameraMode),
    ...(scene.surfaceColoring !== undefined ? { surfaceColoring: cloneSurfaceColoring(scene.surfaceColoring) } : {}),
    objects: Object.fromEntries(
      Object.entries(scene.objects).map(([id, style]) => [
        id,
        {
          visible: style.visible,
          masks: Object.fromEntries(REP_KINDS.map((kind) => [kind, [...(style.masks[kind] ?? [])]])) as Record<RepKind, string[]>,
          colors: { ...style.colors },
          labels: { ...style.labels },
          ...(style.repColors
            ? {
                repColors: Object.fromEntries(
                  Object.entries(style.repColors).map(([kind, map]) => [kind, { ...(map ?? {}) }]),
                ) as Partial<Record<RepKind, Record<string, string>>>,
              }
            : {}),
          ...(style.objectColor ? { objectColor: style.objectColor } : {}),
        },
      ]),
    ),
  };
}

export function cloneCameraSnapshot(camera: CameraSnapshot): CameraSnapshot {
  return {
    ...camera,
    position: [...camera.position] as [number, number, number],
    target: [...camera.target] as [number, number, number],
    up: [...camera.up] as [number, number, number],
  };
}

/** Portable scene file: a snapshot plus the atom-mapping fingerprints it was built from. */
export interface SceneFileObjectRef {
  id: string;
  name: string;
  atomCount: number;
  signature: string;
}

export interface SceneFilePayload {
  format: 'molstudio-scene';
  version: 1;
  exportedAt: string;
  scene: SceneRecord;
  objects: SceneFileObjectRef[];
}

export interface SceneFile extends SceneFilePayload {
  checksum: string;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(',')}}`;
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `fnv1a-${hash.toString(16).padStart(8, '0')}`;
}

export function sceneFileChecksum(payload: SceneFilePayload): string {
  return fnv1a(stableStringify(payload));
}

export function serializeSceneFile(
  scene: SceneRecord,
  objects: SceneFileObjectRef[],
  exportedAt = new Date().toISOString(),
): string {
  const payload: SceneFilePayload = {
    format: 'molstudio-scene',
    version: 1,
    exportedAt,
    scene: cloneScene(scene),
    objects: objects.map((o) => ({ ...o })),
  };
  const file: SceneFile = { ...payload, checksum: sceneFileChecksum(payload) };
  return `${JSON.stringify(file, null, 2)}\n`;
}

export function isCameraSnapshot(value: unknown): value is CameraSnapshot {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (v.mode !== 'perspective' && v.mode !== 'orthographic') return false;
  for (const field of ['position', 'target', 'up']) {
    const arr = v[field];
    if (!Array.isArray(arr) || arr.length !== 3 || arr.some((n) => typeof n !== 'number' || !Number.isFinite(n))) return false;
  }
  for (const field of ['fov', 'radius', 'radiusMax', 'minNear', 'minFar']) {
    if (typeof v[field] !== 'number' || !Number.isFinite(v[field])) return false;
  }
  if (typeof v.clipFar !== 'boolean') return false;
  return true;
}

function normalizeSceneStyle(value: unknown): SceneObjectStyle {
  if (!value || typeof value !== 'object') throw new Error('Scene file object style is missing.');
  const raw = value as Partial<SceneObjectStyle>;
  if (typeof raw.visible !== 'boolean') throw new Error('Scene file object visibility is invalid.');
  if (!raw.masks || typeof raw.masks !== 'object') throw new Error('Scene file representation masks are invalid.');
  // Keep exactly the mask keys the file carries. The file checksum is computed over
  // this normalized payload, so injecting a key for a representation added after the
  // file was written (or dropping an unknown one) would make older files fail to load.
  const masks = {} as Record<RepKind, string[]>;
  for (const [kind, list] of Object.entries(raw.masks as Record<string, unknown>)) {
    if (!Array.isArray(list) || list.some((k) => typeof k !== 'string')) {
      throw new Error(`Scene file mask for "${kind}" is invalid.`);
    }
    masks[kind as RepKind] = [...(list as string[])];
  }
  const asStringRecord = (input: unknown, label: string): Record<string, string> => {
    if (input === undefined) return {};
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error(`Scene file ${label} is invalid.`);
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (typeof v !== 'string') throw new Error(`Scene file ${label} contains a non-string value.`);
      out[k] = v;
    }
    return out;
  };
  let repColors: Partial<Record<RepKind, Record<string, string>>> | undefined;
  if (raw.repColors !== undefined) {
    if (!raw.repColors || typeof raw.repColors !== 'object' || Array.isArray(raw.repColors)) {
      throw new Error('Scene file representation colors are invalid.');
    }
    repColors = {};
    for (const [kind, map] of Object.entries(raw.repColors as Record<string, unknown>)) {
      if (!REP_KINDS.includes(kind as RepKind)) continue;
      repColors[kind as RepKind] = asStringRecord(map, `repColors.${kind}`);
    }
  }
  return {
    visible: raw.visible,
    masks,
    colors: asStringRecord(raw.colors, 'colors'),
    labels: asStringRecord(raw.labels, 'labels'),
    ...(repColors ? { repColors } : {}),
    ...(typeof raw.objectColor === 'string' ? { objectColor: raw.objectColor } : {}),
  };
}

function normalizeSceneFileScene(value: unknown): { scene: SceneRecord; hasGraphics: boolean } {
  if (!value || typeof value !== 'object') throw new Error('Scene file has no scene record.');
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== 'string' || !raw.id) throw new Error('Scene file scene id is invalid.');
  if (typeof raw.name !== 'string' || !raw.name.trim()) throw new Error('Scene file scene name is invalid.');
  if (typeof raw.createdAt !== 'string') throw new Error('Scene file scene timestamp is invalid.');
  if (raw.camera !== null && raw.camera !== undefined && !isCameraSnapshot(raw.camera)) {
    throw new Error('Scene file camera snapshot is invalid or incomplete.');
  }
  if (raw.cameraMode !== 'perspective' && raw.cameraMode !== 'orthographic') {
    throw new Error('Scene file camera mode is invalid.');
  }
  const clipping = raw.clipping as Record<string, unknown> | undefined;
  if (
    !clipping ||
    typeof clipping.enabled !== 'boolean' ||
    (clipping.mode !== 'near' && clipping.mode !== 'far' && clipping.mode !== 'slab') ||
    typeof clipping.near !== 'number' ||
    !Number.isFinite(clipping.near) ||
    typeof clipping.far !== 'number' ||
    !Number.isFinite(clipping.far)
  ) {
    throw new Error('Scene file clipping settings are invalid.');
  }
  if (typeof raw.stickRadius !== 'number' || !Number.isFinite(raw.stickRadius)) {
    throw new Error('Scene file stick radius is invalid.');
  }
  const lighting = raw.lighting as Record<string, unknown> | undefined;
  if (
    !lighting ||
    !['classic', 'flat', 'outline', 'soft-shadows', 'publication'].includes(String(lighting.preset)) ||
    typeof lighting.background !== 'string'
  ) {
    throw new Error('Scene file lighting settings are invalid.');
  }
  if (!raw.objects || typeof raw.objects !== 'object' || Array.isArray(raw.objects)) {
    throw new Error('Scene file object styles are invalid.');
  }
  const objects: Record<string, SceneObjectStyle> = {};
  for (const [id, style] of Object.entries(raw.objects as Record<string, unknown>)) {
    objects[id] = normalizeSceneStyle(style);
  }
  const legacyLighting: LightingSettings = {
    preset: lighting.preset as LightingSettings['preset'],
    background: lighting.background,
  };
  const hasGraphics = raw.graphics !== undefined;
  const baseScene: SceneRecord = {
    id: raw.id,
    name: raw.name,
    createdAt: raw.createdAt,
    camera: raw.camera ? cloneCameraSnapshot(raw.camera as CameraSnapshot) : null,
    cameraMode: raw.cameraMode,
    clipping: normalizeClipping({
      enabled: clipping.enabled,
      mode: clipping.mode as ClippingSettings['mode'],
      near: clipping.near,
      far: clipping.far,
      ...(clipping.nearActive !== undefined || clipping.farActive !== undefined
        ? { nearActive: clipping.nearActive === true, farActive: clipping.farActive === true }
        : {}),
    }),
    stickRadius: clampStickRadius(raw.stickRadius),
    lighting: legacyLighting,
    objects,
  };
  if (raw.surfaceColoring !== undefined) {
    baseScene.surfaceColoring = normalizeSurfaceColoring(raw.surfaceColoring);
  }
  if (!hasGraphics) {
    // Legacy files (pre-graphics) checksum-verified over their exact pre-migration scene shape.
    return { scene: baseScene, hasGraphics: false };
  }
  return {
    scene: {
      ...baseScene,
      graphics: canonicalSceneGraphics(raw.graphics, legacyLighting, baseScene.cameraMode),
    },
    hasGraphics: true,
  };
}

export function parseSceneFile(text: string): SceneFilePayload {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('Scene file is not valid JSON.');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Scene file root must be a JSON object.');
  const file = raw as Partial<SceneFile>;
  if (file.format !== 'molstudio-scene' || file.version !== 1) {
    throw new Error('Not a MolStudio scene file (expected format molstudio-scene, version 1).');
  }
  if (typeof file.checksum !== 'string') throw new Error('Scene file is missing its checksum.');
  if (typeof file.exportedAt !== 'string') throw new Error('Scene file export timestamp is invalid.');
  const normalized = normalizeSceneFileScene(file.scene);
  const hasGraphics = normalized.hasGraphics;
  if (!Array.isArray(file.objects)) throw new Error('Scene file object fingerprints are missing.');
  const objects: SceneFileObjectRef[] = file.objects.map((entry) => {
    if (!entry || typeof entry !== 'object') throw new Error('Scene file object fingerprint is invalid.');
    const e = entry as unknown as Record<string, unknown>;
    if (
      typeof e.id !== 'string' ||
      typeof e.name !== 'string' ||
      typeof e.atomCount !== 'number' ||
      !Number.isInteger(e.atomCount) ||
      e.atomCount < 0 ||
      typeof e.signature !== 'string' ||
      !e.signature
    ) {
      throw new Error('Scene file object fingerprint is invalid.');
    }
    return { id: e.id, name: e.name, atomCount: e.atomCount, signature: e.signature };
  });
  const checksumPayload: SceneFilePayload = {
    format: 'molstudio-scene',
    version: 1,
    exportedAt: file.exportedAt,
    scene: normalized.scene,
    objects,
  };
  if (sceneFileChecksum(checksumPayload) !== file.checksum) {
    throw new Error('Scene file checksum mismatch; the file may have been corrupted or edited since export.');
  }
  const scene: SceneRecord = hasGraphics
    ? normalized.scene
    : {
        ...normalized.scene,
        graphics: canonicalSceneGraphics(undefined, normalized.scene.lighting, normalized.scene.cameraMode),
      };
  return { format: 'molstudio-scene', version: 1, exportedAt: file.exportedAt, scene, objects };
}
