import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent as ReactPointerEvent, ReactNode, RefObject } from 'react';
import { Check, ChevronRight, CircleAlert } from 'lucide-react';
import type { RepKind } from '@/domain/types';
import { RepGlyph } from './RepGlyph';
import type { ColorMenuNode } from './colorMenuTree';

const REP_GLYPH_KINDS: ReadonlySet<string> = new Set<RepKind>([
  'cartoon',
  'sticks',
  'spheres',
  'surface',
  'lines',
  'ribbon',
  'labels',
  'dots',
  'mesh',
]);

/** `rep:<kind>` rows in `by rep` get a matching representation glyph in the trailing slot. */
function repGlyphKind(id: string): RepKind | null {
  const match = /^rep:([a-z]+)$/.exec(id);
  return match && REP_GLYPH_KINDS.has(match[1]) ? (match[1] as RepKind) : null;
}

type SubmenuNode = Extract<ColorMenuNode, { type: 'submenu' }>;
type Side = 'left' | 'right';

interface OpenLevel {
  node: SubmenuNode;
  trigger: HTMLElement;
  viaHover: boolean;
  /** Panel depth of this flyout (root menu is 0). */
  depth: number;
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

/** Hover dwell before a parent row opens its flyout (Base UI style). */
const OPEN_DELAY_MS = 100;
/** Grace period before a hover-opened flyout closes once the pointer leaves. */
const CLOSE_DELAY_MS = 140;
/** A hover-opened flyout ignores the pointer for one exit beat. */
const ARM_MS = 160;
/** Movement (px) required after a level change before hover can arm again. */
const MOVE_EPSILON = 2;
const FLYOUT_GAP = 6;
const VIEWPORT_MARGIN = 8;
/** Rows owned by a panel's own level, never those of a flyout nested in it. */
const ROW_SELECTOR = ':scope > .ms-cmenu__level > [role="menuitem"]:not(:disabled)';

function pointInTriangle(p: Point, a: Point, b: Point, c: Point): boolean {
  const d1 = (p.x - b.x) * (a.y - b.y) - (a.x - b.x) * (p.y - b.y);
  const d2 = (p.x - c.x) * (b.y - c.y) - (b.x - c.x) * (p.y - b.y);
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
 * pointer left the parent row and the edge of the flyout facing it. While the
 * pointer travels inside it the flyout must not close.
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

interface FlyoutProps {
  level: OpenLevel;
  containerRef: RefObject<HTMLDivElement | null>;
  sides: Map<number, Side>;
  arming: boolean;
  registerPanel: (depth: number, el: HTMLElement | null) => void;
  children: ReactNode;
}

/**
 * One cascade level, positioned beside the row that opened it. It measures
 * itself before paint so it never flashes at the wrong spot, and opens on the
 * side its parent used: once a level has to flip left, the rest of the chain
 * mirrors with it instead of folding back over the root menu.
 */
function Flyout({ level, containerRef, sides, arming, registerPanel, children }: FlyoutProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{
    left: number;
    top: number;
    side: Side;
    width?: number;
    height?: number;
  } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    registerPanel(level.depth, el);
    return () => registerPanel(level.depth, null);
  }, [registerPanel, level.depth]);

