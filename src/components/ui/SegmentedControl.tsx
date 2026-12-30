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
  disabled?: boolean;
  size?: 'sm' | 'md' | 'lg';
  layout?: 'hug' | 'fill';
  disabledMessage?: string;
  className?: string;
  children: ReactNode;
  'data-testid'?: string;
}

export function SegmentedControl({
  label,
  value,
  onChange,
  isDisabled,
  disabled,
  size,
  layout,
  disabledMessage,
  className,
  children,
  'data-testid': testId,
}: SegmentedControlProps) {
  const off = Boolean(isDisabled || disabled);
  const wrapCls = [
    'ms-ui-segmented-wrap',
    size === 'sm' ? 'ms-ui-segmented-wrap--sm' : '',
    className ?? '',
  ].filter(Boolean).join(' ');
  return (
    <div className={wrapCls}>
      <AstryxSegmentedControl
        data-testid={testId}
        label={label}
        value={value}
        onChange={(next) => {
          if (!off) onChange(next);
        }}
        isDisabled={off}
        size={size}
        layout={layout}
        disabledMessage={disabledMessage}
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
  disabled?: boolean;
  isLabelHidden?: boolean;
  'data-testid'?: string;
}

export function SegmentedControlItem({
  value,
  label,
  isDisabled,
  disabled,
  isLabelHidden,
  'data-testid': testId,
}: SegmentedControlItemProps) {
  const off = Boolean(isDisabled || disabled);
  const ref = useCallback(
    (el: HTMLButtonElement | null) => {
      if (!el) return;
      el.disabled = off;
    },
    [off],
  );
  return (
    <AstryxSegmentedControlItem
      ref={ref}
      value={value}
      label={label}
      isLabelHidden={isLabelHidden}
      isDisabled={off}
      data-testid={testId}
    />
  );
}
