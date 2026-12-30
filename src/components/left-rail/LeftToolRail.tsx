import { studioApi, useStudio } from '@/stores/studioStore';
import {
  RAIL_TOOLS,
  TOOL_OVERLAY_KIND,
  PICK_GRANULARITY_ICON,
  PICK_GRANULARITY_LABEL,
  type ToolMeta,
} from '@/app/toolCatalog';
import { runCommandFromUi } from '@/app/commands';
import { useRailExtensionGroups, type RailExtension } from '@/app/railExtensions';
import type { ToolId } from '@/domain/types';
import { classNames } from '@/app/format';
import './LeftToolRail.css';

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

  const handleClick = (tool: ToolMeta) => {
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
                title={label}
                data-rail-tool={tool.id}
                data-rail-granularity={isPick ? pickGranularity : undefined}
                data-overlay-dot={hasOverlay ? 'true' : undefined}
                onClick={() => handleClick(tool)}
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
            const label = `${extension.label}: ${extension.hint}`;
            return (
              <button
                key={extension.id}
                type="button"
                className={classNames('ms-rail__btn', active && 'is-active')}
                aria-label={label}
                aria-pressed={active}
                aria-haspopup={extension.panel ? 'dialog' : undefined}
                aria-expanded={extension.panel ? active : undefined}
                title={label}
                data-rail-tool={extension.id}
                onClick={() => handleExtensionClick(extension)}
              >
                <Icon size={16} strokeWidth={1.5} />
                {active ? <span className="ms-sr-only">Active</span> : null}
              </button>
            );
          })}
        </div>
      ))}
    </nav>
  );
}
