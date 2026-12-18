import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { CircleAlert, LoaderCircle, Plus, X } from 'lucide-react';
import type { SelectionClauseInput } from '@/domain/types';
import { compileSelectionClauses } from '@/selection/clauses';
import { SelectionError } from '@/selection/errors';
import { studioApi, useStudio } from '@/stores/studioStore';
import { classNames } from '@/app/format';

type BuilderConnector = 'and' | 'or';

type BuilderFieldKey = 'objectId' | 'chain' | 'resi' | 'resn' | 'atomName' | 'elem';

interface BuilderClause {
  id: string;
  connector: BuilderConnector;
  negate: boolean;
  objectId: string;
  chain: string;
  resi: string;
  resn: string;
  atomName: string;
  elem: string;
}

type PreviewStatus = 'empty' | 'pending' | 'valid' | 'nomatch' | 'error';

interface PreviewState {
  status: PreviewStatus;
  expression: string;
  residueCount: number;
  atomCount: number;
  error: string | null;
  errorClauseId: string | null;
  errorField: string | null;
}

const MAX_CLAUSES = 8;
const PREVIEW_DEBOUNCE_MS = 180;
const ELEMENTS = ['C', 'N', 'O', 'S', 'P', 'H', 'F', 'CL', 'BR', 'I', 'SE', 'FE', 'ZN', 'MG', 'CA', 'NA', 'K'];

const FIELD_TO_KEY: Record<string, BuilderFieldKey> = {
  object: 'objectId',
  chain: 'chain',
  resi: 'resi',
  resn: 'resn',
  name: 'atomName',
  elem: 'elem',
};

const EMPTY_PREVIEW: PreviewState = {
  status: 'empty',
  expression: '',
  residueCount: 0,
  atomCount: 0,
  error: null,
  errorClauseId: null,
  errorField: null,
};

function newClause(id: string, connector: BuilderConnector = 'and'): BuilderClause {
  return {
    id,
    connector,
    negate: false,
    objectId: '',
    chain: '',
    resi: '',
    resn: '',
    atomName: '',
    elem: '',
  };
}

function clauseIsEmpty(clause: BuilderClause): boolean {
  return (
    !clause.objectId.trim() &&
    !clause.chain.trim() &&
    !clause.resi.trim() &&
    !clause.resn.trim() &&
    !clause.atomName.trim() &&
    !clause.elem.trim()
  );
}

function toClauseInput(clause: BuilderClause, first: boolean): SelectionClauseInput {
  const input: SelectionClauseInput = {
    connector: first ? 'and' : clause.connector,
    negate: clause.negate,
  };
  const objectId = clause.objectId.trim();
  if (objectId) input.objectId = objectId;
  const chain = clause.chain.trim();
  if (chain) input.chain = chain;
  const resi = clause.resi.trim();
  if (resi) input.resi = resi;
  const resn = clause.resn.trim();
  if (resn) input.resn = resn;
  const atomName = clause.atomName.trim();
  if (atomName) input.name = atomName;
  const elem = clause.elem.trim();
  if (elem) input.elem = elem;
  return input;
}

