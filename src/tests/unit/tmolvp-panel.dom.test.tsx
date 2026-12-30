/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlaskConical } from 'lucide-react';
import type { RailExtension } from '@/app/railExtensions';
import { preflightChecks } from '@/components/tmol/format';
import { resetTmolStore, useTmolStore } from '@/tmol/store';
import type { TmolCapabilities } from '@/tmol/types';
import TmolPanel from '@/components/tmol/TmolPanel';

/**
 * Viewport/TMol swarm contracts for TmolPanel: Astryx Badge / ProgressBar /
 * StatusDot integration, preflight segmented meter, collapsible parameter
 * groups and the mutation substitution badge.
 */

const mocks = vi.hoisted(() => ({
  state: { objects: [] as any[], sequences: undefined as any } as Record<string, any>,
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

const OBJECT = { id: 'obj', name: '1ubq', atomCount: 4, residueCount: 2, format: 'pdb' };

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

function readyBackend() {
  useTmolStore.getState().setBackendUrl('http://tmol.test');
  useTmolStore.getState().setCapabilities(capabilities());
}

beforeAll(() => {
  (globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  resetTmolStore();
  mocks.state = { objects: [OBJECT], sequences: undefined };
});

afterEach(() => {
  cleanup();
  resetTmolStore();
});

describe('TmolPanel Astryx badges, progress and status dots', () => {
  it('renders the format tag as an Astryx neutral Badge with local chip styling', () => {
    const { container, rerender } = render(<TmolPanel extension={extension} onClose={() => {}} />);
    const pdbTag = container.querySelector('.ms-tmol__tag');
    expect(pdbTag?.textContent).toBe('PDB');
    expect(pdbTag?.firstElementChild?.tagName.toLowerCase()).toBe('span');
    expect(pdbTag?.querySelector('span')?.textContent).toBe('PDB');

    mocks.state = { objects: [{ ...OBJECT, format: 'mmcif' }], sequences: undefined };
    rerender(<TmolPanel extension={extension} onClose={() => {}} />);
    expect(container.querySelector('.ms-tmol__tag')?.textContent).toBe('mmCIF');
  });

  it('wraps provider StatusDot in an aria-hidden visual wrapper and keeps status text', () => {
    const { container } = render(<TmolPanel extension={extension} onClose={() => {}} />);
    const status = screen.getByText('No backend configured').closest('.ms-tmol__status');
    expect(status).not.toBeNull();
    const dot = status!.querySelector('.ms-tmol__status-dot');
    expect(dot).not.toBeNull();
    expect(dot?.getAttribute('aria-hidden')).toBe('true');
    expect(dot?.textContent).toBe('');
    expect(dot?.firstElementChild).not.toBeNull();
  });

  it('uses Astryx ProgressBar with determinate percentage and indeterminate mode', () => {
    const { container } = render(<TmolPanel extension={extension} onClose={() => {}} />);
    act(() => {
      useTmolStore.getState().setJob({
        action: 'repack',
        objectId: 'obj',
        jobId: 'abcdef1234567890',
        state: 'running',
        progress: 0.4,
        message: null,
      });
    });

    const bar = screen.getByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBe('40');
    expect(bar.getAttribute('aria-valuemin')).toBe('0');
    expect(bar.getAttribute('aria-valuemax')).toBe('100');
    expect(container.querySelector('.ms-tmol__progress')?.getAttribute('data-indeterminate')).toBeNull();
    const summaryText = container.querySelector('.ms-tmol__job-summary')?.textContent ?? '';
    expect(summaryText).toContain('Repack · running');
    expect(summaryText).toContain('abcdef12');
    expect(summaryText).toContain('40%');

    act(() => {
      useTmolStore.getState().setJob({
        action: 'relax',
        objectId: 'obj',
        jobId: null,
        state: 'queued',
        progress: null,
        message: null,
      });
    });
    const indeterminate = screen.getByRole('progressbar');
    expect(indeterminate.getAttribute('aria-valuenow')).toBeNull();
    expect(container.querySelector('.ms-tmol__progress')?.getAttribute('data-indeterminate')).toBe('true');
  });

  it('renders pulsing visual StatusDots in job history without duplicate status text', () => {
    useTmolStore.getState().setJobPage({
      total: 1,
      limit: 10,
      offset: 0,
      jobs: [
        {
          jobId: 'job-1',
          state: 'running',
          operation: 'tmol.score',
          created: 1,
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
    expect(table.textContent).toContain('running · cache hit');
    const cellDot = table.querySelector('.ms-tmol__job-state-cell .ms-tmol__status-dot');
    expect(cellDot?.getAttribute('aria-hidden')).toBe('true');
    expect(cellDot?.querySelector('[aria-label]')).not.toBeNull();
  });
});

describe('TmolPanel preflight meter, groups and mutation badge', () => {
  it('summarises preflight checks in a proportional meter with matching counts', () => {
    readyBackend();
    const { container } = render(<TmolPanel extension={extension} onClose={() => {}} />);

    const items = container.querySelectorAll('.ms-tmol__preflight > li');
    const expected = preflightChecks({
      configured: true,
      capabilityState: useTmolStore.getState().capabilityState,
      capabilities: useTmolStore.getState().capabilities,
      object: OBJECT as never,
      inspect: null,
      inspectObjectId: null,
    });
    const pass = expected.filter((check) => check.state === 'pass').length;
    expect(container.querySelector('.ms-tmol__preflight-count')?.textContent).toBe(`${pass}/${items.length}`);
    expect(container.querySelector('.ms-tmol__preflight-meter')?.getAttribute('title')).toContain('Readiness:');

    const bar = container.querySelector('.ms-tmol__preflight-bar')!;
    const segments = Array.from(bar.children) as HTMLElement[];
    expect(segments.length).toBeGreaterThan(0);
    for (const segment of segments) {
      const state = segment.getAttribute('data-state');
      expect(segment.style.flexGrow).toBe(String(expected.filter((c) => c.state === state).length));
    }
  });

  it('groups parameters into three open <details> with native selects and unit adornments', () => {
    const { container } = render(<TmolPanel extension={extension} onClose={() => {}} />);
    const groups = container.querySelectorAll('details.ms-tmol-group');
    expect(groups).toHaveLength(3);
    for (const group of groups) expect(group.hasAttribute('open')).toBe(true);
    expect(container.textContent).toContain('Run & output');
    expect(container.textContent).toContain('Minimize & relax');
    expect(container.textContent).toContain('Point mutation');

    expect(screen.getByLabelText('Space').tagName).toBe('SELECT');
    expect(screen.getByLabelText('To').tagName).toBe('SELECT');
    expect((screen.getByLabelText('To') as HTMLSelectElement).value).toBe('');
    expect(container.querySelector('#tmol-shell')?.parentElement?.classList.contains('ms-tmol__input-wrap')).toBe(
      true,
    );
  });

  it('replaces operation hints with title tooltips and a REU unit marker on Score', () => {
    const { container } = render(<TmolPanel extension={extension} onClose={() => {}} />);
    expect(container.querySelectorAll('.ms-tmol__action-hint')).toHaveLength(0);
    const score = container.querySelector<HTMLButtonElement>('[data-tmol-action="score"]')!;
    expect(score.querySelector('.ms-tmol__action-unit')?.textContent).toBe('REU');
    expect(score.getAttribute('title')).toContain('Pose & residue REU');
    const repack = container.querySelector<HTMLButtonElement>('[data-tmol-action="repack"]')!;
    expect(repack.querySelector('.ms-tmol__action-unit')).toBeNull();
    expect(repack.getAttribute('title')).toContain('Side-chain packing');
  });

  it('shows WT fallback then sequence wild-type code and target in the mutation badge', () => {
    const { container, rerender } = render(<TmolPanel extension={extension} onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText('Residue'), { target: { value: 'A:25' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: 'GLY' } });

    let badge = container.querySelector('.ms-tmol__mut-badge')!;
    expect(badge.getAttribute('data-valid')).toBe('true');
    expect(badge.querySelector('.ms-tmol__mut-from')?.textContent).toBe('WT');
    expect(badge.querySelector('.ms-tmol__mut-pos')?.textContent).toBe('A:25');
    expect(badge.querySelector('.ms-tmol__mut-to')?.textContent).toBe('GLY');

    mocks.state = {
      objects: [OBJECT],
      sequences: [
        {
          objectId: 'obj',
          chain: 'A',
          residues: [{ resi: '25', resn: 'ala', code: 'A', selected: false, polymer: true }],
        },
      ],
    };
    rerender(<TmolPanel extension={extension} onClose={() => {}} />);
    badge = container.querySelector('.ms-tmol__mut-badge')!;
    expect(badge.querySelector('.ms-tmol__mut-from')?.textContent).toBe('ALA');
    expect(badge.getAttribute('title')).toContain('ALA → GLY');
  });

  it('distinguishes pending target and invalid residue format without extra alerts', () => {
    const { container } = render(<TmolPanel extension={extension} onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText('Residue'), { target: { value: 'A:25' } });
    const pending = container.querySelector('.ms-tmol__mut-badge[data-valid="pending"]')!;
    expect(pending.querySelector('.ms-tmol__mut-to')?.getAttribute('data-pending')).toBe('true');
    expect(pending.querySelector('.ms-tmol__mut-to')?.textContent).toBe('?');

    fireEvent.change(screen.getByLabelText('Residue'), { target: { value: 'not-a-residue' } });
    expect(container.querySelector('.ms-tmol__mut-badge')).toBeNull();
    const invalid = container.querySelector('.ms-tmol__mut-invalid')!;
    expect(invalid.getAttribute('data-valid')).toBe('false');
    expect(invalid.textContent).toContain('Format: chain:resi');
    expect(invalid.getAttribute('title')).toContain('chain:number');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
