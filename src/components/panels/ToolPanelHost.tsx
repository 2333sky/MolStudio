import { useEffect, type ReactNode } from 'react';
import { useEscapeLayer } from '@/app/escapeStack';
import { RailExtensionPanel, getRailExtension } from '@/app/railExtensions';
import { studioApi, useStudio } from '@/stores/studioStore';
import { InteractionsPanel } from './InteractionsPanel';
import { LightingPanel } from './LightingPanel';
import { MorePanel } from './MorePanel';
import { PickPanel } from './PickPanel';
import { RecipesPanel } from './RecipesPanel';
import { ScenesPanel } from './ScenesPanel';
import { ClippingPanel } from './ClippingPanel';
import { SuperposePanel } from './SuperposePanel';
import './panels.css';

export function ToolPanelHost() {
  const toolPanel = useStudio((state) => state.toolPanel);
  // Escape closes the pinned popover as its own layer (plan §4.2); mouseleave
  // never closes it, so editing parameters cannot lose the panel.
  useEscapeLayer(toolPanel !== null, () => studioApi.openToolPanel(null));

  useEffect(() => {
    if (toolPanel === null) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('[data-tool-panel]')) return;
      if (target.closest('[data-testid="left-rail"]')) return;
      if (target.closest('.ms-context-menu')) return;
      studioApi.openToolPanel(null);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [toolPanel]);

  if (!toolPanel) return null;

  let content: ReactNode = null;
  switch (toolPanel) {
    case 'pick':
      content = <PickPanel />;
      break;
    case 'lighting':
      content = <LightingPanel />;
      break;
    case 'interactions':
      content = <InteractionsPanel />;
      break;
    case 'recipes':
      content = <RecipesPanel />;
      break;
    case 'more':
      content = <MorePanel />;
      break;
    case 'superpose':
      content = <SuperposePanel />;
      break;
    case 'clipping':
      content = <ClippingPanel />;
      break;
    case 'scenes':
      content = <ScenesPanel />;
      break;
    default: {
      // ToolIds outside the switch have no panel of their own (e.g. `sasa`),
      // but a rail extension may have registered one under its own id.
      const extension = getRailExtension(toolPanel);
      if (!extension?.panel) return null;
      content = (
        <div className="ms-tool-panel-host__ext" data-tool-panel={toolPanel}>
          <RailExtensionPanel
            extension={extension}
            onClose={() => studioApi.openToolPanel(null)}
          />
        </div>
      );
    }
  }

  return (
    <div className="ms-tool-panel-host" data-testid="tool-panel-host">
      {content}
    </div>
  );
}
