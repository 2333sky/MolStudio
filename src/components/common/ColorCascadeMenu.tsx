import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { Check, ChevronLeft, ChevronRight, CircleAlert } from 'lucide-react';
import type { ColorMenuNode } from './colorMenuTree';

function isLightColor(hex: string): boolean {
  const v = hex.replace('#', '');
  if (v.length !== 6) return false;
  const r = parseInt(v.slice(0, 2), 16);
  const g = parseInt(v.slice(2, 4), 16);
  const b = parseInt(v.slice(4, 6), 16);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 150;
}

type SubmenuNode = Extract<ColorMenuNode, { type: 'submenu' }>;

interface Level {
  title: string;
  nodes: ColorMenuNode[];
}

interface Point {
  x: number;
  y: number;
}

interface ColorCascadeMenuProps {
  nodes: ColorMenuNode[];
  heading: string;
  currentColor: string | null;
  colorMixed?: boolean;
  feedback?: string | null;
  onDone: () => void;
}

/** Hover dwell before a parent row opens its submenu (Base UI style). */
const OPEN_DELAY_MS = 100;
/** Grace period before a hover-opened level closes once the pointer leaves it. */
const CLOSE_DELAY_MS = 140;
/** A hover-opened level ignores the pointer for one exit beat. */
const ARM_MS = 160;
/** Movement (px) required after a level change before hover can arm again. */
const MOVE_EPSILON = 2;

function pointInTriangle(p: Point, a: Point, b: Point, c: Point): boolean {
  const d1 = (p.x - b.x) * (a.y - b.y) - (a.x - b.x) * (p.y - b.y);
  const d2 = (p.x - c.x) * (b.y - c.y) - (b.x - c.x) * (p.y - c.y);
  const d3 = (p.x - a.x) * (c.y - a.y) - (c.x - a.x) * (p.y - a.y);
  const hasNegative = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPositive = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNegative && hasPositive);
}

function insideRect(p: Point, rect: DOMRect): boolean {
  return p.x >= rect.left && p.x <= rect.right && p.y >= rect.top && p.y <= rect.bottom;
}

/**
 * Safe triangle (pure geometry, px): the wedge between the point where the
 * pointer left the parent row and the edge of the submenu facing it. While the
 * pointer travels inside it the submenu must not close.
 */
function inSafeTriangle(p: Point, origin: Point, rect: DOMRect): boolean {
  const a: Point =
    origin.x < rect.left
      ? { x: rect.left, y: rect.top }
      : origin.x > rect.right
        ? { x: rect.right, y: rect.top }
        : origin.y < rect.top
          ? { x: rect.left, y: rect.top }
          : { x: rect.left, y: rect.bottom };
  const b: Point =
    origin.x < rect.left
      ? { x: rect.left, y: rect.bottom }
      : origin.x > rect.right
        ? { x: rect.right, y: rect.bottom }
        : origin.y < rect.top
          ? { x: rect.right, y: rect.top }
          : { x: rect.right, y: rect.bottom };
  return pointInTriangle(p, origin, a, b);
}

/**
 * Drill-down cascade renderer for the PyMOL C menu. Each submenu opens its own
 * level with a breadcrumb back control, mirroring PyMOL's nested flyouts while
 * staying usable inside a fixed-width popover on any viewport.
 *
 * Pointer model borrowed from Base UI: a parent row opens on a 100ms hover
 * dwell (so sweeping across rows never misfires) and a hover-opened level is
 * kept alive while the pointer crosses the safe triangle toward it. Rows
 * opened by click or keyboard are never closed by the pointer.
 */
