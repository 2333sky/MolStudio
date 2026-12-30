/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Header } from '@/components/header/Header';
import { OpenMenuContent } from '@/components/header/OpenMenuContent';
import { installEscapeStack } from '@/app/escapeStack';
import { useUiStore } from '@/app/uiStore';

const mocks = vi.hoisted(() => ({
  state: {
    project: { name: 'demo', dirty: false },
    canUndo: true,
    canRedo: true,
  },
  api: {
    newProject: vi.fn(async () => undefined),
    fetchStructure: vi.fn(async (_id: string) => ({ status: 'ok', message: '' })),
    undo: vi.fn(async () => ({ status: 'ok', message: '' })),
    redo: vi.fn(async () => ({ status: 'ok', message: '' })),
    saveProject: vi.fn(async () => undefined),
    loadFile: vi.fn(async () => ({ status: 'ok', message: '' })),
    openProjectFile: vi.fn(async () => undefined),
    openProjectPackageFile: vi.fn(async () => undefined),
    exportProjectPackage: vi.fn(async (_options?: { allowIncomplete?: boolean; recomputeMissing?: boolean }) => undefined),
    planProjectPackageExport: vi.fn(async () => [] as Array<{ fieldKey: string; kind: 'es' | 'mlp'; usedBy: string[] }>),
    exportPml: vi.fn(() => ''),
    exportEventLog: vi.fn(() => '{}'),
    importPml: vi.fn(async () => []),
  },
}));

vi.mock('@/stores/studioStore', () => ({
  useStudio: (selector: (state: typeof mocks.state) => unknown) => selector(mocks.state),
  studioApi: mocks.api,
}));

const FILES_ITEMS = [
  'Open structure…',
  'Open project…',
  'Open project package…',
  'Export project package…',
  'New project',
] as const;

const SESSION_ITEMS = ['Export PML', 'Export event log', 'Import PML…'] as const;

