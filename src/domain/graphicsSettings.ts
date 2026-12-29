/**
 * Versioned, engine-neutral GraphicsSettingsV1 model (issue #22 §9.1, §9.9).
 *
 * Pure, deterministic normalization and legacy `LightingSettings` migration.
 * Only Mol* 5.14 capabilities verified non-inert by PR-E0 are modeled here:
 * - `renderer.ambientIntensity` / `ambientColor` / `exposure` / `light` (complete light objects)
 * - `postprocessing.occlusion` / `shadow` / `outline` (silhouette) / `dof` / `antialiasing` / `bloom`
 * - top-level `cameraFog` (intensity in the verified non-inert band [65, 100])
 *
 * Optional fields (`lighting.fillLight`, `background.gradient`, `output.rayTracing`,
 * `output.samples`, and the global `material` knobs) mean "not exposed / not
 * applicable" — normalizers omit them rather than inventing hidden defaults.
 */

import { normalizeBackgroundSetting, DEFAULT_BACKGROUND } from './lighting';
import { directionToMolstarLightAngles, molstarLightAnglesToDirection } from '../graphics/lightDirection';

export const LEGACY_LIGHTING_PRESET_IDS = [
  'classic',
  'flat',
  'outline',
  'soft-shadows',
  'publication',
] as const;

export type LegacyLightingPresetId = (typeof LEGACY_LIGHTING_PRESET_IDS)[number];

export type GraphicsPresetSource = 'chimerax' | 'molstar' | 'pymol' | 'molstudio';

export const GRAPHICS_PRESET_SOURCES: readonly GraphicsPresetSource[] = [
  'chimerax',
  'molstar',
  'pymol',
  'molstudio',
];

export type GraphicsLightingModel = 'classic' | 'ambient-only' | 'multi-light' | 'custom';
export type GraphicsAntialiasing = 'off' | 'default' | 'high';
export type GraphicsCameraProjection = 'perspective' | 'orthographic';
export type GraphicsOutputMode = 'interactive' | 'high-quality';

export type DirectionTuple = [number, number, number];

export interface DirectionalLightSetting {
  intensity: number;
  /** Mol* light spherical direction vector (see lightDirection.ts convention). */
  direction: DirectionTuple;
  /** Lowercase #rrggbb hex color. */
  color: string;
}

export interface GraphicsSettingsV1 {
  version: 1;
  /** Last applied preset provenance (metadata only; never compared for Modified). */
  preset: { id: string; source: GraphicsPresetSource } | null;
  lighting: {
    model: GraphicsLightingModel;
    ambientIntensity: number;
    ambientColor: string;
    exposure: number;
    keyLight: DirectionalLightSetting;
    fillLight?: DirectionalLightSetting;
  };
  /** Reserved for future per-representation material settings. Mol* 5.14 exposes no global Canvas3D specular/shininess. */
  material: Record<string, never>;
  effects: {
    ambientOcclusion: { enabled: boolean; radius: number; bias: number };
    shadow: { enabled: boolean; steps: number; maxDistance: number; tolerance: number };
    /** Independent Silhouette setting mapped to postprocessing.outline. */
    outline: { enabled: boolean; scale: number; threshold: number; color: string };
    /** Fog / depth cueing via top-level cameraFog. `strength` is intensity clamped to [65, 100]. */
    fog: { enabled: boolean; strength: number };
    depthOfField: { enabled: boolean };
    antialiasing: GraphicsAntialiasing;
  };
  background: {
    color: string;
    gradient?: { top: string; bottom: string };
  };
  camera: {
    projection: GraphicsCameraProjection;
    /** Full vertical field of view in radians (Mol* Camera.Snapshot convention). */
    fov: number;
  };
  output: {
    mode: GraphicsOutputMode;
    /** Export-only metadata; never enables real-time IlluminationPass in E1. */
    rayTracing?: boolean;
    samples?: number;
  };
}

export type GraphicsSettingsPatch = {
  lighting?: Partial<Omit<GraphicsSettingsV1['lighting'], 'keyLight' | 'fillLight'>> & {
    keyLight?: Partial<DirectionalLightSetting>;
    fillLight?: Partial<DirectionalLightSetting> | null;
  };
  effects?: {
    ambientOcclusion?: Partial<GraphicsSettingsV1['effects']['ambientOcclusion']>;
    shadow?: Partial<GraphicsSettingsV1['effects']['shadow']>;
    outline?: Partial<GraphicsSettingsV1['effects']['outline']>;
    fog?: Partial<GraphicsSettingsV1['effects']['fog']>;
    depthOfField?: Partial<GraphicsSettingsV1['effects']['depthOfField']>;
    antialiasing?: GraphicsAntialiasing;
  };
  background?: { color?: string; gradient?: { top: string; bottom: string } | null };
  camera?: Partial<GraphicsSettingsV1['camera']>;
  output?: Partial<GraphicsSettingsV1['output']>;
};

