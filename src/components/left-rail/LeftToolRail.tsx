import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { studioApi, useStudio } from '@/stores/studioStore';
import {
  RAIL_TOOLS,
  TOOL_OVERLAY_KIND,
  PICK_GRANULARITY_ICON,
  PICK_GRANULARITY_LABEL,
  availabilityLabel,
  type ToolMeta,
} from '@/app/toolCatalog';
import { runCommandFromUi } from '@/app/commands';
import { useRailExtensionGroups, type RailExtension } from '@/app/railExtensions';
import type { ToolId } from '@/domain/types';
import { classNames } from '@/app/format';
import './LeftToolRail.css';

interface TooltipState {
  title: string;
  detail: string;
  meta: string | null;
  left: number;
  top: number;
  instant: boolean;
}

/** Tooltips that follow another one within this window appear without delay. */
const TOOLTIP_CHAIN_MS = 400;

const RAIL_GROUPS: Array<{ name: string; tools: ToolMeta[] }> = [];
for (const tool of RAIL_TOOLS) {
  const name = tool.railGroup ?? 'tools';
  const last = RAIL_GROUPS[RAIL_GROUPS.length - 1];
  if (last && last.name === name) last.tools.push(tool);
  else RAIL_GROUPS.push({ name, tools: [tool] });
}

