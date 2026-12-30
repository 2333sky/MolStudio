/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REU_CAVEAT } from '@/tmol/analysis';
import { appendRevision, createHistory } from '@/tmol/revisions';
import { resetTmolStore, useTmolStore } from '@/tmol/store';
import type { TmolJobResult, TmolResidueScore } from '@/tmol/types';
import TmolAnalysis from '@/components/tmol/TmolAnalysis';
import { CompareViewport } from '@/components/tmol/CompareViewport';

const mocks = vi.hoisted(() => ({
  highlightResidues: vi.fn(),
  downloadText: vi.fn(),
  matchCamera: vi.fn(),
}));

vi.mock('@/stores/studioStore', () => ({
  studioApi: { highlightResidues: mocks.highlightResidues },
  useStudio: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ lighting: { background: '#101014' } }),
  session: { cameraSnapshot: () => null },
  activeRepKinds: [],
}));

vi.mock('@/app/fileIo', () => ({ downloadText: mocks.downloadText }));

vi.mock('@/tmol/compareViewport', () => ({
  CompareViewport: class FakeCompareViewport {
    async close(): Promise<void> {}
    async open(): Promise<void> {}
    isOpen(): boolean {
      return true;
    }
    matchCamera(): void {
      mocks.matchCamera();
    }
    resetCamera(): void {}
  },
}));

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
    identity: { authority: 'auth', verified: true, reason: null },
    ...overrides,
  };
}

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

