import { useCallback } from 'react';
import { Selector as AstryxSelector } from '@astryxdesign/core/Selector';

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
}: SelectorProps) {
  const off = Boolean(isDisabled || disabled);
  const opts = options.map((opt) => (typeof opt === 'string' ? { value: opt, label: opt } : opt));
  const ref = useCallback(
    (el: HTMLElement | null) => {
      if (!el) return;
      if (el instanceof HTMLButtonElement) el.disabled = off;
    },
    [off],
  );
  return (
    <div className="ms-ui-selector-wrap">
      <AstryxSelector
        ref={ref}
        id={id}
        data-testid={testId}
        label={label}
        isLabelHidden={isLabelHidden}
        options={opts}
        value={value}
        placeholder={placeholder}
        isDisabled={off}
        presentation="popover"
        onChange={off ? undefined : (next) => onChange?.(next)}
      />
    </div>
  );
}
