/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAnalysisWorker } from '@/tmol/analysisClient';
import { resetTmolStore, useTmolStore } from '@/tmol/store';
import type { TmolJobResult, TmolResidueScore } from '@/tmol/types';
import TmolAnalysis from '@/components/tmol/TmolAnalysis';

/**
 * Workbench UI state tests for TmolAnalysis: provenance rows reflect only real
 * result fields (with full-hash clipboard copy), controlled comparisons are
 * badged distinctly from exploratory or downgraded ones, and the diverging bar
 * chart handles zero-span data and live hover readout.
 */

const mocks = vi.hoisted(() => ({
  highlightResidues: vi.fn(),
  downloadText: vi.fn(),
  writeText: vi.fn(async (_text: string) => {}),
}));

vi.mock('@/stores/studioStore', () => ({
  studioApi: { highlightResidues: mocks.highlightResidues },
  useStudio: (selector: (state: Record<string, unknown>) => unknown) => selector({}),
  session: {},
  activeRepKinds: [],
}));

vi.mock('@/app/fileIo', () => ({ downloadText: mocks.downloadText }));

function residue(index: number, score: number, extra: Partial<TmolResidueScore> = {}): TmolResidueScore {
  return {
    chain: 'A',
    resi: String(index + 1),
    resn: 'ALA',
    score,
    authChain: 'A',
    authSeq: index + 1,
    insCode: '',
    ...extra,
  };
}

function richResult(overrides: Partial<TmolJobResult> = {}): TmolJobResult {
  return {
    operation: 'tmol.score',
    inputSha256: 'c'.repeat(64),
    inputFormat: 'pdb',
    seed: 1,
    totalScore: -42.125,
    scoreFunction: 'beta2016',
    terms: [{ name: 'fa_atr', value: -60, weight: 1 }],
    residues: [residue(0, -2.5), residue(1, 5)],
    pairs: [],
    artifacts: [{ name: 'final.pdb', sha256: 'd'.repeat(64), size: 2048 }],
    parameters: { seed: 1 },
    identity: { authority: 'auth', verified: true, reason: null },
    device: 'cpu',
    tmolVersion: '1.1.0',
    torchVersion: '2.15.0+cpu',
    parseMs: 2,
    computeMs: 85.4,
    peakRssBytes: 1024 * 1024,
    ...overrides,
  };
}

function publish(revision: number, result: TmolJobResult): void {
  useTmolStore.getState().setResult('obj', revision, {
    jobId: `job-${revision}-abcdef`,
    objectId: 'obj',
    revision,
    revisionIndex: revision,
    scoreFunction: result.scoreFunction,
    totalScore: result.totalScore,
    residues: [],
    result,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetTmolStore();
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: mocks.writeText },
    configurable: true,
  });
});

afterEach(() => {
  cleanup();
  setAnalysisWorker(null);
  resetTmolStore();
});

