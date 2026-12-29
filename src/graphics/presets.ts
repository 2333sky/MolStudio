/**
 * Graphics preset catalog metadata, owned-field patch application and Modified
 * detection (issue #22 review follow-up).
 *
 * Six named ChimeraX `lighting` keywords are the primary presets:
 * `default`, `simple`, `full`, `soft`, `gentle`, `flat` (upstream `lighting.py`
 * `preset` EnumOf: `('default', 'full', 'soft', 'gentle', 'simple', 'flat')`).
 *
 * Upstream semantics preserved faithfully:
 * - `default` resets key/fill/ambient intensities, directions and colors to
 *   `set_default_parameters` and sets silhouette `depth_jump` 0.03 (mapped to
 *   outline `threshold` 0.33) without forcing `sil.enabled`.
 * - `simple`, `full`, `soft`, `gentle`, `flat` do NOT change key light direction,
 *   key light color or ambient light color (`preserveFields`).
 * - `simple` keeps current key/fill directions and colors, sets key 1 / fill 0.5 /
 *   ambient 0.4 and disables shadows & multishadow.
 * - `flat` is the ONE ChimeraX preset that enables silhouettes upstream
 *   (`sil.enabled = True`, `depth_jump = 0.01` → Mol* outline threshold 0.11).
 * - `depth_jump` maps to `effects.outline.threshold` (0.03 → 0.33, 0.01 → 0.11),
 *   which is owned by all six presets; `effects.outline.color` and `scale` and
 *   `effects.outline.enabled` (except Flat) are left to the user.
 *
 * Five legacy MolStudio IDs remain separately under Legacy UI (`legacy: true`),
 * including `flat` named `'Flat (legacy)'`.
 */

import {
  legacyLightingToGraphicsSettings,
  normalizeGraphicsSettings,
  type DirectionTuple,
  type GraphicsPresetSource,
  type GraphicsSettingsV1,
} from '../domain/graphicsSettings';

export type { GraphicsPresetSource } from '../domain/graphicsSettings';

export type GraphicsPresetCategory =
  | 'lighting'
  | 'material'
  | 'effects'
  | 'figure-output'
  | 'visual-style';

export type GraphicsCompatibility = 'native' | 'approximate' | 'partial' | 'export-only';

/** Normalized V1 patch: dotted `ownedFields` entries are applied from `patch`. */
export type GraphicsPresetPatch = {
  lighting?: Partial<Omit<GraphicsSettingsV1['lighting'], 'keyLight' | 'fillLight'>> & {
    keyLight?: Partial<GraphicsSettingsV1['lighting']['keyLight']>;
    fillLight?: Partial<NonNullable<GraphicsSettingsV1['lighting']['fillLight']>> | null;
  };
  material?: Record<string, never>;
  effects?: {
    ambientOcclusion?: Partial<GraphicsSettingsV1['effects']['ambientOcclusion']>;
    shadow?: Partial<GraphicsSettingsV1['effects']['shadow']>;
    outline?: Partial<GraphicsSettingsV1['effects']['outline']>;
    fog?: Partial<GraphicsSettingsV1['effects']['fog']>;
    depthOfField?: Partial<GraphicsSettingsV1['effects']['depthOfField']>;
    antialiasing?: GraphicsSettingsV1['effects']['antialiasing'];
  };
  background?: Partial<GraphicsSettingsV1['background']>;
  camera?: Partial<GraphicsSettingsV1['camera']>;
  output?: Partial<GraphicsSettingsV1['output']>;
};

export interface GraphicsPresetDefinition {
  id: string;
  name: string;
  source: GraphicsPresetSource;
  category: GraphicsPresetCategory;
  description: string;
  refURL: string;
  sourceVersion: string;
  sourceSettings: Record<string, unknown>;
  patch: GraphicsPresetPatch;
  compatibility: GraphicsCompatibility;
  unsupportedFields: string[];
  warnings: string[];
  requiredCapabilities?: string[];
  /** Explicit dotted paths set (or reset) by this preset. Non-owned paths are never touched. */
  ownedFields: readonly string[];
  /** Paths restored from `current` after applying the preset patch (ChimeraX presets that keep direction/color). */
  preserveFields?: readonly string[];
  /** True only for legacy MolStudio IDs hidden under the Legacy section. */
  legacy?: boolean;
}

