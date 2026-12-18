import { CircleAlert, Scissors } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { safeCall } from '@/app/actions';
import { CLIP_LIMITS, DEFAULT_CLIPPING, clipCommandLine } from '@/domain/clipping';
import type { ClippingSettings } from '@/domain/types';
import { studioApi, useStudio } from '@/stores/studioStore';
import { ToolPanel } from './ToolPanel';
import { OpenStructureButton } from './OpenStructureButton';

type DraftMode = 'off' | ClippingSettings['mode'];

function draftModeOf(clipping: ClippingSettings): DraftMode {
  return clipping.enabled ? clipping.mode : 'off';
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}

export function ClippingPanel() {
  const objects = useStudio((state) => state.objects);
  const clipping = useStudio((state) => state.clipping);
  const selectionCount = useStudio((state) => state.selection.atomCount);
  const clippingKey = `${clipping.enabled}:${clipping.mode}:${clipping.near}:${clipping.far}`;

  const [mode, setMode] = useState<DraftMode>(() => draftModeOf(clipping));
  const [nearText, setNearText] = useState(() => formatNumber(clipping.near));
  const [farText, setFarText] = useState(() => formatNumber(clipping.far));
  const [error, setError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);

  // Edit a local draft; re-sync when the committed clipping changes (command,
  // scene recall, undo), while typing keeps its own draft because clippingKey
  // only moves on commit.
  useEffect(() => {
    setMode(draftModeOf(clipping));
    setNearText(formatNumber(clipping.near));
    setFarText(formatNumber(clipping.far));
    setError(null);
  }, [clippingKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const parseDistance = (raw: string, min: number, max: number, label: string): number => {
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || value > max) {
      throw new Error(`${label} must be a number between ${min} and ${max} Å.`);
    }
    return value;
  };

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    let next: ClippingSettings;
    try {
      if (mode === 'off') {
        next = { enabled: false, mode: 'slab', near: clipping.near, far: clipping.far };
      } else {
        const near = parseDistance(nearText, CLIP_LIMITS.minNear, CLIP_LIMITS.maxNear, 'Near');
        const far = parseDistance(farText, CLIP_LIMITS.minFar, CLIP_LIMITS.maxFar, 'Far');
        if (mode === 'slab' && far < near) {
          throw new Error('Slab far distance must be greater than or equal to near.');
        }
        next = { enabled: true, mode, near, far };
      }
    } catch (validationError) {
      setError(validationError instanceof Error ? validationError.message : String(validationError));
      return;
    }
    setApplying(true);
    await safeCall(() => studioApi.setClipping(next), 'Apply clipping');
    setApplying(false);
  };

  const onFit = async () => {
    setError(null);
    await safeCall(() => studioApi.fitClippingToSelection(), 'Fit clipping');
  };

  const onReset = async () => {
    setError(null);
    setMode('off');
    setNearText(formatNumber(DEFAULT_CLIPPING.near));
    setFarText(formatNumber(DEFAULT_CLIPPING.far));
    setApplying(true);
    await safeCall(() => studioApi.setClipping(DEFAULT_CLIPPING), 'Reset clipping');
    setApplying(false);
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
            then choose a near, far or slab plane.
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
        Section the camera projection along the viewing axis without changing the atoms. Clipping
        is visual only; measurements and analyses always use full coordinates.
      </p>

      <div className="ms-tool-stat" data-testid="clipping-current">
        <span className="ms-tool-stat__label">Current</span>
        <span className="ms-tool-stat__value">{current}</span>
      </div>

      <form className="ms-panel-form" onSubmit={onSubmit}>
        <label className="ms-field" htmlFor="clipping-mode">
          <span className="ms-field__label">Mode</span>
          <select
            id="clipping-mode"
            className="ms-select"
            value={mode}
            onChange={(event) => {
              setMode(event.target.value as DraftMode);
              setError(null);
            }}
          >
            <option value="off">Off (no clipping)</option>
            <option value="near">Near plane</option>
            <option value="far">Far plane</option>
            <option value="slab">Slab (near + far)</option>
          </select>
        </label>

        {mode !== 'off' ? (
          <div className="ms-panel-form__row">
            {needsNear ? (
              <label className="ms-field ms-panel-form__grow" htmlFor="clipping-near">
                <span className="ms-field__label">Near</span>
                <span className="ms-unit-input">
                  <input
                    id="clipping-near"
                    className="ms-input ms-input--mono"
                    value={nearText}
                    onChange={(event) => {
                      setNearText(event.target.value);
                      setError(null);
                    }}
                    inputMode="decimal"
                    spellCheck={false}
                  />
                  <span className="ms-unit-input__unit" aria-hidden="true">
                    Å
                  </span>
                </span>
              </label>
            ) : null}
            {needsFar ? (
              <label className="ms-field ms-panel-form__grow" htmlFor="clipping-far">
                <span className="ms-field__label">Far</span>
                <span className="ms-unit-input">
                  <input
                    id="clipping-far"
                    className="ms-input ms-input--mono"
                    value={farText}
                    onChange={(event) => {
                      setFarText(event.target.value);
                      setError(null);
                    }}
                    inputMode="decimal"
                    spellCheck={false}
                  />
                  <span className="ms-unit-input__unit" aria-hidden="true">
                    Å
                  </span>
                </span>
              </label>
            ) : null}
          </div>
        ) : null}

        {error ? (
          <p className="ms-error-text" role="alert">
            <CircleAlert size={16} /> {error}
          </p>
        ) : null}

        <p className="ms-hint">
          Near {CLIP_LIMITS.minNear}–{CLIP_LIMITS.maxNear} Å · Far {CLIP_LIMITS.minFar}–
          {CLIP_LIMITS.maxFar} Å. A slab hides everything closer than Near and farther than Far.
        </p>

        <div className="ms-panel-form__actions--split">
          <button
            type="button"
            className="ms-btn ms-btn--sm"
            disabled={applying}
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
            disabled={applying}
            onClick={() => void onReset()}
            title="Disable clipping and restore the default near/far values"
          >
            Reset
          </button>
        </div>
        <button
          type="submit"
          className="ms-btn ms-btn--primary ms-btn--sm ms-btn--block"
          disabled={applying}
        >
          Apply clipping
        </button>
      </form>
    </ToolPanel>
  );
}