function fieldId(clauseId: string, suffix: string): string {
  return `builder-${clauseId}-${suffix}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function SelectionBuilder() {
  const objects = useStudio((state) => state.objects);
  const rootRef = useRef<HTMLElement>(null);
  const nextClauseIdRef = useRef(2);
  const announcementKeyRef = useRef(0);

  const [clauses, setClauses] = useState<BuilderClause[]>(() => [newClause('c1')]);
  const [preview, setPreview] = useState<PreviewState>(EMPTY_PREVIEW);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState('');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [announcement, setAnnouncement] = useState<{ key: number; text: string }>({ key: 0, text: '' });
  const [focusRequest, setFocusRequest] = useState<{ kind: 'id' | 'testid'; value: string } | null>(null);

  const activeClauses = useMemo(() => clauses.filter((clause) => !clauseIsEmpty(clause)), [clauses]);
  const inputs = useMemo(
    () => activeClauses.map((clause, index) => toClauseInput(clause, index === 0)),
    [activeClauses],
  );

  useEffect(() => {
    if (inputs.length === 0) {
      setPreview((current) => (current.status === 'empty' ? current : EMPTY_PREVIEW));
      return;
    }
    setPreview((current) => ({
      status: 'pending',
      expression: current.expression,
      residueCount: 0,
      atomCount: 0,
      error: null,
      errorClauseId: null,
      errorField: null,
    }));
    const timer = window.setTimeout(() => {
      try {
        const expression = compileSelectionClauses(inputs);
        if (!expression) {
          setPreview(EMPTY_PREVIEW);
          return;
        }
        const counts = studioApi.getSelectionPreview(expression);
        setPreview({
          status: counts.atomCount > 0 ? 'valid' : 'nomatch',
          expression,
          residueCount: counts.residueCount,
          atomCount: counts.atomCount,
          error: null,
          errorClauseId: null,
          errorField: null,
        });
      } catch (err) {
        const clauseIndex = err instanceof SelectionError ? err.clauseIndex : undefined;
        const errorField = err instanceof SelectionError ? (err.field ?? null) : null;
        const errorClauseId =
          clauseIndex !== undefined ? (activeClauses[clauseIndex]?.id ?? null) : null;
        setPreview({
          status: 'error',
          expression: '',
          residueCount: 0,
          atomCount: 0,
          error: errorMessage(err),
          errorClauseId,
          errorField,
        });
      }
    }, PREVIEW_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [activeClauses, inputs]);

  useEffect(() => {
    if (!focusRequest) return;
    const root = rootRef.current;
    if (!root) return;
    const element =
      focusRequest.kind === 'id'
        ? document.getElementById(focusRequest.value)
        : root.querySelector<HTMLElement>(`[data-testid="${focusRequest.value}"]`);
    element?.focus();
    setFocusRequest(null);
  }, [focusRequest, clauses]);

  const chainOptionsFor = (objectId: string): string[] => {
    if (objectId) {
      return objects.find((object) => object.id === objectId)?.chains ?? [];
    }
    return Array.from(new Set(objects.flatMap((object) => object.chains))).sort();
  };

  const updateClause = (id: string, patch: Partial<BuilderClause>) => {
    setApplyError(null);
    setClauses((current) =>
      current.map((clause) => (clause.id === id ? { ...clause, ...patch } : clause)),
    );
  };

  const handleObjectChange = (clause: BuilderClause, objectId: string) => {
    const chains = chainOptionsFor(objectId);
    const chain = chains.includes(clause.chain) ? clause.chain : '';
    updateClause(clause.id, { objectId, chain });
  };

  const addClause = () => {
    if (clauses.length >= MAX_CLAUSES) return;
    const id = `c${nextClauseIdRef.current++}`;
    setApplyError(null);
    setClauses((current) => [...current, newClause(id)]);
    setFocusRequest({ kind: 'id', value: fieldId(id, 'object') });
  };

  const removeClause = (index: number) => {
    if (clauses.length <= 1) return;
    const id = clauses[index].id;
    const hasNext = index < clauses.length - 1;
    setApplyError(null);
    setClauses((current) => current.filter((clause) => clause.id !== id));
    setFocusRequest({
      kind: 'testid',
      value: hasNext ? `builder-remove-${index}` : 'builder-add-clause',
    });
  };

  const invalidFieldFor = (clauseId: string, key: BuilderFieldKey): boolean => {
    if (preview.status !== 'error' || preview.errorClauseId !== clauseId || !preview.errorField) {
      return false;
    }
    return FIELD_TO_KEY[preview.errorField] === key;
  };

  const canApply = preview.status === 'valid' && !applying;
  const canSave = preview.status === 'valid' && !applying && !saving;
  const blockedReason =
    preview.status === 'pending'
      ? 'Checking the selection…'
      : preview.status === 'nomatch'
        ? 'No atoms match these conditions'
        : preview.status === 'empty'
          ? 'Add at least one condition first'
          : 'Fix the highlighted condition first';
  const showError = preview.status === 'error' ? preview.error : applyError;

  const handleApply = async () => {
    if (!canApply) return;
    setApplying(true);
    setApplyError(null);
    try {
      await studioApi.applySelectionExpression(preview.expression);
      setAnnouncement({
        key: ++announcementKeyRef.current,
        text: `Applied to (sele): ${preview.residueCount} res · ${preview.atomCount} atoms.`,
      });
    } catch (err) {
      setApplyError(errorMessage(err));
    } finally {
      setApplying(false);
    }
  };

  const openSaveForm = () => {
    if (!canSave) return;
    if (saveOpen) {
      document.getElementById('builder-sel-name')?.focus();
      return;
    }
    setSaveName('');
    setSaveError(null);
    setSaveOpen(true);
  };

  const cancelSaveForm = () => {
    setSaveOpen(false);
    setSaveName('');
    setSaveError(null);
    setFocusRequest({ kind: 'testid', value: 'builder-save' });
  };

  const submitSave = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const name = saveName.trim();
    if (!name) {
      setSaveError('Enter a name for the selection.');
      return;
    }
    if (preview.status !== 'valid' || !preview.expression) return;
    setSaving(true);
    setSaveError(null);
    try {
      await studioApi.saveSelectionExpression(name, preview.expression);
      setSaving(false);
      setSaveOpen(false);
      setSaveName('');
      setAnnouncement({
        key: ++announcementKeyRef.current,
        text: `Saved “${name}”.`,
      });
    } catch (err) {
      setSaving(false);
      setSaveError(errorMessage(err));
    }
  };

  return (
    <section
      ref={rootRef}
      className='ms-builder'
      aria-label='Selection builder'
      data-testid='selection-builder'
    >
      <div className='ms-builder__clauses'>
        {clauses.map((clause, index) => {
          const chainOptions = chainOptionsFor(clause.objectId);
          const clauseLabel = `Condition ${index + 1}`;
          const invalid = (key: BuilderFieldKey): boolean => invalidFieldFor(clause.id, key);
          const describedBy = (key: BuilderFieldKey): string | undefined =>
            invalid(key) ? 'builder-error' : undefined;
          return (
            <div
              key={clause.id}
              className='ms-builder__clause'
              data-testid={`builder-clause-${index}`}
            >
              <div className='ms-builder__clause-head'>
                {index > 0 && (
                  <select
                    className='ms-select ms-builder__connector'
                    aria-label={`Combine condition ${index + 1} with previous`}
                    data-testid={`builder-connector-${index}`}
                    value={clause.connector}
                    onChange={(event) =>
                      updateClause(clause.id, { connector: event.target.value as BuilderConnector })
                    }
                  >
                    <option value='and'>AND</option>
                    <option value='or'>OR</option>
                  </select>
                )}
                {index > 0 && (
                  <button
                    type='button'
                    className={classNames(
                      'ms-btn ms-btn--sm ms-builder__not',
                      clause.negate && 'is-active',
                    )}
                    aria-label={`Negate condition ${index + 1}`}
                    aria-pressed={clause.negate}
                    data-testid={`builder-negate-${index}`}
                    onClick={() => updateClause(clause.id, { negate: !clause.negate })}
                  >
                    NOT
                  </button>
                )}
                <span className='ms-builder__clause-label'>{clauseLabel}</span>
              </div>

              <div className='ms-builder__fields'>
                <div className='ms-builder__field'>
                  <label className='ms-field__label' htmlFor={fieldId(clause.id, 'object')}>
                    Object
                  </label>
                  <select
                    id={fieldId(clause.id, 'object')}
                    className='ms-select'
                    data-builder-field='object'
                    value={clause.objectId}
                    aria-invalid={invalid('objectId') || undefined}
                    aria-describedby={describedBy('objectId')}
                    onChange={(event) => handleObjectChange(clause, event.target.value)}
                  >
                    <option value=''>Any object</option>
                    {objects.map((object) => (
                      <option key={object.id} value={object.id}>
                        {object.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className='ms-builder__field'>
                  <label className='ms-field__label' htmlFor={fieldId(clause.id, 'chain')}>
                    Chain
                  </label>
                  <select
                    id={fieldId(clause.id, 'chain')}
                    className='ms-select'
                    data-builder-field='chain'
                    value={clause.chain}
                    aria-invalid={invalid('chain') || undefined}
                    aria-describedby={describedBy('chain')}
                    onChange={(event) => updateClause(clause.id, { chain: event.target.value })}
                  >
                    <option value=''>Any chain</option>
                    {chainOptions.map((chain) => (
                      <option key={chain} value={chain}>
                        {chain}
                      </option>
                    ))}
                  </select>
                </div>

                <div className='ms-builder__field'>
                  <label className='ms-field__label' htmlFor={fieldId(clause.id, 'resi')}>
                    Residue
                  </label>
                  <input
                    id={fieldId(clause.id, 'resi')}
                    className='ms-input'
                    data-builder-field='resi'
                    value={clause.resi}
                    placeholder='10-20, 25'
                    spellCheck={false}
                    autoComplete='off'
                    aria-invalid={invalid('resi') || undefined}
                    aria-describedby={describedBy('resi')}
                    onChange={(event) => updateClause(clause.id, { resi: event.target.value })}
                  />
                </div>

                <div className='ms-builder__field'>
                  <label className='ms-field__label' htmlFor={fieldId(clause.id, 'resn')}>
                    Residue name
                  </label>
                  <input
                    id={fieldId(clause.id, 'resn')}
                    className='ms-input'
                    data-builder-field='resn'
                    value={clause.resn}
                    placeholder='ASP'
                    spellCheck={false}
                    autoComplete='off'
                    aria-invalid={invalid('resn') || undefined}
                    aria-describedby={describedBy('resn')}
                    onChange={(event) => updateClause(clause.id, { resn: event.target.value })}
                  />
                </div>

                <div className='ms-builder__field'>
                  <label className='ms-field__label' htmlFor={fieldId(clause.id, 'name')}>
                    Atom name
                  </label>
                  <input
                    id={fieldId(clause.id, 'name')}
                    className='ms-input'
                    data-builder-field='name'
                    value={clause.atomName}
                    placeholder='CA'
                    spellCheck={false}
                    autoComplete='off'
                    aria-invalid={invalid('atomName') || undefined}
                    aria-describedby={describedBy('atomName')}
                    onChange={(event) => updateClause(clause.id, { atomName: event.target.value })}
                  />
                </div>

                <div className='ms-builder__field'>
                  <label className='ms-field__label' htmlFor={fieldId(clause.id, 'elem')}>
                    Element
                  </label>
                  <input
                    id={fieldId(clause.id, 'elem')}
                    className='ms-input'
                    data-builder-field='elem'
                    list='builder-elements'
                    value={clause.elem}
                    placeholder='O'
                    spellCheck={false}
                    autoComplete='off'
                    aria-invalid={invalid('elem') || undefined}
                    aria-describedby={describedBy('elem')}
                    onChange={(event) => updateClause(clause.id, { elem: event.target.value })}
                  />
                </div>
              </div>

              <button
                type='button'
                className='ms-icon-btn ms-icon-btn--sm ms-builder__remove'
                aria-label={`Remove condition ${index + 1}`}
                title={
                  clauses.length <= 1
                    ? 'A selection needs at least one condition'
                    : `Remove condition ${index + 1}`
                }
                data-testid={`builder-remove-${index}`}
                disabled={clauses.length <= 1}
                onClick={() => removeClause(index)}
              >
                <X size={16} />
              </button>
            </div>
          );
        })}
      </div>

      <datalist id='builder-elements'>
        {ELEMENTS.map((element) => (
          <option key={element} value={element} />
        ))}
      </datalist>

      <div className='ms-builder__add-row'>
        <button
          type='button'
          className='ms-btn ms-btn--ghost ms-btn--sm ms-builder__add'
          data-testid='builder-add-clause'
          disabled={clauses.length >= MAX_CLAUSES}
          title={
            clauses.length >= MAX_CLAUSES
              ? `You can combine up to ${MAX_CLAUSES} conditions`
              : 'Add another condition'
          }
          onClick={addClause}
        >
          <Plus size={16} aria-hidden='true' />
          Add condition
        </button>
      </div>
      {clauses.length >= MAX_CLAUSES && <p className='ms-hint'>Up to 8 conditions.</p>}

      <div className='ms-builder__output'>
        <div
          className='ms-builder__preview'
          role='status'
          aria-live='polite'
          aria-atomic='true'
          data-testid='builder-preview'
          aria-busy={preview.status === 'pending'}
        >
          <span className='ms-builder__preview-label'>Preview</span>
          {preview.status === 'pending' ? (
            <span className='ms-builder__count ms-builder__count--pending'>
              <LoaderCircle size={14} className='ms-spin-icon' aria-hidden='true' />
              Checking…
            </span>
          ) : preview.status === 'valid' || preview.status === 'nomatch' ? (
            <span
              className={classNames(
                'ms-builder__count',
                preview.status === 'nomatch' && 'ms-builder__count--warn',
              )}
            >
              {preview.residueCount} res · {preview.atomCount} atoms
            </span>
          ) : null}
        </div>

        {preview.status === 'empty' && (
          <p className='ms-hint ms-builder__hint'>Add at least one condition to preview.</p>
        )}
        {preview.status === 'nomatch' && (
          <p className='ms-hint ms-builder__hint'>No atoms match these conditions.</p>
        )}
        {showError && (
          <p className='ms-error-text ms-builder__error' role='alert' id='builder-error' data-testid='builder-error'>
            <CircleAlert size={16} aria-hidden='true' />
            <span>{showError}</span>
          </p>
        )}

        <div className='ms-builder__expr-row'>
          <span className='ms-builder__expr-label'>PyMOL expression</span>
          <code
            className={classNames('ms-builder__expr', !preview.expression && 'is-placeholder')}
            data-testid='builder-expression'
          >
            {preview.expression || '—'}
          </code>
        </div>

        <div className='ms-builder__actions'>
          <button
            type='button'
            className='ms-btn ms-btn--primary ms-btn--sm ms-builder__apply'
            data-testid='builder-apply'
            disabled={!canApply}
            title={canApply ? 'Apply this expression as the selection (sele)' : blockedReason}
            aria-busy={applying}
            onClick={() => void handleApply()}
          >
            {applying ? (
              <>
                <LoaderCircle size={14} className='ms-spin-icon' aria-hidden='true' />
                Applying…
              </>
            ) : (
              'Apply to (sele)'
            )}
          </button>
          <button
            type='button'
            className='ms-btn ms-btn--sm'
            data-testid='builder-save'
            disabled={!canSave}
            title={canSave ? 'Save this expression as a named selection' : blockedReason}
            aria-expanded={saveOpen}
            aria-controls={saveOpen ? 'builder-save-form' : undefined}
            onClick={openSaveForm}
          >
            Save as named selection…
          </button>
        </div>

        {saveOpen && (
          <form
            id='builder-save-form'
            className='ms-panel-form ms-builder__save-form'
            data-testid='builder-save-form'
            onSubmit={submitSave}
          >
            <label className='ms-field__label' htmlFor='builder-sel-name'>
              Name
            </label>
            <input
              id='builder-sel-name'
              className='ms-input'
              data-testid='builder-name'
              placeholder='binding_site'
              autoFocus
              value={saveName}
              disabled={saving}
              spellCheck={false}
              autoComplete='off'
              aria-invalid={saveError ? true : undefined}
              aria-describedby='builder-sel-hint'
              onChange={(event) => {
                setSaveName(event.target.value);
                if (saveError) setSaveError(null);
              }}
            />
            {saveError ? (
              <p className='ms-error-text' role='alert'>
                <CircleAlert size={16} aria-hidden='true' />
                <span>{saveError}</span>
              </p>
            ) : (
              <p className='ms-hint' id='builder-sel-hint'>
                Saved as a reusable named selection; atoms stay in the structure.
              </p>
            )}
            <div className='ms-panel-form__actions'>
              <button
                type='button'
                className='ms-btn ms-btn--ghost ms-btn--sm'
                data-testid='builder-save-cancel'
                disabled={saving}
                onClick={cancelSaveForm}
              >
                Cancel
              </button>
              <button
                type='submit'
                className='ms-btn ms-btn--primary ms-btn--sm'
                data-testid='builder-save-submit'
                disabled={saving || preview.status !== 'valid'}
              >
                {saving ? (
                  <>
                    <LoaderCircle size={14} className='ms-spin-icon' aria-hidden='true' />
                    Saving…
                  </>
                ) : (
                  'Save selection'
                )}
              </button>
            </div>
          </form>
        )}

        <p className='ms-hint ms-builder__live' role='status' aria-live='polite' aria-atomic='true'>
          <span key={announcement.key}>{announcement.text}</span>
        </p>
      </div>
    </section>
  );
}
