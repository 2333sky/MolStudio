/**
 * Pure Side View camera / frustum / clipping projection model.
 *
 * Mol* conventions verified against molstar/lib/mol-canvas3d/camera.js (5.14):
 * - `Camera.Snapshot.fov` is in RADIANS and is the FULL vertical field of view
 *   (default `Math.PI / 4`; perspective projection uses `tan(0.5 * fov)`).
 * - Mol* `camera.near` and `camera.far` are distances from the eye along the
 *   viewing axis, derived in `updateClip` as `cameraDistance - radius` and
 *   `cameraDistance + (clipFar ? radius : radiusMax)` (clamped by minNear/minFar).
 * - MolStudio view clipping (`src/domain/clipping.ts` + `applyCameraProjection`)
 *   expresses `near` and `far` in angstrom AROUND the camera target: `near` is
 *   the half-depth toward the eye and `far` is the half-depth away from it.
 *   With enabled slab `near`/`far`, the axial positions measured from the eye
 *   along `forward` are therefore `distance - near` and `distance + far`, and
 *   the signed offsets along `forward` relative to the target are `-near` and
 *   `+far`.
 * - In orthographic mode Mol* computes zoom from `2 * tan(fov/2) * distance`,
 *   so the parallel projection vertical half-extent in world units is
 *   `distance * tan(fov/2)` — independent of depth along the viewing axis.
 *
 * No React, DOM or Mol* runtime imports belong in this module.
 */
import {
  CLIP_LIMITS,
  clippingFarActive,
  clippingNearActive,
  normalizeClipping,
} from '@/domain/clipping';
import type { CameraProjectionMode, ClippingSettings } from '@/domain/types';

export type Vec3Tuple = [number, number, number];
export type Vec3Like = ArrayLike<number>;

export interface SideViewCameraState {
  position: Vec3Like;
  target: Vec3Like;
  up?: Vec3Like;
  /** Full vertical field of view in RADIANS (Mol* Camera.Snapshot convention). */
  fov?: number;
  mode?: CameraProjectionMode;
  radius?: number;
  radiusMax?: number;
  clipFar?: boolean;
  minNear?: number;
  minFar?: number;
  /** Exact Mol* camera.near distance from the eye, when available. */
  near?: number;
  /** Exact Mol* camera.far distance from the eye, when available. */
  far?: number;
  sceneCenter?: Vec3Like;
  sceneRadius?: number;
}

export interface SceneEnvelopeInput {
  center?: Vec3Like;
  radius?: number;
}

export interface SideViewProjection {
  mode: CameraProjectionMode;
  position: Vec3Tuple;
  target: Vec3Tuple;
  /** Unit vector from eye to target (viewing direction). */
  forward: Vec3Tuple;
  /** Unit vector orthogonal to forward, in the plane of input `up`. */
  up: Vec3Tuple;
  /** Screen-right unit vector `cross(forward, up)` (right-handed basis). */
  right: Vec3Tuple;
  /** Eye-to-target distance in angstrom. */
  distance: number;
  /** Full vertical FOV in radians (Mol* convention). */
  fovRadians: number;
  fovDegrees: number;
  halfFovDegrees: number;
  halfAngleRadians: number;
  tanHalfFov: number;
  /** Vertical half-height of the frustum at the target distance. */
  halfHeightAtTarget: number;
  /** Parallel projection vertical half-height (orthographic half-extent). */
  orthoHalfHeight: number;
  /** Domain clipping half-depths around target in angstrom. */
  nearOffset: number;
  farOffset: number;
  /** Signed offsets along `forward` relative to target (`-near`, `+far`). */
  nearAxialOffset: number;
  farAxialOffset: number;
  /** Domain clipping plane distances measured from the eye along forward. */
  nearDistanceFromEye: number;
  farDistanceFromEye: number;
  nearActive: boolean;
  farActive: boolean;
  /** Slab thickness between domain near and far planes. */
  slabThickness: number;
  /** Effective Mol* near plane distance from eye (`camera.near`). */
  molstarNearDistance: number;
  /** Effective Mol* far plane distance from eye (`camera.far`). */
  molstarFarDistance: number;
  /** Near line position to draw from eye: domain slab position when near is active, else Mol* near. */
  drawnNearDistanceFromEye: number;
  /** Far line position to draw from eye: domain slab position when far is active, else Mol* far. */
  drawnFarDistanceFromEye: number;
  envelope: {
    centerDistanceFromEye: number;
    halfDepth: number;
    halfHeight: number;
    /** Perpendicular offset of scene centre along camera `up` from target height. */
    offsetUp: number;
  };
  /** Spherical orbit angles of eye position around target (world +Y elevation). */
  azimuthDegrees: number;
  elevationDegrees: number;
}

