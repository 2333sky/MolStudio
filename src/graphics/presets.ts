/**
 * Graphics preset catalog metadata, owned-field patch application and Modified
 * detection (issue #22 §9.2, §9.3 B, §9.9).
 *
 * Catalog metadata is extensible for `molstar` and `pymol` sources (and multi-source
 * browser filtering later), but per the strict §9.9 ChimeraX-first scope boundary
 * this milestone ships ONLY the 5 ChimeraX source presets plus the 5 legacy
 * MolStudio IDs kept separately for backward compatibility (`legacy: true`).
 *
 * Silhouette (`effects.outline`) is an independent setting: NONE of the 5 ChimeraX
 * presets own or patch `effects.outline`. Upstream ChimeraX `flat` turns silhouettes
 * on — that intent is preserved in `sourceSettings` and `warnings`. Legacy MolStudio
 * preset IDs keep their historical outline behavior for backward compatibility.
 */

import {
  legacyLightingToGraphicsSettings,
  normalizeGraphicsSettings,
  type DirectionTuple,
  type GraphicsPresetSource,
  type GraphicsSettingsPatch,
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

/** Normalized V1 patch: section fields listed in `ownedFields` are applied wholesale. */
export type GraphicsPresetPatch = {
  lighting?: Partial<GraphicsSettingsV1['lighting']>;
  material?: Record<string, never>;
  effects?: Partial<GraphicsSettingsV1['effects']>;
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
  /** Explicit dotted paths reset by this preset. Non-owned fields are never touched. */
  ownedFields: readonly string[];
  /** True only for legacy MolStudio IDs hidden under the Legacy section. */
  legacy?: boolean;
}

const CHIMERA_LIGHTING_REF = 'https://www.rbvi.ucsf.edu/chimerax/docs/user/commands/lighting.html';
const CHIMERA_GRAPHICS_REF = 'https://www.rbvi.ucsf.edu/chimerax/docs/user/commands/graphics.html';
const CHIMERA_TUTORIAL_REF =
  'https://static-bcrf.biochem.wisc.edu/tutorials/chimerax/Chimera_X_overview_rmarkdown.html';
const CHIMERA_SOURCE_URL =
  'https://github.com/RBVI/ChimeraX/blob/develop/src/bundles/std_commands/src/lighting.py';
const MOLSTUDIO_LEGACY_REF = 'https://github.com/2333sky/MolStudio/issues/22';

export const CHIMERAX_PRESET_SOURCE_VERSION = 'ChimeraX 1.10+ (RBVI develop lighting.py; docs March 2026)';

function unitVec(x: number, y: number, z: number): DirectionTuple {
  const len = Math.hypot(x, y, z);
  return [
    Math.round((x / len) * 1e6) / 1e6,
    Math.round((y / len) * 1e6) / 1e6,
    Math.round((z / len) * 1e6) / 1e6,
  ];
}

/** ChimeraX `lighting simple` key ray direction `1,-1,-1` (shines from upper-left-front). */
const KEY_DIR_SIMPLE = unitVec(1, -1, -1);
/** ChimeraX default key direction `0.577,-0.577,-0.577` (collinear unit diagonal). */
const KEY_DIR_DEFAULT = unitVec(0.57735, -0.57735, -0.57735);
/** ChimeraX fill ray direction `-0.2,-0.2,-0.959`. */
const FILL_DIR_CHIMERA = unitVec(-0.2, -0.2, -0.959);

const CHIMERA_COMMON_OWNED: readonly string[] = [
  'lighting.model',
  'lighting.ambientIntensity',
  'lighting.ambientColor',
  'lighting.exposure',
  'lighting.keyLight',
  'lighting.fillLight',
  'effects.ambientOcclusion',
  'effects.shadow',
  'effects.fog',
];

const SHADOW_OFF = { enabled: false, steps: 4, maxDistance: 4, tolerance: 2 } as const;
const AO_OFF = { enabled: false, radius: 5, bias: 0.8 } as const;
const FOG_OFF = { enabled: false, strength: 75 } as const;

/**
 * Tuned Mol* mapping values (all pixel-verified on 1hsg in Chromium; see
 * docs/graphics/chimerax-preset-mapping.md). Upstream ChimeraX values are recorded
 * verbatim in `sourceSettings`. Mol* screen-space shadow pass marches view-space
 * depth (tolerance and maxDistance scaled by camera.scale) and otherwise shadows
 * packed cartoon ribbons broadly; tuned steps/maxDistance/tolerance (8 / 2.5 / 1.2)
 * plus balanced ambient/key levels keep shadows local and directional without
 * muddy full-model darkening.
 */
export const CHIMERAX_PRESETS: readonly GraphicsPresetDefinition[] = [
  {
    id: 'chimerax-simple',
    name: 'Simple',
    source: 'chimerax',
    category: 'lighting',
    description: 'Key light from upper-left-front with fill and ambient light; no shadowing effects.',
    refURL: CHIMERA_LIGHTING_REF,
    sourceVersion: CHIMERAX_PRESET_SOURCE_VERSION,
    sourceSettings: {
      preset: 'simple',
      command: 'lighting simple',
      codeReference: CHIMERA_SOURCE_URL,
      key_light_intensity: 1.0,
      fill_light_intensity: 0.5,
      ambient_light_intensity: 0.4,
      direction: [1, -1, -1],
      fillDirection: [-0.2, -0.2, -0.959],
      key_color: [1, 1, 1],
      fill_color: [1, 1, 1],
      ambient_color: [1, 1, 1],
      shadows: false,
      multishadow: 0,
      depth_cue: { enabled: true, start: 0.5, end: 1.0, color: [0, 0, 0] },
    },
    patch: {
      lighting: {
        model: 'multi-light',
        ambientIntensity: 0.36,
        ambientColor: '#ffffff',
        exposure: 1,
        keyLight: { intensity: 0.78, direction: KEY_DIR_SIMPLE, color: '#ffffff' },
        fillLight: { intensity: 0.2, direction: FILL_DIR_CHIMERA, color: '#ffffff' },
      },
      effects: {
        ambientOcclusion: { ...AO_OFF },
        shadow: { ...SHADOW_OFF },
        fog: { ...FOG_OFF },
      },
    },
    compatibility: 'approximate',
    unsupportedFields: [
      'lighting.depthCue (ChimeraX near/far depth-cue ramp 0.5-1.0 is not exposed by Mol* cameraFog; Mol* cameraFog below intensity 65 is pixel-verified near-inert and >=65 casts heavy haze, so presets keep fog off)',
      'renderer.shadow map size / depthBias (screen-space shadow pass uses steps/maxDistance/tolerance)',
      'material.specularIntensity / shininess (no global Canvas3D material controls in Mol* 5.14)',
    ],
    warnings: [
      'Upstream key/fill/ambient intensities (1.0 / 0.5 / 0.4) are scaled to 0.78 / 0.2 / 0.36 in Mol* to keep two directional lights plus ambient below highlight clipping.',
      'Silhouette is independent and is not toggled by this preset.',
    ],
    requiredCapabilities: ['renderer.ambientIntensity', 'renderer.light'],
    ownedFields: CHIMERA_COMMON_OWNED,
  },
  {
    id: 'chimerax-single-shadow',
    name: 'Single Shadow',
    source: 'chimerax',
    category: 'lighting',
    description: 'Simple lighting with directional key-light shadowing and no ambient occlusion.',
    refURL: CHIMERA_TUTORIAL_REF,
    sourceVersion: CHIMERAX_PRESET_SOURCE_VERSION,
    sourceSettings: {
      preset: 'single shadow (ChimeraX Graphics tutorial shadow toolbar icon)',
      command: 'lighting simple shadows true',
      graphicsToolbarReference: CHIMERA_TUTORIAL_REF,
      lightingCommandReference: CHIMERA_LIGHTING_REF,
      toolbarMeaning: 'simple lighting (projector) + shadow toggle (shadow icon); toggle_shadows keeps key intensity >= 0.5',
      key_light_intensity: 1.0,
      fill_light_intensity: 0.5,
      ambient_light_intensity: 0.4,
      direction: [1, -1, -1],
      shadows: true,
      shadow_map_size: 2048,
      shadow_depth_bias: 0.005,
      multishadow: 0,
    },
    patch: {
      lighting: {
        model: 'multi-light',
        ambientIntensity: 0.65,
        ambientColor: '#ffffff',
        exposure: 1,
        keyLight: { intensity: 0.85, direction: KEY_DIR_SIMPLE, color: '#ffffff' },
        fillLight: { intensity: 0.2, direction: FILL_DIR_CHIMERA, color: '#ffffff' },
      },
      effects: {
        ambientOcclusion: { ...AO_OFF },
        shadow: { enabled: true, steps: 8, maxDistance: 2.5, tolerance: 1.2 },
        fog: { ...FOG_OFF },
      },
    },
    compatibility: 'approximate',
    unsupportedFields: [
      'shadow.depthBias / shadow map size (Mol* postprocessing.shadow is a screen-space depth-march shadow with steps/maxDistance/tolerance, not a 2D shadow map)',
      'lighting.depthCue (kept off for non-inert clean contrast)',
      'material.specularIntensity / shininess (not global in Mol* 5.14)',
    ],
    warnings: [
      'Single Shadow is not a named `lighting <preset>` keyword in current ChimeraX lighting.py; provenance is the ChimeraX Graphics tutorial shadow toolbar mode and ChimeraX toggle_shadows semantics on Simple lighting.',
      'Mol* screen-space shadows are approximated with steps 8, maxDistance 2.5, tolerance 1.2 and compensated ambient (0.65) to keep shadows crevice-local without muddy over-darkening of packed cartoon ribbons.',
      'Silhouette is independent and is not toggled by this preset.',
    ],
    requiredCapabilities: ['renderer.ambientIntensity', 'renderer.light', 'postprocessing.shadow'],
    ownedFields: CHIMERA_COMMON_OWNED,
  },
  {
    id: 'chimerax-soft',
    name: 'Soft',
    source: 'chimerax',
    category: 'lighting',
    description: 'Ambient-only illumination with soft ambient-occlusion shadowing and no directional key light.',
    refURL: CHIMERA_LIGHTING_REF,
    sourceVersion: CHIMERAX_PRESET_SOURCE_VERSION,
    sourceSettings: {
      preset: 'soft',
      command: 'lighting soft',
      codeReference: CHIMERA_SOURCE_URL,
      key_light_intensity: 0,
      fill_light_intensity: 0,
      ambient_light_intensity: 1.5,
      shadows: false,
      multishadow: 64,
      ms_map_size: 1024,
      ms_depth_bias: 0.01,
      depth_cue: { enabled: true, start: 0.5, end: 1.0, color: [0, 0, 0] },
      silhouette_state: 'unchanged by ChimeraX lighting soft (silhouettes are controlled independently)',
    },
    patch: {
      lighting: {
        model: 'ambient-only',
        ambientIntensity: 1.15,
        ambientColor: '#ffffff',
        exposure: 1,
        keyLight: { intensity: 0, direction: KEY_DIR_SIMPLE, color: '#ffffff' },
      },
      effects: {
        ambientOcclusion: { enabled: true, radius: 6, bias: 1.05 },
        shadow: { ...SHADOW_OFF },
        fog: { ...FOG_OFF },
      },
    },
    compatibility: 'approximate',
    unsupportedFields: [
      'multishadow 64 directional shadow maps (Mol* SSAO occlusion pass approximates multi-direction ambient shadowing in screen space)',
      'multishadow map size 1024 / msDepthBias 0.01 (approximated by SSAO radius 6 and bias 1.05)',
      'lighting.depthCue (Mol* cameraFog start/end ramp not available; kept off)',
    ],
    warnings: [
      'ChimeraX docs warn soft multishadow can look sooty/smudgy on sparse cartoons and sticks. MolStudio maps soft to ambient 1.15 plus softened SSAO (radius 6, bias 1.05) to avoid excessive dark crevices; it is most faithful on surfaces and globular cartoon views.',
      'Silhouette remains an independent setting per §9.9; enable Silhouette separately if you want ChimeraX flat-like graphic outlines.',
    ],
    requiredCapabilities: ['renderer.ambientIntensity', 'postprocessing.occlusion'],
    ownedFields: CHIMERA_COMMON_OWNED,
  },
  {
    id: 'chimerax-full',
    name: 'Full',
    source: 'chimerax',
    category: 'lighting',
    description: 'Richer multi-light depth combining key/fill/ambient light, directional shadows and ambient occlusion.',
    refURL: CHIMERA_LIGHTING_REF,
    sourceVersion: CHIMERAX_PRESET_SOURCE_VERSION,
    sourceSettings: {
      preset: 'full',
      command: 'lighting full',
      codeReference: CHIMERA_SOURCE_URL,
      key_light_intensity: 0.7,
      fill_light_intensity: 0.3,
      ambient_light_intensity: 0.8,
      direction: 'current key direction (unchanged by lighting full; initial default 0.577,-0.577,-0.577)',
      shadows: true,
      shadow_map_size: 2048,
      shadow_depth_bias: 0.005,
      multishadow: 64,
      ms_map_size: 1024,
      ms_depth_bias: 0.01,
      depth_cue: { enabled: true, start: 0.5, end: 1.0, color: [0, 0, 0] },
    },
    patch: {
      lighting: {
        model: 'multi-light',
        ambientIntensity: 0.95,
        ambientColor: '#ffffff',
        exposure: 1,
        keyLight: { intensity: 0.85, direction: KEY_DIR_DEFAULT, color: '#ffffff' },
        fillLight: { intensity: 0.3, direction: FILL_DIR_CHIMERA, color: '#ffffff' },
      },
      effects: {
        ambientOcclusion: { enabled: true, radius: 5, bias: 1.2 },
        shadow: { enabled: true, steps: 8, maxDistance: 2.5, tolerance: 1.2 },
        fog: { ...FOG_OFF },
      },
    },
    compatibility: 'approximate',
    unsupportedFields: [
      'shadow map 2048 / depth bias 0.005 and 64-direction multishadow map 1024 / ms bias 0.01 (Mol* uses screen-space shadow steps/maxDistance/tolerance plus SSAO radius/bias)',
      'lighting.depthCue (kept off to preserve color fidelity and avoid haze)',
      'material.specularIntensity / shininess (not global in Mol* 5.14)',
    ],
    warnings: [
      'Mol* combines screen-space directional shadow (8 / 2.5 / 1.2) with SSAO (radius 5, bias 1.2) and multi-light key 0.85 / fill 0.3 / ambient 0.95 (upstream 0.7 / 0.3 / 0.8 plus shadow compensation) to preserve detail without black-crushed crevices.',
      'Silhouette is independent and is not toggled by this preset.',
    ],
    requiredCapabilities: [
      'renderer.ambientIntensity',
      'renderer.light',
      'postprocessing.occlusion',
      'postprocessing.shadow',
    ],
    ownedFields: CHIMERA_COMMON_OWNED,
  },
  {
    id: 'chimerax-flat',
    name: 'Flat',
    source: 'chimerax',
    category: 'lighting',
    description: 'Even ambient-only illumination with no directional shading, shadows or ambient occlusion.',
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
      shadows: false,
      multishadow: 0,
      depth_cue: { enabled: true, start: 0.5, end: 1.0, color: [0, 0, 0] },
      silhouettes: true,
      silhouette_depth_jump: 0.01,
    },
    patch: {
      lighting: {
        model: 'ambient-only',
        ambientIntensity: 1.1,
        ambientColor: '#ffffff',
        exposure: 1,
        keyLight: { intensity: 0, direction: KEY_DIR_SIMPLE, color: '#ffffff' },
      },
      effects: {
        ambientOcclusion: { ...AO_OFF },
        shadow: { ...SHADOW_OFF },
        fog: { ...FOG_OFF },
      },
    },
    compatibility: 'approximate',
    unsupportedFields: [
      'upstream silhouette auto-enable (silhouettes: true, depth_jump 0.01) is deliberately decoupled into the independent Silhouette toggle per §9.9 deliverable 2',
      'lighting.depthCue (kept off so Flat stays pure ambient illumination)',
    ],
    warnings: [
      'ChimeraX `lighting flat` also turns silhouettes on with depth_jump 0.01. Per issue #22 §9.9 Silhouette is an independent setting in MolStudio: use the Silhouette switch to add or remove outlines.',
      'Mol* ambient intensity is set to 1.1 (rather than upstream 1.45) because in Mol* diffuse = albedo * ambientIntensity, so ~1.0 reproduces unshaded material color without clipping bright residue colors. Upstream 1.45 is recorded in sourceSettings.',
    ],
    requiredCapabilities: ['renderer.ambientIntensity'],
    ownedFields: CHIMERA_COMMON_OWNED,
  },
];

