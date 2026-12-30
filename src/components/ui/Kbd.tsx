import type { ReactNode } from 'react';
import { Kbd as AstryxKbd } from '@astryxdesign/core/Kbd';

export interface KbdProps {
  /** Shortcut string joined by `+`, e.g. `"mod+k"`, `"shift+escape"`. */
  keys?: string;
  /** Alternative to `keys` when a plain string is passed as children (`<Kbd>Esc</Kbd>`). */
  children?: ReactNode;
  className?: string;
  title?: string;
  'data-testid'?: string;
}

/** Platform-aware keycap wrapper around Astryx `Kbd` with flat hairline styling. */
export function Kbd({ keys, children, className, title, 'data-testid': testId }: KbdProps) {
  const resolvedKeys =
    keys !== undefined
      ? keys
      : typeof children === 'string' || typeof children === 'number'
        ? String(children)
        : undefined;

  const cls = className ? `ms-ui-kbd ${className}` : 'ms-ui-kbd';

  const titleProps = title !== undefined ? ({ title } as Record<string, string>) : {};

  if (resolvedKeys !== undefined) {
    return (
      <AstryxKbd
        keys={resolvedKeys}
        className={cls}
        data-testid={testId}
        {...titleProps}
      />
    );
  }

  return (
    <span className={cls} title={title} data-testid={testId}>
      <kbd className="ms-ui-kbd__key">{children}</kbd>
    </span>
  );
}
