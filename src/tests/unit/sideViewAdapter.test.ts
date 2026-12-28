import { describe, expect, it } from 'vitest';
import { makeAdapterFixture, setScene } from './adapter-harness';

describe('MolstarAdapter live camera bridge for Side View', () => {
  it('returns a plain camera snapshot enriched with Mol* near/far distances and scene bounds', () => {
    const { adapter, canvas3d, camera } = makeAdapterFixture();
    setScene(canvas3d, [{ center: [1, 2, 3], radius: 12 }]);
    (camera as any).near = 64;
    (camera as any).far = 180;

    const live = adapter.getLiveCameraState();
    expect(live).not.toBeNull();
    expect(live?.position).toEqual([0, 0, 10]);
    expect(live?.target).toEqual([0, 0, 0]);
    expect(live?.near).toBe(64);
    expect(live?.far).toBe(180);
    expect(live?.viewportAspect).toBeCloseTo(800 / 600, 10);
    expect(live?.sceneRadius).toBeGreaterThan(0);
    // Snapshot copies must not alias the live Mol* position array.
    (live!.position as number[])[0] = 999;
    expect(camera.state.position[0]).toBe(0);
  });

  it('applies patches via camera.setState(patch, 0) without queueing camera transitions or unknown keys', () => {
    const { adapter, camera } = makeAdapterFixture();
    adapter.setLiveCameraState({
      position: [3, 4, 50],
      near: 123, // hardware near/far numbers are read-only, not Camera.Snapshot fields
      far: 456,
      fov: 0.9,
    });
    expect(camera.setCalls).toHaveLength(1);
    expect(camera.setCalls[0].durationMs).toBe(0);
    expect(camera.setCalls[0].snapshot).toEqual({ position: [3, 4, 50], fov: 0.9 });
    expect((adapter as any).pendingCamera).toBeUndefined();
    expect(camera.state.position).toEqual([3, 4, 50]);
  });
});
