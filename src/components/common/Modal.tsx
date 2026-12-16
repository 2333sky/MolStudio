import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useEscapeLayer } from '@/app/escapeStack';
import { trapTabKey } from './focus';
import { classNames } from '@/app/format';

interface ModalProps {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
  className?: string;
  /** When false the dialog must close via its own action buttons (capture, palette). */
  showCloseButton?: boolean;
}

/** Centered modal dialog: Escape layer, backdrop dismissal, focus trap, focus restore. */
export function Modal({
  title,
  subtitle,
  onClose,
  children,
  footer,
  width,
  className,
  showCloseButton = false,
}: ModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);

  useEscapeLayer(true, onClose);

  useEffect(() => {
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    if (dialog) {
      const preferred =
        dialog.querySelector<HTMLElement>('[data-autofocus]') ??
        dialog.querySelector<HTMLElement>('input:not([disabled]), button:not([disabled])') ??
        dialog;
      preferred.focus({ preventScroll: true });
    }
    return () => {
      const previous = previousFocus.current;
      if (previous && previous.isConnected) previous.focus({ preventScroll: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (trapTabKey(event.currentTarget, event)) return;
    if (event.key === 'Enter' && event.target === event.currentTarget) {
      event.preventDefault();
    }
  };

  return createPortal(
    <div
      className="ms-modal-overlay"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className={classNames('ms-modal', className)}
        style={width ? { width: `min(${width}px, 100%)` } : undefined}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        data-modal=""
      >
        <header className="ms-modal__header">
          <div className="ms-modal__titles">
            <h2 className="ms-modal__title">{title}</h2>
            {subtitle ? <p className="ms-modal__subtitle">{subtitle}</p> : null}
          </div>
          {showCloseButton ? (
            <button type="button" className="ms-icon-btn" onClick={onClose} aria-label="Close dialog">
              <X size={15} />
            </button>
          ) : null}
        </header>
        <div className="ms-modal__body">{children}</div>
        {footer ? <footer className="ms-modal__footer">{footer}</footer> : null}
      </div>
    </div>,
    document.body,
  );
}
