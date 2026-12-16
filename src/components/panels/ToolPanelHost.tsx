import type { ReactNode } from 'react';
import { useStudio } from '@/stores/studioStore';
import { ComingSoonPanel } from './ComingSoonPanel';
import { InteractionsPanel } from './InteractionsPanel';
import { LightingPanel } from './LightingPanel';
import { MorePanel } from './MorePanel';
import { PickPanel } from './PickPanel';
import { PocketPanel } from './PocketPanel';
import { RecipesPanel } from './RecipesPanel';
import './panels.css';

export function ToolPanelHost() {
  const toolPanel = useStudio((state) => state.toolPanel);
  if (!toolPanel) return null;

  let content: ReactNode = null;
  switch (toolPanel) {
    case 'pick':
      content = <PickPanel />;
      break;
    case 'lighting':
      content = <LightingPanel />;
      break;
    case 'pocket':
      content = <PocketPanel />;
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
    case 'clipping':
    case 'scenes':
      content = <ComingSoonPanel toolId={toolPanel} />;
      break;
    default:
      // ToolIds outside the switch have no panel of their own (e.g. `sasa`).
      return null;
  }

  return (
    <div className="ms-tool-panel-host" data-testid="tool-panel-host">
      {content}
    </div>
  );
}
