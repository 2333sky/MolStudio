import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ObjectPanel } from '@/components/object-panel/ObjectPanel';
import type { OutlinerRow, RepKind } from '@/domain/types';

/**
 * Right-panel DOM contract: rows carry no counts, the selection tools live in
 * the panel, and the C menu keeps PyMOL's scheme rows for every row kind.
 *
 * The store is mocked so the panel renders against a fixed view state without
 * booting a StudioSession or Mol*.
 */
const mocks = vi.hoisted(() => {
  const api = {
    clearSelection: vi.fn(async () => undefined),
    saveSelectionAs: vi.fn(async () => undefined),
    getSelectionPreview: vi.fn(() => ({ atomCount: 0, residueCount: 0 })),
    setRightCollapsed: vi.fn(),
    focusTarget: vi.fn(),
    executeCommand: vi.fn(async () => ({ status: 'ok' })),
    executeScript: vi.fn(async () => [{ status: 'ok' }]),
    colorRep: vi.fn(),
    clearRepColor: vi.fn(),
  };
  return { state: {} as Record<string, any>, api };
});

vi.mock('@/stores/studioStore', () => ({
  useStudio: (selector: (state: any) => unknown) => selector(mocks.state),
  studioApi: mocks.api,
  activeRepKinds: [],
}));

const SCHEME_ROWS = ['by element', 'by chain', 'by ss', 'by rep', 'spectrum', 'auto'];
const COLOR_GROUPS = [
  'reds',
  'greens',
  'blues',
  'yellows',
  'magentas',
  'cyans',
  'oranges',
  'tints',
  'grays',
];

const ALL_ROW: OutlinerRow = {
  id: 'all',
  kind: 'all',
  label: 'all',
  depth: 0,
  target: { kind: 'all' },
  visible: true,
  color: null,
  colorMixed: true,
  activeReps: ['cartoon'] as RepKind[],
  selectionActive: false,
};

const OBJECT_ROW: OutlinerRow = {
  id: 'obj:1hsg',
  kind: 'object',
  label: '1hsg',
  depth: 0,
  target: { kind: 'object', objectId: '1hsg' },
  visible: true,
  color: '#00ffff',
  colorMixed: false,
  activeReps: ['cartoon'] as RepKind[],
  selectionActive: false,
  atomCount: 2369,
  residueCount: 198,
};

const SELE_ROW: OutlinerRow = {
  id: 'sele',
  kind: 'selection',
  label: '(sele)',
  depth: 0,
  target: { kind: 'current-selection' },
  visible: true,
  color: null,
  colorMixed: false,
  activeReps: [] as RepKind[],
  selectionActive: true,
  atomCount: 45,
  residueCount: 1,
};

const NAMED_ROW: OutlinerRow = {
  id: 'sel:pocket',
  kind: 'named-selection',
  label: 'pocket',
  depth: 0,
  target: { kind: 'named-selection', selectionId: 'pocket' },
  visible: true,
  color: null,
  colorMixed: false,
  activeReps: [] as RepKind[],
  selectionActive: false,
  atomCount: 45,
  residueCount: 1,
  expression: 'resn "MK1"',
  highlighted: false,
};

function setState(overrides: Record<string, unknown> = {}): void {
  mocks.state = {
    outliner: [ALL_ROW, OBJECT_ROW, SELE_ROW, NAMED_ROW],
    namedSelections: [
      {
        id: 'pocket',
        name: 'pocket',
        expression: 'resn "MK1"',
        atomCount: 45,
        residueCount: 1,
        source: 'command',
        highlightEnabled: false,
      },
    ],
    objects: [{ id: '1hsg', name: '1hsg', chains: ['A', 'B'], hasPlddt: false, hasLigand: true }],
    selection: { atomCount: 45, residueCount: 1 },
    project: { name: 'demo', dirty: false },
    stats: { objects: 1, atoms: 2369, residues: 198 },
    results: [],
    activeResultId: null,
    overlays: [],
    rightCollapsed: false,
    ...overrides,
  };
}

function resetApi(): void {
  for (const fn of Object.values(mocks.api)) fn.mockClear();
}

function row(rowId: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(
    `[data-testid="outliner-row"][data-row-id="${rowId}"]`,
  );
  if (!element) throw new Error(`missing outliner row ${rowId}`);
  return element;
}

/** Labels of the C menu's own level (never a flyout's rows). */
function rootMenuLabels(dialog: HTMLElement): string[] {
  const level = dialog.querySelector('.ms-cmenu > .ms-cmenu__level');
  return Array.from(level?.querySelectorAll(':scope > [role="menuitem"]') ?? []).map(
    (item) => item.querySelector('.ms-cmenu__label')?.textContent ?? '',
  );
}

