/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette } from '@/components/palette/CommandPalette';
import { CommandBar } from '@/components/command/CommandBar';
import { COMMAND_SPECS } from '@/app/commandCatalog';
import { MORE_CATALOG, availabilityLabel } from '@/app/toolCatalog';
import { installEscapeStack } from '@/app/escapeStack';
import { useUiStore } from '@/app/uiStore';

const mocks = vi.hoisted(() => {
  const state = {
    objects: [] as Array<{ id: string; name: string; format: string; residueCount: number; atomCount: number }>,
    namedSelections: [] as Array<{ id: string; name: string; residueCount: number; atomCount: number }>,
    sequenceVisible: false,
    activeTool: null as string | null,
    measurePicks: [] as string[],
    commandHistory: ['show cartoon', 'color red, all'],
    ghostEcho: null as string | null,
    profile: { mousePreset: 'modern', showGhostCommandEcho: false },
  };
  const useStudio = Object.assign(
    (selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state),
    { getState: () => state },
  );
  return {
    state,
    useStudio,
    api: {
      executeCommand: vi.fn(async () => ({ status: 'ok', message: '' })),
      fetchStructure: vi.fn(async (_id: string) => ({ status: 'ok', message: '' })),
      focusTarget: vi.fn(async () => undefined),
      selectTarget: vi.fn(async () => undefined),
      openToolPanel: vi.fn(),
      setActiveTool: vi.fn(),
      setSequenceVisible: vi.fn(),
      cancelMeasure: vi.fn(),
    },
  };
});

vi.mock('@/stores/studioStore', () => ({
  useStudio: mocks.useStudio,
  studioApi: mocks.api,
}));

function enabledOptionIds(): string[] {
  return screen
    .getAllByRole('option')
    .filter((el) => el.getAttribute('aria-disabled') !== 'true' && !(el as HTMLButtonElement).disabled)
    .map((el) => el.id);
}

