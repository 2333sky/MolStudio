import { useCallback } from 'react';
import { TextInput as AstryxTextInput } from '@astryxdesign/core/TextInput';

export interface TextInputProps {
  label: string;
  value: string;
  onChange?: (value: string) => void;
  type?: 'text' | 'password' | 'email' | 'search' | 'tel' | 'url';
  placeholder?: string;
  isDisabled?: boolean;
  disabled?: boolean;
  isLabelHidden?: boolean;
  hasClear?: boolean;
  id?: string;
  'data-testid'?: string;
  onEnter?: () => void;
  onBlur?: () => void;
}

export function TextInput({
  label,
  value,
  onChange,
  type = 'text',
  placeholder,
  isDisabled,
  disabled,
  isLabelHidden = true,
  hasClear,
  id,
  'data-testid': testId,
  onEnter,
  onBlur,
}: TextInputProps) {
  const off = Boolean(isDisabled || disabled);
  const ref = useCallback(
    (el: HTMLInputElement | null) => {
      if (!el) return;
      el.disabled = off;
    },
    [off],
  );
  return (
    <div className="ms-ui-text-wrap">
      <AstryxTextInput
        ref={ref}
        id={id}
        data-testid={testId}
        label={label}
        isLabelHidden={isLabelHidden}
        type={type}
        value={value}
        placeholder={placeholder}
        isDisabled={off}
        hasClear={hasClear}
        onChange={off ? undefined : (next) => onChange?.(next)}
        onEnter={onEnter ? () => onEnter() : undefined}
        onBlur={onBlur ? () => onBlur() : undefined}
      />
    </div>
  );
}
