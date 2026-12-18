/**
 * Shared viewport navigation gestures for both mouse presets.
 *
 * Left-drag rotation, wheel zoom and right-drag pan stay on Mol*'s native
 * trackball. Middle-drag and Shift+left-drag are intercepted in the capture
 * phase so Mol*'s middle-button focus/zoom never runs and both presets pan
 * identically.
 *
 * Shift+left must keep working as a plain Shift+click (Modern adds the residue
 * to (sele)). The pointer-down is therefore not swallowed for Shift+left:
 * Mol* still observes it and emits its native interaction.click on release if
 * the pointer never crosses the drag threshold. Once movement reaches the
 * threshold we become the pan owner and suppress the compatibility mouse
 * events so Mol* neither rotates nor emits a click for the drag.
 */

export const PAN_THRESHOLD_PX = 4;

export interface ViewportNavigationOptions {
  /** True when the event target is the Mol* canvas (not UI overlays/buttons). */
  isCanvas(target: EventTarget | null): boolean;
  /** Pan the camera by a CSS pixel delta in screen space. */
  onPan(dx: number, dy: number): void;
}

export interface ViewportNavigationHandle {
  detach(): void;
}

interface PanGesture {
  pointerId: number | null;
  mode: 'middle' | 'shift-left';
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  dragging: boolean;
  /** Canvas element holding pointer capture, if any. */
  captureEl: Element | null;
}

