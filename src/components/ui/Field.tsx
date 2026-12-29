import type { ReactNode } from 'react';

export interface FieldProps {
  label?: ReactNode;
  children: ReactNode;
  className?: string;
  'data-testid'?: string;
}

export function Field({ label, children, className, 'data-testid': testId }: FieldProps) {
  return (
    <div className={className ? `ms-ui-field ${className}` : 'ms-ui-field'} data-testid={testId}>
      {label ? <div className="ms-ui-field__label">{label}</div> : null}
      {children}
    </div>
  );
}
