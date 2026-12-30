import { useState, type ReactNode } from 'react';
import { Banner as AstryxBanner } from '@astryxdesign/core/Banner';
import { CircleCheck, CircleX, Info, TriangleAlert, X } from 'lucide-react';

export interface BannerProps {
  status: 'info' | 'warning' | 'error' | 'success';
  title: string;
  description?: ReactNode;
  children?: ReactNode;
  role?: string;
  className?: string;
  'data-testid'?: string;
  /** Single-line flat banner: status icon + short title + tooltip description + optional dismiss. */
  compact?: boolean;
  isDismissable?: boolean;
  onDismiss?: () => void;
  dismissLabel?: string;
  icon?: ReactNode;
  endContent?: ReactNode;
  [key: `data-${string}`]: string | number | boolean | undefined;
}

const STATUS_ICONS = {
  info: Info,
  warning: TriangleAlert,
  error: CircleX,
  success: CircleCheck,
} as const;

export function Banner({
  status,
  title,
  description,
  children,
  role,
  className,
  compact = false,
  isDismissable = false,
  onDismiss,
  dismissLabel,
  icon,
  endContent,
  ...rest
}: BannerProps) {
  const [dismissedTitle, setDismissedTitle] = useState<string | null>(null);

  if (compact) {
    if (isDismissable && dismissedTitle === title) return null;
    const DefaultIcon = STATUS_ICONS[status] ?? Info;
    const descTitle = typeof description === 'string' ? description : undefined;
    const cls = [
      'ms-ui-banner',
      'ms-ui-banner--compact',
      `ms-ui-banner--${status}`,
      className ?? '',
    ].filter(Boolean).join(' ');
    return (
      <div
        {...rest}
        role={role}
        title={descTitle}
        className={cls}
      >
        <span className="ms-ui-banner__icon" aria-hidden="true">
          {icon ?? <DefaultIcon size={14} strokeWidth={1.5} />}
        </span>
        <span className="ms-ui-banner__title">{title}</span>
        {children ? <span className="ms-ui-banner__body">{children}</span> : null}
        {endContent ? <span className="ms-ui-banner__end">{endContent}</span> : null}
        {isDismissable ? (
          <button
            type="button"
            className="ms-ui-banner__dismiss"
            aria-label={dismissLabel ?? 'Dismiss'}
            title={dismissLabel ?? 'Dismiss'}
            onClick={() => {
              setDismissedTitle(title);
              onDismiss?.();
            }}
          >
            <X size={12} strokeWidth={1.5} aria-hidden="true" />
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <AstryxBanner
      status={status}
      title={title}
      description={description}
      collapsible={false}
      role={role}
      icon={icon}
      isDismissable={isDismissable}
      onDismiss={onDismiss}
      dismissLabel={dismissLabel}
      endContent={endContent}
      className={className ? `ms-ui-banner ${className}` : 'ms-ui-banner'}
      {...rest}
    >
      {children}
    </AstryxBanner>
  );
}
