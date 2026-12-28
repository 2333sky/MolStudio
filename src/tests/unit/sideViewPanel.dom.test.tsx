/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeClipping } from '@/domain/clipping';
import { SideViewPanel } from '@/graphics/sideView/SideViewPanel';

const mocks = vi.hoisted(() => {
  const state = {
    clipping: { enabled: true, mode: 'slab', near: 6, far: 18 },
    cameraMode: 'perspective',
    objects: [{ id: 'obj1' }],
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
  const api = {
    getLiveCameraState: vi.fn(() => ({ ...liveCamera })),
    setLiveCameraState: vi.fn((patch: Record<string, unknown>) => {
      Object.assign(liveCamera, patch);
    }),
    setClipping: vi.fn((settings: { enabled: boolean; mode: 'near' | 'far' | 'slab'; near: number; far: number }) => {
      state.clipping = normalizeClipping(settings);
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
      return Promise.resolve({ ok: true });
    }),
  };
  return { state, liveCamera, api };
});

vi.mock('@/stores/studioStore', () => ({
  useStudio: (selector: (s: typeof mocks.state) => unknown) => selector(mocks.state),
  studioApi: mocks.api,
  session: {},
  activeRepKinds: [],
}));

function renderPanel() {
  return render(<SideViewPanel extension={{} as never} onClose={() => {}} />);
}

beforeEach(() => {
  mocks.state.clipping = { enabled: true, mode: 'slab', near: 6, far: 18 };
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
  if (typeof SVGElement !== 'undefined' && !SVGElement.prototype.setPointerCapture) {
    SVGElement.prototype.setPointerCapture = () => {};
    SVGElement.prototype.releasePointerCapture = () => {};
  }
});

afterEach(() => {
  cleanup();
});

describe('SideViewPanel', () => {
  it('renders an inline SVG cross-section (no canvas) with exact FOV, distance, direction and slab values', () => {
    const { container } = renderPanel();
    expect(container.querySelector('canvas')).toBeNull();
    const svg = screen.getByTestId('side-view-svg');
    expect(svg.getAttribute('data-mode')).toBe('perspective');
    expect(Number(svg.getAttribute('data-fov-deg'))).toBeCloseTo(90, 3);
    expect(Number(svg.getAttribute('data-distance'))).toBeCloseTo(100, 3);
    expect(Number(svg.getAttribute('data-near'))).toBe(6);
    expect(Number(svg.getAttribute('data-far'))).toBe(18);
    expect(screen.getByTestId('side-view-fov-value').textContent).toBe('90.0°');
    expect(screen.getByTestId('side-view-distance-value').textContent).toBe('100.0 Å');
    expect(screen.getByTestId('side-view-forward-value').textContent).toBe('0.00, 0.00, -1.00');
    expect(screen.getByTestId('side-view-clipping-value').textContent).toContain('clip slab, 6, 18');
    expect(screen.getByTestId('side-view-near-plane').getAttribute('data-active')).toBe('true');
    expect(screen.getByTestId('side-view-far-plane').getAttribute('data-active')).toBe('true');
  });

  it('draws parallel orthographic bounds labelled clearly and switches mode via command', async () => {
    renderPanel();
    fireEvent.click(screen.getByTestId('side-view-proj-orthographic'));
    expect(mocks.api.executeCommand).toHaveBeenCalledWith('set orthoscopic, on');
    await waitFor(() => {
      expect(screen.getByTestId('side-view-svg').getAttribute('data-mode')).toBe('orthographic');
    });
    expect(screen.getByTestId('side-view-projection-label').textContent).toContain('Parallel projection bounds');
    const points = screen.getByTestId('side-view-frustum').getAttribute('points')!.trim().split(/\s+/).map((pair) => pair.split(',').map(Number));
    expect(points).toHaveLength(4);
    // Top two points share y and bottom two share y: parallel non-converging bounds.
    expect(points[0][1]).toBeCloseTo(points[1][1], 1);
    expect(points[2][1]).toBeCloseTo(points[3][1], 1);
    expect(points[0][1]).not.toBeCloseTo(points[2][1], 1);
  });

  it('commits a numeric near-slab edit once through setClipping and does not double-commit on blur', async () => {
    renderPanel();
    const input = screen.getByLabelText('Near slab (Å)');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '9.5' } });
    await waitFor(() => expect(mocks.api.setClipping).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(mocks.api.setClipping).toHaveBeenLastCalledWith({ enabled: true, mode: 'slab', near: 9.5, far: 18 });
    fireEvent.blur(input);
    await act(async () => { await new Promise((r) => setTimeout(r, 420)); });
    expect(mocks.api.setClipping).toHaveBeenCalledTimes(1);
  });

  it('previews near-plane pointer drags locally and commits setClipping once on pointerup', async () => {
    const { container } = renderPanel();
    const svg = screen.getByTestId('side-view-svg');
    svg.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: 320, height: 212, right: 320, bottom: 212, toJSON() {} } as DOMRect);
    const nearLine = screen.getByTestId('side-view-near-handle');
    const startX = Number(svg.getAttribute('data-near-x'));
    const rect = container.querySelector('section')!.getBoundingClientRect();
    void rect;

    fireEvent.pointerDown(nearLine, { button: 0, pointerId: 7, clientX: startX, clientY: 100 });
    // Drag 20 SVG units left (toward the eye): near half-depth must INCREASE.
    fireEvent.pointerMove(nearLine, { pointerId: 7, clientX: startX - 20, clientY: 100 });
    await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
    expect(mocks.api.setClipping).not.toHaveBeenCalled();
    const previewNear = Number(svg.getAttribute('data-near'));
    expect(previewNear).toBeGreaterThan(6);

    fireEvent.pointerUp(nearLine, { pointerId: 7, clientX: startX - 20, clientY: 100 });
    await waitFor(() => expect(mocks.api.setClipping).toHaveBeenCalledTimes(1));
    expect(mocks.api.setClipping.mock.calls[0][0].near).toBeCloseTo(previewNear, 2);
    expect(mocks.api.setClipping.mock.calls[0][0].near).toBeGreaterThan(6);
  });

  it('orbits the camera via eye keyboard and drag without touching clipping or pushing repeated writes', async () => {
    renderPanel();
    const eye = screen.getByTestId('side-view-eye-handle');
    fireEvent.keyDown(eye, { key: 'ArrowRight', shiftKey: false });
    expect(mocks.api.setLiveCameraState).toHaveBeenCalledTimes(1);
    const afterKey = mocks.api.setLiveCameraState.mock.calls[0][0] as { position: number[] };
    expect(afterKey.position[0]).not.toBe(0); // moved eye azimuth
    expect(Math.hypot(afterKey.position[0], afterKey.position[1], afterKey.position[2])).toBeCloseTo(100, 4);
    expect(mocks.api.setClipping).not.toHaveBeenCalled();

    mocks.api.setLiveCameraState.mockClear();
    fireEvent.click(screen.getByTestId('side-view-rotate-left'));
    expect(mocks.api.setLiveCameraState).toHaveBeenCalledTimes(1);

    mocks.api.setLiveCameraState.mockClear();
    const svg = screen.getByTestId('side-view-svg');
    svg.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: 320, height: 212, right: 320, bottom: 212, toJSON() {} } as DOMRect);
    fireEvent.pointerDown(eye, { button: 0, pointerId: 3, clientX: 40, clientY: 100 });
    fireEvent.pointerMove(eye, { pointerId: 3, clientX: 65, clientY: 90 });
    fireEvent.pointerUp(eye, { pointerId: 3, clientX: 65, clientY: 90 });
    await waitFor(() => expect(mocks.api.setLiveCameraState).toHaveBeenCalled());
    const count = mocks.api.setLiveCameraState.mock.calls.length;
    await act(async () => { await new Promise((r) => setTimeout(r, 350)); });
    // After drag ends, polling converges to the applied camera and performs no further writes.
    expect(mocks.api.setLiveCameraState.mock.calls.length).toBe(count);
  });

  it('reflects external camera/clipping changes (scene recall) and clears its interval on unmount', async () => {
    const clearSpy = vi.spyOn(window, 'clearInterval');
    const { unmount } = renderPanel();
    mocks.liveCamera.position = [0, 80, 60];
    mocks.liveCamera.fov = Math.PI / 4;
    mocks.state.clipping = { enabled: false, mode: 'slab', near: 12, far: 30 };

    await waitFor(() => {
      expect(screen.getByTestId('side-view-svg').getAttribute('data-fov-deg')).toBeCloseTo(45, 2);
    }, { timeout: 1500 });
    expect(Number(screen.getByTestId('side-view-svg').getAttribute('data-elevation'))).toBeCloseTo(53.13, 1);
    expect(Number(screen.getByTestId('side-view-svg').getAttribute('data-near'))).toBe(12);
    expect(screen.getByTestId('side-view-clipping-value').textContent).toContain('clip off');

    unmount();
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });
});