const DEG = 180 / Math.PI;
const RAD = Math.PI / 180;

function tuple(v: Vec3Like): Vec3Tuple {
  return [Number(v[0]), Number(v[1]), Number(v[2])];
}

function sub(a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

export function dot(a: Vec3Tuple, b: Vec3Tuple): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function cross(a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

export function lengthOf(a: Vec3Tuple): number {
  return Math.hypot(a[0], a[1], a[2]);
}

export function normalize(a: Vec3Tuple, fallback: Vec3Tuple = [0, 0, -1]): Vec3Tuple {
  const len = lengthOf(a);
  if (!Number.isFinite(len) || len < 1e-9) return [...fallback] as Vec3Tuple;
  return [a[0] / len, a[1] / len, a[2] / len];
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function normalizeAngleDegrees(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  let out = ((deg + 180) % 360 + 360) % 360 - 180;
  if (out === -180 && deg > 0) out = 180;
  return out;
}

/**
 * Project a Mol* camera state + MolStudio clipping settings into a side-elevation
 * cross-section model (eye at axial distance 0, target at axial `distance`).
 */
export function projectCameraToSideView(
  camera: SideViewCameraState,
  clippingInput: ClippingSettings,
  sceneBounds?: SceneEnvelopeInput,
): SideViewProjection {
  const position = tuple(camera.position);
  const target = tuple(camera.target);
  const rawForward = sub(target, position);
  const rawDistance = lengthOf(rawForward);
  const forward = normalize(rawForward, [0, 0, -1]);

  const inputUp: Vec3Tuple = camera.up
    ? tuple(camera.up)
    : [0, 1, 0];
  // Gram-Schmidt orthogonalization of up against forward.
  const along = dot(inputUp, forward);
  let upCandidate: Vec3Tuple = [
    inputUp[0] - forward[0] * along,
    inputUp[1] - forward[1] * along,
    inputUp[2] - forward[2] * along,
  ];
  if (lengthOf(upCandidate) < 1e-6) {
    // Pick the world axis least parallel to forward as a stable fallback.
    const ax = Math.abs(forward[0]);
    const ay = Math.abs(forward[1]);
    const az = Math.abs(forward[2]);
    const seed: Vec3Tuple = ax <= ay && ax <= az ? [1, 0, 0] : ay <= az ? [0, 1, 0] : [0, 0, 1];
    const sAlong = dot(seed, forward);
    upCandidate = [
      seed[0] - forward[0] * sAlong,
      seed[1] - forward[1] * sAlong,
      seed[2] - forward[2] * sAlong,
    ];
  }
  const up = normalize(upCandidate, [0, 1, 0]);
  // Right-handed camera basis: with eye on +Z looking toward origin, forward
  // is (0,0,-1), up is (0,1,0) and right = cross(forward, up) = (1,0,0).
  const right = normalize(cross(forward, up), [1, 0, 0]);

  const mode: CameraProjectionMode = camera.mode === 'orthographic' ? 'orthographic' : 'perspective';
  const fovRadians = clamp(finiteOr(camera.fov, Math.PI / 4), 1e-4, Math.PI * 0.98);
  const fovDegrees = fovRadians * DEG;
  const halfAngleRadians = fovRadians / 2;
  const tanHalfFov = Math.tan(halfAngleRadians);
  const safeDistance = Math.max(rawDistance, 0.1);
  const halfHeightAtTarget = safeDistance * tanHalfFov;
  // Mol* orthographic zoom derives from the same target-distance height.
  const orthoHalfHeight = halfHeightAtTarget;

  const clipping = normalizeClipping(clippingInput);
  const nearActive = clippingNearActive(clipping);
  const farActive = clippingFarActive(clipping);
  const nearAxialOffset = -clipping.near;
  const farAxialOffset = clipping.far;
  const nearDistanceFromEye = rawDistance - clipping.near;
  const farDistanceFromEye = rawDistance + clipping.far;

  // Reproduce Mol* updateClip() when exact camera.near/far are not provided:
  // near = max(min(radiusMax, minNear), d - radius), far = max(minNear, d + (clipFar ? radius : radiusMax)).
  const radius = Math.max(0.01, finiteOr(camera.radius, halfHeightAtTarget));
  const radiusMax = Math.max(0.01, finiteOr(camera.radiusMax, radius));
  const minNear = Math.max(0, finiteOr(camera.minNear, 0.1));
  const minFar = Math.max(0, finiteOr(camera.minFar, 0));
  const clipFar = camera.clipFar !== false;
  const molstarNearDerived = Math.max(Math.min(radiusMax, minNear), rawDistance - radius);
  const molstarFarDerived = Math.max(minNear, rawDistance + (clipFar ? radius : radiusMax));
  const molstarNearDistance = Math.max(0.01, finiteOr(camera.near, molstarNearDerived));
  const molstarFarDistance = Math.max(molstarNearDistance + 1e-3, finiteOr(camera.far, molstarFarDerived));

  const drawnNearDistanceFromEye = nearActive ? nearDistanceFromEye : molstarNearDistance;
  const drawnFarDistanceFromEye = farActive ? farDistanceFromEye : molstarFarDistance;

  const rawSceneCenter = sceneBounds?.center ?? camera.sceneCenter;
  const rawSceneRadius = finiteOr(sceneBounds?.radius, finiteOr(camera.sceneRadius, NaN));
  const defaultRadius = Math.max(1, finiteOr(camera.radius, halfHeightAtTarget));
  const sceneRadius = Number.isFinite(rawSceneRadius) && rawSceneRadius > 0 ? rawSceneRadius : defaultRadius;
  let envelopeCenterDistance = rawDistance;
  let envelopeOffsetUp = 0;
  if (rawSceneCenter) {
    const rel = sub(tuple(rawSceneCenter), target);
    envelopeCenterDistance = rawDistance + dot(rel, forward);
    envelopeOffsetUp = dot(rel, up);
  }

  const orbit = cameraOrbitAngles({ position, target });

  return {
    mode,
    position,
    target,
    forward,
    up,
    right,
    distance: rawDistance,
    fovRadians,
    fovDegrees,
    halfFovDegrees: fovDegrees / 2,
    halfAngleRadians,
    tanHalfFov,
    halfHeightAtTarget,
    orthoHalfHeight,
    nearOffset: clipping.near,
    farOffset: clipping.far,
    nearAxialOffset,
    farAxialOffset,
    nearDistanceFromEye,
    farDistanceFromEye,
    nearActive,
    farActive,
    slabThickness: Math.max(0, clipping.far - clipping.near),
    molstarNearDistance,
    molstarFarDistance,
    drawnNearDistanceFromEye,
    drawnFarDistanceFromEye,
    envelope: {
      centerDistanceFromEye: envelopeCenterDistance,
      halfDepth: sceneRadius,
      halfHeight: sceneRadius,
      offsetUp: envelopeOffsetUp,
    },
    azimuthDegrees: orbit.azimuthDegrees,
    elevationDegrees: orbit.elevationDegrees,
  };
}

/**
 * Vertical half-extent of the frustum at an axial distance from the eye.
 * Perspective bounds converge linearly toward the eye; orthographic bounds
 * are parallel and constant along the viewing axis.
 */
export function frustumHalfExtentAt(
  projection: Pick<SideViewProjection, 'mode' | 'tanHalfFov' | 'orthoHalfHeight'>,
  distanceFromEye: number,
): number {
  if (projection.mode === 'orthographic') return projection.orthoHalfHeight;
  return Math.max(0, distanceFromEye) * projection.tanHalfFov;
}

export interface CameraOrbitAngles {
  azimuthDegrees: number;
  elevationDegrees: number;
  distance: number;
}

/**
 * Spherical orbit angles of `position - target`:
 * azimuth 0 points along +Z (Mol* default camera position (0,0,100)), positive
 * azimuth moves the eye toward +X; positive elevation moves the eye toward +Y.
 */
export function cameraOrbitAngles(camera: Pick<SideViewCameraState, 'position' | 'target'>): CameraOrbitAngles {
  const dx = Number(camera.position[0]) - Number(camera.target[0]);
  const dy = Number(camera.position[1]) - Number(camera.target[1]);
  const dz = Number(camera.position[2]) - Number(camera.target[2]);
  const distance = Math.hypot(dx, dy, dz);
  if (!(distance > 1e-6)) return { azimuthDegrees: 0, elevationDegrees: 0, distance: 0 };
  return {
    azimuthDegrees: Math.atan2(dx, dz) * DEG,
    elevationDegrees: Math.asin(clamp(dy / distance, -1, 1)) * DEG,
    distance,
  };
}

export interface OrbitTargetInput {
  azimuthDegrees?: number;
  elevationDegrees?: number;
  distance?: number;
}

export const ORBIT_LIMITS = {
  minElevation: -89.5,
  maxElevation: 89.5,
  minDistance: 0.5,
  maxDistance: 100_000,
} as const;

/**
 * Pure inverse for orbit controls: computes the camera position for target
 * orbit angles while preserving target and (by default) current distance.
 */
export function cameraPositionFromOrbit(
  camera: Pick<SideViewCameraState, 'position' | 'target'>,
  next: OrbitTargetInput,
): Vec3Tuple {
  const current = cameraOrbitAngles(camera);
  const azDeg = finiteOr(next.azimuthDegrees, current.azimuthDegrees);
  const elDeg = clamp(
    finiteOr(next.elevationDegrees, current.elevationDegrees),
    ORBIT_LIMITS.minElevation,
    ORBIT_LIMITS.maxElevation,
  );
  const dist = clamp(
    finiteOr(next.distance, current.distance),
    Math.max(ORBIT_LIMITS.minDistance, 0.01),
    ORBIT_LIMITS.maxDistance,
  );
  const az = azDeg * RAD;
  const el = elDeg * RAD;
  const target = tuple(camera.target);
  return [
    target[0] + dist * Math.cos(el) * Math.sin(az),
    target[1] + dist * Math.sin(el),
    target[2] + dist * Math.cos(el) * Math.cos(az),
  ];
}

export function orbitCameraByDelta(
  camera: Pick<SideViewCameraState, 'position' | 'target'>,
  deltaAzimuthDegrees: number,
  deltaElevationDegrees: number,
): Vec3Tuple {
  const current = cameraOrbitAngles(camera);
  return cameraPositionFromOrbit(camera, {
    azimuthDegrees: current.azimuthDegrees + finiteOr(deltaAzimuthDegrees, 0),
    elevationDegrees: current.elevationDegrees + finiteOr(deltaElevationDegrees, 0),
  });
}

/**
 * Pure inverse for clipping-plane handle drags (ChimeraX Side View semantics).
 * `axialDeltaAngstrom` is pointer movement projected onto `forward` (positive =
 * moving away from the eye, deeper into the scene):
 * - Near plane sits at axial `d - near`, so dragging it by `+delta` decreases `near`.
 * - Far plane sits at axial `d + far`, so dragging it by `+delta` increases `far`.
 * Each plane moves independently within CLIP_LIMITS (one plane never pushes the
 * other), dragging activates the dragged plane, and the other plane's activation
 * state is preserved.
 */
export function clippingFromPlaneDrag(
  clipping: ClippingSettings,
  plane: 'near' | 'far',
  axialDeltaAngstrom: number,
): ClippingSettings {
  const nearActive = clippingNearActive(clipping) || plane === 'near';
  const farActive = clippingFarActive(clipping) || plane === 'far';
  const delta = finiteOr(axialDeltaAngstrom, 0);
  const near =
    plane === 'near'
      ? clamp(clipping.near - delta, CLIP_LIMITS.minNear, CLIP_LIMITS.maxNear)
      : clipping.near;
  const far =
    plane === 'far'
      ? clamp(clipping.far + delta, CLIP_LIMITS.minFar, CLIP_LIMITS.maxFar)
      : clipping.far;
  return normalizeClipping({
    enabled: nearActive || farActive,
    mode: nearActive && farActive ? 'slab' : nearActive ? 'near' : 'far',
    near,
    far,
    nearActive,
    farActive,
  });
}

/**
 * Eye handle drag: translate the camera eye along `forward` by `axialDeltaAngstrom`
 * (positive = forward toward the target, negative = pull back) without rotating
 * the view. `target` and `up` stay fixed and `|target - newPosition| >= 1 Å`.
 */
export function cameraPositionFromEyeDrag(
  camera: Pick<SideViewCameraState, 'position' | 'target'>,
  axialDeltaAngstrom: number,
): Vec3Tuple {
  const target = tuple(camera.target);
  const position = tuple(camera.position);
  const forward = normalize(sub(target, position), [0, 0, -1]);
  const distance = Math.max(0.1, lengthOf(sub(target, position)));
  const nextDistance = clamp(distance - finiteOr(axialDeltaAngstrom, 0), 1, 100_000);
  const newDistanceDelta = distance - nextDistance;
  return [
    position[0] + forward[0] * newDistanceDelta,
    position[1] + forward[1] * newDistanceDelta,
    position[2] + forward[2] * newDistanceDelta,
  ];
}

export interface SideSilhouettePoint {
  /** Axial distance from the eye along forward (angstrom). */
  depth: number;
  /** Signed height along camera `up` relative to target (angstrom). */
  vertical: number;
  /** Signed offset along camera `right` (used only for culling/degenerate guards). */
  lateral: number;
}

/**
 * Project atom coordinates into the Side View `(depth, vertical)` cross-section,
 * culling atoms outside the active near/far clipping planes and behind the eye.
 */
export function projectAtomsToSideSilhouette(
  atoms: Iterable<{ x: number; y: number; z: number }>,
  projection: Pick<
    SideViewProjection,
    'target' | 'forward' | 'up' | 'right' | 'distance' | 'nearActive' | 'farActive' | 'nearOffset' | 'farOffset'
  >,
  maxPoints = 4000,
): SideSilhouettePoint[] {
  const out: SideSilhouettePoint[] = [];
  const target = projection.target;
  for (const atom of atoms) {
    const rel: Vec3Tuple = [
      atom.x - target[0],
      atom.y - target[1],
      atom.z - target[2],
    ];
    const axialOffset = dot(rel, projection.forward);
    if (projection.nearActive && axialOffset < -projection.nearOffset) continue;
    if (projection.farActive && axialOffset > projection.farOffset) continue;
    const depth = projection.distance + axialOffset;
    if (!(depth > 0)) continue;
    out.push({
      depth,
      vertical: dot(rel, projection.up),
      lateral: dot(rel, projection.right),
    });
    if (out.length >= maxPoints) break;
  }
  return out;
}

export { CLIP_LIMITS };

export interface CrossSectionPoint {
  /** Axial distance from the eye along forward (angstrom). */
  depth: number;
  /** Perpendicular height along camera up relative to the optical axis (angstrom). */
  vertical: number;
}

/**
 * Vertices (in camera cross-section world units) of the schematic projection
 * outline between axial depths `fromDepth` and `toDepth`:
 * - perspective: triangle converging to a point on the axis at `fromDepth`;
 * - orthographic: rectangle with parallel top/bottom bounds at ±orthoHalfHeight.
 */
export function frustumCrossSectionVertices(
  projection: Pick<SideViewProjection, 'mode' | 'tanHalfFov' | 'orthoHalfHeight'>,
  fromDepth: number,
  toDepth: number,
): CrossSectionPoint[] {
  const from = Math.max(0, fromDepth);
  const to = Math.max(from, toDepth);
  if (projection.mode === 'orthographic') {
    const h = projection.orthoHalfHeight;
    return [
      { depth: from, vertical: h },
      { depth: to, vertical: h },
      { depth: to, vertical: -h },
      { depth: from, vertical: -h },
    ];
  }
  const h = to * projection.tanHalfFov;
  return [
    { depth: from, vertical: 0 },
    { depth: to, vertical: h },
    { depth: to, vertical: -h },
  ];
}
