/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MousePointer } from 'lucide-react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClippingPanel } from '@/components/panels/ClippingPanel';
import { InteractionsPanel } from '@/components/panels/InteractionsPanel';
import { MorePanel } from '@/components/panels/MorePanel';
import { PickPanel } from '@/components/panels/PickPanel';
import { RecipesPanel } from '@/components/panels/RecipesPanel';
import { SuperposePanel } from '@/components/panels/SuperposePanel';
import { ToolPanel } from '@/components/panels/ToolPanel';

const mocks = vi.hoisted(() => ({
  state: {} as Record<string, any>,
  api: {
    openToolPanel: vi.fn(),
    setPickGranularity: vi.fn(),
    setActiveTool: vi.fn(),
    cancelMeasure: vi.fn(),
    setSequenceVisible: vi.fn(),
    previewSuperpose: vi.fn(),
    applySuperpose: vi.fn(async () => null),
    restoreCoordinates: vi.fn(async () => undefined),
    setClipping: vi.fn(),
    fitClippingToSelection: vi.fn(async () => undefined),
    runInteractions: vi.fn(async () => undefined),
    runRecipe: vi.fn(async () => undefined),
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

beforeEach(() => {
  vi.clearAllMocks();
  Object.keys(mocks.state).forEach((key) => delete mocks.state[key]);
  Object.assign(mocks.state, {
    activeTool: null,
    measurePicks: [],
    sequenceVisible: true,
    pickGranularity: 'residue',
    objects: [],
    selection: { atomCount: 0, residueCount: 0 },
    recipes: [],
  });
  mocks.api.previewSuperpose.mockReturnValue({
    ok: true,
    pairCount: 3,
    rejected: 1,
    rmsdBefore: 2.5,
    rmsdAfter: 0.5,
    alignedResidues: 10,
    chainPair: ['A', 'B'],
    matchedPairs: [
      { mobileKey: 'A/1/CA', referenceKey: 'B/1/CA' },
      { mobileKey: 'A/2/CA', referenceKey: 'B/2/CA' },
      { mobileKey: 'A/3/CA', referenceKey: 'B/3/CA' },
    ],
    warnings: ['Only 3 pairs matched'],
  });
  mocks.api.runInteractions.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe('PickPanel granularity tiles', () => {
  it('renders four icon+label tiles keeping exact accessible names and selection behavior', () => {
    render(<PickPanel />);
    const dialog = screen.getByRole('dialog', { name: 'Pick panel' });
    const tiles = Array.from(dialog.querySelectorAll('.ms-pick-tile'));

    expect(tiles.map((tile) => tile.textContent)).toEqual(['Atom', 'Residue', 'Chain', 'Object']);
    for (const tile of tiles) {
      expect(tile.getAttribute('aria-pressed')).not.toBeNull();
      expect(tile.querySelector('.ms-pick-tile__icon svg')).not.toBeNull();
    }
    expect(within(dialog).getAllByRole('button')).toHaveLength(5);

    fireEvent.click(screen.getByRole('button', { name: 'Atom' }));
    expect(mocks.api.setPickGranularity).toHaveBeenCalledWith('atom');
    expect(mocks.api.openToolPanel).toHaveBeenCalledWith(null);
  });
});

describe('SuperposePanel workflow connector and KPI preview', () => {
  const twoObjects = [
    { id: 'mob', name: '1abc', atomCount: 1200, superposed: false },
    { id: 'ref', name: '2def', atomCount: 1180, superposed: false },
  ];

  it('swaps Move/Onto slots, previews KPI tiles with retention meter, and collapses pair list', () => {
    mocks.state.objects = twoObjects;
    const { container } = render(<SuperposePanel />);

    const steps = Array.from(container.querySelectorAll('.ms-superpose-slot__step')).map(
      (el) => el.textContent,
    );
    expect(steps).toEqual(['1', '2']);

    const mobileSelect = container.querySelector('#superpose-mobile') as HTMLSelectElement;
    const referenceSelect = container.querySelector('#superpose-reference') as HTMLSelectElement;
    expect(mobileSelect.value).toBe('mob');
    expect(referenceSelect.value).toBe('ref');

    fireEvent.click(screen.getByRole('button', { name: 'Swap mobile and reference' }));
    expect(mobileSelect.value).toBe('ref');
    expect(referenceSelect.value).toBe('mob');

    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    const preview = screen.getByTestId('superpose-preview');
    const labels = Array.from(preview.querySelectorAll('.ms-p1-stat__label')).map(
      (el) => el.textContent,
    );
    expect(labels).toEqual(
      expect.arrayContaining(['RMSD before', 'RMSD after', 'Pairs', 'Rejected', 'Aligned residues']),
    );
    expect(
      preview.querySelector('.ms-superpose-kpi--after .ms-p1-stat__value')?.textContent,
    ).toBe('0.500 Å');
    expect(preview.textContent).toContain('2.500 Å');

    expect(container.querySelector('.ms-meter-row')?.textContent).toBe('Pair retention75%');
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('75');

    const details = screen.getByTestId('superpose-pair-list') as HTMLDetailsElement;
    expect(details.tagName).toBe('DETAILS');
    expect(details.open).toBe(false);
    expect(details.querySelector('.ms-count-badge')?.textContent).toBe('3');
    expect(within(details).getByText('A/1/CA')).toBeTruthy();
  });

  it('counts live explicit atom-pair lines excluding comments and blanks', () => {
    mocks.state.objects = twoObjects;
    const { container } = render(<SuperposePanel />);

    fireEvent.change(container.querySelector('#superpose-method') as HTMLSelectElement, {
      target: { value: 'explicit' },
    });
    expect(container.querySelector('.ms-pair-count')?.textContent).toBe('0 pairs');

    const textarea = container.querySelector('#superpose-pairs') as HTMLTextAreaElement;
    fireEvent.change(textarea, {
      target: { value: '# comment\nA/1/CA => B/1/CA\n\nA/2/CA -> B/2/CA\n' },
    });
    expect(container.querySelector('.ms-pair-count')?.textContent).toBe('2 pairs');
  });
});

describe('ClippingPanel cross-section diagram and slab presets', () => {
  it('draws an accessible slab cross-section with preset and double-click reset controls', () => {
    mocks.state.objects = [{ id: 'o1', name: '1abc', atomCount: 1200 }];
    mocks.state.clipping = { enabled: true, mode: 'slab', near: 6, far: 16 };
    const { container } = render(<ClippingPanel />);

    const diagram = screen.getByTestId('clipping-diagram');
    expect(diagram.getAttribute('role')).toBe('img');
    expect(diagram.getAttribute('aria-label')).toBe(
      'Slab clipping: keep 10 Å slice from 6 to 16 Å',
    );

    expect(container.querySelector('[data-clip-mode="slab"]')?.getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(container.querySelector('.ms-slab-bar__value')?.textContent).toBe('10 Å');

    const presets = within(screen.getByRole('group', { name: 'Slab thickness presets' })).getAllByRole(
      'button',
    );
    expect(presets.map((btn) => btn.getAttribute('aria-pressed'))).toEqual([
      'false',
      'false',
      'true',
      'false',
    ]);

    fireEvent.click(screen.getByRole('button', { name: '20 Å' }));
    expect(mocks.api.setClipping).toHaveBeenLastCalledWith({
      enabled: true,
      mode: 'slab',
      near: 1,
      far: 21,
    });

    fireEvent.doubleClick(container.querySelector('#clipping-near') as HTMLInputElement);
    expect(mocks.api.setClipping).toHaveBeenLastCalledWith({
      enabled: true,
      mode: 'slab',
      near: 5,
      far: 21,
    });
  });
});

describe('InteractionsPanel NumberInput cutoff and color legend', () => {
  beforeEach(() => {
    mocks.state.objects = [{ id: 'o1', name: '1abc', atomCount: 1200, hasLigand: true }];
    mocks.state.selection = { atomCount: 236, residueCount: 12 };
  });

  it('runs valid cutoff on Enter and button click, rejects invalid drafts once', async () => {
    const { container } = render(<InteractionsPanel />);

    expect(container.querySelector('.ms-tool-stat__value')?.textContent).toBe(
      '(sele) · 236 atoms',
    );
    expect(container.querySelectorAll('.ms-legend-strip__item')).toHaveLength(4);
    expect(screen.getByRole('group', { name: 'Cutoff presets' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '5 Å' }));
    const input = screen.getByRole('spinbutton', { name: 'Cutoff' }) as HTMLInputElement;
    expect(input.value).toBe('5');
    expect(screen.getByRole('button', { name: '5 Å' }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyUp(input, { key: 'Enter' });
    await waitFor(() => expect(mocks.api.runInteractions).toHaveBeenCalledTimes(1));
    expect(mocks.api.runInteractions).toHaveBeenLastCalledWith({ cutoff: 5 });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Analyze interactions' })).toBeTruthy(),
    );

    fireEvent.change(input, { target: { value: '99' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyUp(input, { key: 'Enter' });
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(mocks.api.runInteractions).toHaveBeenCalledTimes(1);

    fireEvent.change(input, { target: { value: '3.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Analyze interactions' }));
    await waitFor(() => expect(mocks.api.runInteractions).toHaveBeenCalledTimes(2));
    expect(mocks.api.runInteractions).toHaveBeenLastCalledWith({ cutoff: 3.5 });
  });
});

describe('RecipesPanel category filter and badges', () => {
  it('filters recipes by category with Astryx badges and keeps full reasons accessible', () => {
    mocks.state.recipes = [
      {
        id: 'pub',
        title: 'Publication view',
        category: 'publication',
        description: 'Clean cartoon overview for figures.',
        available: true,
      },
      {
        id: 'pocket',
        title: 'Ligand pocket view',
        category: 'ligand',
        description: 'Frame and highlight the ligand pocket.',
        available: true,
      },
      {
        id: 'conf',
        title: 'Confidence coloring',
        category: 'confidence',
        description: 'Color by B-factor or pLDDT.',
        available: false,
        reason: 'Requires per-atom pLDDT values in the structure',
      },
    ];
    const { container } = render(<RecipesPanel />);

    expect(container.querySelectorAll('[data-recipe-id]')).toHaveLength(3);
    expect(container.querySelectorAll('.ms-recipe__badge')).toHaveLength(3);

    const categoryGroup = screen.getByRole('group', { name: 'Recipe categories' });
    fireEvent.click(within(categoryGroup).getByRole('button', { name: 'Publication' }));
    expect(container.querySelectorAll('[data-recipe-id]')).toHaveLength(1);
    expect(container.querySelector('[data-recipe-id="pub"]')).not.toBeNull();

    fireEvent.click(within(categoryGroup).getByRole('button', { name: 'Publication' }));
    expect(container.querySelectorAll('[data-recipe-id]')).toHaveLength(3);

    fireEvent.click(screen.getByRole('button', { name: 'Run Publication view' }));
    expect(mocks.api.runRecipe).toHaveBeenCalledWith('pub');

    const unavailable = container.querySelector('[data-recipe-id="conf"]')!;
    expect(unavailable.getAttribute('title')).toBe('Color by B-factor or pLDDT.');
    const reason = unavailable.querySelector('.ms-recipe__reason')!;
    expect(reason.getAttribute('title')).toBe('Requires per-atom pLDDT values in the structure');
    expect(reason.textContent).toContain('Requires per-atom pLDDT values in the structure');
  });
});

describe('MorePanel category chips and compact rows', () => {
  it('filters by category chip, shows count badge, and resets via Clear filters', () => {
    render(<MorePanel />);

    expect(screen.getByRole('region', { name: 'View' })).toBeTruthy();
    const categoryGroup = screen.getByRole('group', { name: 'Filter by category' });
    const analysisChip = within(categoryGroup).getByRole('button', { name: 'Analysis' });

    fireEvent.click(analysisChip);
    expect(analysisChip.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('region', { name: 'Analysis' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'View' })).toBeNull();

    const items = document.querySelectorAll('[data-more-id]');
    expect(items.length).toBeGreaterThan(0);
    expect(
      document.querySelector('.ms-more-summary .ms-count-badge')?.textContent,
    ).toBe(String(items.length));
    for (const item of items) {
      const text = item.querySelector('.ms-more-item__text');
      const label = item.querySelector('.ms-more-item__label');
      expect(text?.textContent).toBe(label?.textContent);
      expect((item as HTMLElement).title.length).toBeGreaterThan(0);
    }

    fireEvent.click(analysisChip);
    expect(screen.getByRole('region', { name: 'View' })).toBeTruthy();

    fireEvent.click(analysisChip);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search tools and analyses' }), {
      target: { value: 'zzzz-no-such-tool' },
    });
    expect(screen.getByTestId('more-empty')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByRole('region', { name: 'View' })).toBeTruthy();
  });
});

describe('ToolPanel footer note tooltip', () => {
  it('sets title on string footer notes for full-text hover access', () => {
    const { container } = render(
      <ToolPanel toolId="pick" title="Pick" icon={MousePointer} note="Short footer note">
        <div>Body</div>
      </ToolPanel>,
    );
    const note = container.querySelector('.ms-tool-panel__note')!;
    expect(note.textContent).toBe('Short footer note');
    expect(note.getAttribute('title')).toBe('Short footer note');
  });
});
