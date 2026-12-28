/**
 * Analysis views over the TMol result of one object revision.
 *
 * Every view is a projection of what the provider returned: per-residue
 * energies, weighted terms, gradients, the sparse pair matrix and the
 * convergence trace. Hovering a bar, a cell or a table row highlights the same
 * residue in the table, in the sequence bar and in the structure, so the
 * numbers and the molecule never disagree about which residue is meant.
 *
 * Colours always come from one fixed symmetric scale per view and `scoreColor`
 * (blue stabilising ↔ red destabilising), so a colour means the same magnitude
 * in every bar, every cell, the viewport and every comparison.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CircleAlert,
  Copy,
  Download,
  FileJson,
  Info,
  ShieldCheck,
  TriangleAlert,
} from 'lucide-react';
import { downloadText } from '@/app/fileIo';
import { studioApi } from '@/stores/studioStore';
import { scoreColor } from '@/tmol/colors';
import {
  formatBytes,
  paginate,
  type TmolAnalysisResponse,
  type TmolComparisonRow,
  type TmolSeriesPoint,
} from '@/tmol/analysis';
import { requestAnalysis } from '@/tmol/analysisClient';
import { buildResidueCsv, buildResultJson } from '@/tmol/export';
import { resultKey, useTmolStore } from '@/tmol/store';
import type { TmolComparisonMode } from '@/tmol/types';
import {
  barSlot,
  convergencePoints,
  copyToClipboard,
  divergingBar,
  formatFixed,
  provenanceEntries,
  safeRange,
  shortHash,
} from '@/components/tmol/format';
import './TmolAnalysis.css';

/** Residues per table page; the whole list stays reachable by paging. */
const PAGE_SIZE = 25;
/** Bars drawn in a chart; a longer list is reported, never silently cut. */
const MAX_BARS = 400;
/** Pair-matrix cells listed; the strongest ones are kept. */
const MAX_CELLS = 200;
/** SVG coordinate box of a bar chart. */
const CHART_W = 300;
const CHART_H = 84;
const CENTER_Y = 42;
const HALF = 31;

export interface TmolAnalysisProps {
  objectId: string;
  objectName: string;
  /** Revision of the TMol history on display; null falls back to the last result. */
  revisionIndex?: number | null;
}

function fixed(value: number | null | undefined, digits = 2): string {
  return formatFixed(value, digits);
}

function resultRevisions(results: Record<string, unknown>, objectId: string): number[] {
  return Object.keys(results)
    .filter((key) => key.slice(0, key.lastIndexOf('#')) === objectId)
    .map((key) => Number(key.slice(key.lastIndexOf('#') + 1)))
    .filter((revision) => Number.isInteger(revision) && revision > 0)
    .sort((left, right) => left - right);
}

