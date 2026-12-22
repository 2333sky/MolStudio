/**
 * TMol rail tool.
 *
 * The panel is deliberately thin: it configures the backend, exposes the TMol
 * actions with their typed settings, shows job progress with a cancel, and
 * drives the verified revision history. Every action runs through the command
 * layer, so results land in the existing results panel and each job is one
 * undo step.
 */
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  Check,
  CircleAlert,
  LoaderCircle,
  Redo2,
  Undo2,
  X,
} from 'lucide-react';
import type { RailPanelProps } from '@/app/railExtensions';
import { classNames } from '@/app/format';
import { runCommandFromUi } from '@/app/commands';
import { scoreInBackground } from '@/tmol/background';
import { quoteWord } from '@/commands/lexer';
import { ToolPanel } from '@/components/panels/ToolPanel';
import { studioApi, useStudio } from '@/stores/studioStore';
import type { ToolId } from '@/domain/types';
import { tmolCommandLine } from '@/tmol/command';
import { cancelActiveTmolJob } from '@/tmol/jobs';
import { ACTION_OPERATION, ACTION_LABEL, parseResidueRef } from '@/tmol/params';
import { canRedo, canUndo } from '@/tmol/revisions';
import { useTmolStore } from '@/tmol/store';
import { TMOL_ACTIONS, TMOL_PROTOCOL, type TmolActionId } from '@/tmol/types';
import './TmolPanel.css';

const RESIDUE_CHOICES = [
  'ALA', 'ARG', 'ASN', 'ASP', 'CYS', 'GLN', 'GLU', 'GLY', 'HIS', 'ILE',
  'LEU', 'LYS', 'MET', 'PHE', 'PRO', 'SER', 'THR', 'TRP', 'TYR', 'VAL',
];

