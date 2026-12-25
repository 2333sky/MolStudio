import { useState, type ReactNode } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Crosshair,
  Download,
  Eye,
  EyeOff,
  Plus,
  Tag,
  Trash2,
  TriangleAlert,
  X,
} from 'lucide-react';
import type { AnalysisResultView } from '@/domain/types';
import { studioApi, useStudio } from '@/stores/studioStore';
import { safeCall } from '@/app/actions';
import { interactionColor } from '@/app/interactionColors';
import { classNames } from '@/app/format';
import './ResultsSection.css';

const RESULT_STATUS: Record<
  AnalysisResultView['status'],
  { label: string; tone: 'success' | 'warning' | 'danger' | 'accent' | 'muted' }
> = {
  ready: { label: 'Ready', tone: 'success' },
  stale: { label: 'Stale', tone: 'warning' },
  running: { label: 'Running', tone: 'accent' },
  error: { label: 'Error', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'muted' },
};

function statusBadgeClass(status: AnalysisResultView['status']): string {
  const tone = RESULT_STATUS[status].tone;
  if (tone === 'muted') return 'ms-badge';
  return `ms-badge ms-badge--${tone}`;
}

/**
 * Interactions rows keep the raw analysis values, so the table formats them
 * here: the distance in Å with two decimals, and the interaction type behind
 * the same color chip Mol* uses for that type in 3D. Every other result
 * renders as plain text.
 */
function resultCell(tool: string, columnKey: string, value: string | number | undefined): ReactNode {
  if (tool === 'interactions') {
    if (columnKey === 'distance' && typeof value === 'number') {
      return `${value.toFixed(2)} Å`;
    }
    if (columnKey === 'interaction' && typeof value === 'string' && value !== '') {
      return (
        <span className="ms-results__type">
          <span
            className="ms-results__type-chip"
            style={{ backgroundColor: interactionColor(value) }}
            aria-hidden="true"
          />
          {value}
        </span>
      );
    }
  }
  return String(value ?? '—');
}

/**
 * Analysis results live in the right panel: a compact result switcher, the
 * active table with per-row focus / selection actions, and the overlay
 * visibility controls for the result's 3D annotation.
 */
