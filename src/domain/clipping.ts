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

// ---------------------------------------------------------------------------
// Camera-relative plane geometry (pure math shared by Mol* adapter and tests).
//
// Convention (angstrom offsets around the camera target, NOT eye distances):
// - `f` is the unit viewing direction `normalize(target - position)` (eye -> target).
// - Signed axial coordinate of world point `p` is `s(p) = dot(f, p - target)`
//   (`s = 0` at target, negative toward the eye, positive deeper into the scene).
// - Near plane point `p_near = target - f * near`, rotated unitY normal `n = f`,
//   Mol* `invert: true`: discards `s < -near`, keeps `s >= -near`
//   (kept-side normal `+f`, i.e. `dot(f, p - p_near) >= 0`).
// - Far plane point `p_far = target + f * far`, normal `n = f`,
//   Mol* `invert: false`: discards `s >= far`, keeps `s < far`
//   (kept-side normal `-f`, i.e. `dot(-f, p - p_far) > 0`).
// - Mol* discards a fragment when ANY clip object discards it, so multiple planes
//   always form the INTERSECTION of kept half-spaces. Because `near >= 0.1` and
//   `far >= 0` in domain limits, `p_near` is always closer to the eye than `p_far`
//   (`D - near < D + far`): `near > far` never inverts the slab in 3D; it is a
//   wider front half-depth (`s in [-near, far)`, thickness `near + far`). Even
//   for hypothetical raw negative offsets, kept region is `[-near, far)` and is
//   empty iff `-near >= far` (`near + far <= 0`).
// ---------------------------------------------------------------------------

export type ClipVec3 = [number, number, number];

export interface ClipPlaneObject {
  type: 'plane';
  invert: boolean;
  position: number[];
  rotation: { axis: number[]; angle: number };
  scale: number[];
  transform: number[];
}

export interface ClipPlaneParam {
  variant: 'pixel';
  objects: ClipPlaneObject[];
}

export interface CameraFrameLike {
  position?: ArrayLike<number> | null;
  target?: ArrayLike<number> | null;
}

export function cameraViewForward(position: ArrayLike<number> | undefined, target: ArrayLike<number> | undefined): ClipVec3 {
  const px = Number(position?.[0] ?? 0);
  const py = Number(position?.[1] ?? 0);
  const pz = Number(position?.[2] ?? 10);
  const tx = Number(target?.[0] ?? 0);
  const ty = Number(target?.[1] ?? 0);
  const tz = Number(target?.[2] ?? 0);
  const dx = tx - px;
  const dy = ty - py;
  const dz = tz - pz;
  const len = Math.hypot(dx, dy, dz);
  if (!Number.isFinite(len) || len < 1e-9) return [0, 0, -1];
  return [dx / len, dy / len, dz / len];
}

function toVec3(value: ArrayLike<number> | null | undefined, fallback: ClipVec3): ClipVec3 {
  const out: ClipVec3 = [Number(value?.[0] ?? fallback[0]), Number(value?.[1] ?? fallback[1]), Number(value?.[2] ?? fallback[2])];
  return out.every((v) => Number.isFinite(v)) ? out : [...fallback] as ClipVec3;
}

/** Axis-angle (degrees) rotating Mol*'s plane normal `[0,1,0]` to unit normal `n`. */
export function clipPlaneRotation(n: readonly number[]): { axis: number[]; angle: number } {
  const sinA = Math.hypot(n[0], n[2]);
  if (sinA < 1e-8) {
    return { axis: [1, 0, 0], angle: n[1] >= 0 ? 0 : 180 };
  }
  return {
    axis: [n[2] / sinA, 0, -n[0] / sinA],
    angle: (Math.atan2(sinA, n[1]) * 180) / Math.PI,
  };
}

