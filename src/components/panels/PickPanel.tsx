import { BookmarkPlus, CircleAlert, LoaderCircle, MousePointer2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { safeCall } from '@/app/actions';
import { classNames } from '@/app/format';
import type { PickGranularity, SelectMode } from '@/domain/types';
import { studioApi, useStudio } from '@/stores/studioStore';
import { SelectionBuilder } from './SelectionBuilder';
import { ToolPanel } from './ToolPanel';

const GRANULARITIES: { id: PickGranularity; label: string }[] = [
  { id: 'atom', label: 'Atom' },
  { id: 'residue', label: 'Residue' },
  { id: 'chain', label: 'Chain' },
  { id: 'object', label: 'Object' },
];

const SET_MODES: { id: SelectMode; label: string; hint: string }[] = [
  { id: 'replace', label: 'Replace', hint: 'Replace (sele) with the picked target.' },
  { id: 'add', label: 'Add', hint: 'Add the picked target to (sele).' },
  { id: 'subtract', label: 'Subtract', hint: 'Remove the picked target from (sele).' },
  { id: 'toggle', label: 'Toggle', hint: 'Toggle the picked target in (sele).' },
];

export function PickPanel() {
  const activeTool = useStudio((state) => state.activeTool);
  const selection = useStudio((state) => state.selection);
  const measurePicks = useStudio((state) => state.measurePicks);

  const granularity = useStudio((state) => state.pickGranularity);
  const pickMode = useStudio((state) => state.pickMode);

  const [saveOpen, setSaveOpen] = useState(false);
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const activeMode = SET_MODES.find((mode) => mode.id === pickMode) ?? SET_MODES[0];

  const startPicking = () => {
    if (activeTool === 'measure' && measurePicks.length > 0) {
      studioApi.cancelMeasure();
    }
    void safeCall(() => studioApi.setActiveTool('pick'), 'Activate Pick mode');
  };

  const clearSelection = () => {
    void safeCall(() => studioApi.clearSelection(), 'Clear selection');
  };

  const submitSave = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setNameError('Enter a name for the selection.');
      return;
    }
    setSaving(true);
    setNameError(null);
    try {
      await studioApi.saveSelectionAs(trimmed);
      setSaving(false);
      setSaveOpen(false);
      setName('');
    } catch (error) {
      setSaving(false);
      setNameError(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <ToolPanel toolId="pick" title="Pick" icon={MousePointer2}>
      <p className="ms-tool-panel__desc">
        Pick in 3D, or build a selection from object, chain, residue, atom and element conditions.
      </p>

      <section
        className="ms-tool-section ms-builder__section"
        aria-labelledby="pick-pointer-heading"
      >
        <h3 className="ms-builder__section-title" id="pick-pointer-heading">
          Pointer pick
        </h3>
        <p className="ms-hint">
          Pointer picks follow the active mouse preset. Granularity and set operation apply when
          picking in the 3D view.
        </p>

        {activeTool === 'pick' ? (
          <div className="ms-tool-status" role="status">
            <span className="ms-tool-status__dot" aria-hidden="true" />
            <span className="ms-tool-status__text">Pick mode active</span>
            <span className="ms-tool-status__hint">Click in 3D · Esc to exit</span>
          </div>
        ) : (
          <button
            type="button"
            className="ms-btn ms-btn--primary ms-btn--block"
            onClick={startPicking}
          >
            <MousePointer2 size={16} /> Start picking in 3D
          </button>
        )}

        <div className="ms-field">
          <span className="ms-field__label" id="pick-granularity-label">
            Granularity
          </span>
          <div
            className="ms-seg ms-seg--block"
            role="group"
            aria-labelledby="pick-granularity-label"
          >
            {GRANULARITIES.map((item) => (
              <button
                key={item.id}
                type="button"
                className={classNames('ms-seg__btn', granularity === item.id && 'is-active')}
                aria-pressed={granularity === item.id}
                data-pick-granularity={item.id}
                onClick={() => void safeCall(() => studioApi.setPickGranularity(item.id), 'Set pick granularity')}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        <div className="ms-field">
          <span className="ms-field__label" id="pick-mode-label">
            Set operation
          </span>
          <div className="ms-seg ms-seg--block" role="group" aria-labelledby="pick-mode-label">
            {SET_MODES.map((item) => (
              <button
                key={item.id}
                type="button"
                className={classNames('ms-seg__btn', pickMode === item.id && 'is-active')}
                aria-pressed={pickMode === item.id}
                data-pick-mode={item.id}
                onClick={() => void safeCall(() => studioApi.setPickMode(item.id), 'Set set operation')}
              >
                {item.label}
              </button>
            ))}
          </div>
          <p className="ms-hint">{activeMode.hint}</p>
        </div>
      </section>

      <section
        className="ms-tool-section ms-builder__section"
        aria-labelledby="pick-builder-heading"
      >
        <h3 className="ms-builder__section-title" id="pick-builder-heading">
          Selection builder
        </h3>
        <SelectionBuilder />
      </section>

      <section
        className="ms-tool-section ms-builder__section"
        aria-labelledby="pick-current-heading"
      >
        <h3 className="ms-builder__section-title" id="pick-current-heading">
          Current selection
        </h3>
        <div className="ms-tool-stat">
          <span className="ms-tool-stat__label">(sele)</span>
          <span className="ms-tool-stat__value">
            {selection.residueCount} res · {selection.atomCount} atoms
          </span>
        </div>

        <div className="ms-tool-panel__actions ms-tool-panel__actions--split">
          <button
            type="button"
            className="ms-btn"
            disabled={selection.atomCount === 0}
            title={selection.atomCount === 0 ? 'Nothing is selected yet' : 'Clear the current selection'}
            onClick={clearSelection}
          >
            Clear selection
          </button>
          <button
            type="button"
            className="ms-btn"
            disabled={selection.atomCount === 0}
            title={
              selection.atomCount === 0
                ? 'Select some atoms before saving a named selection'
                : 'Save the current selection under a name'
            }
            aria-expanded={saveOpen}
            onClick={() => {
              setSaveOpen((open) => !open);
              setNameError(null);
            }}
          >
            <BookmarkPlus size={16} /> Save as…
          </button>
        </div>

        {saveOpen ? (
          <form className="ms-panel-form" onSubmit={submitSave}>
            <label className="ms-field">
              <span className="ms-field__label">Selection name</span>
              <input
                className="ms-input"
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setNameError(null);
                }}
                placeholder="binding_site"
                autoFocus
                disabled={saving}
                aria-invalid={Boolean(nameError)}
              />
            </label>
            {nameError ? (
              <p className="ms-error-text" role="alert">
                <CircleAlert size={16} /> {nameError}
              </p>
            ) : (
              <p className="ms-hint">Saved as a reusable named selection; atoms stay in the structure.</p>
            )}
            <div className="ms-panel-form__actions">
              <button
                type="button"
                className="ms-btn ms-btn--sm ms-btn--ghost"
                onClick={() => {
                  setSaveOpen(false);
                  setName('');
                  setNameError(null);
                }}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="ms-btn ms-btn--sm ms-btn--primary"
                disabled={saving || selection.atomCount === 0}
                title={
                  selection.atomCount === 0
                    ? 'Nothing is selected yet'
                    : saving
                      ? 'Saving the named selection…'
                      : 'Save this selection under the given name'
                }
              >
                {saving ? (
                  <>
                    <LoaderCircle size={16} className="ms-spin-icon" /> Saving…
                  </>
                ) : (
                  'Save selection'
                )}
              </button>
            </div>
          </form>
        ) : null}
      </section>
    </ToolPanel>
  );
}