const CHIMERA_LIGHTING_REF = 'https://www.rbvi.ucsf.edu/chimerax/docs/user/commands/lighting.html';
const CHIMERA_GRAPHICS_REF = 'https://www.rbvi.ucsf.edu/chimerax/docs/user/commands/graphics.html';
const CHIMERA_SOURCE_URL =
  'https://github.com/RBVI/ChimeraX/blob/develop/src/bundles/std_commands/src/lighting.py';
const CHIMERA_OPENGL_SOURCE_URL =
  'https://github.com/RBVI/ChimeraX/blob/develop/src/bundles/graphics/src/opengl.py';
const MOLSTUDIO_LEGACY_REF = 'https://github.com/2333sky/MolStudio/issues/22';

export const CHIMERAX_PRESET_SOURCE_VERSION = 'ChimeraX 1.10+ (RBVI develop lighting.py; docs March 2026)';

export const CHIMERAX_LIGHTING_KEYWORDS = ['default', 'simple', 'full', 'soft', 'gentle', 'flat'] as const;
export type ChimeraXLightingKeyword = (typeof CHIMERAX_LIGHTING_KEYWORDS)[number];

function unitVec(x: number, y: number, z: number): DirectionTuple {
  const len = Math.hypot(x, y, z);
  return [
    Math.round((x / len) * 1e6) / 1e6,
    Math.round((y / len) * 1e6) / 1e6,
    Math.round((z / len) * 1e6) / 1e6,
  ];
}

/**
 * ChimeraX ray directions are light propagation directions; Mol* light direction
 * vectors point toward the light source, so stored Mol* directions are negated.
 */
const KEY_SOURCE_DIR_DEFAULT = unitVec(-0.577, 0.577, 0.577);
const KEY_SOURCE_DIR_SIMPLE = unitVec(-1, 1, 1);
const FILL_SOURCE_DIR_CHIMERA = unitVec(0.2, 0.2, 0.959);

const CHIMERA_DIRECTION_COLOR_PRESERVE: readonly string[] = [
  'lighting.keyLight.direction',
  'lighting.keyLight.color',
  'lighting.ambientColor',
];

const CHIMERA_MULTI_LIGHT_OWNED: readonly string[] = [
  'lighting.model',
  'lighting.ambientIntensity',
  'lighting.ambientColor',
  'lighting.exposure',
  'lighting.keyLight',
  'lighting.fillLight',
  'effects.ambientOcclusion',
  'effects.shadow',
  'effects.fog',
  'effects.outline.threshold',
];

const CHIMERA_AMBIENT_ONLY_OWNED: readonly string[] = CHIMERA_MULTI_LIGHT_OWNED.filter(
  (p) => p !== 'lighting.fillLight',
);

const SHADOW_OFF = { enabled: false, steps: 4, maxDistance: 4, tolerance: 2 } as const;
const AO_OFF = { enabled: false, radius: 5, bias: 0.8 } as const;
const FOG_OFF = { enabled: false, strength: 75 } as const;

const SHARED_UNSUPPORTED = [
  'lighting.depthCue start/end/color ramp (Mol* cameraFog exposes only intensity in the verified [65, 100] band, which casts heavy haze; presets keep fog off)',
  'renderer.shadow map size / depthBias and 64-direction multishadow maps (Mol* uses screen-space shadow steps/maxDistance/tolerance and SSAO radius/bias)',
  'material.specularIntensity / shininess (no global Canvas3D material controls in Mol* 5.14)',
];

