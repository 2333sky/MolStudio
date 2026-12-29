import type { ClippingMode, ClippingSettings } from './types';

export const DEFAULT_CLIPPING: ClippingSettings = {
  enabled: false,
  mode: 'slab',
  near: 5,
  far: 15,
};

export const CLIP_LIMITS = { minNear: 0.1, maxNear: 500, minFar: 0, maxFar: 1000 };

export function clippingNearActive(settings: Partial<ClippingSettings>): boolean {
  if (settings.nearActive !== undefined || settings.farActive !== undefined) return settings.nearActive === true;
  return settings.enabled === true && (settings.mode === 'near' || settings.mode === 'slab');
}

export function clippingFarActive(settings: Partial<ClippingSettings>): boolean {
  if (settings.nearActive !== undefined || settings.farActive !== undefined) return settings.farActive === true;
  return settings.enabled === true && (settings.mode === 'far' || settings.mode === 'slab');
}

function modeFromActive(nearActive: boolean, farActive: boolean, fallback: ClippingMode): ClippingMode {
  if (nearActive && farActive) return 'slab';
  if (nearActive) return 'near';
  if (farActive) return 'far';
  return fallback;
}

export function normalizeClipping(input: Partial<ClippingSettings> | null | undefined): ClippingSettings {
  const mode: ClippingMode =
    input?.mode === 'near' || input?.mode === 'far' || input?.mode === 'slab' ? input.mode : DEFAULT_CLIPPING.mode;
  const nearRaw =
    typeof input?.near === 'number' && Number.isFinite(input.near) ? input.near : DEFAULT_CLIPPING.near;
  const farRaw =
    typeof input?.far === 'number' && Number.isFinite(input.far) ? input.far : DEFAULT_CLIPPING.far;
  const near = clamp(round(nearRaw), CLIP_LIMITS.minNear, CLIP_LIMITS.maxNear);

  // Legacy callers (4-key input) keep the historical near <= far slab invariant
  // and exact 4-key return shape so legacy scene checksums stay byte-identical.
  if (input?.nearActive === undefined && input?.farActive === undefined) {
    const far = clamp(round(farRaw), Math.max(CLIP_LIMITS.minFar, near), CLIP_LIMITS.maxFar);
    return {
      enabled: input?.enabled === true,
      mode,
      near,
      far,
    };
  }

  const nearActive = input.nearActive === true;
  const farActive = input.farActive === true;
  const far = clamp(round(farRaw), CLIP_LIMITS.minFar, CLIP_LIMITS.maxFar);
  return {
    enabled: nearActive || farActive,
    mode: modeFromActive(nearActive, farActive, mode),
    near,
    far,
    nearActive,
    farActive,
  };
}

export function clippingEquals(a: ClippingSettings, b: ClippingSettings): boolean {
  return (
    clippingNearActive(a) === clippingNearActive(b) &&
    clippingFarActive(a) === clippingFarActive(b) &&
    a.near === b.near &&
    a.far === b.far
  );
}

export function clipCommandLine(settings: ClippingSettings): string {
  const nearOn = clippingNearActive(settings);
  const farOn = clippingFarActive(settings);
  if (!nearOn && !farOn) return 'clip off';
  const near = trimNumber(settings.near);
  const far = trimNumber(settings.far);
  if (nearOn && !farOn) return `clip near, ${near}`;
  if (!nearOn && farOn) return `clip far, ${far}`;
  if (settings.nearActive !== undefined || settings.farActive !== undefined) {
    if (settings.near > settings.far) return `clip planes, ${near}, ${far}`;
    return `clip slab, ${near}, ${far}`;
  }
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
