import { Info, LoaderCircle, Network } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { safeCall } from '@/app/actions';
import { INTERACTION_TYPE_SHORT, interactionColor } from '@/app/interactionColors';
import { studioApi, useStudio } from '@/stores/studioStore';
import { NumberInput } from '@/components/ui';
import { classNames } from '@/app/format';
import { ToolPanel } from './ToolPanel';
import { OpenStructureButton } from './OpenStructureButton';

const MIN_CUTOFF = 1;
const MAX_CUTOFF = 12;
const CUTOFF_INPUT_ID = 'interactions-cutoff';
const CUTOFF_PRESETS = [
  { value: 3.5, label: '3.5 Å' },
  { value: 4, label: '4 Å' },
  { value: 5, label: '5 Å' },
  { value: 6, label: '6 Å' },
];
const LEGEND_TYPES = [
  'Hydrogen Bond',
  'Hydrophobic Contact',
  'Ionic Interaction',
  'Pi Stacking',
] as const;

function readLiveCutoff(fallback: number): number {
  const el = document.getElementById(CUTOFF_INPUT_ID) as HTMLInputElement | null;
  const raw = el?.value ?? String(fallback);
  const trimmed = raw.trim();
  if (!trimmed) return Number.NaN;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

export function InteractionsPanel() {
  const objects = useStudio((state) => state.objects);
  const selection = useStudio((state) => state.selection);
  const [cutoff, setCutoff] = useState(4);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  const hasObjects = objects.length > 0;
  const hasLigand = objects.some((object) => object.hasLigand);
  const hasScope = selection.atomCount > 0 || hasLigand;
  const canRun = hasObjects && hasScope;
  const scopeLabel =
    selection.atomCount > 0
      ? `(sele) · ${selection.atomCount} atoms`
      : hasLigand
        ? 'Ligand (automatic)'
        : 'No scope';

  const runCutoff = async (value: number) => {
    if (running) return;
    setError(null);
    setRunning(true);
    await safeCall(() => studioApi.runInteractions({ cutoff: value }), 'Analyze interactions');
    setRunning(false);
  };

  const runFromInput = () => {
    if (!canRun || running) return;
    const parsed = readLiveCutoff(cutoff);
    if (!Number.isFinite(parsed) || parsed < MIN_CUTOFF || parsed > MAX_CUTOFF) return;
    setCutoff(parsed);
    setError(null);
    void runCutoff(parsed);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = readLiveCutoff(cutoff);
    if (!Number.isFinite(parsed) || parsed < MIN_CUTOFF || parsed > MAX_CUTOFF) {
      setError(`Cutoff must be ${MIN_CUTOFF}–${MAX_CUTOFF} Å`);
      return;
    }
    setCutoff(parsed);
    await runCutoff(parsed);
  };

  if (!hasObjects) {
    return (
      <ToolPanel toolId="interactions" title="Interactions" icon={Network}>
        <div className="ms-empty" data-testid="interactions-empty">
          <span className="ms-empty__icon" aria-hidden="true">
            <Network size={16} strokeWidth={1.5} aria-hidden="true" />
          </span>
          <div className="ms-empty__title">No structures to analyze</div>
          <div className="ms-empty__actions">
            <OpenStructureButton />
          </div>
        </div>
      </ToolPanel>
    );
  }

  return (
    <ToolPanel
      toolId="interactions"
      title="Interactions"
      icon={Network}
    >
      <div className="ms-tool-stat">
        <span className="ms-tool-stat__label">Scope</span>
        <span className="ms-tool-stat__value">{scopeLabel}</span>
      </div>

      {!hasScope ? (
        <div className="ms-inline-note" title="Select atoms, or load a structure with a ligand.">
          <Info size={13} strokeWidth={1.5} aria-hidden="true" />
          <span>Select atoms or use a ligand</span>
        </div>
      ) : null}

      <form className="ms-panel-form ms-interactions-form" onSubmit={submit}>
        <div className="ms-interactions-cutoff">
          <NumberInput
            id={CUTOFF_INPUT_ID}
            label="Cutoff"
            value={cutoff}
            min={MIN_CUTOFF}
            max={MAX_CUTOFF}
            step={0.5}
            units="Å"
            isLabelHidden={false}
            data-testid="interactions-cutoff"
            error={error ?? undefined}
            onChange={(value) => {
              setCutoff(value);
              setError(null);
            }}
            onEnter={runFromInput}
          />
        </div>

        <div className="ms-chip-row" role="group" aria-label="Cutoff presets">
          {CUTOFF_PRESETS.map((preset) => (
            <button
              key={preset.value}
              type="button"
              className={classNames('ms-chip-btn', cutoff === preset.value && 'is-active')}
              aria-pressed={cutoff === preset.value}
              title={`Set cutoff to ${preset.label}`}
              onClick={() => {
                setCutoff(preset.value);
                setError(null);
              }}
            >
              {preset.label}
            </button>
          ))}
        </div>

        <div className="ms-legend-strip" role="group" aria-label="Interaction colors">
          {LEGEND_TYPES.map((type) => (
            <span key={type} className="ms-legend-strip__item" title={type}>
              <span
                className="ms-legend-strip__chip"
                style={{ backgroundColor: interactionColor(type) }}
                aria-hidden="true"
              />
              <span>{INTERACTION_TYPE_SHORT[type] ?? type}</span>
            </span>
          ))}
        </div>

        <button
          type="submit"
          className="ms-btn ms-btn--primary ms-btn--block"
          disabled={running || !canRun}
          title={!canRun ? 'Select atoms, or load a structure with a ligand.' : `Analyze contacts within ${cutoff} Å`}
        >
          {running ? (
            <>
              <LoaderCircle size={16} strokeWidth={1.5} className="ms-spin-icon" aria-hidden="true" /> Analyzing…
            </>
          ) : (
            'Analyze interactions'
          )}
        </button>
      </form>
    </ToolPanel>
  );
}