export const CHIMERAX_PRESETS: readonly GraphicsPresetDefinition[] = [
  {
    id: 'chimerax-default',
    name: 'Default',
    source: 'chimerax',
    category: 'lighting',
    description: 'Reset lighting to ChimeraX initial defaults: key 1.0, fill 0.5, ambient 0.4, default directions, shadows and AO off.',
    refURL: CHIMERA_LIGHTING_REF,
    sourceVersion: CHIMERAX_PRESET_SOURCE_VERSION,
    sourceSettings: {
      preset: 'default',
      command: 'lighting default',
      codeReference: CHIMERA_SOURCE_URL,
      openglCodeReference: CHIMERA_OPENGL_SOURCE_URL,
      key_light_intensity: 1,
      fill_light_intensity: 0.5,
      ambient_light_intensity: 0.4,
      direction: [0.577, -0.577, -0.577],
      fillDirection: [-0.2, -0.2, -0.959],
      key_color: [1, 1, 1],
      fill_color: [1, 1, 1],
      ambient_color: [1, 1, 1],
      shadows: false,
      multishadow: 0,
      depth_jump: 0.03,
      silhouette_enabled: 'unchanged (set_default_parameters does not touch sil.enabled; default initial value is false)',
    },
    patch: {
      lighting: {
        model: 'multi-light',
        ambientIntensity: 0.4,
        ambientColor: '#ffffff',
        exposure: 1,
        keyLight: { intensity: 1, direction: KEY_SOURCE_DIR_DEFAULT, color: '#ffffff' },
        fillLight: { intensity: 0.5, direction: FILL_SOURCE_DIR_CHIMERA, color: '#ffffff' },
      },
      effects: {
        ambientOcclusion: { ...AO_OFF },
        shadow: { ...SHADOW_OFF },
        fog: { ...FOG_OFF },
        outline: { threshold: 0.33 },
      },
    },
    compatibility: 'approximate',
    unsupportedFields: SHARED_UNSUPPORTED,
    warnings: [
      'ChimeraX `lighting default` resets intensities, directions and colors to set_default_parameters and sets silhouette depth_jump 0.03 (mapped to outline threshold 0.33). It leaves silhouette enabled state and background unchanged.',
      'Mol* light vectors point toward the source, so ChimeraX ray direction (0.577, -0.577, -0.577) maps to source vector (-0.577, 0.577, 0.577).',
    ],
    requiredCapabilities: ['renderer.ambientIntensity', 'renderer.light', 'postprocessing.outline'],
    ownedFields: CHIMERA_MULTI_LIGHT_OWNED,
  },
  {
    id: 'chimerax-simple',
    name: 'Simple',
    source: 'chimerax',
    category: 'lighting',
    description: 'Default intensities (key 1.0, fill 0.5, ambient 0.4) with shadows and multishadow off; keeps current light directions and colors.',
    refURL: CHIMERA_LIGHTING_REF,
    sourceVersion: CHIMERAX_PRESET_SOURCE_VERSION,
    sourceSettings: {
      preset: 'simple',
      command: 'lighting simple',
      codeReference: CHIMERA_SOURCE_URL,
      key_light_intensity: 1,
      fill_light_intensity: 0.5,
      ambient_light_intensity: 0.4,
      direction: 'current key direction (unchanged by lighting simple)',
      fillDirection: 'current fill direction (unchanged by lighting simple)',
      key_color: 'current key color (unchanged by lighting simple)',
      fill_color: 'current fill color (unchanged by lighting simple)',
      ambient_color: 'current ambient color (unchanged by lighting simple)',
      shadows: false,
      multishadow: 0,
      depth_jump: 0.03,
    },
    patch: {
      lighting: {
        model: 'multi-light',
        ambientIntensity: 0.4,
        ambientColor: '#ffffff',
        exposure: 1,
        keyLight: { intensity: 1, direction: KEY_SOURCE_DIR_SIMPLE, color: '#ffffff' },
        fillLight: { intensity: 0.5, direction: FILL_SOURCE_DIR_CHIMERA, color: '#ffffff' },
      },
      effects: {
        ambientOcclusion: { ...AO_OFF },
        shadow: { ...SHADOW_OFF },
        fog: { ...FOG_OFF },
        outline: { threshold: 0.33 },
      },
    },
    compatibility: 'approximate',
    unsupportedFields: SHARED_UNSUPPORTED,
    warnings: [
      'Like ChimeraX `lighting simple`, this sets key 1.0 / fill 0.5 / ambient 0.4 and disables shadows without changing key direction, key color or ambient color. Silhouette on/off and outline color are unchanged.',
    ],
    requiredCapabilities: ['renderer.ambientIntensity', 'renderer.light'],
    ownedFields: CHIMERA_MULTI_LIGHT_OWNED,
    preserveFields: CHIMERA_DIRECTION_COLOR_PRESERVE,
  },
  {
    id: 'chimerax-full',
    name: 'Full',
    source: 'chimerax',
    category: 'lighting',
    description: 'Direct and ambient shadows with key 0.7, fill 0.3 and ambient 0.8; keeps current key direction and colors.',
    refURL: CHIMERA_LIGHTING_REF,
    sourceVersion: CHIMERAX_PRESET_SOURCE_VERSION,
    sourceSettings: {
      preset: 'full',
      command: 'lighting full',
      codeReference: CHIMERA_SOURCE_URL,
      key_light_intensity: 0.7,
      fill_light_intensity: 0.3,
      ambient_light_intensity: 0.8,
      direction: 'current key direction (unchanged by lighting full)',
      key_color: 'current key color (unchanged by lighting full)',
      ambient_color: 'current ambient color (unchanged by lighting full)',
      shadows: true,
      shadow_map_size: 2048,
      shadow_depth_bias: 0.005,
      multishadow: 64,
      ms_map_size: 1024,
      ms_depth_bias: 0.01,
      depth_jump: 0.03,
    },
    patch: {
      lighting: {
        model: 'multi-light',
        ambientIntensity: 0.8,
        ambientColor: '#ffffff',
        exposure: 1,
        keyLight: { intensity: 0.7, direction: KEY_SOURCE_DIR_DEFAULT, color: '#ffffff' },
        fillLight: { intensity: 0.3, direction: FILL_SOURCE_DIR_CHIMERA, color: '#ffffff' },
      },
      effects: {
        ambientOcclusion: { enabled: true, radius: 5, bias: 1.2 },
        shadow: { enabled: true, steps: 8, maxDistance: 2.5, tolerance: 1.2 },
        fog: { ...FOG_OFF },
        outline: { threshold: 0.33 },
      },
    },
    compatibility: 'approximate',
    unsupportedFields: SHARED_UNSUPPORTED,
    warnings: [
      'ChimeraX 2048² directional shadow maps and 64-direction multishadow maps are approximated by Mol* screen-space directional shadow (8 / 2.5 / 1.2) plus SSAO (radius 5, bias 1.2). Key/fill/ambient intensities match upstream 0.7 / 0.3 / 0.8.',
    ],
    requiredCapabilities: [
      'renderer.ambientIntensity',
      'renderer.light',
      'postprocessing.occlusion',
      'postprocessing.shadow',
    ],
    ownedFields: CHIMERA_MULTI_LIGHT_OWNED,
    preserveFields: CHIMERA_DIRECTION_COLOR_PRESERVE,
  },
  {
    id: 'chimerax-soft',
    name: 'Soft',
    source: 'chimerax',
    category: 'lighting',
    description: 'Ambient-only illumination (ambient 1.5, no direct light) with 64-direction ambient shadows and soft occlusion.',
    refURL: CHIMERA_LIGHTING_REF,
    sourceVersion: CHIMERAX_PRESET_SOURCE_VERSION,
    sourceSettings: {
      preset: 'soft',
      command: 'lighting soft',
      codeReference: CHIMERA_SOURCE_URL,
      key_light_intensity: 0,
      fill_light_intensity: 0,
      ambient_light_intensity: 1.5,
      direction: 'current key direction (unchanged by lighting soft)',
      key_color: 'current key color (unchanged by lighting soft)',
      ambient_color: 'current ambient color (unchanged by lighting soft)',
      shadows: false,
      multishadow: 64,
      ms_map_size: 1024,
      ms_depth_bias: 0.01,
      depth_jump: 0.03,
    },
    patch: {
      lighting: {
        model: 'ambient-only',
        ambientIntensity: 1.5,
        ambientColor: '#ffffff',
        exposure: 1,
        keyLight: { intensity: 0, direction: KEY_SOURCE_DIR_DEFAULT, color: '#ffffff' },
      },
      effects: {
        ambientOcclusion: { enabled: true, radius: 6, bias: 1.05 },
        shadow: { ...SHADOW_OFF },
        fog: { ...FOG_OFF },
        outline: { threshold: 0.33 },
      },
    },
    compatibility: 'approximate',
    unsupportedFields: SHARED_UNSUPPORTED,
    warnings: [
      'ChimeraX soft uses 64-direction multishadow (map 1024, ms_depth_bias 0.01), approximated here by SSAO radius 6 / bias 1.05 at upstream ambient intensity 1.5.',
    ],
    requiredCapabilities: ['renderer.ambientIntensity', 'postprocessing.occlusion'],
    ownedFields: CHIMERA_AMBIENT_ONLY_OWNED,
    preserveFields: CHIMERA_DIRECTION_COLOR_PRESERVE,
  },
  {
    id: 'chimerax-gentle',
    name: 'Gentle',
    source: 'chimerax',
    category: 'lighting',
    description: 'Ambient-only illumination (ambient 1.5) with gentler, coarser 64-direction ambient shadowing (map 128, depth bias 0.05).',
    refURL: CHIMERA_LIGHTING_REF,
    sourceVersion: CHIMERAX_PRESET_SOURCE_VERSION,
    sourceSettings: {
      preset: 'gentle',
      command: 'lighting gentle',
      codeReference: CHIMERA_SOURCE_URL,
      key_light_intensity: 0,
      fill_light_intensity: 0,
      ambient_light_intensity: 1.5,
      direction: 'current key direction (unchanged by lighting gentle)',
      key_color: 'current key color (unchanged by lighting gentle)',
      ambient_color: 'current ambient color (unchanged by lighting gentle)',
      shadows: false,
      multishadow: 64,
      ms_map_size: 128,
      ms_depth_bias: 0.05,
      depth_jump: 0.03,
    },
    patch: {
      lighting: {
        model: 'ambient-only',
        ambientIntensity: 1.5,
        ambientColor: '#ffffff',
        exposure: 1,
        keyLight: { intensity: 0, direction: KEY_SOURCE_DIR_DEFAULT, color: '#ffffff' },
      },
      effects: {
        ambientOcclusion: { enabled: true, radius: 8, bias: 1.3 },
        shadow: { ...SHADOW_OFF },
        fog: { ...FOG_OFF },
        outline: { threshold: 0.33 },
      },
    },
    compatibility: 'approximate',
    unsupportedFields: SHARED_UNSUPPORTED,
    warnings: [
      'ChimeraX gentle differs from soft by ms_map_size 128 (vs 1024) and ms_depth_bias 0.05 (vs 0.01); mapped to broader, lower-contrast SSAO (radius 8, bias 1.3) versus Soft (radius 6, bias 1.05).',
    ],
    requiredCapabilities: ['renderer.ambientIntensity', 'postprocessing.occlusion'],
    ownedFields: CHIMERA_AMBIENT_ONLY_OWNED,
    preserveFields: CHIMERA_DIRECTION_COLOR_PRESERVE,
  },
  {
    id: 'chimerax-flat',
    name: 'Flat',
    source: 'chimerax',
    category: 'lighting',
    description: 'Even ambient-only illumination (ambient 1.45, no direct light or shadows) with crisp silhouettes enabled.',
    refURL: CHIMERA_LIGHTING_REF,
    sourceVersion: CHIMERAX_PRESET_SOURCE_VERSION,
    sourceSettings: {
      preset: 'flat',
      command: 'lighting flat',
      codeReference: CHIMERA_SOURCE_URL,
      graphicsCommandReference: CHIMERA_GRAPHICS_REF,
      key_light_intensity: 0,
      fill_light_intensity: 0,
      ambient_light_intensity: 1.45,
      direction: 'current key direction (unchanged by lighting flat)',
      key_color: 'current key color (unchanged by lighting flat)',
      ambient_color: 'current ambient color (unchanged by lighting flat)',
      shadows: false,
      multishadow: 0,
      silhouettes: true,
      silhouette_depth_jump: 0.01,
    },
    patch: {
      lighting: {
        model: 'ambient-only',
        ambientIntensity: 1.45,
        ambientColor: '#ffffff',
        exposure: 1,
        keyLight: { intensity: 0, direction: KEY_SOURCE_DIR_DEFAULT, color: '#ffffff' },
      },
      effects: {
        ambientOcclusion: { ...AO_OFF },
        shadow: { ...SHADOW_OFF },
        fog: { ...FOG_OFF },
        outline: { enabled: true, threshold: 0.11 },
      },
    },
    compatibility: 'approximate',
    unsupportedFields: [
      'ChimeraX silhouette thickness (Mol* outline scale [1, 2] is left untouched; threshold 0.11 approximates depth_jump 0.01)',
      ...SHARED_UNSUPPORTED,
    ],
    warnings: [
      'Matches ChimeraX `lighting flat`: ambient 1.45, no directional light or shadows, and silhouettes enabled with threshold 0.11 (upstream depth_jump 0.01). Silhouette can still be toggled manually afterwards.',
    ],
    requiredCapabilities: ['renderer.ambientIntensity', 'postprocessing.outline'],
    ownedFields: [...CHIMERA_AMBIENT_ONLY_OWNED, 'effects.outline.enabled'],
    preserveFields: CHIMERA_DIRECTION_COLOR_PRESERVE,
  },
];

