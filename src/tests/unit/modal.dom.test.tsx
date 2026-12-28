/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Modal } from '@/components/common/Modal';

/**
 * Exit-transition contract: a pending exit belongs to the mounted instance and
 * to the dismissal that requested it. Presentation props (`title`,
 * `className`) are not identity, so a dialog swapped into the same slot must
 * carry a distinct `key`.
 */

function overlay(): HTMLElement {
  const element = document.querySelector('.ms-modal-overlay');
  if (!element) throw new Error('modal overlay is not mounted');
  return element as HTMLElement;
}

function dismiss(): void {
  fireEvent.pointerDown(overlay());
}

function settleExit(): void {
  act(() => {
    vi.advanceTimersByTime(500);
  });
}

function dialogState(): string | null {
  return document.querySelector('.ms-modal')?.getAttribute('data-state') ?? null;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Modal exit transition', () => {
  it('finishes the dismissal it was started for, never a dialog that replaced it', () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = render(
      <Modal title="Capture PNG" className="ms-capture-modal" onClose={first}>
        first
      </Modal>,
    );
    dismiss();
    // Same slot, same presentation props: this is not a new dialog instance.
    rerender(
      <Modal title="Capture PNG" className="ms-capture-modal" onClose={second}>
        second
      </Modal>,
    );
    settleExit();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  });

  it('starts clean when the same dialog is reopened while the previous one exits', () => {
    const onClose = vi.fn();
    const view = render(
      <Modal title="Search MolStudio" className="ms-palette-modal" onClose={onClose}>
        palette
      </Modal>,
    );
    dismiss();
    view.unmount();

    render(
      <Modal title="Search MolStudio" className="ms-palette-modal" onClose={onClose}>
        palette
      </Modal>,
    );
    settleExit();
    expect(onClose).not.toHaveBeenCalled();
    expect(dialogState()).toBe('open');

    // The reopened dialog is fully interactive: its own dismissal still works.
    dismiss();
    settleExit();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('lets a keyed replacement take the slot without inheriting the exit', () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = render(
      <Modal key="first" title="Capture PNG" className="ms-capture-modal" onClose={first}>
        first
      </Modal>,
    );
    dismiss();
    rerender(
      <Modal key="second" title="Capture PNG" className="ms-capture-modal" onClose={second}>
        second
      </Modal>,
    );
    settleExit();
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(dialogState()).toBe('open');
  });
});
