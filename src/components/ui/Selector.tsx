import { useCallback } from 'react';
import {
  Selector as AstryxSelector,
  type SelectorProps as AstryxSelectorProps,
} from '@astryxdesign/core/Selector';

export interface SelectorOption {
  value: string;
  label: string;
}

export interface SelectorProps {
  label: string;
  options: ReadonlyArray<SelectorOption | string>;
  value?: string;
  onChange?: (value: string) => void;
  isDisabled?: boolean;
  disabled?: boolean;
  isLabelHidden?: boolean;
  placeholder?: string;
  id?: string;
  'data-testid'?: string;
  size?: 'sm' | 'md' | 'lg';
  variant?: 'input' | 'secondary' | 'ghost';
  labelTooltip?: string;
  description?: string;
  error?: string;
  /** Astryx clear affordance; clearing emits `''` through `onChange`. */
  hasClear?: boolean;
  hasSearch?: boolean;
}

export function Selector({
  label,
  options,
  value,
  onChange,
  isDisabled,
  disabled,
  isLabelHidden = true,
  placeholder,
  id,
  'data-testid': testId,
  size = 'md',
  variant,
  labelTooltip,
  description,
  error,
  hasClear,
  hasSearch,
}: SelectorProps) {
  const off = Boolean(isDisabled || disabled);
  const opts = options.map((opt) => (typeof opt === 'string' ? { value: opt, label: opt } : opt));
  const clearProps: Partial<AstryxSelectorProps> = hasClear
    ? {
        hasClear: true,
        value: value ?? '',
        onChange: (next: string | null) => {
          if (off) return;
          onChange?.(typeof next === 'string' ? next : '');
        },
      }
    : {
        hasClear: false,
        value,
        onChange: off ? undefined : (next: string) => onChange?.(next),
      };
  const ref = useCallback(
    (el: HTMLElement | null) => {
      if (!el) return;
      if (el instanceof HTMLButtonElement) el.disabled = off;
    },
    [off],
  );
  return (
    <div className={`ms-ui-selector-wrap ms-ui-selector-wrap--${size}${off ? ' is-disabled' : ''}`}>
      <AstryxSelector
        {...(clearProps as AstryxSelectorProps)}
        ref={ref}
        id={id}
        data-testid={testId}
        label={label}
        isLabelHidden={isLabelHidden}
        options={opts}
        placeholder={placeholder}
        isDisabled={off}
        size={size}
        variant={variant}
        labelTooltip={labelTooltip}
        description={description}
        status={error ? { type: 'error', message: error } : undefined}
        statusVariant={error ? 'attached' : undefined}
        hasSearch={hasSearch}
        presentation="popover"
      />
    </div>
  );
}
