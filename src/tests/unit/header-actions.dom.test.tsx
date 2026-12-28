/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Header } from '@/components/header/Header';
import { OpenMenuContent } from '@/components/header/OpenMenuContent';

const mocks = vi.hoisted(() => ({
  state: {
    project: { name: 'demo', dirty: true },
    canUndo: false,
    canRedo: false,
  },
  api: {
    newProject: vi.fn(async () => undefined),
    fetchStructure: vi.fn(async () => ({ status: 'ok' })),
    undo: vi.fn(),
    redo: vi.fn(),
    saveProject: vi.fn(),
    loadFile: vi.fn(),
    openProjectFile: vi.fn(),
    exportPml: vi.fn(() => ''),
    exportEventLog: vi.fn(() => '{}'),
    importPml: vi.fn(async () => []),
  },
}));

vi.mock('@/stores/studioStore', () => ({
  useStudio: (selector: (state: any) => unknown) => selector(mocks.state),
  studioApi: mocks.api,
}));

describe('Header and Open menu action dialogs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.project.dirty = true;
  });

  afterEach(() => {
    cleanup();
  });

  it('New project on a dirty project opens a confirm modal and only clears on confirm', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    render(<Header />);

    fireEvent.click(screen.getByRole('button', { name: /^Open/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'New project' }));

    const dialog = screen.getByRole('dialog', { name: 'New project' });
    expect(dialog.textContent).toContain('Discard unsaved changes and start a new project?');
    expect(mocks.api.newProject).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull();
    expect(mocks.api.newProject).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /^Open/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'New project' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));

    await waitFor(() => expect(mocks.api.newProject).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull());
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it('New project on a clean project runs immediately without a dialog', () => {
    mocks.state.project.dirty = false;
    render(<Header />);

    fireEvent.click(screen.getByRole('button', { name: /^Open/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'New project' }));

    expect(mocks.api.newProject).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull();
  });

  it('example PDB chips fetch directly without clicking Fetch', async () => {
    const onClose = vi.fn();
    render(
      <OpenMenuContent
        onClose={onClose}
        onPickStructureFile={() => undefined}
        onPickProjectFile={() => undefined}
        onNewProject={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '1ubq' }));
    await waitFor(() => expect(mocks.api.fetchStructure).toHaveBeenCalledWith('1ubq'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});
