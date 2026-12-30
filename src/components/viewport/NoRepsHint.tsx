import { EyeOff } from 'lucide-react';
import { studioApi, useStudio } from '@/stores/studioStore';
import { reportOutcome } from '@/app/actions';
import './NoRepsHint.css';

/**
 * Non-blocking prompt shown when structures are loaded but nothing is visible.
 * It never changes representations on its own: the action runs the same
 * `show cartoon, polymer` command a user could type, and errors surface
 * through the regular notice/toast path.
 */
export function NoRepsHint() {
  const viewerReady = useStudio((state) => state.viewerReady);
  const objectCount = useStudio((state) => state.objects.length);
  const outliner = useStudio((state) => state.outliner);
  const hasVisibleRep = outliner.some(
    (row) => row.kind === 'object' && row.visible && row.activeReps.length > 0,
  );
  // A visible overlay (measurement, interactions, pocket…) already draws in 3D.
  const hasVisibleOverlay = useStudio((state) => state.overlays.some((overlay) => overlay.visible));

  if (!viewerReady || objectCount === 0 || hasVisibleRep || hasVisibleOverlay) return null;

  return (
    <div className="ms-viewport__noreps">
      <div className="ms-noreps" data-testid="no-reps-hint">
        <span className="ms-noreps__icon" aria-hidden="true">
          <EyeOff size={16} />
        </span>
        <div className="ms-noreps__copy" role="status" aria-live="polite">
          <p className="ms-noreps__title">Nothing shown yet</p>
        </div>
        <button
          type="button"
          className="ms-btn ms-btn--primary ms-noreps__action"
          data-testid="no-reps-show"
          title="Run show cartoon, polymer"
          onClick={() => {
            void reportOutcome(
              () => studioApi.executeCommand('show cartoon, polymer'),
              'Show cartoon',
            );
          }}
        >
          Show cartoon
        </button>
      </div>
    </div>
  );
}
