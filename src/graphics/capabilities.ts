/**
 * Capability & unsupported-feature reporting seam (issue #22 §9.9 deliverable 4).
 *
 * E1 exposes ONLY fine controls empirically pixel-verified on Mol* 5.14.0 in real
 * Chromium (PR-E0 spike + preset tuning runs; `diffFractionGt2` noise floor 0.001).
 * Unverified or inert knobs are catalogued here with reasons so E2/E3/E4 can extend
 * capability-gated controls without exposing placebo settings.
 */

export interface VerifiedGraphicsControl {
  id: string;
  label: string;
  section: 'lighting' | 'ambient-occlusion' | 'shadow' | 'silhouette' | 'depth-and-fog' | 'antialiasing';
  molstarPath: string;
  min?: number;
  max?: number;
  step?: number;
  options?: readonly string[];
  verified: true;
  evidence: string;
}

export const VERIFIED_GRAPHICS_CONTROLS: readonly VerifiedGraphicsControl[] = [
  {
    id: 'ambientIntensity',
    label: 'Ambient intensity',
    section: 'lighting',
    molstarPath: 'renderer.ambientIntensity',
    min: 0,
    max: 1.5,
    step: 0.05,
    verified: true,
    evidence: 'Ambient 0.40 -> 0.45 on 1hsg cartoon: diffFractionGt2 0.05054 (> 0.001 noise floor).',
  },
  {
    id: 'keyLightIntensity',
    label: 'Key light intensity',
    section: 'lighting',
    molstarPath: 'renderer.light[].intensity',
    min: 0,
    max: 1.5,
    step: 0.05,
    verified: true,
    evidence: 'Key light 0.60 -> 0.70 (E0 spike) diffFractionGt2 0.053.',
  },
  {
    id: 'keyLightInclination',
    label: 'Key inclination',
    section: 'lighting',
    molstarPath: 'renderer.light[].inclination (via lightDirection.ts)',
    min: 15,
    max: 165,
    step: 5,
    verified: true,
    evidence: 'Inclination +5 deg step on 1hsg cartoon: diffFractionGt2 0.03536.',
  },
  {
    id: 'keyLightAzimuth',
    label: 'Key azimuth',
    section: 'lighting',
    molstarPath: 'renderer.light[].azimuth (via lightDirection.ts)',
    min: 0,
    max: 360,
    step: 10,
    verified: true,
    evidence: 'Azimuth +10 deg step on 1hsg cartoon: diffFractionGt2 0.03573.',
  },
  {
    id: 'ambientOcclusionEnabled',
    label: 'Ambient occlusion',
    section: 'ambient-occlusion',
    molstarPath: 'postprocessing.occlusion',
    verified: true,
    evidence: 'Full on-params vs { name: "off", params: {} } produces clear contact darkening on cartoon and surface (E0).',
  },
  {
    id: 'ambientOcclusionRadius',
    label: 'AO radius',
    section: 'ambient-occlusion',
    molstarPath: 'postprocessing.occlusion.params.radius',
    min: 3,
    max: 8,
    step: 0.5,
    verified: true,
    evidence: 'AO radius 5 -> 5.5 on 1hsg cartoon: diffFractionGt2 0.01737.',
  },
  {
    id: 'shadowEnabled',
    label: 'Directional shadow',
    section: 'shadow',
    molstarPath: 'postprocessing.shadow',
    verified: true,
    evidence: 'Shadow {16,10,0.8} and {4,4,2} differ strongly from off and from AO (E0 + preset tuning).',
  },
  {
    id: 'silhouetteEnabled',
    label: 'Silhouette',
    section: 'silhouette',
    molstarPath: 'postprocessing.outline',
    verified: true,
    evidence: 'Scale 1, threshold 0.33, black outline vs off on 1hsg cartoon: diffFractionGt2 0.04158, structure black ratio 0.00469.',
  },
  {
    id: 'silhouetteColor',
    label: 'Silhouette color',
    section: 'silhouette',
    molstarPath: 'postprocessing.outline.params.color',
    verified: true,
    evidence: 'Outline color #ff0000 vs #000000 at scale 1: diffFractionGt2 0.04204.',
  },
  {
    id: 'fogEnabled',
    label: 'Depth fog',
    section: 'depth-and-fog',
    molstarPath: 'cameraFog',
    verified: true,
    evidence: 'Top-level cameraFog intensity 75 vs off: diffFractionGt2 0.0336.',
  },
  {
    id: 'fogStrength',
    label: 'Fog strength',
    section: 'depth-and-fog',
    molstarPath: 'cameraFog.params.intensity',
    min: 65,
    max: 100,
    step: 5,
    verified: true,
    evidence: 'Fog intensity 75 -> 80 step: diffFractionGt2 0.0259 (intensities <65 are near-inert and excluded).',
  },
  {
    id: 'depthOfFieldEnabled',
    label: 'Depth of field',
    section: 'depth-and-fog',
    molstarPath: 'postprocessing.dof',
    verified: true,
    evidence: 'Sphere DOF (blurSize 16, blurSpread 2.5, PPM 8, mode sphere) vs off: diffFractionGt2 0.1833 (E0 spike).',
  },
  {
    id: 'antialiasing',
    label: 'Antialiasing',
    section: 'antialiasing',
    molstarPath: 'postprocessing.antialiasing',
    options: ['default', 'off', 'high'],
    verified: true,
    evidence: 'E0 pixel-verified smaa defaults (= Mol* untouched default), fxaa defaults, and off.',
  },
];

