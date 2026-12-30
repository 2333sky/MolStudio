import { useCallback, type FocusEvent, type KeyboardEvent } from 'react';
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
  size?: 'sm' | 'md' | 'lg';
  labelTooltip?: string;
  description?: string;
  error?: string;
  autoComplete?: string;
  inputMode?: 'text' | 'decimal' | 'numeric' | 'tel' | 'email' | 'url' | 'search' | 'none';
  hasAutoFocus?: boolean;
  hasSpellCheck?: boolean;
  isReadOnly?: boolean;
  onFocus?: (e: FocusEvent<HTMLInputElement>) => void;
  onKeyDown?: (e: KeyboardEvent<HTMLInputElement>) => void;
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
  size = 'md',
  labelTooltip,
  description,
  error,
  autoComplete,
  inputMode,
  hasAutoFocus,
  hasSpellCheck,
  isReadOnly,
  onFocus,
  onKeyDown,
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
    <div className={`ms-ui-text-wrap ms-ui-text-wrap--${size}${off ? ' is-disabled' : ''}`}>
      <AstryxTextInput
        ref={ref}
        id={id}
        data-testid={testId}
        label={label}
        isLabelHidden={isLabelHidden}
        type={type}
        size={size}
        value={value}
        placeholder={placeholder}
        isDisabled={off}
        isReadOnly={isReadOnly}
        hasClear={hasClear}
        labelTooltip={labelTooltip}
        description={description}
        status={error ? { type: 'error', message: error } : undefined}
        statusVariant={error ? 'attached' : undefined}
        autoComplete={autoComplete}
        inputMode={inputMode}
        hasAutoFocus={hasAutoFocus}
        hasSpellCheck={hasSpellCheck}
        onChange={off ? undefined : (next) => onChange?.(next)}
        onEnter={onEnter ? () => onEnter() : undefined}
        onBlur={onBlur ? () => onBlur() : undefined}
        onFocus={onFocus}
        onKeyDown={onKeyDown}
      />
    </div>
  );
}
