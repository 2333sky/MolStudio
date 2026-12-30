import type { CSSProperties, KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { Button as AstryxButton, type ButtonVariant } from '@astryxdesign/core/Button';

export interface ButtonProps {
  label?: string;
  children?: ReactNode;
  variant?: ButtonVariant;
  size?: 'sm' | 'md' | 'lg';
  isDisabled?: boolean;
  disabled?: boolean;
  isIconOnly?: boolean;
  icon?: ReactNode;
  type?: 'button' | 'submit' | 'reset';
  className?: string;
  title?: string;
  id?: string;
  role?: string;
  style?: CSSProperties;
  isLoading?: boolean;
  endContent?: ReactNode;
  tooltip?: string;
  name?: string;
  'aria-label'?: string;
  'aria-checked'?: boolean | 'mixed';
  'aria-pressed'?: boolean;
  'aria-describedby'?: string;
  'data-testid'?: string;
  'data-active'?: string | boolean;
  'data-chimerax-preset'?: string;
  'data-graphics-preset'?: string;
  'data-lighting-preset'?: string;
  'data-lighting-bg'?: string;
  onClick?: (e: MouseEvent<HTMLButtonElement>) => void;
  onKeyDown?: (e: KeyboardEvent<HTMLButtonElement>) => void;
  width?: string | number;
}

/**
 * Astryx Button with native `disabled` mirroring (`button.disabled === true`) and
 * size-scoped compact density (`sm` 28px, `md` 32px, `lg` 36px). Touch-critical
 * contexts (preset radios, hydrophobicity panel controls) are kept >=40x40 in ui.css.
 */
export function Button({
  label,
  children,
  variant = 'secondary',
  size = 'md',
  isDisabled,
  disabled,
  isIconOnly,
  icon,
  type = 'button',
  className,
  title,
  id,
  role,
  style,
  isLoading,
  endContent,
  tooltip,
  name,
  onClick,
  onKeyDown,
  width,
  ...rest
}: ButtonProps) {
  const off = Boolean(isDisabled || disabled);
  const text = label ?? (typeof children === 'string' ? children : undefined) ?? '';
  const extraProps = {
    ...rest,
    ...(role ? { role } : {}),
    ...(onKeyDown ? { onKeyDown } : {}),
    ...(name ? { name } : {}),
  } as Record<string, unknown>;
  const cls = [
    'ms-ui-btn',
    `ms-ui-btn--${size}`,
    isIconOnly ? 'ms-ui-btn--icon' : '',
    className ?? '',
  ].filter(Boolean).join(' ');
  return (
    <AstryxButton
      label={text}
      variant={variant}
      size={size}
      type={type}
      isDisabled={off}
      isIconOnly={isIconOnly}
      icon={icon}
      isLoading={isLoading}
      endContent={endContent}
      tooltip={tooltip}
      className={cls}
      style={style}
      title={title}
      id={id}
      width={width}
      onClick={off ? undefined : onClick}
      {...({ disabled: off, ...extraProps } as any)}
    >
      {label !== undefined && children !== undefined ? children : label === undefined ? children : undefined}
    </AstryxButton>
  );
}
