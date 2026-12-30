export interface ProgressBarProps {
  value?: number;
  max?: number;
  label?: string;
  isLabelHidden?: boolean;
  hasValueLabel?: boolean;
  formatValueLabel?: (value: number, max: number) => string;
  variant?: 'accent' | 'success' | 'warning' | 'error' | 'neutral';
  size?: 'sm' | 'md';
  isIndeterminate?: boolean;
  isDisabled?: boolean;
  disabled?: boolean;
  className?: string;
  'data-testid'?: string;
}

/**
 * Flat native progress bar. `role="progressbar"`, ARIA value attributes, label and
 * `data-testid` all live on the SAME root bar element so `getByTestId` and
 * `getByRole('progressbar')` resolve identically.
 */
export function ProgressBar({
  value = 0,
  max = 100,
  label = 'Progress',
  isLabelHidden = true,
  hasValueLabel = false,
  formatValueLabel,
  variant = 'accent',
  size = 'md',
  isIndeterminate = false,
  isDisabled,
  disabled,
  className,
  'data-testid': testId,
}: ProgressBarProps) {
  const off = Boolean(isDisabled || disabled);
  const safeMax = Number.isFinite(max) && max > 0 ? max : 100;
  const clamped = Number.isFinite(value) ? Math.min(safeMax, Math.max(0, value)) : 0;
  const pct = (clamped / safeMax) * 100;
  const valueText = formatValueLabel
    ? formatValueLabel(clamped, safeMax)
    : `${Math.round(pct)}%`;

  const cls = [
    'ms-ui-progress',
    `ms-ui-progress--${size}`,
    `ms-ui-progress--${variant}`,
    isIndeterminate ? 'is-indeterminate' : '',
    off ? 'is-disabled' : '',
    className ?? '',
  ].filter(Boolean).join(' ');

  return (
    <div className={`ms-ui-progress-field${off ? ' is-disabled' : ''}`}>
      {(!isLabelHidden && label) || (hasValueLabel && !isIndeterminate) ? (
        <div className="ms-ui-progress__head">
          {label ? (
            <span className={isLabelHidden ? 'ms-sr-only' : 'ms-ui-progress__label'}>{label}</span>
          ) : null}
          {hasValueLabel && !isIndeterminate ? (
            <span className="ms-ui-progress__value">{valueText}</span>
          ) : null}
        </div>
      ) : null}
      <div
        role="progressbar"
        className={cls}
        data-testid={testId}
        aria-label={label}
        aria-valuemin={isIndeterminate ? undefined : 0}
        aria-valuemax={isIndeterminate ? undefined : safeMax}
        aria-valuenow={isIndeterminate ? undefined : clamped}
        aria-valuetext={isIndeterminate ? undefined : valueText}
      >
        <span
          className="ms-ui-progress__fill"
          style={isIndeterminate ? undefined : { width: `${pct}%` }}
        />
      </div>
    </div>
  );
}
