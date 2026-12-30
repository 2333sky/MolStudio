/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LeftToolRail } from '@/components/left-rail/LeftToolRail';
import { ResultsSection } from '@/components/results/ResultsSection';
import { SequenceBar } from '@/components/sequence/SequenceBar';

const mocks = vi.hoisted(() => ({
  state: {} as Record<string, any>,
  api: {
    exportResultCsv: vi.fn(),
    exportResultAudit: vi.fn(),
    saveResultSelection: vi.fn(async () => undefined),
    showResultSticks: vi.fn(async () => undefined),
    deleteResult: vi.fn(async () => undefined),
    setActiveResult: vi.fn(),
    highlightResultRow: vi.fn(),
    focusResultRow: vi.fn(async () => undefined),
    addResultRowToSelection: vi.fn(async () => undefined),
    toggleOverlay: vi.fn(),
    toggleOverlayLabels: vi.fn(),
    deleteOverlay: vi.fn(async () => undefined),
    selectTarget: vi.fn(async () => undefined),
    focusTarget: vi.fn(async () => undefined),
    setSequenceVisible: vi.fn(),
    setActiveTool: vi.fn(),
    openToolPanel: vi.fn(),
    cancelMeasure: vi.fn(),
  },
}));

vi.mock('@/stores/studioStore', () => ({
  useStudio: (selector: (state: any) => unknown) => selector(mocks.state),
  studioApi: mocks.api,
}));

beforeAll(() => {
  (globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

afterEach(() => {
  cleanup();
});

describe('ResultsSection sorting, filtering, and compact status', () => {
  const makeResults = () => [
    {
      id: 'r1',
      tool: 'interactions',
      title: 'Interactions (4.0 Å)',
      subtitle: 'Ligand contacts',
      status: 'ready',
      columns: [
        { key: 'interaction', label: 'Type', align: 'left' },
        { key: 'distance', label: 'Distance', align: 'right' },
      ],
      rows: [
        { id: 'row-a', values: { interaction: 'Hydrogen Bond', distance: 2.63 } },
        { id: 'row-b', values: { interaction: 'Ionic Interaction', distance: 2.1 } },
      ],
      warnings: ['Cutoff 4.0 Å applied'],
      canExportCsv: true,
      canSaveSelection: true,
      canShowSticks: true,
    },
    {
      id: 'r2',
      tool: 'interactions',
      title: 'Second result',
      subtitle: '',
      status: 'ready',
      columns: [{ key: 'interaction', label: 'Type', align: 'left' }],
      rows: [{ id: 'row-c', values: { interaction: 'Pi Stacking' } }],
      warnings: [],
      canExportCsv: true,
      canSaveSelection: true,
      canShowSticks: true,
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    Object.keys(mocks.state).forEach((key) => delete mocks.state[key]);
    Object.assign(mocks.state, {
      results: makeResults(),
      activeResultId: 'r1',
      overlays: [],
    });
  });

  it('keeps default row order, sorts on header click, and filters with count feedback', () => {
    const { container } = render(<ResultsSection />);
    const panel = screen.getByTestId('results-panel');

    const bodyRows = () => Array.from(panel.querySelectorAll('tbody tr'));
    expect(bodyRows()).toHaveLength(2);
    expect(bodyRows()[0].querySelectorAll('td')).toHaveLength(3);
    expect(bodyRows()[0].textContent).toContain('2.63 Å');

    const sortButton = screen.getByRole('button', { name: 'Distance' });
    fireEvent.click(sortButton);
    expect(bodyRows()[0].textContent).toContain('2.10 Å');
    expect(container.querySelector('th[aria-sort="ascending"]')).not.toBeNull();

    fireEvent.click(sortButton);
    expect(bodyRows()[0].textContent).toContain('2.63 Å');
    expect(container.querySelector('th[aria-sort="descending"]')).not.toBeNull();

    const filterInput = screen.getByRole('searchbox', { name: 'Filter result rows' });
    fireEvent.change(filterInput, { target: { value: 'ionic' } });
    expect(bodyRows()).toHaveLength(1);
    expect(bodyRows()[0].textContent).toContain('Ionic Interaction');
    expect(container.querySelector('.ms-results__filter-count')?.textContent).toBe('1/2');

    fireEvent.change(filterInput, { target: { value: 'no-match-xyz' } });
    expect(bodyRows()).toHaveLength(0);
    expect(screen.getByText('No rows match the filter')).toBeTruthy();
  });

  it('resets sort and filter when activeResultId changes via rerender', () => {
    const { rerender } = render(<ResultsSection />);
    fireEvent.click(screen.getByRole('button', { name: 'Distance' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter result rows' }), {
      target: { value: 'ionic' },
    });

    mocks.state.activeResultId = 'r2';
    rerender(<ResultsSection />);

    const panel = screen.getByTestId('results-panel');
    expect(panel.querySelector('th[aria-sort]')).toBeNull();
    expect(
      (within(panel).getByRole('searchbox', { name: 'Filter result rows' }) as HTMLInputElement)
        .value,
    ).toBe('');
    expect(panel.querySelectorAll('tbody tr')).toHaveLength(1);
  });

  it('keeps Stale text and full stale sentence for queries while showing concise banner', () => {
    mocks.state.results = [{ ...makeResults()[0], status: 'stale' }];
    render(<ResultsSection />);
    const panel = screen.getByTestId('results-panel');

    expect(panel.textContent).toContain('Stale');
    expect(panel.textContent).toContain(
      'Structure or selection changed — re-run the tool to refresh.',
    );
    expect(panel.querySelector('.ms-results__banner-text')?.textContent).toBe('Re-run to refresh');
  });

  it('collapses analysis notes in a closed details without role=alert and keeps CSV button name', () => {
    render(<ResultsSection />);
    const panel = screen.getByTestId('results-panel');
    const notes = panel.querySelector('.ms-results__notes') as HTMLDetailsElement;

    expect(notes.tagName).toBe('DETAILS');
    expect(notes.open).toBe(false);
    expect(notes.querySelector('[role="alert"]')).toBeNull();
    expect(notes.textContent).toContain('Cutoff 4.0 Å applied');
    expect(screen.queryAllByRole('alert')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'CSV' }));
    expect(mocks.api.exportResultCsv).toHaveBeenCalledWith('r1');
  });
});

describe('SequenceBar selection range bars and chain meters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.keys(mocks.state).forEach((key) => delete mocks.state[key]);
    Object.assign(mocks.state, {
      activeTool: null,
      selection: { atomCount: 45, residueCount: 3 },
      objects: [{ id: 'o1', name: '1hsg', chains: ['A', 'B'] }],
      chains: [
        { objectId: 'o1', chain: 'A', atomCount: 885, selectedAtomCount: 45 },
        { objectId: 'o1', chain: 'B', atomCount: 120, selectedAtomCount: 0 },
      ],
      sequences: [
        {
          objectId: 'o1',
          chain: 'A',
          residues: [
            { resi: '1', resn: 'ALA', code: 'A', polymer: true, selected: true, hovered: false },
            { resi: '2', resn: 'CYS', code: 'C', polymer: true, selected: true, hovered: false },
            { resi: '3', resn: 'ASP', code: 'D', polymer: true, selected: false, hovered: false },
            { resi: '4', resn: 'GLY', code: 'G', polymer: true, selected: true, hovered: false },
          ],
        },
        {
          objectId: 'o1',
          chain: 'B',
          residues: [
            { resi: '101', resn: 'LIG', code: 'L', polymer: false, selected: false, hovered: false },
          ],
        },
      ],
    });
  });

  it('renders chain ratio meters, selection range bars, and ligand pitch markers without extra text', () => {
    const { container } = render(<SequenceBar />);

    const headerChainA = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.ms-seq__chain'),
    ).find((btn) => btn.textContent === 'A')!;
    expect(headerChainA.textContent).toBe('A');
    expect(headerChainA.getAttribute('title')).toBe('Chain A · 45/885 atoms');
    expect(headerChainA.getAttribute('aria-pressed')).toBe('true');
    expect(headerChainA.style.getPropertyValue('--ms-chain-sel')).toBe('0.75');

    expect(container.querySelectorAll('.ms-seq__row')).toHaveLength(2);
    const bars = container.querySelectorAll('.ms-seq__sel-bar');
    expect(bars).toHaveLength(3);
    for (const bar of bars) {
      expect(bar.parentElement?.classList.contains('ms-seq__cell')).toBe(true);
      expect(bar.textContent).toBe('');
    }

    expect(container.querySelectorAll('.ms-seq__residue.is-ligand')).toHaveLength(1);
    const rowChainA = container.querySelector('.ms-seq__row-chain') as HTMLButtonElement;
    expect(rowChainA.getAttribute('aria-pressed')).toBe('true');
    expect(rowChainA.textContent).toBe('A');

    expect(screen.getByTitle('Focus the selection').textContent).toContain('(sele) 3 res · 45 atoms');
  });

  it('keeps plain-click then Shift-click range selection behavior', () => {
    render(<SequenceBar />);
    fireEvent.click(screen.getByRole('button', { name: 'ALA A:1' }));
    expect(mocks.api.selectTarget).toHaveBeenLastCalledWith(
      expect.objectContaining({ expression: expect.stringContaining('resi') }),
      'replace',
    );

    fireEvent.click(screen.getByRole('button', { name: 'ASP A:3' }), { shiftKey: true });
    expect(mocks.api.selectTarget).toHaveBeenLastCalledWith(
      expect.objectContaining({ expression: expect.stringContaining('1-3') }),
      'replace',
    );
  });
});

