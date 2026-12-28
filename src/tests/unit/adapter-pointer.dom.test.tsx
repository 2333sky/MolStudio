/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest';
import { makeAdapterFixture } from './adapter-harness';

function pointer(
  type: string,
  init: { clientX?: number; clientY?: number; button?: number } = {},
): PointerEvent {
  return new MouseEvent(type, { bubbles: true, cancelable: true, ...init }) as unknown as PointerEvent;
}

function contextMenu(clientX: number, clientY: number, button = 2): MouseEvent {
  return new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button, clientX, clientY });
}

describe('adapter right-button context menu', () => {
  let cleanup: (() => void) | null = null;

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    document.body.innerHTML = '';
  });

  function setup() {
    const { adapter, plugin } = makeAdapterFixture();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const menus: any[] = [];
    (adapter as any).container = container;
    (adapter as any).plugin = plugin;
    (adapter as any).callbacks = {
      onPointerMove: () => {},
      onPointerLeave: () => {},
      onClick: () => {},
      onHover: () => {},
      onContextMenu: (info: any) => menus.push(info),
      onError: () => {},
    };
    (adapter as any).attachListeners();
    cleanup = () => (adapter as any).detachListeners();
    return { adapter, container, menus };
  }

  it('defers an early contextmenu until pointerup and opens it for a still right-click', () => {
    const { container, menus } = setup();
    container.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 100, button: 2 }));
    const menu = contextMenu(100, 100);
    container.dispatchEvent(menu);
    expect(menu.defaultPrevented).toBe(true);
    expect(menus).toHaveLength(0);

    container.dispatchEvent(pointer('pointermove', { clientX: 102, clientY: 102, button: 2 }));
    container.dispatchEvent(pointer('pointerup', { clientX: 102, clientY: 102, button: 2 }));
    expect(menus).toHaveLength(1);
    expect(menus[0].clientX).toBe(100);
    expect(menus[0].clientY).toBe(100);
  });

  it('suppresses the early contextmenu when the right button becomes a drag of 4px or more', () => {
    const { container, menus } = setup();
    container.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 100, button: 2 }));
    const menu = contextMenu(100, 100);
    container.dispatchEvent(menu);
    expect(menu.defaultPrevented).toBe(true);
    container.dispatchEvent(pointer('pointermove', { clientX: 140, clientY: 110, button: 2 }));
    container.dispatchEvent(pointer('pointermove', { clientX: 180, clientY: 120, button: 2 }));
    container.dispatchEvent(pointer('pointerup', { clientX: 180, clientY: 120, button: 2 }));
    expect(menus).toHaveLength(0);

    // The next right-click (no drag) opens the menu again.
    container.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 100, button: 2 }));
    container.dispatchEvent(contextMenu(100, 100));
    container.dispatchEvent(pointer('pointerup', { clientX: 100, clientY: 100, button: 2 }));
    expect(menus).toHaveLength(1);
  });

  it('opens a contextmenu that arrives after pointerup for a right-click without drag', () => {
    const { container, menus } = setup();
    container.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 100, button: 2 }));
    container.dispatchEvent(pointer('pointerup', { clientX: 101, clientY: 100, button: 2 }));
    const menu = contextMenu(101, 100);
    container.dispatchEvent(menu);
    expect(menu.defaultPrevented).toBe(true);
    expect(menus).toHaveLength(1);
  });

  it('ignores a contextmenu arriving after pointerup when the right button dragged', () => {
    const { container, menus } = setup();
    container.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 100, button: 2 }));
    container.dispatchEvent(pointer('pointermove', { clientX: 150, clientY: 100, button: 2 }));
    container.dispatchEvent(pointer('pointerup', { clientX: 150, clientY: 100, button: 2 }));
    container.dispatchEvent(contextMenu(150, 100));
    expect(menus).toHaveLength(0);

    // A later keyboard-style contextmenu is not suppressed by the drag.
    const keyboardMenu = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 300,
      clientY: 200,
    });
    container.dispatchEvent(keyboardMenu);
    expect(keyboardMenu.defaultPrevented).toBe(true);
    expect(menus).toHaveLength(1);
  });

  it('opens a keyboard-triggered contextmenu immediately without a pointer gesture', () => {
    const { container, menus } = setup();
    const keyboardMenu = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: 300,
      clientY: 200,
    });
    container.dispatchEvent(keyboardMenu);
    expect(keyboardMenu.defaultPrevented).toBe(true);
    expect(menus).toHaveLength(1);
  });
});
