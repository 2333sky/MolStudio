import { useInteractionTypes } from '@/app/interactionTypes';
import { INTERACTION_TYPE_SHORT, interactionColor } from '@/app/interactionColors';
import './InteractionLegend.css';

/**
 * What the interaction line colors in the 3D scene mean.
 *
 * It exists only while contacts are drawn: `useInteractionTypes()` is the union
 * of the native focus representation and our interactions overlay, and an empty
 * list renders nothing. One wrapped row of chip + short label pairs, pinned to
 * the bottom-left of the viewport and click-through, so it reads as a legend on
 * the canvas rather than a panel and never blocks picking. The full Mol* type
 * name stays in the tooltip.
 */
export function InteractionLegend() {
  const types = useInteractionTypes();
  if (types.length === 0) return null;

  return (
    <div
      className="ms-legend"
      role="group"
      aria-label="Interaction types"
      data-testid="interaction-legend"
    >
      {types.map((type) => (
        <span className="ms-legend__item" key={type} title={type}>
          <span
            className="ms-legend__chip"
            style={{ backgroundColor: interactionColor(type) }}
            aria-hidden="true"
          />
          {INTERACTION_TYPE_SHORT[type] ?? type}
        </span>
      ))}
    </div>
  );
}
