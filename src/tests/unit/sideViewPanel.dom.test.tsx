/** @vitest-environment jsdom */
import { useEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeClipping } from '@/domain/clipping';
import type { ClippingSettings } from '@/domain/types';
import { SideViewPanel } from '@/graphics/sideView/SideViewPanel';

const mocks = vi.hoisted(() => {
  const state = {
    clipping: { enabled: true, mode: 'slab', near: 6, far: 18 } as ClippingSettings,
    cameraMode: 'perspective',
    objects: [{ id: 'obj1', atoms: [{ x: 0, y: 0, z: 0 }, { x: 2, y: 1, z: 3 }] }],
  };
  const liveCamera: Record<string, unknown> = {
    position: [0, 0, 100],
    target: [0, 0, 0],
    up: [0, 1, 0],
    fov: Math.PI / 2,
    mode: 'perspective',
    radius: 15,
    radiusMax: 40,
    near: 85,
    far: 140,
  };
  const storeListeners = new Set<() => void>();
  const cameraListeners = new Set<() => void>();
  const notifyStore = () => {
    for (const cb of [...storeListeners]) cb();
  };
  const api = {
    getLiveCameraState: vi.fn(() => ({ ...liveCamera })),
    subscribeLiveCamera: vi.fn((cb: () => void) => {
      cameraListeners.add(cb);
      return () => {
        cameraListeners.delete(cb);
      };
    }),
    setLiveCameraState: vi.fn((patch: Record<string, unknown>) => {
      Object.assign(liveCamera, patch);
      for (const cb of [...cameraListeners]) cb();
    }),
    setClipping: vi.fn((settings: ClippingSettings) => {
      state.clipping = normalizeClipping(settings);
      notifyStore();
      return Promise.resolve();
    }),
    executeCommand: vi.fn((line: string) => {
      if (line === 'set orthoscopic, on') {
        state.cameraMode = 'orthographic';
        liveCamera.mode = 'orthographic';
      } else if (line === 'set orthoscopic, off') {
        state.cameraMode = 'perspective';
        liveCamera.mode = 'perspective';
      }
      for (const cb of [...cameraListeners]) cb();
      notifyStore();
      return Promise.resolve({ ok: true });
    }),
  };
  return { state, liveCamera, api, storeListeners, cameraListeners };
});

vi.mock('@/stores/studioStore', () => ({
  useStudio: (selector: (s: typeof mocks.state) => unknown) => {
    const [, bump] = useState(0);
    useEffect(() => {
      const cb = () => bump((n) => n + 1);
      mocks.storeListeners.add(cb);
      return () => {
        mocks.storeListeners.delete(cb);
      };
    }, []);
    return selector(mocks.state);
  },
  studioApi: mocks.api,
  session: {},
  activeRepKinds: [],
}));

function renderPanel() {
  return render(<SideViewPanel extension={{} as never} onClose={() => {}} />);
}

function mockSvgRect(svg: HTMLElement) {
  svg.getBoundingClientRect = () =>
    ({ x: 0, y: 0, left: 0, top: 0, width: 300, height: 196, right: 300, bottom: 196, toJSON() {} }) as DOMRect;
}

beforeEach(() => {
  mocks.state.clipping = normalizeClipping({ enabled: true, mode: 'slab', near: 6, far: 18, nearActive: true, farActive: true });
  mocks.state.cameraMode = 'perspective';
  Object.assign(mocks.liveCamera, {
    position: [0, 0, 100],
    target: [0, 0, 0],
    up: [0, 1, 0],
    fov: Math.PI / 2,
    mode: 'perspective',
    radius: 15,
    radiusMax: 40,
    near: 85,
    far: 140,
  });
  vi.clearAllMocks();
  mocks.cameraListeners.clear();
  mocks.storeListeners.clear();
  if (typeof SVGElement !== 'undefined' && !SVGElement.prototype.setPointerCapture) {
    SVGElement.prototype.setPointerCapture = () => {};
    SVGElement.prototype.releasePointerCapture = () => {};
  }
});

afterEach(() => {
  cleanup();
});

