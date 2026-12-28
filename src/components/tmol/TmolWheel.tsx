import { useCallback, useEffect, useRef, useState, type CSSProperties, type JSX } from 'react';
import { createPortal } from 'react-dom';
import type { LucideIcon } from 'lucide-react';
import { useEscapeLayer } from '@/app/escapeStack';
import './TmolWheel.css';

export type TmolWheelActionId = 'score' | 'repack' | 'minimize' | 'mutate';

export interface TmolWheelAction {
  id: TmolWheelActionId;
  label: string; // short sentence-case label, e.g. "Score"
  icon: LucideIcon; // lucide-react icon component
  disabled?: boolean;
  /** What picking this wedge will submit, shown while it is hovered or focused. */
  detail?: string;
}

export interface TmolWheelProps {
  open: boolean;
  x: number; // anchor in client (viewport) coordinates
  y: number;
  caption: string; // centre button text, e.g. "ASP 25 · B"
  subcaption?: string; // e.g. "v2"
  actions: TmolWheelAction[]; // rendered as wedges in order, starting at the top, clockwise
  onPick: (id: TmolWheelActionId) => void;
  onClose: () => void;
}

/** Nominal diameter. The component clamps it per viewport and passes the result
 *  down as --ms-tmol-wheel-size, so the CSS never hard-codes a second number. */
const WHEEL_SIZE = 240;
/** Floor for viewports smaller than the wheel; below it the wedges stop being
 *  clickable, so we keep a usable disc rather than a vanishing one. */
const MIN_WHEEL_SIZE = 96;
/** Keeps the disc (and its hairline ring) off the viewport edge. */
const VIEWPORT_MARGIN = 8;
/** Distance between the disc and the parameter preview below or above it. */
const PREVIEW_GAP = 6;
/** Room the preview may take; it flips above the disc when there is none below. */
const PREVIEW_HEIGHT = 56;
/** Exit transition budget; must match --ms-dur in TmolWheel.css. */
const EXIT_MS = 160;

type WheelPhase = 'entering' | 'open' | 'closing';

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * Centre the disc on the anchor, then keep it inside the viewport. When the
 * viewport is smaller than the disc it shrinks instead of overflowing, so the
 * wheel can never leave the viewport.
 */
function placeWheel(x: number, y: number): { left: number; top: number; size: number } {
  const viewportWidth = window.innerWidth || WHEEL_SIZE + VIEWPORT_MARGIN * 2;
  const viewportHeight = window.innerHeight || WHEEL_SIZE + VIEWPORT_MARGIN * 2;
  const size = Math.max(
    MIN_WHEEL_SIZE,
    Math.min(WHEEL_SIZE, viewportWidth - VIEWPORT_MARGIN * 2, viewportHeight - VIEWPORT_MARGIN * 2),
  );
  const left = clamp(x - size / 2, VIEWPORT_MARGIN, viewportWidth - size - VIEWPORT_MARGIN);
  const top = clamp(y - size / 2, VIEWPORT_MARGIN, viewportHeight - size - VIEWPORT_MARGIN);
  return { left: Math.round(left), top: Math.round(top), size: Math.round(size) };
}

/**
 * Radial menu over a residue: four wedge buttons around a caption that closes
 * it. Rendered into <body> with `position: fixed`, because the anchor is given
 * in client coordinates and the viewport shell is a containing block for fixed
 * descendants.
 *
 * The component only renders while `open` is true; `open` stays owned by the
 * parent. Dismissals (Escape, an outside pointerdown, a resize, the centre
 * button) play a short exit transition first and then call `onClose`. A wedge
 * click only calls `onPick` — the parent decides whether a pick closes the
 * wheel.
 */
