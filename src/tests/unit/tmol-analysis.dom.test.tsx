/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAnalysisWorker, type AnalysisWorkerLike } from '@/tmol/analysisClient';
import { resultKey, resetTmolStore, useTmolStore } from '@/tmol/store';
import type { TmolJobResult, TmolResidueScore } from '@/tmol/types';
import TmolAnalysis from '@/components/tmol/TmolAnalysis';

/**
 * Analysis panel contract: every view is a projection of the result of the
 * revision on display, the table and the charts page instead of cutting
 * silently, hovering any view highlights the same residue in the structure, a
 * comparison is refused unless both sides used the same method, and an export
 * carries its source. The studio store and the file writer are mocked so
 * nothing boots Mol* and nothing touches the disk.
 *
 * The views are built off the main thread (`requestAnalysis`), so every
 * assertion waits for the view it needs instead of assuming a synchronous
 * render.
 */

const mocks = vi.hoisted(() => ({
  highlightResidues: vi.fn(),
  downloadText: vi.fn(),
}));

vi.mock('@/stores/studioStore', () => ({
  studioApi: { highlightResidues: mocks.highlightResidues },
  useStudio: (selector: (state: Record<string, unknown>) => unknown) => selector({}),
  session: {},
  activeRepKinds: [],
}));

vi.mock('@/app/fileIo', () => ({ downloadText: mocks.downloadText }));

function residues(count: number): TmolResidueScore[] {
  return Array.from({ length: count }, (_unused, index) => ({
    chain: 'A',
    resi: String(index + 1),
    resn: index % 2 === 0 ? 'ALA' : 'GLY',
    score: index === 1 ? 5 : -2,
  }));
}

function result(overrides: Partial<TmolJobResult> = {}): TmolJobResult {
  return {
    operation: 'tmol.score',
    inputSha256: 'a'.repeat(64),
    seed: 1,
    totalScore: 3,
    scoreFunction: 'beta2016',
    terms: [
      { name: 'fa_atr', value: -30, weight: 1 },
      { name: 'fa_rep', value: 12, weight: 1 },
    ],
    residues: residues(2),
    pairs: [],
    artifacts: [],
    device: 'cpu',
    tmolVersion: '1.1.0',
    torchVersion: '2.15.0+cpu',
    parseMs: 1.5,
    computeMs: 120.5,
    peakRssBytes: 2 * 1024 * 1024 * 1024,
    ...overrides,
  };
}

/** Publishes one result for object `obj` and renders the panel over it. */
function show(overrides: Partial<TmolJobResult> = {}) {
  useTmolStore.getState().setScores('obj', {
    jobId: 'job-9',
    objectId: 'obj',
    revision: 2,
    scoreFunction: 'beta2016',
    totalScore: 3,
    residues: [],
    result: result(overrides),
  });
  return render(<TmolAnalysis objectId="obj" objectName="1ubq" />);
}

