import { Fragment, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { studioApi, useStudio } from '@/stores/studioStore';
import {
  RAIL_TOOLS,
  TOOL_OVERLAY_KIND,
  availabilityLabel,
  type ToolMeta,
} from '@/app/toolCatalog';
import { classNames } from '@/app/format';
import './LeftToolRail.css';

interface TooltipState {
  tool: ToolMeta;
  left: number;
  top: number;
}

export function LeftToolRail() {
  const activeTool = useStudio((state) => state.activeTool);
  const toolPanel = useStudio((state) => state.toolPanel);
  const overlays = useStudio((state) => state.overlays);
  const sequenceVisible = useStudio((state) => state.sequenceVisible);
  const measurePicks = useStudio((state) => state.measurePicks);

  const [tooltip, setTooltip] = useState<TooltipState | null>(null);
  const tooltipTimer = useRef<number | null>(null);
  // Touch taps must not leave a hover/focus tooltip behind: only click pins the panel.
  const suppressFocusTooltip = useRef(false);

  const showTooltip = (tool: ToolMeta, element: HTMLButtonElement) => {
    // A pinned panel occupies the space beside the rail, so tooltips stay
    // hidden while one is open and only appear when nothing overlaps them.
    if (toolPanel !== null) return;
    if (tooltipTimer.current) window.clearTimeout(tooltipTimer.current);
    const rect = element.getBoundingClientRect();
    setTooltip({ tool, left: rect.right + 8, top: rect.top + rect.height / 2 });
  };

  useEffect(() => {
    if (toolPanel === null) return;
    if (tooltipTimer.current) window.clearTimeout(tooltipTimer.current);
    setTooltip(null);
  }, [toolPanel]);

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

  return (
    <>
      <nav className="ms-rail" aria-label="Tools" data-testid="left-rail">
        {RAIL_TOOLS.map((tool, index) => {
          const previous = RAIL_TOOLS[index - 1];
          const divider = previous && previous.railGroup !== tool.railGroup;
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
          return (
            <Fragment key={tool.id}>
              {divider ? <span className="ms-rail__divider" role="separator" /> : null}
              <button
                type="button"
                className={classNames(
                  'ms-rail__btn',
                  tool.action === 'sequence' ? active && 'is-toggled' : active && 'is-active',
                )}
                aria-label={`${tool.label}: ${tool.hint}`}
                aria-pressed={active}
                aria-haspopup={tool.action === 'sequence' ? undefined : 'dialog'}
                aria-expanded={tool.action === 'sequence' ? undefined : toolPanel === tool.id}
                aria-controls={toolPanel === tool.id ? `ms-tool-panel-${tool.id}` : undefined}
                data-rail-tool={tool.id}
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
                <Icon size={16} strokeWidth={1.5} />
                {hasOverlay ? <span className="ms-rail__dot" aria-hidden="true" /> : null}
                {active ? <span className="ms-sr-only">Active</span> : null}
              </button>
            </Fragment>
          );
        })}
      </nav>

      {tooltip
        ? createPortal(
            <div
              className="ms-tooltip"
              role="tooltip"
              style={{
                left: tooltip.left,
                top: tooltip.top,
              }}
            >
              <span className="ms-tooltip__title">{tooltip.tool.label}</span>
              <span className="ms-tooltip__detail">{tooltip.tool.hint}</span>
              {tooltip.tool.availability !== 'available' ? (
                <span className="ms-tooltip__meta">{availabilityLabel(tooltip.tool)}</span>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