function numeric(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export default function TmolPanel({ extension }: RailPanelProps) {
  const objects = useStudio((state) => state.objects);
  const backendUrl = useTmolStore((state) => state.backendUrl);
  const capabilities = useTmolStore((state) => state.capabilities);
  const capabilityState = useTmolStore((state) => state.capabilityState);
  const capabilityError = useTmolStore((state) => state.capabilityError);
  const inspect = useTmolStore((state) => state.inspect);
  const inspectObjectId = useTmolStore((state) => state.inspectObjectId);
  const job = useTmolStore((state) => state.job);
  const revisions = useTmolStore((state) => state.revisions);
  const scores = useTmolStore((state) => state.scores);
  const settings = useTmolStore((state) => state.settings);
  const outputFormat = useTmolStore((state) => state.outputFormat);
  const mutationDraft = useTmolStore((state) => state.mutationDraft);
  const setBackendUrl = useTmolStore((state) => state.setBackendUrl);
  const setSettings = useTmolStore((state) => state.setSettings);
  const setOutputFormat = useTmolStore((state) => state.setOutputFormat);
  const setMutationDraft = useTmolStore((state) => state.setMutationDraft);
  const checkCapabilities = useTmolStore((state) => state.checkCapabilities);

  const [urlDraft, setUrlDraft] = useState(backendUrl);
  const [objectId, setObjectId] = useState('');
  const [mutationResidue, setMutationResidue] = useState('');
  const [mutationTo, setMutationTo] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (backendUrl && capabilityState === 'idle') void checkCapabilities();
  }, [backendUrl, capabilityState, checkCapabilities]);

  useEffect(() => setUrlDraft(backendUrl), [backendUrl]);

  useEffect(() => {
    setObjectId((current) =>
      objects.some((obj) => obj.id === current) ? current : (objects[0]?.id ?? ''),
    );
  }, [objects]);

  // The radial wheel hands over the residue it was opened on.
  useEffect(() => {
    if (!mutationDraft) return;
    setObjectId(mutationDraft.objectId);
    setMutationResidue(`${mutationDraft.chain}:${mutationDraft.resi}`);
    setMutationDraft(null);
  }, [mutationDraft, setMutationDraft]);

  const object = useMemo(
    () => objects.find((candidate) => candidate.id === objectId),
    [objects, objectId],
  );
  const history = object ? revisions[object.id] : undefined;
  const hasScores = object ? Boolean(scores[object.id]) : false;
  const configured = backendUrl !== '';
  const canRun = configured && Boolean(object) && job === null;
  const mutationRef = parseResidueRef(mutationResidue);
  const mutationReady = mutationRef !== null && mutationTo !== '';

  const run = async (line: string) => {
    setError(null);
    setMessage(null);
    const outcome = await runCommandFromUi(line, 'gui');
    if (!outcome) return;
    if (outcome.status === 'error') setError(outcome.message);
    else if (outcome.message) setMessage(outcome.message);
  };

  const actionLine = (action: TmolActionId): string | null => {
    if (!object) return null;
    return tmolCommandLine({
      action,
      objectName: object.name,
      settings,
      outputFormat: outputFormat || null,
      substitutions:
        action === 'mutate' && mutationRef
          ? [{ chain: mutationRef.chain, resi: mutationRef.resi, to: mutationTo }]
          : undefined,
    });
  };

  const onSaveBackend = (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    setMessage(null);
    setBackendUrl(urlDraft);
    void useTmolStore.getState().checkCapabilities();
  };

  const onClearBackend = () => {
    setUrlDraft('');
    setBackendUrl('');
    setMessage(null);
    setError(null);
  };

  const statusLine = () => {
    if (!configured) return { tone: 'muted', text: 'No backend configured' } as const;
    if (capabilityState === 'checking') return { tone: 'muted', text: 'Checking…' } as const;
    if (capabilityState === 'error') {
      return { tone: 'danger', text: capabilityError ?? 'Backend unreachable' } as const;
    }
    if (capabilities) {
      const operations = capabilities.operations.length;
      return {
        tone: 'ok',
        text: `${capabilities.version} · ${capabilities.tmol_device} · ${operations} operation${operations === 1 ? '' : 's'}`,
      } as const;
    }
    return { tone: 'muted', text: 'Not checked' } as const;
  };

  const status = statusLine();

  return (
    <ToolPanel toolId={extension.id as ToolId} title={extension.label} icon={extension.icon}>
      <form className="ms-panel-form" onSubmit={onSaveBackend}>
        <label className="ms-field" htmlFor="tmol-backend">
          <span className="ms-field__label">Backend</span>
          <input
            id="tmol-backend"
            className="ms-input ms-input--mono"
            value={urlDraft}
            placeholder="http://127.0.0.1:8000"
            spellCheck={false}
            onChange={(event) => setUrlDraft(event.target.value)}
          />
        </label>
        <div className="ms-tmol__row">
          <button
            type="submit"
            className="ms-btn ms-btn--sm ms-btn--primary"
            disabled={urlDraft.trim() === backendUrl}
          >
            Save
          </button>
          <button
            type="button"
            className="ms-btn ms-btn--sm"
            disabled={!configured || capabilityState === 'checking'}
            onClick={() => void checkCapabilities()}
          >
            Check
          </button>
          <button
            type="button"
            className="ms-btn ms-btn--sm ms-btn--ghost"
            disabled={!configured && urlDraft.trim() === ''}
            onClick={onClearBackend}
          >
            Clear
          </button>
        </div>
        <p className="ms-tmol__status" data-tone={status.tone} role="status">
          {status.tone === 'ok' ? <Check size={14} /> : null}
          {status.tone === 'danger' ? <CircleAlert size={14} /> : null}
          <span>{status.text}</span>
        </p>
      </form>

      <hr className="ms-tmol__divider" />

      {objects.length === 0 ? (
        <p className="ms-hint">No structure loaded.</p>
      ) : (
        <label className="ms-field" htmlFor="tmol-object">
          <span className="ms-field__label">Structure</span>
          <select
            id="tmol-object"
            className="ms-select"
            value={objectId}
            onChange={(event) => setObjectId(event.target.value)}
          >
            {objects.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {candidate.name} · {candidate.atomCount} atoms
              </option>
            ))}
          </select>
        </label>
      )}

      <div className="ms-tmol__row">
        <button
          type="button"
          className="ms-btn ms-btn--sm"
          disabled={!canRun}
          onClick={() => object && void run(`tmol inspect, ${quoteWord(object.name)}`)}
        >
          Inspect
        </button>
        {object && inspect && inspectObjectId === object.id ? (
          <span className="ms-tmol__meta" data-tone={inspect.ok ? 'ok' : 'danger'}>
            {inspect.ok ? <Check size={14} /> : <CircleAlert size={14} />}
            {inspect.atomCount} atoms · {inspect.residueCount} residues
          </span>
        ) : null}
      </div>
      {object && inspect && inspectObjectId === object.id && !inspect.ok ? (
        <p className="ms-error-text" role="alert">
          <CircleAlert size={16} /> {inspect.blockers.join(' ') || 'The backend refused this structure.'}
        </p>
      ) : null}

      <hr className="ms-tmol__divider" />

      <div className="ms-tmol__grid">
        <label className="ms-field" htmlFor="tmol-seed">
          <span className="ms-field__label">Seed</span>
          <input
            id="tmol-seed"
            className="ms-input ms-input--sm"
            inputMode="numeric"
            value={settings.seed ?? ''}
            onChange={(event) => setSettings({ seed: numeric(event.target.value) })}
          />
        </label>
        <label className="ms-field" htmlFor="tmol-shell">
          <span className="ms-field__label">Shell (Å)</span>
          <input
            id="tmol-shell"
            className="ms-input ms-input--sm"
            inputMode="decimal"
            value={settings.shell_angstrom ?? ''}
            onChange={(event) => setSettings({ shell_angstrom: numeric(event.target.value) })}
          />
        </label>
        <label className="ms-field" htmlFor="tmol-repeats">
          <span className="ms-field__label">Relax repeats</span>
          <input
            id="tmol-repeats"
            className="ms-input ms-input--sm"
            inputMode="numeric"
            value={settings.num_repeats ?? ''}
            onChange={(event) => setSettings({ num_repeats: numeric(event.target.value) })}
          />
        </label>
        <label className="ms-field" htmlFor="tmol-iterations">
          <span className="ms-field__label">Iterations</span>
          <input
            id="tmol-iterations"
            className="ms-input ms-input--sm"
            inputMode="numeric"
            value={settings.max_iterations ?? ''}
            onChange={(event) => setSettings({ max_iterations: numeric(event.target.value) })}
          />
        </label>
      </div>

      <div className="ms-tmol__grid">
        <label className="ms-field" htmlFor="tmol-space">
          <span className="ms-field__label">Space</span>
          <select
            id="tmol-space"
            className="ms-select"
            value={settings.space ?? ''}
            onChange={(event) =>
              setSettings({ space: event.target.value === 'chi' ? 'chi' : event.target.value === 'cartesian' ? 'cartesian' : undefined })
            }
          >
            <option value="">Backend default</option>
            <option value="cartesian">Cartesian</option>
            <option value="chi">Chi</option>
          </select>
        </label>
        <label className="ms-field" htmlFor="tmol-format">
          <span className="ms-field__label">Artifact</span>
          <select
            id="tmol-format"
            className="ms-select"
            value={outputFormat}
            onChange={(event) =>
              setOutputFormat(event.target.value === 'cif' || event.target.value === 'pdb' ? event.target.value : '')
            }
          >
            <option value="">Match input</option>
            <option value="pdb">PDB</option>
            <option value="cif">mmCIF</option>
          </select>
        </label>
      </div>

      <div className="ms-tmol__grid">
        <label className="ms-field" htmlFor="tmol-mutation-residue">
          <span className="ms-field__label">Residue</span>
          <input
            id="tmol-mutation-residue"
            className="ms-input ms-input--sm ms-input--mono"
            placeholder="A:25"
            spellCheck={false}
            value={mutationResidue}
            onChange={(event) => setMutationResidue(event.target.value)}
          />
        </label>
        <label className="ms-field" htmlFor="tmol-mutation-to">
          <span className="ms-field__label">To</span>
          <select
            id="tmol-mutation-to"
            className="ms-select"
            value={mutationTo}
            onChange={(event) => setMutationTo(event.target.value)}
          >
            <option value="">Choose…</option>
            {RESIDUE_CHOICES.map((resn) => (
              <option key={resn} value={resn}>
                {resn}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="ms-tmol__actions">
        {TMOL_ACTIONS.map((action) => (
          <button
            key={action}
            type="button"
            className="ms-btn ms-btn--sm"
            data-tmol-action={action}
            disabled={!canRun || Boolean(capabilities?.operations.length && !capabilities.operations.includes(ACTION_OPERATION[action])) || (action === 'mutate' && !mutationReady)}
            onClick={() => {
              if (object && action === 'score' && capabilities?.protocol === TMOL_PROTOCOL) {
                setMessage(null);
                setError(null);
                void scoreInBackground(object.id).then(outcome => {
                  if (outcome.status === 'error') setError(outcome.message);
                  else setMessage(outcome.message);
                }).catch(error => setError(String(error)));
                return;
              }
              const line = actionLine(action);
              if (line) void run(line);
            }}
          >
            {ACTION_LABEL[action]}
          </button>
        ))}
      </div>

      {job ? (
        <div className="ms-tmol__job" role="status" aria-live="polite">
          <LoaderCircle size={14} className="ms-spin-icon" />
          <span>
            {ACTION_LABEL[job.action]} · {job.state}
            {job.jobId && <code title={job.jobId}> · {job.jobId.slice(0, 8)}</code>}
            {job.progress !== null ? ` · ${Math.round(job.progress * 100)}%` : ''}
          </span>
          <button
            type="button"
            className="ms-icon-btn ms-icon-btn--sm"
            aria-label="Cancel job"
            title="Cancel job"
            onClick={() => cancelActiveTmolJob()}
          >
            <X size={14} />
          </button>
        </div>
      ) : null}

      {error ? (
        <p className="ms-error-text" role="alert">
          <CircleAlert size={16} /> {error}
        </p>
      ) : null}
      {message ? <p className="ms-hint">{message}</p> : null}

      <hr className="ms-tmol__divider" />

      <div className="ms-tmol__section">
        <span className="ms-field__label">Revisions</span>
        {history ? (
          <div className="ms-tmol__revisions">
            {history.entries.map((entry, index) => (
              <button
                key={entry.index}
                type="button"
                className={classNames('ms-tmol__rev', index === history.index && 'is-active')}
                title={`v${entry.index} · ${entry.label}`}
                onClick={() =>
                  object && void run(`tmol show, ${quoteWord(object.name)}, revision=${entry.index}`)
                }
              >
                <span className="ms-tmol__rev-id">v{entry.index}</span>
                <span className="ms-tmol__rev-label">{entry.label}</span>
                {entry.verified ? <Check size={12} aria-label="SHA-256 verified" /> : null}
              </button>
            ))}
          </div>
        ) : (
          <p className="ms-hint">No revisions yet.</p>
        )}
        <div className="ms-tmol__row">
          <button
            type="button"
            className="ms-icon-btn ms-icon-btn--sm"
            aria-label="Previous revision"
            title="Previous revision"
            disabled={!object || !canUndo(history)}
            onClick={() => object && void run(`tmol undo, ${quoteWord(object.name)}`)}
          >
            <Undo2 size={14} />
          </button>
          <button
            type="button"
            className="ms-icon-btn ms-icon-btn--sm"
            aria-label="Next revision"
            title="Next revision"
            disabled={!object || !canRedo(history)}
            onClick={() => object && void run(`tmol redo, ${quoteWord(object.name)}`)}
          >
            <Redo2 size={14} />
          </button>
        </div>
      </div>

      <hr className="ms-tmol__divider" />

      <div className="ms-tmol__section">
        <span className="ms-field__label">Score colour</span>
        <div className="ms-tmol__row">
          <button
            type="button"
            className="ms-btn ms-btn--sm"
            disabled={!object || !hasScores}
            onClick={() => object && void run(`tmol color, ${quoteWord(object.name)}`)}
          >
            By score
          </button>
          <button
            type="button"
            className="ms-btn ms-btn--sm ms-btn--ghost"
            disabled={!object}
            onClick={() => object && void run(`tmol color, off, ${quoteWord(object.name)}`)}
          >
            Clear
          </button>
          <span className="ms-tmol__legend" aria-hidden="true">
            <span className="ms-tmol__swatch" data-tone="negative" />
            <span className="ms-tmol__swatch" data-tone="neutral" />
            <span className="ms-tmol__swatch" data-tone="positive" />
          </span>
        </div>
      </div>

      {!configured ? (
        <p className="ms-hint">Point the tool at a TMol provider to enable these actions.</p>
      ) : null}
      <button
        type="button"
        className="ms-btn ms-btn--ghost ms-btn--sm"
        onClick={() => studioApi.openToolPanel(null)}
      >
        Close
      </button>
    </ToolPanel>
  );
}
