import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attachViewportNavigation, type ViewportNavigationHandle } from '@/engine/navigation';

class TestPointerEvent extends MouseEvent {
  pointerId: number;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
  }
}

function pointer(
  type: string,
  init: { clientX?: number; clientY?: number; button?: number; shiftKey?: boolean; pointerId?: number } = {},
): Event {
  return new TestPointerEvent(type, { bubbles: true, cancelable: true, ...init });
}

function mouse(
  type: string,
  init: { clientX?: number; clientY?: number; button?: number; shiftKey?: boolean } = {},
): Event {
  return new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
}

describe('viewport navigation gestures', () => {
  let container: HTMLDivElement;
  let canvas: HTMLCanvasElement;
  let overlay: HTMLButtonElement;
  let handle: ViewportNavigationHandle | null = null;
  let pans: [number, number][];
  let trailing: string[];
  let spies: { type: string; listener: (ev: Event) => void }[];

  beforeEach(() => {
    (window as any).PointerEvent = TestPointerEvent;
    document.body.innerHTML = '';
    container = document.createElement('div');
    canvas = document.createElement('canvas');
    overlay = document.createElement('button');
    container.appendChild(canvas);
    container.appendChild(overlay);
    document.body.appendChild(container);
    pans = [];
    trailing = [];
    spies = [];
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'mousedown', 'mousemove', 'mouseup']) {
      const listener = (ev: Event) => {
        trailing.push(`${ev.type}:${(ev as MouseEvent).button ?? ''}`);
      };
      spies.push({ type, listener });
      window.addEventListener(type, listener);
    }
    handle = attachViewportNavigation(container, {
      isCanvas: (target) => target === canvas,
      onPan: (dx, dy) => pans.push([dx, dy]),
    });
  });

  afterEach(() => {
    handle?.detach();
    handle = null;
    for (const { type, listener } of spies) window.removeEventListener(type, listener);
  });

  it('captures middle drag immediately and blocks Mol* dragFocusZoom', async () => {
    const down = pointer('pointerdown', { clientX: 100, clientY: 100, button: 1 });
    canvas.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    expect(trailing).toEqual([]);

    const move = pointer('pointermove', { clientX: 112, clientY: 104 });
    canvas.dispatchEvent(move);
    expect(move.defaultPrevented).toBe(true);
    expect(pans).toEqual([[12, 4]]);
    expect(trailing).toEqual([]);

    const up = pointer('pointerup', { clientX: 112, clientY: 104 });
    canvas.dispatchEvent(up);
    expect(up.defaultPrevented).toBe(true);
    expect(trailing).toEqual([]);

    // The compatibility mouseup after the captured drag is swallowed once.
    const after = mouse('mouseup', { clientX: 112, clientY: 104 });
    canvas.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(true);
    expect(trailing).toEqual([]);

    // The suppression is scoped to this gesture and expires on the next
    // macrotask even when the browser emits no compatibility mouseup.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const later = mouse('mouseup', { clientX: 112, clientY: 104 });
    canvas.dispatchEvent(later);
    expect(trailing).toEqual(['mouseup:0']);
  });

  it('keeps a middle drag from swallowing a click that follows after the trailing mouseup window', async () => {
    canvas.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 100, button: 1 }));
    canvas.dispatchEvent(mouse('mousedown', { clientX: 100, clientY: 100, button: 1 }));
    canvas.dispatchEvent(pointer('pointermove', { clientX: 130, clientY: 110 }));
    canvas.dispatchEvent(pointer('pointerup', { clientX: 130, clientY: 110 }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const down = pointer('pointerdown', { clientX: 120, clientY: 120, button: 0 });
    canvas.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(false);
    const mdown = mouse('mousedown', { clientX: 120, clientY: 120, button: 0 });
    canvas.dispatchEvent(mdown);
    expect(mdown.defaultPrevented).toBe(false);
    const up = pointer('pointerup', { clientX: 120, clientY: 120, button: 0 });
    canvas.dispatchEvent(up);
    expect(up.defaultPrevented).toBe(false);
    const mup = mouse('mouseup', { clientX: 120, clientY: 120, button: 0 });
    canvas.dispatchEvent(mup);
    expect(mup.defaultPrevented).toBe(false);
    expect(trailing).toContain('mousedown:0');
    expect(trailing).toContain('mouseup:0');
  });

  it('keeps a short Shift+click flowing to Mol* as a native click', () => {
    const down = pointer('pointerdown', { clientX: 100, clientY: 100, button: 0, shiftKey: true, pointerId: 2 });
    canvas.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(false);
    expect(trailing).toEqual(['pointerdown:0']);

    const mdown = mouse('mousedown', { clientX: 100, clientY: 100, button: 0, shiftKey: true });
    canvas.dispatchEvent(mdown);
    expect(trailing).toContain('mousedown:0');

    const up = pointer('pointerup', { clientX: 101, clientY: 101, button: 0, shiftKey: true, pointerId: 2 });
    canvas.dispatchEvent(up);
    expect(up.defaultPrevented).toBe(false);

    const mup = mouse('mouseup', { clientX: 101, clientY: 101, button: 0, shiftKey: true });
    canvas.dispatchEvent(mup);
    expect(mup.defaultPrevented).toBe(false);
    expect(trailing).toContain('mouseup:0');
    expect(pans).toEqual([]);
  });

  it('switches Shift+left to panning after the movement threshold and lets the drag-end mouseup reset Mol*', () => {
    canvas.dispatchEvent(
      pointer('pointerdown', { clientX: 100, clientY: 100, button: 0, shiftKey: true, pointerId: 3 }),
    );
    canvas.dispatchEvent(mouse('mousedown', { clientX: 100, clientY: 100, button: 0, shiftKey: true }));
    trailing.length = 0;

    const small = pointer('pointermove', { clientX: 102, clientY: 102, shiftKey: true, pointerId: 3 });
    canvas.dispatchEvent(small);
    expect(pans).toEqual([]);
    expect(trailing).toContain('pointermove:0');

    const drag = pointer('pointermove', { clientX: 110, clientY: 106, shiftKey: true, pointerId: 3 });
    canvas.dispatchEvent(drag);
    expect(drag.defaultPrevented).toBe(true);
    expect(pans).toEqual([[10, 6]]);
    // The sub-threshold move reached Mol*, the drag move was swallowed.
    expect(trailing.filter((e) => e.startsWith('pointermove'))).toHaveLength(1);

    // Compatibility mousemove during the drag must not reach Mol*.
    const mmove = mouse('mousemove', { clientX: 110, clientY: 106 });
    canvas.dispatchEvent(mmove);
    expect(mmove.defaultPrevented).toBe(true);
    trailing.length = 0;

    const up = pointer('pointerup', { clientX: 110, clientY: 106, shiftKey: true, pointerId: 3 });
    canvas.dispatchEvent(up);
    expect(up.defaultPrevented).toBe(true);
    expect(trailing).toEqual([]);

    // Mol* must see this mouseup at the drag endpoint (>=4px from the
    // mousedown) so its InputObserver clears the drag state without emitting
    // a click; blocking it would leave the next real click swallowed.
    const mup = mouse('mouseup', { clientX: 110, clientY: 106, button: 0, shiftKey: true });
    canvas.dispatchEvent(mup);
    expect(mup.defaultPrevented).toBe(false);
    expect(trailing).toContain('mouseup:0');
    expect(pans).toEqual([[10, 6]]);

    // The next ordinary click is not intercepted.
    const nextDown = pointer('pointerdown', { clientX: 120, clientY: 120, button: 0 });
    canvas.dispatchEvent(nextDown);
    const nextMdown = mouse('mousedown', { clientX: 120, clientY: 120, button: 0 });
    canvas.dispatchEvent(nextMdown);
    const nextUp = pointer('pointerup', { clientX: 120, clientY: 120, button: 0 });
    canvas.dispatchEvent(nextUp);
    const nextMup = mouse('mouseup', { clientX: 120, clientY: 120, button: 0 });
    canvas.dispatchEvent(nextMup);
    expect(nextMdown.defaultPrevented).toBe(false);
    expect(nextMup.defaultPrevented).toBe(false);
  });

  it('ignores non-canvas targets such as viewport overlays', () => {
    const down = pointer('pointerdown', { clientX: 100, clientY: 100, button: 1 });
    overlay.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(false);
    expect(trailing).toEqual(['pointerdown:1']);

    overlay.dispatchEvent(mouse('mousedown', { clientX: 100, clientY: 100, button: 1 }));
    expect(trailing).toContain('mousedown:1');

    overlay.dispatchEvent(pointer('pointermove', { clientX: 110, clientY: 100 }));
    expect(pans).toEqual([]);
  });

  it('detach removes every listener and releases a gesture', () => {
    canvas.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 100, button: 1 }));
    handle?.detach();
    handle = null;
    canvas.dispatchEvent(pointer('pointermove', { clientX: 120, clientY: 100 }));
    expect(pans).toEqual([]);
    const down = pointer('pointerdown', { clientX: 100, clientY: 100, button: 1 });
    canvas.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(false);
    expect(trailing).toContain('pointerdown:1');
  });
});