export function ResultsSection() {
  const results = useStudio((s) => s.results);
  const activeResultId = useStudio((s) => s.activeResultId);
  const overlays = useStudio((s) => s.overlays);
  const [open, setOpen] = useState(true);

  const active = results.find((r) => r.id === activeResultId) ?? results[0];
  const overlay = active ? overlays.find((o) => o.resultId === active.id) : undefined;

  return (
    <section className="ms-right__section ms-results-section" aria-label="Analysis results">
      <h3 className="ms-results-section__heading">
        <button
          type="button"
          className="ms-section-toggle"
          data-testid="results-toggle"
          aria-expanded={open}
          aria-controls="ms-results-body"
          onClick={() => setOpen((value) => !value)}
        >
          {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          <span className="ms-section-toggle__title">Results</span>
          <span className="ms-section-toggle__count">{results.length}</span>
        </button>
      </h3>
      <div id="ms-results-body" hidden={!open}>
        {!active ? (
          <p className="ms-outliner__empty">
            No results yet — run Measure, Interactions or another analysis and its table appears here.
          </p>
        ) : (
          <div className="ms-results" data-testid="results-panel">
            {results.length > 1 && (
              <div className="ms-results__tabs" role="tablist" aria-label="Analysis results">
                {results.map((result) => (
                  <button
                    key={result.id}
                    type="button"
                    role="tab"
                    aria-selected={result.id === active.id}
                    className={classNames('ms-results__tab', result.id === active.id && 'is-active')}
                    title={result.title}
                    onClick={() => studioApi.setActiveResult(result.id)}
                  >
                    {result.title}
                  </button>
                ))}
              </div>
            )}

            <div className="ms-results__header">
              <div className="ms-results__titles">
                <span className="ms-results__title" title={active.title}>{active.title}</span>
                {active.subtitle && (
                  <span className="ms-results__subtitle" title={active.subtitle}>{active.subtitle}</span>
                )}
              </div>
              {active.status !== 'ready' && (
                <span className={statusBadgeClass(active.status)} title="Result freshness">
                  {RESULT_STATUS[active.status].label}
                </span>
              )}
            </div>

            <div className="ms-results__actions">
              {overlay ? (
                <div className="ms-results__overlay-tools" role="group" aria-label="3D overlay">
                  <button
                    type="button"
                    className="ms-icon-btn ms-icon-btn--sm"
                    aria-label={overlay.visible ? `Hide 3D overlay for ${active.title}` : `Show 3D overlay for ${active.title}`}
                    aria-pressed={overlay.visible}
                    title={overlay.visible ? 'Hide the 3D annotation' : 'Show the 3D annotation'}
                    data-testid="result-overlay-eye"
                    onClick={() => studioApi.toggleOverlay(overlay.id)}
                  >
                    {overlay.visible ? <Eye size={15} /> : <EyeOff size={15} />}
                  </button>
                  {overlay.kind === 'interactions' ? (
                    <button
                      type="button"
                      className="ms-icon-btn ms-icon-btn--sm"
                      aria-label={overlay.showLabels ? 'Hide interaction distance labels' : 'Show interaction distance labels'}
                      aria-pressed={!!overlay.showLabels}
                      title={overlay.showLabels ? 'Hide bond-length labels in 3D' : 'Show bond-length labels in 3D'}
                      data-testid="result-overlay-labels"
                      onClick={() => studioApi.toggleOverlayLabels(overlay.id)}
                    >
                      <Tag size={15} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="ms-icon-btn ms-icon-btn--sm"
                    aria-label={`Remove 3D overlay for ${active.title}`}
                    title="Remove the 3D annotation (keeps this table)"
                    onClick={() => void safeCall(() => studioApi.deleteOverlay(overlay.id))}
                  >
                    <X size={15} />
                  </button>
                </div>
              ) : null}
              <div className="ms-results__export-tools" role="group" aria-label="Export and display">
                <button
                  type="button"
                  className="ms-btn ms-btn--ghost ms-btn--sm"
                  disabled={!active.canExportCsv || active.rows.length === 0}
                  title={active.canExportCsv ? 'Download CSV of this table' : 'CSV export is unavailable for this result'}
                  onClick={() => studioApi.exportResultCsv(active.id)}
                >
                  <Download size={13} />
                  CSV
                </button>
                <button
                  type="button"
                  className="ms-btn ms-btn--ghost ms-btn--sm"
                  disabled={!active.canExportCsv}
                  title={
                    active.canExportCsv
                      ? 'Download this table plus machine columns (engine, cutoffs, both atom ends, unrounded distances) and a manifest for auditing. Not a replay package: coordinates and commands are not included.'
                      : 'Audit export is unavailable for this result'
                  }
                  data-testid="result-export-audit"
                  onClick={() => studioApi.exportResultAudit(active.id)}
                >
                  <Download size={13} />
                  Audit CSV
                </button>
                <button
                  type="button"
                  className="ms-btn ms-btn--ghost ms-btn--sm"
                  disabled={!active.canSaveSelection}
                  title={
                    active.canSaveSelection
                      ? 'Save this result as a named selection'
                      : 'This result has no selection target to save'
                  }
                  onClick={() => void safeCall(() => studioApi.saveResultSelection(active.id))}
                >
                  Save selection
                </button>
                <button
                  type="button"
                  className="ms-btn ms-btn--ghost ms-btn--sm"
                  disabled={!active.canShowSticks}
                  title={
                    active.canShowSticks
                      ? 'Show sticks for the result target'
                      : 'This result has no structure target to show'
                  }
                  onClick={() => void safeCall(() => studioApi.showResultSticks(active.id))}
                >
                  Sticks
                </button>
              </div>
              <button
                type="button"
                className="ms-icon-btn ms-icon-btn--sm ms-results__delete"
                aria-label={`Delete result ${active.title}`}
                title="Delete this result"
                onClick={() => void safeCall(() => studioApi.deleteResult(active.id))}
              >
                <Trash2 size={16} />
              </button>
            </div>

            {active.status === 'stale' && (
              <p className="ms-results__banner">
                <TriangleAlert size={14} />
                Structure or selection changed — re-run the tool to refresh.
              </p>
            )}
            {active.warnings.length > 0 && (
              <ul className="ms-results__warnings">
                {active.warnings.map((warning, index) => (
                  <li key={index}>{warning}</li>
                ))}
              </ul>
            )}

            {active.rows.length === 0 ? (
              <p className="ms-results__empty">No rows matched the analysis thresholds.</p>
            ) : (
              <div className="ms-results__table-wrap">
                <table className="ms-results__table">
                  <thead>
                    <tr>
                      {active.columns.map((col) => (
                        <th key={col.key} className={col.align === 'right' ? 'is-right' : undefined}>
                          {col.label}
                        </th>
                      ))}
                      <th className="is-actions"><span className="ms-sr-only">Actions</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {active.rows.map((row) => (
                      <tr
                        key={row.id}
                        tabIndex={0}
                        className="ms-results__row"
                        onMouseEnter={() => studioApi.highlightResultRow(active.id, row.id)}
                        onMouseLeave={() => studioApi.highlightResultRow(active.id, null)}
                        onFocus={() => studioApi.highlightResultRow(active.id, row.id)}
                        onBlur={() => studioApi.highlightResultRow(active.id, null)}
                        onClick={() => void safeCall(() => studioApi.focusResultRow(active.id, row.id))}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            void safeCall(() => studioApi.focusResultRow(active.id, row.id));
                          }
                        }}
                        aria-label={`Focus row ${row.values[active.columns[0]?.key] ?? row.id}`}
                      >
                        {active.columns.map((col) => {
                          const raw = row.values[col.key];
                          return (
                            <td
                              key={col.key}
                              className={col.align === 'right' ? 'is-right' : undefined}
                              title={typeof raw === 'string' || typeof raw === 'number' ? String(raw) : undefined}
                            >
                              {resultCell(active.tool, col.key, raw)}
                            </td>
                          );
                        })}
                        <td className="is-actions">
                          <div className="ms-results__row-actions">
                            <button
                              type="button"
                              className="ms-icon-btn ms-icon-btn--sm"
                              aria-label="Focus this row in 3D"
                              title="Focus this row in 3D"
                              onClick={(e) => {
                                e.stopPropagation();
                                void safeCall(() => studioApi.focusResultRow(active.id, row.id));
                              }}
                            >
                              <Crosshair size={14} />
                            </button>
                            <button
                              type="button"
                              className="ms-icon-btn ms-icon-btn--sm"
                              aria-label="Add this row to the current selection"
                              title="Add this row to the current selection"
                              onClick={(e) => {
                                e.stopPropagation();
                                void safeCall(() => studioApi.addResultRowToSelection(active.id, row.id));
                              }}
                            >
                              <Plus size={14} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}