import { useCallback } from 'react';
import { CheckboxInput as AstryxCheckboxInput } from '@astryxdesign/core/CheckboxInput';

export interface CheckboxInputProps {
  label: string;
  value: boolean | 'indeterminate';
  onChange?: (checked: boolean) => void;
  isDisabled?: boolean;
  disabled?: boolean;
  isLabelHidden?: boolean;
  description?: string;
  id?: string;
  'data-testid'?: string;
}

export function CheckboxInput({
  label,
  value,
  onChange,
  isDisabled,
  disabled,
  isLabelHidden = false,
  description,
  id,
  'data-testid': testId,
}: CheckboxInputProps) {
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
    <div className="ms-ui-check-wrap">
      <AstryxCheckboxInput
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
