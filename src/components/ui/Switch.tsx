import { useId } from 'react';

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

/**
 * Native `<input type="checkbox" role="switch">` in a fixed 40x40 hit box with a
 * non-interactive sibling track. The input itself is 40x40 (`data-testid` on the
 * input), so it never stretches across a row to overlap adjacent controls.
 * Accessible name comes from `<label htmlFor>` (exact `label` text).
 */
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
  const autoId = useId();
  const inputId = id ?? `ms-switch-${autoId}`;
  const descId = `${inputId}-desc`;
  const off = Boolean(isDisabled || disabled);

  const labelEl = (
    <label htmlFor={inputId} className={isLabelHidden ? 'ms-sr-only' : 'ms-ui-switch-label'}>
      {label}
    </label>
  );

  return (
    <div className={`ms-ui-switch-wrap${off ? ' is-disabled' : ''}`}>
      <span className="ms-ui-switch-control">
        <input
          id={inputId}
          type="checkbox"
          role="switch"
          className="ms-ui-switch-input"
          data-testid={testId}
          checked={value}
          disabled={off}
          aria-disabled={off ? 'true' : undefined}
          aria-describedby={description ? descId : undefined}
          onChange={(e) => {
            if (off) return;
            onChange?.(e.currentTarget.checked);
          }}
        />
        <span className="ms-ui-switch-track" aria-hidden="true" />
      </span>
      {description ? (
        <span className="ms-ui-switch-text">
          {labelEl}
          <span id={descId} className={isLabelHidden ? 'ms-sr-only' : 'ms-ui-switch-desc'}>
            {description}
          </span>
        </span>
      ) : (
        labelEl
      )}
    </div>
  );
}
