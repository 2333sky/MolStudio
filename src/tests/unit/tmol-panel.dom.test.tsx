import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlaskConical } from 'lucide-react';
import type { RailExtension } from '@/app/railExtensions';
import { setTmolFetch } from '@/tmol/client';
import { registerTmolJobCancel } from '@/tmol/jobs';
import { resetTmolStore, useTmolStore } from '@/tmol/store';
import TmolPanel from '@/components/tmol/TmolPanel';

/**
 * Panel contract: with no backend the tool says so and stays inert; once a
 * backend answers, the four actions become available and every one of them runs
 * through the command layer. The store is mocked so nothing boots Mol*.
 */

const mocks = vi.hoisted(() => ({
  state: {} as Record<string, any>,
  api: { openToolPanel: vi.fn() },
  runCommandFromUi: vi.fn(async () => ({
    id: 'outcome',
    status: 'ok' as const,
    compatibility: 'extension' as const,
    message: '',
    warnings: [],
  })),
}));

vi.mock('@/stores/studioStore', () => ({
  useStudio: (selector: (state: any) => unknown) => selector(mocks.state),
  studioApi: mocks.api,
  session: {},
  activeRepKinds: [],
}));

vi.mock('@/app/commands', () => ({ runCommandFromUi: mocks.runCommandFromUi }));

const extension: RailExtension = {
  id: 'tmol',
  label: 'TMol',
  hint: 'Rosetta energy, packing and mutation',
  icon: FlaskConical,
  group: 'analyze',
};

const OBJECT = { id: 'obj', name: '1ubq', atomCount: 4, residueCount: 2 };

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
  resetTmolStore();
  Object.assign(mocks.state, { objects: [OBJECT] });
});

afterEach(() => {
  cleanup();
  setTmolFetch(null);
  registerTmolJobCancel(null);
  resetTmolStore();
});

function actionButton(id: string): HTMLButtonElement {
  const button = document.querySelector<HTMLButtonElement>(`[data-tmol-action="${id}"]`);
  if (!button) throw new Error(`no ${id} action button`);
  return button;
}

describe('TMol panel', () => {
  it('says no backend is configured and keeps every action inert', () => {
    render(<TmolPanel extension={extension} onClose={() => {}} />);

    expect(screen.getByText('No backend configured')).toBeTruthy();
    for (const action of ['score', 'gradients', 'repack', 'minimize', 'relax', 'mutate']) {
      expect(actionButton(action).disabled).toBe(true);
    }
    expect(mocks.runCommandFromUi).not.toHaveBeenCalled();
  });

  it('stores a backend URL, pings it and enables the actions', async () => {
    setTmolFetch(async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          protocol: 'molstudio.compute/1',
          version: '1.1.0',
          operations: [
            'tmol.score',
            'tmol.gradients',
            'tmol.repack',
            'tmol.minimize',
            'tmol.relax',
            'tmol.edit',
          ],
          tmol_device: 'cpu',
        }),
    }));
    render(<TmolPanel extension={extension} onClose={() => {}} />);

    fireEvent.change(screen.getByLabelText('Backend'), {
      target: { value: 'http://tmol.test' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(useTmolStore.getState().backendUrl).toBe('http://tmol.test');
    await vi.waitFor(() => expect(useTmolStore.getState().capabilityState).toBe('ready'));
    expect(screen.getByText(/1\.1\.0 · cpu · 6 operations/)).toBeTruthy();

    for (const action of ['score', 'gradients', 'repack', 'minimize', 'relax']) {
      expect(actionButton(action).disabled).toBe(false);
    }
    // A mutation still needs a residue and a target residue type.
    expect(actionButton('mutate').disabled).toBe(true);
  });

  it('runs the actions through the command layer', () => {
    useTmolStore.getState().setBackendUrl('http://tmol.test');
    useTmolStore.getState().setSettings({ seed: 5, shell_angstrom: 8 });
    render(<TmolPanel extension={extension} onClose={() => {}} />);

    fireEvent.click(actionButton('score'));
    expect(mocks.runCommandFromUi).toHaveBeenLastCalledWith('tmol score, 1ubq, seed=5', 'gui');

    fireEvent.change(screen.getByLabelText('Residue'), { target: { value: 'A:25' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: 'VAL' } });
    fireEvent.click(actionButton('mutate'));
    expect(mocks.runCommandFromUi).toHaveBeenLastCalledWith(
      'tmol mutate, 1ubq, seed=5, shell=8, mutations=[A:25:VAL]',
      'gui',
    );
  });

  it('shows job progress and cancels the running job', () => {
    useTmolStore.getState().setBackendUrl('http://tmol.test');
    useTmolStore.getState().setJob({
      action: 'repack',
      objectId: 'obj',
      jobId: 'job-1',
      state: 'running',
      progress: 0.4,
      message: null,
    });
    const cancel = vi.fn();
    registerTmolJobCancel(cancel);
    render(<TmolPanel extension={extension} onClose={() => {}} />);

    expect(screen.getByText(/Repack · running · 40%/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel job' }));
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('reports an unreachable backend instead of pretending', async () => {
    setTmolFetch(async () => {
      throw new Error('connection refused');
    });
    useTmolStore.getState().setBackendUrl('http://tmol.test');
    render(<TmolPanel extension={extension} onClose={() => {}} />);

    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    await vi.waitFor(() => expect(useTmolStore.getState().capabilityState).toBe('error'));
    expect(screen.getByText(/unreachable/)).toBeTruthy();
    expect(actionButton('score').disabled).toBe(false);
  });
});