/** Files one result under a TMol revision, the way a finished job does. */
function publish(revision: number, overrides: Partial<TmolJobResult> = {}): void {
  useTmolStore.getState().setResult('obj', revision, {
    jobId: `job-${revision}`,
    objectId: 'obj',
    revision,
    revisionIndex: revision,
    scoreFunction: 'beta2016',
    totalScore: overrides.totalScore ?? 3,
    residues: [],
    result: result(overrides),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetTmolStore();
});

afterEach(() => {
  cleanup();
  setAnalysisWorker(null);
  resetTmolStore();
});

describe('TMol analysis panel', () => {
  it('says so when the object has no result yet', () => {
    render(<TmolAnalysis objectId="obj" objectName="1ubq" />);

    expect(screen.getByTestId('tmol-analysis').textContent).toContain('No TMol result yet.');
    expect(screen.queryByTestId('tmol-energy-chart')).toBeNull();
  });

  it('draws one bar per residue on one fixed scale, and no view the result lacks', async () => {
    show();

    const chart = await screen.findByTestId('tmol-energy-chart');
    expect(chart.getAttribute('aria-label')).toContain('scale ±5.00');
    expect(chart.querySelectorAll('rect')).toHaveLength(2);
    // Nothing was invented for fields the provider did not send.
    expect(screen.queryByTestId('tmol-gradient-chart')).toBeNull();
    expect(screen.queryByTestId('tmol-pair-matrix')).toBeNull();
    expect(screen.queryByTestId('tmol-convergence')).toBeNull();
  });

  it('draws the gradients the job produced', async () => {
    show({
      gradients: [{ chain: 'A', resi: '1', resn: 'ALA', block: 0, gradient: 18.5 }],
      totalGradientNorm: 35.8,
    });

    const chart = await screen.findByTestId('tmol-gradient-chart');
    expect(chart.querySelectorAll('rect')).toHaveLength(1);
    expect(screen.getByText(/Gradient norm · total 35\.80/)).toBeTruthy();
  });

  it('lists the sparse pair matrix, the convergence runs and the weighted terms', async () => {
    show({
      pairMatrix: {
        size: 2,
        threshold: 0.05,
        kept: 1,
        total: 1,
        truncated: false,
        sumKept: 4,
        sumPairs: 4,
        sumIntra: -1,
        entries: [{ a: 0, b: 1, value: 4 }],
      },
      convergence: {
        kind: 'minimize',
        truncated: false,
        runs: [{ index: 0, iterations: 4, evaluations: 9, points: [[0, 3], [9, 1]] }],
      },
    });

    const cells = (await screen.findByTestId('tmol-pair-matrix')).querySelectorAll('button');
    expect(cells).toHaveLength(1);
    expect(cells[0].textContent).toContain('ALA A:1 ↔ GLY A:2');
    expect(screen.getByTestId('tmol-convergence').textContent).toContain(
      'run 0 · 4 iterations · 9 evaluations · 3.00 → 1.00 (Δ 2.00)',
    );
    // Terms read largest magnitude first.
    const terms = Array.from(
      screen.getByTestId('tmol-terms').querySelectorAll('tbody tr'),
    ).map((row) => row.firstElementChild?.textContent);
    expect(terms).toEqual(['fa_atr', 'fa_rep']);
  });

  it('highlights the hovered residue in the structure and clears it on leave', async () => {
    show();
    await screen.findByTestId('tmol-energy-chart');
    const bar = document.querySelector<SVGRectElement>('[data-testid="tmol-energy-chart"] [data-index="1"]');
    if (!bar) throw new Error('no energy bar');

    fireEvent.pointerOver(bar);
    expect(mocks.highlightResidues).toHaveBeenLastCalledWith([
      { objectId: 'obj', chain: 'A', resi: '2' },
    ]);

    fireEvent.pointerOut(bar);
    expect(mocks.highlightResidues).toHaveBeenLastCalledWith(null);
  });

  it('clears the highlight when the panel closes mid-hover', async () => {
    const { unmount } = show();
    await screen.findByTestId('tmol-energy-chart');
    const bar = document.querySelector<SVGRectElement>('[data-testid="tmol-energy-chart"] [data-index="1"]');
    if (!bar) throw new Error('no energy bar');

    fireEvent.pointerOver(bar);
    expect(mocks.highlightResidues).toHaveBeenLastCalledWith([
      { objectId: 'obj', chain: 'A', resi: '2' },
    ]);

    unmount();

    // The highlight is session state, so a closed panel must not leave the
    // residue lit in the structure.
    expect(mocks.highlightResidues).toHaveBeenLastCalledWith(null);
  });

  it('reports a worker that answers nothing instead of waiting for ever', async () => {
    const silent: AnalysisWorkerLike = {
      onmessage: null,
      onerror: null,
      postMessage(message) {
        const { id } = message as { id: number };
        queueMicrotask(() => silent.onmessage?.({ data: { id } }));
      },
      terminate() {},
    };
    setAnalysisWorker(silent);

    show();

    const alert = await screen.findByTestId('tmol-analysis-error');
    expect(alert.textContent).toContain('without a result');
    expect(screen.queryByTestId('tmol-analysis-pending')).toBeNull();
  });

  it('highlights both residues of a hovered pair', async () => {
    show({
      pairMatrix: {
        size: 2,
        threshold: 0.05,
        kept: 1,
        total: 1,
        truncated: false,
        sumKept: 4,
        sumPairs: 4,
        sumIntra: -1,
        entries: [{ a: 0, b: 1, value: 4 }],
      },
    });
    await screen.findByTestId('tmol-pair-matrix');
    const cell = document.querySelector<HTMLButtonElement>('[data-testid="tmol-pair-matrix"] button');
    if (!cell) throw new Error('no pair cell');

    fireEvent.pointerOver(cell);
    expect(mocks.highlightResidues).toHaveBeenLastCalledWith([
      { objectId: 'obj', chain: 'A', resi: '1' },
      { objectId: 'obj', chain: 'A', resi: '2' },
    ]);

    fireEvent.pointerOut(cell);
    expect(mocks.highlightResidues).toHaveBeenLastCalledWith(null);
  });

  it('marks the hovered table row and pages the rest', async () => {
    show({ residues: residues(30) });
    await screen.findByTestId('tmol-residue-table');
    const rows = () =>
      Array.from(document.querySelectorAll('[data-testid="tmol-residue-table"] tbody tr'));

    expect(rows()).toHaveLength(25);
    expect(screen.getByText(/Residues · page 1 of 2 · 30 total/)).toBeTruthy();

    fireEvent.pointerOver(rows()[1]);
    expect(rows()[1].className).toContain('is-hovered');
    expect(mocks.highlightResidues).toHaveBeenLastCalledWith([
      { objectId: 'obj', chain: 'A', resi: '2' },
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(rows()).toHaveLength(5);
    expect(screen.getByText(/Residues · page 2 of 2 · 30 total/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Next' }).hasAttribute('disabled')).toBe(true);
  });

  it('reports a chart it had to cut instead of dropping residues silently', async () => {
    show({ residues: residues(401) });

    await screen.findByTestId('tmol-energy-chart');
    expect(document.querySelectorAll('[data-testid="tmol-energy-chart"] rect')).toHaveLength(400);
    expect(
      screen.getByText('Chart shows the first 400 of 401 residues; the table pages the rest.'),
    ).toBeTruthy();
  });

  it('exports the residues and the whole result with their source', async () => {
    show();
    await screen.findByTestId('tmol-analysis-summary');

    fireEvent.click(screen.getByTestId('tmol-export-csv'));
    const [csvName, csvText, csvMime] = mocks.downloadText.mock.calls[0];
    expect(csvName).toBe('1ubq_tmol-score_residues.csv');
    expect(csvMime).toBe('text/csv;charset=utf-8');
    expect(csvText).toContain('# object: 1ubq');
    expect(csvText).toContain('# job_id: job-9');
    expect(csvText).toContain('# revision: 2');
    expect(csvText).toContain('A,2,GLY,5');

    fireEvent.click(screen.getByTestId('tmol-export-json'));
    const [jsonName, jsonText, jsonMime] = mocks.downloadText.mock.calls[1];
    expect(jsonName).toBe('1ubq_tmol-score.json');
    expect(jsonMime).toBe('application/json;charset=utf-8');
    const parsed = JSON.parse(jsonText as string);
    expect(parsed.provenance).toMatchObject({
      object: '1ubq',
      object_id: 'obj',
      job_id: 'job-9',
      revision: '2',
      input_sha256: 'a'.repeat(64),
    });
    expect(parsed.result.residues).toHaveLength(2);
  });
});

describe('TMol analysis of one revision', () => {
  it('reads the result of the revision on display, never another one', async () => {
    publish(1, { totalScore: 1 });
    publish(2, { totalScore: 4 });

    const first = render(<TmolAnalysis objectId="obj" objectName="1ubq" revisionIndex={1} />);
    expect((await screen.findByTestId('tmol-analysis-summary')).textContent).toContain('total 1.00');
    first.unmount();

    render(<TmolAnalysis objectId="obj" objectName="1ubq" revisionIndex={2} />);
    expect((await screen.findByTestId('tmol-analysis-summary')).textContent).toContain('total 4.00');
  });

  it('says so when the revision on display has no result of its own', () => {
    publish(1);

    render(<TmolAnalysis objectId="obj" objectName="1ubq" revisionIndex={2} />);

    expect(screen.getByTestId('tmol-analysis').textContent).toContain('No TMol result yet.');
  });
});

describe('TMol comparison', () => {
  /** v2 is on display; v1 is the revision it is compared with. */
  function compare(overrides: Partial<TmolJobResult> = {}) {
    publish(1, { residues: residues(30) });
    publish(2, {
      residues: residues(30).map((residue, index) =>
        index === 0 ? { ...residue, score: residue.score + 3 } : residue,
      ),
      ...overrides,
    });
    render(<TmolAnalysis objectId="obj" objectName="1ubq" revisionIndex={2} />);
  }

  it('offers only the revisions that are not on display', async () => {
    compare();
    await screen.findByTestId('tmol-analysis-summary');

    const options = Array.from(
      screen.getByTestId('tmol-compare-revision').querySelectorAll('option'),
    ).map((option) => (option as HTMLOptionElement).value);
    expect(options).toEqual(['', '1']);
  });

  it('compares on one fixed scale and pages the residues', async () => {
    compare();
    await screen.findByTestId('tmol-analysis-summary');

    fireEvent.change(screen.getByTestId('tmol-compare-revision'), { target: { value: '1' } });

    const method = await screen.findByTestId('tmol-comparison-method');
    // v2 is the base (a), v1 the other side (b); the scale is fixed for the
    // table, the panel and the second viewport.
    expect(method.textContent).toContain('v2 vs v1');
    expect(method.textContent).toContain('tmol.score');
    expect(method.textContent).toContain('Δ scale ±3.00');
    expect(useTmolStore.getState().compare).toEqual({ objectId: 'obj', revision: 1, range: null });

    const table = await screen.findByTestId('tmol-comparison-table');
    const rows = () => Array.from(table.querySelectorAll('tbody tr'));
    expect(rows()).toHaveLength(25);
    expect(rows()[0].textContent).toContain('ALA A:1');
    expect(rows()[0].textContent).toContain('-2.000');
    expect(rows()[0].textContent).toContain('1.000');

    fireEvent.click(screen.getByRole('button', { name: 'Next comparison page' }));
    expect(rows()).toHaveLength(5);
    expect(
      screen.getByRole('button', { name: 'Next comparison page' }).hasAttribute('disabled'),
    ).toBe(true);
  });

  it('honours a fixed Δ scale typed by the user', async () => {
    compare();
    await screen.findByTestId('tmol-analysis-summary');

    fireEvent.change(screen.getByTestId('tmol-compare-revision'), { target: { value: '1' } });
    await screen.findByTestId('tmol-comparison-method');

    fireEvent.change(screen.getByTestId('tmol-compare-range'), { target: { value: '10' } });

    const method = await screen.findByTestId('tmol-comparison-method');
    expect(method.textContent).toContain('Δ scale ±10.00');
    expect(useTmolStore.getState().compare?.range).toBe(10);
  });

  it('highlights the residue of a hovered comparison row', async () => {
    compare();
    await screen.findByTestId('tmol-analysis-summary');
    fireEvent.change(screen.getByTestId('tmol-compare-revision'), { target: { value: '1' } });
    const table = await screen.findByTestId('tmol-comparison-table');
    const row = table.querySelector('tbody tr');
    if (!row) throw new Error('no comparison row');

    fireEvent.pointerOver(row);
    expect(mocks.highlightResidues).toHaveBeenLastCalledWith([
      { objectId: 'obj', chain: 'A', resi: '1' },
    ]);
  });

  it('refuses two sides that used different methods instead of mixing them', async () => {
    compare({ operation: 'tmol.minimize' });
    await screen.findByTestId('tmol-analysis-summary');

    fireEvent.change(screen.getByTestId('tmol-compare-revision'), { target: { value: '1' } });

    const method = await screen.findByTestId('tmol-comparison-method');
    expect(method.dataset.tone).toBe('danger');
    expect(screen.getByRole('alert').textContent).toContain('Different operations');
    expect(screen.queryByTestId('tmol-comparison-table')).toBeNull();
  });

  it('keeps a result per revision bounded', () => {
    for (let revision = 1; revision <= 12; revision += 1) publish(revision);

    const keys = Object.keys(useTmolStore.getState().results);
    expect(keys).toHaveLength(8);
    expect(keys).not.toContain(resultKey('obj', 1));
    expect(keys).toContain(resultKey('obj', 12));
  });
});
