/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PICK_GRANULARITIES } from '@/app/toolCatalog';
import { LeftToolRail } from '@/components/left-rail/LeftToolRail';
import { PickPanel } from '@/components/panels/PickPanel';
import { Viewport } from '@/components/viewport/Viewport';

/**
 * Pick surface contract: the panel is only the granularity switch, the rail
 * button encodes the current granularity as a glyph (no words), and the
 * viewport shows an explicit exit while Pick is active and keeps its chrome
 * minimal otherwise.
 *
 * The store is mocked so the components render against a fixed view state
 * without booting a StudioSession or Mol*.
 */
const mocks = vi.hoisted(() => ({
  state: {} as Record<string, any>,
  api: {
    mountViewer: vi.fn(async () => undefined),
    unmountViewer: vi.fn(),
    setPickGranularity: vi.fn(),
    setPickMode: vi.fn(),
    setActiveTool: vi.fn(),
    openToolPanel: vi.fn(),
    cancelMeasure: vi.fn(),
    setMeasureKind: vi.fn(),
    setSequenceVisible: vi.fn(),
    setProfile: vi.fn(),
    focusTarget: vi.fn(),
    clearSelection: vi.fn(),
    executeCommand: vi.fn(async () => ({ status: 'ok' })),
  },
}));

vi.mock('@/stores/studioStore', () => ({
  useStudio: (selector: (state: any) => unknown) => selector(mocks.state),
  studioApi: mocks.api,
  session: {},
  activeRepKinds: [],
}));

