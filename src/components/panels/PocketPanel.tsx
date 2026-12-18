import { CircleAlert, LoaderCircle, Target } from 'lucide-react';
import { useMemo, useState, type FormEvent } from 'react';
import { safeCall } from '@/app/actions';
import type { TargetRef } from '@/domain/types';
import { quoteSel } from '@/selection/apply';
import { studioApi, useStudio } from '@/stores/studioStore';
import { ToolPanel } from './ToolPanel';
import { OpenStructureButton } from './OpenStructureButton';

const MIN_CUTOFF = 0.5;
const MAX_CUTOFF = 20;

export function PocketPanel() {
  const objects = useStudio((state) => state.objects);
  const selection = useStudio((state) => state.selection);

  const [cutoff, setCutoff] = useState('5.0');
  const [referenceChoice, setReferenceChoice] = useState('auto');
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  const ligandRows = useMemo(
    () =>
      objects.flatMap((object) =>
        object.ligandInstances.map((lig) => {
          const expression = `(object ${quoteSel(object.id)} and chain ${quoteSel(lig.chain)} and resi ${lig.resi} and resn ${quoteSel(lig.resn)})`;
          const label = `${lig.resn} ${lig.chain}:${lig.resi}`;
          return {
            id: `lig:${object.id}:${lig.id}`,
            label,
            expression,
            target: {
              kind: 'expression',
              expression,
              label,
            } as TargetRef,
          };
        }),
      ),
    [objects],
  );

  const effectiveReference =
    referenceChoice === 'selection'
      ? selection.atomCount > 0
        ? 'selection'
        : 'auto'
      : referenceChoice !== 'auto' && ligandRows.some((row) => row.id === referenceChoice)
        ? referenceChoice
        : 'auto';

  const hasObjects = objects.length > 0;
  const hasLigand = ligandRows.length > 0 || objects.some((object) => object.hasLigand);
  const autoReferenceUsable = hasLigand;
  const canRun = hasObjects && (effectiveReference !== 'auto' || autoReferenceUsable);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = Number.parseFloat(cutoff);
    if (!Number.isFinite(parsed) || parsed < MIN_CUTOFF || parsed > MAX_CUTOFF) {
      setError(`Enter a cutoff between ${MIN_CUTOFF} and ${MAX_CUTOFF} Å.`);
      return;
    }
    setError(null);

    let reference: TargetRef | undefined;
    if (effectiveReference === 'selection') {
      reference = { kind: 'current-selection' };
    } else if (effectiveReference !== 'auto') {
      reference = ligandRows.find((row) => row.id === effectiveReference)?.target;
    }

    setRunning(true);
    await safeCall(() => studioApi.runPocket({ cutoff: parsed, reference }), 'Find pocket');
    setRunning(false);
  };

  if (!hasObjects) {
    return (
      <ToolPanel toolId="pocket" title="Pocket" icon={Target}>
        <div className="ms-empty" data-testid="pocket-empty">
          <span className="ms-empty__icon" aria-hidden="true">
            <Target size={18} />
          </span>
          <div className="ms-empty__title">No structures to search</div>
          <p>
            Pocket collects residues near a ligand or selection. Open a PDB structure first, then
            choose a reference and cutoff.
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
      toolId="pocket"
      title="Pocket"
      icon={Target}
      note={
        <>
          Residue rows appear in the Results drawer and the pocket overlay is listed under Active
          Overlays. The reference version is recorded with the result.
        </>
      }
    >
      <p className="ms-tool-panel__desc">
        Collect residues within a distance cutoff of a ligand or the current selection, expanded to
        whole residues.
      </p>

      <form className="ms-panel-form" onSubmit={submit}>
        <label className="ms-field" htmlFor="pocket-reference">
          <span className="ms-field__label">Reference</span>
          <select
            id="pocket-reference"
            className="ms-select"
            value={effectiveReference}
            onChange={(event) => setReferenceChoice(event.target.value)}
          >
            <option value="auto">Ligand (automatic)</option>
            {ligandRows.map((row) => (
              <option key={row.id} value={row.id} title={row.expression}>
                {row.label} — ligand
              </option>
            ))}
            {selection.atomCount > 0 ? (
              <option value="selection">
                (sele) — {selection.atomCount} atoms · {selection.residueCount} res
              </option>
            ) : null}
          </select>
        </label>

        <label className="ms-field" htmlFor="pocket-cutoff">
          <span className="ms-field__label">Cutoff</span>
          <span className="ms-unit-input">
            <input
              id="pocket-cutoff"
              className="ms-input ms-input--mono"
              value={cutoff}
              onChange={(event) => {
                setCutoff(event.target.value);
                setError(null);
              }}
              inputMode="decimal"
              spellCheck={false}
              aria-invalid={Boolean(error)}
            />
            <span className="ms-unit-input__unit" aria-hidden="true">
              Å
            </span>
          </span>
        </label>

        {error ? (
          <p className="ms-error-text" role="alert">
            <CircleAlert size={16} /> {error}
          </p>
        ) : null}

        {effectiveReference === 'auto' && !autoReferenceUsable ? (
          <p className="ms-hint">
            No ligand was detected in the loaded structure. Make a selection and choose it as the
            reference above.
          </p>
        ) : (
          <p className="ms-hint">
            Default 5 Å. Byres expansion means whole residues are returned; this is a geometric
            neighbourhood, not a pocket predictor.
          </p>
        )}

        <button
          type="submit"
          className="ms-btn ms-btn--primary ms-btn--block"
          disabled={running || !canRun}
        >
          {running ? (
            <>
              <LoaderCircle size={16} className="ms-spin-icon" /> Finding pocket…
            </>
          ) : (
            'Find pocket'
          )}
        </button>
      </form>
    </ToolPanel>
  );
}
