import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useEscapeLayer } from '@/app/escapeStack';
import { trapTabKey } from './focus';

export type PopoverPlacement =
  | 'top-start'
  | 'top-end'
  | 'top'
  | 'bottom-start'
  | 'bottom-end'
  | 'bottom'
  | 'right-start'
  | 'left-start';

interface PopoverProps {
  anchor: HTMLElement | null;
  onClose: () => void;
  placement?: PopoverPlacement;
  role?: 'menu' | 'dialog' | 'listbox' | 'presentation';
  ariaLabel?: string;
  className?: string;
  width?: number;
  offset?: number;
  autoFocus?: boolean;
  children: ReactNode;
  id?: string;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
  /** Called with the element Popover is about to restore focus to on unmount. */
  onRestoreFocus?: (target: HTMLElement) => void;
}

interface Position {
  left: number;
  top: number;
}

const VIEWPORT_MARGIN = 8;

function computePosition(
  anchor: DOMRect,
  width: number,
  height: number,
  placement: PopoverPlacement,
  gap: number,
): Position {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let left: number;
  let top: number;

  switch (placement) {
    case 'right-start':
      left = anchor.right + gap;
      if (left + width > vw - VIEWPORT_MARGIN) left = anchor.left - width - gap;
      top = anchor.top;
      break;
    case 'left-start':
      left = anchor.left - width - gap;
      if (left < VIEWPORT_MARGIN) left = anchor.right + gap;
      top = anchor.top;
      break;
    case 'top-start':
    case 'top-end':
    case 'top':
      top = anchor.top - height - gap;
      if (top < VIEWPORT_MARGIN) top = anchor.bottom + gap;
      if (placement === 'top-start') left = anchor.left;
      else if (placement === 'top-end') left = anchor.right - width;
      else left = anchor.left + anchor.width / 2 - width / 2;
      break;
    case 'bottom-start':
    case 'bottom-end':
    case 'bottom':
    default:
      top = anchor.bottom + gap;
      if (top + height > vh - VIEWPORT_MARGIN) top = anchor.top - height - gap;
      if (placement === 'bottom-start') left = anchor.left;
      else if (placement === 'bottom-end') left = anchor.right - width;
      else left = anchor.left + anchor.width / 2 - width / 2;
      break;
  }

  left = Math.min(Math.max(VIEWPORT_MARGIN, left), Math.max(VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN));
  top = Math.min(Math.max(VIEWPORT_MARGIN, top), Math.max(VIEWPORT_MARGIN, vh - height - VIEWPORT_MARGIN));
  return { left: Math.round(left), top: Math.round(top) };
}

/**
 * Portalled popover anchored to a DOM element. Handles collision flipping,
 * Escape (via the layered escape stack), outside pointerdown dismissal, focus
 * entry and a Tab trap. It stays open while the pointer leaves the panel.
 */
export function Popover({
  anchor,
  onClose,
  placement = 'bottom-start',
  role = 'dialog',
  ariaLabel,
  className,
  width,
  offset = 6,
  autoFocus = true,
  children,
  id,
  onPointerEnter,
  onPointerLeave,
  onRestoreFocus,
}: PopoverProps) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<Position | null>(null);

  const updatePosition = useCallback(() => {
    const content = contentRef.current;
    if (!anchor || !content || !anchor.isConnected) return;
    const rect = anchor.getBoundingClientRect();
    setPosition(
      computePosition(rect, content.offsetWidth, content.offsetHeight, placement, offset),
    );
  }, [anchor, placement, offset]);

  useLayoutEffect(() => {
    updatePosition();
  }, [updatePosition, children]);

  useEffect(() => {
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [updatePosition]);

  useEscapeLayer(true, onClose);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (contentRef.current?.contains(target)) return;
      if (anchor && (anchor === target || anchor.contains(target))) return;
      onClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [anchor, onClose]);

  const hasFocused = useRef(false);
  const onRestoreFocusRef = useRef(onRestoreFocus);
  onRestoreFocusRef.current = onRestoreFocus;

  useEffect(() => {
    if (!autoFocus) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      if (previous && previous.isConnected) {
        onRestoreFocusRef.current?.(previous);
        previous.focus({ preventScroll: true });
      }
    };
  }, [autoFocus]);

  // The panel starts hidden until its position is measured; browsers refuse
  // to focus descendants of visibility:hidden content. Move focus only after
  // the first visible layout commit, and only once.
  useEffect(() => {
    if (!autoFocus || position === null || hasFocused.current) return;
    const content = contentRef.current;
    if (!content) return;
    hasFocused.current = true;
    const preferred = content.querySelector<HTMLElement>(
      '[data-autofocus], [role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled]), [role="menuitemcheckbox"]:not([disabled]), button:not([disabled]), input:not([disabled]), select:not([disabled])',
    );
    (preferred ?? content).focus({ preventScroll: true });
  }, [position, autoFocus]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const content = contentRef.current;
    if (!content) return;
    if (trapTabKey(content, event)) return;
    if (
      role === 'menu' &&
      (event.key === 'ArrowDown' ||
        event.key === 'ArrowUp' ||
        event.key === 'Home' ||
        event.key === 'End')
    ) {
      const tag = (event.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      const items = Array.from(
        content.querySelectorAll<HTMLElement>(
          '[role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled]), [role="menuitemcheckbox"]:not([disabled])',
        ),
      );
      if (items.length === 0) return;
      event.preventDefault();
      const activeIndex = items.indexOf(document.activeElement as HTMLElement);
      let next = 0;
      if (event.key === 'ArrowDown') next = activeIndex < 0 ? 0 : (activeIndex + 1) % items.length;
      else if (event.key === 'ArrowUp')
        next = activeIndex < 0 ? items.length - 1 : (activeIndex - 1 + items.length) % items.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = items.length - 1;
      items[next].focus();
    }
  };

  const [side, align] = placement.split('-');
  const originX = align === 'start' ? 'left' : align === 'end' ? 'right' : 'center';
  const originY = side === 'top' ? 'bottom' : 'top';
  const style: CSSProperties = {
    left: position?.left ?? 0,
    top: position?.top ?? 0,
    visibility: position ? 'visible' : 'hidden',
    width,
    maxWidth: width ? 'calc(100vw - 16px)' : undefined,
    transformOrigin: `${originX} ${originY}`,
  };

  return createPortal(
    <div
      ref={contentRef}
      id={id}
      className={className ? `ms-popover ${className}` : 'ms-popover'}
      style={style}
      role={role}
      aria-label={ariaLabel}
      tabIndex={-1}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onKeyDown={handleKeyDown}
      data-popover=""
    >
      {children}
    </div>,
    document.body,
  );
}
