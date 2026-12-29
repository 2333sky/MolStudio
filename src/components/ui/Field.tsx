import { useId, type ReactNode } from 'react';

export interface FieldProps {
  label?: ReactNode;
  children: ReactNode;
  className?: string;
  htmlFor?: string;
  hint?: string;
  error?: string;
  id?: string;
  'data-testid'?: string;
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
}: FieldProps) {
  const autoId = useId();
  const hintId = `${id ?? autoId}-hint`;
  return (
    <div
      id={id}
      className={className ? `ms-ui-field ${className}` : 'ms-ui-field'}
      data-testid={testId}
      aria-describedby={error ? `${autoId}-error` : hint ? hintId : undefined}
    >
      {label ? (
        htmlFor ? (
          <label className="ms-ui-field__label" htmlFor={htmlFor}>
            {label}
          </label>
        ) : (
          <div className="ms-ui-field__label">{label}</div>
        )
      ) : null}
      {children}
      {hint ? (
        <div id={hintId} className="ms-ui-field-hint">
          {hint}
        </div>
      ) : null}
      {error ? (
        <div id={`${autoId}-error`} className="ms-ui-field-error" role="alert">
          {error}
        </div>
      ) : null}
    </div>
  );
}
