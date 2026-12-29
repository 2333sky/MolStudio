/**
 * Pure conversion between Mol* Canvas3D `renderer.light` inclination/azimuth
 * angles (degrees) and unit direction vectors.
 *
 * Mol* 5.14.0 `mol-gl/renderer.js` `getLight` computes each light direction via
 * `Vec3.directionFromSpherical(degToRad(inclination), degToRad(azimuth), 1)`:
 *   x = sin(inclination) * cos(azimuth)
 *   y = sin(inclination) * sin(azimuth)
 *   z = cos(inclination)
 * `renderer.light` schema bounds: inclination [0, 180], azimuth [0, 360].
 *
 * Note: Mol* `light.direction` (`uLightDirection`, dotted with surface normal)
 * points from the shaded point *toward* the light source in view space. ChimeraX
 * `key_light_direction` / `fill_light_direction` are ray propagation directions
 * (the direction light shines *in*, e.g. `1,-1,-1` shines toward lower-right-back).
 * Converting a ChimeraX light ray direction to a Mol* source direction therefore
 * requires negating the ChimeraX vector.
 */
export const MOLSTAR_LIGHT_ANGLE_LIMITS = {
  inclination: { min: 0, max: 180 },
  azimuth: { min: 0, max: 360 },
} as const;

export interface LightAngles {
  inclination: number;
  azimuth: number;
}

export type Vec3Tuple = [number, number, number];

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export function molstarLightAnglesToDirection({ inclination, azimuth }: LightAngles): Vec3Tuple {
  const incl = inclination * DEG_TO_RAD;
  const azim = azimuth * DEG_TO_RAD;
  return [
    Math.sin(incl) * Math.cos(azim),
    Math.sin(incl) * Math.sin(azim),
    Math.cos(incl),
  ];
}

/**
 * Inverse of `molstarLightAnglesToDirection` for a non-zero direction vector.
 * Returns inclination in [0, 180] and azimuth in [0, 360).
 * Throws on a zero-length vector (no well-defined direction).
 */
export function directionToMolstarLightAngles(direction: ArrayLike<number>): LightAngles {
  const x = direction[0], y = direction[1], z = direction[2];
  const len = Math.hypot(x, y, z);
  if (!Number.isFinite(len) || len === 0) {
    throw new Error('Light direction vector must be finite and non-zero.');
  }
  const ux = x / len;
  const uy = y / len;
  const uz = z / len;
  const inclination = Math.acos(Math.min(1, Math.max(-1, uz))) * RAD_TO_DEG;
  const rawAzim = Math.atan2(uy, ux) * RAD_TO_DEG;
  const azimuth = ((rawAzim % 360) + 360) % 360;
  return { inclination, azimuth };
}
