import { useCallback, type ReactNode } from 'react';
import {
  SegmentedControl as AstryxSegmentedControl,
  SegmentedControlItem as AstryxSegmentedControlItem,
} from '@astryxdesign/core/SegmentedControl';

export interface SegmentedControlProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  isDisabled?: boolean;
  children: ReactNode;
  'data-testid'?: string;
}

export function SegmentedControl({ label, value, onChange, isDisabled, children, 'data-testid': testId }: SegmentedControlProps) {
  return (
    <div className="ms-ui-segmented-wrap">
      <AstryxSegmentedControl
        data-testid={testId}
        label={label}
        value={value}
        onChange={(next) => onChange(next)}
        isDisabled={isDisabled}
      >
        {children}
      </AstryxSegmentedControl>
    </div>
  );
}

export interface SegmentedControlItemProps {
  value: string;
  label: string;
  isDisabled?: boolean;
  isLabelHidden?: boolean;
  'data-testid'?: string;
}

export function SegmentedControlItem({ value, label, isDisabled, isLabelHidden, 'data-testid': testId }: SegmentedControlItemProps) {
  const ref = useCallback(
    (el: HTMLButtonElement | null) => {
      if (!el) return;
      el.disabled = Boolean(isDisabled);
    },
    [isDisabled],
  );
  return (
    <AstryxSegmentedControlItem
      ref={ref}
      value={value}
      label={label}
      isLabelHidden={isLabelHidden}
      isDisabled={isDisabled}
      data-testid={testId}
    />
  );
}