/** Verified minimum cameraFog intensity on Mol* 5.14 (below 65 is near-inert per E0 spike). */
export const MIN_VERIFIED_FOG_INTENSITY = 65;
export const MAX_VERIFIED_FOG_INTENSITY = 100;
export const DEFAULT_CAMERA_FOV_RADIANS = Math.PI / 4;
export const MIN_CAMERA_FOV_RADIANS = 0.1;
export const MAX_CAMERA_FOV_RADIANS = 2.5;

const LIGHT_MODELS: readonly GraphicsLightingModel[] = ['classic', 'ambient-only', 'multi-light', 'custom'];
const ANTIALIASING_MODES: readonly GraphicsAntialiasing[] = ['off', 'default', 'high'];
const HEX6_RE = /^#[0-9a-f]{6}$/i;
const HEX3_RE = /^#[0-9a-f]{3}$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteInRange(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function integerInRange(value: unknown, fallback: number, min: number, max: number): number {
  return Math.round(finiteInRange(value, fallback, min, max));
}

function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function oneOf<T extends string>(value: unknown, options: readonly T[], fallback: T): T {
  return typeof value === 'string' && (options as readonly string[]).includes(value) ? (value as T) : fallback;
}

export function normalizeHexColor(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const text = value.trim();
  if (HEX6_RE.test(text)) return text.toLowerCase();
  if (HEX3_RE.test(text)) {
    return `#${text[1]}${text[1]}${text[2]}${text[2]}${text[3]}${text[3]}`.toLowerCase();
  }
  return fallback;
}

/** Viewport background string ('white' | '#rgb' | '#rrggbb' | legacy 'dark') to solid #rrggbb hex. */
export function backgroundToHex(value: unknown): string {
  const normalized = normalizeBackgroundSetting(value);
  return normalizeHexColor(normalized, '#ffffff');
}

export function hexColorToNumber(hex: string): number {
  const clean = normalizeHexColor(hex, '#000000').slice(1);
  return Number.parseInt(clean, 16);
}

