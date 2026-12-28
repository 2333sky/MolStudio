/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Modal } from '@/components/common/Modal';
import { Popover } from '@/components/common/Popover';
import { SceneContextMenu } from '@/components/viewport/SceneContextMenu';
import type { ContextMenuState } from '@/domain/types';

const studioMocks = vi.hoisted(() => ({
  state: { toolPanel: null, sequences: [], objects: [] } as Record<string, unknown>,
  api: {
    closeContextMenu: vi.fn(),
    openToolPanel: vi.fn(),
    runContextAction: vi.fn(() => Promise.resolve()),
  },
}));

vi.mock('@/stores/studioStore', () => ({
  useStudio: (selector: (state: unknown) => unknown) => selector(studioMocks.state),
  studioApi: studioMocks.api,
}));

vi.mock('@/app/commands', () => ({ runCommandFromUi: vi.fn() }));

afterEach(() => {
  cleanup();
});

describe('Modal header chrome', () => {
  it('renders a header and an accessible close button by default', () => {
    render(
      <Modal title="Capture PNG" onClose={vi.fn()}>
        body
      </Modal>,
    );
    expect(screen.getByRole('dialog', { name: 'Capture PNG' })).toBeTruthy();
    expect(document.querySelector('.ms-modal__header')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Close dialog' })).toBeTruthy();
  });

  it('can hide the header while keeping the dialog accessible name', () => {
    render(
      <Modal title="Search MolStudio" hideHeader onClose={vi.fn()}>
        <input aria-label="Search query" />
      </Modal>,
    );
    expect(screen.getByRole('dialog', { name: 'Search MolStudio' })).toBeTruthy();
    expect(document.querySelector('.ms-modal__header')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close dialog' })).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Search query' })).toBeTruthy();
  });

  it('honours showCloseButton=false when the header is shown', () => {
    render(
      <Modal title="Keyboard shortcuts" showCloseButton={false} onClose={vi.fn()}>
        shortcuts
      </Modal>,
    );
    expect(document.querySelector('.ms-modal__header')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Close dialog' })).toBeNull();
  });
});

describe('Popover menu keyboard navigation', () => {
  let anchor: HTMLButtonElement;

  beforeEach(() => {
    anchor = document.createElement('button');
    anchor.textContent = 'anchor';
    document.body.appendChild(anchor);
  });

  afterEach(() => {
    anchor.remove();
  });

  it('cycles only through its own menu items, skipping nested popovers and cascades', () => {
    render(
      <Popover anchor={anchor} onClose={vi.fn()} role="menu" ariaLabel="Actions">
        <button type="button" role="menuitem">
          First
        </button>
        <div className="ms-popover">
          <button type="button" role="menuitem">
            Nested flyout item
          </button>
        </div>
        <div className="ms-cmenu">
          <button type="button" role="menuitem">
            Cascade item
          </button>
        </div>
        <button type="button" role="menuitem">
          Second
        </button>
        <button type="button" role="menuitem">
          Last
        </button>
      </Popover>,
    );

    const menu = screen.getByRole('menu', { name: 'Actions' });
    expect(document.activeElement?.textContent).toBe('First');

    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement?.textContent).toBe('Second');

    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement?.textContent).toBe('Last');

    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement?.textContent).toBe('First');

    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement?.textContent).toBe('Last');

    fireEvent.keyDown(document.activeElement!, { key: 'Home' });
    expect(document.activeElement?.textContent).toBe('First');

    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(document.activeElement?.textContent).toBe('Last');

    // Keys pressed inside an embedded cascade belong to the cascade itself.
    const cascadeItem = screen.getByRole('menuitem', { name: 'Cascade item' });
    cascadeItem.focus();
    const notPrevented = fireEvent.keyDown(cascadeItem, { key: 'ArrowDown' });
    expect(notPrevented).toBe(true);
    expect(document.activeElement).toBe(cascadeItem);
    expect(menu.contains(cascadeItem)).toBe(true);
  });
});

describe('SceneContextMenu structure', () => {
  beforeEach(() => {
    studioMocks.api.runContextAction.mockClear();
    studioMocks.api.closeContextMenu.mockClear();
  });

  const menu: ContextMenuState = {
    x: 40,
    y: 60,
    title: 'ASP A:25',
    hitKind: 'residue',
    actions: [
      { id: 'select-residue', label: 'Select residue', shortcut: 'Shift+Click' },
      { id: 'sep1', label: '', divider: true },
      { id: 'custom-action', label: 'Custom action' },
      { id: 'sep2', label: '', divider: true },
      { id: 'show-sticks', label: 'Show sticks', disabled: true },
    ],
  };

  it('renders dividers as separators only, never as empty menu items', () => {
    render(<SceneContextMenu menu={menu} />);

    const items = screen.getAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual([
      'Select residueShift+Click',
      'Custom action',
      'Show sticks',
    ]);
    expect(items.some((item) => item.textContent === '')).toBe(false);

    const separators = screen.getAllByRole('separator');
    expect(separators).toHaveLength(2);
    for (const separator of separators) {
      expect(separator.tagName).toBe('HR');
      expect(separator.getAttribute('role')).toBe('separator');
    }

    for (const item of items) {
      expect(item.querySelector('.ms-menu__icon')).not.toBeNull();
    }
    expect(items[0]!.querySelector('.ms-menu__kbd')?.textContent).toBe('Shift+Click');
    expect(items[1]!.querySelector('.ms-menu__kbd')).toBeNull();
  });

  it('delegates picks to runContextAction and ignores disabled items', () => {
    render(<SceneContextMenu menu={menu} />);

    fireEvent.click(screen.getByRole('menuitem', { name: 'Custom action' }));
    expect(studioMocks.api.runContextAction).toHaveBeenCalledTimes(1);
    expect(studioMocks.api.runContextAction).toHaveBeenCalledWith('custom-action');

    fireEvent.click(screen.getByRole('menuitem', { name: 'Show sticks' }));
    expect(studioMocks.api.runContextAction).toHaveBeenCalledTimes(1);
  });
});