beforeAll(() => {
  // The tool panel shell observes its scroll body; jsdom ships no ResizeObserver.
  (globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(mocks.state, {
    ready: true,
    viewerReady: true,
    objects: [],
    busy: null,
    activeTool: null,
    toolPanel: null,
    overlays: [],
    outliner: [],
    sequenceVisible: false,
    measureKind: 'distance',
    measurePicks: [],
    snap: null,
    xrayPeek: false,
    profile: { mousePreset: 'modern' },
    lighting: { preset: 'classic', background: 'white' },
    contextMenu: null,
    selection: { atomCount: 0, residueCount: 0 },
    pickGranularity: 'residue',
    pickMode: 'replace',
  });
});

afterEach(() => {
  cleanup();
});

describe('pick panel', () => {
  it('renders only the granularity selector inside the panel shell', () => {
    render(<PickPanel />);
    const dialog = screen.getByRole('dialog', { name: 'Pick panel' });
    const group = within(dialog).getByRole('group', { name: 'Pick granularity' });

    expect(within(group).getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Atom',
      'Residue',
      'Chain',
      'Object',
    ]);
    expect(dialog.querySelectorAll('[data-pick-granularity]')).toHaveLength(
      PICK_GRANULARITIES.length,
    );
    // Header close button plus the four granularity buttons, nothing else.
    expect(within(dialog).getAllByRole('button')).toHaveLength(PICK_GRANULARITIES.length + 1);
  });

  it('drops every other pick affordance and all of its prose', () => {
    render(<PickPanel />);
    const dialog = screen.getByRole('dialog', { name: 'Pick panel' });

    expect(dialog.textContent).not.toMatch(
      /Pointer pick|Selection builder|Current selection|Set operation|Save as|Clear selection|Pick mode active|Start picking|\(sele\)/,
    );
    expect(within(dialog).queryByTestId('selection-builder')).toBeNull();
    expect(
      within(dialog).queryByRole('button', { name: /Clear selection|Save as|Start picking/ }),
    ).toBeNull();
    expect(dialog.querySelectorAll('[data-pick-mode]')).toHaveLength(0);
  });

  it('closing the settings panel does not exit Pick', () => {
    mocks.state.activeTool = 'pick';
    mocks.state.toolPanel = 'pick';
    render(<PickPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Close Pick panel' }));
    expect(mocks.api.setActiveTool).not.toHaveBeenCalled();
    expect(mocks.api.openToolPanel).toHaveBeenCalledWith(null);
  });

  it('marks the current granularity and switches it through the studio api', () => {
    render(<PickPanel />);
    const group = screen.getByRole('group', { name: 'Pick granularity' });

    expect(within(group).getByRole('button', { name: 'Residue' }).getAttribute('aria-pressed')).toBe(
      'true',
    );

    fireEvent.click(within(group).getByRole('button', { name: 'Chain' }));
    expect(mocks.api.setPickGranularity).toHaveBeenCalledWith('chain');
    expect(mocks.api.openToolPanel).toHaveBeenCalledWith(null);
    expect(mocks.api.setActiveTool).not.toHaveBeenCalled();
  });
});

describe('left rail pick glyph', () => {
  it('reopens the Pick settings without changing the active selection tool', () => {
    mocks.state.activeTool = 'pick';
    mocks.state.toolPanel = null;
    render(<LeftToolRail />);
    fireEvent.click(screen.getByRole('button', { name: /^Pick \(Residue\)/ }));
    expect(mocks.api.setActiveTool).not.toHaveBeenCalled();
    expect(mocks.api.openToolPanel).toHaveBeenCalledWith('pick');
  });

  it('encodes the current granularity on the Pick button without any words', () => {
    mocks.state.pickGranularity = 'atom';
    const { rerender } = render(<LeftToolRail />);

    const pick = screen.getByRole('button', { name: /^Pick \(Atom\)/ });
    expect(pick.getAttribute('data-rail-granularity')).toBe('atom');
    expect(pick.querySelector('.ms-rail__glyph')).not.toBeNull();
    expect(pick.querySelector('.ms-rail__glyph-badge')).not.toBeNull();
    expect(pick.textContent).toBe('');

    mocks.state.pickGranularity = 'object';
    rerender(<LeftToolRail />);
    const next = screen.getByRole('button', { name: /^Pick \(Object\)/ });
    expect(next.getAttribute('data-rail-granularity')).toBe('object');
    expect(next.textContent).toBe('');
  });

  it('keeps every rail icon distinct and drawn at one size and stroke', () => {
    render(<LeftToolRail />);
    const buttons = screen.getAllByRole('button');
    const signatures = buttons.map((button) => button.querySelector('svg')?.innerHTML ?? '');

    expect(new Set(signatures).size).toBe(buttons.length);
    for (const button of buttons) {
      const icon = button.querySelector('svg')!;
      expect(icon.getAttribute('width')).toBe('16');
      expect(icon.getAttribute('stroke-width')).toBe('1.5');
    }
  });

  it('does not reuse the Pick pointer for the mouse preset button', () => {
    const { container: rail } = render(<LeftToolRail />);
    const { container: viewport } = render(<Viewport />);

    const pointer = rail.querySelector('[data-rail-tool="pick"] svg')!.innerHTML;
    const mouse = viewport.querySelector('[data-testid="mouse-preset"] svg')!.innerHTML;
    expect(pointer).not.toBe(mouse);
  });
});

describe('viewport chrome', () => {
  it('keeps a visible exit for Pick even after the panel closes', () => {
    mocks.state.activeTool = 'pick';
    mocks.state.toolPanel = null;
    const { container } = render(<Viewport />);

    expect(screen.getByTestId('pick-strip')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Exit Pick mode' }));
    expect(mocks.api.setActiveTool).toHaveBeenCalledWith(null);
    expect(screen.queryByText(/Drag to rotate/)).toBeNull();
    expect(container.querySelector('.ms-viewport__hint')).toBeNull();
  });

  it('keeps the measure strip', () => {
    mocks.state.activeTool = 'measure';
    render(<Viewport />);
    expect(screen.getByTestId('measure-strip')).toBeTruthy();
  });

  it('renders the view controls as matched icon-only buttons', () => {
    render(<Viewport />);
    const controls = screen.getByRole('group', { name: 'View controls' });
    const [focusNci, mouse, fit] = within(controls).getAllByRole('button');

    expect(focusNci.getAttribute('data-testid')).toBe('focus-interactions');
    expect(focusNci.getAttribute('aria-label')).toBe('Focus interactions (5/8)');
    expect(mouse.getAttribute('data-testid')).toBe('mouse-preset');
    expect(mouse.getAttribute('aria-label')).toBe('Mouse preset: Modern');
    expect(fit.getAttribute('aria-label')).toBe('Fit all in view');
    for (const button of [focusNci, mouse, fit]) {
      expect(button.classList.contains('ms-vp-btn')).toBe(true);
      expect(button.querySelectorAll('svg')).toHaveLength(1);
      expect(button.textContent).toBe('');
    }
  });
});
