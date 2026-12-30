/**
 * Self-contained provenance & structure-preparation report section for the
 * Electrostatics rail panel (issue #69).
 *
 * Reads persisted reports from `domain.fieldReports` by the active `fieldKey`
 * passed from `ElectrostaticsPanel`. Display-only palette/range/opacity are read
 * live from `surfaceColoring` and rendered in their own block — never merged into
 * report compute `parameters`.
 */
import { Button, Collapsible } from '@/components/ui';
import { downloadBlob } from '@/app/fileIo';
import {
  electrostaticsReportToJson,
  type ElectrostaticFieldReport,
} from '@/domain/electrostatics';
import { useStudio } from '@/stores/studioStore';
import './ElectrostaticsReportSection.css';

export interface ElectrostaticsReportSectionProps {
  fieldKey: string | null;
}

function fmtVal(v: number | null | undefined): string {
  return v === null || v === undefined || !Number.isFinite(v) ? 'Unknown' : String(v);
}

function fmtVec(v: readonly number[]): string {
  return `[${v.map((n) => Number(n.toFixed(4))).join(', ')}]`;
}

function fmtResidue(chain: string, resSeq: number | string, iCode: string): string {
  return `${chain || '-'}:${String(resSeq)}${iCode || ''}`;
}

function formatParamValue(v: unknown): string {
  if (Array.isArray(v)) return v.map((x) => String(x)).join(', ');
  if (v === null || v === undefined) return 'Unknown';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function ParamLines({ title, params }: { title: string; params: Record<string, unknown> | null }) {
  return (
    <div className="es-report-param-group">
      <span className="es-report-subtitle">{title}</span>
      {!params || Object.keys(params).length === 0 ? (
        <span className="es-report-value" data-unknown="true">Unknown</span>
      ) : (
        <dl className="es-report-kv">
          {Object.entries(params).map(([k, v]) => (
            <div key={k} className="es-report-kv-row">
              <dt>{k}</dt>
              <dd className="es-mono">{formatParamValue(v)}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

function TruncationNote({ shown, total, truncated }: { shown: number; total: number; truncated: boolean }) {
  if (!truncated) return null;
  return (
    <p className="es-report-truncation" data-testid="es-report-truncated">
      Showing first {shown} of {total} entries (truncated).
    </p>
  );
}

function DiffBody({ report }: { report: ElectrostaticFieldReport }) {
  const { diff } = report;
  if (report.sourceKind === 'external-dx') {
    return (
      <>
        <p className="es-muted">Atom matching diff is not available for external .dx grids (source structure unknown).</p>
        <div className="es-report-diff-block" data-testid="es-report-unmatched"><p className="es-muted">Unmatched: Unknown</p></div>
        <div className="es-report-diff-block" data-testid="es-report-renamed"><p className="es-muted">Renamed: Unknown</p></div>
        <div className="es-report-diff-block" data-testid="es-report-added"><p className="es-muted">Added: Unknown</p></div>
        <div className="es-report-diff-block" data-testid="es-report-unverified"><p className="es-muted">Unverified: Unknown</p></div>
      </>
    );
  }
  return (
    <div className="es-report-diff-list">
      <div className="es-report-diff-block" data-testid="es-report-unmatched">
        <h4 className="es-report-h4">Unmatched ({diff.unmatchedTotal})</h4>
        {diff.unmatched.length === 0 ? (
          <p className="es-muted">None</p>
        ) : (
          <ul className="es-report-items">
            {diff.unmatched.map((u, i) => (
              <li key={`${u.chain}:${u.resSeq}${u.iCode}:${u.atomName}:${i}`}>
                <span className="es-mono">{fmtResidue(u.chain, u.resSeq, u.iCode)}</span> · {u.resName} {u.atomName} · {u.atomClass} · {u.reason}
              </li>
            ))}
          </ul>
        )}
        <TruncationNote shown={diff.unmatched.length} total={diff.unmatchedTotal} truncated={diff.unmatchedTruncated} />
      </div>

      <div className="es-report-diff-block" data-testid="es-report-renamed">
        <h4 className="es-report-h4">Renamed ({diff.renamedTotal})</h4>
        {diff.renamed.length === 0 ? (
          <p className="es-muted">None</p>
        ) : (
          <ul className="es-report-items">
            {diff.renamed.map((r, i) => (
              <li key={`${r.chain}:${r.resSeq}${r.iCode}:${r.fromAtomName}:${i}`}>
                <span className="es-mono">{fmtResidue(r.chain, r.resSeq, r.iCode)}</span> · {r.fromResName} {r.fromAtomName} → {r.toResName} {r.toAtomName}
              </li>
            ))}
          </ul>
        )}
        <TruncationNote shown={diff.renamed.length} total={diff.renamedTotal} truncated={diff.renamedTruncated} />
      </div>

      <div className="es-report-diff-block" data-testid="es-report-added">
        <h4 className="es-report-h4">
          Added ({diff.addedTotal}: {diff.addedHydrogenCount} H, {diff.addedHeavyCount} heavy)
        </h4>
        {diff.added.length === 0 ? (
          <p className="es-muted">None</p>
        ) : (
          <ul className="es-report-items">
            {diff.added.map((a, i) => (
              <li key={`${a.chain}:${a.resSeq}${a.iCode}:${a.atomName}:${i}`}>
                <span className="es-mono">{fmtResidue(a.chain, a.resSeq, a.iCode)}</span> · {a.resName} {a.atomName} · {a.isHydrogen ? 'hydrogen' : 'heavy'}
              </li>
            ))}
          </ul>
        )}
        <TruncationNote shown={diff.added.length} total={diff.addedTotal} truncated={diff.addedTruncated} />
      </div>

      <div className="es-report-diff-block" data-testid="es-report-unverified">
        <h4 className="es-report-h4">Unverified ({diff.unverifiedTotal})</h4>
        {diff.unverified.length === 0 ? (
          <p className="es-muted">None</p>
        ) : (
          <ul className="es-report-items">
            {diff.unverified.map((u, i) => (
              <li key={`${u.chain}:${u.resSeq}${u.iCode}:${u.resName}:${i}`}>
                <span className="es-report-badge">{u.componentClass}</span>{' '}
                <span className="es-mono">{fmtResidue(u.chain, u.resSeq, u.iCode)}</span> · {u.resName} ·{' '}
                <strong>{u.status}</strong> (outcome: {u.outcome}) · {u.reason}
              </li>
            ))}
          </ul>
        )}
        <TruncationNote shown={diff.unverified.length} total={diff.unverifiedTotal} truncated={diff.unverifiedTruncated} />
      </div>
    </div>
  );
}

export function ElectrostaticsReportSection({ fieldKey }: ElectrostaticsReportSectionProps) {
  const report = useStudio((st) => (fieldKey ? st.fieldReports?.[fieldKey] ?? null : null));
  const sc = useStudio((st) => st.surfaceColoring);

  const handleExport = () => {
    if (!report || !fieldKey) return;
    const slug = fieldKey.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80) || 'electrostatics-field';
    const blob = new Blob([electrostaticsReportToJson(report)], { type: 'application/json' });
    downloadBlob(`${slug}-provenance-report.json`, blob);
  };

  const matchedLayer = Object.values(sc?.layers ?? {}).find(
    (l) => l.kind === 'electrostatics' && l.fieldKey === fieldKey,
  );
  const displayPalette = matchedLayer?.paletteId ?? null;
  const displayDomain = matchedLayer?.domain ?? null;
  const displayOpacity = matchedLayer?.opacity ?? null;

  return (
    <section className="es-section es-report-section" data-testid="es-report-section" aria-label="Provenance and preparation report">
      <div className="es-report-header">
        <h3 className="es-heading">Provenance report</h3>
        <Button
          size="sm"
          data-testid="es-report-export"
          label="Export report"
          aria-label="Export provenance report as JSON"
          isDisabled={!report}
          onClick={handleExport}
        />
      </div>

      {!report ? (
        <p className="es-muted" data-testid="es-report-empty">
          No provenance report yet — apply a solved grid or import a .dx grid.
        </p>
      ) : (
        <>
          <div className="es-report-source-row">
            <span
              className="es-report-source-badge"
              data-testid="es-report-source"
              data-source-kind={report.sourceKind}
            >
              {report.sourceKind === 'solver' ? 'APBS solver' : 'External .dx (solver provenance unknown)'}
            </span>
            <span className="es-muted es-mono" data-testid="es-report-version">v{report.reportVersion}</span>
          </div>

          <div className="es-report-block" data-testid="es-report-tools">
            <div className="es-report-kv-line"><span>PDB2PQR version: </span><span className="es-mono">{report.tools.pdb2pqr.version ?? 'Unknown'}</span></div>
            <div className="es-report-kv-line"><span>APBS version: </span><span className="es-mono">{report.tools.apbs.version ?? 'Unknown'}</span></div>
          </div>

          <div className="es-report-block" data-testid="es-report-input-summary">
            {report.sourceKind === 'solver' ? (
              <>
                <div>
                  Atoms {fmtVal(report.input.atomCount)} (heavy {fmtVal(report.input.heavyAtomCount)}, H {fmtVal(report.input.hydrogenCount)}) · {fmtVal(report.input.residueCount)} res · {fmtVal(report.input.chainCount)} chains
                </div>
                <div>
                  Prepared {fmtVal(report.prepared.atomCount)} (+H {fmtVal(report.prepared.addedHydrogenCount)}, −heavy {fmtVal(report.prepared.droppedHeavyAtomCount)})
                </div>
                <div className="es-report-sha es-mono" title={report.input.sha256 ?? undefined}>
                  Input sha256: {report.input.sha256 ?? 'Unknown'}
                </div>
              </>
            ) : (
              <>
                <div>Input structure &amp; atom counts: Unknown</div>
                <div>Prepared structure summary &amp; added/dropped counts: Unknown</div>
                <div>Input sha256: Unknown</div>
              </>
            )}
          </div>

          <div className="es-report-block" data-testid="es-report-units">
            <div>
              Units: <span className="es-mono">{report.units.potential}</span> · Length: <span className="es-mono">{report.units.length}</span>
            </div>
            <details className="es-details es-report-geom-details">
              <summary>Grid geometry</summary>
              <div className="es-details-body">
                <div className="es-mono">
                  origin {fmtVec(report.grid.origin)} Å · spacing {fmtVec(report.grid.spacing)} Å · dimensions {fmtVec(report.grid.dimensions)} · voxels {report.grid.voxelCount}
                </div>
                {report.units.note && <p className="es-muted">{report.units.note}</p>}
              </div>
            </details>
          </div>

          <div className="es-report-block" data-testid="es-report-params">
            <span className="es-report-subtitle">Actual compute parameters (canonical)</span>
            <ParamLines title="Preparation (PDB2PQR)" params={report.parameters.prep} />
            <ParamLines title="Solver (APBS)" params={report.parameters.solver} />
          </div>

          <div className="es-report-block" data-testid="es-report-display-params">
            <span className="es-report-subtitle">Display parameters (display-only, never solver inputs)</span>
            <div>
              Palette: <span className="es-mono">{displayPalette ?? 'none (no active surface)'}</span>
              {displayDomain && <> · Range: <span className="es-mono">[{displayDomain[0]}, {displayDomain[1]}] kT/e</span></>}
              {displayOpacity !== null && <> · Opacity: <span className="es-mono">{displayOpacity}</span></>}
            </div>
          </div>

          <div className="es-report-block" data-testid="es-report-warnings">
            <span className="es-report-subtitle">Warnings ({report.warnings.length})</span>
            {report.warnings.length === 0 ? (
              <p className="es-muted">None</p>
            ) : (
              <ul className="es-report-items">
                {report.warnings.map((w, i) => <li key={i}>{w}</li>)}
              </ul>
            )}
          </div>

          <Collapsible trigger="Atom matching and preparation differences" defaultIsOpen>
            <DiffBody report={report} />
          </Collapsible>
        </>
      )}
    </section>
  );
}

export default ElectrostaticsReportSection;
