/** @vitest-environment jsdom */
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INTERACTION_TYPE_ORDER,
  INTERACTION_TYPE_SHORT,
  interactionColor,
} from '@/app/interactionColors';
import {
  clearInteractionTypes,
  resetInteractionTypes,
  setInteractionTypes,
} from '@/app/interactionTypes';

/**
 * Interaction legend contract: it explains the interaction line colors only
 * while contacts are drawn, as one chip + short label per type in Mol*'s own
 * legend order — no card, no heading, no prose.
 *
 * The store is mocked so the viewport can be rendered without booting a
 * StudioSession or Mol*; the interaction-type publishers are the real shared
 * module, because publishing is exactly what the legend reacts to.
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

import { InteractionLegend } from '@/components/viewport/InteractionLegend';
import { Viewport } from '@/components/viewport/Viewport';

/** jsdom normalises colors to `rgb(r, g, b)`; compare them without spacing. */
function rgb(hex: string): string {
  const value = parseInt(hex.slice(1), 16);
  return `rgb(${(value >> 16) & 255},${(value >> 8) & 255},${value & 255})`;
}

function legendItems(): HTMLElement[] {
  const legend = screen.getByRole('group', { name: 'Interaction types' });
  return Array.from(legend.querySelectorAll<HTMLElement>('.ms-legend__item'));
}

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
  resetInteractionTypes();
});

describe('interaction legend', () => {
  it('renders nothing while no interaction type is drawn', () => {
    const { container } = render(<InteractionLegend />);

    expect(container.firstChild).toBeNull();
    expect(screen.queryByRole('group', { name: 'Interaction types' })).toBeNull();
  });

  it('renders one chip and one short label per type, in Mol* legend order', () => {
    // Published out of order on purpose: the legend follows INTERACTION_TYPE_ORDER.
    const published = ['Cation-Pi Interaction', 'Hydrophobic Contact', 'Hydrogen Bond'];
    act(() => setInteractionTypes('overlay', published));
    render(<InteractionLegend />);

    const expected = INTERACTION_TYPE_ORDER.filter((type) => published.includes(type));
    const items = legendItems();

    expect(items.map((item) => item.textContent)).toEqual(
      expected.map((type) => INTERACTION_TYPE_SHORT[type]),
    );
    // The full Mol* type name stays in the tooltip, never in the row.
    expect(items.map((item) => item.getAttribute('title'))).toEqual(expected);

    expect(items).toHaveLength(expected.length);
    for (const [index, item] of items.entries()) {
      const chips = item.querySelectorAll<HTMLElement>('.ms-legend__chip');
      expect(chips).toHaveLength(1);
      expect(chips[0].style.backgroundColor.replace(/\s/g, '')).toBe(
        rgb(interactionColor(expected[index])),
      );
    }
  });

  it('re-renders when a source publishes a new set', () => {
    act(() => setInteractionTypes('focus', ['Hydrogen Bond']));
    render(<InteractionLegend />);
    expect(legendItems().map((item) => item.textContent)).toEqual(['H-bond']);

    // The union of both sources, still in Mol* legend order.
    act(() => setInteractionTypes('overlay', ['Pi Stacking', 'Ionic Interaction']));
    expect(legendItems().map((item) => item.textContent)).toEqual(['H-bond', 'Ionic', 'π-stacking']);

    act(() => clearInteractionTypes('overlay'));
    expect(legendItems().map((item) => item.textContent)).toEqual(['H-bond']);

    act(() => clearInteractionTypes('focus'));
    expect(screen.queryByRole('group', { name: 'Interaction types' })).toBeNull();
  });

  it('stays a legend: no dialog, no buttons, no heading', () => {
    act(() => setInteractionTypes('overlay', ['Hydrogen Bond', 'Halogen Bond']));
    const { container } = render(<InteractionLegend />);
    const legend = screen.getByRole('group', { name: 'Interaction types' });

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(within(legend).queryAllByRole('button')).toHaveLength(0);
    expect(container.querySelectorAll('h1, h2, h3, h4, h5, h6')).toHaveLength(0);
    expect(legend.textContent).toBe('H-bondHalogen');
  });
});

describe('viewport mount', () => {
  it('shows the legend in the viewport only while interactions are drawn', () => {
    const { container } = render(<Viewport />);
    expect(container.querySelector('[data-testid="interaction-legend"]')).toBeNull();

    act(() => setInteractionTypes('overlay', ['Hydrogen Bond']));
    const legend = container.querySelector('[data-testid="interaction-legend"]');
    expect(legend).not.toBeNull();
    expect(legend!.getAttribute('aria-label')).toBe('Interaction types');
    expect(legend!.textContent).toBe('H-bond');
  });
});