describe('TMol workbench UI states', () => {
  it('renders headline total, conditional provenance fields and copies the full digest', async () => {
    publish(1, richResult());
    const { unmount } = render(<TmolAnalysis objectId="obj" objectName="1crn" revisionIndex={1} />);

    const hero = await screen.findByTestId('tmol-total-card');
    expect(hero.textContent).toContain('-42.13');
    expect(hero.textContent).toContain('REU');

    const prov = screen.getByTestId('tmol-provenance');
    expect(prov.querySelector('[data-prov="authority"]')?.textContent).toContain('auth (verified)');
    expect(prov.querySelector('[data-prov="inputFormat"]')?.textContent).toContain('PDB');
    expect(prov.querySelector('[data-prov="jobId"]')?.textContent).toContain('job-1-abcdef');
    expect(prov.querySelector('[data-prov="artifact"]')?.textContent).toContain('final.pdb');

    fireEvent.click(screen.getByTestId('tmol-copy-inputSha256'));
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith('c'.repeat(64)));

    fireEvent.click(screen.getByTestId('tmol-copy-jobId'));
    await waitFor(() => expect(mocks.writeText).toHaveBeenCalledWith('job-1-abcdef'));

    // A result without optional fields never invents rows for them.
    unmount();
    publish(2, richResult({ torchVersion: null, identity: undefined, inputFormat: undefined, inputSha256: undefined }));
    render(<TmolAnalysis objectId="obj" objectName="1crn" revisionIndex={2} />);
    const sparse = await screen.findByTestId('tmol-provenance');
    expect(sparse.querySelector('[data-prov="torchVersion"]')).toBeNull();
    expect(sparse.querySelector('[data-prov="authority"]')).toBeNull();
    expect(sparse.querySelector('[data-prov="inputFormat"]')).toBeNull();
    expect(sparse.querySelector('[data-prov="inputSha256"]')).toBeNull();
  });

  it('keeps a fully matching controlled comparison labelled controlled with change counts', async () => {
    publish(1, richResult());
    publish(2, richResult({ totalScore: -40.125, residues: [residue(0, -0.5), residue(1, 5)] }));
    render(<TmolAnalysis objectId="obj" objectName="1crn" revisionIndex={2} />);

    await screen.findByTestId('tmol-analysis-summary');
    fireEvent.change(screen.getByTestId('tmol-compare-revision'), { target: { value: '1' } });
    fireEvent.change(screen.getByTestId('tmol-compare-mode'), { target: { value: 'controlled' } });

    const banner = (await screen.findByText('Controlled comparison')).closest('.ms-tmol__mode-banner');
    expect(banner?.getAttribute('data-tone')).toBe('ok');
    expect(screen.getByTestId('tmol-comparison-table')).toBeTruthy();
    expect(screen.getByTestId('tmol-analysis').textContent).toContain('Conformation');
  });

  it('surfaces a controlled request downgraded to exploratory with the exact shortfall reasons', async () => {
    publish(1, richResult());
    publish(2, richResult({ seed: 7, parameters: { seed: 7 } }));
    render(<TmolAnalysis objectId="obj" objectName="1crn" revisionIndex={2} />);

    await screen.findByTestId('tmol-analysis-summary');
    fireEvent.change(screen.getByTestId('tmol-compare-revision'), { target: { value: '1' } });
    fireEvent.change(screen.getByTestId('tmol-compare-mode'), { target: { value: 'controlled' } });

    const banner = (await screen.findByText('Downgraded to exploratory')).closest('.ms-tmol__mode-banner');
    expect(banner?.getAttribute('data-tone')).toBe('warning');
    expect(screen.getByRole('alert').textContent).toContain('Different seeds: 7 and 1.');
    expect(screen.queryByTestId('tmol-comparison-table')).toBeNull();
  });

  it('draws finite bars for an all-zero result and shows a live residue readout on hover', async () => {
    publish(1, richResult({ totalScore: 0, residues: [residue(0, 0), residue(1, 0)] }));
    render(<TmolAnalysis objectId="obj" objectName="1crn" revisionIndex={1} />);

    const chart = await screen.findByTestId('tmol-energy-chart');
    expect(chart.getAttribute('aria-label')).toContain('scale ±1.00');
    const rects = Array.from(chart.querySelectorAll('rect'));
    expect(rects).toHaveLength(2);
    for (const rect of rects) {
      expect(Number.isFinite(Number(rect.getAttribute('y')))).toBe(true);
      expect(Number(rect.getAttribute('height'))).toBeGreaterThan(0);
    }

    const readout = screen.getByTestId('tmol-energy-readout');
    expect(readout.textContent).toContain('2 residues');

    fireEvent.pointerOver(rects[1]);
    expect(readout.textContent).toContain('ALA A:2');
    expect(readout.textContent).toContain('REU');

    fireEvent.pointerOut(rects[1]);
    expect(screen.getByTestId('tmol-energy-readout').textContent).toContain('2 residues');
  });
});
