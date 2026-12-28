/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlaskConical } from 'lucide-react';
import type { RailExtension } from '@/app/railExtensions';
import { setTmolFetch } from '@/tmol/client';
import { registerTmolJobCancel } from '@/tmol/jobs';
import { appendRevision, createHistory, stepHistory } from '@/tmol/revisions';
import { resetTmolStore, useTmolStore } from '@/tmol/store';
import type { TmolCapabilities, TmolJobResult } from '@/tmol/types';
import TmolPanel from '@/components/tmol/TmolPanel';

/**
 * Panel contract: with no backend the tool says so and stays inert; once a
 * backend answers, the four actions become available and every one of them runs
 * through the command layer. The store is mocked so nothing boots Mol*.
 */

const mocks = vi.hoisted(() => ({
  state: {} as Record<string, any>,
  api: { openToolPanel: vi.fn(), highlightResidues: vi.fn() },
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

function capabilities(overrides: Partial<TmolCapabilities> = {}): TmolCapabilities {
  return {
    protocol: 'molstudio.compute/1',
    version: '1.1.0',
    operations: ['tmol.score', 'tmol.gradients', 'tmol.repack', 'tmol.minimize', 'tmol.relax', 'tmol.edit'],
    platform: 'linux',
    tmol_device: 'cpu',
    ready: true,
    formats: ['pdb', 'cif'],
    maxResidues: 1024,
    maxAtoms: 10_000,
    maxBatch: 16,
    ...overrides,
  };
}

function result(overrides: Partial<TmolJobResult> = {}): TmolJobResult {
  return {
    operation: 'tmol.score',
    inputSha256: 'a'.repeat(64),
    seed: 1,
    totalScore: 3,
    scoreFunction: 'beta2016',
    terms: [{ name: 'fa_atr', value: -30, weight: 1 }],
    residues: [{ chain: 'A', resi: '1', resn: 'ALA', score: -2 }],
    pairs: [],
    artifacts: [],
    device: 'cpu',
    tmolVersion: '1.1.0',
    torchVersion: '2.15.0+cpu',
    parseMs: 2,
    computeMs: 120,
    peakRssBytes: 2 * 1024 * 1024 * 1024,
    ...overrides,
  };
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

  it('shows the revision tree with its branches, and shows a revision on click', () => {
    const base = {
      label: 'input',
      operation: 'load',
      jobId: null,
      sha256: 'a'.repeat(64),
      verified: true,
      text: 'ATOM',
      format: 'pdb' as const,
    };
    let history = createHistory('obj', '1ubq', base);
    history = appendRevision(history, { ...base, label: 'repack', operation: 'tmol.repack', jobId: 'job-1', sha256: 'b'.repeat(64) });
    // An edit made on v1 becomes a branch next to v2 instead of replacing it.
    history = appendRevision(stepHistory(history, -1)!, {
      ...base,
      label: 'minimize',
      operation: 'tmol.minimize',
      jobId: 'job-2',
      sha256: 'c'.repeat(64),
    });
    useTmolStore.getState().setRevisions('obj', history);
    render(<TmolPanel extension={extension} onClose={() => {}} />);

    const nodes = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-tmol-revision]'));
    expect(nodes.map((node) => node.dataset.tmolRevision)).toEqual(['1', '2', '3']);
    expect(nodes.map((node) => node.dataset.depth)).toEqual(['0', '1', '1']);
    expect(nodes[0].querySelector('.ms-tmol__rev-branch')).toBeNull();
    expect(nodes[1].querySelector('.ms-tmol__rev-branch')?.textContent).toBe('└');
    expect(nodes[1].title).toContain('computed from v1');
    // The displayed revision is v3, the branch that was computed last.
    expect(nodes[2].className).toContain('is-active');
    expect(nodes[0].className).not.toContain('is-active');

    fireEvent.click(nodes[1]);
    expect(mocks.runCommandFromUi).toHaveBeenLastCalledWith('tmol show, 1ubq, revision=2', 'gui');
  });

  it('reports what the resident worker did before it answered', () => {
    useTmolStore.getState().setBackendUrl('http://tmol.test');
    useTmolStore.getState().setCapabilities(
      capabilities({
        workers: [
          {
            device: 'cpu',
            pid: 4242,
            processed: 2,
            busy: false,
            cudaRuntime: null,
            gpu: null,
            warmup: { ok: true, error: null, ms: 8000 },
          },
        ],
      }),
    );
    render(<TmolPanel extension={extension} onClose={() => {}} />);

    const engine = screen.getByTestId('tmol-engine');
    expect(engine.textContent).toContain('cpu · warm-up 8000 ms · 2 jobs');
    expect(engine.dataset.tone).toBe('ok');
  });

  it('says so when the warm-up failed instead of hiding it', () => {
    useTmolStore.getState().setBackendUrl('http://tmol.test');
    useTmolStore.getState().setCapabilities(
      capabilities({
        workers: [
          {
            device: 'cuda:0',
            pid: 4242,
            processed: 0,
            busy: false,
            cudaRuntime: null,
            gpu: null,
            warmup: { ok: false, error: 'CUDA unavailable', ms: null },
          },
        ],
      }),
    );
    render(<TmolPanel extension={extension} onClose={() => {}} />);

    const engine = screen.getByTestId('tmol-engine');
    expect(engine.textContent).toContain('warm-up failed: CUDA unavailable');
    expect(engine.dataset.tone).toBe('danger');
  });

  it('reports the timings and the peak memory of the last job', () => {
    useTmolStore.getState().setBackendUrl('http://tmol.test');
    useTmolStore.getState().setScores('obj', {
      jobId: 'job-1',
      objectId: 'obj',
      revision: 2,
      scoreFunction: 'beta2016',
      totalScore: 3,
      residues: [],
      result: result(),
    });
    render(<TmolPanel extension={extension} onClose={() => {}} />);

    expect(screen.getByTestId('tmol-last-job').textContent).toContain(
      'parse 2 ms · compute 120 ms · peak 2.0 GB',
    );
  });

  it('mounts the analysis views, and says so when there is no result yet', async () => {
    render(<TmolPanel extension={extension} onClose={() => {}} />);
    expect(screen.getByTestId('tmol-analysis').textContent).toContain('No TMol result yet.');

    cleanup();
    useTmolStore.getState().setBackendUrl('http://tmol.test');
    useTmolStore.getState().setScores('obj', {
      jobId: 'job-1',
      objectId: 'obj',
      revision: 2,
      scoreFunction: 'beta2016',
      totalScore: 3,
      residues: [],
      result: result(),
    });
    render(<TmolPanel extension={extension} onClose={() => {}} />);

    const summary = (await screen.findByTestId('tmol-analysis-summary')).textContent ?? '';
    expect(summary).toContain('tmol.score · beta2016 · total 3.00');
    expect(summary).toContain('peak 2.0 GB');
    expect(screen.getByTestId('tmol-energy-chart')).toBeTruthy();
    expect(screen.getByTestId('tmol-residue-table')).toBeTruthy();
  });

  it('reads the analysis of the revision on display, not of another one', async () => {
    useTmolStore.getState().setBackendUrl('http://tmol.test');
    const base = {
      label: 'input',
      operation: 'load',
      jobId: null,
      sha256: 'a'.repeat(64),
      verified: true,
      text: 'ATOM',
      format: 'pdb' as const,
    };
    useTmolStore
      .getState()
      .setRevisions(
        'obj',
        appendRevision(createHistory('obj', '1ubq', base), { ...base, label: 'repack' }),
      );
    useTmolStore.getState().setResult('obj', 2, {
      jobId: 'job-2',
      objectId: 'obj',
      revision: 2,
      revisionIndex: 2,
      scoreFunction: 'beta2016',
      totalScore: 7,
      residues: [],
      result: result({ totalScore: 7 }),
    });
    render(<TmolPanel extension={extension} onClose={() => {}} />);

    const summary = (await screen.findByTestId('tmol-analysis-summary')).textContent ?? '';
    expect(summary).toContain('total 7.00');
    expect(screen.getByTestId('tmol-last-job').textContent).toContain('parse 2 ms');
  });

  it('pages the provider job history through the command layer', () => {
    useTmolStore.getState().setBackendUrl('http://tmol.test');
    useTmolStore.getState().setJobPage({
      total: 25,
      limit: 10,
      offset: 10,
      jobs: [
        {
          jobId: 'abcdef0123456789',
          state: 'succeeded',
          operation: 'tmol.score',
          created: null,
          finished: null,
          attempts: 1,
          device: 'cpu',
          cacheHit: true,
          error: null,
        },
      ],
    });
    render(<TmolPanel extension={extension} onClose={() => {}} />);

    const table = screen.getByTestId('tmol-jobs-table');
    expect(table.textContent).toContain('abcdef01');
    expect(table.textContent).toContain('succeeded · cache hit');
    expect(table.textContent).toContain('tmol.score');
    expect(screen.getByText('11–11 of 25')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Next job page' }));
    expect(mocks.runCommandFromUi).toHaveBeenLastCalledWith('tmol jobs, limit=10, offset=20', 'gui');

    fireEvent.click(screen.getByRole('button', { name: 'Previous job page' }));
    expect(mocks.runCommandFromUi).toHaveBeenLastCalledWith('tmol jobs, limit=10, offset=0', 'gui');

    fireEvent.change(screen.getByTestId('tmol-jobs-state'), { target: { value: 'failed' } });
    expect(mocks.runCommandFromUi).toHaveBeenLastCalledWith(
      'tmol jobs, limit=10, offset=0, state=failed',
      'gui',
    );
  });

  it('keeps the job history inert until a backend is configured', () => {
    render(<TmolPanel extension={extension} onClose={() => {}} />);

    expect(screen.getByText('Not read yet.')).toBeTruthy();
    expect(screen.getByTestId('tmol-jobs-state').hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Refresh' }).hasAttribute('disabled')).toBe(true);
    expect(mocks.runCommandFromUi).not.toHaveBeenCalled();
  });
});
