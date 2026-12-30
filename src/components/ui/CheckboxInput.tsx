import { useEffect, useId, useRef } from 'react';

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

/**
 * Native `<input type="checkbox">` (never role="switch", so `.check()` and native
 * checkbox semantics keep working) inside a fixed 40x40 hit box with a sibling
 * non-interactive visual box. `data-testid` is on the `<input>` itself.
 */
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
  const autoId = useId();
  const inputId = id ?? `ms-check-${autoId}`;
  const descId = `${inputId}-desc`;
  const off = Boolean(isDisabled || disabled);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (inputRef.current) {
      inputRef.current.indeterminate = value === 'indeterminate';
    }
  }, [value]);

  const labelEl = (
    <label htmlFor={inputId} className={isLabelHidden ? 'ms-sr-only' : 'ms-ui-check-label'}>
      {label}
    </label>
  );

  return (
    <div className={`ms-ui-check-wrap${off ? ' is-disabled' : ''}`}>
      <span className="ms-ui-check-control">
        <input
          ref={inputRef}
          id={inputId}
          type="checkbox"
          className="ms-ui-check-input"
          data-testid={testId}
          checked={value === true}
          disabled={off}
          aria-disabled={off ? 'true' : undefined}
          aria-checked={value === 'indeterminate' ? 'mixed' : undefined}
          aria-describedby={description ? descId : undefined}
          onChange={(e) => {
            if (off) return;
            onChange?.(e.currentTarget.checked);
          }}
        />
        <span className="ms-ui-check-box" aria-hidden="true" />
      </span>
      {description ? (
        <span className="ms-ui-check-text">
          {labelEl}
          <span id={descId} className={isLabelHidden ? 'ms-sr-only' : 'ms-ui-check-desc'}>
            {description}
          </span>
        </span>
      ) : (
        labelEl
      )}
    </div>
  );
}