export function TmolWheel({
  open,
  x,
  y,
  caption,
  subcaption,
  actions,
  onPick,
  onClose,
}: TmolWheelProps): JSX.Element | null {
  const rootRef = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<WheelPhase>('entering');
  const [previewId, setPreviewId] = useState<TmolWheelActionId | null>(null);
  const closingRef = useRef(false);
  const closeTimer = useRef<number | null>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const hadFocus = useRef(false);
  const restoreFocus = useRef(true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const openRef = useRef(open);
  openRef.current = open;

  const clearCloseTimer = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const finishClose = useCallback(() => {
    clearCloseTimer();
    closingRef.current = false;
    // The parent may already have closed the wheel (a pick, a new selection).
    if (openRef.current) onCloseRef.current();
  }, [clearCloseTimer]);

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    setPhase('closing');
    if (prefersReducedMotion()) {
      finishClose();
      return;
    }
    closeTimer.current = window.setTimeout(finishClose, EXIT_MS);
  }, [finishClose]);

  const cancelClose = useCallback(() => {
    clearCloseTimer();
    closingRef.current = false;
    setPhase('open');
  }, [clearCloseTimer]);

  useEffect(() => clearCloseTimer, [clearCloseTimer]);

  // A new open request starts clean; a new anchor interrupts a pending exit.
  useEffect(() => {
    if (!open) return;
    clearCloseTimer();
    closingRef.current = false;
    setPhase('entering');
    setPreviewId(null);
  }, [open, clearCloseTimer]);

  useEffect(() => {
    if (!open || !closingRef.current) return;
    cancelClose();
  }, [open, x, y, cancelClose]);

  // Flip to `open` two frames later so the enter transition can run.
  useEffect(() => {
    if (!open || phase !== 'entering') return undefined;
    if (typeof window.requestAnimationFrame !== 'function') {
      setPhase('open');
      return undefined;
    }
    let second = 0;
    const first = window.requestAnimationFrame(() => {
      second = window.requestAnimationFrame(() => setPhase('open'));
    });
    return () => {
      window.cancelAnimationFrame(first);
      window.cancelAnimationFrame(second);
    };
  }, [open, phase]);

  useEscapeLayer(open && phase !== 'closing', requestClose);

  // Standalone Escape for hosts that never installed the layered stack. When the
  // stack is installed it has already routed the key (and called
  // preventDefault), so this listener steps aside and layering is preserved.
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      requestClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, requestClose]);

  // Outside dismissal. Capture phase, and no preventDefault: the click belongs
  // to whatever is underneath.
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (closingRef.current) return;
      const root = rootRef.current;
      const target = event.target;
      if (root && target instanceof Node && root.contains(target)) return;
      // Focus is moving to whatever was clicked; do not pull it back.
      restoreFocus.current = false;
      requestClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open, requestClose]);

  useEffect(() => {
    if (!open) return undefined;
    const onResize = () => requestClose();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [open, requestClose]);

  // Focus entry on open, and focus hand-back on close — only when the wheel
  // held focus and the page did not move it somewhere else meanwhile.
  useEffect(() => {
    if (!open) return undefined;
    const root = rootRef.current;
    previousFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    restoreFocus.current = true;
    hadFocus.current = false;
    root
      ?.querySelector<HTMLButtonElement>('.ms-tmol-wheel__wedge:not(:disabled)')
      ?.focus({ preventScroll: true });
    return () => {
      const previous = previousFocus.current;
      const active = document.activeElement;
      const dropped = active === null || active === document.body;
      if (!previous || !previous.isConnected || !hadFocus.current) return;
      if (!restoreFocus.current || !dropped) return;
      previous.focus({ preventScroll: true });
    };
  }, [open]);

  const handlePick = (action: TmolWheelAction) => {
    if (action.disabled || closingRef.current) return;
    onPickRef.current(action.id);
  };

  if (!open) return null;

  const { left, top, size } = placeWheel(x, y);
  const style = { left, top, '--ms-tmol-wheel-size': `${size}px` } as CSSProperties;
  // The preview is a sibling of the disc, never inside a wedge or the centre
  // button, so it can never change what either of them reads as.
  const preview = actions.find((action) => action.id === previewId)?.detail ?? null;
  const viewportHeight = window.innerHeight || size + VIEWPORT_MARGIN * 2;
  const roomBelow = top + size + PREVIEW_GAP + PREVIEW_HEIGHT <= viewportHeight;
  const previewStyle: CSSProperties = {
    left,
    top: roomBelow
      ? top + size + PREVIEW_GAP
      : Math.max(VIEWPORT_MARGIN, top - PREVIEW_GAP - PREVIEW_HEIGHT),
    width: size,
  };

  return createPortal(
    <>
    <div
      ref={rootRef}
      className="ms-tmol-wheel"
      data-state={phase}
      data-testid="tmol-wheel"
      role="group"
      aria-label="Residue actions"
      style={style}
      onFocus={() => {
        hadFocus.current = true;
      }}
    >
      {actions.map((action, index) => {
        const Icon = action.icon;
        return (
          <button
            key={action.id}
            type="button"
            className="ms-tmol-wheel__wedge"
            style={{ '--ms-tmol-wheel-index': index } as CSSProperties}
            disabled={action.disabled}
            title={action.disabled ? 'Not available here' : undefined}
            onClick={() => handlePick(action)}
            onPointerEnter={() => setPreviewId(action.id)}
            onPointerLeave={() =>
              setPreviewId((current) => (current === action.id ? null : current))
            }
            onFocus={() => {
              hadFocus.current = true;
              setPreviewId(action.id);
            }}
            onBlur={() => setPreviewId((current) => (current === action.id ? null : current))}
          >
            <span className="ms-tmol-wheel__body">
              <Icon size={16} className="ms-tmol-wheel__icon" aria-hidden="true" />
              <span className="ms-tmol-wheel__label">{action.label}</span>
            </span>
          </button>
        );
      })}
      <span className="ms-tmol-wheel__spokes" aria-hidden="true" />
      <button
        type="button"
        className="ms-tmol-wheel__core"
        title="Close"
        onClick={requestClose}
      >
        <span className="ms-tmol-wheel__caption">{caption}</span>
        {subcaption ? <span className="ms-tmol-wheel__subcaption">{subcaption}</span> : null}
      </button>
    </div>
    {preview ? (
      <p
        className="ms-tmol-wheel__preview"
        role="status"
        data-testid="tmol-wheel-preview"
        style={previewStyle}
      >
        {preview}
      </p>
    ) : null}
    </>,
    document.body,
  );
}
