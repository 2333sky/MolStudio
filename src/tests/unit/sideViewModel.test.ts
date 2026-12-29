import { describe, expect, it } from 'vitest';
import { CLIP_LIMITS } from '@/domain/clipping';
import { getRailExtension, hasRailExtension } from '@/app/railExtensions';
import {
  cameraOrbitAngles,
  cameraPositionFromEyeDrag,
  cameraPositionFromOrbit,
  clippingFromPlaneDrag,
  cross,
  dot,
  frustumCrossSectionVertices,
  frustumHalfExtentAt,
  lengthOf,
  orbitCameraByDelta,
  projectCameraToSideView,
  type SideViewCameraState,
} from '@/graphics/sideView/cameraModel';
import { registerSideViewRailExtension } from '@/graphics/sideView/register';

function baseCamera(overrides: Partial<SideViewCameraState> = {}): SideViewCameraState {
  return {
    position: [0, 0, 100],
    target: [0, 0, 0],
    up: [0, 1, 0],
    fov: Math.PI / 2, // Mol* fov is radians: π/2 = 90° full vertical angle
    mode: 'perspective',
    radius: 20,
    radiusMax: 40,
    clipFar: true,
    minNear: 5,
    minFar: 0,
    ...overrides,
  };
}

function dot3(a: readonly number[], b: readonly number[]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

describe('Side View camera model', () => {
  it('computes a right-handed orthonormal forward/up/right basis and orthogonalizes up', () => {
    // Eye on +Z looking toward origin: forward=(0,0,-1), up=(0,1,0), right=(+1,0,0).
    const p = projectCameraToSideView(baseCamera({ up: [0.2, 1, 0.3] }), {
      enabled: false, mode: 'slab', near: 5, far: 15,
    });
    expect(p.forward[0]).toBeCloseTo(0, 10);
    expect(p.forward[1]).toBeCloseTo(0, 10);
    expect(p.forward[2]).toBeCloseTo(-1, 10);
    expect(lengthOf(p.forward)).toBeCloseTo(1, 12);
    expect(lengthOf(p.up)).toBeCloseTo(1, 12);
    expect(lengthOf(p.right)).toBeCloseTo(1, 12);
    expect(dot(p.forward, p.up)).toBeCloseTo(0, 12);
    expect(dot(p.forward, p.right)).toBeCloseTo(0, 12);
    expect(dot(p.up, p.right)).toBeCloseTo(0, 12);
    // Handedness lock: cross(forward, up) === right, cross(up, right) === forward,
    // and cross(right, up) === -forward (right/up/backward is right-handed).
    const expectedRight = cross(p.forward, p.up);
    expect(p.right[0]).toBeCloseTo(expectedRight[0], 10);
    expect(p.right[1]).toBeCloseTo(expectedRight[1], 10);
    expect(p.right[2]).toBeCloseTo(expectedRight[2], 10);
    const aligned = projectCameraToSideView(baseCamera(), { enabled: false, mode: 'slab', near: 5, far: 15 });
    expect(aligned.right[0]).toBeCloseTo(1, 10);
    expect(aligned.right[1]).toBeCloseTo(0, 10);
    expect(aligned.right[2]).toBeCloseTo(0, 10);
    expect(dot3(cross(p.up, p.right), p.forward)).toBeCloseTo(1, 10);
    expect(dot3(cross(p.right, p.up), p.forward)).toBeCloseTo(-1, 10);

    // Eye on +X looking toward origin: forward=(-1,0,0), up=(0,1,0), right=cross(forward,up)=(0,0,-1).
    const fromX = projectCameraToSideView(baseCamera({ position: [50, 0, 0] }), {
      enabled: false, mode: 'slab', near: 5, far: 15,
    });
    expect(fromX.forward).toEqual([-1, 0, 0]);
    expect(fromX.right[0]).toBeCloseTo(0, 12);
    expect(fromX.right[1]).toBeCloseTo(0, 12);
    expect(fromX.right[2]).toBeCloseTo(-1, 12);
  });

  it('falls back to a stable perpendicular up when input up is parallel to forward', () => {
    const p = projectCameraToSideView(baseCamera({ position: [0, 100, 0], up: [0, 1, 0] }), {
      enabled: false, mode: 'slab', near: 5, far: 15,
    });
    expect(lengthOf(p.up)).toBeCloseTo(1, 10);
    expect(dot(p.up, p.forward)).toBeCloseTo(0, 10);
    expect(Number.isFinite(p.halfHeightAtTarget)).toBe(true);
  });

  it('treats Mol* fov as a full angle in RADIANS and derives target half-height from tan(fov/2)', () => {
    const p = projectCameraToSideView(baseCamera({ fov: Math.PI / 2 }), {
      enabled: false, mode: 'slab', near: 5, far: 15,
    });
    expect(p.fovRadians).toBeCloseTo(Math.PI / 2, 12);
    expect(p.fovDegrees).toBeCloseTo(90, 10);
    expect(p.halfFovDegrees).toBeCloseTo(45, 10);
    expect(p.tanHalfFov).toBeCloseTo(1, 12);
    expect(p.halfHeightAtTarget).toBeCloseTo(100, 10);
    expect(p.distance).toBeCloseTo(100, 12);

    const defaultFov = projectCameraToSideView(baseCamera({ fov: undefined }), {
      enabled: false, mode: 'slab', near: 5, far: 15,
    });
    expect(defaultFov.fovDegrees).toBeCloseTo(45, 10); // Mol* default Math.PI/4
    expect(defaultFov.halfHeightAtTarget).toBeCloseTo(100 * Math.tan(Math.PI / 8), 10);
  });

  it('locks MolStudio near/far slab sign conventions around the target and axial positions from the eye', () => {
    // Position (0,0,100) -> target (0,0,0): distance = 100.
    // near = 4 Å toward eye from target -> axial s = 100 - 4 = 96, offset along forward = -4.
    // far = 12 Å away from eye past target -> axial s = 100 + 12 = 112, offset along forward = +12.
    const slab = projectCameraToSideView(baseCamera(), { enabled: true, mode: 'slab', near: 4, far: 12 });
    expect(slab.nearAxialOffset).toBe(-4);
    expect(slab.farAxialOffset).toBe(12);
    expect(slab.nearDistanceFromEye).toBe(96);
    expect(slab.farDistanceFromEye).toBe(112);
    expect(slab.nearActive).toBe(true);
    expect(slab.farActive).toBe(true);
    expect(slab.slabThickness).toBe(8);

    const nearOnly = projectCameraToSideView(baseCamera(), { enabled: true, mode: 'near', near: 4, far: 12 });
    expect(nearOnly.nearActive).toBe(true);
    expect(nearOnly.farActive).toBe(false);
    expect(nearOnly.drawnNearDistanceFromEye).toBe(96);
    expect(nearOnly.drawnFarDistanceFromEye).toBe(nearOnly.molstarFarDistance);

    const farOnly = projectCameraToSideView(baseCamera(), { enabled: true, mode: 'far', near: 4, far: 12 });
    expect(farOnly.nearActive).toBe(false);
    expect(farOnly.farActive).toBe(true);
    expect(farOnly.drawnFarDistanceFromEye).toBe(112);

    const off = projectCameraToSideView(baseCamera(), { enabled: false, mode: 'slab', near: 4, far: 12 });
    expect(off.nearActive).toBe(false);
    expect(off.farActive).toBe(false);
  });

  it('derives Mol* camera-space near/far distances from radius/radiusMax when exact camera.near/far are absent', () => {
    const p = projectCameraToSideView(
      baseCamera({ radius: 30, radiusMax: 50, clipFar: true, minNear: 5 }),
      { enabled: false, mode: 'slab', near: 5, far: 15 },
    );
    // updateClip: near = max(min(radiusMax, minNear), d - radius) = max(5, 70) = 70
    // far = max(minNear, d + (clipFar ? radius : radiusMax)) = max(5, 130) = 130
    expect(p.molstarNearDistance).toBeCloseTo(70, 10);
    expect(p.molstarFarDistance).toBeCloseTo(130, 10);

    const exact = projectCameraToSideView(
      baseCamera({ near: 72.25, far: 141.5, radius: 30, radiusMax: 50 }),
      { enabled: false, mode: 'slab', near: 5, far: 15 },
    );
    expect(exact.molstarNearDistance).toBe(72.25);
    expect(exact.molstarFarDistance).toBe(141.5);
  });

  it('draws converging perspective bounds and parallel non-converging orthographic bounds', () => {
    const persp = projectCameraToSideView(baseCamera({ fov: Math.PI / 2, mode: 'perspective' }), {
      enabled: true, mode: 'slab', near: 10, far: 20,
    });
    expect(frustumHalfExtentAt(persp, 50)).toBeCloseTo(50, 10);
    expect(frustumHalfExtentAt(persp, 150)).toBeCloseTo(150, 10);
    const pv = frustumCrossSectionVertices(persp, 0, 100);
    expect(pv).toHaveLength(3);
    expect(pv[0]).toEqual({ depth: 0, vertical: 0 }); // apex at eye

    const ortho = projectCameraToSideView(baseCamera({ fov: Math.PI / 2, mode: 'orthographic' }), {
      enabled: true, mode: 'slab', near: 10, far: 20,
    });
    // Parallel bounds: constant world half-extent d*tan(fov/2) = 100 at every depth.
    expect(frustumHalfExtentAt(ortho, 5)).toBeCloseTo(100, 10);
    expect(frustumHalfExtentAt(ortho, 100)).toBeCloseTo(100, 10);
    expect(frustumHalfExtentAt(ortho, 500)).toBeCloseTo(100, 10);
    const ov = frustumCrossSectionVertices(ortho, 0, 200);
    expect(ov).toHaveLength(4);
    expect(ov[0].vertical).toBe(ov[1].vertical);
    expect(ov[2].vertical).toBe(ov[3].vertical);
    expect(ov[1].depth).toBe(ov[2].depth); // right edge parallel to left edge too
  });

  it('projects scene envelope offsets along forward and up relative to the target', () => {
    const p = projectCameraToSideView(
      baseCamera({ sceneCenter: [0, 0, 0], sceneRadius: 30 }),
      { enabled: false, mode: 'slab', near: 5, far: 15 },
      { center: [0, 10, -20], radius: 12 }, // 20 Å past target along -Z, 10 Å up
    );
    expect(p.envelope.centerDistanceFromEye).toBeCloseTo(120, 10);
    expect(p.envelope.offsetUp).toBeCloseTo(10, 10);
    expect(p.envelope.halfDepth).toBe(12);
    expect(p.envelope.halfHeight).toBe(12);
  });

  it('converts orbit angles to positions preserving distance, and inverse angle helpers round-trip', () => {
    const start = baseCamera({ position: [10, 5, 95], target: [10, 5, -5] });
    const initial = cameraOrbitAngles(start);
    expect(initial.distance).toBeCloseTo(100, 10);

    const rotated = orbitCameraByDelta(start, 30, 20);
    const after = cameraOrbitAngles({ position: rotated, target: start.target });
    expect(after.distance).toBeCloseTo(100, 8);
    expect(after.azimuthDegrees - initial.azimuthDegrees).toBeCloseTo(30, 8);
    expect(after.elevationDegrees - initial.elevationDegrees).toBeCloseTo(20, 8);

    // Azimuth 90° puts eye on +X relative to target; elevation 0 keeps height.
    const east = cameraPositionFromOrbit(baseCamera(), { azimuthDegrees: 90, elevationDegrees: 0 });
    expect(east[0]).toBeCloseTo(100, 8);
    expect(east[1]).toBeCloseTo(0, 8);
    expect(east[2]).toBeCloseTo(0, 8);

    // Elevation is clamped away from the pole singularity.
    const top = cameraPositionFromOrbit(baseCamera(), { elevationDegrees: 180 });
    const topAngles = cameraOrbitAngles({ position: top, target: [0, 0, 0] });
    expect(topAngles.elevationDegrees).toBeCloseTo(89.5, 6);
  });

  it('maps axial handle drags to independent clipping planes with locked signs, activation and CLIP_LIMITS', () => {
    const slab = { enabled: true, mode: 'slab' as const, near: 10, far: 20 };
    // Drag near line +4 Å along forward (deeper into scene, rightwards in SVG): near decreases by 4.
    expect(clippingFromPlaneDrag(slab, 'near', 4)).toEqual({
      enabled: true, mode: 'slab', near: 6, far: 20, nearActive: true, farActive: true,
    });
    // Drag near line -5 Å along forward (toward eye, leftwards): near increases by 5.
    expect(clippingFromPlaneDrag(slab, 'near', -5).near).toBe(15);
    // Drag far line +6 Å along forward: far increases by 6.
    expect(clippingFromPlaneDrag(slab, 'far', 6).far).toBe(26);
    // Each plane moves independently within CLIP_LIMITS — neither plane pushes the other.
    expect(clippingFromPlaneDrag(slab, 'far', -12).far).toBe(8);
    expect(clippingFromPlaneDrag(slab, 'far', -5).far).toBe(15);
    const crossedFar = clippingFromPlaneDrag(slab, 'far', -25);
    expect(crossedFar).toEqual({
      enabled: true, mode: 'slab', near: 10, far: 0, nearActive: true, farActive: true,
    });
    expect(crossedFar.near).toBe(10);
    expect(clippingFromPlaneDrag(slab, 'far', -50).far).toBe(CLIP_LIMITS.minFar);

    const minNear = clippingFromPlaneDrag(slab, 'near', 50);
    expect(minNear.near).toBe(CLIP_LIMITS.minNear);
    expect(minNear.far).toBe(20);

    const wideNear = clippingFromPlaneDrag(slab, 'near', -25);
    expect(wideNear.near).toBe(35);
    expect(wideNear.far).toBe(20);
    expect(wideNear.enabled).toBe(true);
    expect(wideNear.mode).toBe('slab');

    // Dragging an inactive plane activates only that plane and keeps the other plane's state.
    const off = { enabled: false, mode: 'slab' as const, near: 5, far: 15 };
    expect(clippingFromPlaneDrag(off, 'far', 3)).toEqual({
      enabled: true, mode: 'far', near: 5, far: 18, nearActive: false, farActive: true,
    });
  });

  it('translates the eye along forward for eye drags without rotating or moving the target', () => {
    const cam = { position: [0, 0, 100] as const, target: [1, 2, 0] as const };
    // Orthogonal forward for a clean axis-aligned case.
    const axis = { position: [0, 0, 100] as const, target: [0, 0, 0] as const };
    expect(cameraPositionFromEyeDrag(axis, 2)).toEqual([0, 0, 98]);
    expect(cameraPositionFromEyeDrag(axis, -5)).toEqual([0, 0, 105]);
    // Distance clamp keeps the eye at least 1 Å from the target.
    expect(cameraPositionFromEyeDrag(axis, 500)).toEqual([0, 0, 1]);

    const shifted = cameraPositionFromEyeDrag({ position: cam.position, target: cam.target }, 4);
    // |target - eye| shrinks by exactly 4 along the unchanged forward direction.
    const d0 = Math.hypot(cam.position[0] - cam.target[0], cam.position[1] - cam.target[1], cam.position[2] - cam.target[2]);
    const d1 = Math.hypot(shifted[0] - cam.target[0], shifted[1] - cam.target[1], shifted[2] - cam.target[2]);
    expect(d1).toBeCloseTo(d0 - 4, 10);
  });

  it('registers the Side View rail extension in the view group with an SVG-only panel', () => {
    const dispose = registerSideViewRailExtension();
    try {
      expect(hasRailExtension('side-view')).toBe(true);
      const ext = getRailExtension('side-view');
      expect(ext?.label).toBe('Side View');
      expect(ext?.group).toBe('view');
      expect(typeof ext?.panel).toBe('object'); // lazy RailPanel component
      dispose();
      expect(hasRailExtension('side-view')).toBe(false);
    } finally {
      dispose();
    }
  });
});
