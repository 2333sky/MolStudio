import type { ReactNode } from 'react';
import { Banner as AstryxBanner } from '@astryxdesign/core/Banner';

export interface BannerProps {
  status: 'info' | 'warning' | 'error' | 'success';
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  role?: string;
  className?: string;
  'data-testid'?: string;
  [key: `data-${string}`]: string | number | boolean | undefined;
}

export function Banner({ status, title, description, children, role, className, ...rest }: BannerProps) {
  return (
    <AstryxBanner
      status={status}
      title={title}
      description={description}
      collapsible={false}
      role={role}
      className={className ? `ms-ui-banner ${className}` : 'ms-ui-banner'}
      {...rest}
    >
      {children}
    </AstryxBanner>
  );
}
