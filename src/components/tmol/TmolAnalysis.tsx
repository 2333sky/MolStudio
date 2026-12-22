/**
 * Analysis views over the TMol result of one object revision.
 *
 * Every view is a projection of what the provider returned: per-residue
 * energies, weighted terms, gradients, the sparse pair matrix and the
 * convergence trace. Hovering a bar, a cell or a table row highlights the same
 * residue in the table, in the sequence bar and in the structure, so the
 * numbers and the molecule never disagree about which residue is meant.
 *
 * Colours always come from one fixed symmetric scale per view, so a colour
 * means the same magnitude in every bar, every cell and every comparison. The
 * derived views are built in a worker (`requestAnalysis`), so a large result
 * never blocks a frame.
 */
import { useEffect, useMemo, useState } from 'react';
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
import './TmolAnalysis.css';

/** Residues per table page; the whole list stays reachable by paging. */
const PAGE_SIZE = 25;
/** Bars drawn in a chart; a longer list is reported, never silently cut. */
const MAX_BARS = 400;
/** Pair-matrix cells listed; the strongest ones are kept. */
const MAX_CELLS = 200;
/** Half height of a chart in SVG units. */
const HALF = 28;

export interface TmolAnalysisProps {
  objectId: string;
  objectName: string;
  /** Revision of the TMol history on display; null falls back to the last result. */
  revisionIndex?: number | null;
}

