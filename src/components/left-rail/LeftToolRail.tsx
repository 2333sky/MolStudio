import { Fragment, useRef, useState } from 'react';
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

const NARROW_HIDDEN = new Set(['pocket', 'interactions', 'superpose', 'clipping', 'scenes']);

export function LeftToolRail() {
  const activeTool = useStudio((state) => state.activeTool);
  const toolPanel = useStudio((state) => state.toolPanel);
  const overlays = useStudio((state) => state.overlays);
  const sequenceVisible = useStudio((state) => state.sequenceVisible);
  const measurePicks = useStudio((state) => state.measurePicks);

  const [tooltip, setTooltip] = useState<TooltipState | null>(null);
  const tooltipTimer = useRef<number | null>(null);

  const showTooltip = (tool: ToolMeta, element: HTMLButtonElement) => {
    if (tooltipTimer.current) window.clearTimeout(tooltipTimer.current);
    const rect = element.getBoundingClientRect();
    setTooltip({ tool, left: rect.right + 8, top: rect.top + rect.height / 2 });
  };

  const hideTooltip = () => {
    if (tooltipTimer.current) window.clearTimeout(tooltipTimer.current);
    tooltipTimer.current = window.setTimeout(() => setTooltip(null), 60);
  };

  const handleClick = (tool: ToolMeta) => {
    if (tool.action === 'sequence') {
      studioApi.setSequenceVisible(!sequenceVisible);
      return;
    }

    if (tool.action === 'tool') {
      const active = activeTool === tool.id;
      if (active) {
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
                data-rail-tool={tool.id}
                data-advanced={NARROW_HIDDEN.has(tool.id) ? 'true' : undefined}
                data-overlay-dot={hasOverlay ? 'true' : undefined}
                onClick={() => handleClick(tool)}
                onMouseEnter={(event) => showTooltip(tool, event.currentTarget)}
                onMouseLeave={hideTooltip}
                onFocus={(event) => showTooltip(tool, event.currentTarget)}
                onBlur={hideTooltip}
              >
                <Icon size={18} strokeWidth={1.75} />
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
