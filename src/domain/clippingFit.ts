/**
 * Pure geometry calculation for "fit clipping to selection / scene".
 * No React, zustand or Mol* dependencies.
 */
import { normalizeClipping } from './clipping';
import type { ClippingSettings } from './types';

export function computeFitClippingSettings(
  points: readonly (readonly [number, number, number])[],
): ClippingSettings {
  if (points.length === 0) throw new Error('Nothing is selected or loaded to fit clipping to.');
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of points) {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i], p[i]!);
      max[i] = Math.max(max[i], p[i]!);
    }
  }
  const center = [(min[0]! + max[0]!) / 2, (min[1]! + max[1]!) / 2, (min[2]! + max[2]!) / 2];
  let radius = 0;
  for (const p of points) {
    radius = Math.max(radius, Math.hypot(p[0] - center[0]!, p[1] - center[1]!, p[2] - center[2]!));
  }
  radius = Math.max(radius, 0.5);
  const near = Math.max(0.1, Math.min(500, Math.round(radius * 0.25 * 100) / 100 || 0.1));
  const far = Math.max(near, Math.min(1000, Math.round(radius * 2 * 100) / 100 || near));
  return normalizeClipping({ enabled: true, mode: 'slab', near, far });
}