describe('Command palette shell behavior', () => {
  let disposeEscape: () => void = () => undefined;

  beforeAll(() => {
    disposeEscape = installEscapeStack();
  });

  afterAll(() => {
    disposeEscape();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = () => undefined;
    mocks.state.objects = [];
    mocks.state.namedSelections = [];
    mocks.state.commandHistory = ['show cartoon', 'color red, all'];
    useUiStore.setState({
      paletteOpen: false,
      commandDraft: '',
      commandFocusToken: 0,
      inlineError: null,
      notice: null,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('stays unmounted while closed and exposes combobox/listbox navigation when open', () => {
    render(<CommandPalette />);
    expect(screen.queryByTestId('command-palette')).toBeNull();

    act(() => useUiStore.getState().setPaletteOpen(true));
    expect(screen.getByTestId('command-palette')).not.toBeNull();
    expect(screen.getByRole('listbox', { name: 'Search results' }).id).toBe('ms-palette-list');

    const input = screen.getByRole('combobox', { name: 'Search MolStudio' }) as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute('aria-controls')).toBe('ms-palette-list');
    expect(input.getAttribute('aria-expanded')).toBe('true');

    const initialActive = input.getAttribute('aria-activedescendant');
    expect(initialActive).toBeTruthy();
    const initialEl = document.getElementById(initialActive!);
    expect(initialEl?.getAttribute('aria-selected')).toBe('true');
    expect(initialEl?.classList.contains('is-active')).toBe(true);
    expect(initialEl?.querySelector('.ms-palette__opt-enter')).not.toBeNull();

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    const nextActive = input.getAttribute('aria-activedescendant');
    expect(nextActive).toBeTruthy();
    expect(nextActive).not.toBe(initialActive);
    expect(document.getElementById(nextActive!)?.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('listbox').querySelectorAll('[aria-selected="true"]').length).toBe(1);
    expect(initialEl?.querySelector('.ms-palette__opt-enter')).toBeNull();

    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.getAttribute('aria-activedescendant')).toBe(initialActive);

    fireEvent.keyDown(input, { key: 'End' });
    const ids = enabledOptionIds();
    expect(input.getAttribute('aria-activedescendant')).toBe(ids[ids.length - 1]);

    fireEvent.keyDown(input, { key: 'Home' });
    expect(input.getAttribute('aria-activedescendant')).toBe(initialActive);
  });

  it('command rows mirror catalog syntax/tags and fill draft without executing', () => {
    useUiStore.setState({ paletteOpen: true });
    render(<CommandPalette />);
    const input = screen.getByRole('combobox', { name: 'Search MolStudio' }) as HTMLInputElement;

    fireEvent.change(input, { target: { value: 'color' } });
    expect(screen.getByText('Enter fills PyMOL>')).toBeTruthy();

    const specByName = new Map(COMMAND_SPECS.map((spec) => [spec.name, spec]));
    const commandTitles = screen
      .getAllByRole('option')
      .map((el) => el.querySelector('.ms-palette__opt-title')?.textContent ?? '')
      .filter((title) => specByName.has(title) && title.includes('color'));
    expect(commandTitles.length).toBeGreaterThan(0);

    for (const name of commandTitles) {
      const spec = specByName.get(name)!;
      const titleEl = screen
        .getAllByRole('option')
        .find((el) => el.querySelector('.ms-palette__opt-title')?.textContent === name)!;
      expect(titleEl.querySelector('.ms-palette__opt-detail')?.textContent).toBe(spec.syntax);
      expect(titleEl.querySelector('.ms-palette__opt-detail--mono')).not.toBeNull();
      expect(titleEl.getAttribute('title')).toBe(`${spec.summary} · e.g. ${spec.example}`);
      const tag = titleEl.querySelector('.ms-palette__opt-tag');
      if (spec.unsupported || spec.stage === 'P0') {
        expect(tag).toBeNull();
      } else {
        expect(tag?.textContent).toBe(spec.stage);
        expect(tag?.getAttribute('aria-hidden')).toBe('true');
      }
      const hint = titleEl.querySelector('.ms-palette__opt-hint');
      if (spec.unsupported) {
        expect(hint?.textContent).toBe('not available');
      } else {
        expect(hint).toBeNull();
      }
    }

    // Stage tag and "not available" hint branches both appear for real specs.
    const p1Spec = COMMAND_SPECS.find((s) => !s.unsupported && s.stage !== 'P0');
    expect(p1Spec).toBeTruthy();
    if (p1Spec) {
      fireEvent.change(input, { target: { value: p1Spec.name } });
      const row = screen
        .getAllByRole('option')
        .find((el) => el.querySelector('.ms-palette__opt-title')?.textContent === p1Spec.name);
      if (row) expect(row.querySelector('.ms-palette__opt-tag')?.textContent).toBe(p1Spec.stage);
    }

    fireEvent.change(input, { target: { value: 'deselect' } });
    expect(screen.queryByRole('option', { name: /Fetch DESELECT from RCSB/ })).toBeNull();
    const deselectRow = screen
      .getAllByRole('option')
      .find((el) => el.querySelector('.ms-palette__opt-title')?.textContent === 'deselect');
    expect(deselectRow).toBeTruthy();

    const tokenBefore = useUiStore.getState().commandFocusToken;
    const deselectSpec = COMMAND_SPECS.find((s) => s.name === 'deselect')!;
    fireEvent.click(deselectRow!);

    expect(useUiStore.getState().paletteOpen).toBe(false);
    expect(screen.queryByTestId('command-palette')).toBeNull();
    expect(useUiStore.getState().commandDraft).toBe(
      `${deselectSpec.name}${deselectSpec.args.length > 0 ? ' ' : ''}`,
    );
    expect(useUiStore.getState().commandFocusToken).toBe(tokenBefore + 1);
    expect(mocks.api.executeCommand).not.toHaveBeenCalled();
    expect(mocks.api.fetchStructure).not.toHaveBeenCalled();
  });

  it('non-command PDB-like query offers uppercase network fetch and runs fetchStructure', async () => {
    useUiStore.setState({ paletteOpen: true });
    render(<CommandPalette />);
    const input = screen.getByRole('combobox', { name: 'Search MolStudio' }) as HTMLInputElement;

    fireEvent.change(input, { target: { value: '2hac' } });
    const fetchOpt = screen.getByRole('option', { name: /Fetch 2HAC from RCSB/ });
    expect(fetchOpt.querySelector('.ms-palette__opt-detail')?.textContent).toBe(
      'Fetch from RCSB · network',
    );
    fireEvent.click(fetchOpt);
    await waitFor(() => expect(mocks.api.fetchStructure).toHaveBeenCalledWith('2HAC'));
    expect(useUiStore.getState().paletteOpen).toBe(false);
  });

  it('unimplemented tools are disabled, show availability hint, and skip arrow selection', () => {
    useUiStore.setState({ paletteOpen: true });
    render(<CommandPalette />);
    const input = screen.getByRole('combobox', { name: 'Search MolStudio' }) as HTMLInputElement;

    fireEvent.change(input, { target: { value: 'sasa' } });
    const sasaRow = screen
      .getAllByRole('option')
      .find((el) => el.querySelector('.ms-palette__opt-title')?.textContent === 'SASA');
    expect(sasaRow).toBeTruthy();
    expect((sasaRow as HTMLButtonElement).disabled).toBe(true);
    expect(sasaRow?.getAttribute('aria-disabled')).toBe('true');
    const sasaMeta = MORE_CATALOG.find((meta) => meta.id === 'sasa')!;
    expect(sasaRow?.querySelector('.ms-palette__opt-hint')?.textContent).toBe(
      availabilityLabel(sasaMeta),
    );

    const activeBefore = input.getAttribute('aria-activedescendant');
    for (let i = 0; i < 12; i += 1) fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).not.toBe(sasaRow?.id);
    expect(activeBefore).toBeTruthy();
  });

  it('named selection detail omits redundant prose suffix', () => {
    mocks.state.namedSelections = [{ id: 'sel1', name: 'pocket', residueCount: 7, atomCount: 1234 }];
    useUiStore.setState({ paletteOpen: true });
    render(<CommandPalette />);
    const input = screen.getByRole('combobox', { name: 'Search MolStudio' }) as HTMLInputElement;

    fireEvent.change(input, { target: { value: 'pocket' } });
    const selRow = screen
      .getAllByRole('option')
      .find((el) => el.querySelector('.ms-palette__opt-title')?.textContent === '(pocket)');
    expect(selRow).toBeTruthy();
    expect(selRow?.querySelector('.ms-palette__opt-detail')?.textContent).toBe(
      `7 res · ${(1234).toLocaleString()} atoms`,
    );
    expect(selRow?.textContent).not.toContain('named selection');
  });

  it('empty state avoids false PDB row, footer uses Kbd keycaps, Escape and close button dismiss', async () => {
    useUiStore.setState({ paletteOpen: true });
    render(<CommandPalette />);
    const input = screen.getByRole('combobox', { name: 'Search MolStudio' }) as HTMLInputElement;

    fireEvent.change(input, { target: { value: '@@none@@' } });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.getByTestId('command-palette').querySelector('.ms-palette__empty')?.textContent).toContain(
      'No matches. Try a PDB ID like',
    );
    expect(input.getAttribute('aria-activedescendant')).toBeNull();

    const closeBtn = screen.getByRole('button', { name: 'Close search' });
    expect(closeBtn.getAttribute('title')).toBe('Close search (Esc)');
    expect(closeBtn.querySelector('svg')).not.toBeNull();
    fireEvent.click(closeBtn);
    expect(useUiStore.getState().paletteOpen).toBe(false);
    expect(screen.queryByTestId('command-palette')).toBeNull();

    act(() => useUiStore.getState().setPaletteOpen(true));
    const footer = screen.getByTestId('command-palette').querySelector('.ms-palette__footer');
    expect(footer).not.toBeNull();
    expect(footer?.querySelectorAll('.ms-palette__footer-hint').length).toBe(3);
    const kbds = footer?.querySelectorAll('.ms-palette__kbd') ?? [];
    expect(kbds.length).toBe(4);
    for (const kbd of kbds) {
      expect(kbd.getAttribute('role')).toBe('img');
      expect(kbd.getAttribute('aria-label')).toBeTruthy();
      expect(kbd.querySelector('kbd[aria-hidden="true"]')).not.toBeNull();
    }

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(useUiStore.getState().paletteOpen).toBe(false));
    await waitFor(() => expect(screen.queryByTestId('command-palette')).toBeNull());
  });
});

