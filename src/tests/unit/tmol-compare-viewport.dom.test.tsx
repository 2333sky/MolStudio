import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendRevision, createHistory } from '@/tmol/revisions';
import { resetTmolStore, useTmolStore } from '@/tmol/store';
import type { TmolJobResult } from '@/tmol/types';
import { CompareViewport } from '@/components/tmol/CompareViewport';

/**
 * Second viewport component contract: it renders nothing until both sides of a
 * comparison carry a result, and it refuses a comparison whose two sides did
 * not use the same method instead of showing two structures on a scale that
 * means nothing.
 */

vi.mock('@/stores/studioStore', () => ({
  useStudio: (selector: (state: { lighting: { background: string } }) => unknown) =>
    selector({ lighting: { background: '#101014' } }),
  session: { cameraSnapshot: () => null },
  studioApi: {},
  activeRepKinds: [],
}));

function result(overrides: Partial<TmolJobResult> = {}): TmolJobResult {
  return {
    operation: 'tmol.score',
    totalScore: 3,
    scoreFunction: 'beta2016',
    terms: [],
    residues: [{ chain: 'A', resi: '1', resn: 'ALA', score: -2 }],
    pairs: [],
    artifacts: [],
    device: 'cpu',
    ...overrides,
  };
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
  // v2 is the revision on display; v1 is the one compared with it.
  return appendRevision(createHistory('obj', '1ubq', base), {
    ...base,
    label: 'Repack',
    operation: 'tmol.repack',
    sha256: 'b'.repeat(64),
    text: 'ATOM      1  N   ALA A   1  ',
  });
}

function publish(revision: number, overrides: Partial<TmolJobResult> = {}): void {
  useTmolStore.getState().setResult('obj', revision, {
    jobId: `job-${revision}`,
    objectId: 'obj',
    revision,
    revisionIndex: revision,
    scoreFunction: 'beta2016',
    totalScore: 3,
    residues: [],
    result: result(overrides),
  });
}

beforeEach(() => {
  resetTmolStore();
});

afterEach(() => {
  cleanup();
  resetTmolStore();
});

describe('comparison viewport panel', () => {
  it('renders nothing while no comparison is asked for', () => {
    const { container } = render(<CompareViewport />);

    expect(container.firstChild).toBeNull();
  });

  it('renders nothing while one side has no result', () => {
    useTmolStore.getState().setRevisions('obj', history());
    publish(2);
    useTmolStore.getState().setCompare({ objectId: 'obj', revision: 1, range: null });

    const { container } = render(<CompareViewport />);

    expect(container.firstChild).toBeNull();
  });

  it('refuses two sides that used different methods, and closes on demand', () => {
    useTmolStore.getState().setRevisions('obj', history());
    publish(1);
    publish(2, { operation: 'tmol.repack' });
    useTmolStore.getState().setCompare({ objectId: 'obj', revision: 1, range: null });

    render(<CompareViewport />);

    const panel = screen.getByTestId('tmol-compare-viewport');
    expect(panel.textContent).toContain('Comparison refused');
    expect(screen.getByRole('alert').textContent).toContain('Different operations');

    fireEvent.click(screen.getByRole('button', { name: 'Close comparison viewport' }));
    expect(useTmolStore.getState().compare).toBeNull();
    expect(screen.queryByTestId('tmol-compare-viewport')).toBeNull();
  });
});
