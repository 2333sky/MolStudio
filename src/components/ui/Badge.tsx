import type { ReactNode } from 'react';
import { Badge as AstryxBadge, type BadgeVariant } from '@astryxdesign/core/Badge';

export type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';

export interface BadgeProps {
  /** Semantic muted tint (`neutral` default). Mapped to flat hairline tokens in ui.css. */
  tone?: BadgeTone;
  label?: ReactNode;
  children?: ReactNode;
  icon?: ReactNode;
  size?: 'sm' | 'md';
  className?: string;
  id?: string;
  title?: string;
  'data-testid'?: string;
}

const TONE_TO_VARIANT: Record<BadgeTone, BadgeVariant> = {
  neutral: 'neutral',
  accent: 'info',
  info: 'info',
  success: 'success',
  warning: 'warning',
  danger: 'error',
};

/** Astryx `Badge` with restrained flat hairline tints (never loud rainbow pills). */
export function Badge({
  tone = 'neutral',
  label,
  children,
  icon,
  size = 'sm',
  className,
  id,
  title,
  'data-testid': testId,
}: BadgeProps) {
  const content = label !== undefined ? label : children ?? '';
  const cls = [
    'ms-ui-badge',
    `ms-ui-badge--${tone}`,
    `ms-ui-badge--${size}`,
    className ?? '',
  ].filter(Boolean).join(' ');
  const titleProps = title !== undefined ? ({ title } as Record<string, string>) : {};
  return (
    <AstryxBadge
      variant={TONE_TO_VARIANT[tone] ?? 'neutral'}
      label={content}
      icon={icon}
      className={cls}
      id={id}
      data-testid={testId}
      {...titleProps}
    />
  );
}
