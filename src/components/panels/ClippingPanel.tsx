import { Scissors } from 'lucide-react';
import { useEffect, useState, type CSSProperties } from 'react';
import { safeCall } from '@/app/actions';
import { CLIP_LIMITS, DEFAULT_CLIPPING, clipCommandLine } from '@/domain/clipping';
import type { ClippingMode, ClippingSettings } from '@/domain/types';
import { studioApi, useStudio } from '@/stores/studioStore';
import { classNames } from '@/app/format';
import { ToolPanel } from './ToolPanel';
import { OpenStructureButton } from './OpenStructureButton';

type DraftMode = 'off' | ClippingMode;

const MODES: { id: DraftMode; label: string; hint: string }[] = [
  { id: 'off', label: 'Off', hint: 'No clipping' },
  { id: 'near', label: 'Front', hint: 'Hide atoms in front of the near plane' },
  { id: 'far', label: 'Back', hint: 'Hide atoms behind the far plane' },
  { id: 'slab', label: 'Slab', hint: 'Keep only a slab between near and far' },
];

function draftModeOf(clipping: ClippingSettings): DraftMode {
  return clipping.enabled ? clipping.mode : 'off';
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function ClippingPanel() {
  const objects = useStudio((state) => state.objects);
  const clipping = useStudio((state) => state.clipping);
  const selectionCount = useStudio((state) => state.selection.atomCount);
  const clippingKey = `${clipping.enabled}:${clipping.mode}:${clipping.near}:${clipping.far}`;

  const [mode, setMode] = useState<DraftMode>(() => draftModeOf(clipping));
  const [near, setNear] = useState(() => clipping.near);
  const [far, setFar] = useState(() => clipping.far);

  // Re-sync the local draft when committed clipping changes (command, scene
  // recall, undo). Live slider edits commit immediately, so the round-trip
  // lands on the same values and never interrupts a drag.
  useEffect(() => {
    setMode(draftModeOf(clipping));
    setNear(clipping.near);
    setFar(clipping.far);
  }, [clippingKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const commit = (nextMode: DraftMode, nextNear: number, nextFar: number) => {
    const settings: ClippingSettings =
      nextMode === 'off'
        ? { enabled: false, mode: 'slab', near: nextNear, far: nextFar }
        : { enabled: true, mode: nextMode, near: nextNear, far: nextFar };
    void safeCall(() => studioApi.setClipping(settings), 'Apply clipping');
  };

  const onMode = (nextMode: DraftMode) => {
    setMode(nextMode);
    commit(nextMode, near, far);
  };

  const onNear = (value: number) => {
    const next = round2(value);
    setNear(next);
    // Keep the slab ordered: pushing near past far drags far along with it.
    const nextFar = mode === 'slab' && far < next ? next : far;
    if (nextFar !== far) setFar(nextFar);
    commit(mode, next, nextFar);
  };

  const onFar = (value: number) => {
    const next = round2(value);
    setFar(next);
    const nextNear = mode === 'slab' && near > next ? next : near;
    if (nextNear !== near) setNear(nextNear);
    commit(mode, nextNear, next);
  };

  const onFit = async () => {
    await safeCall(() => studioApi.fitClippingToSelection(), 'Fit clipping');
  };

  const onReset = async () => {
    setMode('off');
    setNear(DEFAULT_CLIPPING.near);
    setFar(DEFAULT_CLIPPING.far);
    await safeCall(() => studioApi.setClipping(DEFAULT_CLIPPING), 'Reset clipping');
  };

  const current = clipCommandLine(clipping);
  const needsNear = mode === 'near' || mode === 'slab';
  const needsFar = mode === 'far' || mode === 'slab';

  if (objects.length === 0) {
    return (
      <ToolPanel toolId="clipping" title="Clipping" icon={Scissors}>
        <div className="ms-empty" data-testid="clipping-empty">
          <span className="ms-empty__icon" aria-hidden="true">
            <Scissors size={18} />
          </span>
          <div className="ms-empty__title">No structures to clip</div>
          <p>
            Clipping sections the camera view without changing atoms. Open a PDB structure first,
            then slide the front or back plane.
          </p>
          <div className="ms-empty__actions">
            <OpenStructureButton />
          </div>
        </div>
      </ToolPanel>
    );
  }

  return (
    <ToolPanel
      toolId="clipping"
      title="Clipping"
      icon={Scissors}
      note={
        <>
          Equivalent commands: <span className="ms-mono">clip near, d</span>,{' '}
          <span className="ms-mono">clip far, d</span>,{' '}
          <span className="ms-mono">clip slab, n, f</span>,{' '}
          <span className="ms-mono">clip off</span>. Scenes store the clipping settings.
        </>
      }
    >
      <p className="ms-tool-panel__desc">
        Section the view along the camera axis without changing atoms. Slide the{' '}
        <strong>front</strong> plane to cut toward you, or the <strong>back</strong> plane to cut
        away from you. Measurements always use full coordinates.
      </p>

      <div className="ms-tool-stat" data-testid="clipping-current">
        <span className="ms-tool-stat__label">Current</span>
        <span className="ms-tool-stat__value">{current}</span>
      </div>

      <div className="ms-seg ms-seg--block ms-clip-modes" role="group" aria-label="Clipping mode">
        {MODES.map((item) => (
          <button
            key={item.id}
            type="button"
            className={classNames('ms-seg__btn', mode === item.id && 'is-active')}
            aria-pressed={mode === item.id}
            title={item.hint}
            data-clip-mode={item.id}
            onClick={() => onMode(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {mode !== 'off' ? (
        <div className="ms-clip-sliders">
          {needsNear ? (
            <label className="ms-clip-slider" htmlFor="clipping-near">
              <span className="ms-clip-slider__head">
                <span className="ms-clip-slider__label">Front plane</span>
                <span className="ms-clip-slider__value">{near} Å</span>
              </span>
              <input
                id="clipping-near"
                className="ms-range"
                type="range"
                min={CLIP_LIMITS.minNear}
                max={CLIP_LIMITS.maxNear}
                step={0.1}
                value={near}
                style={{ '--ms-range-pct': `${((near - CLIP_LIMITS.minNear) / (CLIP_LIMITS.maxNear - CLIP_LIMITS.minNear)) * 100}%` } as CSSProperties}
                aria-label="Near clipping distance in angstroms"
                onChange={(event) => onNear(Number(event.target.value))}
              />
            </label>
          ) : null}
          {needsFar ? (
            <label className="ms-clip-slider" htmlFor="clipping-far">
              <span className="ms-clip-slider__head">
                <span className="ms-clip-slider__label">Back plane</span>
                <span className="ms-clip-slider__value">{far} Å</span>
              </span>
              <input
                id="clipping-far"
                className="ms-range"
                type="range"
                min={CLIP_LIMITS.minFar}
                max={CLIP_LIMITS.maxFar}
                step={0.1}
                value={far}
                style={{ '--ms-range-pct': `${((far - CLIP_LIMITS.minFar) / (CLIP_LIMITS.maxFar - CLIP_LIMITS.minFar)) * 100}%` } as CSSProperties}
                aria-label="Far clipping distance in angstroms"
                onChange={(event) => onFar(Number(event.target.value))}
              />
            </label>
          ) : null}
        </div>
      ) : (
        <p className="ms-hint">Clipping is off — the whole structure is visible.</p>
      )}

      <div className="ms-panel-form__actions--split">
        <button
          type="button"
          className="ms-btn ms-btn--sm"
          onClick={() => void onFit()}
          title={
            selectionCount > 0
              ? 'Fit a slab around the current selection and focus it'
              : 'Fit a slab around all loaded atoms and focus them'
          }
        >
          Fit {selectionCount > 0 ? 'selection' : 'all'}
        </button>
        <button
          type="button"
          className="ms-btn ms-btn--sm"
          onClick={() => void onReset()}
          title="Disable clipping and restore the default near/far values"
        >
          Reset
        </button>
      </div>
    </ToolPanel>
  );
}