/** Mol* `type.params.clip` payload for the given settings and camera frame. */
export function buildClipPlaneParam(
  settings: ClippingSettings,
  camera: CameraFrameLike,
): ClipPlaneParam {
  const objects: ClipPlaneObject[] = [];
  const nearActive = clippingNearActive(settings);
  const farActive = clippingFarActive(settings);
  if (!nearActive && !farActive) return { variant: 'pixel', objects };

  const tgt = toVec3(camera.target, [0, 0, 0]);
  const pos = toVec3(camera.position, [tgt[0], tgt[1], tgt[2] + 10]);
  const fwd = cameraViewForward(pos, tgt);
  const rotation = clipPlaneRotation(fwd);
  if (nearActive) {
    objects.push({
      type: 'plane',
      invert: true,
      position: [tgt[0] - fwd[0] * settings.near, tgt[1] - fwd[1] * settings.near, tgt[2] - fwd[2] * settings.near],
      rotation,
      scale: [1, 1, 1],
      transform: [...IDENTITY_MAT4],
    });
  }
  if (farActive) {
    objects.push({
      type: 'plane',
      invert: false,
      position: [tgt[0] + fwd[0] * settings.far, tgt[1] + fwd[1] * settings.far, tgt[2] + fwd[2] * settings.far],
      rotation: clipPlaneRotation(fwd),
      scale: [1, 1, 1],
      transform: [...IDENTITY_MAT4],
    });
  }
  return { variant: 'pixel', objects };
}

/** Signed axial offset `dot(f, p - target)` along view forward relative to target. */
export function clipAxialOffset(p: ArrayLike<number>, camera: CameraFrameLike): number {
  const tgt = toVec3(camera.target, [0, 0, 0]);
  const pos = toVec3(camera.position, [tgt[0], tgt[1], tgt[2] + 10]);
  const f = cameraViewForward(pos, tgt);
  return f[0] * (Number(p[0]) - tgt[0]) + f[1] * (Number(p[1]) - tgt[1]) + f[2] * (Number(p[2]) - tgt[2]);
}

/**
 * Exact pure equivalent of Mol*'s `clipTest` keep predicate for MolStudio's
 * two plane objects (`s = dot(f, p - target)`; kept iff near inactive or
 * `s >= -near`, AND far inactive or `s < far`). Points off-plane laterally are
 * unrestricted because planes are infinite.
 */
export function isPointKeptByClipping(
  point: ArrayLike<number>,
  settings: ClippingSettings,
  camera: CameraFrameLike,
): boolean {
  const nearActive = clippingNearActive(settings);
  const farActive = clippingFarActive(settings);
  if (!nearActive && !farActive) return true;
  const s = clipAxialOffset(point, camera);
  if (nearActive && s < -settings.near) return false;
  if (farActive && s >= settings.far) return false;
  return true;
}

const IDENTITY_MAT4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as const;

// ---------------------------------------------------------------------------
// Clipping batch / performance counter contracts (engine -> session / tests).
// ---------------------------------------------------------------------------

export interface ClippingPerfSummary {
  count: number;
  mean: number;
  p95: number;
  max: number;
}

export interface ClippingPerfCounters {
  /** Mol* `b.commit()` calls executed for clipping batches. */
  clipBatchCommits: number;
  /** Batch commits that rejected or threw (signatures left unchanged). */
  clipCommitFailures: number;
  /** Batch commits touching at least one visible normal representation. */
  normalRepCommits: number;
  /** Batch commits touching at least one visible dedicated surface-coloring rep. */
  dedicatedSurfaceCommits: number;
  /** Total normal representation node updates included in batches. */
  normalRepNodeUpdates: number;
  /** Total dedicated surface-coloring node updates included in batches. */
  dedicatedSurfaceNodeUpdates: number;
  /**
   * Representation nodes whose geometry version (`repr.geometryVersion`) or
   * render-object mesh values identity changed during clip batch commits.
   */
  geometryRebuilds: number;
  /** Wall duration (ms) of each clip batch commit execution, oldest first (ring-capped). */
  frameDurationsMs: number[];
  /** Start-to-start interval (ms) between consecutive clip batch executions. */
  frameIntervalsMs: number[];
  /** Summary of `frameDurationsMs` (`count`, `mean`, `p95`, `max`). */
  summary: ClippingPerfSummary;
  /** Summary of `frameIntervalsMs`. */
  intervalSummary: ClippingPerfSummary;
}

export interface ClippingCommitOutcome {
  ok: boolean;
  /** Number of representation cells included in the last executed batch. */
  updated: number;
  /** True when the result came from a batch commit (vs nothing to update). */
  committed: boolean;
  cancelled?: boolean;
}

export function summarizeClippingDurations(values: readonly number[]): ClippingPerfSummary {
  if (values.length === 0) return { count: 0, mean: 0, p95: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  let sum = 0;
  for (const v of values) sum += v;
  const p95Index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return {
    count: values.length,
    mean: sum / values.length,
    p95: sorted[p95Index]!,
    max: sorted[sorted.length - 1]!,
  };
}