export default function TmolAnalysis({ objectId, objectName, revisionIndex = null }: TmolAnalysisProps) {
  const scores = useTmolStore((state) => state.scores);
  const results = useTmolStore((state) => state.results);
  const compare = useTmolStore((state) => state.compare);
  const setCompare = useTmolStore((state) => state.setCompare);

  const snapshot =
    revisionIndex !== null
      ? (results[resultKey(objectId, revisionIndex)] ?? null)
      : (scores[objectId] ?? null);
  const result = snapshot?.result ?? null;
  const baseRevision = snapshot?.revisionIndex ?? revisionIndex;

  const [analysis, setAnalysis] = useState<TmolAnalysisResponse | null>(null);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [comparePage, setComparePage] = useState(1);
  const [hovered, setHovered] = useState<number | null>(null);
  const [rangeDraft, setRangeDraft] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimer = useRef<number | null>(null);

  const comparing = compare !== null && compare.objectId === objectId;
  const selected = comparing ? compare.revision : null;
  const range = comparing ? compare.range : null;
  const mode = comparing ? (compare.mode ?? 'exploratory') : 'exploratory';
  const other = selected === null ? null : (results[resultKey(objectId, selected)]?.result ?? null);
  const otherRevisions = useMemo(
    () => resultRevisions(results, objectId).filter((revision) => revision !== baseRevision),
    [results, objectId, baseRevision],
  );

  // Kept out of the view branches below so the controls stay available while a
  // new analysis is being built, instead of vanishing under the pointer.
  const compareControls =
    otherRevisions.length > 0 ? (
      <div className="ms-tmol__compare" aria-label="Revision comparison settings">
        <label className="ms-field" htmlFor="tmol-compare-revision">
          <span className="ms-field__label">Compare with</span>
          <select
            id="tmol-compare-revision"
            className="ms-select"
            data-testid="tmol-compare-revision"
            value={selected === null ? '' : String(selected)}
            onChange={(event) => {
              const text = event.target.value;
              setCompare(text ? { objectId, revision: Number(text), range: null } : null);
            }}
          >
            <option value="">None</option>
            {otherRevisions.map((revision) => (
              <option key={revision} value={revision}>
                v{revision}
              </option>
            ))}
          </select>
        </label>
        <label className="ms-field" htmlFor="tmol-compare-mode">
          <span className="ms-field__label">Comparison</span>
          <select
            id="tmol-compare-mode"
            className="ms-select"
            data-testid="tmol-compare-mode"
            disabled={selected === null}
            value={mode}
            onChange={(event) => {
              if (!comparing || compare === null) return;
              setCompare({ ...compare, mode: event.target.value as TmolComparisonMode });
            }}
          >
            <option value="exploratory">Exploratory</option>
            <option value="controlled">Controlled</option>
          </select>
        </label>
        <label className="ms-field" htmlFor="tmol-compare-range">
          <span className="ms-field__label">Δ scale</span>
          <input
            id="tmol-compare-range"
            className="ms-input ms-input--sm ms-input--mono"
            data-testid="tmol-compare-range"
            inputMode="decimal"
            placeholder="auto"
            disabled={selected === null}
            value={rangeDraft}
            onChange={(event) => {
              const text = event.target.value;
              setRangeDraft(text);
              if (!comparing || compare === null) return;
              const parsed = Number(text.trim());
              setCompare({
                ...compare,
                range: text.trim() !== '' && Number.isFinite(parsed) && parsed > 0 ? parsed : null,
              });
            }}
          />
        </label>
      </div>
    ) : null;

  useEffect(() => {
    let cancelled = false;
    setAnalysis(null);
    setAnalysisError(null);
    void requestAnalysis({ result, other, range, mode }).then(
      (response) => {
        if (!cancelled) setAnalysis(response);
      },
      (cause: unknown) => {
        if (!cancelled) setAnalysisError(cause instanceof Error ? cause.message : String(cause));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [result, other, range, mode]);

  useEffect(
    () => () => {
      // The highlight lives in the session, so a panel closed mid-hover must
      // not leave the residue lit in the structure.
      studioApi.highlightResidues?.(null);
    },
    [],
  );

  useEffect(() => {
    setRangeDraft(range === null ? '' : String(range));
    setComparePage(1);
    // Only when the compared revision changes: typing must not be overwritten.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  const handleCopy = async (id: string, text: string) => {
    const ok = await copyToClipboard(text);
    if (!ok) return;
    setCopiedId(id);
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopiedId(null), 1600);
  };

  if (!result) {
    return (
      <section className="ms-tmol-scope ms-tmol__section ms-tmol-analysis" data-testid="tmol-analysis">
        <div className="ms-tmol__card-head">
          <h3 className="ms-tmol__card-title">Analysis</h3>
        </div>
        <div className="ms-tmol__empty">
          <p className="ms-hint">No TMol result yet.</p>
          <p className="ms-tmol__empty-sub">Run Score to compute per-residue energies and terms.</p>
        </div>
      </section>
    );
  }

  const view = analysis?.view ?? null;
  if (!view) {
    return (
      <section className="ms-tmol-scope ms-tmol__section ms-tmol-analysis" data-testid="tmol-analysis">
        <div className="ms-tmol__card-head">
          <h3 className="ms-tmol__card-title">Analysis</h3>
        </div>
        {analysisError ? (
          <p className="ms-error-text ms-tmol__alert" role="alert" data-testid="tmol-analysis-error">
            {analysisError}
          </p>
        ) : (
          <p className="ms-hint ms-tmol__pending" data-testid="tmol-analysis-pending">
            Building analysis…
          </p>
        )}
        {compareControls}
      </section>
    );
  }

  const energy = view.energy;
  const gradients = view.gradients;
  const matrix = view.matrix;
  const convergence = view.convergence;
  const comparison = analysis?.comparison ?? null;
  const table = paginate(energy, page, PAGE_SIZE);
  const compareTable = comparison ? paginate(comparison.rows, comparePage, PAGE_SIZE) : null;

  const hover = (point: TmolSeriesPoint | null) => {
    setHovered(point ? point.index : null);
    studioApi.highlightResidues?.(
      point ? [{ objectId, chain: point.chain, resi: point.resi }] : null,
    );
  };

  const hoverPair = (a: TmolSeriesPoint | null, b: TmolSeriesPoint | null) => {
    setHovered(null);
    const picked = [a, b].filter((point): point is TmolSeriesPoint => point !== null);
    studioApi.highlightResidues?.(
      picked.length > 0
        ? picked.map((point) => ({ objectId, chain: point.chain, resi: point.resi }))
        : null,
    );
  };

  const hoverRow = (row: TmolComparisonRow | null) => {
    setHovered(null);
    studioApi.highlightResidues?.(
      row ? [{ objectId, chain: row.chain, resi: row.resi }] : null,
    );
  };

  const bars = energy.slice(0, MAX_BARS);
  const energyRange = safeRange(view.energyRange);
  const energySlot = barSlot(bars.length, CHART_W);
  const gradientBars = gradients.slice(0, MAX_BARS);
  const gradientRange = safeRange(view.gradientRange);
  const gradientSlot = barSlot(gradientBars.length, CHART_W);
  const cells = matrix
    ? [...matrix.cells].sort((left, right) => Math.abs(right.value) - Math.abs(left.value)).slice(0, MAX_CELLS)
    : [];
  const pointAt = (index: number): TmolSeriesPoint | null => energy[index] ?? null;
  const hoveredPoint = hovered === null ? null : (energy.find((point) => point.index === hovered) ?? null);

  const provenance = {
    objectName,
    objectId,
    revision: snapshot?.revision ?? null,
    jobId: snapshot?.jobId ?? null,
    exportedAt: new Date().toISOString(),
  };
  const provRows = provenanceEntries(result, snapshot?.jobId ?? null);
  const downgraded = mode === 'controlled' && comparison?.mode === 'exploratory';

  return (
    <section className="ms-tmol-scope ms-tmol__section ms-tmol-analysis" data-testid="tmol-analysis">
      <div className="ms-tmol__card-head">
        <h3 className="ms-tmol__card-title">Analysis</h3>
        <span className="ms-tmol__tag">{result.scoreFunction}</span>
      </div>

      {/* Headline energy readout */}
      <div className="ms-tmol__hero" data-testid="tmol-total-card">
        <div className="ms-tmol__hero-main">
          <span className="ms-tmol__hero-label">Total score</span>
          <span className="ms-tmol__hero-value">
            {fixed(result.totalScore, 2)}
            <span className="ms-tmol__hero-unit">REU</span>
          </span>
        </div>
        <dl className="ms-tmol__hero-meta">
          <div>
            <dt>Operation</dt>
            <dd>{result.operation ?? 'tmol'}</dd>
          </div>
          <div>
            <dt>Compute</dt>
            <dd>{fixed(result.computeMs, 1)} ms</dd>
          </div>
          <div>
            <dt>Peak RSS</dt>
            <dd>{formatBytes(result.peakRssBytes)}</dd>
          </div>
        </dl>
      </div>

      <p className="ms-tmol__meta ms-tmol__summary-line" data-tone="muted" data-testid="tmol-analysis-summary">
        {result.operation ?? 'tmol'} · {result.scoreFunction} · total {fixed(result.totalScore)} ·{' '}
        {result.device ?? 'device unknown'} · seed {result.seed ?? '—'} · tmol{' '}
        {result.tmolVersion ?? '—'} · parse {fixed(result.parseMs, 1)} ms · compute{' '}
        {fixed(result.computeMs, 1)} ms · peak {formatBytes(result.peakRssBytes)}
      </p>

      <div className="ms-tmol__export-row">
        <button
          type="button"
          className="ms-btn ms-btn--sm"
          data-testid="tmol-export-csv"
          onClick={() => {
            const file = buildResidueCsv(result, provenance);
            downloadText(file.filename, file.text, file.mime);
          }}
        >
          <Download size={13} aria-hidden="true" />
          Export residues (CSV)
        </button>
        <button
          type="button"
          className="ms-btn ms-btn--sm"
          data-testid="tmol-export-json"
          onClick={() => {
            const file = buildResultJson(result, provenance);
            downloadText(file.filename, file.text, file.mime);
          }}
        >
          <FileJson size={13} aria-hidden="true" />
          Export result (JSON)
        </button>
      </div>

      <details className="ms-tmol-details" data-testid="tmol-provenance">
        <summary className="ms-tmol-details__summary">
          <span>Provenance &amp; reproducibility</span>
          <span className="ms-tmol-details__meta">
            {result.scoreFunction}
            {result.seed !== null && result.seed !== undefined ? ` · seed ${result.seed}` : ''}
          </span>
        </summary>
        <dl className="ms-tmol__prov">
          {provRows.map((entry) => {
            const copyable = entry.id === 'inputSha256' || entry.id === 'jobId';
            const copied = copiedId === entry.id;
            return (
              <div className="ms-tmol__prov-row" key={entry.id} data-prov={entry.id}>
                <dt>{entry.label}</dt>
                <dd>
                  <code title={entry.copyValue ?? entry.value}>{entry.value}</code>
                  {copyable ? (
                    <button
                      type="button"
                      className="ms-icon-btn ms-tmol__copy"
                      data-testid={`tmol-copy-${entry.id}`}
                      aria-label={`Copy ${entry.label}`}
                      title={copied ? 'Copied' : `Copy ${entry.label}`}
                      onClick={() => void handleCopy(entry.id, entry.copyValue ?? entry.value)}
                    >
                      {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                    </button>
                  ) : null}
                </dd>
              </div>
            );
          })}
          {result.artifacts.map((artifact, index) => (
            <div className="ms-tmol__prov-row" key={`${artifact.name}-${index}`} data-prov="artifact">
              <dt>Artifact</dt>
              <dd>
                <code title={`${artifact.name} · sha256 ${artifact.sha256}`}>
                  {artifact.name} · {shortHash(artifact.sha256, 10)}
                  {artifact.size != null ? ` · ${formatBytes(artifact.size)}` : ''}
                </code>
                <button
                  type="button"
                  className="ms-icon-btn ms-tmol__copy"
                  data-testid={`tmol-copy-artifact-${index}`}
                  aria-label="Copy artifact SHA-256"
                  title="Copy artifact SHA-256"
                  onClick={() => void handleCopy(`artifact-${index}`, artifact.sha256)}
                >
                  {copiedId === `artifact-${index}` ? (
                    <Check size={13} aria-hidden="true" />
                  ) : (
                    <Copy size={13} aria-hidden="true" />
                  )}
                </button>
              </dd>
            </div>
          ))}
        </dl>
      </details>

      {compareControls}

      {comparison ? (
        <section className="ms-tmol__compare-card" aria-label="Revision comparison result">
          <div
            className="ms-tmol__mode-banner"
            data-tone={downgraded ? 'warning' : comparison.mode === 'controlled' && comparison.comparable ? 'ok' : 'muted'}
          >
            {downgraded ? (
              <TriangleAlert size={15} aria-hidden="true" />
            ) : comparison.mode === 'controlled' && comparison.comparable ? (
              <ShieldCheck size={15} aria-hidden="true" />
            ) : (
              <Info size={15} aria-hidden="true" />
            )}
            <div className="ms-tmol__mode-text">
              <strong>
                {downgraded
                  ? 'Downgraded to exploratory'
                  : comparison.mode === 'controlled' && comparison.comparable
                    ? 'Controlled comparison'
                    : 'Exploratory comparison'}
              </strong>
              <span>
                {downgraded
                  ? 'Requested controlled mode could not be guaranteed.'
                  : comparison.comparable
                    ? comparison.mode === 'controlled'
                      ? 'Identical method, parameters and verified numbering.'
                      : 'Differences between methods are listed in notes.'
                    : 'Like-for-like comparison is not valid for this pair.'}
              </span>
            </div>
          </div>

          <p
            className="ms-tmol__meta ms-tmol__method"
            data-tone={comparison.comparable ? 'muted' : 'danger'}
            data-testid="tmol-comparison-method"
          >
            v{baseRevision ?? '?'} vs v{selected} · {comparison.method.scoreFunction} ·{' '}
            {comparison.method.operation ?? 'operation unknown'} · {comparison.mode} · Δ scale ±
            {fixed(comparison.range)} · total {fixed(comparison.totalA)} → {fixed(comparison.totalB)} (Δ{' '}
            {fixed(comparison.totalDelta)})
          </p>

          {comparison.comparable ? null : (
            <p className="ms-error-text ms-tmol__alert" role="alert">
              {comparison.reasons.join(' ')}
            </p>
          )}

          {comparison.comparable ? (
            <div className="ms-tmol__change-stats">
              <div>
                <span className="ms-tmol__change-value">{comparison.change.conformation}</span>
                <span className="ms-tmol__change-label">Conformation</span>
              </div>
              <div>
                <span className="ms-tmol__change-value">{comparison.change.sequence}</span>
                <span className="ms-tmol__change-label">Sequence</span>
              </div>
              <div>
                <span className="ms-tmol__change-value">{comparison.change.added}</span>
                <span className="ms-tmol__change-label">Added</span>
              </div>
              <div>
                <span className="ms-tmol__change-value">{comparison.change.removed}</span>
                <span className="ms-tmol__change-label">Removed</span>
              </div>
            </div>
          ) : null}

          {comparison.notes.length > 0 ? (
            <ul className="ms-tmol__notes">
              {comparison.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          ) : null}
          <p className="ms-tmol__caveat" data-testid="tmol-comparison-caveat">
            {comparison.caveat}
          </p>

          {comparison.comparable && compareTable ? (
            <>
              <div className="ms-tmol__table-wrap">
                <table className="ms-tmol__table" data-testid="tmol-comparison-table">
                  <thead>
                    <tr>
                      <th scope="col">Residue</th>
                      <th scope="col" className="ms-tmol__num">v{baseRevision ?? '?'}</th>
                      <th scope="col" className="ms-tmol__num">v{selected}</th>
                      <th scope="col" className="ms-tmol__num">Δ</th>
                    </tr>
                  </thead>
                  <tbody>
                    {compareTable.items.map((row) => (
                      <tr
                        key={`${row.chain}|${row.resi}`}
                        data-residue={`${row.chain}|${row.resi}`}
                        onPointerEnter={() => hoverRow(row)}
                        onPointerLeave={() => hoverRow(null)}
                      >
                        <td>
                          <span className="ms-tmol__mono">{row.label}</span>
                          {row.kind === 'conformation' ? null : (
                            <span className="ms-tmol__kind" data-change={row.kind}>
                              {' '}
                              ({row.kind === 'sequence' ? `${row.resnA} → ${row.resnB}` : row.kind})
                            </span>
                          )}
                        </td>
                        <td className="ms-tmol__num">{fixed(row.a, 3)}</td>
                        <td className="ms-tmol__num">{fixed(row.b, 3)}</td>
                        <td className="ms-tmol__num">
                          <span className="ms-tmol__delta">
                            <span
                              className="ms-tmol__swatch"
                              style={{ background: row.color }}
                              aria-hidden="true"
                            />
                            {fixed(row.delta, 3)}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="ms-tmol__pager">
                <button
                  type="button"
                  className="ms-btn ms-btn--sm"
                  aria-label="Previous comparison page"
                  disabled={compareTable.page <= 1}
                  onClick={() => setComparePage((current) => Math.max(1, current - 1))}
                >
                  Previous
                </button>
                <button
                  type="button"
                  className="ms-btn ms-btn--sm"
                  aria-label="Next comparison page"
                  disabled={compareTable.page >= compareTable.pages}
                  onClick={() => setComparePage((current) => Math.min(compareTable.pages, current + 1))}
                >
                  Next
                </button>
                <span className="ms-tmol__meta ms-tmol__mono" data-tone="muted">
                  page {compareTable.page} of {compareTable.pages} · {compareTable.total} residues
                </span>
              </div>
            </>
          ) : null}
        </section>
      ) : null}

      <div className="ms-tmol__chart-block">
        <div className="ms-tmol__subhead-row">
          <span className="ms-tmol__subhead">Per-residue energy</span>
          <span className="ms-tmol__axis-legend">
            <i data-tone="neg" /> stabilising <i data-tone="pos" /> destabilising
          </span>
        </div>
        <div className="ms-tmol__chart-frame">
          <svg
            className="ms-tmol-chart"
            viewBox={`0 0 ${CHART_W} ${CHART_H}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={`Per-residue energies for ${energy.length} residues, scale ±${fixed(view.energyRange)}`}
            data-testid="tmol-energy-chart"
          >
            <line x1={0} x2={CHART_W} y1={CENTER_Y - HALF} y2={CENTER_Y - HALF} className="ms-tmol-chart__bound" />
            <line x1={0} x2={CHART_W} y1={CENTER_Y + HALF} y2={CENTER_Y + HALF} className="ms-tmol-chart__bound" />
            {bars.map((point, position) => {
              const bar = divergingBar(point.value, energyRange, CENTER_Y, HALF);
              return (
                <rect
                  key={point.index}
                  x={(position * energySlot.slot + (energySlot.slot - energySlot.width) / 2).toFixed(2)}
                  y={bar.y.toFixed(2)}
                  width={Math.max(0.4, energySlot.width).toFixed(2)}
                  height={bar.height.toFixed(2)}
                  fill={scoreColor(point.value, view.energyRange)}
                  className={hovered === point.index ? 'is-hovered' : undefined}
                  data-index={point.index}
                  onPointerEnter={() => hover(point)}
                  onPointerLeave={() => hover(null)}
                >
                  <title>{`${point.label} · ${String(point.value)} REU`}</title>
                </rect>
              );
            })}
            <line x1={0} x2={CHART_W} y1={CENTER_Y} y2={CENTER_Y} className="ms-tmol-chart__zero" />
          </svg>
          <div className="ms-tmol__chart-axis" aria-hidden="true">
            <span>+{fixed(energyRange)}</span>
            <span>0</span>
            <span>−{fixed(energyRange)}</span>
          </div>
        </div>
        <div className="ms-tmol__readout" data-testid="tmol-energy-readout">
          {hoveredPoint ? (
            <>
              <span className="ms-tmol__readout-res">
                <span
                  className="ms-tmol__swatch"
                  style={{ background: scoreColor(hoveredPoint.value, view.energyRange) }}
                  aria-hidden="true"
                />
                <span className="ms-tmol__mono">{hoveredPoint.label}</span>
              </span>
              <span className="ms-tmol__readout-val" title={`Exact value ${String(hoveredPoint.value)} REU`}>
                {Number.isFinite(hoveredPoint.value) ? String(hoveredPoint.value) : '—'}{' '}
                <small>REU</small>
              </span>
            </>
          ) : (
            <>
              <span>{energy.length} residues · hover a bar to inspect</span>
              <span className="ms-tmol__mono">±{fixed(energyRange)}</span>
            </>
          )}
        </div>
        {energy.length > bars.length ? (
          <p className="ms-hint">
            Chart shows the first {bars.length} of {energy.length} residues; the table pages the rest.
          </p>
        ) : null}
      </div>

      {gradients.length > 0 ? (
        <div className="ms-tmol__chart-block">
          <div className="ms-tmol__subhead-row">
            <span className="ms-tmol__subhead">
              Gradient norm · total {fixed(result.totalGradientNorm)}
            </span>
            <span className="ms-tmol__mono ms-tmol__axis-scale">±{fixed(gradientRange)}</span>
          </div>
          <div className="ms-tmol__chart-frame">
            <svg
              className="ms-tmol-chart"
              viewBox={`0 0 ${CHART_W} ${CHART_H}`}
              preserveAspectRatio="none"
              role="img"
              aria-label={`Per-residue gradient norms, scale ±${fixed(view.gradientRange)}`}
              data-testid="tmol-gradient-chart"
            >
              {gradientBars.map((point, position) => {
                // Gradient norms are magnitudes; draw them upward on a neutral blue scale.
                const bar = divergingBar(Math.abs(point.value), gradientRange, CHART_H - 6, CHART_H - 12);
                return (
                  <rect
                    key={point.index}
                    x={(position * gradientSlot.slot + (gradientSlot.slot - gradientSlot.width) / 2).toFixed(2)}
                    y={bar.y.toFixed(2)}
                    width={Math.max(0.4, gradientSlot.width).toFixed(2)}
                    height={bar.height.toFixed(2)}
                    fill={scoreColor(point.value, view.gradientRange)}
                    data-index={point.index}
                    onPointerEnter={() => hover(point)}
                    onPointerLeave={() => hover(null)}
                  >
                    <title>{`${point.label} · gradient ${String(point.value)}`}</title>
                  </rect>
                );
              })}
            </svg>
          </div>
        </div>
      ) : null}

      {matrix ? (
        <div className="ms-tmol__subgroup">
          <div className="ms-tmol__subhead-row">
            <span className="ms-tmol__subhead">
              Residue pairs · kept {matrix.kept} of {matrix.total}
              {matrix.truncated ? ' (truncated)' : ''}
            </span>
          </div>
          <p className="ms-tmol__meta ms-tmol__mono" data-tone="muted">
            pairs {fixed(matrix.sumPairs)} · intra {fixed(matrix.sumIntra)} · kept{' '}
            {fixed(matrix.sumKept)} · threshold {matrix.threshold} · scale ±{fixed(matrix.maxAbs)}
          </p>
          <div className="ms-tmol__pairs" data-testid="tmol-pair-matrix">
            {cells.map((cell) => (
              <button
                key={`${cell.a}-${cell.b}`}
                type="button"
                className="ms-tmol__pair"
                onPointerEnter={() => hoverPair(pointAt(cell.a), pointAt(cell.b))}
                onPointerLeave={() => hoverPair(null, null)}
                onFocus={() => hoverPair(pointAt(cell.a), pointAt(cell.b))}
                onBlur={() => hoverPair(null, null)}
              >
                <span
                  className="ms-tmol__swatch"
                  style={{ background: cell.color }}
                  aria-hidden="true"
                />
                <span className="ms-tmol__pair-label">{cell.aLabel} ↔ {cell.bLabel}</span>
                <span className="ms-tmol__pair-value">{fixed(cell.value, 3)}</span>
              </button>
            ))}
          </div>
          {matrix.cells.length > cells.length ? (
            <p className="ms-hint">
              Showing the {cells.length} strongest of {matrix.cells.length} kept pairs.
            </p>
          ) : null}
        </div>
      ) : null}

      {convergence ? (
        <div className="ms-tmol__subgroup">
          <span className="ms-tmol__subhead">
            Convergence · {convergence.kind}
            {convergence.truncated ? ' (truncated)' : ''}
          </span>
          <div className="ms-tmol__runs" data-testid="tmol-convergence">
            {convergence.runs.map((run) => {
              const points = convergencePoints(run.points, convergence.maxAbs, 100, 30, HALF);
              return (
                <div className="ms-tmol__run" key={run.index}>
                  <svg
                    className="ms-tmol-chart ms-tmol-chart--run"
                    viewBox="0 0 100 60"
                    preserveAspectRatio="none"
                    role="img"
                    aria-label={`Run ${run.index}: ${run.iterations} iterations, ${run.evaluations} evaluations`}
                  >
                    <polyline points={points} className="ms-tmol-chart__line" />
                    <line x1={0} x2={100} y1={30} y2={30} className="ms-tmol-chart__zero" />
                  </svg>
                  <span className="ms-tmol__run-meta">
                    run {run.index} · {run.iterations} iterations · {run.evaluations} evaluations ·{' '}
                    {fixed(run.start)} → {fixed(run.end)} (Δ {fixed(run.drop)})
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      <div className="ms-tmol__subgroup">
        <span className="ms-tmol__subhead">Weighted terms</span>
        <div className="ms-tmol__table-wrap">
          <table className="ms-tmol__table" data-testid="tmol-terms">
            <thead>
              <tr>
                <th scope="col">Term</th>
                <th scope="col" className="ms-tmol__num">Value</th>
                <th scope="col" className="ms-tmol__num">Weight</th>
              </tr>
            </thead>
            <tbody>
              {view.terms.map((term) => (
                <tr key={term.name}>
                  <td className="ms-tmol__mono">{term.name}</td>
                  <td className="ms-tmol__num">{fixed(term.value, 3)}</td>
                  <td className="ms-tmol__num">{fixed(term.weight, 3)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="ms-tmol__subgroup">
        <div className="ms-tmol__subhead-row">
          <span className="ms-tmol__subhead">
            Residues · page {table.page} of {table.pages} · {table.total} total
          </span>
        </div>
        <div className="ms-tmol__table-wrap">
          <table className="ms-tmol__table" data-testid="tmol-residue-table">
            <thead>
              <tr>
                <th scope="col">Residue</th>
                <th scope="col">Chain</th>
                <th scope="col" className="ms-tmol__num">Score</th>
              </tr>
            </thead>
            <tbody>
              {table.items.map((point) => (
                <tr
                  key={point.index}
                  data-index={point.index}
                  className={hovered === point.index ? 'is-hovered' : undefined}
                  onPointerEnter={() => hover(point)}
                  onPointerLeave={() => hover(null)}
                >
                  <td className="ms-tmol__mono">{point.label}</td>
                  <td className="ms-tmol__mono">{point.chain || '—'}</td>
                  <td className="ms-tmol__num">
                    <span className="ms-tmol__delta">
                      <span
                        className="ms-tmol__swatch"
                        style={{ background: scoreColor(point.value, view.energyRange) }}
                        aria-hidden="true"
                      />
                      {fixed(point.value, 3)}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="ms-tmol__pager">
          <button
            type="button"
            className="ms-btn ms-btn--sm"
            disabled={table.page <= 1}
            onClick={() => setPage((current) => Math.max(1, current - 1))}
          >
            Previous
          </button>
          <button
            type="button"
            className="ms-btn ms-btn--sm"
            disabled={table.page >= table.pages}
            onClick={() => setPage((current) => Math.min(table.pages, current + 1))}
          >
            Next
          </button>
          <span className="ms-tmol__meta ms-tmol__mono" data-tone="muted">
            {table.items.length} shown
          </span>
        </div>
      </div>
    </section>
  );
}