export interface UnexposedGraphicsControl {
  feature: string;
  reason: string;
}

export const UNVERIFIED_OR_UNEXPOSED_CONTROLS: readonly UnexposedGraphicsControl[] = [
  {
    feature: 'renderer.interiorDarkening',
    reason: 'Not a prop in Mol* 5.14 (stripped by immer setProps); E0 pixel diff was exactly 0. Never written.',
  },
  {
    feature: 'postprocessing.celSteps / cel-shading steps',
    reason: 'E0 pixel-verified inert on standard cartoon representation.',
  },
  {
    feature: 'Global material specularIntensity / shininess / metalness',
    reason: 'Mol* 5.14 Canvas3D has no global specular/shininess props on standard cartoon renderer; per-material params belong to representation layers (E2/E3).',
  },
  {
    feature: 'postprocessing.bloom',
    reason: 'Bloom affects emissive/luminosity materials (flat halos on non-emissive cartoons) and is outside Phase 1 presets; kept explicitly off.',
  },
  {
    feature: 'Silhouette threshold slider',
    reason: 'At scale 1 threshold 0.33 -> 0.28 / 0.38 / 0.5 gave diffFractionGt2 0.00043 / 0.00024 / 0.00067 (below 0.001 non-inert floor).',
  },
  {
    feature: 'Silhouette width slider',
    reason: 'Mol* outline scale min is 1 (step 1); scale 2 produced 0.2437 black-structure crush on packed cartoon. Width fixed at scale 1 by default (capped [1,2] in model).',
  },
  {
    feature: 'Low-intensity fog (intensity < 65)',
    reason: 'Fog intensity 15 was near-inert in E0/pixel tuning; verified non-inert band is 65-100.',
  },
  {
    feature: 'cameraFog params.color / start / end',
    reason: 'cameraFog only exposes params.intensity in Mol* 5.14; ChimeraX depth_cue start/end/color ramps are recorded as unsupportedFields.',
  },
  {
    feature: 'Ray tracing / real-time IlluminationPass toggle',
    reason: 'IlluminationPass is gated by IlluminationPass.isSupported and is progressive/export-oriented; E1 models output.mode/rayTracing metadata only.',
  },
  {
    feature: 'ChimeraX shadow map size and depth bias',
    reason: 'Mol* postprocessing.shadow is a screen-space depth march parameterized by steps, maxDistance and tolerance.',
  },
];

export interface GraphicsCapabilities {
  molstarVersion: string;
  /** IDs of fine controls that may be rendered in the Graphics/Lighting panel. */
  supportedControlIds: readonly string[];
  /** Feature availability flags for E2/E3/E4 feature detection. */
  features: {
    multiLight: true;
    screenSpaceAmbientOcclusion: true;
    screenSpaceShadow: true;
    outline: true;
    cameraFog: true;
    sphereDepthOfField: true;
    antialiasing: true;
    globalMaterialSpecular: false;
    interiorDarkening: false;
    depthCueRamp: false;
    shadowMapParameters: false;
    realTimeIlluminationPass: boolean;
  };
}

export function getGraphicsCapabilities(options?: { illuminationSupported?: boolean }): GraphicsCapabilities {
  return {
    molstarVersion: '5.14.0',
    supportedControlIds: VERIFIED_GRAPHICS_CONTROLS.map((c) => c.id),
    features: {
      multiLight: true,
      screenSpaceAmbientOcclusion: true,
      screenSpaceShadow: true,
      outline: true,
      cameraFog: true,
      sphereDepthOfField: true,
      antialiasing: true,
      globalMaterialSpecular: false,
      interiorDarkening: false,
      depthCueRamp: false,
      shadowMapParameters: false,
      realTimeIlluminationPass: options?.illuminationSupported === true,
    },
  };
}

/**
 * Human-readable capability notices for settings requesting output-only or
 * unsupported features. E2/E3/E4 can surface these in UI/toasts/export dialogs.
 */
export function getUnsupportedFeatureWarnings(
  settings: { output?: { mode?: string; rayTracing?: boolean } },
  capabilities: GraphicsCapabilities = getGraphicsCapabilities(),
): string[] {
  const warnings: string[] = [];
  if (settings.output?.rayTracing) {
    warnings.push(
      capabilities.features.realTimeIlluminationPass
        ? 'IlluminationPass support is advertised by this environment; real-time ray tracing is not enabled automatically by Phase 1 presets.'
        : 'Ray tracing / IlluminationPass is export-only in this environment and is not enabled in the interactive viewport.',
    );
  } else if (settings.output?.mode === 'high-quality') {
    warnings.push('High-quality output mode metadata is recorded for export; interactive viewport keeps real-time rendering settings.');
  }
  return warnings;
}