  useLayoutEffect(() => {
    const el = ref.current;
    const container = containerRef.current;
    const trigger = level.trigger;
    if (!el || !container || !trigger) return;
    const place = () => {
      const t = trigger.getBoundingClientRect();
      const c = container.getBoundingClientRect();
      // Horizontally a level belongs to the panel that owns its trigger row (the
      // popover for the root level), not to the row itself: rows are inset by the
      // panel padding, so a flipped level would otherwise land on top of its
      // parent's edge. Vertically it still follows the row that opened it.
      const owner = trigger.closest<HTMLElement>('[data-panel]') ?? container;
      const parentPanel =
        owner === container ? (container.closest<HTMLElement>('.ms-popover') ?? owner) : owner;
      const p = parentPanel.getBoundingClientRect();
      const width = el.offsetWidth;
      const height = el.offsetHeight;
      const toRight = p.right + FLYOUT_GAP;
      const toLeft = p.left - FLYOUT_GAP - width;
      const fitsRight = toRight + width <= window.innerWidth - VIEWPORT_MARGIN;
      const fitsLeft = toLeft >= VIEWPORT_MARGIN;
      const preferLeft = sides.get(level.depth - 1) === 'left';
      let side: Side;
      let left: number;
      let coverWidth: number | undefined;
      let coverHeight: number | undefined;
      let top: number;
      if (preferLeft ? fitsLeft : fitsRight) {
        side = preferLeft ? 'left' : 'right';
        left = preferLeft ? toLeft : toRight;
      } else if (fitsLeft) {
        side = 'left';
        left = toLeft;
      } else if (fitsRight) {
        side = 'right';
        left = toRight;
      } else {
        // Narrow screen where two panels cannot sit side by side: replace the
        // parent visually (same box, one level deeper in the DOM) rather than
        // landing half-on top of it. Escape still returns to the parent level.
        side = preferLeft ? 'left' : 'right';
        coverWidth = Math.min(
          Math.max(width, p.width),
          300,
          window.innerWidth - VIEWPORT_MARGIN * 2,
        );
        left = Math.max(
          VIEWPORT_MARGIN,
          Math.min(p.left, window.innerWidth - VIEWPORT_MARGIN - coverWidth),
        );
      }
      sides.set(level.depth, side);
      const anchorTop = coverWidth !== undefined ? p.top : t.top - 6;
      if (coverWidth !== undefined) {
        // Match (or exceed, within the viewport) the parent's height too so the
        // parent's lower rows never peek out beneath a shorter flyout.
        const minTop = Math.max(VIEWPORT_MARGIN, anchorTop);
        coverHeight = Math.min(
          Math.max(height, p.height),
          Math.max(120, window.innerHeight - VIEWPORT_MARGIN - minTop),
        );
        top = Math.min(
          minTop,
          Math.max(VIEWPORT_MARGIN, window.innerHeight - VIEWPORT_MARGIN - coverHeight),
        );
      } else {
        top = Math.min(
          Math.max(VIEWPORT_MARGIN, anchorTop),
          Math.max(VIEWPORT_MARGIN, window.innerHeight - VIEWPORT_MARGIN - height),
        );
      }
      const nextLeft = left - c.left;
      const nextTop = top - c.top;
      setPos((prev) =>
        prev &&
        prev.left === nextLeft &&
        prev.top === nextTop &&
        prev.side === side &&
        prev.width === coverWidth &&
        prev.height === coverHeight
          ? prev
          : { left: nextLeft, top: nextTop, side, width: coverWidth, height: coverHeight },
      );
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => place()) : null;
    observer?.observe(el);
    if (container !== el) observer?.observe(container);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      observer?.disconnect();
    };
  }, [containerRef, sides, level.trigger, level.node.id, level.depth]);

  return (
    <div
      ref={ref}
      className="ms-cmenu__flyout"
      role="menu"
      aria-label={level.node.title}
      data-panel={level.depth}
      data-side={pos?.side ?? 'right'}
      style={
        pos
          ? {
              left: pos.left,
              top: pos.top,
              ...(pos.width !== undefined ? { width: pos.width } : null),
              ...(pos.height !== undefined ? { height: pos.height } : null),
            }
          : { left: 0, top: 0, visibility: 'hidden' }
      }
    >
      <div className="ms-cmenu__head">
        <span className="ms-cmenu__title">{level.node.title}</span>
      </div>
      <div className="ms-cmenu__level" data-arming={arming ? 'true' : 'false'}>
        {children}
      </div>
    </div>
  );
}

