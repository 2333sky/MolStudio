import { CircleAlert, LoaderCircle, Network } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { safeCall } from '@/app/actions';
import { studioApi, useStudio } from '@/stores/studioStore';
import { ToolPanel } from './ToolPanel';
import { OpenStructureButton } from './OpenStructureButton';

const MIN_CUTOFF = 1;
const MAX_CUTOFF = 12;

export function InteractionsPanel() {
  const objects = useStudio((state) => state.objects);
  const selection = useStudio((state) => state.selection);
  const [cutoff, setCutoff] = useState('4.0');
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

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const parsed = Number.parseFloat(cutoff);
    if (!Number.isFinite(parsed) || parsed < MIN_CUTOFF || parsed > MAX_CUTOFF) {
      setError(`Enter a cutoff between ${MIN_CUTOFF} and ${MAX_CUTOFF} Å.`);
      return;
    }
    setError(null);
    setRunning(true);
    await safeCall(() => studioApi.runInteractions({ cutoff: parsed }), 'Analyze interactions');
    setRunning(false);
  };

  if (!hasObjects) {
    return (
      <ToolPanel toolId="interactions" title="Interactions" icon={Network}>
        <div className="ms-empty" data-testid="interactions-empty">
          <span className="ms-empty__icon" aria-hidden="true">
            <Network size={18} />
          </span>
          <div className="ms-empty__title">No structures to analyze</div>
          <p>
            Interactions classifies hydrogen bonds, salt bridges and hydrophobic contacts. Open a
            PDB structure first, then choose a cutoff.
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
      toolId="interactions"
      title="Interactions"
      icon={Network}
      note={
        <>
          Contacts are computed by Mol*&apos;s native non-covalent interaction providers and drawn
          with its interaction visuals. The Results table lists each contact&apos;s distance and
          donor–H···acceptor angle; toggle the label button to read bond lengths directly in 3D.
          Missing hydrogens or protonation states can change the classification.
        </>
      }
    >
      <p className="ms-tool-panel__desc">
        Classify non-covalent contacts for the current scope — hydrogen bonds, salt bridges,
        hydrophobic and metal contacts — rendered natively in the 3D scene.
      </p>

      <div className="ms-tool-stat">
        <span className="ms-tool-stat__label">Scope</span>
        <span className="ms-tool-stat__value">{scopeLabel}</span>
      </div>

      <form className="ms-panel-form" onSubmit={submit}>
        <label className="ms-field" htmlFor="interactions-cutoff">
          <span className="ms-field__label">Cutoff</span>
          <span className="ms-unit-input">
            <input
              id="interactions-cutoff"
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

        {!hasScope ? (
          <p className="ms-hint">
            No ligand was detected and (sele) is empty. Select a group of atoms in the viewport, or
            load a structure that contains a ligand.
          </p>
        ) : (
          <p className="ms-hint">
            Rows appear in the Results section on the right; toggle the contact overlay with its
            eye button.
          </p>
        )}

        <button
          type="submit"
          className="ms-btn ms-btn--primary ms-btn--block"
          disabled={running || !canRun}
        >
          {running ? (
            <>
              <LoaderCircle size={16} className="ms-spin-icon" /> Analyzing…
            </>
          ) : (
            'Analyze interactions'
          )}
        </button>
      </form>
    </ToolPanel>
  );
}