function fixed(value: number | null | undefined, digits = 2): string {
  return value === null || value === undefined || !Number.isFinite(value) ? '—' : value.toFixed(digits);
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
      <>
        <span className="ms-field__label">Compare with</span>
        <div className="ms-tmol__row">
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
              className="ms-input ms-input--sm"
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
      </>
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
        // A worker that answers nothing (or never answers) must not leave the
        // panel on "Building analysis…" for good.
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

  if (!result) {
    return (
      <section className="ms-tmol__section" data-testid="tmol-analysis">
        <span className="ms-field__label">Analysis</span>
        <p className="ms-hint">No TMol result yet.</p>
      </section>
    );
  }

  const view = analysis?.view ?? null;
  if (!view) {
    return (
      <section className="ms-tmol__section" data-testid="tmol-analysis">
        <span className="ms-field__label">Analysis</span>
        {analysisError ? (
          <p className="ms-error-text" role="alert" data-testid="tmol-analysis-error">
            {analysisError}
          </p>
        ) : (
          <p className="ms-hint" data-testid="tmol-analysis-pending">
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
  const gradientBars = gradients.slice(0, MAX_BARS);
  const cells = matrix
    ? [...matrix.cells].sort((left, right) => Math.abs(right.value) - Math.abs(left.value)).slice(0, MAX_CELLS)
    : [];
  const pointAt = (index: number): TmolSeriesPoint | null => energy[index] ?? null;

  const provenance = {
    objectName,
    objectId,
    revision: snapshot?.revision ?? null,
    jobId: snapshot?.jobId ?? null,
    exportedAt: new Date().toISOString(),
  };

  return (
    <section className="ms-tmol__section" data-testid="tmol-analysis">
      <span className="ms-field__label">Analysis</span>
      <p className="ms-tmol__meta" data-tone="muted" data-testid="tmol-analysis-summary">
        {result.operation ?? 'tmol'} · {result.scoreFunction} · total {fixed(result.totalScore)} ·{' '}
        {result.device ?? 'device unknown'} · seed {result.seed ?? '—'} · tmol{' '}
        {result.tmolVersion ?? '—'} · parse {fixed(result.parseMs, 1)} ms · compute{' '}
        {fixed(result.computeMs, 1)} ms · peak {formatBytes(result.peakRssBytes)}
      </p>

      <div className="ms-tmol__row">
        <button
          type="button"
          className="ms-btn ms-btn--sm"
          data-testid="tmol-export-csv"
          onClick={() => {
            const file = buildResidueCsv(result, provenance);
            downloadText(file.filename, file.text, file.mime);
          }}
        >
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
          Export result (JSON)
        </button>
      </div>

      {compareControls}

      {comparison ? (
        <>
          <p
            className="ms-tmol__meta"
            data-tone={comparison.comparable ? 'muted' : 'danger'}
            data-testid="tmol-comparison-method"
          >
            v{baseRevision ?? '?'} vs v{selected} · {comparison.method.scoreFunction} ·{' '}
            {comparison.method.operation ?? 'operation unknown'} · {comparison.mode} · Δ scale ±
            {fixed(comparison.range)} · total {fixed(comparison.totalA)} → {fixed(comparison.totalB)} (Δ{' '}
            {fixed(comparison.totalDelta)})
          </p>
          {comparison.comparable ? null : (
            <p className="ms-error-text" role="alert">
              {comparison.reasons.join(' ')}
            </p>
          )}
          {comparison.notes.map((note) => (
            <p className="ms-hint" key={note}>
              {note}
            </p>
          ))}
          <p className="ms-hint" data-testid="tmol-comparison-caveat">
            {comparison.caveat}
          </p>
          {comparison.comparable && compareTable ? (
            <>
              <table className="ms-tmol__table" data-testid="tmol-comparison-table">
                <thead>
                  <tr>
                    <th scope="col">Residue</th>
                    <th scope="col">v{baseRevision ?? '?'}</th>
                    <th scope="col">v{selected}</th>
                    <th scope="col">Δ</th>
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
                        {row.label}
                        {row.kind === 'conformation' ? null : (
                          <span className="ms-hint" data-change={row.kind}>
                            {' '}
                            ({row.kind === 'sequence' ? `${row.resnA} → ${row.resnB}` : row.kind})
                          </span>
                        )}
                      </td>
                      <td className="ms-tmol__num">{fixed(row.a, 3)}</td>
                      <td className="ms-tmol__num">{fixed(row.b, 3)}</td>
                      <td className="ms-tmol__num">
                        <span
                          className="ms-tmol__swatch"
                          style={{ background: row.color }}
                          aria-hidden="true"
                        />{' '}
                        {fixed(row.delta, 3)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="ms-tmol__row">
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
                <span className="ms-tmol__meta" data-tone="muted">
                  page {compareTable.page} of {compareTable.pages} · {compareTable.total} residues
                </span>
              </div>
            </>
          ) : null}
        </>
      ) : null}

      <span className="ms-field__label">Per-residue energy</span>
      <svg
        className="ms-tmol-chart"
        viewBox={`0 0 ${Math.max(bars.length, 1) * 4} 60`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`Per-residue energies for ${energy.length} residues, scale ±${fixed(view.energyRange)}`}
        data-testid="tmol-energy-chart"
      >
        {bars.map((point, position) => {
          const height = Math.max(1, (Math.abs(point.value) / view.energyRange) * HALF);
          return (
            <rect
              key={point.index}
              x={position * 4}
              y={point.value >= 0 ? 30 - height : 30}
              width={3}
              height={height}
              fill={scoreColor(point.value, view.energyRange)}
              data-index={point.index}
              onPointerEnter={() => hover(point)}
              onPointerLeave={() => hover(null)}
            />
          );
        })}
        <line x1={0} x2={Math.max(bars.length, 1) * 4} y1={30} y2={30} className="ms-tmol-chart__zero" />
      </svg>
      {energy.length > bars.length ? (
        <p className="ms-hint">
          Chart shows the first {bars.length} of {energy.length} residues; the table pages the rest.
        </p>
      ) : null}

      {gradients.length > 0 ? (
        <>
          <span className="ms-field__label">
            Gradient norm · total {fixed(result.totalGradientNorm)}
          </span>
          <svg
            className="ms-tmol-chart"
            viewBox={`0 0 ${Math.max(gradientBars.length, 1) * 4} 60`}
            preserveAspectRatio="none"
            role="img"
            aria-label={`Per-residue gradient norms, scale ±${fixed(view.gradientRange)}`}
            data-testid="tmol-gradient-chart"
          >
            {gradientBars.map((point, position) => {
              const height = Math.max(1, (Math.abs(point.value) / view.gradientRange) * HALF);
              return (
                <rect
                  key={point.index}
                  x={position * 4}
                  y={30 - height}
                  width={3}
                  height={height}
                  fill={scoreColor(point.value, view.gradientRange)}
                  data-index={point.index}
                  onPointerEnter={() => hover(point)}
                  onPointerLeave={() => hover(null)}
                />
              );
            })}
            <line
              x1={0}
              x2={Math.max(gradientBars.length, 1) * 4}
              y1={30}
              y2={30}
              className="ms-tmol-chart__zero"
            />
          </svg>
        </>
      ) : null}

      {matrix ? (
        <>
          <span className="ms-field__label">
            Residue pairs · kept {matrix.kept} of {matrix.total}
            {matrix.truncated ? ' (truncated)' : ''}
          </span>
          <p className="ms-tmol__meta" data-tone="muted">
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
                <span className="ms-tmol__pair-label">
                  {cell.aLabel} ↔ {cell.bLabel}
                </span>
                <span className="ms-tmol__pair-value">{fixed(cell.value, 3)}</span>
              </button>
            ))}
          </div>
          {matrix.cells.length > cells.length ? (
            <p className="ms-hint">
              Showing the {cells.length} strongest of {matrix.cells.length} kept pairs.
            </p>
          ) : null}
        </>
      ) : null}

      {convergence ? (
        <>
          <span className="ms-field__label">
            Convergence · {convergence.kind}
            {convergence.truncated ? ' (truncated)' : ''}
          </span>
          <div className="ms-tmol__runs" data-testid="tmol-convergence">
            {convergence.runs.map((run) => {
              const lastStep = run.points[run.points.length - 1]?.[0] ?? 1;
              const points = run.points
                .map(([step, best]) => {
                  const x = lastStep > 0 ? (step / lastStep) * 100 : 0;
                  const y = 30 - (best / convergence.maxAbs) * HALF;
                  return `${x.toFixed(2)},${y.toFixed(2)}`;
                })
                .join(' ');
              return (
                <div className="ms-tmol__run" key={run.index}>
                  <svg
                    className="ms-tmol-chart"
                    viewBox="0 0 100 60"
                    preserveAspectRatio="none"
                    role="img"
                    aria-label={`Run ${run.index}: ${run.iterations} iterations, ${run.evaluations} evaluations`}
                  >
                    <polyline points={points} className="ms-tmol-chart__line" />
                    <line x1={0} x2={100} y1={30} y2={30} className="ms-tmol-chart__zero" />
                  </svg>
                  <span className="ms-tmol__meta" data-tone="muted">
                    run {run.index} · {run.iterations} iterations · {run.evaluations} evaluations ·{' '}
                    {fixed(run.start)} → {fixed(run.end)} (Δ {fixed(run.drop)})
                  </span>
                </div>
              );
            })}
          </div>
        </>
      ) : null}

      <span className="ms-field__label">Weighted terms</span>
      <table className="ms-tmol__table" data-testid="tmol-terms">
        <thead>
          <tr>
            <th scope="col">Term</th>
            <th scope="col">Value</th>
            <th scope="col">Weight</th>
          </tr>
        </thead>
        <tbody>
          {view.terms.map((term) => (
            <tr key={term.name}>
              <td>{term.name}</td>
              <td className="ms-tmol__num">{fixed(term.value, 3)}</td>
              <td className="ms-tmol__num">{fixed(term.weight, 3)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <span className="ms-field__label">
        Residues · page {table.page} of {table.pages} · {table.total} total
      </span>
      <table className="ms-tmol__table" data-testid="tmol-residue-table">
        <thead>
          <tr>
            <th scope="col">Residue</th>
            <th scope="col">Chain</th>
            <th scope="col">Score</th>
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
              <td>{point.label}</td>
              <td>{point.chain || '—'}</td>
              <td className="ms-tmol__num">{fixed(point.value, 3)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="ms-tmol__row">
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
      </div>
    </section>
  );
}