/**
 * PyMOL's C menu as a real cascade: parent levels stay on screen and each
 * submenu opens beside the row that owns it, exactly like PyMOL's nested
 * flyouts. Levels are absolutely positioned inside the popover, so they can
 * extend past the panel while still living in the popover's DOM (outside
 * clicks, Escape and the focus trap keep working).
 *
 * Pointer model borrowed from Base UI: a parent row opens on a 100ms hover
 * dwell (so sweeping across rows never misfires) and a hover-opened flyout is
 * kept alive while the pointer crosses the safe triangle toward it. Levels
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
  const [path, setPath] = useState<OpenLevel[]>([]);
  const [armingDepth, setArmingDepth] = useState<number | null>(null);
  const activeHex = currentColor?.toLowerCase() ?? null;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const panelRefs = useRef(new Map<number, HTMLElement>());
  const [sides] = useState(() => new Map<number, Side>());
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);
  const armTimer = useRef<number | null>(null);
  const pointer = useRef<Point | null>(null);
  const anchor = useRef<Point | null>(null);
  const exitOrigin = useRef<Point | null>(null);
  const focusNewest = useRef(false);

  const registerPanel = useCallback((depth: number, el: HTMLElement | null) => {
    if (el) panelRefs.current.set(depth, el);
    else panelRefs.current.delete(depth);
  }, []);

  useLayoutEffect(() => {
    registerPanel(0, containerRef.current);
    return () => registerPanel(0, null);
  }, [registerPanel]);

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

  const clearTimers = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
    clearArmTimer();
  }, [clearOpenTimer, clearCloseTimer, clearArmTimer]);

  useEffect(() => clearTimers, [clearTimers]);

  const openSubmenu = useCallback(
    (node: SubmenuNode, trigger: HTMLElement, depth: number, viaHover: boolean) => {
      clearTimers();
      anchor.current = pointer.current;
      exitOrigin.current = viaHover ? pointer.current : null;
      focusNewest.current = !viaHover;
      setPath((prev) => [...prev.slice(0, depth), { node, trigger, viaHover, depth: depth + 1 }]);
      if (viaHover) {
        setArmingDepth(depth + 1);
        armTimer.current = window.setTimeout(() => {
          armTimer.current = null;
          setArmingDepth(null);
        }, ARM_MS);
      } else {
        setArmingDepth(null);
      }
    },
    [clearTimers],
  );

  /** Close every level from `index` down; `index <= 0` closes all flyouts. */
  const closeFrom = useCallback(
    (index: number) => {
      clearTimers();
      anchor.current = pointer.current;
      exitOrigin.current = null;
      setArmingDepth(null);
      setPath((prev) => (index <= 0 ? [] : prev.slice(0, index)));
    },
    [clearTimers],
  );

  const closeHoverOpened = useCallback(() => {
    clearTimers();
    anchor.current = pointer.current;
    exitOrigin.current = null;
    setArmingDepth(null);
    setPath((prev) => {
      let keep = prev.length;
      while (keep > 0 && prev[keep - 1].viaHover) keep--;
      return prev.slice(0, keep);
    });
  }, [clearTimers]);

  const scheduleHoverClose = useCallback(() => {
    if (closeTimer.current !== null) return;
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      closeHoverOpened();
    }, CLOSE_DELAY_MS);
  }, [closeHoverOpened]);

  useEffect(() => {
    if (!focusNewest.current) return;
    focusNewest.current = false;
    const panel = panelRefs.current.get(path.length);
    panel?.querySelector<HTMLElement>(ROW_SELECTOR)?.focus();
  }, [path]);

  const focusRow = (panel: HTMLElement | null, key: string) => {
    if (!panel) return;
    // Only the rows of this panel's own level: open flyouts are siblings of the
    // level inside the root panel, so an unscoped query would walk into them.
    const rows = [...panel.querySelectorAll<HTMLElement>(ROW_SELECTOR)];
    if (rows.length === 0) return;
    const index = rows.indexOf(document.activeElement as HTMLElement);
    let next = 0;
    if (key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % rows.length;
    else if (key === 'ArrowUp') next = index <= 0 ? rows.length - 1 : index - 1;
    else if (key === 'End') next = rows.length - 1;
    rows[next]?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const panel = target.closest('[data-panel]') as HTMLElement | null;
    const depth = panel ? Number(panel.dataset.panel) : 0;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp':
      case 'Home':
      case 'End':
        event.preventDefault();
        event.stopPropagation();
        focusRow(panel, event.key);
        return;
      case 'ArrowRight': {
        const row = target.closest('[role="menuitem"]') as HTMLElement | null;
        if (row?.getAttribute('aria-haspopup') !== 'true') return;
        const node = row.dataset.nodeId
          ? findSubmenu(nodes, path, depth, row.dataset.nodeId)
          : undefined;
        event.preventDefault();
        event.stopPropagation();
        if (node) openSubmenu(node, row, depth, false);
        return;
      }
      case 'ArrowLeft':
        if (depth === 0) return;
        event.preventDefault();
        event.stopPropagation();
        {
          const trigger = path[depth - 1]?.trigger;
          closeFrom(depth - 1);
          trigger?.focus();
        }
        return;
      case 'Escape':
        if (path.length === 0) return;
        event.preventDefault();
        event.stopPropagation();
        {
          const trigger = path[path.length - 1]?.trigger;
          closeFrom(path.length - 1);
          trigger?.focus();
        }
        return;
      default:
        return;
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const p: Point = { x: event.clientX, y: event.clientY };
    pointer.current = p;
    if (path.length === 0) return;
    for (const el of panelRefs.current.values()) {
      if (insideRect(p, el.getBoundingClientRect())) {
        clearCloseTimer();
        return;
      }
    }
    const deepest = panelRefs.current.get(path.length);
    if (
      deepest &&
      exitOrigin.current &&
      inSafeTriangle(p, exitOrigin.current, deepest.getBoundingClientRect())
    ) {
      clearCloseTimer();
      return;
    }
    scheduleHoverClose();
  };

  const handlePointerLeave = () => {
    if (path.length > 0) scheduleHoverClose();
  };

  const handleRowPointerMove = (node: ColorMenuNode, depth: number) => (
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    if (event.pointerType !== 'mouse') return;
    const p: Point = { x: event.clientX, y: event.clientY };
    pointer.current = p;
    // A row that merely appears under a resting pointer must never open on its
    // own: hover only arms after the pointer has really moved since the level
    // changed.
    const at = anchor.current;
    if (at && Math.abs(p.x - at.x) < MOVE_EPSILON && Math.abs(p.y - at.y) < MOVE_EPSILON) return;
    if (node.type === 'submenu') {
      if (path[depth]?.node.id === node.id) {
        clearOpenTimer();
        return;
      }
      clearCloseTimer();
      if (openTimer.current !== null) return;
      const trigger = event.currentTarget;
      openTimer.current = window.setTimeout(() => {
        openTimer.current = null;
        openSubmenu(node, trigger, depth, true);
      }, OPEN_DELAY_MS);
      return;
    }
    clearOpenTimer();
    if (path.length > depth) scheduleHoverClose();
  };

  const handleRowPointerLeave = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.pointerType !== 'mouse') return;
    clearOpenTimer();
    const p: Point = { x: event.clientX, y: event.clientY };
    pointer.current = p;
    exitOrigin.current = p;
  };

  const renderRows = (list: ColorMenuNode[], depth: number) => {
    // Levels with no swatch/icon at all drop the lead slot entirely so text
    // lines up with the panel header; mixed levels keep a 16px column so every
    // label in the level shares one left edge.
    const showLead = list.some(
      (n) => n.type !== 'separator' && Boolean(n.swatches?.length || n.hex || n.icon),
    );
    return list.map((node, index) => {
      if (node.type === 'separator') {
        return <div key={`sep:${index}`} className="ms-cmenu__divider" role="separator" />;
      }
      const leadContent = (() => {
        if (node.swatches?.length) {
          return (
            <span className="ms-cmenu__swatches">
              {node.swatches.map((hex, i) => (
                <span key={i} className="ms-cmenu__swatch ms-cmenu__swatch--mini" style={{ background: hex }} />
              ))}
            </span>
          );
        }
        if (node.hex) {
          return <span className="ms-cmenu__swatch" style={{ background: node.hex }} />;
        }
        if (node.icon) {
          const Icon = node.icon;
          return <Icon size={15} strokeWidth={1.75} className="ms-cmenu__icon" />;
        }
        return null;
      })();
      const lead = showLead ? (
        <span className="ms-cmenu__lead" aria-hidden="true">
          {leadContent}
        </span>
      ) : null;
      if (node.type === 'submenu') {
        const open = path[depth]?.node.id === node.id;
        const glyphKind = repGlyphKind(node.id);
        return (
          <button
            key={node.id}
            type="button"
            role="menuitem"
            className={open ? 'ms-cmenu__item ms-cmenu__item--parent is-open' : 'ms-cmenu__item ms-cmenu__item--parent'}
            aria-haspopup="true"
            aria-expanded={open}
            data-node-id={node.id}
            title={node.hint}
            onPointerMove={handleRowPointerMove(node, depth)}
            onPointerLeave={handleRowPointerLeave}
            onClick={(event) => openSubmenu(node, event.currentTarget, depth, false)}
          >
            {lead}
            <span className="ms-cmenu__label">{node.label}</span>
            {glyphKind && node.swatches?.length ? (
              <span className="ms-cmenu__override-dot" title="Color override active" aria-hidden="true" />
            ) : null}
            {glyphKind ? (
              <span className="ms-cmenu__rep-glyph" aria-hidden="true">
                <RepGlyph kind={glyphKind} size={14} />
              </span>
            ) : null}
            <ChevronRight size={14} strokeWidth={1.75} className="ms-cmenu__chevron" aria-hidden="true" />
          </button>
        );
      }
      const active = Boolean(node.hex) && activeHex === node.hex!.toLowerCase() && !colorMixed;
      const isColor = Boolean(node.hex && node.code);
      const cutoff = node.hint && node.hint.length <= 12 && node.hint.endsWith('Å') ? node.hint : null;
      const tooltip = node.hint && node.hint !== node.label ? `${node.label} — ${node.hint}` : node.label;
      return (
        <button
          key={node.id}
          type="button"
          role="menuitem"
          className={active ? 'ms-cmenu__item is-active' : 'ms-cmenu__item'}
          disabled={node.disabled}
          aria-label={isColor ? `Color ${node.label}` : node.label}
          aria-pressed={isColor ? active : undefined}
          title={tooltip}
          data-node-id={node.id}
          data-color={node.code ? node.label.toLowerCase().replace(/\s+/g, '_') : undefined}
          onPointerMove={handleRowPointerMove(node, depth)}
          onPointerLeave={handleRowPointerLeave}
          onClick={() => {
            clearTimers();
            node.run();
            onDone();
          }}
        >
          {lead}
          {node.code ? <span className="ms-cmenu__code">{node.code}</span> : null}
          <span className="ms-cmenu__label">{node.label}</span>
          {cutoff ? <span className="ms-cmenu__cutoff" aria-hidden="true">{cutoff}</span> : null}
          {active ? (
            <span className="ms-cmenu__check" aria-hidden="true">
              <Check size={14} strokeWidth={1.75} />
            </span>
          ) : null}
        </button>
      );
    });
  };

  return (
    <div
      ref={containerRef}
      className={heading ? 'ms-cmenu' : 'ms-cmenu ms-cmenu--bare'}
      data-panel="0"
      onKeyDown={onKeyDown}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
    >
      {heading ? (
        <div className="ms-cmenu__head">
          <span className="ms-cmenu__title">{heading}</span>
          {colorMixed ? (
            <span className="ms-cmenu__mixed" title="Selection spans multiple colors">
              <span className="ms-cmenu__mixed-ring" /> Mixed
            </span>
          ) : null}
        </div>
      ) : null}
      <div className="ms-cmenu__level">{renderRows(nodes, 0)}</div>
      {path.map((level, index) => (
        <Flyout
          key={level.node.id}
          level={level}
          containerRef={containerRef}
          sides={sides}
          arming={armingDepth === index + 1}
          registerPanel={registerPanel}
        >
          {renderRows(level.node.children, index + 1)}
        </Flyout>
      ))}
      {feedback ? (
        <p className="ms-error-text ms-cmenu__feedback" role="alert">
          <CircleAlert size={14} strokeWidth={1.75} /> {feedback}
        </p>
      ) : null}
    </div>
  );
}

/** Resolve the submenu behind a row id inside the level at `depth`. */
function findSubmenu(
  nodes: ColorMenuNode[],
  path: OpenLevel[],
  depth: number,
  id: string,
): SubmenuNode | undefined {
  const list = depth === 0 ? nodes : path[depth - 1]?.node.children;
  return list?.find((n): n is SubmenuNode => n.type === 'submenu' && n.id === id);
}
