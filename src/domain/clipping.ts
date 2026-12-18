import type { ClippingMode, ClippingSettings } from './types';

export const DEFAULT_CLIPPING: ClippingSettings = {
  enabled: false,
  mode: 'slab',
  near: 5,
  far: 15,
};

export const CLIP_LIMITS = { minNear: 0.1, maxNear: 500, minFar: 0, maxFar: 1000 };

export function normalizeClipping(input: Partial<ClippingSettings> | null | undefined): ClippingSettings {
  const mode: ClippingMode = input?.mode === 'near' || input?.mode === 'far' || input?.mode === 'slab'
    ? input.mode
    : DEFAULT_CLIPPING.mode;
  const nearRaw = typeof input?.near === 'number' && Number.isFinite(input.near) ? input.near : DEFAULT_CLIPPING.near;
  const farRaw = typeof input?.far === 'number' && Number.isFinite(input.far) ? input.far : DEFAULT_CLIPPING.far;
  const near = clamp(round(nearRaw), CLIP_LIMITS.minNear, CLIP_LIMITS.maxNear);
  // Slab plane order is near <= far; clamping far against near keeps every
  // persisted/imported clipping setting replayable as a valid `clip` command.
  const far = clamp(round(farRaw), Math.max(CLIP_LIMITS.minFar, near), CLIP_LIMITS.maxFar);
  return {
    enabled: input?.enabled === true,
    mode,
    near,
    far,
  };
}

export function clippingEquals(a: ClippingSettings, b: ClippingSettings): boolean {
  return a.enabled === b.enabled && a.mode === b.mode && a.near === b.near && a.far === b.far;
}

export function clipCommandLine(settings: ClippingSettings): string {
  if (!settings.enabled) return 'clip off';
  const near = trimNumber(settings.near);
  const far = trimNumber(settings.far);
  if (settings.mode === 'near') return `clip near, ${near}`;
  if (settings.mode === 'far') return `clip far, ${far}`;
  return `clip slab, ${near}, ${far}`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function trimNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(round(value));
}
