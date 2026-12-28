/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultGraphicsSettings,
  legacyLightingToGraphicsSettings,
  mergeGraphicsSettingsPatch,
  syncGraphicsWithViewSettings,
  type GraphicsSettingsV1,
} from '@/domain/graphicsSettings';
import {
  applyGraphicsPreset,
  isPresetModified,
} from '@/graphics/presets';

const mocks = vi.hoisted(() => ({
  state: {} as Record<string, any>,
  api: {
    openToolPanel: vi.fn(),
    applyGraphicsPreset: vi.fn(),
    updateGraphicsSettings: vi.fn(),
    resetGraphicsSettings: vi.fn(),
    setBackground: vi.fn(async () => undefined),
    setLightingPreset: vi.fn(),
  },
}));

vi.mock('@/stores/studioStore', () => ({
  useStudio: (selector: (state: any) => unknown) => selector(mocks.state),
  studioApi: mocks.api,
}));

import { LightingPanel } from '@/components/panels/LightingPanel';
import { StudioSession } from '@/stores/session';

beforeAll(() => {
  (globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

function setStateFromGraphics(g: GraphicsSettingsV1, lighting?: { preset: string; background: string }) {
  const synced = syncGraphicsWithViewSettings(
    g,
    lighting?.background ?? (g.background.color === '#ffffff' ? 'white' : g.background.color),
    g.camera.projection,
  );
  mocks.state.lighting = lighting ?? {
    preset: synced.preset && ['classic', 'flat', 'outline', 'soft-shadows', 'publication'].includes(synced.preset.id)
      ? synced.preset.id
      : 'classic',
    background: synced.background.color === '#ffffff' ? 'white' : synced.background.color,
  };
  mocks.state.graphics = synced;
}

beforeEach(() => {
  vi.clearAllMocks();
  setStateFromGraphics(defaultGraphicsSettings());
});

afterEach(() => {
  cleanup();
});

describe('LightingPanel ChimeraX-first preset UI', () => {
  it('renders the 5 ChimeraX presets with source/compatibility badges and dispatches applyGraphicsPreset', () => {
    render(<LightingPanel />);
    const list = screen.getByTestId('chimerax-preset-list');
    expect(list.getAttribute('role')).toBe('radiogroup');
    const expected = [
      ['chimerax-simple', 'Simple'],
      ['chimerax-single-shadow', 'Single Shadow'],
      ['chimerax-soft', 'Soft'],
      ['chimerax-full', 'Full'],
      ['chimerax-flat', 'Flat'],
    ] as const;
    for (const [id, name] of expected) {
      const btn = screen.getByTestId(`graphics-preset-${id}`);
      expect(btn.getAttribute('data-chimerax-preset')).toBe(id);
      expect(btn.textContent).toContain(name);
      expect(btn.textContent).toContain('ChimeraX');
      expect(btn.textContent).toContain('approximate');
      expect(btn.getAttribute('aria-checked')).toBe('false');
    }

    fireEvent.click(screen.getByTestId('graphics-preset-chimerax-full'));
    expect(mocks.api.applyGraphicsPreset).toHaveBeenCalledWith('chimerax-full');
  });

  it('shows Modified badge when an owned parameter is tweaked and hides it for silhouette-only tweaks', () => {
    let g = applyGraphicsPreset(defaultGraphicsSettings(), 'chimerax-simple');
    setStateFromGraphics(g);
    const { rerender } = render(<LightingPanel />);
    expect(screen.queryByTestId('graphics-modified-chimerax-simple')).toBeNull();

    // Independent silhouette change does not modify preset.
    g = mergeGraphicsSettingsPatch(g, { effects: { outline: { enabled: true } } });
    expect(isPresetModified(g, 'chimerax-simple')).toBe(false);
    setStateFromGraphics(g);
    rerender(<LightingPanel />);
    expect(screen.queryByTestId('graphics-modified-chimerax-simple')).toBeNull();
    expect(screen.getByTestId('silhouette-toggle').getAttribute('aria-checked')).toBe('true');

    // Owned lighting tweak marks active ChimeraX preset modified.
    g = mergeGraphicsSettingsPatch(g, { lighting: { ambientIntensity: 0.9 } });
    setStateFromGraphics(g);
    rerender(<LightingPanel />);
    expect(screen.getByTestId('graphics-modified-chimerax-simple').getAttribute('data-modified')).toBe('true');
    expect(screen.getByTestId('graphics-modified-chimerax-simple').textContent).toBe('Modified');
  });

  it('Silhouette toggle and color are independent switches dispatching only outline patches', () => {
    render(<LightingPanel />);
    const toggle = screen.getByTestId('silhouette-toggle');
    expect(toggle.getAttribute('role')).toBe('switch');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle);
    expect(mocks.api.updateGraphicsSettings).toHaveBeenCalledWith({ effects: { outline: { enabled: true } } });
    expect(mocks.api.applyGraphicsPreset).not.toHaveBeenCalled();

    const color = screen.getByTestId('silhouette-color');
    fireEvent.change(color, { target: { value: '#335577' } });
    expect(mocks.api.updateGraphicsSettings).toHaveBeenCalledWith({
      effects: { outline: { color: '#335577' } },
    });
  });

  it('exposes curated fine controls with pixel-verified ranges and dispatches their patches', () => {
    let g = applyGraphicsPreset(defaultGraphicsSettings(), 'chimerax-soft');
    setStateFromGraphics(g);
    render(<LightingPanel />);

    const ambient = screen.getByTestId('gfx-ambient-intensity') as HTMLInputElement;
    expect(Number(ambient.min)).toBe(0);
    expect(Number(ambient.step)).toBe(0.05);
    fireEvent.change(ambient, { target: { value: '0.95' } });
    expect(mocks.api.updateGraphicsSettings).toHaveBeenCalledWith({ lighting: { ambientIntensity: 0.95 } });

    fireEvent.change(screen.getByTestId('gfx-key-intensity'), { target: { value: '0.5' } });
    expect(mocks.api.updateGraphicsSettings).toHaveBeenCalledWith({
      lighting: { keyLight: { intensity: 0.5 } },
    });

    fireEvent.change(screen.getByTestId('gfx-key-inclination'), { target: { value: '100' } });
    expect(mocks.api.updateGraphicsSettings).toHaveBeenCalledWith({
      lighting: { keyLight: { direction: expect.any(Array) } },
    });

    fireEvent.change(screen.getByTestId('gfx-key-azimuth'), { target: { value: '270' } });
    expect(mocks.api.updateGraphicsSettings).toHaveBeenCalledWith({
      lighting: { keyLight: { direction: expect.any(Array) } },
    });

    fireEvent.click(screen.getByTestId('gfx-ao-toggle'));
    expect(mocks.api.updateGraphicsSettings).toHaveBeenCalledWith({
      effects: { ambientOcclusion: { enabled: false } },
    });
    // Soft preset has AO on so radius is enabled and step 0.5.
    const radius = screen.getByTestId('gfx-ao-radius') as HTMLInputElement;
    expect(radius.disabled).toBe(false);
    expect(Number(radius.step)).toBe(0.5);

    fireEvent.click(screen.getByTestId('gfx-shadow-toggle'));
    expect(mocks.api.updateGraphicsSettings).toHaveBeenCalledWith({
      effects: { shadow: { enabled: true } },
    });

    fireEvent.click(screen.getByTestId('gfx-fog-toggle'));
    expect(mocks.api.updateGraphicsSettings).toHaveBeenCalledWith({
      effects: { fog: { enabled: true } },
    });

    fireEvent.click(screen.getByTestId('gfx-dof-toggle'));
    expect(mocks.api.updateGraphicsSettings).toHaveBeenCalledWith({
      effects: { depthOfField: { enabled: true } },
    });

    fireEvent.change(screen.getByTestId('gfx-antialiasing'), { target: { value: 'high' } });
    expect(mocks.api.updateGraphicsSettings).toHaveBeenCalledWith({
      effects: { antialiasing: 'high' },
    });
  });

  it('keeps locked legacy/background/reset contracts and exposes no dark-background button', () => {
    render(<LightingPanel />);
    for (const id of ['classic', 'flat', 'outline', 'soft-shadows', 'publication']) {
      const btn = document.querySelector(`[data-lighting-preset="${id}"]`);
      expect(btn).toBeTruthy();
    }
    // Legacy details is open by default so existing tests can click without expanding.
    const details = screen.getByTestId('legacy-preset-section') as HTMLDetailsElement;
    expect(details.open).toBe(true);
    fireEvent.click(document.querySelector('[data-lighting-preset="flat"]') as HTMLButtonElement);
    expect(mocks.api.applyGraphicsPreset).toHaveBeenCalledWith('flat');

    const whiteBtn = document.querySelector('[data-lighting-bg="white"]') as HTMLButtonElement;
    expect(whiteBtn.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByLabelText('Custom color')).toBeTruthy();

    const reset = screen.getByRole('button', { name: 'Reset to Classic · white' });
    fireEvent.click(reset);
    expect(mocks.api.resetGraphicsSettings).toHaveBeenCalledTimes(1);

    const panel = screen.getByRole('dialog', { name: 'Lighting panel' });
    expect(panel.textContent).toContain('Reset to Classic · white');
    const darkButtons = Array.from(panel.querySelectorAll('button')).filter((b) =>
      (b.getAttribute('aria-label') ?? b.textContent ?? '').match(/dark/i),
    );
    expect(darkButtons).toHaveLength(0);
    expect(screen.getByLabelText('Close Lighting panel')).toBeTruthy();
  });
});

describe('StudioSession graphics integration with legacy lighting and silhouette independence', () => {
  it('applies ChimeraX presets without touching legacy preset id or Silhouette, and syncs legacy presets', () => {
    const realSession = new StudioSession();
    realSession.applyGraphicsPreset('chimerax-simple');
    expect(realSession.getView().graphics.preset).toEqual({ id: 'chimerax-simple', source: 'chimerax' });
    expect(realSession.getView().lighting.preset).toBe('classic');

    // Turn Silhouette on, then apply all 5 ChimeraX presets: Silhouette stays on and presets stay unmodified.
    realSession.updateGraphicsSettings({ effects: { outline: { enabled: true, color: '#111122' } } });
    for (const id of ['chimerax-simple', 'chimerax-single-shadow', 'chimerax-soft', 'chimerax-full', 'chimerax-flat']) {
      realSession.applyGraphicsPreset(id);
      const view = realSession.getView();
      expect(view.graphics.effects.outline.enabled).toBe(true);
      expect(view.graphics.effects.outline.color).toBe('#111122');
      expect(isPresetModified(view.graphics, id)).toBe(false);
    }

    // Legacy preset switches lighting.preset and applies legacy outline behavior.
    realSession.applyGraphicsPreset('flat');
    expect(realSession.getView().lighting.preset).toBe('flat');
    expect(realSession.getView().graphics.lighting.ambientIntensity).toBe(0.9);
    expect(realSession.getView().graphics.effects.outline.enabled).toBe(false);

    // ChimeraX preset leaves legacy lighting.preset value alone and restores silhouette independence.
    realSession.applyGraphicsPreset('chimerax-flat');
    expect(realSession.getView().graphics.preset?.id).toBe('chimerax-flat');
    expect(isPresetModified(realSession.getView().graphics, 'chimerax-flat')).toBe(false);

    realSession.resetGraphicsSettings();
    expect(realSession.getView().lighting).toEqual({ preset: 'classic', background: 'white' });
    expect(realSession.getView().graphics).toEqual(
      syncGraphicsWithViewSettings(legacyLightingToGraphicsSettings({ preset: 'classic', background: 'white' }), 'white', 'perspective'),
    );
  });
});