// ---------------------------------------------------------------------------
// Legacy 5 MolStudio presets (compatibility only; collapsed under Legacy UI).
// Exact pre-#22 Canvas3D params minus pixel-verified no-op interiorDarkening writes.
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
      'Legacy compatibility preset. Legacy IDs own outline and lighting fields; ChimeraX presets never modify Silhouette.',
      'Removes historical no-op renderer.interiorDarkening write (pixel-identical per PR-E0 spike).',
    ],
    ownedFields: LEGACY_OWNED_FIELDS,
    legacy: true,
  };
}

export const LEGACY_GRAPHICS_PRESETS: readonly GraphicsPresetDefinition[] = [
  makeLegacyPreset('classic', 'Classic', 'Mol* baseline ambient and single directional key light'),
  makeLegacyPreset('flat', 'Flat', 'Higher ambient illumination (0.9) without outlines or shadows'),
  makeLegacyPreset('outline', 'Outline', 'Classic lighting plus crisp black outlines'),
  makeLegacyPreset('soft-shadows', 'Soft shadows', 'Classic lighting with directional shadow pass'),
  makeLegacyPreset('publication', 'Publication', 'Outline, directional shadows and gentle ambient occlusion'),
];

/** Combined catalog for lookup/extension. Recommended UI lists CHIMERAX_PRESETS only. */
export const GRAPHICS_PRESET_CATALOG: readonly GraphicsPresetDefinition[] = [
  ...CHIMERAX_PRESETS,
  ...LEGACY_GRAPHICS_PRESETS,
];

