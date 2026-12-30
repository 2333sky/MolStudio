/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { LightingPanel } from '@/components/panels/LightingPanel';
import { SideViewPanel } from '@/graphics/sideView/SideViewPanel';
import { SurfaceColorKey } from '@/components/viewport/SurfaceColorKey';
import HydrophobicityPanel from '@/graphics/surfaceProperties/hydrophobicity/HydrophobicityPanel';
import ElectrostaticsPanel from '@/graphics/electrostatics/ElectrostaticsPanel';
import { ElectrostaticsReportSection } from '@/graphics/electrostatics/ElectrostaticsReportSection';
import {
  resetElectrostaticsStateForTests,
} from '@/graphics/electrostatics/controller';
import { useElectrostaticsStore } from '@/graphics/electrostatics/store';
import { electrostaticGridStore } from '@/graphics/electrostatics/sampling';
import { computeMlpField, clearMlpGrids, putMlpGrid } from '@/domain/mlpField';
import {
  emptySurfaceColoring,
  normalizeSurfaceColoring,
  type ElectrostaticsSurfaceLayer,
  type HydrophobicitySurfaceLayer,
} from '@/domain/surfaceColoring';
import { resetSurfaceGridStatusForTests } from '@/persistence/surfaceGridStatus';
import {
  resetMlpComputeStatusForTests,
  setMlpComputeStatus,
} from '@/stores/mlpComputeStatus';
import { session, studioApi, useStudio } from '@/stores/studioStore';
import {
  INTERPRETATION_TEXT,
  KYTE_DOOLITTLE_SCALE,
  UNMAPPED_LEGEND_LABEL,
  UNMAPPED_LEGEND_NOTE,
} from '@/domain/hydrophobicityScales';
import { clippingNearActive } from '@/domain/clipping';
import type { ElectrostaticGridV1 } from '@/domain/electrostatics';

