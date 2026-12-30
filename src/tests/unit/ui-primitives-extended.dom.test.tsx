/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  Badge,
  Banner,
  Button,
  CheckboxInput,
  Collapsible,
  ColorSwatchField,
  Field,
  FileInput,
  IconButton,
  InfoTip,
  Kbd,
  NumberInput,
  ProgressBar,
  SegmentedControl,
  SegmentedControlItem,
  Selector,
  Slider,
  Switch,
  TextInput,
} from '@/components/ui';

beforeAll(() => {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { EyeDropper?: unknown }).EyeDropper;
});

describe('Button primitives (Astryx wrapper)', () => {
  it('keeps base props, native disabled mirror, data-testid and click behavior', () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <Button label="Apply" data-testid="btn" onClick={onClick} size="sm" />,
    );
    const btn = screen.getByTestId('btn') as HTMLButtonElement;
    expect(btn.tagName).toBe('BUTTON');
    expect(btn.className).toContain('ms-ui-btn');
    expect(btn.className).toContain('ms-ui-btn--sm');
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(<Button label="Apply" data-testid="btn" onClick={onClick} disabled />);
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(<Button label="Apply" data-testid="btn" onClick={onClick} isDisabled />);
    expect(btn.disabled).toBe(true);
  });

  it('supports isIconOnly, endContent, style, name, role="radio" and aria-checked', () => {
    const { rerender } = render(
      <Button
        label="Close"
        isIconOnly
        icon={<span data-testid="ico">i</span>}
        data-testid="icon-btn"
        size="lg"
      />,
    );
    const iconBtn = screen.getByTestId('icon-btn') as HTMLButtonElement;
    expect(iconBtn.className).toContain('ms-ui-btn--icon');
    expect(iconBtn.className).toContain('ms-ui-btn--lg');
    expect(iconBtn.getAttribute('aria-label')).toBe('Close');

    rerender(
      <Button
        label="Preset"
        role="radio"
        aria-checked={true}
        name="preset-group"
        style={{ marginTop: 4 }}
        endContent={<span data-testid="end">e</span>}
        data-testid="radio-btn"
      />,
    );
    const radio = screen.getByRole('radio', { name: /Preset/ }) as HTMLButtonElement;
    expect(radio.getAttribute('aria-checked')).toBe('true');
    expect(radio.getAttribute('name')).toBe('preset-group');
    expect(radio.style.marginTop).toBe('4px');
    expect(screen.getByTestId('end')).toBeTruthy();
  });

  it('isLoading exposes aria-busy without dropping custom onKeyDown', () => {
    const onKeyDown = vi.fn();
    render(<Button label="Compute" isLoading onKeyDown={onKeyDown} data-testid="load-btn" />);
    const btn = screen.getByTestId('load-btn') as HTMLButtonElement;
    expect(btn.getAttribute('aria-busy')).toBe('true');
    fireEvent.keyDown(btn, { key: 'Escape' });
    expect(onKeyDown).toHaveBeenCalledTimes(1);
  });
});

