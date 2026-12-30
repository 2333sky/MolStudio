/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RangeSlider, type RangeSliderValue } from '@/components/ui';

afterEach(cleanup);

function getThumb(id: string): HTMLInputElement {
  return screen.getByTestId(id) as HTMLInputElement;
}

describe('RangeSlider (dual-thumb native range pair)', () => {
  it('renders two named range inputs, value pills with format/units and root testid', () => {
    render(
      <RangeSlider
        label="Potential range"
        value={[20, 80]}
        min={0}
        max={100}
        formatValue={(v) => v.toFixed(1)}
        units="kT/e"
        data-testid="rs"
      />,
    );
    expect(screen.getByTestId('rs').classList.contains('ms-ui-range-slider')).toBe(true);
    const minInput = screen.getByRole('slider', { name: 'Potential range min' });
    const maxInput = screen.getByRole('slider', { name: 'Potential range max' });
    expect(minInput).toBe(getThumb('rs-min'));
    expect(maxInput).toBe(getThumb('rs-max'));
    expect(minInput.getAttribute('aria-valuenow')).toBe('20');
    expect(maxInput.getAttribute('aria-valuenow')).toBe('80');
    expect(screen.getByTestId('rs-value-min').textContent).toBe('20.0 kT/e');
    expect(screen.getByTestId('rs-value-max').textContent).toBe('80.0 kT/e');
  });

  it('supports custom minLabel/maxLabel, showValues=false and hidden root label', () => {
    render(
      <RangeSlider
        label="Cutoff"
        defaultValue={[1, 5]}
        minLabel="Lower cutoff"
        maxLabel="Upper cutoff"
        showValues={false}
        isLabelHidden
        data-testid="cr"
      />,
    );
    expect(screen.getByRole('slider', { name: 'Lower cutoff' })).toBeTruthy();
    expect(screen.getByRole('slider', { name: 'Upper cutoff' })).toBeTruthy();
    expect(screen.queryByTestId('cr-value-min')).toBeNull();
    const wrapLabel = screen.getByText('Cutoff');
    expect(wrapLabel.className).toContain('ms-sr-only');
  });

  it('separates live preview during pointer drag from one commit on release', () => {
    const onPreview = vi.fn();
    const onCommit = vi.fn();
    const onChange = vi.fn();
    render(
      <RangeSlider
        label="Range"
        defaultValue={[10, 90]}
        min={0}
        max={100}
        onPreview={onPreview}
        onCommit={onCommit}
        onChange={onChange}
        data-testid="rs"
      />,
    );
    const minInput = getThumb('rs-min');
    fireEvent.pointerDown(minInput);
    fireEvent.change(minInput, { target: { value: '20' } });
    fireEvent.change(minInput, { target: { value: '25' } });
    expect(onPreview).toHaveBeenCalledTimes(2);
    expect(onPreview).toHaveBeenNthCalledWith(1, [20, 90]);
    expect(onPreview).toHaveBeenNthCalledWith(2, [25, 90]);
    expect(onCommit).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.pointerUp(minInput);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenLastCalledWith([25, 90]);
    expect(onChange).not.toHaveBeenCalled();

    // Blur after pointerUp must not double-commit.
    fireEvent.blur(minInput);
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it('commits once on blur if focus leaves before pointerUp and does not commit twice afterwards', () => {
    const onPreview = vi.fn();
    const onCommit = vi.fn();
    render(
      <RangeSlider
        label="Range"
        value={[10, 90]}
        onPreview={onPreview}
        onCommit={onCommit}
        data-testid="rs"
      />,
    );
    const maxInput = getThumb('rs-max');
    fireEvent.pointerDown(maxInput);
    fireEvent.change(maxInput, { target: { value: '70' } });
    fireEvent.blur(maxInput);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenLastCalledWith([10, 70]);
    fireEvent.pointerUp(maxInput);
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it('without split callbacks calls onChange directly on input changes only', () => {
    const onChange = vi.fn();
    render(<RangeSlider label="Legacy" defaultValue={[10, 50]} onChange={onChange} data-testid="leg" />);
    const minInput = getThumb('leg-min');
    fireEvent.pointerDown(minInput);
    fireEvent.change(minInput, { target: { value: '15' } });
    fireEvent.pointerUp(minInput);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith([15, 50]);
  });

  it('onPreview without onCommit previews per move and commits via onChange on release', () => {
    const onPreview = vi.fn();
    const onChange = vi.fn();
    render(
      <RangeSlider
        label="Preview only"
        defaultValue={[10, 50]}
        onPreview={onPreview}
        onChange={onChange}
        data-testid="po"
      />,
    );
    const minInput = getThumb('po-min');
    fireEvent.pointerDown(minInput);
    fireEvent.change(minInput, { target: { value: '18' } });
    expect(onPreview).toHaveBeenCalledWith([18, 50]);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.pointerUp(minInput);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith([18, 50]);
  });

  it('clamps min thumb <= max thumb and respects minGap', () => {
    const onChange = vi.fn();
    render(
      <RangeSlider
        label="Bounds"
        defaultValue={[40, 60]}
        min={0}
        max={100}
        minGap={10}
        onChange={onChange}
        data-testid="bd"
      />,
    );
    const minInput = getThumb('bd-min');
    const maxInput = getThumb('bd-max');

    fireEvent.change(minInput, { target: { value: '95' } });
    expect(onChange).toHaveBeenLastCalledWith([50, 60]);

    fireEvent.change(maxInput, { target: { value: '10' } });
    expect(onChange).toHaveBeenLastCalledWith([50, 60]);
  });

  it('clamps thumbs to min/max domain ends', () => {
    const onChange = vi.fn();
    render(
      <RangeSlider label="Domain" defaultValue={[5, 95]} min={0} max={100} onChange={onChange} data-testid="dm" />,
    );
    fireEvent.change(getThumb('dm-min'), { target: { value: '-20' } });
    expect(onChange).toHaveBeenLastCalledWith([0, 95]);
    fireEvent.change(getThumb('dm-max'), { target: { value: '150' } });
    expect(onChange).toHaveBeenLastCalledWith([0, 100]);
  });

  it('keyboard arrows and Home/End commit once per key press, even if parent keeps value static', () => {
    const onPreview = vi.fn();
    const onCommit = vi.fn();
    render(
      <RangeSlider
        label="Keyboard"
        value={[20, 80]}
        min={0}
        max={100}
        step={5}
        onPreview={onPreview}
        onCommit={onCommit}
        data-testid="kb"
      />,
    );
    const minInput = getThumb('kb-min');
    fireEvent.keyDown(minInput, { key: 'ArrowRight' });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenLastCalledWith([25, 80]);

    fireEvent.keyDown(minInput, { key: 'ArrowRight' });
    expect(onCommit).toHaveBeenCalledTimes(2);
    expect(onCommit).toHaveBeenLastCalledWith([30, 80]);
    expect(onPreview).toHaveBeenCalledTimes(2);

    const maxInput = getThumb('kb-max');
    fireEvent.keyDown(maxInput, { key: 'ArrowLeft' });
    expect(onCommit).toHaveBeenCalledTimes(3);
    expect(onCommit).toHaveBeenLastCalledWith([30, 75]);

    fireEvent.keyDown(minInput, { key: 'Home' });
    expect(onCommit).toHaveBeenLastCalledWith([0, 75]);
    fireEvent.keyDown(maxInput, { key: 'End' });
    expect(onCommit).toHaveBeenLastCalledWith([0, 100]);
  });

  it('controlled parent harness updates both thumbs together', () => {
    function Harness() {
      const [v, setV] = useState<RangeSliderValue>([10, 30]);
      return <RangeSlider label="Pair" value={v} min={0} max={100} onChange={setV} data-testid="ctl" />;
    }
    render(<Harness />);
    const minInput = getThumb('ctl-min');
    fireEvent.change(minInput, { target: { value: '22' } });
    expect(minInput.getAttribute('aria-valuenow')).toBe('22');
    expect(getThumb('ctl-max').getAttribute('aria-valuenow')).toBe('30');
  });

  it('Escape during an uncommitted drag reverts local preview without committing', () => {
    const onCommit = vi.fn();
    render(
      <RangeSlider label="Esc" value={[10, 50]} onCommit={onCommit} data-testid="esc" />,
    );
    const minInput = getThumb('esc-min');
    fireEvent.pointerDown(minInput);
    fireEvent.change(minInput, { target: { value: '30' } });
    expect(minInput.getAttribute('aria-valuenow')).toBe('30');
    fireEvent.keyDown(minInput, { key: 'Escape' });
    expect(minInput.getAttribute('aria-valuenow')).toBe('10');
    fireEvent.pointerUp(minInput);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('disabled blocks drag, keyboard and commit callbacks on both thumbs', () => {
    const onChange = vi.fn();
    const onPreview = vi.fn();
    const onCommit = vi.fn();
    render(
      <RangeSlider
        label="Disabled range"
        value={[20, 80]}
        onChange={onChange}
        onPreview={onPreview}
        onCommit={onCommit}
        disabled
        data-testid="dis"
      />,
    );
    const minInput = getThumb('dis-min');
    const maxInput = getThumb('dis-max');
    expect(minInput.disabled).toBe(true);
    expect(maxInput.disabled).toBe(true);
    expect(minInput.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByTestId('dis').classList.contains('is-disabled')).toBe(true);

    for (const thumb of [minInput, maxInput]) {
      fireEvent.pointerDown(thumb);
      fireEvent.change(thumb, { target: { value: '45' } });
      fireEvent.keyDown(thumb, { key: 'ArrowRight' });
      fireEvent.pointerUp(thumb);
      fireEvent.blur(thumb);
    }
    expect(onChange).not.toHaveBeenCalled();
    expect(onPreview).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
  });
});