export function ColorCascadeMenu({
  nodes,
  heading,
  currentColor,
  colorMixed = false,
  feedback,
  onDone,
}: ColorCascadeMenuProps) {
  const [stack, setStack] = useState<Level[]>([{ title: heading, nodes }]);
  const [arming, setArming] = useState(false);
  const level = stack[stack.length - 1];
  const depth = stack.length - 1;
  const activeHex = currentColor?.toLowerCase() ?? null;

  const rootRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const levelRef = useRef<HTMLDivElement>(null);
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);
  const armTimer = useRef<number | null>(null);
  const hoverOpened = useRef(false);
  const pointer = useRef<Point | null>(null);
  const levelAnchor = useRef<Point | null>(null);
  const exitOrigin = useRef<Point | null>(null);

  const clearOpenTimer = useCallback(() => {
    if (openTimer.current !== null) {
      window.clearTimeout(openTimer.current);
      openTimer.current = null;
    }
  }, []);

  const clearCloseTimer = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const clearArmTimer = useCallback(() => {
    if (armTimer.current !== null) {
      window.clearTimeout(armTimer.current);
      armTimer.current = null;
    }
  }, []);

  useEffect(
    () => () => {
      clearOpenTimer();
      clearCloseTimer();
      clearArmTimer();
    },
    [clearOpenTimer, clearCloseTimer, clearArmTimer],
  );

  const openLevel = useCallback(
    (node: SubmenuNode, viaHover: boolean) => {
      clearOpenTimer();
      clearCloseTimer();
      clearArmTimer();
      levelAnchor.current = pointer.current;
      exitOrigin.current = pointer.current;
      hoverOpened.current = viaHover;
      setStack((s) => [...s, { title: node.title, nodes: node.children }]);
      if (viaHover) {
        setArming(true);
        armTimer.current = window.setTimeout(() => {
          armTimer.current = null;
          setArming(false);
        }, ARM_MS);
      } else {
        setArming(false);
      }
    },
    [clearOpenTimer, clearCloseTimer, clearArmTimer],
  );

  const closeLevel = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
    clearArmTimer();
    levelAnchor.current = pointer.current;
    exitOrigin.current = null;
    hoverOpened.current = false;
    setArming(false);
    setStack((s) => (s.length > 1 ? s.slice(0, -1) : s));
  }, [clearOpenTimer, clearCloseTimer, clearArmTimer]);

  const scheduleClose = useCallback(() => {
    if (closeTimer.current !== null) return;
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      if (hoverOpened.current) closeLevel();
    }, CLOSE_DELAY_MS);
  }, [closeLevel]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (depth > 0) closeLevel();
      else onDone();
    } else if (event.key === 'Backspace' || event.key === 'ArrowLeft') {
      if (depth > 0) {
        event.preventDefault();
        closeLevel();
      }
    }
  };

  const handleRootPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const p: Point = { x: event.clientX, y: event.clientY };
    pointer.current = p;
    if (!hoverOpened.current) return;
    const levelEl = levelRef.current;
    const headEl = headRef.current;
    if (!levelEl || !headEl) return;
    const levelRect = levelEl.getBoundingClientRect();
    if (insideRect(p, levelRect) || insideRect(p, headEl.getBoundingClientRect())) {
      clearCloseTimer();
      return;
    }
    if (exitOrigin.current && inSafeTriangle(p, exitOrigin.current, levelRect)) {
      clearCloseTimer();
      return;
    }
    scheduleClose();
  };

  const handleRootPointerLeave = () => {
    if (hoverOpened.current) scheduleClose();
  };

  const handleParentPointerMove = (node: SubmenuNode) => (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.pointerType !== 'mouse') return;
    const p: Point = { x: event.clientX, y: event.clientY };
    pointer.current = p;
    // A row that merely appears under a resting pointer must never open on its
    // own: hover only arms after the pointer has really moved since the level
    // changed.
    const anchor = levelAnchor.current;
    if (anchor && Math.abs(p.x - anchor.x) < MOVE_EPSILON && Math.abs(p.y - anchor.y) < MOVE_EPSILON) {
      return;
    }
    if (openTimer.current !== null) return;
    openTimer.current = window.setTimeout(() => {
      openTimer.current = null;
      openLevel(node, true);
    }, OPEN_DELAY_MS);
  };

  const handleParentPointerLeave = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.pointerType !== 'mouse') return;
    clearOpenTimer();
    const p: Point = { x: event.clientX, y: event.clientY };
    pointer.current = p;
    exitOrigin.current = p;
  };

  const body = useMemo(
    () =>
      level.nodes.map((node, index) => {
        if (node.type === 'separator') {
          return <div key={`sep:${index}`} className="ms-cmenu__divider" role="separator" />;
        }
        if (node.type === 'submenu') {
          return (
            <button
              key={node.id}
              type="button"
              role="menuitem"
              className="ms-cmenu__item ms-cmenu__item--parent"
              aria-haspopup="true"
              title={node.hint}
              onPointerMove={handleParentPointerMove(node)}
              onPointerLeave={handleParentPointerLeave}
              onClick={() => openLevel(node, false)}
            >
              {node.hex ? (
                <span className="ms-cmenu__swatch" style={{ background: node.hex }} aria-hidden="true" />
              ) : (
                <span className="ms-cmenu__swatch ms-cmenu__swatch--empty" aria-hidden="true" />
              )}
              <span className="ms-cmenu__label">{node.label}</span>
              <ChevronRight size={16} className="ms-cmenu__chevron" aria-hidden="true" />
            </button>
          );
        }
        const active = Boolean(node.hex) && activeHex === node.hex!.toLowerCase() && !colorMixed;
        const isColor = Boolean(node.hex && node.code);
        return (
          <button
            key={node.id}
            type="button"
            role="menuitem"
            className={active ? 'ms-cmenu__item is-active' : 'ms-cmenu__item'}
            disabled={node.disabled}
            aria-label={isColor ? `Color ${node.label}` : node.label}
            aria-pressed={isColor ? active : undefined}
            title={node.hint}
            data-color={node.code ? node.label.toLowerCase().replace(/\s+/g, '_') : undefined}
            onClick={() => {
              clearOpenTimer();
              clearCloseTimer();
              hoverOpened.current = false;
              node.run();
              onDone();
            }}
          >
            {node.hex ? (
              <span className="ms-cmenu__swatch" style={{ background: node.hex }} aria-hidden="true">
                {active ? (
                  <Check
                    size={11}
                    strokeWidth={3}
                    style={{ color: isLightColor(node.hex) ? 'var(--ms-text-1)' : 'var(--ms-text-inverse)' }}
                  />
                ) : null}
              </span>
            ) : (
              <span className="ms-cmenu__swatch ms-cmenu__swatch--empty" aria-hidden="true" />
            )}
            {node.code ? <span className="ms-cmenu__code">{node.code}</span> : null}
            <span className="ms-cmenu__label">{node.label}</span>
          </button>
        );
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [level, activeHex, colorMixed, onDone, openLevel, clearOpenTimer, clearCloseTimer],
  );

  return (
    <div
      ref={rootRef}
      className="ms-cmenu"
      role="menu"
      aria-label={heading}
      onKeyDown={onKeyDown}
      onPointerMove={handleRootPointerMove}
      onPointerLeave={handleRootPointerLeave}
    >
      <div className="ms-cmenu__head" ref={headRef}>
        {depth > 0 ? (
          <button
            type="button"
            className="ms-cmenu__back"
            aria-label="Back to previous menu"
            title="Back"
            onClick={closeLevel}
          >
            <ChevronLeft size={16} />
          </button>
        ) : null}
        <span className="ms-cmenu__title">{level.title}</span>
        {depth === 0 && colorMixed ? (
          <span className="ms-cmenu__mixed" title="Selection spans multiple colors">
            <span className="ms-cmenu__mixed-ring" /> Mixed
          </span>
        ) : null}
      </div>
      <div className="ms-cmenu__level" key={depth} ref={levelRef} data-arming={arming ? 'true' : 'false'}>
        {body}
      </div>
      {feedback ? (
        <p className="ms-error-text ms-cmenu__feedback" role="alert">
          <CircleAlert size={16} /> {feedback}
        </p>
      ) : null}
    </div>
  );
}