describe('Header shell chrome and package export preflight', () => {
  let disposeEscape: () => void = () => undefined;

  beforeAll(() => {
    disposeEscape = installEscapeStack();
  });

  afterAll(() => {
    disposeEscape();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.project = { name: 'demo', dirty: false };
    mocks.state.canUndo = true;
    mocks.state.canRedo = true;
    mocks.api.fetchStructure.mockImplementation(async () => ({ status: 'ok', message: '' }));
    mocks.api.planProjectPackageExport.mockResolvedValue([]);
    mocks.api.exportProjectPackage.mockResolvedValue(undefined);
    useUiStore.setState({ paletteOpen: false, notice: null, inlineError: null });
  });

  afterEach(() => {
    cleanup();
  });

  it('header search uses Kbd keycap, palette wiring, and concise action tooltips', async () => {
    const { rerender } = render(<Header />);

    const header = screen.getByTestId('header');
    const brand = header.querySelector('.ms-brand-mark');
    expect(brand).not.toBeNull();
    expect(brand?.getAttribute('aria-hidden')).toBe('true');

    const searchBtn = screen.getByRole('button', { name: 'Search structures, tools and commands' });
    expect(searchBtn.getAttribute('title')).toBe('Search (Ctrl/⌘ K)');
    const kbdWrap = searchBtn.querySelector('.ms-header__kbd');
    expect(kbdWrap).not.toBeNull();
    expect(kbdWrap?.getAttribute('role')).toBe('img');
    expect(kbdWrap?.getAttribute('aria-label')).toBeTruthy();
    expect(kbdWrap?.querySelector('kbd[aria-hidden="true"]')).not.toBeNull();

    fireEvent.click(searchBtn);
    expect(useUiStore.getState().paletteOpen).toBe(true);
    useUiStore.getState().setPaletteOpen(false);

    const saveBtn = screen.getByRole('button', { name: 'Save' });
    expect(saveBtn.getAttribute('title')).toBe('Save project (Ctrl/⌘+S)');
    fireEvent.click(saveBtn);
    await waitFor(() => expect(mocks.api.saveProject).toHaveBeenCalledTimes(1));

    const undoBtn = screen.getByRole('button', { name: 'Undo' });
    expect((undoBtn as HTMLButtonElement).disabled).toBe(false);
    expect(undoBtn.getAttribute('title')).toBe('Undo (Ctrl/⌘+Z)');
    fireEvent.click(undoBtn);
    await waitFor(() => expect(mocks.api.undo).toHaveBeenCalledTimes(1));

    const redoBtn = screen.getByRole('button', { name: 'Redo' });
    expect(redoBtn.getAttribute('title')).toBe('Redo (Ctrl/⌘+Shift+Z)');
    fireEvent.click(redoBtn);
    await waitFor(() => expect(mocks.api.redo).toHaveBeenCalledTimes(1));

    const captureBtn = screen.getByRole('button', { name: 'Capture' });
    expect(captureBtn.getAttribute('title')).toBe('Capture viewport as PNG');
    for (const btn of [saveBtn, undoBtn, redoBtn, captureBtn]) {
      expect(btn.querySelector('svg')).not.toBeNull();
    }

    mocks.state.project.dirty = true;
    rerender(<Header />);
    expect(screen.getByLabelText('Unsaved changes')).not.toBeNull();
    expect(header.querySelector('.ms-header__project')?.getAttribute('title')).toBe('demo — Unsaved changes');
  });

  it('Open popover keeps dialog role, grouped menuitems, exact names, and hidden metadata', () => {
    render(<Header />);
    const openBtn = screen.getByRole('button', { name: 'Open' });
    expect(openBtn.getAttribute('aria-haspopup')).toBe('dialog');
    expect(openBtn.getAttribute('aria-expanded')).toBe('false');
    expect(openBtn.getAttribute('title')).toBe('Open a structure, project, or package');

    fireEvent.click(openBtn);
    expect(openBtn.getAttribute('aria-expanded')).toBe('true');

    const popover = screen.getByRole('dialog', { name: 'Open structure or project' });
    const filesGroup = within(popover).getByRole('group', { name: 'Files' });
    const sessionGroup = within(popover).getByRole('group', { name: 'Session' });

    for (const name of FILES_ITEMS) {
      const item = within(filesGroup).getByRole('menuitem', { name });
      expect(item.getAttribute('title')).toBeTruthy();
      expect(item.querySelector('.ms-menu__icon')?.getAttribute('aria-hidden')).toBe('true');
      const detail = item.querySelector('.ms-menu__detail');
      if (detail) expect(detail.getAttribute('aria-hidden')).toBe('true');
      expect(item.getAttribute('aria-label')).toBeNull();
    }
    for (const name of SESSION_ITEMS) {
      const item = within(sessionGroup).getByRole('menuitem', { name });
      expect(item.getAttribute('title')).toBeTruthy();
      expect(item.querySelector('.ms-menu__icon')?.getAttribute('aria-hidden')).toBe('true');
      const detail = item.querySelector('.ms-menu__detail');
      expect(detail?.getAttribute('aria-hidden')).toBe('true');
    }

    const packageInput = screen.getByTestId('project-package-input');
    expect(packageInput.getAttribute('aria-label')).toBe('Open project package file');
    expect(packageInput.classList.contains('ms-sr-only')).toBe(true);
    expect((packageInput as HTMLInputElement).tabIndex).toBe(-1);
    const pmlInput = screen.getByLabelText('Import PML file');
    expect(pmlInput.classList.contains('ms-sr-only')).toBe(true);
    expect((pmlInput as HTMLInputElement).tabIndex).toBe(-1);

    fireEvent.click(within(filesGroup).getByRole('menuitem', { name: 'New project' }));
    expect(mocks.api.newProject).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: 'Open structure or project' })).toBeNull();
  });

  it('PDB fetch validation shows icon alert, Clear button resets field, valid fetch closes', async () => {
    const onClose = vi.fn();
    const { container } = render(
      <OpenMenuContent
        onClose={onClose}
        onPickStructureFile={() => undefined}
        onPickProjectFile={() => undefined}
        onNewProject={() => undefined}
      />,
    );

    const input = screen.getByPlaceholderText('4-character PDB ID') as HTMLInputElement;
    expect(input.getAttribute('aria-label') ?? screen.getByLabelText('PDB ID')).toBeTruthy();
    expect(container.querySelector('.ms-open-menu__fetch svg')).not.toBeNull();
    expect(screen.getByText('Examples')).not.toBeNull();
    expect(screen.queryByText('Try')).toBeNull();

    fireEvent.change(input, { target: { value: 'a!' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fetch' }));

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Enter a PDB ID such as 1hsg.');
    expect(alert.querySelector('svg')).not.toBeNull();
    expect(alert.closest('details')).toBeNull();
    expect(mocks.api.fetchStructure).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Clear PDB ID' }));
    await waitFor(() => expect(input.value).toBe(''));
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.change(input, { target: { value: '1ubq' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fetch' }));
    await waitFor(() => expect(mocks.api.fetchStructure).toHaveBeenCalledWith('1ubq'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('package preflight renders closed help details, footer actions, and error outside details', async () => {
    mocks.api.planProjectPackageExport.mockResolvedValueOnce([
      { fieldKey: 'es:frame0', kind: 'es', usedBy: ['es_field'] },
      { fieldKey: 'mlp:ligand', kind: 'mlp', usedBy: [] },
    ]);
    render(<Header />);

    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Export project package…' }));

    const dialog = await screen.findByRole('dialog', { name: 'Export project package' });
    expect(dialog.querySelector('.ms-modal__subtitle')?.textContent).toBe(
      '2 field resources missing from memory and cache',
    );
    expect(mocks.api.exportProjectPackage).not.toHaveBeenCalled();
    expect(within(dialog).getByText('2 missing')).toBeTruthy();

    const details = dialog.querySelector('details.ms-preflight__help') as HTMLDetailsElement | null;
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    expect(details?.querySelector('summary')?.textContent).toBe('Recompute and export options');
    expect(details?.querySelector('[role="alert"]')).toBeNull();

    const items = within(dialog).getAllByTestId('package-missing-item');
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toContain('es:frame0');
    expect(items[0].textContent).toContain('es');
    expect(items[0].getAttribute('title')).toBe('Used by es_field');
    expect(items[1].textContent).toContain('mlp:ligand');
    expect(items[1].getAttribute('title')).toBe('mlp');

    const footer = dialog.querySelector('footer.ms-modal__footer') as HTMLElement | null;
    expect(footer).not.toBeNull();
    expect(footer?.getAttribute('style')).toBeNull();
    expect(footer ? within(footer).getAllByRole('button').length : 0).toBe(3);

    const recomputeBtn = screen.getByTestId('package-recompute-export') as HTMLButtonElement;
    const incompleteBtn = screen.getByTestId('package-export-incomplete') as HTMLButtonElement;
    expect(recomputeBtn.textContent).toContain('Recompute and export');
    expect(incompleteBtn.textContent).toContain('Export incomplete anyway');
    expect(recomputeBtn.closest('footer')).toBe(footer);
    expect(incompleteBtn.closest('footer')).toBe(footer);

    mocks.api.exportProjectPackage.mockRejectedValueOnce(new Error('APBS solver is not running'));
    fireEvent.click(recomputeBtn);

    await waitFor(() => expect(screen.getByTestId('package-export-error')).toBeTruthy());
    const errorEl = screen.getByTestId('package-export-error');
    expect(errorEl.getAttribute('role')).toBe('alert');
    expect(errorEl.textContent).toContain('APBS solver is not running');
    expect(errorEl.querySelector('svg')).not.toBeNull();
    expect(errorEl.closest('details')).toBeNull();
    expect(dialog.querySelectorAll('[role="alert"]').length).toBe(1);
    expect(mocks.api.exportProjectPackage).toHaveBeenCalledWith({
      recomputeMissing: true,
      allowIncomplete: false,
    });
    await waitFor(() => expect(recomputeBtn.disabled).toBe(false));

    mocks.api.exportProjectPackage.mockResolvedValueOnce(undefined);
    fireEvent.click(incompleteBtn);
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Export project package' })).toBeNull(),
    );
    expect(mocks.api.exportProjectPackage).toHaveBeenLastCalledWith({ allowIncomplete: true });
  });

  it('package preflight singular subtitle and Cancel closes without exporting', async () => {
    mocks.api.planProjectPackageExport.mockResolvedValueOnce([
      { fieldKey: 'mlp:surf', kind: 'mlp', usedBy: ['mlp1'] },
    ]);
    render(<Header />);

    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Export project package…' }));

    const dialog = await screen.findByRole('dialog', { name: 'Export project package' });
    expect(dialog.querySelector('.ms-modal__subtitle')?.textContent).toBe(
      '1 field resource missing from memory and cache',
    );

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Export project package' })).toBeNull();
    expect(mocks.api.exportProjectPackage).not.toHaveBeenCalled();
  });

  it('package export with no missing resources exports directly without preflight', async () => {
    render(<Header />);

    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Export project package…' }));

    await waitFor(() =>
      expect(mocks.api.exportProjectPackage).toHaveBeenCalledWith({ allowIncomplete: false }),
    );
    expect(screen.queryByRole('dialog', { name: 'Export project package' })).toBeNull();
  });
});
