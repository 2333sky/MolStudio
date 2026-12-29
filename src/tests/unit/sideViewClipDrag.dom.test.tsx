/** @vitest-environment jsdom */
import { useEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeClipping } from '@/domain/clipping';
import type { ClippingSettings } from '@/domain/types';
import { SideViewPanel } from '@/graphics/sideView/SideViewPanel';

const mocks = vi.hoisted(() => {
  const state = {
    clipping: { enabled: true, mode: 'slab', near: 6, far: 18 } as ClippingSettings,
    cameraMode: 'perspective',
    objects: [{ id: 'obj1', atoms: [{ x: 0, y: 0, z: 0 }] }],
  };
  const liveCamera: Record<string, unknown> = {
    position: [0, 0, 100],
    target: [0, 0, 0],
    up: [0, 1, 0],
    fov: Math.PI / 2,
    mode: 'perspective',
    radius: 15,
    radiusMax: 40,
  };
  const storeListeners = new Set<() => void>();
  const cameraListeners = new Set<() => void>();
  const api = {
    getLiveCameraState: vi.fn(() => ({ ...liveCamera })),
    subscribeLiveCamera: vi.fn((cb: () => void) => {
      cameraListeners.add(cb);
      return () => cameraListeners.delete(cb);
    }),
    setLiveCameraState: vi.fn(),
    previewClipping: vi.fn(async (_settings: ClippingSettings) => ({ ok: true })),
    cancelClippingPreview: vi.fn(async () => undefined),
    setClipping: vi.fn(async (settings: ClippingSettings) => {
      state.clipping = normalizeClipping(settings);
    }),
    executeCommand: vi.fn(async () => ({ status: 'ok' })),
  };
  return { state, liveCamera, api, storeListeners };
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

describe('SideViewPanel clip drag live preview and history commit', () => {
  beforeEach(() => {
    mocks.state.clipping = normalizeClipping({
      enabled: true,
      mode: 'slab',
      near: 6,
      far: 18,
      nearActive: true,
      farActive: true,
    });
    vi.clearAllMocks();
    if (!SVGElement.prototype.setPointerCapture) {
      SVGElement.prototype.setPointerCapture = () => {};
      SVGElement.prototype.releasePointerCapture = () => {};
    }
  });

  afterEach(() => {
    cleanup();
  });

  function renderPanel() {
    const view = render(<SideViewPanel extension={{} as never} onClose={() => {}} />);
    const svg = screen.getByTestId('side-view-svg');
    svg.getBoundingClientRect = () =>
      ({ x: 0, y: 0, left: 0, top: 0, width: 300, height: 196, right: 300, bottom: 196, toJSON() {} }) as DOMRect;
    return view;
  }

  it('sends pointer moves to previewClipping and commits one setClipping on release with final position', async () => {
    renderPanel();
    const handle = screen.getByTestId('side-view-near-handle');

    await act(async () => {
      fireEvent.pointerDown(handle, { button: 0, pointerId: 7, clientX: 100 });
    });
    for (const clientX of [92, 84, 76, 68, 60]) {
      await act(async () => {
        fireEvent.pointerMove(handle, { pointerId: 7, clientX });
      });
    }
    expect(mocks.api.previewClipping).toHaveBeenCalledTimes(5);
    expect(mocks.api.setClipping).not.toHaveBeenCalled();
    // Domain clipping untouched during drag.
    expect(mocks.state.clipping.near).toBe(6);

    await act(async () => {
      fireEvent.pointerUp(handle, { pointerId: 7, clientX: 50 });
    });
    expect(mocks.api.setClipping).toHaveBeenCalledTimes(1);
    const finalPreviewArg = mocks.api.previewClipping.mock.calls.at(-1)?.[0];
    const commitArg = mocks.api.setClipping.mock.calls[0]?.[0] as ClippingSettings;
    expect(commitArg).toBeTruthy();
    expect(commitArg.near).toBeGreaterThan(finalPreviewArg!.near);
    expect(commitArg.near).toBeGreaterThan(6);
    expect(commitArg.far).toBe(18);
  });

  it('cancels preview without committing on pointerCancel and on unmount mid-drag', async () => {
    const first = renderPanel();
    const handle = screen.getByTestId('side-view-near-handle');
    await act(async () => {
      fireEvent.pointerDown(handle, { button: 0, pointerId: 3, clientX: 100 });
      fireEvent.pointerMove(handle, { pointerId: 3, clientX: 125 });
      fireEvent.pointerCancel(handle, { pointerId: 3, clientX: 125 });
    });
    expect(mocks.api.cancelClippingPreview).toHaveBeenCalledTimes(1);
    expect(mocks.api.setClipping).not.toHaveBeenCalled();

    const handle2 = screen.getByTestId('side-view-near-handle');
    await act(async () => {
      fireEvent.pointerDown(handle2, { button: 0, pointerId: 4, clientX: 100 });
      fireEvent.pointerMove(handle2, { pointerId: 4, clientX: 130 });
    });
    await act(async () => {
      first.unmount();
    });
    expect(mocks.api.cancelClippingPreview).toHaveBeenCalledTimes(2);
    expect(mocks.api.setClipping).not.toHaveBeenCalled();
  });
});
