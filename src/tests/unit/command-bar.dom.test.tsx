/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { StudioViewState } from '@/domain/types';

// The command bar only needs a read-only view state plus `executeCommand`;
// the real session pulls the Mol* adapter into the module graph.
vi.mock('@/stores/studioStore', () => {
  const view: Record<string, unknown> = {
    objects: [],
    namedSelections: [],
    commandHistory: [],
    ghostEcho: null,
    profile: { showGhostCommandEcho: false },
  };
  return {
    __view: view,
    useStudio: () => view as unknown as StudioViewState,
    studioApi: {
      executeCommand: vi.fn(async () => ({ status: 'ok', message: 'ok' })),
    },
  };
});

import * as studioStore from '@/stores/studioStore';
import { COMMAND_SPECS } from '@/app/commandCatalog';
import { COMMAND_REGISTRY } from '@/commands/registry';
import { useUiStore } from '@/app/uiStore';
import { CommandBar } from '@/components/command/CommandBar';

interface MockedStudioStore {
  __view: Record<string, unknown>;
  studioApi: { executeCommand: ReturnType<typeof vi.fn> };
}

const mocked = studioStore as unknown as MockedStudioStore;

function type(value: string): void {
  const input = screen.getByRole('combobox', { name: 'PyMOL command input' });
  fireEvent.change(input, { target: { value } });
}

beforeEach(() => {
  // jsdom has no layout: the bar scrolls the active option into view.
  Element.prototype.scrollIntoView = () => {};
  mocked.__view.objects = [];
  mocked.__view.namedSelections = [];
  mocked.__view.commandHistory = [];
  mocked.studioApi.executeCommand.mockClear();
  useUiStore.setState({ commandDraft: '', commandFocusToken: 0, inlineError: null });
});

afterEach(() => {
  cleanup();
});

describe('command catalogue', () => {
  it('covers every registered command with a format and an example', () => {
    for (const name of COMMAND_REGISTRY.keys()) {
      const spec = COMMAND_SPECS.find((entry) => entry.name === name);
      expect(spec, `catalogue entry for "${name}"`).toBeDefined();
      expect(spec!.syntax.length, `syntax for "${name}"`).toBeGreaterThan(0);
      expect(spec!.example.length, `example for "${name}"`).toBeGreaterThan(0);
    }
  });

  it('states the exact input format the engine registry advertises', () => {
    for (const spec of COMMAND_SPECS) {
      const registered = COMMAND_REGISTRY.get(spec.name);
      expect(registered, `registry entry for "${spec.name}"`).toBeDefined();
      expect(spec.syntax, `syntax for "${spec.name}"`).toBe(registered!.usage);
    }
  });

  it('gives every example a line the engine can execute', () => {
    for (const spec of COMMAND_SPECS) {
      expect(spec.example.startsWith(`${spec.name} `) || spec.example === spec.name).toBe(true);
    }
  });
});

describe('command bar help', () => {
  it('shows the example of the highlighted command, summary in the tooltip', () => {
    render(<CommandBar />);
    type('col');

    const hint = screen.getByTestId('command-hint');
    expect(hint.textContent).toContain('color yellow, resn MK1');
    expect(hint.getAttribute('title')).toBe('Apply a color or theme to a selection');
  });

  it('carries the input format in the completion list', () => {
    render(<CommandBar />);
    type('sho');

    const options = screen.getAllByRole('option');
    expect(options[0].textContent).toContain('show');
    // The row shows the arguments only; the hint card above carries the full format.
    expect(options[0].textContent).toContain(
      '<cartoon|sticks|spheres|surface|lines|ribbon|labels|dots|mesh>',
    );
  });

  it('keeps the format visible at an argument position with no candidates', () => {
    render(<CommandBar />);
    type('hide everything');

    expect(screen.queryByRole('listbox', { name: 'Command completions' })).toBeNull();
    expect(screen.getByTestId('command-hint').textContent).toContain(
      'hide <representation|everything>[, <selection>]',
    );
  });

  it('fills the input from the example of the live help card', () => {
    render(<CommandBar />);
    type('color ');

    fireEvent.click(screen.getByRole('button', { name: 'Fill example: color yellow, resn MK1' }));
    expect(useUiStore.getState().commandDraft).toBe('color yellow, resn MK1');
  });

  it('closes the completion list on Escape', () => {
    render(<CommandBar />);
    type('sho');
    expect(screen.getByRole('listbox', { name: 'Command completions' })).toBeTruthy();

    fireEvent.keyDown(screen.getByRole('combobox', { name: 'PyMOL command input' }), {
      key: 'Escape',
    });
    expect(screen.queryByRole('listbox', { name: 'Command completions' })).toBeNull();
  });
});

