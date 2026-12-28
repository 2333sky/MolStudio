/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MorePanel } from '@/components/panels/MorePanel';

const mocks = vi.hoisted(() => ({
  state: {
    activeTool: null as string | null,
    measurePicks: [] as unknown[],
    sequenceVisible: true,
  },
  api: {
    openToolPanel: vi.fn(),
    setSequenceVisible: vi.fn(),
    setActiveTool: vi.fn(),
    cancelMeasure: vi.fn(),
  },
}));

vi.mock('@/stores/studioStore', () => ({
  useStudio: (selector: (state: any) => unknown) => selector(mocks.state),
  studioApi: mocks.api,
}));

describe('MorePanel scope filters', () => {
  beforeAll(() => {
    (globalThis as any).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.sequenceVisible = true;
  });

  afterEach(() => {
    cleanup();
  });

  it('defaults to Available tools and keeps unimplemented items under Roadmap', () => {
    const { container } = render(<MorePanel />);

    expect(screen.getByRole('button', { name: 'Available' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Roadmap' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: 'All' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByRole('region', { name: 'Roadmap' })).toBeNull();
    expect(container.querySelectorAll('[data-more-availability="available"]').length).toBeGreaterThan(0);
    expect(container.querySelectorAll('[data-more-availability="unimplemented"]')).toHaveLength(0);
    expect(container.textContent).not.toContain('Backlog');

    fireEvent.click(screen.getByRole('button', { name: 'Roadmap' }));
    expect(screen.getByRole('region', { name: 'Roadmap' })).toBeTruthy();
    expect(container.querySelectorAll('[data-more-availability="unimplemented"]').length).toBeGreaterThan(0);
    expect(container.querySelectorAll('[data-more-availability="available"]')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(container.querySelectorAll('[data-more-availability="available"]').length).toBeGreaterThan(0);
    expect(container.querySelectorAll('[data-more-availability="unimplemented"]').length).toBeGreaterThan(0);

    // Searching inside Available does not surface Roadmap-only items.
    fireEvent.click(screen.getByRole('button', { name: 'Available' }));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search tools and analyses' }), {
      target: { value: 'SASA' },
    });
    expect(screen.getByTestId('more-empty')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByRole('button', { name: 'Available' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('toggles the sequence bar from the Available Sequence row', () => {
    render(<MorePanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Hide Sequence' }));
    expect(mocks.api.setSequenceVisible).toHaveBeenCalledWith(false);
  });
});