// ---------------------------------------------------------------------------
// Legacy 5 MolStudio presets (compatibility only; collapsed under Legacy UI).
// ---------------------------------------------------------------------------

const LEGACY_OWNED_FIELDS: readonly string[] = [
  'lighting.model',
  'lighting.ambientIntensity',
  'lighting.exposure',
  'lighting.keyLight',
  'lighting.fillLight',
  'effects.ambientOcclusion',
  'effects.shadow',
  'effects.outline',
];

function makeLegacyPreset(
  id: 'classic' | 'flat' | 'outline' | 'soft-shadows' | 'publication',
  name: string,
  hint: string,
): GraphicsPresetDefinition {
  const migrated = legacyLightingToGraphicsSettings({ preset: id, background: 'white' });
  const patch: GraphicsPresetPatch = {
    lighting: {
      model: migrated.lighting.model,
      ambientIntensity: migrated.lighting.ambientIntensity,
      exposure: 1,
      keyLight: { ...migrated.lighting.keyLight, direction: [...migrated.lighting.keyLight.direction] },
    },
    effects: {
      ambientOcclusion: { ...migrated.effects.ambientOcclusion },
      shadow: { ...migrated.effects.shadow },
      outline: { ...migrated.effects.outline },
    },
  };
  return {
    id,
    name,
    source: 'molstudio',
    category: 'lighting',
    description: hint,
    refURL: MOLSTUDIO_LEGACY_REF,
    sourceVersion: 'MolStudio legacy lighting presets (pre-#22)',
    sourceSettings: {
      command: `style lighting, ${id}`,
      ambientIntensity: migrated.lighting.ambientIntensity,
      outline: { ...migrated.effects.outline },
      shadow: { ...migrated.effects.shadow },
      occlusion: { ...migrated.effects.ambientOcclusion },
      removedNoopWrite: 'renderer.interiorDarkening (absent in Mol* 5.14; PR-E0 pixel diff = 0)',
    },
    patch,
    compatibility: 'native',
    unsupportedFields: [],
    warnings: [
      'Legacy compatibility preset. Legacy IDs own outline and lighting fields and do not preserve ChimeraX light direction/color fields.',
      'Removes historical no-op renderer.interiorDarkening write (pixel-identical per PR-E0 spike).',
    ],
    ownedFields: LEGACY_OWNED_FIELDS,
    legacy: true,
  };
}

