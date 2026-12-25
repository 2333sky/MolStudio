import { CircleAlert, Layers2, LoaderCircle, RotateCcw } from 'lucide-react';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { safeCall } from '@/app/actions';
import type { SuperposeOutcome, SuperposeParams, SuperposePreview } from '@/domain/types';
import { studioApi, useStudio } from '@/stores/studioStore';
import { ToolPanel } from './ToolPanel';
import { OpenStructureButton } from './OpenStructureButton';

export function parseExplicitPairs(text: string): { mobile: string; reference: string }[] {
  const pairs: { mobile: string; reference: string }[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/=>|->/);
    if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
      throw new Error(`Line ${i + 1}: write "mobile => reference".`);
    }
    pairs.push({ mobile: parts[0].trim(), reference: parts[1].trim() });
  }
  if (pairs.length === 0) {
    throw new Error('Enter at least 3 atom pairs.');
  }
  return pairs;
}

function formatRmsd(value: number): string {
  return Number.isFinite(value) ? value.toFixed(3) : '—';
}

export function SuperposePanel() {
  const objects = useStudio((state) => state.objects);
  const [mobileId, setMobileId] = useState('');
  const [referenceId, setReferenceId] = useState('');
  const [method, setMethod] = useState<'sequence' | 'explicit'>('sequence');
  const [fitAtoms, setFitAtoms] = useState<'backbone' | 'ca'>('backbone');
  const [pairsText, setPairsText] = useState('');
  const [preview, setPreview] = useState<SuperposePreview | null>(null);
  const [outcome, setOutcome] = useState<SuperposeOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  useEffect(() => {
    if (objects.length === 0) {
      setMobileId('');
      setReferenceId('');
      return;
    }
    setMobileId((current) => (objects.some((obj) => obj.id === current) ? current : objects[0].id));
    setReferenceId((current) =>
      objects.some((obj) => obj.id === current) ? current : (objects[1] ?? objects[0]).id,
    );
  }, [objects]);

  const mobile = useMemo(() => objects.find((obj) => obj.id === mobileId), [objects, mobileId]);
  const reference = useMemo(() => objects.find((obj) => obj.id === referenceId), [objects, referenceId]);
  const sameObject = Boolean(mobileId) && mobileId === referenceId;
  const canRun = objects.length >= 2 && !sameObject && Boolean(mobile && reference);
  const insufficient = objects.length < 2;

  const buildParams = (): SuperposeParams | null => {
    if (!canRun) return null;
    const base = { mobileId, referenceId, fitAtoms };
    if (method === 'sequence') return { ...base, method: 'sequence' };
    try {
      return { ...base, method: 'explicit', explicitPairs: parseExplicitPairs(pairsText) };
    } catch (parseError) {
      setError(parseError instanceof Error ? parseError.message : String(parseError));
      return null;
    }
  };

  const resetMessages = () => {
    setError(null);
    setOutcome(null);
  };

  const onPreview = () => {
    resetMessages();
    const params = buildParams();
    if (!params) return;
    const next = studioApi.previewSuperpose(params);
    if (!next.ok) {
      setPreview(null);
      setError(next.error ?? 'Superpose preview failed.');
      return;
    }
    setPreview(next);
  };

  const onSubmit = async (event: FormEvent) => {
    event.preventDefault();
    resetMessages();
    const params = buildParams();
    if (!params) return;
    setRunning(true);
    const result = await safeCall(() => studioApi.applySuperpose(params), 'Superpose');
    setRunning(false);
    if (!result) return;
    if (!result.ok) {
      setPreview(null);
      setError(result.error ?? 'Superpose failed.');
      return;
    }
    setPreview(result);
    setOutcome(result);
  };

  const onRestore = async () => {
    if (!mobile || !mobile.superposed) return;
    resetMessages();
    setPreview(null);
    await safeCall(() => studioApi.restoreCoordinates(mobileId), 'Restore coordinates');
  };

  return (
    <ToolPanel toolId="superpose" title="Superpose" icon={Layers2}>
      {insufficient ? (
        <div className="ms-empty" data-testid="superpose-empty">
          <span className="ms-empty__icon" aria-hidden="true">
            <Layers2 size={18} />
          </span>
          <div className="ms-empty__title">
            {objects.length === 0 ? 'No structures yet' : 'One more structure needed'}
          </div>
          <div className="ms-empty__actions">
            <OpenStructureButton />
          </div>
        </div>
      ) : (
        <>
          <form className="ms-panel-form" onSubmit={onSubmit}>
            <label className="ms-field" htmlFor="superpose-mobile">
              <span className="ms-field__label">Move</span>
              <select
                id="superpose-mobile"
                className="ms-select"
                value={mobileId}
                onChange={(event) => {
                  setMobileId(event.target.value);
                  setPreview(null);
                  resetMessages();
                }}
              >
                {objects.map((obj) => (
                  <option key={obj.id} value={obj.id}>
                    {obj.name} · {obj.atomCount} atoms
                  </option>
                ))}
              </select>
            </label>

            <label className="ms-field" htmlFor="superpose-reference">
              <span className="ms-field__label">Onto</span>
              <select
                id="superpose-reference"
                className="ms-select"
                value={referenceId}
                onChange={(event) => {
                  setReferenceId(event.target.value);
                  setPreview(null);
                  resetMessages();
                }}
              >
                {objects.map((obj) => (
                  <option key={obj.id} value={obj.id}>
                    {obj.name} · {obj.atomCount} atoms
                  </option>
                ))}
              </select>
            </label>

            <label className="ms-field" htmlFor="superpose-method">
              <span className="ms-field__label">Match by</span>
              <select
                id="superpose-method"
                className="ms-select"
                value={method}
                onChange={(event) => {
                  setMethod(event.target.value as 'sequence' | 'explicit');
                  setPreview(null);
                  resetMessages();
                }}
              >
                <option value="sequence">Sequence</option>
                <option value="explicit">Atom pairs</option>
              </select>
            </label>

            <label className="ms-field" htmlFor="superpose-fit-atoms">
              <span className="ms-field__label">Atoms</span>
              <select
                id="superpose-fit-atoms"
                className="ms-select"
                value={fitAtoms}
                onChange={(event) => {
                  setFitAtoms(event.target.value as 'backbone' | 'ca');
                  setPreview(null);
                  resetMessages();
                }}
              >
                <option value="backbone">Backbone</option>
                <option value="ca">CA only</option>
              </select>
            </label>

            {method === 'explicit' ? (
              <label className="ms-field" htmlFor="superpose-pairs">
                <span className="ms-field__label">Atom pairs</span>
                <textarea
                  id="superpose-pairs"
                  className="ms-input ms-input--mono ms-textarea"
                  rows={4}
                  value={pairsText}
                  title="One pair per line: mobile => reference. At least 3 pairs, one atom per side."
                  onChange={(event) => {
                    setPairsText(event.target.value);
                    setPreview(null);
                    resetMessages();
                  }}
                  placeholder="chain A and name CA => chain B and name CA"
                  spellCheck={false}
                />
              </label>
            ) : null}

            {error ? (
              <p className="ms-error-text" role="alert">
                <CircleAlert size={16} /> {error}
              </p>
            ) : null}

            {preview ? (
              <div className="ms-p1-stats" role="status" data-testid="superpose-preview">
                <div className="ms-p1-stat">
                  <span className="ms-p1-stat__label">Pairs</span>
                  <span className="ms-p1-stat__value">{preview.pairCount}</span>
                </div>
                <div className="ms-p1-stat">
                  <span className="ms-p1-stat__label">Rejected</span>
                  <span className="ms-p1-stat__value">{preview.rejected}</span>
                </div>
                <div className="ms-p1-stat">
                  <span className="ms-p1-stat__label">RMSD before</span>
                  <span className="ms-p1-stat__value">{formatRmsd(preview.rmsdBefore)} Å</span>
                </div>
                <div className="ms-p1-stat">
                  <span className="ms-p1-stat__label">RMSD after</span>
                  <span className="ms-p1-stat__value">{formatRmsd(preview.rmsdAfter)} Å</span>
                </div>
                <div className="ms-p1-stat">
                  <span className="ms-p1-stat__label">Aligned residues</span>
                  <span className="ms-p1-stat__value">{preview.alignedResidues}</span>
                </div>
                {preview.chainPair ? (
                  <div className="ms-p1-stat">
                    <span className="ms-p1-stat__label">Chain pair</span>
                    <span className="ms-p1-stat__value">
                      {preview.chainPair[0]} → {preview.chainPair[1]}
                    </span>
                  </div>
                ) : null}
              </div>
            ) : null}

            {preview?.warnings?.length ? (
              <p className="ms-recipe__reason" role="status" data-testid="superpose-preview-warnings">
                <CircleAlert size={14} /> <span>{preview.warnings.join(' ')}</span>
              </p>
            ) : null}

            {preview && preview.matchedPairs.length > 0 ? (
              <div className="ms-p1-pairs" data-testid="superpose-pair-list">
                <span className="ms-field__label">
                  Matched atom pairs ({preview.matchedPairs.length})
                </span>
                <div className="ms-p1-pairs__scroll">
                  <table className="ms-p1-pairs__table" data-testid="superpose-pairs-table">
                    <caption className="ms-sr-only">
                      Mobile and reference atom keys used for the rigid fit
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Mobile atom</th>
                        <th scope="col">Reference atom</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.matchedPairs.map((pair, index) => (
                        <tr key={`${pair.mobileKey}|${pair.referenceKey}|${index}`}>
                          <td>{pair.mobileKey}</td>
                          <td>{pair.referenceKey}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}

            {outcome ? (
              <p className="ms-hint" role="status">
                Applied.
              </p>
            ) : null}

            {!canRun ? <p className="ms-hint">Pick two different objects.</p> : null}

            <div className="ms-panel-form__actions ms-panel-form__actions--split">
              <button
                type="button"
                className="ms-btn ms-btn--sm"
                disabled={!canRun || running}
                onClick={onPreview}
              >
                Preview
              </button>
              <button
                type="submit"
                className="ms-btn ms-btn--primary ms-btn--sm"
                disabled={!canRun || running}
              >
                {running ? (
                  <>
                    <LoaderCircle size={14} className="ms-spin-icon" /> Applying…
                  </>
                ) : (
                  'Apply superpose'
                )}
              </button>
            </div>

            <button
              type="button"
              className="ms-btn ms-btn--ghost ms-btn--sm ms-tool-panel__reset"
              disabled={!mobile?.superposed || running}
              title={mobile?.superposed ? 'Undo the fit' : 'Apply a superpose first'}
              onClick={() => void onRestore()}
            >
              <RotateCcw size={14} /> Restore original coordinates
            </button>
          </form>
        </>
      )}
    </ToolPanel>
  );
}
