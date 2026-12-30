import { useId, type ReactNode } from 'react';
import { InfoTip } from './InfoTip';

export interface FieldProps {
  label?: ReactNode;
  children: ReactNode;
  className?: string;
  htmlFor?: string;
  hint?: string;
  error?: string;
  id?: string;
  'data-testid'?: string;
  /** Non-button `<span>` info tooltip beside the label (never a `<button>`). */
  labelTooltip?: string;
  /** `vertical` (default) or `horizontal` two-column label/control grid. */
  layout?: 'vertical' | 'horizontal';
  /** `inline` (default visible), `tooltip` (on label row `title` + sr-only text), or `sr-only`. */
  hintDisplay?: 'inline' | 'tooltip' | 'sr-only';
}

export function Field({
  label,
  children,
  className,
  htmlFor,
  hint,
  error,
  id,
  'data-testid': testId,
  labelTooltip,
  layout = 'vertical',
  hintDisplay = 'inline',
}: FieldProps) {
  const autoId = useId();
  const hintId = `${id ?? autoId}-hint`;
  const errorId = `${autoId}-error`;
  const describedBy =
    [hint ? hintId : undefined, error ? errorId : undefined].filter(Boolean).join(' ') || undefined;

  const labelNode = label
    ? htmlFor
      ? (
        <label className="ms-ui-field__label" htmlFor={htmlFor}>
          {label}
        </label>
      )
      : (
        <div className="ms-ui-field__label">{label}</div>
      )
    : null;

  const tipText = label ? (typeof label === 'string' ? `${label} info` : undefined) : undefined;
  const labelRowTitle = hint && hintDisplay === 'tooltip' ? hint : undefined;
  const showLabelRow = Boolean(labelNode && (labelTooltip || hintDisplay === 'tooltip'));

  const cls = [
    'ms-ui-field',
    layout === 'horizontal' ? 'ms-ui-field--horizontal' : '',
    error ? 'is-invalid' : '',
    className ?? '',
  ].filter(Boolean).join(' ');

  return (
    <div
      id={id}
      className={cls}
      data-testid={testId}
      aria-describedby={describedBy}
    >
      {showLabelRow ? (
        <div className="ms-ui-field__label-row" title={labelRowTitle}>
          {labelNode}
          {labelTooltip ? (
            <InfoTip text={labelTooltip} label={tipText ?? `${labelTooltip} info`} />
          ) : null}
        </div>
      ) : (
        labelNode
      )}
      {layout === 'horizontal' ? (
        <div className="ms-ui-field__control">{children}</div>
      ) : (
        children
      )}
      {hint ? (
        hintDisplay === 'inline' ? (
          <div id={hintId} className="ms-ui-field-hint">
            {hint}
          </div>
        ) : (
          <span id={hintId} className="ms-sr-only ms-ui-sr-only">
            {hint}
          </span>
        )
      ) : null}
      {error ? (
        <div id={errorId} className="ms-ui-field-error" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
}
