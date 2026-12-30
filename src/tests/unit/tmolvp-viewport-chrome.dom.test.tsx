/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetInteractionTypes, setInteractionTypes } from '@/app/interactionTypes';
import { InteractionLegend } from '@/components/viewport/InteractionLegend';
import { Viewport } from '@/components/viewport/Viewport';

/**
 * Viewport HUD chrome contracts: SVG measure gesture glyph (2/3/4 nodes with
 * picked progress fill), compact count chip, preserved radio/close selectors,
 * snap-label textContent purity, concise state overlays and legend/no-reps chrome.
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
    fetchStructure: vi.fn(async () => ({ status: 'ok', message: '' })),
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
  (globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.state = {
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
    profile: { mousePreset: 'modern', focusInteractionTypes: ['a', 'b', 'c', 'd', 'e'] },
    lighting: { preset: 'classic', background: 'white' },
    contextMenu: null,
    selection: { atomCount: 0, residueCount: 0 },
    pickGranularity: 'residue',
    pickMode: 'replace',
  };
});

afterEach(() => {
  cleanup();
  resetInteractionTypes();
});

describe('Viewport measure gesture glyph and strip', () => {
  it('draws 2/3/4 nodes and fills picked nodes as measurePicks grows', () => {
    mocks.state.activeTool = 'measure';
    const { rerender } = render(<Viewport />);

    const countCircles = () =>
      screen.getByTestId('measure-strip').querySelectorAll('circle.ms-measure-glyph__atom');
    const countFilled = () =>
      screen.getByTestId('measure-strip').querySelectorAll('.ms-measure-glyph__atom[data-filled="true"]');

    expect(countCircles()).toHaveLength(2);
    expect(countFilled()).toHaveLength(0);
    const countChip = () => screen.getByTestId('measure-strip').querySelector('.ms-measure-strip__count')!;
    expect(countChip().textContent).toBe('0/2');
    expect(countChip().getAttribute('data-complete')).toBeNull();

    mocks.state.measureKind = 'angle';
    mocks.state.measurePicks = ['A:1 N', 'A:2 CA'];
    rerender(<Viewport />);
    expect(countCircles()).toHaveLength(3);
    expect(countFilled()).toHaveLength(2);
    expect(countChip().textContent).toBe('2/3');
    expect(countChip().getAttribute('data-complete')).toBeNull();
    expect(screen.getByTestId('measure-strip').querySelector('.ms-measure-strip__gesture')?.getAttribute('title')).toBe(
      'Angle · Pick 3 atoms',
    );
    expect(screen.getByTestId('measure-strip').querySelector('.ms-measure-strip__hint')).toBeNull();

    mocks.state.measureKind = 'dihedral';
    mocks.state.measurePicks = ['A:1 N', 'A:1 CA', 'A:2 C', 'A:2 N'];
    rerender(<Viewport />);
    expect(countCircles()).toHaveLength(4);
    expect(countFilled()).toHaveLength(4);
    expect(countChip().textContent).toBe('4/4');
    expect(countChip().getAttribute('data-complete')).toBe('true');
  });

  it('preserves native radio labels, close button names and full-screen accessible hint', () => {
    mocks.state.activeTool = 'measure';
    mocks.state.measureKind = 'angle';
    render(<Viewport />);

    expect((screen.getByRole('radio', { name: 'Angle' }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'Dihedral' }));
    expect(mocks.api.setMeasureKind).toHaveBeenCalledWith('dihedral');

    expect(screen.getByTestId('measure-strip').querySelector('.ms-sr-only')?.textContent).toBe('Pick 3 atoms');
    const close = screen.getByRole('button', { name: 'Exit measure mode' });
    expect(close.getAttribute('title')).toBe('Exit measure mode (Esc)');
    fireEvent.click(close);
    expect(mocks.api.cancelMeasure).toHaveBeenCalled();
    expect(mocks.api.setActiveTool).toHaveBeenCalledWith(null);
  });

  it('keeps snap-label textContent clean of icon or sr-only noise', () => {
    mocks.state.activeTool = 'measure';
    mocks.state.snap = { x: 120, y: 240, label: 'CA 12.3 Å' };
    render(<Viewport />);

    const snap = screen.getByTestId('snap-label');
    expect(snap.textContent).toBe('Snap → CA 12.3 Å');
    expect((snap as HTMLElement).style.left).toBe('120px');
    expect((snap as HTMLElement).style.top).toBe('240px');
    expect(snap.getAttribute('role')).toBe('status');
  });

  it('keeps X-Ray peek chip short and icon decorative', () => {
    mocks.state.activeTool = 'measure';
    mocks.state.xrayPeek = true;
    const { container } = render(<Viewport />);
    const peek = container.querySelector('.ms-peek-chip')!;
    expect(peek.textContent).toBe('X-Ray peek');
    expect(peek.getAttribute('title')).toContain('5 Å');
    expect(peek.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });
});

describe('Viewport Pick strip, state overlays and view controls', () => {
  it('shortens Pick title text and moves selection-only note to tooltip', () => {
    mocks.state.activeTool = 'pick';
    mocks.state.pickGranularity = 'chain';
    render(<Viewport />);
    const strip = screen.getByTestId('pick-strip');
    expect(strip.textContent).toContain('Pick · Chain');
    expect(strip.textContent).not.toContain('selection only');
    expect(strip.querySelector('.ms-mode-strip__title')?.getAttribute('title')).toContain('selection only');

    fireEvent.click(screen.getByRole('button', { name: 'Exit Pick mode' }));
    expect(mocks.api.setActiveTool).toHaveBeenCalledWith(null);
  });

  it('renders concise waiting and empty states with original prose in tooltips', async () => {
    mocks.state.viewerReady = false;
    mocks.state.objects = [{ id: 'o1' }];
    const { rerender } = render(<Viewport />);
    const waiting = screen.getByRole('status');
    expect(waiting.textContent).toContain('Preparing 3D viewer');
    expect(waiting.textContent).toContain('Loading Mol* engine');
    expect(waiting.textContent).toContain('1 structure loaded');
    expect(waiting.querySelector('.ms-state')?.getAttribute('title')).toContain('#molstudio-viewport');

    mocks.state.viewerReady = true;
    mocks.state.objects = [];
    rerender(<Viewport />);
    expect(screen.getAllByText('No structure loaded')).toHaveLength(1);
    expect(document.querySelector('.ms-state__text')?.textContent).toBe('RCSB fetch or local PDB / mmCIF');

    fireEvent.click(screen.getByRole('button', { name: 'Fetch 1HSG' }));
    await waitFor(() => expect(mocks.api.fetchStructure).toHaveBeenCalledWith('1hsg'));
  });

  it('leaves the three bottom-right view control buttons untouched', () => {
    render(<Viewport />);
    const controls = screen.getByRole('group', { name: 'View controls' });
    const buttons = within(controls).getAllByRole('button');
    expect(buttons).toHaveLength(3);
    expect(buttons.map((b) => b.getAttribute('data-testid') ?? b.getAttribute('aria-label'))).toEqual([
      'focus-interactions',
      'mouse-preset',
      'Fit all in view',
    ]);
    for (const button of buttons) {
      expect(button.classList.contains('ms-vp-btn')).toBe(true);
      expect(button.querySelectorAll('svg')).toHaveLength(1);
      expect(button.textContent).toBe('');
    }
  });

  it('shows one Nothing shown yet text in NoRepsHint and runs cartoon command', async () => {
    mocks.state.objects = [{ id: 'o1' }];
    mocks.state.outliner = [{ kind: 'object', visible: true, activeReps: [] }];
    render(<Viewport />);

    expect(screen.getAllByText('Nothing shown yet')).toHaveLength(1);
    const action = screen.getByTestId('no-reps-show');
    expect(action.getAttribute('title')).toBe('Run show cartoon, polymer');
    fireEvent.click(action);
    await waitFor(() =>
      expect(mocks.api.executeCommand).toHaveBeenCalledWith('show cartoon, polymer'),
    );
  });

  it('keeps InteractionLegend chips inline-coloured with full type tooltips', () => {
    act(() => setInteractionTypes('overlay', ['Hydrogen Bond', 'Hydrophobic Contact']));
    render(<InteractionLegend />);
    const legend = screen.getByRole('group', { name: 'Interaction types' });
    const chips = legend.querySelectorAll<HTMLElement>('.ms-legend__chip');
    expect(chips.length).toBe(2);
    for (const chip of chips) {
      expect(chip.style.backgroundColor).not.toBe('');
      expect(chip.getAttribute('title')).toBeNull();
    }
    for (const item of legend.querySelectorAll('.ms-legend__item')) {
      expect(item.getAttribute('title')).toBeTruthy();
    }
  });
});