export function findGraphicsPreset(idOrName: string): GraphicsPresetDefinition | undefined {
  const raw = idOrName.trim();
  const byId = GRAPHICS_PRESET_CATALOG.find((preset) => preset.id.toLowerCase() === raw.toLowerCase());
  if (byId) return byId;
  // Exact-case ChimeraX display-name fallback (never shadows legacy lowercase IDs like `flat`).
  return GRAPHICS_PRESET_CATALOG.find(
    (preset) => preset.source === 'chimerax' && preset.name === raw,
  );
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
 * Apply a preset patch with explicit reset semantics:
 * - Every owned path is overwritten by the patch value (or removed when the patch
 *   omits it, e.g. `lighting.fillLight` on ambient-only presets).
 * - Non-owned fields (custom background, camera projection, independent Silhouette
 *   for ChimeraX presets, user DOF/antialiasing) are left untouched.
 * - Result is normalized and records preset ID/source provenance.
 */
export function applyGraphicsPreset(
  current: GraphicsSettingsV1,
  presetOrId: GraphicsPresetDefinition | string,
): GraphicsSettingsV1 {
  const preset =
    typeof presetOrId === 'string' ? findGraphicsPreset(presetOrId) : presetOrId;
  if (!preset) throw new Error(`Unknown graphics preset '${String(presetOrId)}'.`);

  const work = cloneJson(normalizeGraphicsSettings(current)) as unknown as Record<string, unknown>;
  for (const path of preset.ownedFields) {
    const value = getPath(preset.patch, path);
    if (value === undefined) deletePath(work, path);
    else setPath(work, path, cloneJson(value));
  }
  work.version = 1;
  work.preset = { id: preset.id, source: preset.source };
  return normalizeGraphicsSettings(work);
}

/** True when any preset-owned value differs from the preset's patch values. */
export function isPresetModified(
  current: GraphicsSettingsV1,
  presetOrId: GraphicsPresetDefinition | string,
): boolean {
  const preset =
    typeof presetOrId === 'string' ? findGraphicsPreset(presetOrId) : presetOrId;
  if (!preset) return false;
  const norm = normalizeGraphicsSettings(current);
  const applied = applyGraphicsPreset(norm, preset);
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
