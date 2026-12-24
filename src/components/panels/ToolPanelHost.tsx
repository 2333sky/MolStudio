import { useEffect, useMemo, type ReactNode } from 'react';
import { useEscapeLayer } from '@/app/escapeStack';
import { RailExtensionPanel, useRailExtensions } from '@/app/railExtensions';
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
  const activeTool = useStudio((state) => state.activeTool);
  // Read the registry through its subscription: an extension that unregisters
  // while its panel is open must drop the panel on the next render.
  const railExtensions = useRailExtensions();
  const activeExtension = useMemo(
    () => (toolPanel ? railExtensions.find((extension) => extension.id === toolPanel) : undefined),
    [railExtensions, toolPanel],
  );
  // Escape closes the pinned popover as its own layer (plan §4.2); mouseleave
  // never closes it, so editing parameters cannot lose the panel.
  // Pick has its own Escape layer in Viewport; one Escape must leave Pick,
  // even while its granularity panel is still open.
  useEscapeLayer(toolPanel !== null && !(toolPanel === 'pick' && activeTool === 'pick'), () => studioApi.openToolPanel(null));

  useEffect(() => {
    if (toolPanel === null) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('[data-tool-panel]')) return;
      if (target.closest('[data-testid="left-rail"]')) return;
      if (target.closest('.ms-context-menu')) return;
      // The TMol wheel replaces the context menu while its panel is pinned;
      // picking a wedge must not unpin the panel that shows the job.
      if (target.closest('.ms-tmol-wheel')) return;
      // A right click in the 3D view opens a menu (or the TMol wheel), which
      // needs the pinned panel; it is not a dismissal.
      if (event.button === 2 && target.closest('#molstudio-viewport')) return;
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
      if (!activeExtension?.panel) return null;
      content = (
        <div className="ms-tool-panel-host__ext" data-tool-panel={toolPanel}>
          <RailExtensionPanel
            extension={activeExtension}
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