describe('Command bar shell error strip, completions, and panels', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = () => undefined;
    mocks.state.commandHistory = ['show cartoon', 'color red, all'];
    useUiStore.setState({
      paletteOpen: false,
      commandDraft: '',
      commandFocusToken: 0,
      inlineError: null,
      notice: null,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('error strip is a single alert with icon, exact lowercase compatibility text, and Dismiss', () => {
    useUiStore.setState({
      inlineError: { message: 'Command xyz is unsupported here', compatibility: 'unsupported' },
    });
    render(<CommandBar />);

    const errorEl = screen.getByTestId('command-error');
    expect(errorEl.getAttribute('role')).toBe('alert');
    expect(errorEl.querySelector('svg.ms-cmd__error-icon')).not.toBeNull();
    expect(errorEl.textContent).toContain('Command xyz is unsupported here');

    const compat = errorEl.querySelector('.ms-cmd__error-compat');
    expect(compat?.textContent).toBe('unsupported');
    expect(compat?.getAttribute('data-compat')).toBe('unsupported');
    expect(errorEl.closest('details')).toBeNull();

    const input = screen.getByRole('combobox', { name: 'PyMOL command input' });
    expect(input.getAttribute('aria-invalid')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss command error' }));
    expect(useUiStore.getState().inlineError).toBeNull();
    expect(screen.queryByTestId('command-error')).toBeNull();
    expect(input.getAttribute('aria-invalid')).toBeNull();
  });

  it('completions show Tab keycap hint, reference/history panels are mutually exclusive and fill only', async () => {
    render(<CommandBar />);
    const input = screen.getByRole('combobox', { name: 'PyMOL command input' }) as HTMLInputElement;
    expect(input.getAttribute('title')).toBe('Tab completes · Enter runs · ↑/↓ recall history');

    const runBtn = screen.getByRole('button', { name: 'Run command (Enter)' });
    expect((runBtn as HTMLButtonElement).disabled).toBe(true);
    expect(runBtn.getAttribute('title')).toBe('Type a command, then run it with Enter');
    expect(runBtn.textContent).toBe('');

    fireEvent.change(input, { target: { value: 'sho' } });
    expect(screen.getByRole('listbox', { name: 'Command completions' })).toBeTruthy();
    expect(input.getAttribute('aria-expanded')).toBe('true');

    const hint = screen.getByTestId('command-hint');
    expect(hint.getAttribute('title')).toBeTruthy();
    const hintKeys = hint.querySelector('.ms-cmd__hint-keys');
    expect(hintKeys?.getAttribute('aria-hidden')).toBe('true');
    expect(hintKeys?.querySelector('kbd')?.textContent).toBe('Tab');

    expect((runBtn as HTMLButtonElement).disabled).toBe(false);
    expect(runBtn.getAttribute('title')).toBe('Run command (Enter)');
    expect(runBtn.textContent).toBe('');

    const refBtn = screen.getByRole('button', { name: 'Commands and syntax' });
    const historyBtn = screen.getByRole('button', { name: 'History' });

    fireEvent.click(refBtn);
    expect(refBtn.getAttribute('aria-expanded')).toBe('true');
    const reference = screen.getByTestId('command-reference');
    expect(reference.querySelector('.ms-cmdref__count')?.textContent).toBe(
      String(COMMAND_SPECS.length),
    );
    const refSearch = screen.getByRole('searchbox', { name: 'Filter commands' });
    expect(refSearch.closest('.ms-cmdref__search-wrap')).not.toBeNull();

    const mutedTags = reference.querySelectorAll('.ms-cmdref__tag--muted');
    for (const tag of mutedTags) expect(tag.textContent).toBe('unsupported');
    const stageTags = reference.querySelectorAll('.ms-cmdref__tag:not(.ms-cmdref__tag--muted)');
    for (const tag of stageTags) {
      expect(tag.textContent === 'EXT' || tag.textContent === 'P1').toBe(true);
    }

    fireEvent.click(historyBtn);
    expect(historyBtn.getAttribute('aria-expanded')).toBe('true');
    expect(refBtn.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('command-reference')).toBeNull();

    const historyPanel = screen.getByTestId('command-history');
    const historySearch = screen.getByRole('searchbox', { name: 'Search command history' });
    expect(historySearch.getAttribute('placeholder')).toBe('Filter history');
    expect(historyPanel.querySelector('.ms-history__search-wrap svg')).not.toBeNull();

    fireEvent.change(historySearch, { target: { value: 'color' } });
    expect(within(historyPanel).queryByRole('button', { name: 'show cartoon' })).toBeNull();
    fireEvent.click(within(historyPanel).getByRole('button', { name: 'color red, all' }));

    expect(useUiStore.getState().commandDraft).toBe('color red, all');
    expect(mocks.api.executeCommand).not.toHaveBeenCalled();
    expect(screen.queryByTestId('command-history')).toBeNull();
  });
});
