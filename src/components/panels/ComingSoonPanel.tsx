import { TOOL_BY_ID } from '@/app/toolCatalog';
import { ToolPanel } from './ToolPanel';

type ComingSoonTool = 'superpose' | 'clipping' | 'scenes';

const COMING_SOON_COPY: Record<ComingSoonTool, string> = {
  superpose:
    'Structural alignment across two loaded objects is a Phase 1 capability. It is listed in the rail and More catalogue so the roadmap stays visible, but alignment does not run in this P0 build.',
  clipping:
    'Interactive section planes are a Phase 1 capability. No clipping plane can be created in this P0 build; this entry is a placeholder for the planned control.',
  scenes:
    'Saved camera scenes are a Phase 1 capability. Camera snapshots cannot be stored from this panel in this P0 build.',
};

interface ComingSoonPanelProps {
  toolId: ComingSoonTool;
}

export function ComingSoonPanel({ toolId }: ComingSoonPanelProps) {
  const meta = TOOL_BY_ID.get(toolId);
  if (!meta) return null;
  return (
    <ToolPanel toolId={toolId} title={meta.label} icon={meta.icon}>
      <div className="ms-coming-soon">
        <span className="ms-badge ms-badge--warning">P1 · not implemented</span>
        <p className="ms-tool-panel__desc">{COMING_SOON_COPY[toolId]}</p>
        <p className="ms-hint">
          The panel is a placeholder; no engine request is sent from here and the action is
          disabled.
        </p>
        <button type="button" className="ms-btn ms-btn--block" disabled>
          Not available in this build
        </button>
      </div>
    </ToolPanel>
  );
}