describe('LeftToolRail native tooltips and state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.keys(mocks.state).forEach((key) => delete mocks.state[key]);
    Object.assign(mocks.state, {
      activeTool: null,
      toolPanel: null,
      overlays: [],
      sequenceVisible: true,
      measurePicks: [],
      pickGranularity: 'atom',
    });
  });

  it('gives every rail button a native title equal to its label and no custom tooltip portal', () => {
    const { container } = render(<LeftToolRail />);
    const buttons = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[data-rail-tool]'),
    );
    expect(buttons.length).toBeGreaterThanOrEqual(8);

    for (const button of buttons) {
      expect(button.getAttribute('title')).toBeTruthy();
      expect(button.getAttribute('title')).toBe(button.getAttribute('aria-label'));
      expect(button.getAttribute('aria-pressed')).not.toBeNull();
      const icon = button.querySelector('svg')!;
      expect(icon.getAttribute('width')).toBe('16');
      expect(icon.getAttribute('stroke-width')).toBe('1.5');
    }

    const pick = screen.getByRole('button', { name: /^Pick \(Atom\)/ });
    fireEvent.mouseEnter(pick);
    fireEvent.mouseOver(pick);
    pick.focus();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    expect(document.querySelector('.ms-tooltip')).toBeNull();

    const seqButton = container.querySelector('[data-rail-tool="sequence"]') as HTMLButtonElement;
    expect(seqButton.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(seqButton);
    expect(mocks.api.setSequenceVisible).toHaveBeenCalledWith(false);
  });
});