export function isLegacyLightingPresetId(value: unknown): value is LegacyLightingPresetId {
  return typeof value === 'string' && (LEGACY_LIGHTING_PRESET_IDS as readonly string[]).includes(value);
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export function normalizeDirection(value: unknown, fallback: DirectionTuple): DirectionTuple {
  if (!Array.isArray(value) && !(value && typeof value === 'object')) return [...fallback];
  const arr = value as ArrayLike<unknown>;
  const raw = [arr[0], arr[1], arr[2]];
  if (raw.some((n) => typeof n !== 'number' || !Number.isFinite(n as number))) return [...fallback];
  const nums = raw as [number, number, number];
  const len = Math.hypot(nums[0], nums[1], nums[2]);
  if (len === 0) return [...fallback];
  return [round6(nums[0] / len), round6(nums[1] / len), round6(nums[2] / len)];
}

/** Mol* inclination/azimuth angles (degrees) for a light's direction vector via E0 helper. */
export function lightAnglesFromSetting(light: Pick<DirectionalLightSetting, 'direction'>): {
  inclination: number;
  azimuth: number;
} {
  const angles = directionToMolstarLightAngles(light.direction);
  return {
    inclination: Math.round(angles.inclination * 1e4) / 1e4,
    azimuth: Math.round(angles.azimuth * 1e4) / 1e4,
  };
}

export function lightSettingFromAngles(
  angles: { inclination: number; azimuth: number },
  intensity: number,
  color = '#ffffff',
): DirectionalLightSetting {
  const inclination = Math.min(180, Math.max(0, angles.inclination));
  const azimuth = ((angles.azimuth % 360) + 360) % 360;
  const vec = molstarLightAnglesToDirection({ inclination, azimuth });
  return { intensity, direction: normalizeDirection(vec, vec), color: normalizeHexColor(color, '#ffffff') };
}

function baseGraphicsSettings(): GraphicsSettingsV1 {
  return {
    version: 1,
    preset: null,
    lighting: {
      model: 'classic',
      ambientIntensity: 0.4,
      ambientColor: '#ffffff',
      exposure: 1,
      keyLight: lightSettingFromAngles({ inclination: 150, azimuth: 320 }, 0.6, '#ffffff'),
    },
    material: {},
    effects: {
      ambientOcclusion: { enabled: false, radius: 5, bias: 0.8 },
      shadow: { enabled: false, steps: 16, maxDistance: 10, tolerance: 0.8 },
      outline: { enabled: false, scale: 1, threshold: 0.33, color: '#000000' },
      fog: { enabled: false, strength: 75 },
      depthOfField: { enabled: false },
      antialiasing: 'default',
    },
    background: { color: '#ffffff' },
    camera: { projection: 'perspective', fov: DEFAULT_CAMERA_FOV_RADIANS },
    output: { mode: 'interactive' },
  };
}

export function defaultGraphicsSettings(): GraphicsSettingsV1 {
  return legacyLightingToGraphicsSettings({ preset: 'classic', background: DEFAULT_BACKGROUND });
}

/** Migrate legacy `LightingSettings { preset, background }` into normalized GraphicsSettingsV1. */
export function legacyLightingToGraphicsSettings(raw: unknown): GraphicsSettingsV1 {
  const input = isPlainObject(raw) ? raw : {};
  const preset = isLegacyLightingPresetId(input.preset) ? input.preset : 'classic';
  const bgHex = backgroundToHex(input.background);
  const g = baseGraphicsSettings();
  g.preset = { id: preset, source: 'molstudio' };
  g.background.color = bgHex;
  switch (preset) {
    case 'flat':
      g.lighting.ambientIntensity = 0.9;
      break;
    case 'outline':
      g.effects.outline.enabled = true;
      break;
    case 'soft-shadows':
      g.effects.shadow.enabled = true;
      break;
    case 'publication':
      g.lighting.ambientIntensity = 0.55;
      g.effects.outline.enabled = true;
      g.effects.shadow.enabled = true;
      g.effects.ambientOcclusion = { enabled: true, radius: 5, bias: 1.1 };
      break;
    case 'classic':
    default:
      break;
  }
  return g;
}

/**
 * Pure deterministic normalizer. Accepts partial V1 objects, malformed values
 * (NaN, Infinity, negative radii, unknown variants, null), or a legacy
 * `LightingSettings` object directly. Always returns a fresh object with `version: 1`
 * and no `undefined`-valued keys (safe for stable serialization and checksums).
 */
export function normalizeGraphicsSettings(raw: unknown): GraphicsSettingsV1 {
  if (isPlainObject(raw) && typeof raw.preset === 'string' && raw.lighting === undefined) {
    return legacyLightingToGraphicsSettings(raw);
  }
  const input = isPlainObject(raw) ? raw : {};
  const base = baseGraphicsSettings();
  const out = base;

  if (isPlainObject(input.preset)) {
    const id = typeof input.preset.id === 'string' ? input.preset.id.trim() : '';
    const source = input.preset.source;
    if (id && typeof source === 'string' && (GRAPHICS_PRESET_SOURCES as readonly string[]).includes(source)) {
      out.preset = { id, source: source as GraphicsPresetSource };
    }
  }

  const l = isPlainObject(input.lighting) ? input.lighting : {};
  const keyRaw = isPlainObject(l.keyLight) ? l.keyLight : {};
  out.lighting = {
    model: oneOf(l.model, LIGHT_MODELS, base.lighting.model),
    ambientIntensity: finiteInRange(l.ambientIntensity, base.lighting.ambientIntensity, 0, 2),
    ambientColor: normalizeHexColor(l.ambientColor, base.lighting.ambientColor),
    exposure: finiteInRange(l.exposure, base.lighting.exposure, 0, 3),
    keyLight: {
      intensity: finiteInRange(keyRaw.intensity, base.lighting.keyLight.intensity, 0, 5),
      direction: normalizeDirection(keyRaw.direction, base.lighting.keyLight.direction),
      color: normalizeHexColor(keyRaw.color, base.lighting.keyLight.color),
    },
  };
  if (isPlainObject(l.fillLight)) {
    out.lighting.fillLight = {
      intensity: finiteInRange(l.fillLight.intensity, 0, 0, 5),
      direction: normalizeDirection(l.fillLight.direction, [0, 0, -1]),
      color: normalizeHexColor(l.fillLight.color, '#ffffff'),
    };
  }

  // Global material knobs are not exposed by Mol* 5.14 Canvas3D -> intentionally empty.
  out.material = {};

  const e = isPlainObject(input.effects) ? input.effects : {};
  const ao = isPlainObject(e.ambientOcclusion) ? e.ambientOcclusion : {};
  const sh = isPlainObject(e.shadow) ? e.shadow : {};
  const ol = isPlainObject(e.outline) ? e.outline : {};
  const fog = isPlainObject(e.fog) ? e.fog : {};
  const dof = isPlainObject(e.depthOfField) ? e.depthOfField : {};
  out.effects = {
    ambientOcclusion: {
      enabled: booleanOr(ao.enabled, base.effects.ambientOcclusion.enabled),
      radius: finiteInRange(ao.radius, base.effects.ambientOcclusion.radius, 0, 20),
      bias: finiteInRange(ao.bias, base.effects.ambientOcclusion.bias, 0, 3),
    },
    shadow: {
      enabled: booleanOr(sh.enabled, base.effects.shadow.enabled),
      steps: integerInRange(sh.steps, base.effects.shadow.steps, 1, 64),
      maxDistance: finiteInRange(sh.maxDistance, base.effects.shadow.maxDistance, 0, 256),
      tolerance: finiteInRange(sh.tolerance, base.effects.shadow.tolerance, 0, 10),
    },
    outline: {
      enabled: booleanOr(ol.enabled, base.effects.outline.enabled),
      // Mol* schema min is 1; scale >= 2 adds heavy black area (verified in pixel tuning), so cap at 2.
      scale: integerInRange(ol.scale, base.effects.outline.scale, 1, 2),
      threshold: finiteInRange(ol.threshold, base.effects.outline.threshold, 0.01, 1),
      color: normalizeHexColor(ol.color, base.effects.outline.color),
    },
    fog: {
      enabled: booleanOr(fog.enabled, base.effects.fog.enabled),
      strength: integerInRange(
        fog.strength,
        base.effects.fog.strength,
        MIN_VERIFIED_FOG_INTENSITY,
        MAX_VERIFIED_FOG_INTENSITY,
      ),
    },
    depthOfField: {
      enabled: booleanOr(dof.enabled, base.effects.depthOfField.enabled),
    },
    antialiasing: oneOf(e.antialiasing, ANTIALIASING_MODES, base.effects.antialiasing),
  };

  const b = isPlainObject(input.background) ? input.background : {};
  out.background = { color: normalizeHexColor(b.color, base.background.color) };
  if (isPlainObject(b.gradient)) {
    const top = normalizeHexColor(b.gradient.top, '');
    const bottom = normalizeHexColor(b.gradient.bottom, '');
    if (top && bottom) out.background.gradient = { top, bottom };
  }

  const c = isPlainObject(input.camera) ? input.camera : {};
  out.camera = {
    projection: oneOf(c.projection, ['perspective', 'orthographic'] as const, base.camera.projection),
    fov: finiteInRange(c.fov, base.camera.fov, MIN_CAMERA_FOV_RADIANS, MAX_CAMERA_FOV_RADIANS),
  };

  const o = isPlainObject(input.output) ? input.output : {};
  out.output = {
    mode: oneOf(o.mode, ['interactive', 'high-quality'] as const, base.output.mode),
  };
  if (typeof o.rayTracing === 'boolean') out.output.rayTracing = o.rayTracing;
  if (typeof o.samples === 'number' && Number.isFinite(o.samples)) {
    out.output.samples = integerInRange(o.samples, 16, 1, 1024);
  }

  return out;
}

export function cloneGraphicsSettings(settings: GraphicsSettingsV1): GraphicsSettingsV1 {
  return normalizeGraphicsSettings(settings);
}

/**
 * Keep canonical `lighting.background` and `cameraMode` synchronized with the
 * graphics model at view/projection boundaries (and in persisted scenes).
 */
export function syncGraphicsWithViewSettings(
  graphics: GraphicsSettingsV1,
  backgroundSetting: string,
  cameraMode: GraphicsCameraProjection,
): GraphicsSettingsV1 {
  const g = cloneGraphicsSettings(graphics);
  g.background = { color: backgroundToHex(backgroundSetting) };
  g.camera.projection = cameraMode === 'orthographic' ? 'orthographic' : 'perspective';
  return g;
}

/** Deep-merge a fine-control patch into current settings, then normalize. Preserves `preset` provenance. */
export function mergeGraphicsSettingsPatch(
  current: GraphicsSettingsV1,
  patch: GraphicsSettingsPatch,
): GraphicsSettingsV1 {
  const base: Record<string, unknown> = JSON.parse(JSON.stringify(current));
  const assignSection = (key: 'lighting' | 'effects' | 'background' | 'camera' | 'output') => {
    const sectionPatch = patch[key];
    if (!sectionPatch || typeof sectionPatch !== 'object') return;
    const target = base[key] as Record<string, unknown>;
    for (const [k, v] of Object.entries(sectionPatch)) {
      if (v === null) {
        delete target[k];
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        const prev = target[k];
        target[k] = prev && typeof prev === 'object' && !Array.isArray(prev) ? { ...prev, ...v } : { ...v };
      } else {
        target[k] = v;
      }
    }
  };
  assignSection('lighting');
  assignSection('effects');
  assignSection('background');
  assignSection('camera');
  assignSection('output');
  return normalizeGraphicsSettings(base);
}
