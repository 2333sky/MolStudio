import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SelectionHud } from '@/components/viewport/SelectionHud';
import { installEscapeStack } from '@/app/escapeStack';
import { useStudio } from '@/stores/studioStore';

const SHOW_MENU = 'Show selection as';

function pointerEvent(type: string, init: Record<string, unknown> = {}): Event {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
  Object.defineProperty(event, 'pointerType', { value: init.pointerType ?? 'mouse' });
  return event;
}

describe('SelectionHud hover/focus preview and click pin (T12)', () => {
  let disposeEscapeStack: (() => void) | null = null;
  const initial = useStudio.getState();

  beforeAll(() => {
    disposeEscapeStack = installEscapeStack();
  });

  afterAll(() => {
    disposeEscapeStack?.();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    // The JSDOM test environment has no PointerEvent constructor.
    (window as unknown as { PointerEvent: typeof MouseEvent }).PointerEvent = class extends MouseEvent {
      pointerType: string;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerType = init.pointerType ?? 'mouse';
      }
    } as unknown as typeof MouseEvent;
    useStudio.setState({ ...initial, selection: { ...initial.selection, atomCount: 3, residueCount: 1 } });
  });

  afterEach(() => {
    cleanup();
    useStudio.setState(initial, true);
    vi.useRealTimers();
  });

  function showButton(): HTMLElement {
    return screen.getByRole('button', { name: SHOW_MENU });
  }

  function advance(ms: number): void {
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  }

  it('opens a preview on pointer hover after the delay and closes it when the pointer leaves', () => {
    render(<SelectionHud />);
    const button = showButton();
    act(() => {
      button.dispatchEvent(pointerEvent('pointerover', { pointerType: 'mouse' }));
    });
    advance(60);
    expect(screen.queryByRole('menu', { name: SHOW_MENU })).toBeNull();
    advance(80);
    const menu = screen.getByRole('menu', { name: SHOW_MENU });
    expect(document.activeElement).not.toBe(menu);
    expect(document.activeElement).not.toBe(button);

    act(() => {
      button.dispatchEvent(pointerEvent('pointerout', { pointerType: 'mouse', relatedTarget: document.body }));
    });
    advance(80);
    expect(screen.getByRole('menu', { name: SHOW_MENU })).toBeTruthy();
    advance(60);
    expect(screen.queryByRole('menu', { name: SHOW_MENU })).toBeNull();
  });

  it('keeps the preview open while the pointer moves from the HUD button into the menu', () => {
    render(<SelectionHud />);
    const button = showButton();
    act(() => {
      button.dispatchEvent(pointerEvent('pointerover', { pointerType: 'mouse' }));
    });
    advance(130);
    const menu = screen.getByRole('menu', { name: SHOW_MENU });
    act(() => {
      button.dispatchEvent(pointerEvent('pointerout', { pointerType: 'mouse', relatedTarget: menu }));
      menu.dispatchEvent(pointerEvent('pointerover', { pointerType: 'mouse' }));
    });
    advance(200);
    expect(screen.getByRole('menu', { name: SHOW_MENU })).toBeTruthy();
    act(() => {
      menu.dispatchEvent(pointerEvent('pointerout', { pointerType: 'mouse', relatedTarget: document.body }));
    });
    advance(150);
    expect(screen.queryByRole('menu', { name: SHOW_MENU })).toBeNull();
  });

  it('opens a preview on keyboard focus and Escape closes without reopening on focus restore', () => {
    render(<SelectionHud />);
    const button = showButton();
    act(() => {
      button.focus();
    });
    expect(screen.getByRole('menu', { name: SHOW_MENU })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    advance(250);
    expect(screen.queryByRole('menu', { name: SHOW_MENU })).toBeNull();
  });

  it('clicking pins the preview; leaving the button does not close it; outside pointerdown closes it', () => {
    render(<SelectionHud />);
    const button = showButton();
    act(() => {
      button.dispatchEvent(pointerEvent('pointerover', { pointerType: 'mouse' }));
    });
    advance(130);
    fireEvent.click(button);
    const menu = screen.getByRole('menu', { name: SHOW_MENU });
    expect(button.getAttribute('aria-expanded')).toBe('true');

    act(() => {
      button.dispatchEvent(pointerEvent('pointerout', { pointerType: 'mouse', relatedTarget: document.body }));
    });
    advance(250);
    expect(screen.getByRole('menu', { name: SHOW_MENU })).toBeTruthy();

    act(() => {
      document.body.dispatchEvent(pointerEvent('pointerdown', { pointerType: 'mouse' }));
    });
    advance(250);
    expect(screen.queryByRole('menu', { name: SHOW_MENU })).toBeNull();
    expect(menu.isConnected).toBe(false);
  });

  it('treats touch as click-only: touch pointer events and focus do not open a hover preview', () => {
    render(<SelectionHud />);
    const button = showButton();
    act(() => {
      button.dispatchEvent(pointerEvent('pointerdown', { pointerType: 'touch' }));
      button.dispatchEvent(pointerEvent('pointerover', { pointerType: 'touch' }));
      button.focus();
    });
    advance(300);
    expect(screen.queryByRole('menu', { name: SHOW_MENU })).toBeNull();
    fireEvent.click(button);
    expect(screen.getByRole('menu', { name: SHOW_MENU })).toBeTruthy();
  });

  it('ArrowDown on the focused HUD button pins the menu and focuses its first item', () => {
    render(<SelectionHud />);
    const button = showButton();
    act(() => {
      button.focus();
    });
    expect(screen.getByRole('menu', { name: SHOW_MENU })).toBeTruthy();
    fireEvent.keyDown(button, { key: 'ArrowDown' });
    const menu = screen.getByRole('menu', { name: SHOW_MENU });
    const items = screen.getAllByRole('menuitem');
    expect(items.length).toBeGreaterThan(0);
    expect(items[0].closest('[role="menu"]')).toBe(menu);
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(window, { key: 'Escape' });
    advance(250);
    expect(screen.queryByRole('menu', { name: SHOW_MENU })).toBeNull();
  });

  it('pins an open hover preview on click instead of closing it', () => {
    render(<SelectionHud />);
    const button = showButton();
    act(() => {
      button.dispatchEvent(pointerEvent('pointerover', { pointerType: 'mouse' }));
    });
    advance(130);
    expect(screen.getByRole('menu', { name: SHOW_MENU })).toBeTruthy();

    fireEvent.click(button);
    expect(screen.getByRole('menu', { name: SHOW_MENU })).toBeTruthy();
    expect(button.getAttribute('aria-expanded')).toBe('true');

    act(() => {
      button.dispatchEvent(pointerEvent('pointerout', { pointerType: 'mouse', relatedTarget: document.body }));
    });
    advance(300);
    expect(screen.getByRole('menu', { name: SHOW_MENU })).toBeTruthy();
  });

  it('does not reopen on a delayed focus restoration (>150ms), while Tab to another HUD button still previews', () => {
    render(<SelectionHud />);
    const button = showButton();
    act(() => {
      button.focus();
    });
    expect(screen.getByRole('menu', { name: SHOW_MENU })).toBeTruthy();
    fireEvent.keyDown(button, { key: 'ArrowDown' });
    const menu = screen.getByRole('menu', { name: SHOW_MENU });
    expect(menu.contains(document.activeElement)).toBe(true);

    // Simulate the browser delivering the Popover's focus restoration late.
    const focusSpy = vi.spyOn(button, 'focus').mockImplementation(() => {});
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: SHOW_MENU })).toBeNull();
    focusSpy.mockRestore();
    advance(300);
    act(() => {
      button.focus();
    });
    expect(screen.queryByRole('menu', { name: SHOW_MENU })).toBeNull();

    // Active keyboard navigation to another HUD button still previews.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });
    const hideButton = screen.getByRole('button', { name: 'Hide selection' });
    act(() => {
      hideButton.focus();
    });
    expect(screen.getByRole('menu', { name: 'Hide selection' })).toBeTruthy();
  });

});