export const LEGACY_GRAPHICS_PRESETS: readonly GraphicsPresetDefinition[] = [
  makeLegacyPreset('classic', 'Classic', 'Mol* baseline ambient and single directional key light'),
  makeLegacyPreset('flat', 'Flat (legacy)', 'MolStudio legacy higher ambient illumination (0.9) without outlines or shadows'),
  makeLegacyPreset('outline', 'Outline', 'Classic lighting plus crisp black outlines'),
  makeLegacyPreset('soft-shadows', 'Soft shadows', 'Classic lighting with directional shadow pass'),
  makeLegacyPreset('publication', 'Publication', 'Outline, directional shadows and gentle ambient occlusion'),
];

/** Combined catalog for lookup/extension. Primary UI lists CHIMERAX_PRESETS only. */
export const GRAPHICS_PRESET_CATALOG: readonly GraphicsPresetDefinition[] = [
  ...CHIMERAX_PRESETS,
  ...LEGACY_GRAPHICS_PRESETS,
];

export function findLegacyGraphicsPreset(id: string): GraphicsPresetDefinition | undefined {
  return LEGACY_GRAPHICS_PRESETS.find((preset) => preset.id === id);
}

/**
 * Lookup priority:
 * 1. ChimeraX `sourceSettings.preset` keyword (case-insensitive): `'flat'` resolves to `chimerax-flat`.
 * 2. Exact preset `id` (ChimeraX `chimerax-*` IDs and non-`flat` legacy IDs; `'flat'` never hits legacy here).
 * 3. ChimeraX display `name` (e.g. `'Default'`, `'Gentle'`, `'Flat'`).
 * 4. Legacy `id` fallback for non-keyword legacy IDs.
 */
