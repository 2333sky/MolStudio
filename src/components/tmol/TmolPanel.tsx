/**
 * TMol workbench rail panel.
 *
 * Thin controller over the command layer: configures the provider, runs the
 * typed operations with their settings, shows live job progress with cancel,
 * and drives the verified revision history. Results and revision comparisons
 * render in `TmolAnalysis` below.
 */
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  Activity,
  ArrowRight,
  Check,
  CheckCircle2,
  CircleAlert,
  Clock3,
  Layers,
  LoaderCircle,
  Minimize2,
  RefreshCw,
  Replace,
  Sigma,
  TriangleAlert,
  Undo2,
  Redo2,
  X,
  type LucideIcon,
} from 'lucide-react';
import { Badge } from '@astryxdesign/core/Badge';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import type { RailPanelProps } from '@/app/railExtensions';
import { classNames } from '@/app/format';
import { runCommandFromUi } from '@/app/commands';
import { scoreInBackground } from '@/tmol/background';
import { quoteWord } from '@/commands/lexer';
import { ToolPanel } from '@/components/panels/ToolPanel';
import { useStudio } from '@/stores/studioStore';
import type { ToolId } from '@/domain/types';
import { tmolCommandLine } from '@/tmol/command';
import { cancelActiveTmolJob } from '@/tmol/jobs';
import { ACTION_OPERATION, ACTION_LABEL, TMOL_JOB_STATES, parseResidueRef } from '@/tmol/params';
import { formatBytes } from '@/tmol/analysis';
import { canRedo, canUndo, currentRevision, revisionTree, type TmolRevisionNode } from '@/tmol/revisions';
import { resultKey, useTmolStore } from '@/tmol/store';
import { TMOL_ACTIONS, TMOL_PROTOCOL, type TmolActionId } from '@/tmol/types';
import TmolAnalysis from '@/components/tmol/TmolAnalysis';
import { backendHost, preflightChecks, type PreflightState } from '@/components/tmol/format';
import './TmolPanel.css';

const RESIDUE_CHOICES = [
  'ALA', 'ARG', 'ASN', 'ASP', 'CYS', 'GLN', 'GLU', 'GLY', 'HIS', 'ILE',
  'LEU', 'LYS', 'MET', 'PHE', 'PRO', 'SER', 'THR', 'TRP', 'TYR', 'VAL',
];

/** Jobs listed per page of the provider's history. */
const JOB_PAGE_SIZE = 10;

const ACTION_META: Record<TmolActionId, { icon: LucideIcon; hint: string; scope: string }> = {
  score: { icon: Sigma, hint: 'Pose & residue REU', scope: 'Energy evaluation' },
  gradients: { icon: Activity, hint: 'Energy derivatives', scope: 'Per-residue gradients' },
  repack: { icon: RefreshCw, hint: 'Side-chain packing', scope: 'Rotamer packing' },
  minimize: { icon: Minimize2, hint: 'Local optimization', scope: 'Energy minimization' },
  relax: { icon: Layers, hint: 'Cyclic refinement', scope: 'Pack / minimize rounds' },
  mutate: { icon: Replace, hint: 'Point substitution', scope: 'Mutate + repack shell' },
};