describe('SideViewPanel (ChimeraX-parity cross-section)', () => {
  it('renders an inline SVG cross-section (no canvas) with FOV, distance, slab offsets and active flags', () => {
    const { container } = renderPanel();
    expect(container.querySelector('canvas')).toBeNull();
    const svg = screen.getByTestId('side-view-svg');
    expect(svg.getAttribute('data-mode')).toBe('perspective');
    expect(Number(svg.getAttribute('data-fov-deg'))).toBeCloseTo(90, 3);
    expect(Number(svg.getAttribute('data-distance'))).toBeCloseTo(100, 3);
    expect(Number(svg.getAttribute('data-near'))).toBe(6);
    expect(Number(svg.getAttribute('data-far'))).toBe(18);
    expect(svg.getAttribute('data-near-active')).toBe('true');
    expect(svg.getAttribute('data-far-active')).toBe('true');
    expect(screen.getByTestId('side-view-fov-value').textContent).toBe('90.0°');
    expect(screen.getByTestId('side-view-distance-readout').textContent).toBe('100.0 Å');
    expect(screen.getByTestId('side-view-clipping-value').textContent).toContain('clip slab, 6, 18');
    expect(screen.getByTestId('side-view-near-plane').getAttribute('data-active')).toBe('true');
    expect(screen.getByTestId('side-view-far-plane').getAttribute('data-active')).toBe('true');
    // Slab plane lines sit at axial distances (d - near, d + far) from the eye, never confused with offsets.
    expect(Number(svg.getAttribute('data-near-x'))).toBeLessThan(Number(svg.getAttribute('data-far-x')));
  });

  it('uses independent near/far switches so inactive planes are not drawn as active clip lines', () => {
    renderPanel();
    const nearSwitch = screen.getByTestId('side-view-near-active');
    expect((nearSwitch as HTMLInputElement).checked).toBe(true);

    fireEvent.click(nearSwitch);
    expect(mocks.api.setClipping).toHaveBeenCalledTimes(1);
    expect(mocks.api.setClipping.mock.calls[0][0]).toEqual({
      enabled: true, mode: 'far', near: 6, far: 18, nearActive: false, farActive: true,
    });

    expect(screen.getByTestId('side-view-near-plane').getAttribute('data-active')).toBe('false');
    expect(screen.getByTestId('side-view-far-plane').getAttribute('data-active')).toBe('true');
    expect(screen.queryByTestId('side-view-near-handle')).toBeNull();
    expect(screen.getByTestId('side-view-far-handle')).toBeTruthy();
    expect(screen.getByTestId('side-view-clipping-value').textContent).toContain('clip far, 18');
    // Exactly one solid plane line remains (the far plane); near plane is inactive.
    expect(document.querySelectorAll('line.ms-sv-plane')).toHaveLength(1);

    fireEvent.click(screen.getByTestId('side-view-far-active'));
    expect(mocks.api.setClipping).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('side-view-near-plane').getAttribute('data-active')).toBe('false');
    expect(screen.getByTestId('side-view-far-plane').getAttribute('data-active')).toBe('false');
    expect(document.querySelectorAll('line.ms-sv-plane')).toHaveLength(0);
    expect(screen.getByTestId('side-view-clipping-value').textContent).toContain('clip off');
  });

  it('shows parallel orthographic bounds and perspective bounds from live camera mode', () => {
    renderPanel();
    expect(screen.getByTestId('side-view-frustum').getAttribute('data-projection')).toBe('perspective');
    expect(screen.getByTestId('side-view-frustum').getAttribute('points')!.trim().split(/\s+/)).toHaveLength(3);

    mocks.liveCamera.mode = 'orthographic';
    mocks.state.cameraMode = 'orthographic';
    act(() => {
      for (const cb of [...mocks.cameraListeners]) cb();
      for (const cb of [...mocks.storeListeners]) cb();
    });

    expect(screen.getByTestId('side-view-svg').getAttribute('data-mode')).toBe('orthographic');
    expect(screen.getByTestId('side-view-frustum').getAttribute('data-projection')).toBe('orthographic');
    expect(screen.getByTestId('side-view-projection-label').textContent).toBe('Orthographic');
    const points = screen.getByTestId('side-view-frustum').getAttribute('points')!.trim().split(/\s+/).map((pair) => pair.split(',').map(Number));
    expect(points).toHaveLength(4);
    expect(points[0][1]).toBeCloseTo(points[1][1], 1);
    expect(points[2][1]).toBeCloseTo(points[3][1], 1);
    expect(points[0][1]).not.toBeCloseTo(points[2][1], 1);
  });

  it('commits a numeric near-offset edit once through setClipping without double-commit on blur', async () => {
    renderPanel();
    const input = screen.getByTestId('side-view-near-input');
    fireEvent.change(input, { target: { value: '9.5' } });
    fireEvent.blur(input);
    await waitFor(() => expect(mocks.api.setClipping).toHaveBeenCalledTimes(1));
    expect(mocks.api.setClipping).toHaveBeenLastCalledWith({
      enabled: true, mode: 'slab', near: 9.5, far: 18, nearActive: true, farActive: true,
    });
    fireEvent.blur(input);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });
    expect(mocks.api.setClipping).toHaveBeenCalledTimes(1);
  });

  it('previews near-plane pointer drags locally and commits setClipping once on pointerup', async () => {
    renderPanel();
    const svg = screen.getByTestId('side-view-svg');
    mockSvgRect(svg);
    const nearHandle = screen.getByTestId('side-view-near-handle');
    const startX = Number(svg.getAttribute('data-near-x'));

    fireEvent.pointerDown(nearHandle, { button: 0, pointerId: 7, clientX: startX, clientY: 100 });
    // Drag left toward the eye: near offset around target must increase; far stays 18.
    fireEvent.pointerMove(nearHandle, { pointerId: 7, clientX: startX - 20, clientY: 100 });
    expect(mocks.api.setClipping).not.toHaveBeenCalled();
    const previewNear = Number(svg.getAttribute('data-near'));
    expect(previewNear).toBeGreaterThan(6);
    expect(Number(svg.getAttribute('data-far'))).toBe(18);

    fireEvent.pointerUp(nearHandle, { pointerId: 7, clientX: startX - 20, clientY: 100 });
    await waitFor(() => expect(mocks.api.setClipping).toHaveBeenCalledTimes(1));
    expect(mocks.api.setClipping.mock.calls[0][0].near).toBeCloseTo(previewNear, 2);
    expect(mocks.api.setClipping.mock.calls[0][0].near).toBeGreaterThan(6);
    expect(mocks.api.setClipping.mock.calls[0][0].far).toBe(18);
  });

  it('moves the eye along forward via keyboard and drag without orbiting or touching clipping', async () => {
    renderPanel();
    const eye = screen.getByTestId('side-view-eye-handle');
    fireEvent.keyDown(eye, { key: 'ArrowRight', shiftKey: false });
    expect(mocks.api.setLiveCameraState).toHaveBeenCalledTimes(1);
    const afterKey = mocks.api.setLiveCameraState.mock.calls[0][0] as { position: number[] };
    // Forward is (0,0,-1): moving forward decreases z and preserves x/y and direction.
    expect(afterKey.position[2]).toBeLessThan(100);
    expect(afterKey.position[0]).toBeCloseTo(0, 10);
    expect(afterKey.position[1]).toBeCloseTo(0, 10);
    expect(mocks.api.setClipping).not.toHaveBeenCalled();

    mocks.api.setLiveCameraState.mockClear();
    const svg = screen.getByTestId('side-view-svg');
    mockSvgRect(svg);
    fireEvent.pointerDown(eye, { button: 0, pointerId: 3, clientX: 40, clientY: 100 });
    fireEvent.pointerMove(eye, { pointerId: 3, clientX: 65, clientY: 100 });
    fireEvent.pointerUp(eye, { pointerId: 3, clientX: 65, clientY: 100 });
    await waitFor(() => expect(mocks.api.setLiveCameraState).toHaveBeenCalled());
    const last = mocks.api.setLiveCameraState.mock.calls.at(-1)![0] as { position: number[] };
    expect(last.position[0]).toBeCloseTo(0, 6);
    const count = mocks.api.setLiveCameraState.mock.calls.length;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    expect(mocks.api.setLiveCameraState.mock.calls.length).toBe(count);
  });

  it('subscribes to live camera notifications (no polling interval) and unsubscribes on unmount', () => {
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const { unmount } = renderPanel();
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(mocks.api.subscribeLiveCamera).toHaveBeenCalledTimes(1);
    expect(mocks.cameraListeners.size).toBe(1);

    mocks.liveCamera.position = [0, 80, 60];
    mocks.liveCamera.fov = Math.PI / 4;
    mocks.state.clipping = normalizeClipping({ enabled: false, mode: 'slab', near: 12, far: 30 });
    act(() => {
      for (const cb of [...mocks.cameraListeners]) cb();
    });

    const svg = screen.getByTestId('side-view-svg');
    expect(Number(svg.getAttribute('data-fov-deg'))).toBeCloseTo(45, 2);
    expect(Number(svg.getAttribute('data-elevation'))).toBeCloseTo(53.13, 1);
    expect(Number(svg.getAttribute('data-near'))).toBe(12);
    expect(screen.getByTestId('side-view-clipping-value').textContent).toContain('clip off');
    expect(screen.getByTestId('side-view-near-plane').getAttribute('data-active')).toBe('false');

    unmount();
    expect(mocks.cameraListeners.size).toBe(0);
    setIntervalSpy.mockRestore();
  });
});