export function LeftToolRail() {
  const activeTool = useStudio((state) => state.activeTool);
  const toolPanel = useStudio((state) => state.toolPanel);
  const overlays = useStudio((state) => state.overlays);
  const sequenceVisible = useStudio((state) => state.sequenceVisible);
  const measurePicks = useStudio((state) => state.measurePicks);
  const pickGranularity = useStudio((state) => state.pickGranularity);
  const extensionGroups = useRailExtensionGroups();

  const [tooltip, setTooltip] = useState<TooltipState | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const tooltipTimer = useRef<number | null>(null);
  const lastShownAt = useRef(0);
  // Touch taps must not leave a hover/focus tooltip behind: only click pins the panel.
  const suppressFocusTooltip = useRef(false);

  const showTooltipAt = (
    element: HTMLButtonElement,
    title: string,
    detail: string,
    meta: string | null,
  ) => {
    // A pinned panel occupies the space beside the rail, so tooltips stay
    // hidden while one is open and only appear when nothing overlaps them.
    if (toolPanel !== null) return;
    if (tooltipTimer.current) window.clearTimeout(tooltipTimer.current);
    const rect = element.getBoundingClientRect();
    const instant = performance.now() - lastShownAt.current < TOOLTIP_CHAIN_MS;
    lastShownAt.current = performance.now();
    setTooltip({ title, detail, meta, left: rect.right + 8, top: rect.top + rect.height / 2, instant });
  };

  const showTooltip = (tool: ToolMeta, element: HTMLButtonElement) => {
    showTooltipAt(
      element,
      tool.id === 'pick'
        ? `${tool.label} · ${PICK_GRANULARITY_LABEL[pickGranularity]}`
        : tool.label,
      tool.hint,
      tool.availability !== 'available' ? availabilityLabel(tool) : null,
    );
  };

  const showExtensionTooltip = (extension: RailExtension, element: HTMLButtonElement) => {
    showTooltipAt(element, extension.label, extension.hint, extension.badge ?? null);
  };

  useEffect(() => {
    if (toolPanel === null) return;
    if (tooltipTimer.current) window.clearTimeout(tooltipTimer.current);
    setTooltip(null);
  }, [toolPanel]);

  useLayoutEffect(() => {
    const el = tooltipRef.current;
    if (!tooltip || !el) return;
    const { offsetWidth: w, offsetHeight: h } = el;
    const half = h / 2;
    const top = Math.min(Math.max(tooltip.top, 8 + half), Math.max(8 + half, window.innerHeight - 8 - half));
    const left = Math.min(tooltip.left, Math.max(8, window.innerWidth - 8 - w));
    el.style.top = `${Math.round(top)}px`;
    el.style.left = `${Math.round(left)}px`;
  }, [tooltip]);

  const hideTooltip = (immediate = false) => {
    if (tooltipTimer.current) window.clearTimeout(tooltipTimer.current);
    if (immediate) {
      setTooltip(null);
      return;
    }
    tooltipTimer.current = window.setTimeout(() => setTooltip(null), 60);
  };

  const handlePointerEnter = (event: ReactPointerEvent<HTMLButtonElement>, tool: ToolMeta) => {
    if (event.pointerType === 'touch') return;
    showTooltip(tool, event.currentTarget);
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    suppressFocusTooltip.current = event.pointerType === 'touch';
  };

  const handleClick = (tool: ToolMeta) => {
    if (suppressFocusTooltip.current) hideTooltip(true);
    suppressFocusTooltip.current = false;
    if (tool.action === 'sequence') {
      studioApi.setSequenceVisible(!sequenceVisible);
      return;
    }

    if (tool.action === 'tool') {
      const active = activeTool === tool.id;
      if (active) {
        // Pick mode outlives its pinned builder panel when an outside click
        // dismisses the panel (§4.2). Clicking Pick again reopens the closed
        // panel; only a second click exits Pick mode.
        if (tool.id === 'pick' && toolPanel !== 'pick') {
          studioApi.openToolPanel('pick');
          return;
        }
        if (tool.id === 'measure' && measurePicks.length > 0) studioApi.cancelMeasure();
        studioApi.setActiveTool(null);
        if (toolPanel === tool.id) studioApi.openToolPanel(null);
        return;
      }
      if (activeTool === 'measure' && measurePicks.length > 0) studioApi.cancelMeasure();
      if (activeTool === 'pick' && toolPanel === 'pick') studioApi.openToolPanel(null);
      studioApi.setActiveTool(tool.toolId ?? null);
      if (tool.id === 'pick') studioApi.openToolPanel('pick');
      else if (toolPanel && toolPanel !== tool.id) studioApi.openToolPanel(null);
      return;
    }

    const open = toolPanel === tool.id;
    if (open) {
      studioApi.openToolPanel(null);
      return;
    }
    if (activeTool === 'measure') {
      if (measurePicks.length > 0) studioApi.cancelMeasure();
      studioApi.setActiveTool(null);
    } else if (activeTool === 'pick') {
      studioApi.setActiveTool(null);
    }
    studioApi.openToolPanel(tool.toolId ?? null);
  };

  const handleExtensionClick = (extension: RailExtension) => {
    if (suppressFocusTooltip.current) hideTooltip(true);
    suppressFocusTooltip.current = false;
    if (toolPanel === extension.id) {
      studioApi.openToolPanel(null);
      return;
    }
    if (!extension.panel) {
      if (extension.command) void runCommandFromUi(extension.command, 'gui');
      return;
    }
    if (activeTool === 'measure' && measurePicks.length > 0) studioApi.cancelMeasure();
    if (activeTool === 'measure' || activeTool === 'pick') studioApi.setActiveTool(null);
    studioApi.openToolPanel(extension.id as ToolId);
  };

  return (
    <>
      <nav className="ms-rail" aria-label="Tools" data-testid="left-rail">
        {RAIL_GROUPS.map((group) => (
          <div key={group.name} className="ms-rail__group" role="group" aria-label={`${group.name} tools`}>
            {group.tools.map((tool) => {
              const active =
                tool.action === 'sequence'
                  ? sequenceVisible
                  : tool.action === 'tool'
                    ? activeTool === tool.id
                    : toolPanel === tool.id;
              const overlayKind = tool.toolId ? TOOL_OVERLAY_KIND[tool.toolId] : undefined;
              const hasOverlay = overlayKind
                ? overlays.some((overlay) => overlay.kind === overlayKind)
                : false;
              const Icon = tool.icon;
              // Pick is the only rail tool whose glyph carries state: the
              // pointer plus a badge for the current granularity.
              const isPick = tool.id === 'pick';
              const BadgeIcon = isPick ? PICK_GRANULARITY_ICON[pickGranularity] : null;
              const label = isPick
                ? `${tool.label} (${PICK_GRANULARITY_LABEL[pickGranularity]}): ${tool.hint}`
                : `${tool.label}: ${tool.hint}`;
              return (
                <button
                  key={tool.id}
                  type="button"
                  className={classNames(
                    'ms-rail__btn',
                    tool.action === 'sequence' ? active && 'is-toggled' : active && 'is-active',
                  )}
                  aria-label={label}
                  aria-pressed={active}
                  aria-haspopup={tool.action === 'sequence' ? undefined : 'dialog'}
                  aria-expanded={tool.action === 'sequence' ? undefined : toolPanel === tool.id}
                  aria-controls={toolPanel === tool.id ? `ms-tool-panel-${tool.id}` : undefined}
                  data-rail-tool={tool.id}
                  data-rail-granularity={isPick ? pickGranularity : undefined}
                  data-overlay-dot={hasOverlay ? 'true' : undefined}
                  onClick={() => handleClick(tool)}
                  onPointerEnter={(event) => handlePointerEnter(event, tool)}
                  onPointerLeave={() => hideTooltip()}
                  onPointerDown={handlePointerDown}
                  onFocus={(event) => {
                    if (suppressFocusTooltip.current) return;
                    showTooltip(tool, event.currentTarget);
                  }}
                  onBlur={() => hideTooltip()}
                >
                  {BadgeIcon ? (
                    <span className="ms-rail__glyph" aria-hidden="true">
                      <Icon size={16} strokeWidth={1.5} />
                      <BadgeIcon size={11} strokeWidth={2} className="ms-rail__glyph-badge" />
                    </span>
                  ) : (
                    <Icon size={16} strokeWidth={1.5} />
                  )}
                  {hasOverlay ? <span className="ms-rail__dot" aria-hidden="true" /> : null}
                  {active ? <span className="ms-sr-only">Active</span> : null}
                </button>
              );
            })}
          </div>
        ))}
        {extensionGroups.map((group) => (
          <div
            key={`ext:${group.id}`}
            className="ms-rail__group"
            role="group"
            aria-label={`${group.id} tools`}
          >
            {group.extensions.map((extension) => {
              const Icon = extension.icon;
              const active = toolPanel === extension.id;
              return (
                <button
                  key={extension.id}
                  type="button"
                  className={classNames('ms-rail__btn', active && 'is-active')}
                  aria-label={`${extension.label}: ${extension.hint}`}
                  aria-pressed={active}
                  aria-haspopup={extension.panel ? 'dialog' : undefined}
                  aria-expanded={extension.panel ? active : undefined}
                  data-rail-tool={extension.id}
                  onClick={() => handleExtensionClick(extension)}
                  onPointerEnter={(event) => {
                    if (event.pointerType === 'touch') return;
                    showExtensionTooltip(extension, event.currentTarget);
                  }}
                  onPointerLeave={() => hideTooltip()}
                  onPointerDown={handlePointerDown}
                  onFocus={(event) => {
                    if (suppressFocusTooltip.current) return;
                    showExtensionTooltip(extension, event.currentTarget);
                  }}
                  onBlur={() => hideTooltip()}
                >
                  <Icon size={16} strokeWidth={1.5} />
                  {active ? <span className="ms-sr-only">Active</span> : null}
                </button>
              );
            })}
          </div>
        ))}
      </nav>

      {tooltip
        ? createPortal(
            <div
              ref={tooltipRef}
              className="ms-tooltip"
              role="tooltip"
              data-instant={tooltip.instant ? 'true' : undefined}
              style={{
                left: tooltip.left,
                top: tooltip.top,
              }}
            >
              <span className="ms-tooltip__title">{tooltip.title}</span>
              <span className="ms-tooltip__detail">{tooltip.detail}</span>
              {tooltip.meta ? <span className="ms-tooltip__meta">{tooltip.meta}</span> : null}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
