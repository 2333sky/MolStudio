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
  const granularity = useStudio((state) => state.pickGranularity);

  return (
    <ToolPanel toolId="pick" title="Pick" icon={MousePointer2}>
      <div className="ms-seg ms-seg--block ms-pick-grid" role="group" aria-label="Pick granularity">
        {PICK_GRANULARITIES.map((id) => {
          const Icon = PICK_GRANULARITY_ICON[id];
          const label = PICK_GRANULARITY_LABEL[id];
          return (
            <button
              key={id}
              type="button"
              className={classNames('ms-seg__btn ms-pick-tile', granularity === id && 'is-active')}
              aria-pressed={granularity === id}
              title={`Pick by ${label.toLowerCase()}`}
              data-pick-granularity={id}
              onClick={() =>
                void safeCall(() => {
                  studioApi.setPickGranularity(id);
                  studioApi.openToolPanel(null);
                }, 'Set pick granularity')
              }
            >
              <span className="ms-pick-tile__icon" aria-hidden="true">
                <Icon size={16} strokeWidth={1.5} className="ms-seg__glyph" />
              </span>
              <span className="ms-pick-tile__label">{label}</span>
            </button>
          );
        })}
      </div>
    </ToolPanel>
  );
}
