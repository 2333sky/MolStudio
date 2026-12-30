import type { CSSProperties, MouseEvent, ReactNode } from 'react';

export type IconButtonSize = 'sm' | 'md' | 'lg' | 'touch';
export type IconButtonVariant = 'ghost' | 'outline' | 'danger';

export interface IconButtonProps {
  label: string;
  icon: ReactNode;
  /** `sm` 28px, `md` 32px (default), `lg` 36px, `touch` 40x40. */
  size?: IconButtonSize;
  variant?: IconButtonVariant;
  /** Toggle button semantics: sets `aria-pressed` and a crisp 2px accent indicator. */
  isActive?: boolean;
  isDisabled?: boolean;
  disabled?: boolean;
  isLoading?: boolean;
  type?: 'button' | 'submit' | 'reset';
  className?: string;
  id?: string;
  title?: string;
  style?: CSSProperties;
  'aria-pressed'?: boolean;
  'aria-expanded'?: boolean;
  'aria-controls'?: string;
  'aria-describedby'?: string;
  'data-testid'?: string;
  onClick?: (e: MouseEvent<HTMLButtonElement>) => void;
}

/**
 * Native flat `<button type="button">` for icon-only actions with lucide icons.
 * Class `.ms-ui-icon-btn` is deliberately distinct from `.ms-icon-btn` so global
 * rail/panel button CSS never collides with it.
 */
export function IconButton({
  label,
  icon,
  size = 'md',
  variant = 'ghost',
  isActive,
  isDisabled,
  disabled,
  isLoading = false,
  type = 'button',
  className,
  id,
  title,
  style,
  'aria-pressed': ariaPressed,
  'aria-expanded': ariaExpanded,
  'aria-controls': ariaControls,
  'aria-describedby': ariaDescribedBy,
  'data-testid': testId,
  onClick,
}: IconButtonProps) {
  const off = Boolean(isDisabled || disabled || isLoading);
  const cls = [
    'ms-ui-icon-btn',
    `ms-ui-icon-btn--${size}`,
    `ms-ui-icon-btn--${variant}`,
    isActive ? 'is-active' : '',
    className ?? '',
  ].filter(Boolean).join(' ');
  const pressed = ariaPressed !== undefined ? ariaPressed : isActive;
  return (
    <button
      type={type}
      id={id}
      className={cls}
      style={style}
      aria-label={label}
      title={title ?? label}
      aria-pressed={pressed}
      aria-expanded={ariaExpanded}
      aria-controls={ariaControls}
      aria-describedby={ariaDescribedBy}
      aria-busy={isLoading || undefined}
      disabled={off}
      data-testid={testId}
      onClick={off ? undefined : onClick}
    >
      {icon}
    </button>
  );
}