export function attachViewportNavigation(
  container: HTMLElement,
  options: ViewportNavigationOptions,
): ViewportNavigationHandle {
  const listeners: { target: EventTarget; type: string; handler: EventListener; capture: boolean }[] = [];
  let gesture: PanGesture | null = null;
  let suppressTrailingMouseUp = false;
  let trailingMouseUpTimer: ReturnType<typeof setTimeout> | undefined;

  const add = (target: EventTarget, type: string, handler: EventListener, capture: boolean): void => {
    target.addEventListener(type, handler, capture);
    listeners.push({ target, type, handler, capture });
  };

  const captureEl = (target: EventTarget | null): Element | null => {
    if (typeof Element !== 'undefined' && target instanceof Element) return target;
    return container;
  };

  const capturePointer = (g: PanGesture, ev: Event): void => {
    const el = g.captureEl;
    const pointerId = (ev as PointerEvent).pointerId;
    if (!el || typeof pointerId !== 'number') return;
    const setCapture = (el as Element & { setPointerCapture?: (id: number) => void }).setPointerCapture;
    if (typeof setCapture !== 'function') return;
    try {
      setCapture.call(el, pointerId);
    } catch {
      // Pointer capture is best-effort (synthetic events have no active pointer).
    }
  };

  const releasePointer = (g: PanGesture): void => {
    const el = g.captureEl;
    const pointerId = g.pointerId;
    if (!el || pointerId === null) return;
    const release = (el as Element & { releasePointerCapture?: (id: number) => void }).releasePointerCapture;
    if (typeof release !== 'function') return;
    try {
      release.call(el, pointerId);
    } catch {
      // ignore
    }
  };

  const startGesture = (
    mode: 'middle' | 'shift-left',
    clientX: number,
    clientY: number,
    pointerId: number | null,
    target: EventTarget | null,
  ): PanGesture => {
    const g: PanGesture = {
      pointerId,
      mode,
      startX: clientX,
      startY: clientY,
      lastX: clientX,
      lastY: clientY,
      dragging: mode === 'middle',
      captureEl: mode === 'middle' || pointerId !== null ? captureEl(target) : null,
    };
    gesture = g;
    return g;
  };

  const armTrailingMouseUpSuppression = (): void => {
    if (trailingMouseUpTimer !== undefined) clearTimeout(trailingMouseUpTimer);
    suppressTrailingMouseUp = true;
    // The compatibility mouseup fires right after pointerup. If the browser
    // suppresses it (canceled pointerdown/mousedown), clearing on the next
    // macrotask keeps this flag scoped to the gesture instead of leaking into
    // the next click.
    trailingMouseUpTimer = setTimeout(() => {
      suppressTrailingMouseUp = false;
      trailingMouseUpTimer = undefined;
    }, 0);
  };

  const clearTrailingMouseUpSuppression = (): void => {
    if (trailingMouseUpTimer !== undefined) {
      clearTimeout(trailingMouseUpTimer);
      trailingMouseUpTimer = undefined;
    }
    suppressTrailingMouseUp = false;
  };

  const finishGesture = (): PanGesture | null => {
    const g = gesture;
    if (!g) return null;
    releasePointer(g);
    gesture = null;
    return g;
  };

  const updateGesture = (clientX: number, clientY: number, ev: Event): void => {
    const g = gesture;
    if (!g) return;
    const dx = clientX - g.lastX;
    const dy = clientY - g.lastY;
    if (!g.dragging) {
      const total = Math.hypot(clientX - g.startX, clientY - g.startY);
      if (total < PAN_THRESHOLD_PX) return;
      g.dragging = true;
    }
    g.lastX = clientX;
    g.lastY = clientY;
    if (dx !== 0 || dy !== 0) options.onPan(dx, dy);
    ev.preventDefault();
    ev.stopImmediatePropagation();
  };

  const onPointerDown: EventListener = (raw) => {
    const ev = raw as PointerEvent;
    if (gesture) return;
    if (!options.isCanvas(ev.target)) return;
    clearTrailingMouseUpSuppression();
    if (ev.button === 1) {
      // Middle drag: take ownership immediately so Mol* never starts dragFocusZoom.
      ev.preventDefault();
      ev.stopImmediatePropagation();
      const g = startGesture('middle', ev.clientX, ev.clientY, typeof ev.pointerId === 'number' ? ev.pointerId : null, ev.target);
      capturePointer(g, ev);
      return;
    }
    if (ev.button === 0 && ev.shiftKey) {
      // Shift+left: observe without blocking the down so Shift+click still
      // reaches Mol*'s InputObserver and emits the native click event.
      const g = startGesture('shift-left', ev.clientX, ev.clientY, typeof ev.pointerId === 'number' ? ev.pointerId : null, ev.target);
      capturePointer(g, ev);
    }
  };

  const onMouseDown: EventListener = (raw) => {
    const ev = raw as MouseEvent;
    if (!options.isCanvas(ev.target)) return;
    const middle = ev.button === 1;
    const shiftLeft = ev.button === 0 && ev.shiftKey;
    if (!middle && !shiftLeft) return;
    if (!gesture) {
      startGesture(middle ? 'middle' : 'shift-left', ev.clientX, ev.clientY, null, ev.target);
    }
    if (middle) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      return;
    }
    // Shift+left: if the pointer path already turned this into a pan, keep
    // Mol* from seeing the compatibility mouse events.
    if (gesture && gesture.mode === 'shift-left' && gesture.dragging) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }
  };

  const onPointerMove: EventListener = (raw) => {
    const ev = raw as PointerEvent;
    const g = gesture;
    if (!g || g.pointerId === null) return;
    if (typeof ev.pointerId === 'number' && ev.pointerId !== g.pointerId) return;
    updateGesture(ev.clientX, ev.clientY, ev);
  };

  const onMouseMove: EventListener = (raw) => {
    const ev = raw as MouseEvent;
    const g = gesture;
    if (!g || g.mode !== 'shift-left') return;
    if (g.pointerId === null) {
      // Fallback for environments without PointerEvent support.
      updateGesture(ev.clientX, ev.clientY, ev);
      return;
    }
    if (!g.dragging) return;
    // Pointer events drive the pan; block Mol*'s compatibility mousemove so it
    // never treats the gesture as a click.
    ev.preventDefault();
    ev.stopImmediatePropagation();
  };

  const onPointerUp: EventListener = (raw) => {
    const ev = raw as PointerEvent;
    const g = gesture;
    if (!g || g.pointerId === null) return;
    if (typeof ev.pointerId === 'number' && ev.pointerId !== g.pointerId) return;
    if (g.dragging) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }
    const finished = finishGesture();
    if (finished?.mode === 'middle' && finished.dragging) {
      // Mol* never saw the middle mousedown; a stray compatibility mouseup
      // without a matching mousedown could make its InputObserver emit a click.
      armTrailingMouseUpSuppression();
    }
    // Shift+left drag: the compatibility mouseup is deliberately allowed to
    // reach Mol* so its InputObserver sees pointerup far from pointerdown,
    // clears its drag state and emits no click. Swallowing it would leave the
    // observer attached to the drag and eat the next real click.
  };

  const onPointerCancel: EventListener = () => {
    const finished = finishGesture();
    if (finished?.mode === 'middle' && finished.dragging) {
      armTrailingMouseUpSuppression();
    }
  };

  const onMouseUp: EventListener = (raw) => {
    const ev = raw as MouseEvent;
    const g = gesture;
    if (g) {
      if (g.mode === 'middle') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        finishGesture();
        return;
      }
      if (g.mode === 'shift-left') {
        // Let Mol* finish its drag state with this mouseup. Its endpoint is
        // at the drag release (>= PAN_THRESHOLD_PX away), so it emits no click.
        finishGesture();
        return;
      }
    }
    if (suppressTrailingMouseUp) {
      clearTrailingMouseUpSuppression();
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }
  };

  add(container, 'pointerdown', onPointerDown, true);
  add(container, 'mousedown', onMouseDown, true);
  add(window, 'pointermove', onPointerMove, true);
  add(window, 'pointerup', onPointerUp, true);
  add(window, 'pointercancel', onPointerCancel, true);
  add(window, 'mousemove', onMouseMove, true);
  add(window, 'mouseup', onMouseUp, true);

  return {
    detach(): void {
      if (gesture) releasePointer(gesture);
      gesture = null;
      clearTrailingMouseUpSuppression();
      for (const { target, type, handler, capture } of listeners) {
        target.removeEventListener(type, handler, capture);
      }
      listeners.length = 0;
    },
  };
}
