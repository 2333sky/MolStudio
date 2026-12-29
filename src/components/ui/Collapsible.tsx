import type { ReactNode } from 'react';
import { Collapsible as AstryxCollapsible } from '@astryxdesign/core/Collapsible';

export interface CollapsibleProps {
  trigger: ReactNode;
  children?: ReactNode;
  defaultIsOpen?: boolean;
  isOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  isDisabled?: boolean;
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
  className,
  'data-testid': testId,
}: CollapsibleProps) {
  return (
    <div className={className ? `ms-ui-collapsible ${className}` : 'ms-ui-collapsible'} data-testid={testId}>
      <AstryxCollapsible
        trigger={trigger}
        defaultIsOpen={defaultIsOpen}
        isOpen={isOpen}
        onOpenChange={onOpenChange}
        isDisabled={isDisabled}
      >
        {children}
      </AstryxCollapsible>
    </div>
  );
}
