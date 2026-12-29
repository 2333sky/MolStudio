import { FileInput as AstryxFileInput } from '@astryxdesign/core/FileInput';

export interface FileInputProps {
  label: string;
  value?: File | File[] | null;
  onChange?: (files: File | File[] | null) => void;
  accept?: string;
  isDisabled?: boolean;
  isLabelHidden?: boolean;
  isMultiple?: boolean;
  'data-testid'?: string;
}

export function FileInput({
  label,
  value = null,
  onChange,
  accept,
  isDisabled,
  isLabelHidden = true,
  isMultiple,
  'data-testid': testId,
}: FileInputProps) {
  return (
    <div className="ms-ui-file-wrap">
      <AstryxFileInput
        data-testid={testId}
        label={label}
        isLabelHidden={isLabelHidden}
        value={value}
        onChange={(files) => onChange?.(files)}
        accept={accept}
        isDisabled={isDisabled}
        isMultiple={isMultiple}
      />
    </div>
  );
}
