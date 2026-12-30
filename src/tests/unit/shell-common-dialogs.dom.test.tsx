/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepKind } from '@/domain/types';
import { ShortcutsDialog } from '@/components/common/ShortcutsDialog';
import { ConfirmDialog } from '@/components/common/ConfirmDialog';
import { ErrorBoundary } from '@/components/common/ErrorBoundary';
import { ColorCascadeMenu } from '@/components/common/ColorCascadeMenu';
import { BrandMark } from '@/components/common/BrandMark';
import { RepGlyph } from '@/components/common/RepGlyph';
import { buildColorMenu, type ColorMenuNode } from '@/components/common/colorMenuTree';
import { installEscapeStack } from '@/app/escapeStack';

const mocks = vi.hoisted(() => ({
  state: {
    profile: { mousePreset: 'modern' },
  },
}));

vi.mock('@/stores/studioStore', () => ({
  useStudio: (selector?: (state: typeof mocks.state) => unknown) =>
    selector ? selector(mocks.state) : mocks.state,
}));

function makeColorActions(overrides: Partial<Parameters<typeof buildColorMenu>[0]> = {}) {
  return {
    target: 'all',
    activeReps: ['cartoon' as RepKind],
    plddtAvailable: false,
    pickColor: vi.fn(),
    pickRepColor: vi.fn(),
    clearRepColor: vi.fn(),
    runScript: vi.fn(),
    ...overrides,
  };
}

