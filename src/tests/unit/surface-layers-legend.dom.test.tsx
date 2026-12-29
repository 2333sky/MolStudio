/** @vitest-environment jsdom */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ElectrostaticGridV1 } from '@/domain/electrostatics';
import { computeMlpField, putMlpGrid } from '@/domain/mlpField';
import {
  emptySurfaceColoring,
  normalizeSurfaceColoring,
  type ElectrostaticsSurfaceLayer,
  type HydrophobicitySurfaceLayer,
} from '@/domain/surfaceColoring';
import { electrostaticGridStore } from '@/graphics/electrostatics/sampling';
import { resetSurfaceGridStatusForTests } from '@/persistence/surfaceGridStatus';
import { useStudio } from '@/stores/studioStore';
import { SurfaceColorKey } from '@/components/viewport/SurfaceColorKey';

function grid(fp: string): ElectrostaticGridV1 {
  return {
    formatVersion: 1,
    origin: [-5, -5, -5],
    spacing: [5, 5, 5],
    dimensions: [2, 2, 2],
    units: 'kT/e',
    values: [-2, -1, 0, 1, 1, 2, 3, 4],
    structureFingerprint: fp,
    prepParams: {},
    solver: { name: 'APBS', version: '3.5.0', parameters: { dime: [33, 33, 33] } },
    createdAt: '2026-01-01T00:00:00Z',
    cacheKey: `legend-ck-${fp}`,
  };
}

function setLayers(layers: Array<ElectrostaticsSurfaceLayer | HydrophobicitySurfaceLayer>, activeLayerId?: string) {
  useStudio.setState({
    objects: [
      { id: 'objA', revision: 1 },
      { id: 'objB', revision: 1 },
    ] as any,
    surfaceColoring: normalizeSurfaceColoring({
      kind: 'layers',
      activeLayerId: activeLayerId ?? layers[0]?.layerId ?? null,
      layers: Object.fromEntries(layers.map((l) => [l.layerId, l])),
    }),
  });
}

beforeEach(() => {
  resetSurfaceGridStatusForTests();
  useStudio.setState({ surfaceColoring: emptySurfaceColoring(), objects: [] });
});

afterEach(() => {
  cleanup();
  useStudio.setState({ surfaceColoring: emptySurfaceColoring(), objects: [] });
});

describe('SurfaceColorKey multi-layer legends (Issue #68)', () => {
  it('renders independent ES and hydro legends plus combined badge, hides hidden layers, and marks stale layers', () => {
    const fp = 'sha256:legend-es';
    const g = grid(fp);
    const esKey = electrostaticGridStore.put(g);

    const esLayer: ElectrostaticsSurfaceLayer = {
      kind: 'electrostatics',
      layerId: 'es:objA',
      fieldKey: esKey,
      objectIds: ['objA'],
      targetObjectId: 'objA',
      paletteId: 'red-white-blue',
      domain: [-6, 6],
      offset: 1.4,
      surfaceType: 'molecular-surface',
      probeRadius: 1.4,
      opacity: 1,
      visible: true,
      mode: 'independent',
      structureFingerprint: fp,
      sourceKind: 'solver',
      showLegend: true,
    };

    const fieldA = computeMlpField([{ x: 0, y: 0, z: 0, resn: 'ILE', name: 'CA', key: 'A:1:ILE:CA', resi: '1' } as any]);
    const mlpKey = putMlpGrid(fieldA);
    const hydroB: HydrophobicitySurfaceLayer = {
      kind: 'hydrophobicity',
      layerId: 'hydro:mlp:objB',
      scaleId: 'mlp',
      paletteId: 'lipophilicity',
      domain: [-10, 10],
      objectIds: ['objB'],
      target: 'all',
      targetKeys: { objB: ['A:1:ILE:CA'] },
      fieldKey: mlpKey,
      surfaceType: 'molecular-surface',
      probeRadius: 1.4,
      opacity: 0.8,
      visible: true,
      mode: 'independent',
      showLegend: true,
    };
    const combinedHydro: HydrophobicitySurfaceLayer = {
      ...hydroB,
      layerId: 'hydro:combined:mlp:objA+objB',
      mode: 'combined',
      objectIds: ['objA', 'objB'],
      participants: [
        { objectId: 'objA', revision: 1 },
        { objectId: 'objB', revision: 2 }, // stale vs current revision 1
      ],
    };

    act(() => setLayers([esLayer, hydroB, combinedHydro]));
    render(<SurfaceColorKey />);

    expect(screen.getByTestId('surface-color-key-stack')).toBeTruthy();
    expect(screen.getAllByTestId('electrostatics-legend')).toHaveLength(1);
    const hydroCards = screen.getAllByTestId('hydrophobicity-legend');
    expect(hydroCards).toHaveLength(2);
    const byId = Object.fromEntries(hydroCards.map((el) => [el.getAttribute('data-layer-id'), el]));
    expect(byId['hydro:mlp:objB']!.getAttribute('data-mode')).toBe('independent');
    expect(byId['hydro:combined:mlp:objA+objB']!.getAttribute('data-mode')).toBe('combined');

    const combinedCard = byId['hydro:combined:mlp:objA+objB']!;
    expect(combinedCard.querySelector('[data-testid="surface-combined-badge"]')?.textContent).toBe('Combined');
    expect(combinedCard.querySelector('[data-testid="surface-stale-badge"]')?.textContent).toBe('Stale');
    expect(byId['hydro:mlp:objB']!.querySelector('[data-testid="surface-combined-badge"]')).toBeNull();
    expect(byId['hydro:mlp:objB']!.querySelector('[data-testid="surface-stale-badge"]')).toBeNull();

    // Hiding a layer removes only its legend card; clearing others leaves remaining legend intact.
    act(() => setLayers([{ ...esLayer, visible: false }, hydroB, { ...combinedHydro, visible: false }]));
    expect(screen.queryByTestId('electrostatics-legend')).toBeNull();
    expect(screen.getAllByTestId('hydrophobicity-legend')).toHaveLength(1);
    expect(screen.getAllByTestId('hydrophobicity-legend')[0]!.getAttribute('data-layer-id')).toBe('hydro:mlp:objB');

    act(() => setLayers([]));
    expect(screen.queryByTestId('surface-color-key-stack')).toBeNull();
  });
});