export function findGraphicsPreset(idOrName: string): GraphicsPresetDefinition | undefined {
  const raw = idOrName.trim();
  if (!raw) return undefined;
  const lower = raw.toLowerCase();

  const byKeyword = CHIMERAX_PRESETS.find(
    (preset) => String(preset.sourceSettings.preset ?? '').toLowerCase() === lower,
  );
  if (byKeyword) return byKeyword;

  const byId = GRAPHICS_PRESET_CATALOG.find(
    (preset) =>
      (preset.source === 'chimerax' || preset.id !== 'flat') && preset.id.toLowerCase() === lower,
  );
  if (byId) return byId;

  const byName = CHIMERAX_PRESETS.find((preset) => preset.name === raw);
  if (byName) return byName;

  return LEGACY_GRAPHICS_PRESETS.find((preset) => preset.id === raw && preset.id !== 'flat');
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const key of path.split('.')) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split('.');
  let cur = target;
  for (let i = 0; i < keys.length - 1; i++) {
    const key = keys[i]!;
    const next = cur[key];
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      cur[key] = {};
    }
    cur = cur[key] as Record<string, unknown>;
  }
  cur[keys[keys.length - 1]!] = value;
}

function deletePath(target: Record<string, unknown>, path: string): void {
  const keys = path.split('.');
  let cur: Record<string, unknown> | undefined = target;
  for (let i = 0; i < keys.length - 1; i++) {
    const next = cur[keys[i]!];
    if (!next || typeof next !== 'object' || Array.isArray(next)) return;
    cur = next as Record<string, unknown>;
  }
  delete cur[keys[keys.length - 1]!];
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a as Record<string, unknown>);
    const kb = Object.keys(b as Record<string, unknown>);
    if (ka.length !== kb.length) return false;
    return ka.every((k) =>
      Object.prototype.hasOwnProperty.call(b, k) &&
      deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    );
  }
  return false;
}