function numeric(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Depth-first order of the revision tree, so a branch reads under its parent. */
function flattenTree(nodes: TmolRevisionNode[]): TmolRevisionNode[] {
  const out: TmolRevisionNode[] = [];
  const walk = (list: TmolRevisionNode[]) => {
    for (const node of list) {
      out.push(node);
      walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

function milliseconds(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value)
    ? '—'
    : `${Math.round(value)} ms`;
}

function checkIcon(state: PreflightState) {
  switch (state) {
    case 'pass':
      return <CheckCircle2 size={14} />;
    case 'warning':
      return <TriangleAlert size={14} />;
    case 'blocker':
      return <CircleAlert size={14} />;
    default:
      return <Clock3 size={14} />;
  }
}

export default function TmolPanel({ extension }: RailPanelProps) {
  const objects = useStudio((state) => state.objects);
  const sequences = useStudio((state) => state.sequences);
  const backendUrl = useTmolStore((state) => state.backendUrl);
  const capabilities = useTmolStore((state) => state.capabilities);
  const capabilityState = useTmolStore((state) => state.capabilityState);
  const capabilityError = useTmolStore((state) => state.capabilityError);
  const inspect = useTmolStore((state) => state.inspect);
  const inspectObjectId = useTmolStore((state) => state.inspectObjectId);
  const job = useTmolStore((state) => state.job);
  const revisions = useTmolStore((state) => state.revisions);
  const scores = useTmolStore((state) => state.scores);
  const results = useTmolStore((state) => state.results);
  const jobPage = useTmolStore((state) => state.jobPage);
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
  const [jobState, setJobState] = useState('');
  const [activeAction, setActiveAction] = useState<TmolActionId>('score');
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
  const tree = useMemo(() => flattenTree(revisionTree(history)), [history]);
  // What the panel reports and analyses is the revision on display, so an undo
  // never leaves the numbers of another revision next to the structure.
  const shownRevision = currentRevision(history)?.index ?? null;
  const lastResult = object
    ? (shownRevision !== null
        ? results[resultKey(object.id, shownRevision)]?.result
        : scores[object.id]?.result)
    : undefined;
  const configured = backendUrl !== '';
  const canRun = configured && Boolean(object) && job === null;
  const mutationRef = parseResidueRef(mutationResidue);
  const mutationReady = mutationRef !== null && mutationTo !== '';

  const checks = useMemo(
    () =>
      preflightChecks({
        configured,
        capabilityState,
        capabilities,
        object: object ?? null,
        inspect,
        inspectObjectId,
      }),
    [configured, capabilityState, capabilities, object, inspect, inspectObjectId],
  );

  const preflightCounts = useMemo(() => {
    const counts: Record<PreflightState, number> = { pass: 0, warning: 0, blocker: 0, pending: 0 };
    for (const check of checks) counts[check.state] += 1;
    return counts;
  }, [checks]);

  // Wild-type 3-letter code for the mutation substitution badge, when the
  // sequence view already knows the target residue.
  const wildTypeResn = (() => {
    if (!mutationRef || !object || !Array.isArray(sequences)) return null;
    const chainView = sequences.find(
      (entry) => entry.objectId === object.id && entry.chain === mutationRef.chain,
    );
    const found = chainView?.residues.find((r) => String(r.resi) === String(mutationRef.resi));
    return found?.resn ? found.resn.toUpperCase() : null;
  })();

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

  const runAction = (action: TmolActionId) => {
    if (!object) return;
    setActiveAction(action);
    if (action === 'score' && capabilities?.protocol === TMOL_PROTOCOL) {
      setMessage(null);
      setError(null);
      void scoreInBackground(object.id)
        .then((outcome) => {
          if (outcome.status === 'error') setError(outcome.message);
          else setMessage(outcome.message);
        })
        .catch((cause: unknown) => setError(String(cause)));
      return;
    }
    const line = actionLine(action);
    if (line) void run(line);
  };

  /** One page of the provider's own job history, through the command layer. */
  const loadJobs = (offset: number, state: string = jobState) => {
    const filter = state ? `, state=${state}` : '';
    return run(`tmol jobs, limit=${JOB_PAGE_SIZE}, offset=${offset}${filter}`);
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

  /** What the resident worker did before it announced itself, as reported. */
  const engineLine = (): { tone: 'ok' | 'danger' | 'muted'; text: string } | null => {
    const worker = capabilities?.workers?.[0];
    if (!worker) return null;
    if (!worker.warmup) {
      return { tone: 'muted', text: `${worker.device} · warm-up not reported` };
    }
    if (!worker.warmup.ok) {
      return {
        tone: 'danger',
        text: `${worker.device} · warm-up failed: ${worker.warmup.error ?? 'unknown reason'}`,
      };
    }
    const processed =
      worker.processed !== null ? ` · ${worker.processed} job${worker.processed === 1 ? '' : 's'}` : '';
    return {
      tone: 'ok',
      text: `${worker.device} · warm-up ${milliseconds(worker.warmup.ms)}${processed}`,
    };
  };

  const engine = engineLine();

  return (
    <ToolPanel toolId={extension.id as ToolId} title={extension.label} icon={extension.icon}>
      <div className="ms-tmol-scope ms-tmol">
        {/* Provider connection & worker status */}
        <section className="ms-tmol__card" aria-label="Provider status">
          <form className="ms-tmol__form" onSubmit={onSaveBackend}>
            <div className="ms-tmol__field-head">
              <label className="ms-field__label" htmlFor="tmol-backend">
                Backend
              </label>
              {configured ? (
                <code className="ms-tmol__host" title={backendUrl}>
                  {backendHost(backendUrl)}
                </code>
              ) : null}
            </div>
            <input
              id="tmol-backend"
              className="ms-input ms-input--mono"
              value={urlDraft}
              placeholder="http://127.0.0.1:8000"
              spellCheck={false}
              onChange={(event) => setUrlDraft(event.target.value)}
            />
            <div className="ms-tmol__btn-row">
              <button
                type="submit"
                className="ms-btn ms-btn--sm ms-btn--primary"
                title="Save backend URL and check capabilities"
                disabled={urlDraft.trim() === backendUrl}
              >
                Save
              </button>
              <button
                type="button"
                className="ms-btn ms-btn--sm"
                title="Re-check backend capabilities"
                disabled={!configured || capabilityState === 'checking'}
                onClick={() => void checkCapabilities()}
              >
                Check
              </button>
              <button
                type="button"
                className="ms-btn ms-btn--sm"
                title="Clear backend URL and disconnect"
                disabled={!configured && urlDraft.trim() === ''}
                onClick={onClearBackend}
              >
                Clear
              </button>
            </div>
          </form>
          <div className="ms-tmol__provider-status">
            <p className="ms-tmol__status" data-tone={status.tone} role="status" title={status.text}>
              <span className="ms-tmol__status-dot" aria-hidden="true">
                <StatusDot
                  variant={
                    status.tone === 'ok' ? 'success' : status.tone === 'danger' ? 'error' : 'neutral'
                  }
                  label={status.tone === 'ok' ? 'Provider online' : status.tone === 'danger' ? 'Provider error' : 'Provider status'}
                />
              </span>
              <span>{status.text}</span>
            </p>
            {engine ? (
              <p
                className="ms-tmol__meta"
                data-tone={engine.tone}
                data-testid="tmol-engine"
                title={engine.text}
              >
                {engine.tone === 'danger' ? (
                  <CircleAlert size={13} aria-hidden="true" />
                ) : engine.tone === 'ok' ? (
                  <Check size={13} aria-hidden="true" />
                ) : null}
                <span>{engine.text}</span>
              </p>
            ) : null}
            {lastResult ? (
              <p
                className="ms-tmol__meta ms-tmol__timing"
                data-tone="muted"
                data-testid="tmol-last-job"
                title={`Last job: parse ${milliseconds(lastResult.parseMs)}, compute ${milliseconds(lastResult.computeMs)}, peak RSS ${formatBytes(lastResult.peakRssBytes)}`}
              >
                <span>
                  last job · parse {milliseconds(lastResult.parseMs)} · compute{' '}
                  {milliseconds(lastResult.computeMs)} · peak {formatBytes(lastResult.peakRssBytes)}
                </span>
              </p>
            ) : null}
          </div>
        </section>

        {/* Active object & preflight readiness */}
        <section className="ms-tmol__card" aria-label="Structure and readiness">
          <div className="ms-tmol__card-head">
            <h3 className="ms-tmol__card-title">Structure &amp; readiness</h3>
            {object?.format && object.format !== 'unknown' ? (
              <Badge
                variant="neutral"
                className="ms-tmol__tag"
                label={object.format === 'mmcif' ? 'mmCIF' : 'PDB'}
              />
            ) : null}
          </div>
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
          {object ? (
            <div className="ms-tmol__object-line" title={Array.isArray(object.chains) ? object.chains.join(', ') : undefined}>
              <span className="ms-tmol__mono">{object.name}</span>
              {typeof object.residueCount === 'number' ? (
                <span className="ms-tmol__mono">{object.residueCount} res</span>
              ) : null}
              {Array.isArray(object.chains) && object.chains.length > 0 ? (
                <span>
                  {object.chains.length === 1 ? 'chain' : 'chains'}{' '}
                  {object.chains.slice(0, 5).join(', ')}
                  {object.chains.length > 5 ? '…' : ''}
                </span>
              ) : null}
            </div>
          ) : null}
          <div className="ms-tmol__inspect-row">
            <button
              type="button"
              className="ms-btn ms-btn--sm"
              title={object ? `Validate ${object.name} on the TMol backend` : 'Load a structure to inspect'}
              disabled={!canRun}
              onClick={() => object && void run(`tmol inspect, ${quoteWord(object.name)}`)}
            >
              Inspect
            </button>
            {object && inspect && inspectObjectId === object.id ? (
              <span
                className="ms-tmol__inspect-summary"
                data-tone={inspect.ok ? 'ok' : 'danger'}
                title="Backend-validated atom and residue counts"
              >
                {inspect.ok ? <Check size={14} aria-hidden="true" /> : <CircleAlert size={14} aria-hidden="true" />}
                <span>
                  {inspect.atomCount} atoms · {inspect.residueCount} residues
                </span>
              </span>
            ) : null}
          </div>

          <div
            className="ms-tmol__preflight-meter"
            title={`Readiness: ${preflightCounts.pass} pass, ${preflightCounts.warning} warning, ${preflightCounts.blocker} fail, ${preflightCounts.pending} pending`}
          >
            <span className="ms-tmol__sr-only">
              {`Readiness: ${preflightCounts.pass} of ${checks.length} checks pass`}
            </span>
            <span className="ms-tmol__preflight-bar" aria-hidden="true">
              {(['pass', 'warning', 'blocker', 'pending'] as const).map((state) =>
                preflightCounts[state] > 0 ? (
                  <span
                    key={state}
                    data-state={state}
                    style={{ flexGrow: preflightCounts[state] }}
                  />
                ) : null,
              )}
            </span>
            <span className="ms-tmol__preflight-count" data-tone={preflightCounts.blocker > 0 ? 'danger' : preflightCounts.warning > 0 ? 'warning' : preflightCounts.pass === checks.length ? 'ok' : 'muted'} aria-hidden="true">
              {preflightCounts.pass}/{checks.length}
            </span>
          </div>

          <ul className="ms-tmol__preflight" data-testid="tmol-preflight" aria-label="Readiness checks">
            {checks.map((check) => (
              <li
                key={check.id}
                className="ms-tmol__check"
                data-state={check.state}
                title={check.detail ?? check.label}
              >
                <span className="ms-tmol__check-icon" aria-hidden="true">
                  {checkIcon(check.state)}
                </span>
                <span className="ms-tmol__check-label">{check.label}</span>
                <span className="ms-tmol__check-badge" aria-hidden="true">
                  {check.state === 'pass'
                    ? 'pass'
                    : check.state === 'warning'
                      ? 'warn'
                      : check.state === 'blocker'
                        ? 'fail'
                        : 'wait'}
                </span>
                {check.detail ? <span className="ms-tmol__sr-only">{check.detail}</span> : null}
              </li>
            ))}
          </ul>

          {object && inspect && inspectObjectId === object.id && !inspect.ok ? (
            <p className="ms-error-text ms-tmol__alert" role="alert">
              <CircleAlert size={16} aria-hidden="true" />
              <span>{inspect.blockers.join(' ') || 'The backend refused this structure.'}</span>
            </p>
          ) : null}
          {object && inspect && inspectObjectId === object.id && inspect.warnings.length > 0 ? (
            <div className="ms-tmol__warnings">
              {inspect.warnings.map((warning) => (
                <p className="ms-tmol__warning" key={warning}>
                  <TriangleAlert size={13} aria-hidden="true" />
                  <span>{warning}</span>
                </p>
              ))}
            </div>
          ) : null}
        </section>

        {/* Active job banner */}
        {job ? (
          <div className="ms-tmol__job" role="status" aria-live="polite" data-state={job.state}>
            <div className="ms-tmol__job-top">
              <span className="ms-tmol__job-pill" data-state={job.state}>
                {job.state === 'running' || job.state === 'queued' ? (
                  <LoaderCircle size={13} className="ms-spin-icon" aria-hidden="true" />
                ) : job.state === 'succeeded' ? (
                  <CheckCircle2 size={13} aria-hidden="true" />
                ) : job.state === 'failed' ? (
                  <CircleAlert size={13} aria-hidden="true" />
                ) : (
                  <Clock3 size={13} aria-hidden="true" />
                )}
                {job.state}
              </span>
              <span className="ms-tmol__job-summary">
                {ACTION_LABEL[job.action]} · {job.state}
                {job.jobId && (
                  <code title={job.jobId}> · {job.jobId.slice(0, 8)}</code>
                )}
                {job.progress !== null ? ` · ${Math.round(job.progress * 100)}%` : ''}
              </span>
            </div>
            <ProgressBar
              className="ms-tmol__progress"
              data-state={job.state}
              data-indeterminate={job.progress === null ? 'true' : undefined}
              label={`${ACTION_LABEL[job.action]} progress`}
              isLabelHidden
              max={100}
              value={job.progress !== null ? Math.round(job.progress * 100) : 0}
              isIndeterminate={job.progress === null}
              variant={job.state === 'failed' ? 'error' : job.state === 'succeeded' ? 'success' : 'accent'}
            />
            {job.message ? <p className="ms-tmol__job-message">{job.message}</p> : null}
            <div className="ms-tmol__job-foot">
              <span
                className="ms-tmol__meta ms-tmol__job-target"
                data-tone="muted"
                title={object ? `Target object: ${object.name}` : undefined}
              >
                {object ? object.name : 'Job in progress'}
              </span>
              <button
                type="button"
                className="ms-btn ms-btn--sm ms-tmol__cancel"
                aria-label="Cancel job"
                title={job.state === 'running' || job.state === 'queued' ? 'Cancel job' : 'Job is not running'}
                disabled={job.state !== 'running' && job.state !== 'queued'}
                onClick={() => cancelActiveTmolJob()}
              >
                <X size={14} aria-hidden="true" />
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        {/* Operation keypad: all six actions stay visible and directly runnable */}
        <section className="ms-tmol__card" aria-label="TMol operations">
          <div className="ms-tmol__card-head">
            <h3 className="ms-tmol__card-title">Operations</h3>
            <span className="ms-tmol__card-meta" title="Rosetta Energy Units (REU)">
              Unit: REU
            </span>
          </div>
          <div className="ms-tmol__actions">
            {TMOL_ACTIONS.map((action) => {
              const meta = ACTION_META[action];
              const Icon = meta.icon;
              const unsupported = Boolean(
                capabilities?.operations.length &&
                  !capabilities.operations.includes(ACTION_OPERATION[action]),
              );
              const disabled =
                !canRun ||
                unsupported ||
                (action === 'mutate' && !mutationReady);
              const reason = !configured
                ? 'Configure a backend to run TMol operations'
                : !object
                  ? 'Load a structure to run TMol operations'
                  : unsupported
                    ? 'This provider does not advertise the operation'
                    : action === 'mutate' && !mutationReady
                      ? 'Enter a residue (e.g. A:25) and a target amino acid below'
                      : `${meta.scope} on ${object?.name ?? ''}`;
              return (
                <button
                  key={action}
                  type="button"
                  className={classNames(
                    'ms-tmol__action',
                    action === 'score' && 'ms-tmol__action--score',
                    activeAction === action && 'is-selected',
                  )}
                  data-tmol-action={action}
                  aria-label={ACTION_LABEL[action]}
                  title={`${meta.hint} · ${reason}`}
                  disabled={disabled}
                  onClick={() => runAction(action)}
                >
                  <span className="ms-tmol__action-label">
                    <Icon size={14} strokeWidth={1.5} aria-hidden="true" />
                    {ACTION_LABEL[action]}
                  </span>
                  {action === 'score' ? (
                    <span className="ms-tmol__action-unit" aria-hidden="true">
                      REU
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </section>

        {/* Typed parameters */}
        <section className="ms-tmol__card" aria-label="Parameters">
          <div className="ms-tmol__card-head">
            <h3 className="ms-tmol__card-title">Parameters</h3>
          </div>

          <details className="ms-tmol-group" open>
            <summary className="ms-tmol-group__summary">
              <span className="ms-tmol__group-label">Run &amp; output</span>
            </summary>
            <div className="ms-tmol__group-body">
              <div className="ms-tmol__grid">
                <label className="ms-field" htmlFor="tmol-seed">
                  <span className="ms-field__label">Seed</span>
                  <input
                    id="tmol-seed"
                    className="ms-input ms-input--sm ms-input--mono"
                    inputMode="numeric"
                    placeholder="1"
                    value={settings.seed ?? ''}
                    onChange={(event) => setSettings({ seed: numeric(event.target.value) })}
                  />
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
            </div>
          </details>

          <details className="ms-tmol-group" open>
            <summary className="ms-tmol-group__summary">
              <span className="ms-tmol__group-label">Minimize &amp; relax</span>
            </summary>
            <div className="ms-tmol__group-body">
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
                    <option value="">Default</option>
                    <option value="cartesian">Cartesian</option>
                    <option value="chi">Chi</option>
                  </select>
                </label>
                <label className="ms-field" htmlFor="tmol-iterations">
                  <span className="ms-field__label">Iterations</span>
                  <input
                    id="tmol-iterations"
                    className="ms-input ms-input--sm ms-input--mono"
                    inputMode="numeric"
                    placeholder="Default"
                    title="Backend default when empty"
                    value={settings.max_iterations ?? ''}
                    onChange={(event) => setSettings({ max_iterations: numeric(event.target.value) })}
                  />
                </label>
                <label className="ms-field" htmlFor="tmol-repeats">
                  <span className="ms-field__label">Relax repeats</span>
                  <input
                    id="tmol-repeats"
                    className="ms-input ms-input--sm ms-input--mono"
                    inputMode="numeric"
                    placeholder="Default"
                    title="Backend default when empty"
                    value={settings.num_repeats ?? ''}
                    onChange={(event) => setSettings({ num_repeats: numeric(event.target.value) })}
                  />
                </label>
                <label className="ms-field" htmlFor="tmol-shell">
                  <span className="ms-field__label">Shell</span>
                  <span className="ms-tmol__input-wrap">
                    <input
                      id="tmol-shell"
                      className="ms-input ms-input--sm ms-input--mono"
                      inputMode="decimal"
                      placeholder="Default"
                      title="Mutation shell radius in Å (backend default when empty)"
                      value={settings.shell_angstrom ?? ''}
                      onChange={(event) => setSettings({ shell_angstrom: numeric(event.target.value) })}
                    />
                    <span className="ms-tmol__unit" aria-hidden="true">
                      Å
                    </span>
                  </span>
                </label>
              </div>
            </div>
          </details>

          <details className="ms-tmol-group" open>
            <summary className="ms-tmol-group__summary">
              <span className="ms-tmol__group-label">Point mutation</span>
            </summary>
            <div className="ms-tmol__group-body">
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
                    className="ms-select ms-select--mono"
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
              {mutationRef && mutationTo ? (
                <div
                  className="ms-tmol__substitution ms-tmol__mut-badge"
                  data-valid="true"
                  title={`Point substitution at chain ${mutationRef.chain}, residue ${mutationRef.resi}: ${wildTypeResn ?? 'WT'} → ${mutationTo}`}
                >
                  <span className="ms-tmol__mut-from">{wildTypeResn ?? 'WT'}</span>
                  <span className="ms-tmol__mut-pos">
                    {mutationRef.chain}:{mutationRef.resi}
                  </span>
                  <ArrowRight size={12} className="ms-tmol__mut-arrow" aria-hidden="true" />
                  <span className="ms-tmol__mut-to">{mutationTo}</span>
                  <span className="ms-tmol__sr-only">
                    {`Substitute ${mutationRef.chain}:${mutationRef.resi} to ${mutationTo}`}
                  </span>
                </div>
              ) : mutationRef ? (
                <div
                  className="ms-tmol__substitution ms-tmol__mut-badge"
                  data-valid="pending"
                  title="Choose a target amino acid in To to complete the substitution"
                >
                  <span className="ms-tmol__mut-from">{wildTypeResn ?? 'WT'}</span>
                  <span className="ms-tmol__mut-pos">
                    {mutationRef.chain}:{mutationRef.resi}
                  </span>
                  <ArrowRight size={12} className="ms-tmol__mut-arrow" aria-hidden="true" />
                  <span className="ms-tmol__mut-to" data-pending="true">
                    ?
                  </span>
                  <span className="ms-tmol__sr-only">Choose a target amino acid in To</span>
                </div>
              ) : mutationResidue.trim() !== '' ? (
                <div
                  className="ms-tmol__substitution ms-tmol__mut-invalid"
                  data-valid="false"
                  title="Use chain:number, e.g. A:25 (insertion codes allowed)."
                >
                  <TriangleAlert size={13} aria-hidden="true" />
                  <span>Format: chain:resi</span>
                  <span className="ms-tmol__sr-only">
                    Use chain:number, e.g. A:25 (insertion codes allowed).
                  </span>
                </div>
              ) : null}
            </div>
          </details>
        </section>

        {error ? (
          <div className="ms-tmol__error-box" role="alert">
            <CircleAlert size={16} aria-hidden="true" />
            <span>{error}</span>
          </div>
        ) : null}
        {message ? <p className="ms-hint ms-tmol__notice">{message}</p> : null}

        {/* Revision graph */}
        <section className="ms-tmol__card" aria-label="Revisions">
          <div className="ms-tmol__section-head">
            <h3 className="ms-tmol__card-title">Revisions</h3>
            <div className="ms-tmol__rev-nav">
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
          {history ? (
            <>
              <div className="ms-tmol__revisions" data-testid="tmol-revisions">
                {tree.map((node) => (
                  <button
                    key={node.revision.index}
                    type="button"
                    className={classNames('ms-tmol__rev', node.position === history.index && 'is-active')}
                    data-tmol-revision={node.revision.index}
                    data-depth={node.depth}
                    style={{ paddingLeft: `calc(var(--ms-space-2) + ${node.depth} * var(--ms-space-3))` }}
                    title={`v${node.revision.index} · ${node.revision.label}${
                      node.revision.parent !== null ? ` · computed from v${node.revision.parent}` : ''
                    }`}
                    onClick={() =>
                      object && void run(`tmol show, ${quoteWord(object.name)}, revision=${node.revision.index}`)
                    }
                  >
                    {node.depth > 0 ? (
                      <span className="ms-tmol__rev-branch" aria-hidden="true">
                        └
                      </span>
                    ) : null}
                    <span className="ms-tmol__rev-id">v{node.revision.index}</span>
                    <span className="ms-tmol__rev-label">{node.revision.label}</span>
                    {node.revision.verified ? (
                      <Check size={13} className="ms-tmol__verified" aria-label="SHA-256 verified" />
                    ) : null}
                  </button>
                ))}
              </div>
              <p className="ms-tmol__foot-meta">
                {tree.length} revision{tree.length === 1 ? '' : 's'}
                {shownRevision !== null ? ` · viewing v${shownRevision}` : ''}
              </p>
            </>
          ) : (
            <p className="ms-hint">No revisions yet.</p>
          )}
        </section>

        {/* Score colour mapping */}
        <section className="ms-tmol__card" aria-label="Score colour">
          <div className="ms-tmol__section-head">
            <h3 className="ms-tmol__card-title">Score colour</h3>
            <div className="ms-tmol__score-actions">
              <button
                type="button"
                className="ms-btn ms-btn--sm"
                title="Colour the structure on 3D canvas by per-residue score"
                disabled={!object || !hasScores}
                onClick={() => object && void run(`tmol color, ${quoteWord(object.name)}`)}
              >
                By score
              </button>
              <button
                type="button"
                className="ms-btn ms-btn--sm"
                title="Remove score colouring from the structure"
                disabled={!object}
                onClick={() => object && void run(`tmol color, off, ${quoteWord(object.name)}`)}
              >
                Clear
              </button>
            </div>
          </div>
          <div
            className="ms-tmol__score-scale"
            role="img"
            aria-label="Score colour scale: blue for stabilising negative scores, neutral grey at zero, red for destabilising positive scores"
          >
            <span className="ms-tmol__score-ramp" aria-hidden="true" />
            <span className="ms-tmol__score-scale-labels" aria-hidden="true">
              <span>Stabilising</span>
              <span>0</span>
              <span>Destabilising</span>
            </span>
          </div>
        </section>

        {object ? (
          <TmolAnalysis
            objectId={object.id}
            objectName={object.name}
            revisionIndex={shownRevision}
          />
        ) : null}

        {/* Provider job history */}
        <section className="ms-tmol__card" aria-label="Provider job history">
          <div className="ms-tmol__card-head">
            <h3 className="ms-tmol__card-title">Provider job history</h3>
          </div>
          <div className="ms-tmol__jobs-bar">
            <select
              id="tmol-jobs-state"
              className="ms-select"
              data-testid="tmol-jobs-state"
              aria-label="Job state filter"
              value={jobState}
              disabled={!configured}
              onChange={(event) => {
                const next = event.target.value;
                setJobState(next);
                void loadJobs(0, next);
              }}
            >
              <option value="">All states</option>
              {TMOL_JOB_STATES.map((state) => (
                <option key={state} value={state}>
                  {state}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="ms-btn ms-btn--sm"
              title="Reload provider job history for this page"
              disabled={!configured}
              onClick={() => void loadJobs(jobPage?.offset ?? 0)}
            >
              <RefreshCw size={13} aria-hidden="true" />
              Refresh
            </button>
          </div>
          {jobPage ? (
            <>
              <div className="ms-tmol__table-wrap">
                <table className="ms-tmol__table" data-testid="tmol-jobs-table">
                  <thead>
                    <tr>
                      <th scope="col">Job</th>
                      <th scope="col">State</th>
                      <th scope="col">Operation</th>
                    </tr>
                  </thead>
                  <tbody>
                    {jobPage.jobs.map((entry) => (
                      <tr key={entry.jobId} title={entry.error ?? entry.jobId}>
                        <td>
                          <code title={entry.jobId}>{entry.jobId.slice(0, 8)}</code>
                        </td>
                        <td data-state={entry.state}>
                          <span className="ms-tmol__job-state-cell">
                            <span className="ms-tmol__status-dot" aria-hidden="true">
                              <StatusDot
                                variant={
                                  entry.state === 'succeeded'
                                    ? 'success'
                                    : entry.state === 'failed'
                                      ? 'error'
                                      : entry.state === 'running' || entry.state === 'queued'
                                        ? 'accent'
                                        : 'neutral'
                                }
                                label={`Job ${entry.state}`}
                                isPulsing={entry.state === 'running'}
                              />
                            </span>
                            <span className="ms-tmol__job-state" data-state={entry.state}>
                              {entry.state}
                              {entry.cacheHit ? ' · cache hit' : ''}
                            </span>
                          </span>
                        </td>
                        <td className="ms-tmol__mono">{entry.operation ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="ms-tmol__pager">
                <button
                  type="button"
                  className="ms-btn ms-btn--sm"
                  aria-label="Previous job page"
                  disabled={jobPage.offset <= 0}
                  onClick={() => void loadJobs(Math.max(0, jobPage.offset - jobPage.limit))}
                >
                  Previous
                </button>
                <button
                  type="button"
                  className="ms-btn ms-btn--sm"
                  aria-label="Next job page"
                  disabled={jobPage.offset + jobPage.jobs.length >= jobPage.total}
                  onClick={() => void loadJobs(jobPage.offset + jobPage.limit)}
                >
                  Next
                </button>
                <span className="ms-tmol__meta ms-tmol__mono" data-tone="muted">
                  {jobPage.jobs.length === 0
                    ? `0 of ${jobPage.total}`
                    : `${jobPage.offset + 1}–${jobPage.offset + jobPage.jobs.length} of ${jobPage.total}`}
                </span>
              </div>
            </>
          ) : (
            <p className="ms-hint">Not read yet.</p>
          )}
        </section>

        {!configured ? (
          <p
            className="ms-tmol__foot-hint"
            title="Point the tool at a TMol provider to enable these actions."
          >
            Set a provider URL above to run jobs.
          </p>
        ) : null}
      </div>
    </ToolPanel>
  );
}
