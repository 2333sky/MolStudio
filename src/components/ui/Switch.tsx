import { useCallback } from 'react';
import { Switch as AstryxSwitch } from '@astryxdesign/core/Switch';

export interface SwitchProps {
  label: string;
  value: boolean;
  onChange?: (checked: boolean) => void;
  isDisabled?: boolean;
  disabled?: boolean;
  isLabelHidden?: boolean;
  description?: string;
  id?: string;
  'data-testid'?: string;
}

export function Switch({
  label,
  value,
  onChange,
  isDisabled,
  disabled,
  isLabelHidden = false,
  description,
  id,
  'data-testid': testId,
}: SwitchProps) {
  const off = Boolean(isDisabled || disabled);
  const ref = useCallback(
    (el: HTMLInputElement | null) => {
      if (!el) return;
      if (testId) el.setAttribute('data-testid', testId);
      if (id) el.id = id;
      el.disabled = off;
    },
    [id, testId, off],
  );
  return (
    <div className="ms-ui-switch-wrap">
      <AstryxSwitch
        ref={ref}
        id={id}
        label={label}
        isLabelHidden={isLabelHidden}
        description={description}
        value={value}
        isDisabled={off}
        onChange={off ? undefined : (checked) => onChange?.(checked)}
      />
    </div>
  );
}