describe('command bar run affordance', () => {
  it('is an icon button with a self-explanatory accessible name', () => {
    render(<CommandBar />);
    const run = screen.getByRole('button', { name: 'Run command (Enter)' });

    expect(run.querySelector('svg')).toBeTruthy();
    expect(run.textContent).toBe('');
    expect(run.getAttribute('title')).toBe('Type a command, then run it with Enter');
    expect((run as HTMLButtonElement).disabled).toBe(true);

    type('reset');
    expect((run as HTMLButtonElement).disabled).toBe(false);
    expect(run.getAttribute('title')).toBe('Run command (Enter)');
  });

  it('runs the typed line', async () => {
    render(<CommandBar />);
    type('reset');
    fireEvent.click(screen.getByRole('button', { name: 'Run command (Enter)' }));

    expect(mocked.studioApi.executeCommand).toHaveBeenCalledWith('reset', 'cli');
  });

  it('runs the line on Enter while only the help card is open', () => {
    render(<CommandBar />);
    type('hide everything');
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'PyMOL command input' }), {
      key: 'Enter',
    });

    expect(mocked.studioApi.executeCommand).toHaveBeenCalledWith('hide everything', 'cli');
  });

  it('runs the typed line on Enter while completions are open', () => {
    render(<CommandBar />);
    type('sho');
    expect(screen.getByRole('listbox', { name: 'Command completions' })).toBeTruthy();

    fireEvent.keyDown(screen.getByRole('combobox', { name: 'PyMOL command input' }), {
      key: 'Enter',
    });

    expect(mocked.studioApi.executeCommand).toHaveBeenCalledWith('sho', 'cli');
    expect(useUiStore.getState().commandDraft).toBe('sho');
  });

  it('accepts the highlighted completion on Tab instead of running', () => {
    render(<CommandBar />);
    type('sho');

    fireEvent.keyDown(screen.getByRole('combobox', { name: 'PyMOL command input' }), {
      key: 'Tab',
    });

    expect(useUiStore.getState().commandDraft).toBe('show ');
    expect(mocked.studioApi.executeCommand).not.toHaveBeenCalled();
  });
});

describe('command reference', () => {
  it('lists every command with its format and example, and fills the input', () => {
    render(<CommandBar />);
    fireEvent.click(screen.getByRole('button', { name: 'Commands and syntax' }));

    const panel = screen.getByTestId('command-reference');
    expect(panel.textContent).toContain('distance [name,] <selection1>, <selection2>');
    expect(panel.textContent).toContain('e.g. select pocket, resn MK1');

    fireEvent.click(screen.getByRole('button', { name: 'Fill example: show cartoon, polymer' }));
    expect(useUiStore.getState().commandDraft).toBe('show cartoon, polymer');
  });

  it('filters the reference by format', () => {
    render(<CommandBar />);
    fireEvent.click(screen.getByRole('button', { name: 'Commands and syntax' }));

    fireEvent.change(screen.getByRole('searchbox', { name: 'Filter commands' }), {
      target: { value: 'dihedral' },
    });
    const panel = screen.getByTestId('command-reference');
    expect(panel.textContent).toContain('dihedral [name,]');
    expect(panel.textContent).not.toContain('set_color <name>');
  });
});
