import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Camera,
  Copy,
  Crosshair,
  Expand,
  EyeOff,
  Link2,
  MousePointer,
  Palette,
  PaintBucket,
  RotateCcw,
  Ruler,
  Spline,
  Tag,
  Waypoints,
  ZoomIn,
  type LucideIcon,
} from 'lucide-react';
import { studioApi } from '@/stores/studioStore';
import { safeCall } from '@/app/actions';
import { classNames } from '@/app/format';
import { useEscapeLayer } from '@/app/escapeStack';
import { trapTabKey } from '@/components/common/focus';
import { TmolWheel, useTmolWheel } from '@/components/tmol/useTmolWheel';
import type { ContextMenuState } from '@/domain/types';

const ACTION_ICONS: Record<string, LucideIcon> = {
  zoom: ZoomIn,
  'select-residue': MousePointer,
  'select-chain': Link2,
  'select-pocket': Crosshair,
  'show-sticks': Spline,
  'show-sidechain-sticks': Spline,
  hide: EyeOff,
  interactions: Waypoints,
  'measure-from': Ruler,
  'copy-selection': Copy,
  'color-residue': Palette,
  'label-residue': Tag,
  'reset-camera': RotateCcw,
  'fit-all': Expand,
  'bg-white': PaintBucket,
  'capture-png': Camera,
};

interface SceneContextMenuProps {
  menu: ContextMenuState;
}

/**
 * 3D right-click menu. ContextMenuState.x / y are CSS pixels relative to the
 * #molstudio-viewport container (same convention as SnapInfo).
 *
 * While the TMol panel is the pinned tool, a right-click on a residue opens the
 * TMol radial wheel instead; the wheel owns its own dismissal and reports a
 * pick, so the standard menu body is not mounted at all in that case.
 */
export function SceneContextMenu({ menu }: SceneContextMenuProps) {
  const wheel = useTmolWheel(menu);
  if (wheel) return <TmolWheel {...wheel} />;
  return <ContextMenuBody menu={menu} />;
}

function ContextMenuBody({ menu }: SceneContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{
    left: number;
    top: number;
    origin: string;
  } | null>(null);

  const close = () => studioApi.closeContextMenu();
  useEscapeLayer(true, close);

  useLayoutEffect(() => {
    const container = document.getElementById('molstudio-viewport');
    const containerRect = container?.getBoundingClientRect();
    const menuEl = ref.current;
    const width = menuEl?.offsetWidth ?? 248;
    const height = menuEl?.offsetHeight ?? 280;
    const originLeft = (containerRect?.left ?? 0) + menu.x;
    const originTop = (containerRect?.top ?? 0) + menu.y;
    const left = Math.max(8, Math.min(originLeft, window.innerWidth - width - 8));
    const top = Math.max(8, Math.min(originTop, window.innerHeight - height - 8));
    const originX = left < originLeft ? 'right' : 'left';
    const originY = top < originTop ? 'bottom' : 'top';
    setPosition({ left, top, origin: `${originX} ${originY}` });
  }, [menu]);

  useEffect(() => {
    const focusFirst = () => {
      const root = ref.current;
      if (!root) return;
      const first = root.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
      first?.focus();
    };
    const frame = window.requestAnimationFrame(focusFirst);
    return () => window.cancelAnimationFrame(frame);
  }, [menu.x, menu.y, menu.title]);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const root = ref.current;
      if (root && event.target instanceof Node && !root.contains(event.target)) {
        studioApi.closeContextMenu();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown, true);
    return () => document.removeEventListener('pointerdown', handlePointerDown, true);
  }, []);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (ref.current && trapTabKey(ref.current, event)) return;
    const items = Array.from(
      ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
    );
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (event.key === 'ArrowDown') next = index < 0 ? 0 : (index + 1) % items.length;
    else if (event.key === 'ArrowUp') next = index <= 0 ? items.length - 1 : index - 1;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = items.length - 1;
    if (next >= 0) {
      event.preventDefault();
      items[next].focus();
    }
  };

  const handleAction = (actionId: string, disabled?: boolean) => {
    if (disabled) return;
    void safeCall(() => studioApi.runContextAction(actionId), 'Context action');
  };

  return createPortal(
    <div
      ref={ref}
      className="ms-context-menu"
      role="menu"
      aria-label={menu.title}
      data-testid="context-menu"
      style={{
        left: position?.left ?? 0,
        top: position?.top ?? 0,
        visibility: position ? 'visible' : 'hidden',
        ['--ms-menu-origin' as string]: position?.origin ?? 'top left',
      } as React.CSSProperties}
      onKeyDown={handleKeyDown}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div className="ms-context-menu__header">
        <span className="ms-context-menu__title">{menu.title}</span>
        {menu.hitKind === 'blank' ? null : (
          <span className="ms-context-menu__hit" data-hit={menu.hitKind}>
            {menu.hitKind}
          </span>
        )}
      </div>
      <div className="ms-context-menu__items ms-menu">
        {menu.actions.map((action) => {
          if (action.divider) {
            return <hr key={action.id} className="ms-menu__divider" role="separator" />;
          }
          const Icon = ACTION_ICONS[action.id];
          return (
            <button
              key={action.id}
              type="button"
              role="menuitem"
              className={classNames('ms-menu__item', action.danger && 'ms-menu__item--danger')}
              disabled={action.disabled}
              title={action.disabled ? 'Not available here' : undefined}
              onClick={() => handleAction(action.id, action.disabled)}
            >
              <span className="ms-menu__icon" aria-hidden="true">
                {Icon ? <Icon size={15} /> : null}
              </span>
              <span className="ms-menu__label">{action.label}</span>
              {action.shortcut ? <kbd className="ms-kbd ms-menu__kbd">{action.shortcut}</kbd> : null}
            </button>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}
