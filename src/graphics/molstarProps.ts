/**
 * Mapping of normalized GraphicsSettingsV1 to Mol* 5.14 Canvas3D `setProps` draft
 * mutations (issue #22 §9.9).
 *
 * Rules (verified against Mol* 5.14 param schemas and immer):
 * - Mutate `draft` in place, return void. NEVER return a new draft object.
 * - NEVER pass partial elements or partial `params` to ObjectList / SubSchema params:
 *   immer patches replace the whole value and Mol* `setProps` dereferences nested
 *   keys directly (partial `occlusion.params` crashes render).
 * - Never touch `renderer.interiorDarkening` (absent in Mol* 5.14; E0 pixel diff = 0).
 * - `cameraFog` is TOP-LEVEL on Canvas3D props (`draft.cameraFog`), not postprocessing.
 * - Do not touch `multiSample` so legacy presets stay pixel-identical to legacy adapter.
 */

import { Color } from 'molstar/lib/mol-util/color/index.js';
import {
  backgroundToHex,
  hexColorToNumber,
  lightAnglesFromSetting,
  type DirectionalLightSetting,
  type GraphicsSettingsV1,
} from '../domain/graphicsSettings';

function lightToMolstarObject(light: DirectionalLightSetting): Record<string, unknown> {
  const { inclination, azimuth } = lightAnglesFromSetting(light);
  return {
    inclination,
    azimuth,
    color: Color(hexColorToNumber(light.color)),
    intensity: light.intensity,
  };
}

/**
 * Apply complete Mol* Canvas3D properties for `settings` onto a live or test
 * `canvas3d.props` draft. `backgroundHexOverride` lets PNG export background
 * overrides flow through the same code path.
 */
export function applyGraphicsToCanvasDraft(
  draft: Record<string, any>,
  settings: GraphicsSettingsV1,
  backgroundHexOverride?: string,
): void {
  const g = settings;
  const bgHex = backgroundToHex(backgroundHexOverride ?? g.background.color);
  const bgInt = hexColorToNumber(bgHex);

  // Lights: complete ObjectList entries; omit zero-intensity fill light so ambient-only presets are clean.
  const keyIntensity = g.lighting.model === 'ambient-only' ? 0 : g.lighting.keyLight.intensity;
  const keyObj = lightToMolstarObject({ ...g.lighting.keyLight, intensity: keyIntensity });
  const lights: Record<string, unknown>[] = [keyObj];
  if (
    g.lighting.model !== 'ambient-only' &&
    g.lighting.fillLight &&
    g.lighting.fillLight.intensity > 0
  ) {
    lights.push(lightToMolstarObject(g.lighting.fillLight));
  }

  draft.renderer.ambientIntensity = g.lighting.ambientIntensity;
  draft.renderer.ambientColor = Color(hexColorToNumber(g.lighting.ambientColor));
  draft.renderer.exposure = g.lighting.exposure;
  draft.renderer.light = lights;
  draft.renderer.backgroundColor = Color(bgInt);

  draft.postprocessing.enabled = true;

  const ao = g.effects.ambientOcclusion;
  draft.postprocessing.occlusion = ao.enabled
    ? {
        name: 'on',
        params: {
          samples: 32,
          multiScale: { name: 'off', params: {} },
          radius: ao.radius,
          bias: ao.bias,
          blurKernelSize: 15,
          blurDepthBias: 0.5,
          resolutionScale: 1,
          color: Color(0x000000),
          transparentThreshold: 0.4,
        },
      }
    : { name: 'off', params: {} };

  const sh = g.effects.shadow;
  draft.postprocessing.shadow = sh.enabled
    ? {
        name: 'on',
        params: {
          steps: sh.steps,
          maxDistance: sh.maxDistance,
          tolerance: sh.tolerance,
        },
      }
    : { name: 'off', params: {} };

  // Silhouette is simply the outline pass; independent presets leave g.effects.outline alone.
  const ol = g.effects.outline;
  draft.postprocessing.outline = ol.enabled
    ? {
        name: 'on',
        params: {
          scale: ol.scale,
          threshold: ol.threshold,
          color: Color(hexColorToNumber(ol.color)),
          includeTransparent: false,
        },
      }
    : { name: 'off', params: {} };

  draft.postprocessing.dof = g.effects.depthOfField.enabled
    ? {
        name: 'on',
        params: {
          blurSize: 16,
          blurSpread: 2.5,
          inFocus: 0,
          PPM: 8,
          center: 'camera-target',
          mode: 'sphere',
        },
      }
    : { name: 'off', params: {} };

  if (g.effects.antialiasing === 'off') {
    draft.postprocessing.antialiasing = { name: 'off', params: {} };
  } else if (g.effects.antialiasing === 'high') {
    draft.postprocessing.antialiasing = {
      name: 'fxaa',
      params: {
        edgeThresholdMin: 0.0312,
        edgeThresholdMax: 0.063,
        iterations: 12,
        subpixelQuality: 0.3,
      },
    };
  } else {
    draft.postprocessing.antialiasing = {
      name: 'smaa',
      params: { edgeThreshold: 0.1, maxSearchSteps: 16 },
    };
  }

  draft.postprocessing.bloom = { name: 'off', params: {} };

  // Background: assign a fresh background object (not in-place nested mutation) so
  // consumers holding a reference to previous `props.postprocessing.background`
  // see an immutable snapshot. Sibling keys on background are preserved.
  draft.postprocessing.background = {
    ...(draft.postprocessing.background && typeof draft.postprocessing.background === 'object'
      ? draft.postprocessing.background
      : {}),
    variant: {
      name: 'horizontalGradient',
      params: {
        topColor: Color(bgInt),
        bottomColor: Color(bgInt),
        ratio: 0.5,
        coverage: 'viewport',
      },
    },
  };

  draft.cameraFog = g.effects.fog.enabled
    ? { name: 'on', params: { intensity: g.effects.fog.strength } }
    : { name: 'off', params: {} };
}

/**
 * Full JSON fingerprint of graphics + resolved background hex used as the adapter
 * view cache key. Any fine-grained control change invalidates the cache even when
 * the preset ID has not changed.
 */
export function graphicsViewFingerprint(settings: GraphicsSettingsV1, backgroundHex?: string): string {
  const bg = backgroundToHex(backgroundHex ?? settings.background.color);
  return JSON.stringify([bg, settings]);
}