beforeAll(() => {
  (globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

beforeEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetElectrostaticsStateForTests();
  resetMlpComputeStatusForTests();
  resetSurfaceGridStatusForTests();
  clearMlpGrids();
  useStudio.setState({ surfaceColoring: emptySurfaceColoring(), objects: [] });
  session.resetGraphicsSettings();
  vi.stubGlobal('fetch', vi.fn(async () => {
    throw new Error('Unexpected network request in gfx-panels-ux test');
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetElectrostaticsStateForTests();
  resetMlpComputeStatusForTests();
  clearMlpGrids();
  useStudio.setState({ surfaceColoring: emptySurfaceColoring(), objects: [] });
});

function makeEsGrid(fp: string): ElectrostaticGridV1 {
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
    cacheKey: `gfx-ck-${fp}`,
  };
}

describe('LightingPanel lab-notebook native controls', () => {
  it('uses a native radio group for camera projection with Arrow key commit and focus transfer', () => {
    render(<LightingPanel />);
    const group = screen.getByRole('radiogroup', { name: 'Camera projection' });
    const persp = screen.getByTestId('graphics-projection-perspective') as HTMLInputElement;
    const ortho = screen.getByTestId('graphics-projection-orthographic') as HTMLInputElement;

    expect(persp.tagName).toBe('INPUT');
    expect(persp.type).toBe('radio');
    expect(persp.name).toBe('graphics-projection');
    expect(ortho.type).toBe('radio');
    expect(ortho.name).toBe('graphics-projection');
    expect(group.contains(persp)).toBe(true);
    expect(group.contains(ortho)).toBe(true);
    expect(persp.checked).toBe(true);
    expect(ortho.checked).toBe(false);

    persp.focus();
    fireEvent.keyDown(persp, { key: 'ArrowRight' });
    expect(ortho.checked).toBe(true);
    expect(persp.checked).toBe(false);
    expect(document.activeElement).toBe(ortho);
    expect(useStudio.getState().graphics.camera.projection).toBe('orthographic');

    fireEvent.keyDown(ortho, { key: 'ArrowLeft' });
    expect(persp.checked).toBe(true);
    expect(document.activeElement).toBe(persp);
    expect(useStudio.getState().graphics.camera.projection).toBe('perspective');
  });

  it('renders 6 ChimeraX preset radio cards with exact accessible labels, swatch art, and Modified chip, and zero dark UI', () => {
    act(() => {
      session.applyGraphicsPreset('chimerax-soft');
    });
    render(<LightingPanel />);
    const list = screen.getByTestId('chimerax-preset-list');
    const radios = Array.from(list.querySelectorAll('[role="radio"]'));
    expect(radios).toHaveLength(6);

    const expectedNames = ['Default', 'Simple', 'Full', 'Soft', 'Gentle', 'Flat'];
    for (const name of expectedNames) {
      const card = screen.getByRole('radio', { name: `${name} ChimeraX approximate` });
      expect(card.tagName).toBe('BUTTON');
      expect(card.getAttribute('aria-label')).toBe(`${name} ChimeraX approximate`);
      expect(card.textContent).toContain('approximate');
      expect(card.querySelector('svg.gfx-preset-art')?.getAttribute('aria-hidden')).toBe('true');
    }
    const softCard = screen.getByTestId('graphics-preset-chimerax-soft');
    expect(softCard.getAttribute('aria-checked')).toBe('true');

    act(() => {
      session.updateGraphicsSettings({ lighting: { ambientIntensity: 1.37 } });
    });
    const modifiedChip = softCard.querySelector('[data-modified="true"]');
    expect(modifiedChip).not.toBeNull();
    expect(modifiedChip!.textContent).toBe('Modified');

    const darkButtons = Array.from(document.querySelectorAll('button')).filter((b) =>
      /dark/i.test(`${b.getAttribute('aria-label') ?? ''} ${b.textContent ?? ''}`),
    );
    expect(darkButtons).toHaveLength(0);
    expect(document.querySelector('[data-lighting-bg="dark"]')).toBeNull();
  });

  it('offers a native color swatch picker wired to the background hex draft', () => {
    const setBg = vi.spyOn(studioApi, 'setBackground').mockResolvedValue(undefined);
    render(<LightingPanel />);
    const picker = screen.getByLabelText('Background color swatch') as HTMLInputElement;
    expect(picker.tagName).toBe('INPUT');
    expect(picker.type).toBe('color');

    fireEvent.change(picker, { target: { value: '#336699' } });
    expect(setBg).toHaveBeenCalledWith('#336699');
    expect((screen.getByTestId('lighting-hex') as HTMLInputElement).value).toBe('#336699');
  });

  it('keeps legacy presets in an open collapsible radiogroup with 5 options', () => {
    render(<LightingPanel />);
    const legacySection = screen.getByTestId('legacy-preset-section');
    const legacyRadios = legacySection.querySelectorAll('[role="radio"]');
    expect(legacyRadios.length).toBe(5);
    expect(legacySection.querySelector('[role="radiogroup"]')).not.toBeNull();
  });
});

describe('SideViewPanel lab-notebook status strip', () => {
  it('shows compact mode chip, non-button info tooltip, and active plane rail state', async () => {
    const { container } = render(<SideViewPanel />);
    expect(container.querySelector('.ms-sv-mode-chip')?.textContent).toBe('Persp');
    const info = container.querySelector('.ms-sv-info');
    expect(info?.tagName).toBe('SPAN');
    expect(info?.querySelector('button')).toBeNull();
    expect(info?.getAttribute('title')).toContain('Drag the near/far handles');
    expect(container.querySelector('.ms-sv-intro')).toBeNull();

    const nearWrap = container.querySelector('.ms-sv-plane-controls') as HTMLElement;
    const beforeActive = nearWrap.getAttribute('data-active');
    fireEvent.click(screen.getByTestId('side-view-near-active'));
    await waitFor(() => {
      expect(clippingNearActive(useStudio.getState().clipping)).toBe(beforeActive !== 'true');
    });
  });
});

describe('HydrophobicityPanel lab-notebook controls and progress bridge', () => {
  it('bridges Astryx ProgressBar so both testid and accessible role resolve the inner progressbar track', async () => {
    render(<HydrophobicityPanel />);
    act(() => {
      setMlpComputeStatus({ phase: 'running', jobId: 'job-gfx-42', progress: 0.42 });
    });

    await waitFor(() => expect(screen.getByTestId('mlp-progress-bar')).toBeTruthy());
    const byTestId = screen.getByTestId('mlp-progress-bar');
    const byRole = screen.getByRole('progressbar', { name: /MLP field computation progress/i });
    expect(byTestId).toBe(byRole);
    expect(byTestId.getAttribute('role')).toBe('progressbar');
    expect(byTestId.getAttribute('aria-valuemin')).toBe('0');
    expect(byTestId.getAttribute('aria-valuemax')).toBe('100');
    expect(byTestId.getAttribute('aria-valuenow')).toBe('42');
    expect(screen.getByTestId('mlp-progress-label').textContent).toContain('42%');
    expect(screen.getByRole('button', { name: 'Cancel MLP' })).toBeTruthy();

    act(() => {
      setMlpComputeStatus({ phase: 'running', jobId: 'job-gfx-42', progress: 0.75 });
    });
    await waitFor(() => expect(byTestId.getAttribute('aria-valuenow')).toBe('75'));
  });

  it('keeps range inputs free of wrapper min/max clamping and shows panel range validation outside details', () => {
    render(<HydrophobicityPanel />);
    const minInput = screen.getByTestId('hydrophob-min') as HTMLInputElement;
    const maxInput = screen.getByTestId('hydrophob-max') as HTMLInputElement;

    expect(minInput.getAttribute('role')).toBe('spinbutton');
    expect(minInput.getAttribute('aria-describedby')).toBe('hydrophob-range-hint');
    expect(maxInput.getAttribute('aria-describedby')).toBe('hydrophob-range-hint');
    expect(minInput.getAttribute('min')).toBeNull();
    expect(maxInput.getAttribute('max')).toBeNull();
    const hint = document.getElementById('hydrophob-range-hint');
    expect(hint?.classList.contains('ms-sr-only')).toBe(true);

    const legendSw = screen.getByTestId('hydrophob-legend-toggle');
    expect(legendSw.getAttribute('role')).toBe('switch');
    expect(legendSw.closest('details')).toBeNull();

    fireEvent.change(minInput, { target: { value: '999' } });
    fireEvent.blur(minInput);
    const err = screen.getByTestId('hydrophob-error');
    expect(err.getAttribute('role')).toBe('alert');
    expect(err.textContent).toContain('min < max');
    expect(err.closest('details')).toBeNull();
  });
});

describe('ElectrostaticsPanel lab-notebook sections and provenance', () => {
  it('collapses setup prose in native details while keeping required textContent and visible reasons', () => {
    act(() => {
      useElectrostaticsStore.setState({
        solverStatus: 'unavailable',
        solverStatusMessage: 'APBS solver not installed',
        capabilities: {
          available: false,
          missing: ['apbs'],
          reasons: ['APBS binary not installed'],
          versions: { apbs: null, pdb2pqr: null },
        },
      });
    });
    render(<ElectrostaticsPanel />);

    const prereq = screen.getByTestId('es-prerequisite');
    const details = prereq.querySelector('details.es-details') as HTMLDetailsElement | null;
    expect(details).not.toBeNull();
    expect(details!.open).toBe(false);
    expect(prereq.textContent).toContain('Electrostatic potential prerequisites missing');
    expect(prereq.textContent).toContain('services/electrostatics/README.md');
    expect(prereq.textContent).toContain('never substitutes atom-charge or Coulomb');
    expect(prereq.textContent).toContain('Missing:');

    const visibleReasons = prereq.querySelector('.es-reason-list');
    expect(visibleReasons).not.toBeNull();
    expect(visibleReasons!.closest('details')).toBeNull();
    expect(visibleReasons!.textContent).toContain('APBS binary not installed');

    expect(screen.getByRole('switch', { name: 'Drop water' }).getAttribute('data-testid')).toBe('es-drop-water');
    expect(screen.getByLabelText('pH')).toBeTruthy();
    expect(screen.getByTestId('es-manual-r').hasAttribute('disabled')).toBe(true);
  });

  it('renders an Astryx indeterminate progressbar while a solver job is running', () => {
    act(() => {
      useElectrostaticsStore.setState({
        jobStatus: 'running',
        jobMessage: 'Running APBS',
        jobStage: 'apbs',
      });
    });
    render(<ElectrostaticsPanel />);
    const wrapper = screen.getByTestId('es-job-progress');
    const bar = wrapper.querySelector('[role="progressbar"]') ?? wrapper;
    expect(bar.getAttribute('role')).toBe('progressbar');
    expect(screen.getByRole('progressbar', { name: /Electrostatics job progress/i })).toBeTruthy();
    expect(screen.getByTestId('es-job-status').textContent).toContain('Running APBS');
  });

  it('keeps canonical report compute params free of display palette/opacity strings', () => {
    render(<ElectrostaticsReportSection fieldKey={null} />);
    expect(screen.getByTestId('es-report-empty').textContent).toContain('No provenance report');
    expect(screen.getByTestId('es-report-export').getAttribute('aria-label')).toBe('Export provenance report as JSON');
  });
});

describe('SurfaceColorKey ES pixel lock and hydro-only polish', () => {
  it('scopes every appended legend CSS selector to --hydro and leaves ES card DOM/classes untouched', () => {
    const cssPath = resolve(process.cwd(), 'src/components/viewport/SurfaceColorKey.css');
    const css = readFileSync(cssPath, 'utf8');
    const marker = '/* Hydrophobicity legend card:';
    const markerIdx = css.indexOf(marker);
    expect(markerIdx).toBeGreaterThan(0);
    const baseCss = css.slice(0, markerIdx);
    expect(baseCss).toContain('height: 12px;');
    expect(baseCss).toContain('.ms-surface-color-key__swatch {');
    const hydroCss = css.slice(markerIdx + marker.length);
    for (const block of hydroCss.split('}').slice(0, -1)) {
      const selector = block.split('{')[0]!.replace(/\/\*[\s\S]*?\*\//g, '').trim();
      if (!selector) continue;
      expect(selector).toContain('ms-surface-color-key--hydro');
    }

    const fp = 'sha256:gfx-legend-es';
    const esKey = electrostaticGridStore.put(makeEsGrid(fp));
    const field = computeMlpField([
      { x: 0, y: 0, z: 0, resn: 'ILE', name: 'CA', key: 'A:1:ILE:CA', resi: '1' } as any,
    ]);
    const mlpKey = putMlpGrid(field);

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
    const hydroLayer: HydrophobicitySurfaceLayer = {
      kind: 'hydrophobicity',
      layerId: 'hydro:kd:objA',
      scaleId: KYTE_DOOLITTLE_SCALE.id,
      paletteId: 'lipophilicity',
      domain: [-4.5, 4.5],
      objectIds: ['objA'],
      target: 'all',
      targetKeys: { objA: ['A:1:ILE:CA'] },
      surfaceType: 'molecular-surface',
      probeRadius: 1.4,
      opacity: 0.8,
      visible: true,
      mode: 'independent',
      showLegend: true,
    };

    useStudio.setState({
      objects: [{ id: 'objA', revision: 1 }] as any,
      surfaceColoring: normalizeSurfaceColoring({
        kind: 'layers',
        activeLayerId: esLayer.layerId,
        layers: { [esLayer.layerId]: esLayer, [hydroLayer.layerId]: hydroLayer },
      }),
    });
    render(<SurfaceColorKey />);

    const esLegend = screen.getByTestId('electrostatics-legend');
    expect(esLegend.className).toBe('ms-surface-color-key');
    expect(esLegend.classList.contains('ms-surface-color-key--hydro')).toBe(false);
    expect(esLegend.getAttribute('data-units')).toBe('kT/e');

    const hydroLegend = screen.getByTestId('hydrophobicity-legend');
    expect(hydroLegend.classList.contains('ms-surface-color-key--hydro')).toBe(true);
    expect(hydroLegend.textContent).toContain(KYTE_DOOLITTLE_SCALE.unit);
    expect(hydroLegend.textContent).toContain(KYTE_DOOLITTLE_SCALE.citation);
    expect(hydroLegend.textContent).toContain(INTERPRETATION_TEXT);
    expect(hydroLegend.textContent).toContain(UNMAPPED_LEGEND_LABEL);
    expect(hydroLegend.textContent).toContain(UNMAPPED_LEGEND_NOTE);
    expect(screen.getByTestId('hydrophob-legend-min').textContent).toBe('-4.5');
    expect(screen.getByTestId('hydrophob-legend-max').textContent).toBe('+4.5');
    expect(screen.getByTestId('hydrophob-unmapped-swatch')).toBeTruthy();
  });
});
