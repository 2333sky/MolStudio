/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ObjectPanel } from '@/components/object-panel/ObjectPanel';
import type { OutlinerRow, RepKind } from '@/domain/types';

/**
 * Right-panel DOM contract: rows carry no counts, the panel hosts no selection
 * section or builder, and the C menu keeps PyMOL's scheme rows for every row
 * kind.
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
    showRep: vi.fn(async () => undefined),
    hideRep: vi.fn(async () => undefined),
    hideEverything: vi.fn(async () => undefined),
    deleteTarget: vi.fn(async () => undefined),
    deleteSelection: vi.fn(async () => undefined),
    renameSelection: vi.fn(async () => undefined),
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

  it('shows no residue or atom counts on any outliner row', () => {
    render(<ObjectPanel />);

    for (const rowId of ['obj:1hsg', 'sel:pocket', 'sele']) {
      const text = row(rowId).textContent ?? '';
      expect(text).not.toMatch(/\d+\s*res/);
      expect(text).not.toMatch(/atoms/);
      expect(within(row(rowId)).queryByTestId('sele-count')).toBeNull();
    }
  });

  it('keeps the colour dot inside the C letter', () => {
    render(<ObjectPanel />);

    const dot = row('obj:1hsg').querySelector('.ms-outliner__letter--color .ms-outliner__dot');
    expect(dot).not.toBeNull();
    expect(dot?.children).toHaveLength(0);
    expect(row('obj:1hsg').querySelector(':scope > .ms-outliner__dot')).toBeNull();
  });
});

describe('right panel sections', () => {
  beforeEach(() => {
    resetApi();
    setState();
  });

  afterEach(() => {
    cleanup();
  });

  it('renders no selection section, builder or save form', () => {
    render(<ObjectPanel />);

    const panel = screen.getByTestId('right-panel');
    expect(within(panel).queryByTestId('selection-builder')).toBeNull();
    expect(within(panel).queryByTestId('sele-clear')).toBeNull();
    expect(within(panel).queryByTestId('sele-save')).toBeNull();
    expect(within(panel).queryByTestId('sele-save-form')).toBeNull();
    expect(within(panel).queryByRole('button', { name: 'Clear selection' })).toBeNull();
    expect(within(panel).queryByRole('button', { name: 'Save as…' })).toBeNull();
  });

  it('keeps the (sele) row, the Properties section and the Results section', () => {
    render(<ObjectPanel />);

    expect(row('sele').textContent).toContain('(sele)');
    expect(screen.getByTestId('right-properties')).toBeTruthy();
    expect(screen.getByTestId('results-toggle')).toBeTruthy();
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

describe('right panel S/H/L/A menu contracts', () => {
  beforeEach(() => {
    resetApi();
    setState();
  });

  afterEach(() => {
    cleanup();
  });

  it('S menu marks representation rows as checkboxes reflecting shown reps', () => {
    render(<ObjectPanel />);
    fireEvent.click(
      within(row('obj:1hsg')).getByRole('button', { name: 'Show representation for 1hsg' }),
    );
    const menu = screen.getByRole('menu', { name: 'Show representation for 1hsg' });

    expect(within(menu).getByRole('menuitemcheckbox', { name: 'Cartoon' }).getAttribute('aria-checked')).toBe('true');
    expect(within(menu).getByRole('menuitemcheckbox', { name: 'Sticks' }).getAttribute('aria-checked')).toBe('false');
    expect(within(menu).getByRole('menuitem', { name: 'Everything' })).toBeTruthy();
    expect(within(menu).queryByRole('menuitemcheckbox', { name: 'Everything' })).toBeNull();
  });

  it('H menu lists only currently shown representations plus Hide everything and Clear labels', () => {
    render(<ObjectPanel />);
    fireEvent.click(within(row('obj:1hsg')).getByRole('button', { name: 'Hide for 1hsg' }));
    const menu = screen.getByRole('menu', { name: 'Hide for 1hsg' });

    expect(within(menu).getByRole('menuitem', { name: 'Hide everything' })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: 'Clear labels' })).toBeTruthy();
    expect(within(menu).getByRole('menuitem', { name: 'Cartoon' })).toBeTruthy();
    expect(within(menu).queryByRole('menuitem', { name: 'Sticks' })).toBeNull();
  });

  it('H menu omits the rep section cleanly when nothing is shown', () => {
    setState({
      outliner: [ALL_ROW, OBJECT_ROW, { ...NAMED_ROW }, SELE_ROW].map((r) =>
        r.id === 'obj:1hsg' ? { ...r, activeReps: [] as RepKind[] } : r,
      ),
    });
    render(<ObjectPanel />);
    fireEvent.click(within(row('obj:1hsg')).getByRole('button', { name: 'Hide for 1hsg' }));
    const menu = screen.getByRole('menu', { name: 'Hide for 1hsg' });

    const labels = within(menu).queryAllByRole('menuitem').map((el) => el.textContent);
    expect(labels).toEqual(['Hide everything', 'Clear labels']);
  });

  it('L menu lists Chains once without a duplicate Chain identifier row', () => {
    render(<ObjectPanel />);
    fireEvent.click(within(row('obj:1hsg')).getByRole('button', { name: 'Label for 1hsg' }));
    const menu = screen.getByRole('menu', { name: 'Label for 1hsg' });

    expect(within(menu).getAllByRole('menuitem', { name: 'Chains' })).toHaveLength(1);
    expect(within(menu).queryByRole('menuitem', { name: 'Chain identifier' })).toBeNull();
  });

  it('A menu Rename opens a Rename dialog and renames via set_name', async () => {
    render(<ObjectPanel />);
    fireEvent.click(within(row('obj:1hsg')).getByRole('button', { name: 'Action for 1hsg' }));
    const aDialog = screen.getByRole('dialog', { name: 'Actions for 1hsg' });
    expect(aDialog.querySelector('.ms-rename-form')).toBeNull();

    fireEvent.click(within(aDialog).getByRole('menuitem', { name: 'Rename…' }));
    const renameDialog = screen.getByRole('dialog', { name: 'Rename object' });
    const form = renameDialog.querySelector('form.ms-rename-form')!;
    const input = within(renameDialog).getByRole('textbox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'protein1' } });
    fireEvent.submit(form);

    await waitFor(() => {
      expect(mocks.api.executeCommand).toHaveBeenCalledWith('set_name 1hsg, protein1', 'gui');
    });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Rename object' })).toBeNull();
    });
  });

  it('A menu object Delete opens a confirm dialog instead of window.confirm', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    render(<ObjectPanel />);
    fireEvent.click(within(row('obj:1hsg')).getByRole('button', { name: 'Action for 1hsg' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Actions for 1hsg' })).getByRole('menuitem', { name: 'Delete' }));

    const confirmDialog = screen.getByRole('dialog', { name: 'Delete 1hsg' });
    expect(confirmDialog.textContent).toContain('Remove 1hsg and its representations?');
    expect(mocks.api.deleteTarget).not.toHaveBeenCalled();

    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Delete 1hsg' })).toBeNull();
    expect(mocks.api.deleteTarget).not.toHaveBeenCalled();

    fireEvent.click(within(row('obj:1hsg')).getByRole('button', { name: 'Action for 1hsg' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Actions for 1hsg' })).getByRole('menuitem', { name: 'Delete' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete 1hsg' })).getByRole('button', { name: 'Delete' }));

    await waitFor(() => {
      expect(mocks.api.deleteTarget).toHaveBeenCalledWith({ kind: 'object', objectId: '1hsg' });
    });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Delete 1hsg' })).toBeNull();
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });
});
