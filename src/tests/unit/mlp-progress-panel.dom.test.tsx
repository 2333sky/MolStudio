/** @vitest-environment jsdom */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MlpField } from '@/domain/mlpField';
import { mlpCancelledError, type MlpFieldPlan } from '@/domain/mlpFieldJob';
import type { MlpComputeRunner } from '@/engine/mlpFieldClient';
import HydrophobicityPanel from '@/graphics/surfaceProperties/hydrophobicity/HydrophobicityPanel';
import { session, studioApi } from '@/stores/studioStore';
import { resetMlpComputeStatusForTests } from '@/stores/mlpComputeStatus';
import { clearMlpGrids } from '@/domain/mlpField';

vi.mock('@/persistence/surfaceGrids', () => ({
  saveMlpGridToCache: vi.fn(async () => true),
  loadMlpGridFromCache: vi.fn(async () => null),
  deleteMlpGridFromCache: vi.fn(async () => true),
  deleteEsGridFromCache: vi.fn(async () => true),
  saveEsGridToCache: vi.fn(async () => true),
  loadEsGridFromCache: vi.fn(async () => null),
}));

function makePanelPdb(): string {
  const rows: string[] = [];
  let serial = 1;
  for (let r = 1; r <= 3; r++) {
    for (const [name, dx, dy, dz, elem] of [
      ['N', -0.5, 1.1, 0.2, 'N'],
      ['CA', 0, 0, 0, 'C'],
      ['C', 1.3, -0.4, 0.5, 'C'],
      ['CB', -0.4, -1.5, 1.1, 'C'],
    ] as const) {
      rows.push(
        `ATOM  ${String(serial++).padStart(5)}  ${name.padEnd(3)} PHE A${String(r).padStart(4)}    ${(r * 5 + dx).toFixed(3).padStart(8)}${(dy).toFixed(3).padStart(8)}${(dz).toFixed(3).padStart(8)}  1.00 20.00          ${elem}  `,
      );
    }
  }
  return rows.join('\n') + '\nEND\n';
}

describe('HydrophobicityPanel MLP worker progress and cancellation UI', () => {
  let pending: Array<{
    plan: MlpFieldPlan;
    onProgress: (f: number) => void;
    resolve: (f: MlpField) => void;
    reject: (e: unknown) => void;
    cancelled: boolean;
  }> = [];

  beforeEach(async () => {
    cleanup();
    clearMlpGrids();
    resetMlpComputeStatusForTests();
    pending = [];
    await session.newProject();
    const fakeRunner: MlpComputeRunner = ({ plan }, { onProgress }) => {
      let resolve!: (f: MlpField) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<MlpField>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      void promise.catch(() => {});
      const rec = { plan, onProgress, resolve, reject, cancelled: false };
      pending.push(rec);
      return {
        promise,
        cancel: () => {
          rec.cancelled = true;
          reject(mlpCancelledError());
        },
      };
    };
    session.setMlpComputeRunnerForTests(fakeRunner);
    await studioApi.openPdbText(makePanelPdb(), 'panel-prot');
  });

  afterEach(async () => {
    cleanup();
    session.setMlpComputeRunnerForTests(null);
    session.cancelMlpCompute();
    await session.newProject();
    resetMlpComputeStatusForTests();
    clearMlpGrids();
  });

  it('shows accessible progressbar, reports monotonic progress, allows UI interaction and cancels cleanly without error or grid write', async () => {
    render(React.createElement(HydrophobicityPanel));
    fireEvent.click(screen.getByTestId('hydrophob-toggle'));

    await waitFor(() => expect(screen.getByTestId('mlp-progress')).toBeTruthy());
    expect(pending).toHaveLength(1);
    const bar = screen.getByRole('progressbar', { name: /MLP field computation progress/i });
    expect(bar.getAttribute('aria-valuemin')).toBe('0');
    expect(bar.getAttribute('aria-valuemax')).toBe('100');
    expect(bar.getAttribute('aria-valuenow')).toBe('0');

    act(() => pending[0]!.onProgress(0.42));
    await waitFor(() => expect(bar.getAttribute('aria-valuenow')).toBe('42'));
    expect(screen.getByTestId('mlp-progress-label').textContent).toContain('42%');

    act(() => pending[0]!.onProgress(0.15));
    expect(bar.getAttribute('aria-valuenow')).toBe('42');

    // UI remains interactive during compute: legend switch is enabled and toggles.
    const legendSwitch = screen.getByTestId('hydrophob-legend-toggle');
    expect(legendSwitch.hasAttribute('disabled')).toBe(false);

    // No grid committed yet.
    const coloringBefore = session.getView().surfaceColoring;
    expect(Object.keys(coloringBefore.layers)).toHaveLength(0);

    fireEvent.click(screen.getByTestId('mlp-cancel'));
    await waitFor(() => expect(screen.queryByTestId('mlp-progress')).toBeNull());
    expect(pending[0]!.cancelled).toBe(true);
    expect(session.getMlpComputeStatus().phase).toBe('idle');
    expect(Object.keys(session.getView().surfaceColoring.layers)).toHaveLength(0);
    expect(screen.queryByTestId('hydrophob-error')).toBeNull();
    expect(session.getMlpComputeDebugStats().committed).toBe(0);
  });
});