function history() {
  const base = {
    label: 'Input',
    operation: 'input',
    jobId: null,
    sha256: 'a'.repeat(64),
    verified: true,
    text: 'ATOM      1  N   ALA A   1',
    format: 'pdb' as const,
  };
  return appendRevision(createHistory('obj', '1ubq', base), {
    ...base,
    label: 'Repack',
    operation: 'tmol.repack',
    sha256: 'b'.repeat(64),
    text: 'ATOM      1  N   ALA A   1  ',
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetTmolStore();
});

afterEach(() => {
  cleanup();
  resetTmolStore();
});

describe('TmolAnalysis visual expression and prose trimming', () => {
  it('renders a compact visual empty state with tooltip hint and no extra Score button', () => {
    const { container } = render(<TmolAnalysis objectId="obj" objectName="1ubq" />);
    const empty = container.querySelector('.ms-tmol__empty') as HTMLElement;
    expect(empty).not.toBeNull();
    expect(empty.getAttribute('title')).toContain('Run Score');
    expect(empty.querySelector('button')).toBeNull();
    expect(empty.querySelector('.ms-tmol__empty-chip')?.textContent).toBe('Score · REU');
    expect(empty.textContent).toContain('No TMol result yet.');
  });

  it('renders verified Badge tag and single-node summary line carrying its full tooltip', async () => {
    publish(1);
    const { container } = render(<TmolAnalysis objectId="obj" objectName="1ubq" revisionIndex={1} />);
    const summary = await screen.findByTestId('tmol-analysis-summary');

    expect(summary.childNodes.length).toBe(1);
    expect(summary.childNodes[0].nodeType).toBe(3);
    expect(summary.getAttribute('title')).toBe(summary.textContent);
    expect(summary.textContent).toContain('tmol.score · beta2016 · total 3.00');

    const verifiedTag = container.querySelector('.ms-tmol__tag--ok');
    expect(verifiedTag?.textContent).toBe('verified');
    expect(verifiedTag?.querySelector('svg')).not.toBeNull();
  });

  it('draws an SVG crosshair cursor line on bar hover without changing bar rect counts', async () => {
    publish(1);
    render(<TmolAnalysis objectId="obj" objectName="1ubq" revisionIndex={1} />);
    const chart = await screen.findByTestId('tmol-energy-chart');
    const bars = chart.querySelectorAll('rect');
    expect(bars).toHaveLength(2);
    expect(chart.querySelectorAll('line.ms-tmol-chart__cursor')).toHaveLength(0);

    fireEvent.pointerOver(bars[1]);
    const cursor = chart.querySelectorAll('line.ms-tmol-chart__cursor');
    expect(cursor).toHaveLength(1);
    expect(Number(cursor[0].getAttribute('x1'))).toBeGreaterThan(0);
    expect(chart.querySelectorAll('rect')).toHaveLength(2);
    expect(screen.getByTestId('tmol-energy-readout').getAttribute('title')).toBeTruthy();

    fireEvent.pointerOut(bars[1]);
    expect(chart.querySelectorAll('line.ms-tmol-chart__cursor')).toHaveLength(0);
  });

  it('adds crosshair cursor and native tooltip to gradient and convergence charts', async () => {
    publish(1, {
      gradients: [
        { chain: 'A', resi: '1', resn: 'ALA', block: 0, gradient: 18.5 },
        { chain: 'A', resi: '2', resn: 'GLY', block: 0, gradient: 4 },
      ],
      totalGradientNorm: 19,
      convergence: {
        kind: 'minimize',
        truncated: false,
        runs: [{ index: 0, iterations: 4, evaluations: 9, points: [[0, 3], [9, 1]] }],
      },
    });
    render(<TmolAnalysis objectId="obj" objectName="1ubq" revisionIndex={1} />);

    const grad = await screen.findByTestId('tmol-gradient-chart');
    const rects = grad.querySelectorAll('rect');
    expect(rects).toHaveLength(2);
    fireEvent.pointerOver(rects[0]);
    expect(grad.querySelectorAll('line.ms-tmol-chart__cursor')).toHaveLength(1);
    expect(grad.querySelectorAll('rect')).toHaveLength(2);
    fireEvent.pointerOut(rects[0]);
    expect(grad.querySelectorAll('line.ms-tmol-chart__cursor')).toHaveLength(0);

    const conv = screen.getByTestId('tmol-convergence');
    expect(conv.querySelector('svg > title')?.textContent).toContain('evaluations');
    expect(conv.querySelector('svg > title')?.textContent).toContain('REU');
  });

  it('gives pair cells full-value tooltips and keeps truncation prose on a titled single line', async () => {
    publish(1, {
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
    render(<TmolAnalysis objectId="obj" objectName="1ubq" revisionIndex={1} />);
    const matrix = await screen.findByTestId('tmol-pair-matrix');
    const cell = matrix.querySelector('button')!;
    expect(matrix.querySelectorAll('button')).toHaveLength(1);
    expect(cell.getAttribute('title')).toContain('REU');
    expect(cell.getAttribute('title')).toContain('4.000');
  });

  it('keeps terms open, provenance collapsed and methods/notes/caveat compact in comparison', async () => {
    publish(1, { seed: 1, parameters: { seed: 1 } });
    const changedResidues = residues(2);
    changedResidues[1] = { ...changedResidues[1], resn: 'SER' };
    publish(2, { seed: 7, parameters: { seed: 7 }, residues: changedResidues, totalScore: 6 });

    render(<TmolAnalysis objectId="obj" objectName="1ubq" revisionIndex={2} />);
    await screen.findByTestId('tmol-analysis-summary');
    fireEvent.change(screen.getByTestId('tmol-compare-revision'), { target: { value: '1' } });
    fireEvent.change(screen.getByTestId('tmol-compare-mode'), { target: { value: 'exploratory' } });

    expect(await screen.findByTestId('tmol-comparison-table')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();

    const method = await screen.findByTestId('tmol-comparison-method');
    expect(method.childNodes.length).toBe(1);
    expect(method.getAttribute('title')).toBe(method.textContent);

    const notesSummary = screen.getByText('Comparison notes');
    const notesDetails = notesSummary.closest('details')!;
    expect(notesDetails.hasAttribute('open')).toBe(false);
    expect(notesDetails.querySelectorAll('.ms-tmol__notes li').length).toBeGreaterThan(0);

    const caveat = screen.getByTestId('tmol-comparison-caveat');
    expect(caveat.getAttribute('title')).toBe(REU_CAVEAT);
    expect(caveat.textContent).toContain(REU_CAVEAT);
    expect(caveat.querySelector('.ms-tmol__caveat-tag')?.textContent).toBe('Model energy Δ');

    const rangeWrap = screen.getByTestId('tmol-compare-range').parentElement!;
    expect(rangeWrap.classList.contains('ms-tmol__input-wrap')).toBe(true);
    expect(rangeWrap.querySelector('.ms-tmol__unit')?.textContent).toBe('REU');

    expect(screen.getByTestId('tmol-terms').closest('details')!.hasAttribute('open')).toBe(true);
    expect(screen.getByTestId('tmol-provenance').hasAttribute('open')).toBe(false);
  });

  it('keeps exactly one role=alert outside collapsed notes when comparison is refused', async () => {
    publish(1, { scoreFunction: 'beta2016' });
    publish(2, { scoreFunction: 'ref2015' });

    render(<TmolAnalysis objectId="obj" objectName="1ubq" revisionIndex={2} />);
    await screen.findByTestId('tmol-analysis-summary');
    fireEvent.change(screen.getByTestId('tmol-compare-revision'), { target: { value: '1' } });
    fireEvent.change(screen.getByTestId('tmol-compare-mode'), { target: { value: 'controlled' } });

    await screen.findByRole('alert');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.queryByTestId('tmol-comparison-table')).toBeNull();
  });
});

describe('CompareViewport bar chrome', () => {
  it('keeps direct v1 vs v2 title text and adds data ramp and Astryx mode Badge', async () => {
    useTmolStore.getState().setRevisions('obj', history());
    publish(1);
    publish(2);
    useTmolStore.getState().setCompare({ objectId: 'obj', revision: 1, range: null });

    render(<CompareViewport />);
    const root = await screen.findByTestId('tmol-compare-viewport');
    const titleSpan = root.querySelector('.ms-compare__title') as HTMLElement;
    expect(titleSpan.textContent).toContain('v1 vs v2');
    // Direct text nodes still spell `v1 vs v2` for E2E getByText / text matchers.
    expect(Array.from(titleSpan.childNodes).some((node) => node.nodeType === 3 && node.textContent?.includes('vs'))).toBe(
      true,
    );
    expect(root.querySelector('.ms-compare__ramp')?.getAttribute('aria-hidden')).toBe('true');
    const mode = root.querySelector('.ms-compare__mode');
    expect(mode?.getAttribute('data-mode')).toBeTruthy();
    expect(mode?.textContent).toBeTruthy();
    expect(root.querySelector('.ms-compare__mode-tip')?.getAttribute('title')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Match camera' }).getAttribute('title')).toContain('Align');
    expect(screen.getByRole('button', { name: 'Close comparison viewport' })).toBeTruthy();
  });
});
