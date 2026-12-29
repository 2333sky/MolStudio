import { useCallback } from 'react';
import { NumberInput as AstryxNumberInput } from '@astryxdesign/core/NumberInput';

export interface NumberInputProps {
  label: string;
  value: number | null | undefined;
  onChange?: (value: number) => void;
  onClear?: () => void;
  min?: number;
  max?: number;
  step?: number;
  isIntegerOnly?: boolean;
  hasClear?: boolean;
  isDisabled?: boolean;
  disabled?: boolean;
  isLabelHidden?: boolean;
  units?: string;
  placeholder?: string;
  id?: string;
  'data-testid'?: string;
  onBlur?: () => void;
  onEnter?: () => void;
}

export function NumberInput({
  label,
  value,
  onChange,
  onClear,
  min,
  max,
  step,
  isIntegerOnly,
  hasClear = false,
  isDisabled,
  disabled,
  isLabelHidden = true,
  units,
  placeholder,
  id,
  'data-testid': testId,
  onBlur,
  onEnter,
}: NumberInputProps) {
  const off = Boolean(isDisabled || disabled);
  const ref = useCallback(
    (el: HTMLInputElement | null) => {
      if (!el) return;
      el.disabled = off;
    },
    [off],
  );
  return (
    <div className="ms-ui-number-wrap">
      <AstryxNumberInput
        ref={ref}
        id={id}
        data-testid={testId}
        label={label}
        isLabelHidden={isLabelHidden}
        value={value ?? null}
        min={min}
        max={max}
        step={step}
        isIntegerOnly={isIntegerOnly}
        units={units}
        placeholder={placeholder}
        isDisabled={off}
        onBlur={onBlur ? () => onBlur() : undefined}
        onEnter={onEnter ? () => onEnter() : undefined}
        {...(hasClear
          ? {
              hasClear: true as const,
              onChange: (next: number | null) => {
                if (next === null) onClear?.();
                else onChange?.(next);
              },
            }
          : {
              hasClear: false as const,
              onChange: (next: number) => onChange?.(next),
            })}
      />
    </div>
  );
}