describe('ShortcutsDialog shell presentation', () => {
  let disposeEscape: () => void = () => undefined;

  beforeAll(() => {
    disposeEscape = installEscapeStack();
  });

  afterAll(() => {
    disposeEscape();
  });

  beforeEach(() => {
    mocks.state.profile.mousePreset = 'modern';
  });

  afterEach(() => {
    cleanup();
  });

  it('renders grouped keycap cards with sr-only labels and visible mouse bindings', () => {
    render(<ShortcutsDialog onClose={vi.fn()} />);

    expect(screen.getByTestId('shortcuts-modal')).not.toBeNull();
    const dialog = screen.getByRole('dialog', { name: 'Keyboard shortcuts' });
    expect(dialog).toBeTruthy();
    expect(
      within(dialog)
        .getAllByRole('heading', { level: 3 })
        .map((h) => h.textContent),
    ).toEqual(['Command & help', 'Edit & tools', 'Mouse']);

    const cards = dialog.querySelectorAll('section.ms-shortcuts__card');
    expect(cards.length).toBe(3);
    expect(Array.from(cards).map((c) => c.getAttribute('aria-label'))).toEqual([
      'Command & help',
      'Edit & tools',
      'Mouse controls',
    ]);

    const srTexts = Array.from(dialog.querySelectorAll('.ms-sr-only')).map((el) => el.textContent);
    expect(srTexts).toEqual(
      expect.arrayContaining([
        'Cmd/Ctrl + K',
        'Cmd/Ctrl + Z',
        'Cmd/Ctrl + Shift + Z / Y',
        'Cmd/Ctrl + S',
      ]),
    );

    const caps = dialog.querySelectorAll('.ms-shortcuts__caps');
    expect(caps.length).toBe(8);
    for (const cap of caps) {
      expect(cap.getAttribute('aria-hidden')).toBe('true');
      expect(cap.querySelector('[role="img"]')).not.toBeNull();
      expect(cap.querySelector('kbd[aria-hidden="true"]')).not.toBeNull();
    }

    for (const binding of ['Left-drag', 'Right / Middle / Shift', 'Scroll wheel', 'Left-click']) {
      const el = screen.getByText(binding);
      expect(el.classList.contains('ms-shortcuts-mouse__binding')).toBe(true);
      expect(el.closest('.ms-sr-only')).toBeNull();
    }

    const diagrams = dialog.querySelectorAll('.ms-shortcuts-mouse__svg');
    expect(diagrams.length).toBe(4);
    for (const svg of diagrams) expect(svg.getAttribute('aria-hidden')).toBe('true');

    for (const item of dialog.querySelectorAll('.ms-shortcuts-mouse')) {
      expect(item.getAttribute('title')).toBeTruthy();
    }

    expect(screen.getByText('Modern')).not.toBeNull();
    expect(screen.getByText('Select')).not.toBeNull();
    expect(dialog.querySelectorAll('p').length).toBe(0);
  });

  it('switches mouse gesture label and hint for PyMOL preset and closes via modal button', async () => {
    const onClose = vi.fn();
    const { rerender } = render(<ShortcutsDialog onClose={onClose} />);

    rerender(<ShortcutsDialog onClose={onClose} mousePreset="pymol" />);
    expect(screen.getByText('PyMOL Classic')).not.toBeNull();
    expect(screen.getByText('Toggle')).not.toBeNull();
    expect(screen.queryByText('Select')).toBeNull();
    expect(screen.getByText('Toggle').closest('.ms-shortcuts-mouse')?.getAttribute('title')).toContain(
      'Click toggles (sele)',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});

describe('ConfirmDialog shell presentation and async handling', () => {
  afterEach(() => {
    cleanup();
  });

  it('danger variant shows icon box, focuses Cancel, and recovers from rejected onConfirm', async () => {
    const onClose = vi.fn();
    const onConfirm = vi
      .fn<() => Promise<unknown>>()
      .mockRejectedValueOnce(new Error('Object is locked'))
      .mockResolvedValueOnce(undefined);

    render(
      <ConfirmDialog
        title="Delete object"
        message="Delete 1hsg permanently?"
        confirmLabel="Delete"
        danger
        onConfirm={onConfirm}
        onClose={onClose}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: 'Delete object' });
    const iconBox = dialog.querySelector('.ms-confirm-dialog__icon');
    expect(iconBox).not.toBeNull();
    expect(iconBox?.getAttribute('aria-hidden')).toBe('true');
    expect(iconBox?.querySelector('svg')).not.toBeNull();

    const cancelBtn = screen.getByRole('button', { name: 'Cancel' });
    const confirmBtn = screen.getByRole('button', { name: 'Delete' }) as HTMLButtonElement;
    expect(cancelBtn.getAttribute('data-autofocus')).toBe('true');
    expect(document.activeElement).toBe(cancelBtn);
    expect(confirmBtn.classList.contains('ms-confirm-dialog__confirm--danger')).toBe(true);
    expect(confirmBtn.getAttribute('data-autofocus')).toBeNull();

    fireEvent.click(confirmBtn);
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toBe('Object is locked');
    expect(alert.closest('details')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(confirmBtn.disabled).toBe(false));
    await waitFor(() => expect((cancelBtn as HTMLButtonElement).disabled).toBe(false));

    fireEvent.click(confirmBtn);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it('non-danger variant omits icon and focuses the primary confirm button', () => {
    render(
      <ConfirmDialog
        title="Reset view"
        message="Reset camera orientation?"
        confirmLabel="Reset"
        onConfirm={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const confirmBtn = screen.getByRole('button', { name: 'Reset' }) as HTMLButtonElement;
    expect(document.querySelector('.ms-confirm-dialog__icon')).toBeNull();
    expect(confirmBtn.classList.contains('ms-confirm-dialog__confirm--danger')).toBe(false);
    expect(confirmBtn.classList.contains('ms-confirm-dialog__confirm')).toBe(true);
    expect(confirmBtn.getAttribute('data-autofocus')).toBe('true');
    expect(document.activeElement).toBe(confirmBtn);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('ErrorBoundary shell recovery card', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  function Bomb({ explode }: { explode: boolean }) {
    if (explode) throw new Error('boom render failure');
    return <div data-testid="healthy-child">Healthy</div>;
  }

  it('keeps details collapsed with no nested alert, exposes icon actions, and recovers', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const onExport = vi.fn();

    const { rerender } = render(
      <ErrorBoundary onExportEmergency={onExport}>
        <Bomb explode />
      </ErrorBoundary>,
    );

    const root = screen.getByTestId('error-boundary');
    expect(root.getAttribute('role')).toBe('alert');
    expect(root.querySelectorAll('[role="alert"]').length).toBe(0);
    expect(screen.getByRole('heading', { level: 1, name: 'Interface error' })).toBeTruthy();

    const details = root.querySelector('details.ms-error-card__details') as HTMLDetailsElement | null;
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    expect(details?.querySelector('summary')?.textContent).toBe('Error details');
    expect(details?.querySelector('pre')?.textContent).toContain('boom render failure');
    expect(details?.querySelector('[role="alert"]')).toBeNull();

    const actions = root.querySelector('.ms-error-card__actions');
    expect(actions).not.toBeNull();
    const exportBtn = within(actions as HTMLElement).getByRole('button', { name: 'Export Project Backup' });
    const recoverBtn = within(actions as HTMLElement).getByRole('button', { name: 'Try Recovering UI' });
    const reloadBtn = within(actions as HTMLElement).getByRole('button', { name: 'Reload Page' });
    for (const btn of [exportBtn, recoverBtn, reloadBtn]) {
      expect(btn.querySelector('svg')).not.toBeNull();
    }

    fireEvent.click(exportBtn);
    expect(onExport).toHaveBeenCalledTimes(1);

    rerender(
      <ErrorBoundary onExportEmergency={onExport}>
        <Bomb explode={false} />
      </ErrorBoundary>,
    );
    fireEvent.click(recoverBtn);
    expect(screen.getByTestId('healthy-child')).not.toBeNull();
    expect(screen.queryByTestId('error-boundary')).toBeNull();
  });
});

describe('ColorCascadeMenu representation glyphs and override indicator', () => {
  afterEach(() => {
    cleanup();
  });

  it('by-rep rows render 9 RepGlyphs and a single override dot only on overridden rep', () => {
    const tree = buildColorMenu(makeColorActions({ repColors: { cartoon: ['#ff0000'] } }));
    const byRep = tree.find((n) => n.type === 'submenu' && n.id === 'by-rep');
    if (!byRep || byRep.type !== 'submenu') throw new Error('by-rep submenu missing');

    const { container } = render(
      <ColorCascadeMenu nodes={byRep.children} heading="by rep" currentColor={null} onDone={vi.fn()} />,
    );
    const level = container.querySelector('.ms-cmenu > .ms-cmenu__level') as HTMLElement | null;
    expect(level).not.toBeNull();
    const rootLevel = level as HTMLElement;

    const repRows = rootLevel.querySelectorAll('button[data-node-id^="rep:"]');
    expect(repRows.length).toBe(9);
    for (const row of repRows) {
      expect(row.querySelectorAll('.ms-cmenu__rep-glyph .ms-rep-glyph').length).toBe(1);
      expect(row.querySelector('.ms-cmenu__rep-glyph')?.getAttribute('aria-hidden')).toBe('true');
    }

    const dots = rootLevel.querySelectorAll('.ms-cmenu__override-dot');
    expect(dots.length).toBe(1);
    expect(dots[0].getAttribute('title')).toBe('Color override active');
    expect(dots[0].getAttribute('aria-hidden')).toBe('true');
    expect(dots[0].closest('[data-node-id]')?.getAttribute('data-node-id')).toBe('rep:cartoon');

    const cartoonRow = within(rootLevel).getByRole('menuitem', { name: 'cartoon' });
    expect(cartoonRow.getAttribute('data-node-id')).toBe('rep:cartoon');
    const sticksRow = within(rootLevel).getByRole('menuitem', { name: 'sticks' });
    expect(sticksRow.querySelector('.ms-cmenu__override-dot')).toBeNull();
    expect(sticksRow.querySelector('.ms-cmenu__rep-glyph')).not.toBeNull();
  });

  it('non-rep swatch submenus never show override dots or rep glyphs; feedback alert outside details', () => {
    const nodes: ColorMenuNode[] = [
      {
        type: 'submenu',
        id: 'preset-set',
        label: 'set 2',
        title: 'Preset swatch set',
        swatches: ['#ff0000', '#00ff00'],
        children: [],
      },
      {
        type: 'submenu',
        id: 'group:reds',
        label: 'reds',
        hex: '#ff0000',
        title: 'Red palette',
        children: [],
      },
      {
        type: 'submenu',
        id: 'rep:cartoon',
        label: 'cartoon',
        hint: 'Cartoon override',
        title: 'Cartoon',
        swatches: ['#ff0000'],
        children: [],
      },
    ];

    const { container } = render(
      <ColorCascadeMenu
        nodes={nodes}
        heading="Colors"
        currentColor={null}
        feedback="Palette apply failed"
        onDone={vi.fn()}
      />,
    );

    const rootLevel = container.querySelector('.ms-cmenu > .ms-cmenu__level') as HTMLElement;
    expect(rootLevel.querySelectorAll('.ms-cmenu__override-dot').length).toBe(1);
    expect(rootLevel.querySelectorAll('.ms-cmenu__rep-glyph').length).toBe(1);

    const presetRow = rootLevel.querySelector('[data-node-id="preset-set"]') as HTMLElement;
    expect(presetRow.getAttribute('role')).toBe('menuitem');
    expect(presetRow.querySelector('.ms-cmenu__override-dot')).toBeNull();
    expect(presetRow.querySelector('.ms-cmenu__rep-glyph')).toBeNull();
    expect(within(rootLevel).getByRole('menuitem', { name: 'set 2' })).toBe(presetRow);
    expect(within(rootLevel).getByRole('menuitem', { name: 'reds' })).toBeTruthy();

    const feedback = screen.getByRole('alert');
    expect(feedback.classList.contains('ms-cmenu__feedback')).toBe(true);
    expect(feedback.textContent).toContain('Palette apply failed');
    expect(feedback.querySelector('svg')).not.toBeNull();
    expect(feedback.closest('details')).toBeNull();
  });
});

describe('BrandMark and RepGlyph vector primitives', () => {
  afterEach(() => {
    cleanup();
  });

  it('render all 9 representation glyphs plus brand mark as pure aria-hidden vectors', () => {
    const kinds: RepKind[] = [
      'cartoon',
      'sticks',
      'spheres',
      'surface',
      'lines',
      'ribbon',
      'labels',
      'dots',
      'mesh',
    ];
    const { container } = render(
      <div>
        <BrandMark size={20} />
        {kinds.map((kind) => (
          <RepGlyph key={kind} kind={kind} size={14} />
        ))}
      </div>,
    );

    const brand = container.querySelector('svg.ms-brand-mark');
    expect(brand).not.toBeNull();
    expect(brand?.getAttribute('aria-hidden')).toBe('true');
    expect(brand?.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(brand?.getAttribute('width')).toBe('20');
    expect(brand?.querySelectorAll('path').length).toBeGreaterThan(0);
    expect(brand?.querySelectorAll('circle').length).toBe(3);
    expect(brand?.querySelector('text')).toBeNull();

    const glyphs = container.querySelectorAll('svg.ms-rep-glyph');
    expect(glyphs.length).toBe(9);
    for (const glyph of glyphs) {
      expect(glyph.getAttribute('aria-hidden')).toBe('true');
      expect(glyph.getAttribute('viewBox')).toBe('0 0 18 18');
      expect(glyph.getAttribute('width')).toBe('14');
      expect(glyph.childElementCount).toBeGreaterThan(0);
      expect(glyph.querySelector('text')).toBeNull();
    }
  });
});
