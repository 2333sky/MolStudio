import { Info } from 'lucide-react';

export interface InfoTipProps {
  text: string;
  label?: string;
  size?: number;
  className?: string;
  tabIndex?: number;
  'data-testid'?: string;
}

/**
 * Non-button inline info affordance (`<span tabIndex={0} role="img">`), so it can
 * never violate 40x40 button checks. Explanation is available via native `title`,
 * accessible name, and a keyboard-focus / hover CSS bubble (`data-tip`).
 */
export function InfoTip({ text, label, size = 12, className, tabIndex = 0, 'data-testid': testId }: InfoTipProps) {
  return (
    <span
      className={className ? `ms-ui-infotip ${className}` : 'ms-ui-infotip'}
      tabIndex={tabIndex}
      role="img"
      aria-label={label ?? 'More information'}
      title={text}
      data-tip={text}
      data-testid={testId}
    >
      <Info size={size} strokeWidth={1.5} aria-hidden="true" />
    </span>
  );
}
