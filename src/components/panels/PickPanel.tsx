import { MousePointer2 } from 'lucide-react';
import { safeCall } from '@/app/actions';
import { classNames } from '@/app/format';
import {
  PICK_GRANULARITIES,
  PICK_GRANULARITY_ICON,
  PICK_GRANULARITY_LABEL,
} from '@/app/toolCatalog';
import { studioApi, useStudio } from '@/stores/studioStore';
import { ToolPanel } from './ToolPanel';

/**
 * Pick is the granularity switch and nothing else: the rail button already
 * shows the current mode, and selection tools live in the right panel.
 */
export function PickPanel() {
  const activeTool = useStudio((state) => state.activeTool);
  const granularity = useStudio((state) => state.pickGranularity);

  return (
    <ToolPanel
      toolId="pick"
      title="Pick"
      icon={MousePointer2}
      onClose={() => {
        if (activeTool === 'pick') studioApi.setActiveTool(null);
        studioApi.openToolPanel(null);
      }}
    >
      <div className="ms-seg ms-seg--block" role="group" aria-label="Pick granularity">
        {PICK_GRANULARITIES.map((id) => {
          const Icon = PICK_GRANULARITY_ICON[id];
          return (
            <button
              key={id}
              type="button"
              className={classNames('ms-seg__btn', granularity === id && 'is-active')}
              aria-pressed={granularity === id}
              data-pick-granularity={id}
              onClick={() =>
                void safeCall(() => studioApi.setPickGranularity(id), 'Set pick granularity')
              }
            >
              <Icon size={14} strokeWidth={1.5} className="ms-seg__glyph" aria-hidden="true" />
              {PICK_GRANULARITY_LABEL[id]}
            </button>
          );
        })}
      </div>
    </ToolPanel>
  );
}
