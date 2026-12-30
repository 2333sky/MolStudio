import { useCallback } from 'react';
import { FileInput as AstryxFileInput } from '@astryxdesign/core/FileInput';

export interface FileInputProps {
  label: string;
  value?: File | File[] | null;
  onChange?: (files: File | File[] | null) => void;
  accept?: string;
  isDisabled?: boolean;
  disabled?: boolean;
  isLabelHidden?: boolean;
  isMultiple?: boolean;
  id?: string;
  labelTooltip?: string;
  'data-testid'?: string;
}

export function FileInput({
  label,
  value = null,
  onChange,
  accept,
  isDisabled,
  disabled,
  isLabelHidden = true,
  isMultiple,
  id,
  labelTooltip,
  'data-testid': testId,
}: FileInputProps) {
  const off = Boolean(isDisabled || disabled);
  const ref = useCallback(
    (el: HTMLInputElement | null) => {
      if (!el) return;
      el.disabled = off;
    },
    [off],
  );
  return (
    <div className={`ms-ui-file-wrap${off ? ' is-disabled' : ''}`}>
      <AstryxFileInput
        ref={ref}
        id={id}
        data-testid={testId}
        label={label}
        labelTooltip={labelTooltip}
        isLabelHidden={isLabelHidden}
        value={value}
        onChange={(files) => {
          if (!off) onChange?.(files);
        }}
        accept={accept}
        isDisabled={off}
        isMultiple={isMultiple}
      />
    </div>
  );
}
