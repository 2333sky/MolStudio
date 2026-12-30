import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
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
  /** Render a header close button (defaults to true). */
  showCloseButton?: boolean;
  /** Hide the built-in header when the body provides its own chrome (title still labels the dialog). */
  hideHeader?: boolean;
}

/** Exit transition budget; must match the CSS in colorCascade.css. */
const EXIT_MS = 140;

/**
 * Centered modal dialog: Escape layer, backdrop dismissal, focus trap, focus
 * restore. Dismissal requests play a short exit transition before the parent is
 * asked to unmount; while exiting the dialog stops intercepting input so a new
 * dialog can open on top of it immediately.
 *
 * A pending exit belongs to this mounted instance and to the dismissal that
 * requested it: unmounting clears it, and the timer calls the handler captured
 * when the dismissal was requested. A different dialog swapped into the same
 * slot must carry a distinct `key` so React remounts it — presentation props
 * such as `title` and `className` are not identity.
 */
export function Modal({
  title,
  subtitle,
  onClose,
  children,
  footer,
  width,
  className,
  showCloseButton = true,
  hideHeader = false,
}: ModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const closeTimer = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const clearCloseTimer = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    // Captured at request time: a stale timer must finish the dismissal it was
    // started for, never close a dialog that has since taken over this slot.
    const close = onCloseRef.current;
    const finishClose = () => {
      clearCloseTimer();
      closingRef.current = false;
      close();
    };
    const reduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
      finishClose();
      return;
    }
    closeTimer.current = window.setTimeout(finishClose, EXIT_MS);
  }, [clearCloseTimer]);

  useEffect(() => clearCloseTimer, [clearCloseTimer]);

  useEscapeLayer(!closing, requestClose);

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
      data-state={closing ? 'closed' : 'open'}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) requestClose();
      }}
    >
      <div
        ref={dialogRef}
        className={classNames('ms-modal', className)}
        data-state={closing ? 'closed' : 'open'}
        style={width ? { width: `min(${width}px, 100%)` } : undefined}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        data-modal=""
      >
        {hideHeader ? null : (
          <header className="ms-modal__header">
            <div className="ms-modal__titles">
              <h2 className="ms-modal__title">{title}</h2>
              {subtitle ? <p className="ms-modal__subtitle">{subtitle}</p> : null}
            </div>
            {showCloseButton ? (
              <button
                type="button"
                className="ms-icon-btn"
                onClick={requestClose}
                aria-label="Close dialog"
              >
                <X size={16} strokeWidth={1.75} />
              </button>
            ) : null}
          </header>
        )}
        <div className="ms-modal__body">{children}</div>
        {footer ? <footer className="ms-modal__footer">{footer}</footer> : null}
      </div>
    </div>,
    document.body,
  );
}
