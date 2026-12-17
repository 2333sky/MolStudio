import type { LucideIcon } from 'lucide-react';
import { X } from 'lucide-react';
import type { ReactNode } from 'react';
import type { ToolId } from '@/domain/types';
import { studioApi } from '@/stores/studioStore';

interface ToolPanelProps {
  toolId: ToolId;
  title: string;
  icon: LucideIcon;
  children: ReactNode;
}

/**
 * Shell for the pinned tool panels that float over the left edge of the
 * viewport. It never resizes the 3D canvas; closing it only clears
 * `state.toolPanel` and keeps any results/overlays the tool produced.
 */
export function ToolPanel({ toolId, title, icon: Icon, children }: ToolPanelProps) {
  return (
    <section
      className="ms-tool-panel"
      role="dialog"
      aria-label={`${title} panel`}
      data-tool-panel={toolId}
    >
      <header className="ms-tool-panel__header">
        <span className="ms-tool-panel__icon" aria-hidden="true">
          <Icon size={16} strokeWidth={1.9} />
        </span>
        <h2 className="ms-tool-panel__title">{title}</h2>
        <button
          type="button"
          className="ms-icon-btn ms-icon-btn--sm ms-tool-panel__close"
          aria-label={`Close ${title} panel`}
          title="Close panel"
          onClick={() => studioApi.openToolPanel(null)}
        >
          <X size={16} />
        </button>
      </header>
      <div className="ms-tool-panel__body">{children}</div>
    </section>
  );
}
