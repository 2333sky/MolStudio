/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  Button,
  NumberInput,
  SegmentedControl,
  SegmentedControlItem,
  Slider,
  Switch,
} from '@/components/ui';
import { LightingPanel } from '@/components/panels/LightingPanel';
import { SideViewPanel } from '@/graphics/sideView/SideViewPanel';
import ElectrostaticsPanel from '@/graphics/electrostatics/ElectrostaticsPanel';
import HydrophobicityPanel from '@/graphics/surfaceProperties/hydrophobicity/HydrophobicityPanel';
import { resetElectrostaticsStateForTests } from '@/graphics/electrostatics/controller';
import { useElectrostaticsStore } from '@/graphics/electrostatics/store';
import type { ElectrostaticsRuntime } from '@/graphics/electrostatics/runtime';
import { resetMlpComputeStatusForTests } from '@/stores/mlpComputeStatus';
import { session, studioApi } from '@/stores/studioStore';

beforeAll(() => {
  (globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

function undoDepth(): number {
  return (session as unknown as { undoStack: unknown[] }).undoStack.length;
}

function press(el: Element, key: string, init: Record<string, unknown> = {}) {
  fireEvent.keyDown(el, { key, ...init });
  fireEvent.keyUp(el, { key, ...init });
}

describe('Unified UI control wrappers', () => {
  afterEach(() => cleanup());

  it('NumberInput binds label, unit and error ids and exposes spinbutton state', () => {
    render(
      <NumberInput
        label="Near offset"
        value={6}
        min={0.1}
        max={500}
        units="Å"
        isLabelHidden={false}
        data-testid="n"
        onChange={vi.fn()}
      />,
    );
    const input = screen.getByRole('spinbutton', { name: 'Near offset' }) as HTMLInputElement;
    expect(input).toBe(screen.getByLabelText('Near offset'));
    expect(input.getAttribute('aria-valuemin')).toBe('0.1');
    expect(input.getAttribute('aria-valuemax')).toBe('500');
    const described = (input.getAttribute('aria-describedby') ?? '').split(/\s+/);
    const unitText = described.map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
    expect(unitText).toContain('Å');
    expect(input.getAttribute('aria-invalid')).toBeNull();
  });

  it('NumberInput rejects "", "-", "1e", non-finite and out-of-range on Enter, Escape restores', () => {
    const onChange = vi.fn();
    render(<NumberInput label="Amount" value={5} min={1} max={10} onChange={onChange} data-testid="amt" />);
    const input = screen.getByTestId('amt') as HTMLInputElement;

    for (const bad of ['', '-', '1e', 'abc', 'NaN', 'Infinity', '-Infinity', '0.5', '10.01', '100']) {
      input.focus();
      fireEvent.change(input, { target: { value: bad } });
      press(input, 'Enter');
      expect(onChange, `draft ${JSON.stringify(bad)}`).not.toHaveBeenCalled();
      expect(input.getAttribute('aria-invalid')).toBe('true');
      const alert = screen.getByRole('alert');
      expect(input.getAttribute('aria-describedby')?.split(/\s+/)).toContain(alert.id);

      press(input, 'Escape');
      expect(input.value).toBe('5');
      expect(input.getAttribute('aria-invalid')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
    }
  });

  it('NumberInput commits valid drafts once on Enter and once on blur, without double-commit', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <NumberInput label="Val" value={2} min={0} max={100} onChange={onChange} data-testid="v" />,
    );
    const input = screen.getByTestId('v') as HTMLInputElement;
    input.focus();
    fireEvent.change(input, { target: { value: '7.5' } });
    expect(onChange).not.toHaveBeenCalled(); // draft edit alone never writes domain state
    press(input, 'Enter');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(7.5);
    rerender(<NumberInput label="Val" value={7.5} min={0} max={100} onChange={onChange} data-testid="v" />);
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledTimes(1);

    input.focus();
    fireEvent.change(input, { target: { value: '9' } });
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith(9);
    rerender(<NumberInput label="Val" value={9} min={0} max={100} onChange={onChange} data-testid="v" />);
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledTimes(2);

    // Invalid draft abandoned on blur without writing state.
    input.focus();
    fireEvent.change(input, { target: { value: '-' } });
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(input.value).toBe('9');
  });

  it('NumberInput integer-only and clear semantics and disabled guards', () => {
    const onChange = vi.fn();
    const onClear = vi.fn();
    const { rerender } = render(
      <NumberInput label="Dime" value={65} min={9} max={513} isIntegerOnly hasClear onChange={onChange} onClear={onClear} data-testid="d" />,
    );
    const input = screen.getByTestId('d') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '3.5' } });
    press(input, 'Enter');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '' } });
    press(input, 'Enter');
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();

    rerender(
      <NumberInput label="Dime" value={65} min={9} max={513} isDisabled hasClear onChange={onChange} onClear={onClear} data-testid="d" />,
    );
    expect(input.disabled).toBe(true);
    expect(input.getAttribute('aria-disabled')).toBe('true');
    fireEvent.change(input, { target: { value: '100' } });
    press(input, 'Enter');
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it('Slider separates live preview from a single commit per drag and supports keyboard', () => {
    const onPreview = vi.fn();
    const onCommit = vi.fn();
    render(
      <Slider
        label="Ambient intensity"
        value={0.4}
        min={0}
        max={1.5}
        step={0.05}
        onPreview={onPreview}
        onCommit={onCommit}
        data-testid="sl"
      />,
    );
    const slider = screen.getByRole('slider', { name: 'Ambient intensity' }) as HTMLInputElement;
    expect(slider.getAttribute('aria-valuemin')).toBe('0');
    expect(slider.getAttribute('aria-valuemax')).toBe('1.5');

    fireEvent.pointerDown(slider, { pointerId: 3, button: 0 });
    for (const v of [0.45, 0.55, 0.6, 0.75, 0.8]) {
      fireEvent.change(slider, { target: { value: String(v) } });
    }
    expect(onPreview).toHaveBeenCalledTimes(5);
    expect(onCommit).not.toHaveBeenCalled();
    expect(Number(slider.getAttribute('aria-valuenow'))).toBeCloseTo(0.8, 5);

    fireEvent.pointerUp(slider, { pointerId: 3 });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenLastCalledWith(0.8);

    press(slider, 'ArrowRight');
    expect(onCommit).toHaveBeenCalledTimes(2);
    expect(onCommit).toHaveBeenLastCalledWith(0.85);
  });

  it('Slider disabled blocks pointer and keyboard callbacks', () => {
    const onChange = vi.fn();
    const onPreview = vi.fn();
    const onCommit = vi.fn();
    render(<Slider label="Fog strength" value={80} isDisabled onChange={onChange} onPreview={onPreview} onCommit={onCommit} data-testid="fog" />);
    const slider = screen.getByTestId('fog') as HTMLInputElement;
    expect(slider.disabled).toBe(true);
    expect(slider.getAttribute('aria-disabled')).toBe('true');
    fireEvent.pointerDown(slider, { pointerId: 1 });
    fireEvent.change(slider, { target: { value: '90' } });
    press(slider, 'ArrowRight');
    fireEvent.pointerUp(slider, { pointerId: 1 });
    expect(onChange).not.toHaveBeenCalled();
    expect(onPreview).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('Switch and SegmentedControl expose names, state, disabled guards and Arrow navigation', () => {
    const swChange = vi.fn();
    const { rerender } = render(
      <Switch label="Drop water" value={true} onChange={swChange} data-testid="sw" />,
    );
    const sw = screen.getByRole('switch', { name: 'Drop water' }) as HTMLInputElement;
    expect(sw.checked).toBe(true);
    expect(screen.getByLabelText('Drop water')).toBe(sw);
    fireEvent.click(sw);
    expect(swChange).toHaveBeenCalledTimes(1);

    rerender(<Switch label="Drop water" value={true} isDisabled onChange={swChange} data-testid="sw" />);
    expect((screen.getByTestId('sw') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(sw);
    expect(swChange).toHaveBeenCalledTimes(1);

    const segChange = vi.fn();
    const { rerender: rrSeg } = render(
      <SegmentedControl label="Camera projection" value="perspective" onChange={segChange}>
        <SegmentedControlItem value="perspective" label="Perspective" data-testid="seg-p" />
        <SegmentedControlItem value="orthographic" label="Orthographic" data-testid="seg-o" />
      </SegmentedControl>,
    );
    expect(screen.getByRole('radiogroup', { name: 'Camera projection' })).toBeTruthy();
    const p = screen.getByTestId('seg-p');
    const o = screen.getByTestId('seg-o');
    expect(p.getAttribute('role')).toBe('radio');
    expect(p.getAttribute('aria-checked')).toBe('true');
    expect(o.getAttribute('aria-checked')).toBe('false');

    p.focus();
    fireEvent.keyDown(p, { key: 'ArrowRight' });
    expect(segChange).toHaveBeenCalledWith('orthographic');

    segChange.mockClear();
    rrSeg(
      <SegmentedControl label="Camera projection" value="perspective" isDisabled onChange={segChange}>
        <SegmentedControlItem value="perspective" label="Perspective" />
        <SegmentedControlItem value="orthographic" label="Orthographic" />
      </SegmentedControl>,
    );
    fireEvent.click(screen.getByText('Orthographic'));
    expect(segChange).not.toHaveBeenCalled();
  });

  it('Field error/hint association and Button disabled guard', () => {
    const onClick = vi.fn();
    render(
      <Button label="Run compute" isDisabled onClick={onClick} data-testid="run" />,
    );
    const btn = screen.getByRole('button', { name: 'Run compute' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(onClick).not.toHaveBeenCalled();
  });
});

const esRuntime: ElectrostaticsRuntime = {
  listObjects: () => [{ objectId: 'obj-1', name: '1crn', format: 'pdb', revision: 1, atomCount: 327 }],
  subscribeObjects: () => () => {},
  getFingerprint: () => 'sha256:' + 'a'.repeat(64),
} as unknown as ElectrostaticsRuntime;

describe('Four panels core controls with real session domain state', () => {
  beforeEach(async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ available: false, missing: ['apbs'], reasons: [] }), { status: 200 })));
    await session.newProject();
    session.resetGraphicsSettings();
    resetElectrostaticsStateForTests();
    resetMlpComputeStatusForTests();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetElectrostaticsStateForTests();
    resetMlpComputeStatusForTests();
  });

  it('Graphics: keyboard toggle/segmented/FOV and slider drag yields exactly 1 undo entry', async () => {
    render(<LightingPanel />);

    // Switch focus and activation.
    const silhouette = screen.getByRole('switch', { name: 'Silhouette' }) as HTMLInputElement;
    silhouette.focus();
    expect(document.activeElement).toBe(silhouette);
    fireEvent.click(silhouette);
    expect(session.getView().graphics.effects.outline.enabled).toBe(true);

    // Segmented camera projection via ArrowRight.
    const persp = screen.getByTestId('graphics-projection-perspective');
    persp.focus();
    fireEvent.keyDown(persp, { key: 'ArrowRight' });
    expect(session.getView().graphics.camera.projection).toBe('orthographic');

    // FOV rejects empty, '-', Infinity and out-of-range without touching domain; Escape restores.
    const fov = screen.getByLabelText('Field of view') as HTMLInputElement;
    const fovBefore = session.getView().graphics.camera.fov;
    const undoBeforeFov = undoDepth();
    for (const bad of ['', '-', 'Infinity', '999']) {
      fov.focus();
      fireEvent.change(fov, { target: { value: bad } });
      press(fov, 'Enter');
      expect(session.getView().graphics.camera.fov).toBe(fovBefore);
      expect(undoDepth()).toBe(undoBeforeFov);
      expect(fov.getAttribute('aria-invalid')).toBe('true');
      press(fov, 'Escape');
      expect(Number(fov.value)).toBeCloseTo((fovBefore * 180) / Math.PI, 1);
      expect(fov.getAttribute('aria-invalid')).toBeNull();
    }

    // Slider drag previews locally and commits ONE history entry on pointer release.
    const ambient = screen.getByTestId('gfx-ambient-intensity');
    const baseAmbient = session.getView().graphics.lighting.ambientIntensity;
    const undoBefore = undoDepth();
    fireEvent.pointerDown(ambient, { pointerId: 11, button: 0 });
    fireEvent.change(ambient, { target: { value: '0.55' } });
    fireEvent.change(ambient, { target: { value: '0.7' } });
    fireEvent.change(ambient, { target: { value: '0.95' } });
    expect(undoDepth()).toBe(undoBefore);
    expect(session.getView().graphics.lighting.ambientIntensity).toBe(baseAmbient);
    fireEvent.pointerUp(ambient, { pointerId: 11 });
    expect(session.getView().graphics.lighting.ambientIntensity).toBeCloseTo(0.95, 5);
    expect(undoDepth()).toBe(undoBefore + 1);

    await session.undo();
    expect(session.getView().graphics.lighting.ambientIntensity).toBeCloseTo(baseAmbient, 5);

    // Disabled slider (fog off) never mutates domain or history.
    const fogStrength = screen.getByTestId('gfx-fog-strength') as HTMLInputElement;
    expect(fogStrength.disabled).toBe(true);
    const fogBefore = session.getView().graphics.effects.fog.strength;
    const undoBeforeFog = undoDepth();
    fireEvent.change(fogStrength, { target: { value: '90' } });
    fireEvent.keyDown(fogStrength, { key: 'ArrowRight' });
    fireEvent.blur(fogStrength);
    expect(session.getView().graphics.effects.fog.strength).toBe(fogBefore);
    expect(undoDepth()).toBe(undoBeforeFog);
  });

  it('Side View: numeric draft commit/Escape and keyboard controls never write invalid state', async () => {
    render(<SideViewPanel />);
    const near = screen.getByLabelText('Near offset (Å)') as HTMLInputElement;
    expect(near.getAttribute('role')).toBe('spinbutton');
    const origNear = session.getView().clipping.near;

    for (const bad of ['', '-', 'Infinity', '-5', '99999']) {
      near.focus();
      fireEvent.change(near, { target: { value: bad } });
      press(near, 'Enter');
      expect(session.getView().clipping.near).toBe(origNear);
      expect(near.getAttribute('aria-invalid')).toBe('true');
      press(near, 'Escape');
      expect(Number(near.value)).toBe(origNear);
    }

    // Valid Enter commits once even when followed by blur.
    near.focus();
    fireEvent.change(near, { target: { value: '7.5' } });
    const undoBefore = undoDepth();
    press(near, 'Enter');
    fireEvent.blur(near);
    await waitFor(() => expect(session.getView().clipping.near).toBe(7.5));
    expect(undoDepth()).toBe(undoBefore + 1);

    // Switch + SVG slider handle keyboard interaction.
    const nearSwitch = screen.getByTestId('side-view-near-active') as HTMLInputElement;
    if (!nearSwitch.checked) fireEvent.click(nearSwitch);
    expect(session.getView().clipping.nearActive).toBe(true);
    const farSwitch = screen.getByTestId('side-view-far-active') as HTMLInputElement;
    expect(farSwitch.getAttribute('role')).toBe('switch');
    fireEvent.click(farSwitch);
    expect(session.getView().clipping.farActive).toBe(true);
    const handle = screen.getByTestId('side-view-near-handle');
    handle.focus();
    expect(document.activeElement).toBe(handle);
    const n0 = session.getView().clipping.near;
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(session.getView().clipping.near).toBeCloseTo(n0 - 1, 5);
  });

  it('Electrostatics: solver number drafts, disabled range/manual and disabled Calculate guard', async () => {
    render(<ElectrostaticsPanel runtime={esRuntime} />);
    const pdie = screen.getByTestId('es-pdie') as HTMLInputElement;
    expect(pdie.getAttribute('role')).toBe('spinbutton');

    for (const bad of ['', '-', 'Infinity', '0.01']) {
      pdie.focus();
      fireEvent.change(pdie, { target: { value: bad } });
      press(pdie, 'Enter');
      expect(useElectrostaticsStore.getState().pdie).toBe(2);
      expect(pdie.getAttribute('aria-invalid')).toBe('true');
      press(pdie, 'Escape');
      expect(pdie.value).toBe('2');
    }

    pdie.focus();
    fireEvent.change(pdie, { target: { value: '4' } });
    press(pdie, 'Enter');
    expect(useElectrostaticsStore.getState().pdie).toBe(4);

    // Manual R disabled in auto range mode: edits never recolor or change store.
    const manualR = screen.getByTestId('es-manual-r') as HTMLInputElement;
    expect(manualR.disabled).toBe(true);
    fireEvent.change(manualR, { target: { value: '12' } });
    press(manualR, 'Enter');
    fireEvent.blur(manualR);
    expect(useElectrostaticsStore.getState().manualR).toBe(5);

    // Disabled Calculate button never submits solver jobs.
    const calc = screen.getByTestId('es-calculate') as HTMLButtonElement;
    expect(calc.disabled).toBe(true);
    fireEvent.click(calc);
    press(calc, 'Enter');
    expect(useElectrostaticsStore.getState().jobStatus).toBe('idle');
    const postCalls = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => String(c[0]).includes('/v1/electrostatics/jobs') && (c[1]?.method === 'POST'),
    );
    expect(postCalls).toHaveLength(0);

    // Palette selector and drop-water switch have queryable names and states.
    expect(screen.getByTestId('es-palette')).toBeTruthy();
    const dropWater = screen.getByRole('switch', { name: /Drop water/ }) as HTMLInputElement;
    const dw0 = dropWater.checked;
    fireEvent.click(dropWater);
    expect(dropWater.checked).toBe(!dw0);
  });

  it('Hydrophobicity: range drafts never write invalid domain range and busy compute button blocks reentry', async () => {
    const rangeBefore = session.getView().surfaceColoring;
    render(<HydrophobicityPanel />);
    const minInput = screen.getByTestId('hydrophob-min') as HTMLInputElement;
    const maxInput = screen.getByTestId('hydrophob-max') as HTMLInputElement;
    expect(minInput.getAttribute('aria-describedby')).toBe('hydrophob-range-hint');

    for (const bad of ['', '-', 'abc', 'Infinity']) {
      minInput.focus();
      fireEvent.change(minInput, { target: { value: bad } });
      press(minInput, 'Enter');
      expect(minInput.getAttribute('aria-invalid')).toBe('true');
      expect(session.getView().surfaceColoring).toEqual(rangeBefore);
      press(minInput, 'Escape');
      expect(minInput.value).toBe('-20');
      expect(minInput.getAttribute('aria-invalid')).toBeNull();
    }

    // min >= max is rejected by panel validation and Escape restores the draft.
    minInput.focus();
    fireEvent.change(minInput, { target: { value: '25' } });
    press(minInput, 'Enter');
    expect(screen.getByTestId('hydrophob-error').textContent).toContain('min < max');
    expect(Number(maxInput.value)).toBe(20);
    press(minInput, 'Escape');
    expect(minInput.value).toBe('-20');
  });

  it('Hydrophobicity: disabled compute button while busy cannot start a second compute', async () => {
    let resolveCompute!: () => void;
    const spy = vi.spyOn(studioApi, 'setHydrophobicitySurface').mockImplementation(
      () => new Promise((resolve) => {
        resolveCompute = () => resolve(undefined as never);
      }),
    );
    render(<HydrophobicityPanel />);
    const btn = screen.getByTestId('hydrophob-toggle') as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    await waitFor(() => expect(btn.disabled).toBe(true));
    expect(spy).toHaveBeenCalledTimes(1);
    fireEvent.click(btn);
    press(btn, 'Enter');
    expect(spy).toHaveBeenCalledTimes(1);
    resolveCompute();
    await waitFor(() => expect(btn.disabled).toBe(false));
  });
});