describe('Switch and CheckboxInput (native inputs)', () => {
  it('Switch is a native input role="switch" with exact label, single toggle and testid on input', () => {
    function Harness() {
      const [on, setOn] = useState(false);
      return <Switch label="Drop water" value={on} onChange={setOn} data-testid="sw" />;
    }
    render(<Harness />);
    const input = screen.getByTestId('sw') as HTMLInputElement;
    expect(input.tagName).toBe('INPUT');
    expect(input.type).toBe('checkbox');
    expect(input.getAttribute('role')).toBe('switch');
    expect(input).toBe(screen.getByRole('switch', { name: 'Drop water' }));
    expect(input).toBe(screen.getByLabelText('Drop water'));
    expect(input.checked).toBe(false);

    fireEvent.click(input);
    expect(input.checked).toBe(true);
    fireEvent.click(screen.getByText('Drop water'));
    expect(input.checked).toBe(false);
  });

  it('Switch onChange fires once per click on label or control', () => {
    const onChange = vi.fn();
    render(<Switch label="Clip plane" value={false} onChange={onChange} />);
    fireEvent.click(screen.getByLabelText('Clip plane'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(true);
  });

  it('Switch disabled alias blocks interaction and keeps exact hidden label accessible', () => {
    const onChange = vi.fn();
    render(
      <Switch
        label="Hidden switch"
        value={false}
        onChange={onChange}
        disabled
        isLabelHidden
        description="Secondary note"
      />,
    );
    const input = screen.getByRole('switch', { name: 'Hidden switch' }) as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(input.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(input);
    expect(onChange).not.toHaveBeenCalled();
    expect(input.getAttribute('aria-describedby')).toBeTruthy();
  });

  it('CheckboxInput is a native checkbox (no switch role) supporting indeterminate and disabled', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <CheckboxInput label="Select all" value="indeterminate" onChange={onChange} data-testid="chk" />,
    );
    const input = screen.getByTestId('chk') as HTMLInputElement;
    expect(input.tagName).toBe('INPUT');
    expect(input.getAttribute('role')).toBeNull();
    expect(input.indeterminate).toBe(true);
    expect(input.getAttribute('aria-checked')).toBe('mixed');
    expect(input.checked).toBe(false);

    fireEvent.click(input);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(true);

    rerender(<CheckboxInput label="Select all" value={true} onChange={onChange} data-testid="chk" />);
    expect(input.indeterminate).toBe(false);
    expect(input.checked).toBe(true);

    rerender(
      <CheckboxInput
        label="Select all"
        value={true}
        onChange={onChange}
        disabled
        data-testid="chk"
      />,
    );
    expect(input.disabled).toBe(true);
    onChange.mockClear();
    fireEvent.click(input);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('CheckboxInput clicking label text toggles once without overlay interception', () => {
    const onChange = vi.fn();
    render(<CheckboxInput label="Confirm dx" value={false} onChange={onChange} />);
    fireEvent.click(screen.getByText('Confirm dx'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(true);
  });
});

describe('SegmentedControl additive props', () => {
  it('passes size, layout, disabled alias and className while preserving radio semantics', () => {
    const onChange = vi.fn();
    render(
      <SegmentedControl
        label="Projection"
        value="persp"
        onChange={onChange}
        size="sm"
        layout="fill"
        className="custom-seg"
      >
        <SegmentedControlItem value="persp" label="Perspective" />
        <SegmentedControlItem value="ortho" label="Orthographic" disabled />
      </SegmentedControl>,
    );
    const group = screen.getByRole('radiogroup', { name: 'Projection' });
    expect(group).toBeTruthy();
    const wrap = group.closest('.ms-ui-segmented-wrap');
    expect(wrap?.className).toContain('ms-ui-segmented-wrap--sm');
    expect(wrap?.className).toContain('custom-seg');

    const persp = screen.getByRole('radio', { name: 'Perspective' }) as HTMLButtonElement;
    const ortho = screen.getByRole('radio', { name: 'Orthographic' }) as HTMLButtonElement;
    expect(persp.getAttribute('aria-checked')).toBe('true');
    expect(ortho.disabled).toBe(true);
    fireEvent.click(ortho);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(persp, { key: 'ArrowRight' });
    expect(onChange).not.toHaveBeenCalledWith('ortho');
  });
});

describe('NumberInput additive props and error chrome', () => {
  it('renders opt-in steppers that step and accumulate without parent rerender', () => {
    const onChange = vi.fn();
    render(
      <NumberInput
        label="Ion radius"
        value={0}
        onChange={onChange}
        min={0}
        max={10}
        step={2}
        steppers
        isLabelHidden={false}
      />,
    );
    expect(screen.getAllByRole('spinbutton')).toHaveLength(1);
    const inc = screen.getByRole('button', { name: 'Increase Ion radius' }) as HTMLButtonElement;
    expect(inc).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Decrease Ion radius' })).toBeTruthy();
    fireEvent.click(inc);
    fireEvent.click(inc);
    expect(onChange.mock.calls.map((c) => c[0])).toEqual([2, 4]);
  });

  it('clamps stepper values to max and disables steppers when disabled', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <NumberInput label="Count" value={5} onChange={onChange} min={0} max={6} step={2} steppers />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Increase Count' }));
    expect(onChange).toHaveBeenCalledWith(6);

    rerender(
      <NumberInput
        label="Count"
        value={5}
        onChange={onChange}
        min={0}
        max={6}
        step={2}
        steppers
        disabled
      />,
    );
    onChange.mockClear();
    const dec = screen.getByRole('button', { name: 'Decrease Count' }) as HTMLButtonElement;
    expect(dec.disabled).toBe(true);
    fireEvent.click(dec);
    fireEvent.keyDown(screen.getByRole('spinbutton'), { key: 'ArrowUp' });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('ArrowUp/ArrowDown step and Shift+ArrowUp multiplies step by 10', () => {
    const onChange = vi.fn();
    render(<NumberInput label="Step test" value={10} onChange={onChange} step={0.5} />);
    const input = screen.getByRole('spinbutton');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(onChange).toHaveBeenLastCalledWith(10.5);
    fireEvent.keyDown(input, { key: 'ArrowDown', shiftKey: true });
    expect(onChange).toHaveBeenLastCalledWith(5.5);
  });

  it('double-click on visible label resets to defaultValue once', () => {
    const onChange = vi.fn();
    render(
      <NumberInput
        label="Field of view"
        value={45}
        defaultValue={60}
        min={10}
        max={120}
        onChange={onChange}
        isLabelHidden={false}
      />,
    );
    const label = screen.getByText('Field of view');
    fireEvent.doubleClick(label);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(60);
    expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('60');
  });

  it('renders opt-in presets group with aria-pressed and click commit', () => {
    const onChange = vi.fn();
    render(
      <NumberInput label="Tolerance" value={1} onChange={onChange} presets={[0, 0.5, 1]} />,
    );
    const group = screen.getByRole('group', { name: 'Tolerance presets' });
    const buttons = Array.from(group.querySelectorAll('button'));
    expect(buttons).toHaveLength(3);
    expect(buttons[2].getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(buttons[0]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(0);
  });

  it('shows non-button InfoTip when labelTooltip is set and non-button warn icon with sr-only alert on invalid Enter', () => {
    render(
      <NumberInput
        label="pH"
        value={7}
        min={0}
        max={14}
        units="pH"
        labelTooltip="Protonation pH"
        onChange={() => {}}
        data-testid="ph-num"
      />,
    );
    const tips = screen.getAllByRole('img', { name: 'pH info' });
    expect(tips[0].tagName).toBe('SPAN');

    const input = screen.getByTestId('ph-num') as HTMLInputElement;
    const initialDescribed = input.getAttribute('aria-describedby') ?? '';
    const unitId = `${input.id}-unit`;
    expect(initialDescribed.split(' ')).toContain(unitId);

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '42' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input.getAttribute('aria-invalid')).toBe('true');

    const alert = screen.getByRole('alert');
    expect(alert.className).toContain('ms-sr-only');
    expect(alert.className).toContain('ms-ui-sr-only');
    expect((input.getAttribute('aria-describedby') ?? '').split(' ')).toContain(alert.id);
    expect(input.getAttribute('aria-describedby')?.split(' ')[0]).toBe(initialDescribed.split(' ')[0]);

    const warn = document.querySelector('.ms-ui-number-warn') as HTMLElement;
    expect(warn).toBeTruthy();
    expect(warn.tagName).toBe('SPAN');
    expect(warn.getAttribute('title')).toBe(alert.textContent);
    expect(warn.querySelector('svg')).not.toBeNull();

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.getAttribute('aria-invalid')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(input.value).toBe('7');
  });

  it('renders clear icon button (lucide svg) calling onClear and range bar fill width', () => {
    const onClear = vi.fn();
    const onChange = vi.fn();
    const { container } = render(
      <NumberInput
        label="Optional cutoff"
        value={2}
        min={0}
        max={4}
        hasClear
        onClear={onClear}
        onChange={onChange}
      />,
    );
    const fill = container.querySelector('.ms-ui-number-range__fill') as HTMLElement;
    expect(fill.style.width).toBe('50%');
    const clearBtn = screen.getByRole('button', { name: 'Clear Optional cutoff' });
    expect(clearBtn.querySelector('svg')).not.toBeNull();
    fireEvent.click(clearBtn);
    expect(onClear).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('size="sm" adds sm modifier class and disabled mirrors native input.disabled', () => {
    const { container } = render(
      <NumberInput label="S" value={1} size="sm" disabled isLabelHidden={false} />,
    );
    expect(container.querySelector('.ms-ui-number-field')?.className).toContain(
      'ms-ui-number-field--sm',
    );
    const input = screen.getByRole('spinbutton') as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(input.getAttribute('aria-disabled')).toBe('true');
  });
});

describe('Slider additive props', () => {
  it('valueDisplay="pill" renders pill readout with units and --ms-slider-pct inline var', () => {
    const { container } = render(
      <Slider
        label="Ambient intensity"
        value={0.5}
        min={0}
        max={2}
        formatValue={(v) => v.toFixed(2)}
        units="lx"
        valueDisplay="pill"
        data-testid="sl"
      />,
    );
    const input = screen.getByTestId('sl') as HTMLInputElement;
    expect(input.style.getPropertyValue('--ms-slider-pct')).toBe('25%');
    const pill = container.querySelector('.ms-ui-slider-pill') as HTMLElement;
    expect(pill.getAttribute('aria-hidden')).toBe('true');
    expect(pill.textContent).toContain('0.50');
    expect(pill.textContent).toContain('lx');
    expect(container.querySelector('.ms-ui-slider-value')).toBeNull();
  });

  it('default valueDisplay="tooltip" sets title with units and double-click commits defaultValue once', () => {
    const onPreview = vi.fn();
    const onCommit = vi.fn();
    const onChange = vi.fn();
    const { rerender } = render(
      <Slider
        label="Opacity"
        value={0.8}
        min={0}
        max={1}
        defaultValue={0.25}
        units="%"
        onPreview={onPreview}
        onCommit={onCommit}
        onChange={onChange}
        data-testid="op"
      />,
    );
    const input = screen.getByTestId('op') as HTMLInputElement;
    expect(input.getAttribute('title')).toContain('0.8');
    expect(input.getAttribute('title')).toContain('%');

    fireEvent.doubleClick(input);
    expect(onPreview).toHaveBeenCalledTimes(1);
    expect(onPreview).toHaveBeenLastCalledWith(0.25);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenLastCalledWith(0.25);

    rerender(<Slider label="Opacity" value={0.8} min={0} max={1} defaultValue={0.25} onChange={onChange} data-testid="op" />);
    fireEvent.doubleClick(input);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(0.25);
  });

  it('renders ticks from count or explicit marks and text readout units', () => {
    const { container, rerender } = render(
      <Slider label="T" value={0} min={0} max={10} ticks={6} valueDisplay="text" units="°" />,
    );
    expect(container.querySelectorAll('.ms-ui-slider-tick')).toHaveLength(6);
    expect(container.querySelector('.ms-ui-slider-ticks')?.getAttribute('aria-hidden')).toBe('true');
    expect(container.querySelector('.ms-ui-slider-units')?.textContent).toBe('°');

    rerender(<Slider label="T" value={0} min={0} max={100} marks={[0, 25, 50, 100]} />);
    const ticks = Array.from(container.querySelectorAll('.ms-ui-slider-tick')) as HTMLElement[];
    expect(ticks).toHaveLength(4);
    expect(ticks[1].style.left).toBe('25%');
    expect(ticks[2].style.left).toBe('50%');
  });

  it('disabled blocks keyboard, double-click and input preview callbacks', () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    render(
      <Slider
        label="Locked"
        value={5}
        onChange={onChange}
        onCommit={onCommit}
        defaultValue={1}
        disabled
        data-testid="locked-sl"
      />,
    );
    const input = screen.getByTestId('locked-sl') as HTMLInputElement;
    expect(input.disabled).toBe(true);
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    fireEvent.change(input, { target: { value: '9' } });
    fireEvent.doubleClick(input);
    expect(onChange).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
  });
});

describe('Field additive layout, tooltip and hint modes', () => {
  it('keeps default vertical DOM and htmlFor label association', () => {
    const { container } = render(
      <Field label="Resolution" htmlFor="res-input" hint="Angstrom step">
        <input id="res-input" type="text" />
      </Field>,
    );
    const root = container.querySelector('.ms-ui-field') as HTMLElement;
    expect(root.classList.contains('ms-ui-field--horizontal')).toBe(false);
    expect(screen.getByLabelText('Resolution').id).toBe('res-input');
    expect(root.getAttribute('aria-describedby')).toContain('-hint');
  });

  it('labelTooltip uses a non-button InfoTip span and horizontal layout wraps control', () => {
    const { container } = render(
      <Field label="Cutoff" labelTooltip="Distance cutoff in angstroms" layout="horizontal">
        <input aria-label="Cutoff value" />
      </Field>,
    );
    const root = container.querySelector('.ms-ui-field') as HTMLElement;
    expect(root.classList.contains('ms-ui-field--horizontal')).toBe(true);
    expect(container.querySelector('.ms-ui-field__control')?.textContent).toBe('');
    expect(screen.getByLabelText('Cutoff value')).toBeTruthy();
    const tip = screen.getByRole('img', { name: 'Cutoff info' });
    expect(tip.tagName).toBe('SPAN');
    expect(tip.getAttribute('title')).toBe('Distance cutoff in angstroms');
  });

  it('hintDisplay="tooltip" puts hint on row title and sr-only node in aria-describedby alongside error alert', () => {
    const { container } = render(
      <Field label="Grid" hint="Even integer" hintDisplay="tooltip" error="Too small" id="grid-field">
        <input aria-label="Grid count" />
      </Field>,
    );
    const root = container.querySelector('#grid-field') as HTMLElement;
    const row = container.querySelector('.ms-ui-field__label-row') as HTMLElement;
    expect(row.getAttribute('title')).toBe('Even integer');
    expect(container.querySelector('.ms-ui-field-hint')).toBeNull();
    const described = (root.getAttribute('aria-describedby') ?? '').split(' ');
    const alert = screen.getByRole('alert');
    expect(described).toContain(alert.id);
    expect(described.length).toBe(2);
    const hintNode = document.getElementById(described[0]);
    expect(hintNode?.classList.contains('ms-sr-only')).toBe(true);
  });

  it('hintDisplay="sr-only" renders sr-only hint node referenced by aria-describedby', () => {
    const { container } = render(
      <Field label="X" hint="Hidden hint" hintDisplay="sr-only" id="f-sr">
        <input aria-label="X input" />
      </Field>,
    );
    const root = container.querySelector('#f-sr') as HTMLElement;
    const described = (root.getAttribute('aria-describedby') ?? '').split(' ');
    expect(described).toHaveLength(1);
    const hintNode = document.getElementById(described[0]);
    expect(hintNode?.textContent).toBe('Hidden hint');
    expect(hintNode?.classList.contains('ms-sr-only')).toBe(true);
  });
});

describe('TextInput and Selector additive props', () => {
  it('TextInput supports size, disabled alias, readOnly, error attached status and key/focus handlers', () => {
    const onChange = vi.fn();
    const onKeyDown = vi.fn();
    const onFocus = vi.fn();
    const onBlur = vi.fn();
    render(
      <TextInput
        label="Solver URL"
        value="http://localhost"
        onChange={onChange}
        data-testid="url-input"
        size="sm"
        error="Invalid URL"
        autoComplete="off"
        inputMode="url"
        hasSpellCheck={false}
        onKeyDown={onKeyDown}
        onFocus={onFocus}
        onBlur={onBlur}
      />,
    );
    const input = screen.getByTestId('url-input') as HTMLInputElement;
    expect(input.tagName).toBe('INPUT');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('Invalid URL')).toBeTruthy();
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.blur(input);
    expect(onFocus).toHaveBeenCalledTimes(1);
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect(onBlur).toHaveBeenCalledTimes(1);
    expect(input.closest('.ms-ui-text-wrap')?.className).toContain('ms-ui-text-wrap--sm');
  });

  it('TextInput without error has no aria-invalid and disabled alias sets native disabled', () => {
    render(<TextInput label="Hex" value="#ffffff" disabled data-testid="hex-in" />);
    const input = screen.getByTestId('hex-in') as HTMLInputElement;
    expect(input.disabled).toBe(true);
    expect(input.getAttribute('aria-invalid')).toBeNull();
  });

  it('Selector trigger receives testid, native disabled, size class and attached error status', () => {
    const onChange = vi.fn();
    const { container } = render(
      <Selector
        label="Palette"
        options={['Red', 'Blue']}
        value="Red"
        onChange={onChange}
        size="sm"
        variant="secondary"
        error="Pick one"
        disabled
        data-testid="pal-sel"
      />,
    );
    const trigger = screen.getByTestId('pal-sel') as HTMLButtonElement;
    expect(trigger.tagName).toBe('BUTTON');
    expect(trigger.getAttribute('role')).toBe('combobox');
    expect(trigger.disabled).toBe(true);
    expect(trigger.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('Pick one')).toBeTruthy();
    expect(container.querySelector('.ms-ui-selector-wrap')?.className).toContain(
      'ms-ui-selector-wrap--sm',
    );
    fireEvent.click(trigger);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('Selector hasClear renders and clear action emits empty string through onChange', () => {
    const onChange = vi.fn();
    const { container } = render(
      <Selector
        label="Preset"
        options={['A', 'B']}
        value="A"
        hasClear
        onChange={onChange}
        data-testid="clr-sel"
      />,
    );
    expect(screen.getByTestId('clr-sel')).toBeTruthy();
    const clearBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b !== screen.getByTestId('clr-sel') && /clear/i.test(b.getAttribute('aria-label') ?? b.textContent ?? ''),
    );
    expect(clearBtn).toBeTruthy();
    fireEvent.click(clearBtn!);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('');
  });
});

describe('Collapsible and FileInput additive props', () => {
  it('Collapsible toggles aria-expanded, honors defaultIsOpen and disabled alias', () => {
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <Collapsible trigger="Advanced" data-testid="col" onOpenChange={onOpenChange}>
        <div>Hidden content</div>
      </Collapsible>,
    );
    expect(screen.getByTestId('col').classList.contains('ms-ui-collapsible')).toBe(true);
    const trigger = screen.getByRole('button', { name: /Advanced/ });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(onOpenChange).toHaveBeenCalledWith(true);

    rerender(
      <Collapsible trigger="Advanced" data-testid="col" disabled onOpenChange={onOpenChange} chevronPosition="start">
        <div>Hidden content</div>
      </Collapsible>,
    );
    expect(trigger.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
  });

  it('FileInput places data-testid and native disabled on input[type=file] and fires onChange when enabled', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <FileInput label="DX grid" onChange={onChange} id="dx-file" data-testid="file-in" accept=".dx" />,
    );
    const input = screen.getByTestId('file-in') as HTMLInputElement;
    expect(input.tagName).toBe('INPUT');
    expect(input.type).toBe('file');
    expect(input.id).toBe('dx-file');
    const file = new File(['x'], 'a.dx', { type: 'text/plain' });
    fireEvent.change(input, { target: { files: [file] } });
    expect(onChange).toHaveBeenCalledTimes(1);

    rerender(
      <FileInput label="DX grid" onChange={onChange} disabled data-testid="file-in" />,
    );
    expect(input.disabled).toBe(true);
    onChange.mockClear();
    fireEvent.change(input, { target: { files: [file] } });
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('Banner and ColorSwatchField additive props', () => {
  it('default Banner keeps Astryx structure and renders children without collapse toggle', () => {
    const { container } = render(
      <Banner status="info" title="Ready" description="All set">
        <span>Body content</span>
      </Banner>,
    );
    expect(container.querySelector('.ms-ui-banner')).toBeTruthy();
    expect(screen.getByText('Ready')).toBeTruthy();
    expect(screen.getByText('Body content')).toBeTruthy();
    expect(container.querySelector('button[aria-expanded]')).toBeNull();
  });

  it('compact Banner is single-line flat with lucide icon, description tooltip and dismiss reset on new title', () => {
    const onDismiss = vi.fn();
    const { rerender } = render(
      <Banner
        status="warning"
        title="Approximate lighting"
        description="ChimeraX approximation"
        compact
        isDismissable
        onDismiss={onDismiss}
        data-testid="cb"
      />,
    );
    const root = screen.getByTestId('cb');
    expect(root.className).toContain('ms-ui-banner--compact');
    expect(root.className).toContain('ms-ui-banner--warning');
    expect(root.getAttribute('title')).toBe('ChimeraX approximation');
    expect(root.querySelector('.ms-ui-banner__icon svg')).not.toBeNull();

    const dismiss = screen.getByRole('button', { name: 'Dismiss' });
    fireEvent.click(dismiss);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('cb')).toBeNull();

    rerender(
      <Banner
        status="warning"
        title="Different notice"
        compact
        isDismissable
        data-testid="cb"
      />,
    );
    expect(screen.getByTestId('cb')).toBeTruthy();
    expect(screen.getByText('Different notice')).toBeTruthy();
  });

  it('compact Banner supports custom icon and endContent', () => {
    render(
      <Banner
        status="success"
        title="Done"
        compact
        icon={<span data-testid="custom-bi">B</span>}
        endContent={<span data-testid="end-b">E</span>}
      />,
    );
    expect(screen.getByTestId('custom-bi')).toBeTruthy();
    expect(screen.getByTestId('end-b')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('ColorSwatchField default keeps native color input semantics and exact label', () => {
    const onChange = vi.fn();
    render(<ColorSwatchField label="Silhouette color" value="#112233" onChange={onChange} data-testid="col-sw" />);
    const input = screen.getByTestId('col-sw') as HTMLInputElement;
    expect(input.type).toBe('color');
    expect(screen.getByLabelText('Silhouette color')).toBe(input);
    fireEvent.change(input, { target: { value: '#335577' } });
    expect(onChange).toHaveBeenCalledWith('#335577');
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('ColorSwatchField showHex separates accessible names and validates 3/6-digit hex with case convention', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <ColorSwatchField
        label="Fill"
        value="#a1b2c3"
        onChange={onChange}
        showHex
        data-testid="col"
      />,
    );
    // Exact label resolves only the color swatch input, never the hex text input.
    expect(screen.getAllByLabelText('Fill')).toHaveLength(1);
    expect(screen.getByLabelText('Fill').getAttribute('type')).toBe('color');
    const hex = screen.getByLabelText('Fill hex') as HTMLInputElement;
    expect(hex.value).toBe('#a1b2c3');

    fireEvent.focus(hex);
    fireEvent.change(hex, { target: { value: 'abc' } });
    fireEvent.keyDown(hex, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith('#aabbcc');

    // Uppercase incoming value convention yields uppercase hex output.
    rerender(<ColorSwatchField label="Fill" value="#A1B2C3" onChange={onChange} showHex data-testid="col" />);
    const hexUpper = screen.getByLabelText('Fill hex') as HTMLInputElement;
    fireEvent.change(hexUpper, { target: { value: 'fff' } });
    fireEvent.keyDown(hexUpper, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith('#FFFFFF');
  });

  it('ColorSwatchField hex rejects invalid text without onChange, Escape and invalid blur revert', () => {
    const onChange = vi.fn();
    render(<ColorSwatchField label="Tint" value="#102030" onChange={onChange} showHex />);
    const hex = screen.getByLabelText('Tint hex') as HTMLInputElement;

    fireEvent.focus(hex);
    fireEvent.change(hex, { target: { value: '#zzzzzz' } });
    fireEvent.keyDown(hex, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    expect(hex.getAttribute('aria-invalid')).toBe('true');

    fireEvent.keyDown(hex, { key: 'Escape' });
    expect(hex.value).toBe('#102030');
    expect(hex.getAttribute('aria-invalid')).toBeNull();

    fireEvent.change(hex, { target: { value: 'not-a-color' } });
    fireEvent.blur(hex);
    expect(hex.value).toBe('#102030');
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.focus(hex);
    fireEvent.change(hex, { target: { value: '#445566' } });
    fireEvent.blur(hex);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith('#445566');
  });

  it('ColorSwatchField eyedropper renders ONLY when window.EyeDropper exists and handles pick/cancel', async () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <ColorSwatchField label="Ink" value="#000000" onChange={onChange} eyedropper />,
    );
    expect(screen.queryByRole('button', { name: 'Pick Ink from screen' })).toBeNull();

    const openMock = vi.fn().mockResolvedValue({ sRGBHex: '#AbCdEf' });
    (window as unknown as { EyeDropper?: unknown }).EyeDropper = function MockEyeDropper() {
      return { open: openMock };
    };
    rerender(<ColorSwatchField label="Ink" value="#000000" onChange={onChange} eyedropper />);
    const btn = screen.getByRole('button', { name: 'Pick Ink from screen' });
    expect(btn.tagName).toBe('BUTTON');
    fireEvent.click(btn);
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(onChange).toHaveBeenLastCalledWith('#abcdef');

    // Cancellation rejects cleanly with no extra onChange.
    openMock.mockRejectedValueOnce(new DOMException('cancelled', 'AbortError'));
    fireEvent.click(btn);
    await new Promise((r) => setTimeout(r, 10));
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe('New barrel exports: IconButton, InfoTip, ProgressBar, Kbd, Badge', () => {
  it('IconButton uses .ms-ui-icon-btn (never .ms-icon-btn), sizes, variants and aria-pressed', () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <IconButton label="Measure" icon={<span>M</span>} data-testid="ib" onClick={onClick} />,
    );
    const btn = screen.getByTestId('ib') as HTMLButtonElement;
    expect(btn.className).toContain('ms-ui-icon-btn');
    expect(btn.classList.contains('ms-icon-btn')).toBe(false);
    expect(btn.className).toContain('ms-ui-icon-btn--md');
    expect(btn.className).toContain('ms-ui-icon-btn--ghost');
    expect(btn.getAttribute('aria-label')).toBe('Measure');
    expect(btn.getAttribute('title')).toBe('Measure');
    expect(btn.getAttribute('aria-pressed')).toBeNull();
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(
      <IconButton
        label="Measure"
        icon={<span>M</span>}
        size="touch"
        variant="danger"
        isActive
        title="Custom tip"
        data-testid="ib"
      />,
    );
    expect(btn.className).toContain('ms-ui-icon-btn--touch');
    expect(btn.className).toContain('ms-ui-icon-btn--danger');
    expect(btn.classList.contains('is-active')).toBe(true);
    expect(btn.getAttribute('aria-pressed')).toBe('true');
    expect(btn.getAttribute('title')).toBe('Custom tip');
  });

  it('IconButton native disabled blocks clicks for isDisabled, disabled and isLoading', () => {
    const onClick = vi.fn();
    const { rerender } = render(
      <IconButton label="Act" icon={<span>X</span>} disabled onClick={onClick} data-testid="ib2" />,
    );
    const btn = screen.getByTestId('ib2') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(onClick).not.toHaveBeenCalled();

    rerender(<IconButton label="Act" icon={<span>X</span>} isLoading onClick={onClick} data-testid="ib2" />);
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute('aria-busy')).toBe('true');

    rerender(<IconButton label="Act" icon={<span>X</span>} type="submit" data-testid="ib2" />);
    expect(btn.type).toBe('submit');
  });

  it('InfoTip is a non-button span role="img" with title and data-tip', () => {
    render(<InfoTip text="Helps with units" label="Units info" data-testid="it" tabIndex={0} />);
    const tip = screen.getByTestId('it');
    expect(tip.tagName).toBe('SPAN');
    expect(tip.getAttribute('role')).toBe('img');
    expect(tip.getAttribute('aria-label')).toBe('Units info');
    expect(tip.getAttribute('title')).toBe('Helps with units');
    expect(tip.getAttribute('data-tip')).toBe('Helps with units');
    expect(tip.getAttribute('tabindex')).toBe('0');
    expect(tip.querySelector('svg')).not.toBeNull();
  });

  it('ProgressBar puts role="progressbar" and data-testid on the same element and clamps values', () => {
    const { rerender } = render(
      <ProgressBar value={25} max={200} label="Compute" data-testid="pb" hasValueLabel />,
    );
    const bar = screen.getByTestId('pb');
    expect(bar).toBe(screen.getByRole('progressbar', { name: 'Compute' }));
    expect(bar.getAttribute('aria-valuenow')).toBe('25');
    expect(bar.getAttribute('aria-valuemax')).toBe('200');
    expect(bar.querySelector<HTMLElement>('.ms-ui-progress__fill')?.style.width).toBe('12.5%');
    expect(screen.getByText('13%')).toBeTruthy();

    rerender(<ProgressBar value={500} max={100} label="Compute" data-testid="pb" variant="success" size="sm" />);
    expect(bar.getAttribute('aria-valuenow')).toBe('100');
    expect(bar.className).toContain('ms-ui-progress--success');
    expect(bar.className).toContain('ms-ui-progress--sm');

    rerender(<ProgressBar isIndeterminate label="Busy" data-testid="pb" />);
    expect(bar.getAttribute('aria-valuenow')).toBeNull();
    expect(bar.classList.contains('is-indeterminate')).toBe(true);

    rerender(<ProgressBar label="Hidden label" isLabelHidden={false} data-testid="pb" />);
    expect(screen.getByText('Hidden label').className).toContain('ms-ui-progress__label');
  });

  it('Kbd wraps Astryx keys prop and supports string and non-string children safely', () => {
    const { container, rerender } = render(<Kbd keys="shift+plus" data-testid="kbd" title="Shortcut" />);
    const root = screen.getByTestId('kbd');
    expect(root.getAttribute('role')).toBe('img');
    expect(root.className).toContain('ms-ui-kbd');
    expect(root.getAttribute('title')).toBe('Shortcut');
    expect(container.querySelectorAll('kbd')).toHaveLength(2);

    rerender(<Kbd data-testid="kbd">esc</Kbd>);
    expect(container.querySelectorAll('kbd').length).toBeGreaterThan(0);

    rerender(
      <Kbd data-testid="kbd">
        <span>Ctrl</span>+K
      </Kbd>,
    );
    expect(container.querySelector('kbd.ms-ui-kbd__key')).not.toBeNull();
    expect(container.querySelector('kbd')?.textContent).toContain('Ctrl');
  });

  it('Badge maps tones to flat hairline classes and supports label or children', () => {
    const { rerender } = render(
      <Badge tone="success" label="Exact" data-testid="bdg" title="Exact match" />,
    );
    const bdg = screen.getByTestId('bdg');
    expect(bdg.tagName).toBe('SPAN');
    expect(bdg.className).toContain('ms-ui-badge');
    expect(bdg.className).toContain('ms-ui-badge--success');
    expect(bdg.getAttribute('title')).toBe('Exact match');
    expect(bdg.textContent).toContain('Exact');

    rerender(
      <Badge tone="accent" size="md" data-testid="bdg" icon={<span>I</span>}>
        12
      </Badge>,
    );
    expect(bdg.className).toContain('ms-ui-badge--accent');
    expect(bdg.className).toContain('ms-ui-badge--md');
    expect(bdg.textContent).toContain('12');
  });
});