export function getPresetOwnedPaths(preset: GraphicsPresetDefinition): string[] {
  return [...preset.ownedFields];
}

/**
 * Apply a preset patch with explicit owned-field and preserve-field semantics:
 * - Every owned path is overwritten by the patch value (or removed when omitted).
 * - Every `preserveFields` path is restored from `current` afterwards.
 * - All other non-owned fields (background, camera projection/FOV, outline color/scale,
 *   silhouette on/off except Flat, user DOF/antialiasing) are untouched.
 */
export function applyGraphicsPreset(
  current: GraphicsSettingsV1,
  presetOrId: GraphicsPresetDefinition | string,
): GraphicsSettingsV1 {
  const preset =
    typeof presetOrId === 'string' ? findGraphicsPreset(presetOrId) : presetOrId;
  if (!preset) throw new Error(`Unknown graphics preset '${String(presetOrId)}'.`);

  const baseCurrent = normalizeGraphicsSettings(current);
  const work = cloneJson(baseCurrent) as unknown as Record<string, unknown>;
  for (const path of preset.ownedFields) {
    const value = getPath(preset.patch, path);
    if (value === undefined) deletePath(work, path);
    else setPath(work, path, cloneJson(value));
  }
  for (const path of preset.preserveFields ?? []) {
    const value = getPath(baseCurrent, path);
    if (value === undefined) deletePath(work, path);
    else setPath(work, path, cloneJson(value));
  }
  work.version = 1;
  work.preset = { id: preset.id, source: preset.source };
  return normalizeGraphicsSettings(work);
}

/** True when any non-preserved preset-owned value differs from the preset's applied values. */
export function isPresetModified(
  current: GraphicsSettingsV1,
  presetOrId: GraphicsPresetDefinition | string,
): boolean {
  const preset =
    typeof presetOrId === 'string' ? findGraphicsPreset(presetOrId) : presetOrId;
  if (!preset) return false;
  const norm = cloneJson(normalizeGraphicsSettings(current)) as unknown as Record<string, unknown>;
  const applied = cloneJson(applyGraphicsPreset(current, preset)) as unknown as Record<string, unknown>;
  for (const path of preset.preserveFields ?? []) {
    deletePath(norm, path);
    deletePath(applied, path);
  }
  for (const path of preset.ownedFields) {
    if (!deepEqual(getPath(norm, path), getPath(applied, path))) return true;
  }
  return false;
}

/** Merge helper re-exported so callers can build patches without mutating settings. */
export { mergeGraphicsSettingsPatch } from '../domain/graphicsSettings';

/** Convert a preset definition patch into a fully normalized standalone GraphicsSettingsV1. */
export function graphicsSettingsFromPreset(preset: GraphicsPresetDefinition): GraphicsSettingsV1 {
  return applyGraphicsPreset(legacyLightingToGraphicsSettings({ preset: 'classic', background: '#ffffff' }), preset);
}