describe('right panel outliner', () => {
  beforeEach(() => {
    resetApi();
    setState();
  });

  afterEach(() => {
    cleanup();
  });

  it('shows no residue or atom counts on object and named-selection rows', () => {
    render(<ObjectPanel />);

    for (const rowId of ['obj:1hsg', 'sel:pocket']) {
      const text = row(rowId).textContent ?? '';
      expect(text).not.toMatch(/\d+\s*res/);
      expect(text).not.toMatch(/atoms/);
      expect(within(row(rowId)).queryByTestId('sele-count')).toBeNull();
    }

    // (sele) keeps the count the e2e contract reads.
    expect(within(row('sele')).getByTestId('sele-count').textContent).toBe('1 res · 45 atoms');
  });

  it('keeps the colour dot inside the C letter', () => {
    render(<ObjectPanel />);

    const dot = row('obj:1hsg').querySelector('.ms-outliner__letter--color .ms-outliner__dot');
    expect(dot).not.toBeNull();
    expect(dot?.children).toHaveLength(0);
    expect(row('obj:1hsg').querySelector(':scope > .ms-outliner__dot')).toBeNull();
  });
});

describe('right panel selection tools', () => {
  beforeEach(() => {
    resetApi();
    setState();
  });

  afterEach(() => {
    cleanup();
  });

  it('hosts the selection builder next to the outliner', () => {
    render(<ObjectPanel />);

    const panel = screen.getByTestId('right-panel');
    expect(within(panel).getByTestId('selection-builder')).toBeTruthy();
    expect(within(panel).getByTestId('builder-apply')).toBeTruthy();
  });

  it('clears the selection from the panel', async () => {
    render(<ObjectPanel />);

    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
    await waitFor(() => expect(mocks.api.clearSelection).toHaveBeenCalledTimes(1));
  });

  it('saves the current selection under a name', async () => {
    render(<ObjectPanel />);

    fireEvent.click(screen.getByRole('button', { name: 'Save as…' }));
    const form = screen.getByTestId('sele-save-form');

    fireEvent.submit(form);
    expect((await within(form).findByRole('alert')).textContent).toContain(
      'Enter a name for the selection.',
    );
    expect(mocks.api.saveSelectionAs).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId('sele-save-name'), { target: { value: 'binding_site' } });
    fireEvent.submit(form);
    await waitFor(() => expect(mocks.api.saveSelectionAs).toHaveBeenCalledWith('binding_site'));
    await waitFor(() => expect(screen.queryByTestId('sele-save-form')).toBeNull());
  });

  it('disables both actions while nothing is selected', () => {
    setState({
      outliner: [ALL_ROW, OBJECT_ROW],
      selection: { atomCount: 0, residueCount: 0 },
    });
    render(<ObjectPanel />);

    expect((screen.getByRole('button', { name: 'Clear selection' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Save as…' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('right panel C menu parity', () => {
  beforeEach(() => {
    resetApi();
    setState();
  });

  afterEach(() => {
    cleanup();
  });

  for (const [rowId, name] of [
    ['obj:1hsg', 'Color for 1hsg'],
    ['sele', 'Color for (sele)'],
    ['all', 'Color for all'],
  ] as const) {
    it(`offers the PyMOL schemes and nine colour groups on the ${rowId} row`, () => {
      render(<ObjectPanel />);

      fireEvent.click(within(row(rowId)).getByRole('button', { name }));
      const dialog = screen.getByRole('dialog', { name });
      const labels = rootMenuLabels(dialog);

      for (const scheme of SCHEME_ROWS) expect(labels).toContain(scheme);
      for (const group of COLOR_GROUPS) expect(labels).toContain(group);

      cleanup();
    });
  }

  it('opens the by-chain scheme rows for an object row', () => {
    render(<ObjectPanel />);

    fireEvent.click(within(row('obj:1hsg')).getByRole('button', { name: 'Color for 1hsg' }));
    const dialog = screen.getByRole('dialog', { name: 'Color for 1hsg' });

    fireEvent.click(dialog.querySelector<HTMLElement>('[data-node-id="by-chain"]')!);
    expect(dialog.querySelector('[data-node-id="chain-all"]')).not.toBeNull();
    expect(dialog.querySelector('[data-node-id="chainbow"]')).not.toBeNull();
  });

  it('disables pLDDT for an object without the data', () => {
    render(<ObjectPanel />);

    fireEvent.click(within(row('obj:1hsg')).getByRole('button', { name: 'Color for 1hsg' }));
    const dialog = screen.getByRole('dialog', { name: 'Color for 1hsg' });

    fireEvent.click(dialog.querySelector<HTMLElement>('[data-node-id="spectrum"]')!);
    const plddt = dialog.querySelector<HTMLButtonElement>('[data-node-id="sp-plddt"]');
    expect(plddt).not.toBeNull();
    expect(plddt?.disabled).toBe(true);
  });
});
