import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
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

type Side = 'top' | 'bottom' | 'left' | 'right';
type Align = 'start' | 'end' | 'center';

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
  /**
   * Receives the animated close request (Escape, outside pointerdown or a menu
   * action): it plays the exit transition and only then calls `onClose`.
   */
  closeRef?: MutableRefObject<(() => void) | null>;
}

interface Position {
  left: number;
  top: number;
  side: Side;
  align: Align;
}

const VIEWPORT_MARGIN = 8;

/** Exit transition budget; must match the CSS in colorCascade.css. */
const EXIT_MS = 140;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(min, value), Math.max(min, max));
}

/**
 * Native flip + shift positioning.
 * 1. main axis: place on the requested side, flip to the opposite side when it
 *    would leave the viewport;
 * 2. cross axis: align to the anchor, then shift along the cross axis until the
 *    whole panel sits inside the viewport (the anchor keeps 8px of margin);
 * 3. safety clamp on the main axis for viewports smaller than the panel.
 */
function computePosition(
  anchor: DOMRect,
  width: number,
  height: number,
  placement: PopoverPlacement,
  gap: number,
): Position {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const [requestedSide, requestedAlign] = placement.split('-') as [Side, Align | undefined];
  const align: Align = requestedAlign ?? 'center';

  let side = requestedSide;
  let left: number;
  let top: number;

  if (requestedSide === 'top' || requestedSide === 'bottom') {
    // 1. main axis + flip
    top = requestedSide === 'top' ? anchor.top - height - gap : anchor.bottom + gap;
    if (requestedSide === 'top' && top < VIEWPORT_MARGIN) {
      side = 'bottom';
      top = anchor.bottom + gap;
    } else if (requestedSide === 'bottom' && top + height > vh - VIEWPORT_MARGIN) {
      side = 'top';
      top = anchor.top - height - gap;
    }
    // 2. cross axis align, then shift into the viewport
    if (align === 'start') left = anchor.left;
    else if (align === 'end') left = anchor.right - width;
    else left = anchor.left + anchor.width / 2 - width / 2;
    left = clamp(left, VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN);
    // 3. main axis safety clamp (only bites when both sides overflow)
    top = clamp(top, VIEWPORT_MARGIN, vh - height - VIEWPORT_MARGIN);
  } else {
    // 1. main axis + flip
    left = requestedSide === 'right' ? anchor.right + gap : anchor.left - width - gap;
    if (requestedSide === 'right' && left + width > vw - VIEWPORT_MARGIN) {
      side = 'left';
      left = anchor.left - width - gap;
    } else if (requestedSide === 'left' && left < VIEWPORT_MARGIN) {
      side = 'right';
      left = anchor.right + gap;
    }
    // 2. cross axis align, then shift into the viewport
    if (align === 'end') top = anchor.bottom - height;
    else if (align === 'center') top = anchor.top + anchor.height / 2 - height / 2;
    else top = anchor.top;
    top = clamp(top, VIEWPORT_MARGIN, vh - height - VIEWPORT_MARGIN);
    // 3. main axis safety clamp
    left = clamp(left, VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN);
  }

  return { left: Math.round(left), top: Math.round(top), side, align };
}

/** transform-origin follows the resolved placement so the panel grows out of its anchor. */
function originFor(side: Side, align: Align): string {
  if (side === 'top' || side === 'bottom') {
    const x = align === 'start' ? 'left' : align === 'end' ? 'right' : 'center';
    return `${x} ${side === 'top' ? 'bottom' : 'top'}`;
  }
  const y = align === 'start' ? 'top' : align === 'end' ? 'bottom' : 'center';
  return `${side === 'right' ? 'left' : 'right'} ${y}`;
}

/**
 * Portalled popover anchored to a DOM element. Handles collision flipping and
 * cross-axis shifting, Escape (via the layered escape stack), outside
 * pointerdown dismissal, focus entry and a Tab trap. It stays open while the
 * pointer leaves the panel, and plays a short exit transition before it asks
 * the parent to unmount it.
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
  closeRef,
}: PopoverProps) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<Position | null>(null);
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const closeTimer = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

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

  const clearCloseTimer = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const finishClose = useCallback(() => {
    clearCloseTimer();
    closingRef.current = false;
    onCloseRef.current();
  }, [clearCloseTimer]);

  /** Dismissal request: play the exit transition first, then unmount. */
  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    const reduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
      finishClose();
      return;
    }
    closeTimer.current = window.setTimeout(finishClose, EXIT_MS);
  }, [finishClose]);

  /** A new open request (same instance, new anchor) interrupts the exit. */
  const cancelClose = useCallback(() => {
    clearCloseTimer();
    closingRef.current = false;
    setClosing(false);
  }, [clearCloseTimer]);

  useEffect(() => clearCloseTimer, [clearCloseTimer]);

  useEffect(() => {
    cancelClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchor, id]);

  useEffect(() => {
    if (!closeRef) return undefined;
    closeRef.current = requestClose;
    return () => {
      if (closeRef.current === requestClose) closeRef.current = null;
    };
  }, [closeRef, requestClose]);

  // While exiting the layer steps aside: Escape and outside clicks belong to
  // whatever is underneath, and a new popover may open immediately.
  useEscapeLayer(!closing, requestClose);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (closingRef.current) return;
      const target = event.target as Node | null;
      if (!target) return;
      if (contentRef.current?.contains(target)) return;
      if (anchor && (anchor === target || anchor.contains(target))) return;
      requestClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [anchor, requestClose]);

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
      if ((event.target as HTMLElement).closest('.ms-cmenu')) return;
      const items = Array.from(
        content.querySelectorAll<HTMLElement>(
          '[role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled]), [role="menuitemcheckbox"]:not([disabled])',
        ),
      ).filter(
        (item) =>
          item.closest('.ms-popover') === content && item.closest('.ms-cmenu') === null,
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

  const style: CSSProperties = {
    left: position?.left ?? 0,
    top: position?.top ?? 0,
    visibility: position ? 'visible' : 'hidden',
    width,
    maxWidth: width ? 'calc(100vw - 16px)' : undefined,
    transformOrigin: originFor(position?.side ?? 'bottom', position?.align ?? 'start'),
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
      data-state={closing ? 'closed' : 'open'}
    >
      {children}
    </div>,
    document.body,
  );
}
