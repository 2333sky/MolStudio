import type { ButtonHTMLAttributes, MouseEvent, ReactNode } from 'react';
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
  'aria-label'?: string;
  'aria-checked'?: boolean | 'mixed';
  'aria-pressed'?: boolean;
  'data-testid'?: string;
  'data-active'?: string | boolean;
  'data-chimerax-preset'?: string;
  'data-graphics-preset'?: string;
  'data-lighting-preset'?: string;
  'data-lighting-bg'?: string;
  onClick?: (e: MouseEvent<HTMLButtonElement>) => void;
  width?: string | number;
}

/** Astryx Button with native `disabled` mirroring and >=40x40 CSS box. */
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
  onClick,
  width,
  ...rest
}: ButtonProps) {
  const off = Boolean(isDisabled || disabled);
  const text = label ?? (typeof children === 'string' ? children : undefined) ?? '';
  const extraProps = {
    ...rest,
    ...(role ? { role } : {}),
  } as Record<string, unknown>;
  return (
    <AstryxButton
      label={text}
      variant={variant}
      size={size}
      type={type}
      isDisabled={off}
      isIconOnly={isIconOnly}
      icon={icon}
      className={className ? `ms-ui-btn ${className}` : 'ms-ui-btn'}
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
