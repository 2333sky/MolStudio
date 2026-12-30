import type { ReactNode } from 'react';
import { Collapsible as AstryxCollapsible } from '@astryxdesign/core/Collapsible';

export interface CollapsibleProps {
  trigger: ReactNode;
  children?: ReactNode;
  defaultIsOpen?: boolean;
  isOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  isDisabled?: boolean;
  disabled?: boolean;
  chevronPosition?: 'start' | 'end';
  className?: string;
  'data-testid'?: string;
}

export function Collapsible({
  trigger,
  children,
  defaultIsOpen = false,
  isOpen,
  onOpenChange,
  isDisabled,
  disabled,
  chevronPosition,
  className,
  'data-testid': testId,
}: CollapsibleProps) {
  const off = Boolean(isDisabled || disabled);
  return (
    <div className={className ? `ms-ui-collapsible ${className}` : 'ms-ui-collapsible'} data-testid={testId}>
      <AstryxCollapsible
        trigger={trigger}
        defaultIsOpen={defaultIsOpen}
        isOpen={isOpen}
        onOpenChange={onOpenChange}
        isDisabled={off}
        chevronPosition={chevronPosition}
      >
        {children}
      </AstryxCollapsible>
    </div>
  );
}
