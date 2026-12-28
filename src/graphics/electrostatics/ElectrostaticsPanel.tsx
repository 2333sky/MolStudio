/**
 * Electrostatic potential surface rail panel (PR-E4b, issue #22 §3 Phase 4).
 *
 * - Real APBS potential via PDB2PQR + APBS service only; never atom-charge or
 *   Coulomb approximations. Solver unavailable -> explicit prerequisite banner
 *   (`es-prerequisite`), Calculate disabled, surface colors untouched.
 * - Palette/range changes recolor the existing surface grid with ZERO new
 *   solver jobs. `Cancel` calls `/cancel` + aborts. `Clear` restores prior
 *   surface colors, domain overpaint and representation masks.
 * - External `.dx` import works without a solver, labelled explicitly as
 *   user-imported with a bounding-box confirmation gate.
 */
import { useEffect, useMemo, useState, type ChangeEvent } from 'react';
import {
  paletteCssGradient,
  palettePolarityText,
  legendTickLabels,
  formatRangeLabel,
  type PaletteId,
} from './palette';
import { gridBoundingBox } from './sampling';
import {
  DEFAULT_SOLVER_URL,
  useElectrostaticsStore,
  type AppliedElectrostatics,
} from './store';
import {
  EXTERNAL_DX_PROVENANCE,
  STALE_PARAMS_MESSAGE,
  applyExternalDxImport,
  cancelElectrostaticsCalculation,
  checkElectrostaticsSolver,
  clearElectrostaticsSurface,
  hasParameterDrift,
  prepareExternalDxImport,
  recolorElectrostaticsDisplay,
  runElectrostaticsCalculation,
  watchElectrostaticsStructureChanges,
} from './controller';
import { defaultElectrostaticsRuntime, type ElectrostaticsRuntime } from './runtime';
import './ElectrostaticsPanel.css';

export interface ElectrostaticsPanelProps {
  runtime?: ElectrostaticsRuntime;
  onClose?: () => void;
}

export function readFileAsText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('Failed to read .dx file.'));
    reader.readAsText(file);
  });
}

function cleanVersion(v: unknown, fallback = 'unknown'): string {
  return typeof v === 'string' && v.trim() && v !== 'undefined' ? v : fallback;
}

export function ElectrostaticsLegend({
  applied,
  themeAttached,
}: {
  applied: AppliedElectrostatics;
  themeAttached: boolean;
}) {
  const { grid } = applied;
  const ticks = legendTickLabels(applied.rangeR);
  const gradient = paletteCssGradient(applied.paletteId);
  const polarity = palettePolarityText(applied.paletteId, applied.rangeR);
  const isExternal = applied.sourceKind === 'external-dx';
  const prov = grid.provenance ?? {};
  const apbsVersion = cleanVersion(applied.apbsVersion ?? grid.solver?.version);
  const pdb2pqrVersion = cleanVersion(
    applied.pdb2pqrVersion ?? (typeof prov.pdb2pqrVersion === 'string' ? prov.pdb2pqrVersion : null),
  );
  const forcefield = cleanVersion(grid.prepParams?.forcefield);
  const phValue = grid.prepParams?.ph;
  const phText = typeof phValue === 'number' && Number.isFinite(phValue) ? String(phValue) : 'unknown';
  const dropText =
    typeof grid.prepParams?.dropWater === 'boolean' ? (grid.prepParams.dropWater ? 'yes' : 'no') : 'unknown';
  const apbsInput = typeof prov.apbsInput === 'string' ? prov.apbsInput : '';
  const apbsArgv = Array.isArray(prov.apbsArgv) ? prov.apbsArgv.join(' ') : '';

  return (
    <section
      className="es-legend"
      data-testid="electrostatics-legend"
      data-job-id={applied.jobId ?? ''}
      data-cache-key={grid.cacheKey}
      data-units={grid.units}
      data-range-r={String(applied.rangeR)}
      data-palette={applied.paletteId}
      data-source-kind={applied.sourceKind}
      data-theme-attached={String(themeAttached)}
    >
      <h3 className="es-legend-title">Electrostatic potential</h3>
      <div
        className="es-legend-swatch"
        data-testid="electrostatics-legend-swatch"
        style={{ background: gradient }}
      />
      <div className="es-legend-ticks" aria-hidden="true">
        <span data-testid="es-legend-min">{ticks.min}</span>
        <span data-testid="es-legend-mid">{ticks.mid}</span>
        <span data-testid="es-legend-max">{ticks.max}</span>
      </div>
      <div data-testid="electrostatics-legend-range">
        Range: {ticks.min} to {ticks.max} <span data-testid="electrostatics-legend-units">{grid.units}</span> (midpoint {ticks.mid})
      </div>
      <div data-testid="electrostatics-legend-polarity">{polarity}</div>
      <div className="es-muted">
        Midpoint 0 {grid.units} is neutral (white). Values beyond {ticks.min} and {ticks.max} {grid.units} are clamped to the endpoint colors.
      </div>
      {!themeAttached && (
        <div className="es-banner" role="status">
          Theme detached — surface currently uses domain colors.
        </div>
      )}
      <div className="es-muted" data-testid="electrostatics-legend-params">
        {isExternal
          ? `${forcefield} prep · grid params recorded from import`
          : `APBS ${apbsVersion} · pdie ${String(grid.solver.parameters.pdie ?? 'unknown')} · sdie ${String(grid.solver.parameters.sdie ?? 'unknown')} · I ${String(grid.solver.parameters.ionicStrength ?? 'unknown')} M`}
      </div>
      <div data-testid="electrostatics-legend-provenance">
        {isExternal ? (
          <>
            <div><strong>Source:</strong> {EXTERNAL_DX_PROVENANCE}</div>
            <div className="es-muted">
              File: {applied.fileName ?? 'pot.dx'} · solver/protonation provenance is not asserted for imported grids.
            </div>
          </>
        ) : (
          <>
            <div>Calculated via solver service: APBS {apbsVersion} · PDB2PQR {pdb2pqrVersion}</div>
            <div className="es-muted">
              Forcefield {forcefield} · pH {phText} · drop water {dropText} · target fingerprint {applied.structureFingerprint.slice(0, 19)}…
            </div>
          </>
        )}
      </div>
      <details className="es-advanced" data-testid="electrostatics-legend-apbs-input">
        <summary>APBS input, argv and parameters</summary>
        {isExternal ? (
          <p className="es-muted">External grid: no APBS run was executed or recorded by this session.</p>
        ) : (
          <>
            <div className="es-muted">APBS input (.in)</div>
            <pre className="es-pre">{apbsInput || 'APBS .in text not included in snapshot'}</pre>
            <div className="es-muted">APBS argv</div>
            <pre className="es-pre">{apbsArgv || 'argv not provided'}</pre>
          </>
        )}
        <div className="es-muted">Prep parameters</div>
        <pre className="es-pre">{JSON.stringify(grid.prepParams)}</pre>
        <div className="es-muted">Solver parameters</div>
        <pre className="es-pre">{JSON.stringify(grid.solver.parameters)}</pre>
      </details>
      <div className="es-muted es-mono" data-testid="electrostatics-legend-cachekey" title={grid.cacheKey}>
        cacheKey: {grid.cacheKey.slice(0, 12)}…
      </div>
    </section>
  );
}

export function ElectrostaticsPanel({ runtime = defaultElectrostaticsRuntime }: ElectrostaticsPanelProps) {
  const s = useElectrostaticsStore();
  const [objects, setObjects] = useState(() => runtime.listObjects());
  const [dxConfirmed, setDxConfirmed] = useState(false);
  const [dxFileError, setDxFileError] = useState<string | null>(null);

  useEffect(() => {
    setObjects(runtime.listObjects());
    const unsub = runtime.subscribeObjects?.(() => setObjects(runtime.listObjects()));
    return unsub ? unsub : undefined;
  }, [runtime]);

  // Auto-check solver on mount and whenever solver URL/token changes (debounced).
  useEffect(() => {
    const timer = setTimeout(() => {
      void checkElectrostaticsSolver();
    }, 200);
    return () => clearTimeout(timer);
  }, [s.solverUrl, s.solverToken]);

  useEffect(() => watchElectrostaticsStructureChanges(runtime), [runtime]);

  const targetObjectId =
    s.targetObjectId && objects.some((o) => o.objectId === s.targetObjectId)
      ? s.targetObjectId
      : (objects[0]?.objectId ?? null);

  useEffect(() => {
    if (targetObjectId && s.targetObjectId !== targetObjectId) {
      s.setTargetObjectId(targetObjectId);
    }
  }, [targetObjectId, s.targetObjectId, s.setTargetObjectId]);

  const targetObj = objects.find((o) => o.objectId === targetObjectId);
  const targetFingerprint = useMemo(() => {
    if (!targetObjectId) return null;
    try {
      return runtime.getFingerprint(targetObjectId);
    } catch {
      return null;
    }
  }, [runtime, targetObjectId, targetObj?.revision]);

  const solverAvailable = s.solverStatus === 'available' && s.capabilities?.available === true;
  const solverProblem = s.solverStatus === 'unavailable' || s.solverStatus === 'unreachable';
  const running =
    s.jobStatus === 'submitting' || s.jobStatus === 'queued' || s.jobStatus === 'running';

  const parameterDrift = s.applied ? hasParameterDrift(s.applied) : false;
  const staleBanner = s.staleInfo ?? (parameterDrift ? STALE_PARAMS_MESSAGE : null);

  const handleCalculate = () => {
    void runElectrostaticsCalculation({ runtime });
  };

  const handleDxChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    setDxFileError(null);
    if (!file) return;
    try {
      const text = await readFileAsText(file);
      const res = prepareExternalDxImport(text, file.name, runtime);
      if (!res.ok) setDxFileError(res.error ?? 'Invalid OpenDX grid.');
      else setDxConfirmed(false);
    } catch (err) {
      setDxFileError(err instanceof Error ? err.message : String(err));
    } finally {
      // Allow re-importing the same file later.
      e.target.value = '';
    }
  };

  const handleApplyDx = async () => {
    const res = await applyExternalDxImport(true, runtime);
    if (res.ok) setDxConfirmed(false);
  };

  const numInput = (value: number) => (Number.isFinite(value) ? value : '');
  const onNum = (setter: (v: number) => void) => (e: ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    setter(raw === '' ? Number.NaN : Number(raw));
  };

  const pendingBox = s.pendingExternal ? gridBoundingBox(s.pendingExternal.grid) : null;

  return (
    <div className="es-panel" data-testid="electrostatics-panel">
      {/* Solver connection */}
      <section className="es-section" aria-label="Solver connection">
        <h3 className="es-heading">APBS solver service</h3>
        <div className="es-row">
          <label htmlFor="es-solver-url">Solver URL</label>
          <input
            id="es-solver-url"
            data-testid="es-solver-url"
            type="text"
            value={s.solverUrl}
            placeholder={DEFAULT_SOLVER_URL}
            onChange={(e) => s.setSolverUrl(e.target.value)}
          />
        </div>
        <div className="es-row">
          <label htmlFor="es-solver-token">Bearer token (only if ES_TOKEN enabled)</label>
          <input
            id="es-solver-token"
            data-testid="es-solver-token"
            type="password"
            value={s.solverToken}
            onChange={(e) => s.setSolverToken(e.target.value)}
          />
        </div>
        <button
          type="button"
          data-testid="es-check-solver"
          disabled={s.solverStatus === 'checking'}
          onClick={() => void checkElectrostaticsSolver()}
        >
          {s.solverStatus === 'checking' ? 'Checking solver…' : 'Check solver'}
        </button>
        {s.solverStatusMessage && (
          <p className="es-status" data-testid="es-solver-status" data-status={s.solverStatus}>
            {s.solverStatusMessage}
          </p>
        )}
      </section>

      {/* AC6 prerequisite state */}
      {solverProblem && (
        <div className="es-banner" data-testid="es-prerequisite" role="status">
          <strong>
            {s.solverStatus === 'unreachable'
              ? 'Electrostatics solver is unreachable'
              : 'Electrostatic potential prerequisites missing'}
          </strong>
          <div>
            Electrostatic potential requires a running PDB2PQR + APBS service. Install and start it per{' '}
            <code>services/electrostatics/README.md</code> (for example:{' '}
            <code>python -m uvicorn server:app --app-dir services/electrostatics --host 127.0.0.1 --port 8795</code>
            ), then click <strong>Check solver</strong>.
          </div>
          {s.capabilities && s.capabilities.missing.length > 0 && (
            <div>Missing: <span className="es-mono">{s.capabilities.missing.join(', ')}</span></div>
          )}
          {(s.capabilities?.reasons?.length ?? 0) > 0 && (
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {s.capabilities!.reasons.map((r, i) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
          )}
          {s.solverStatus === 'unreachable' && s.solverStatusMessage && (
            <div className="es-muted">{s.solverStatusMessage}</div>
          )}
          <div>
            Surface colors are unchanged. MolStudio never substitutes atom-charge or Coulomb approximations for electrostatic potential.
            You can still import a real <code>.dx</code> grid below.
          </div>
        </div>
      )}

      {/* External .dx import (works with or without solver) */}
      <section className="es-section" aria-label="Import OpenDX grid">
        <h3 className="es-heading">External OpenDX grid</h3>
        <div className="es-row">
          <label htmlFor="es-dx-file">Import .dx</label>
          <input
            id="es-dx-file"
            data-testid="es-dx-input"
            type="file"
            accept=".dx,text/plain"
            onChange={(e) => void handleDxChange(e)}
          />
          <span className="es-muted">
            Imports an OpenDX potential grid in kT/e (Angstrom lengths) without running APBS. Labeled as user-imported, not solver output.
          </span>
        </div>
        {s.pendingExternal && (
          <div className="es-banner" data-testid="es-dx-banner">
            <strong>Review external grid before applying</strong>
            <div>
              File <code>{s.pendingExternal.fileName}</code> · origin [{s.pendingExternal.origin.map((n) => Number(n.toFixed(3))).join(', ')}] Å · dimensions [{s.pendingExternal.dimensions.join(', ')}]
            </div>
            <div className="es-muted es-mono" data-testid="es-dx-fingerprint">
              Target structure fingerprint: {s.pendingExternal.grid.structureFingerprint}
            </div>
            {pendingBox && (
              <div className="es-muted">
                Box max [{pendingBox.max.map((n) => Number(n.toFixed(3))).join(', ')}] Å · covers {(s.pendingExternal.boxFraction * 100).toFixed(1)}% of structure bounding box.
              </div>
            )}
            <div>{s.pendingExternal.warning}</div>
            {s.pendingExternal.boxFraction < 0.95 && (
              <div><strong>Warning:</strong> Grid box does not fully cover the structure bounding box; out-of-box vertices are clamped to grid edges.</div>
            )}
            <div className="es-check-row">
              <input
                id="es-dx-confirm"
                data-testid="es-dx-confirm"
                type="checkbox"
                checked={dxConfirmed}
                onChange={(e) => setDxConfirmed(e.target.checked)}
              />
              <label htmlFor="es-dx-confirm">Grid matches loaded structure</label>
            </div>
            <div className="es-btn-row" style={{ gridTemplateColumns: '1fr 1fr' }}>
              <button type="button" data-testid="es-dx-apply" disabled={!dxConfirmed} onClick={() => void handleApplyDx()}>
                Apply grid
              </button>
              <button
                type="button"
                data-testid="es-dx-discard"
                onClick={() => {
                  s.setPendingExternal(null);
                  setDxConfirmed(false);
                }}
              >
                Discard
              </button>
            </div>
          </div>
        )}
        {dxFileError && (
          <div className="es-error" data-testid="es-dx-error">
            <strong>INVALID_GRID</strong>: {dxFileError}
          </div>
        )}
      </section>

      {/* Target structure */}
      <section className="es-section" aria-label="Target structure">
        <h3 className="es-heading">Target structure</h3>
        {objects.length === 0 ? (
          <p className="es-muted" data-testid="es-no-structure">Load a protein PDB structure first (e.g. 1CRN).</p>
        ) : (
          <>
            <div className="es-row">
              <label htmlFor="es-target-object">Structure object</label>
              <select
                id="es-target-object"
                data-testid="es-target-object"
                value={targetObjectId ?? ''}
                onChange={(e) => s.setTargetObjectId(e.target.value || null)}
              >
                {objects.map((o) => (
                  <option key={o.objectId} value={o.objectId}>
                    {o.name} ({o.atomCount} atoms)
                  </option>
                ))}
              </select>
            </div>
            <div className="es-muted" data-testid="es-structure-info">
              {targetObj?.name} · {targetObj?.atomCount} atoms · frame: PDB Angstrom (Mol* source coordinates)
            </div>
            {targetFingerprint && (
              <div className="es-muted es-mono" data-testid="es-structure-fingerprint" title={targetFingerprint} data-fingerprint={targetFingerprint}>
                {targetFingerprint.slice(0, 24)}…
              </div>
            )}
          </>
        )}
      </section>

      {/* Preparation & solver parameters */}
      <section className="es-section" aria-label="Preparation parameters">
        <h3 className="es-heading">PDB2PQR preparation</h3>
        <div className="es-grid-2">
          <div className="es-row">
            <label htmlFor="es-forcefield">Forcefield</label>
            <select
              id="es-forcefield"
              data-testid="es-forcefield"
              value={s.forcefield}
              onChange={(e) => s.setForcefield(e.target.value as 'AMBER' | 'CHARMM' | 'PARSE')}
            >
              <option value="AMBER">AMBER</option>
              <option value="CHARMM">CHARMM</option>
              <option value="PARSE">PARSE</option>
            </select>
          </div>
          <div className="es-row">
            <label htmlFor="es-ph">pH</label>
            <input
              id="es-ph"
              data-testid="es-ph"
              type="number"
              step="0.1"
              min="0"
              max="14"
              value={numInput(s.ph)}
              onChange={onNum(s.setPh)}
            />
          </div>
        </div>
        <div className="es-check-row">
          <input
            id="es-drop-water"
            data-testid="es-drop-water"
            type="checkbox"
            checked={s.dropWater}
            onChange={(e) => s.setDropWater(e.target.checked)}
          />
          <label htmlFor="es-drop-water">Drop water (PDB2PQR --drop-water)</label>
        </div>
      </section>

      <section className="es-section" aria-label="APBS solver parameters">
        <h3 className="es-heading">APBS parameters</h3>
        <div className="es-grid-2">
          <div className="es-row">
            <label htmlFor="es-pdie">pdie (protein dielectric)</label>
            <input
              id="es-pdie"
              data-testid="es-pdie"
              type="number"
              step="0.5"
              min="0.1"
              value={numInput(s.pdie)}
              onChange={onNum((v) => s.setSolverNumber('pdie', v))}
            />
          </div>
          <div className="es-row">
            <label htmlFor="es-sdie">sdie (solvent dielectric)</label>
            <input
              id="es-sdie"
              data-testid="es-sdie"
              type="number"
              step="0.01"
              min="0.1"
              value={numInput(s.sdie)}
              onChange={onNum((v) => s.setSolverNumber('sdie', v))}
            />
          </div>
          <div className="es-row">
            <label htmlFor="es-ionic-strength">Ionic strength (M)</label>
            <input
              id="es-ionic-strength"
              data-testid="es-ionic-strength"
              type="number"
              step="0.01"
              min="0"
              max="10"
              value={numInput(s.ionicStrength)}
              onChange={onNum((v) => s.setSolverNumber('ionicStrength', v))}
            />
          </div>
          <div className="es-row">
            <label htmlFor="es-temperature">Temperature (K)</label>
            <input
              id="es-temperature"
              data-testid="es-temperature"
              type="number"
              step="1"
              min="1"
              value={numInput(s.temperature)}
              onChange={onNum((v) => s.setSolverNumber('temperature', v))}
            />
          </div>
        </div>
        <div className="es-row">
          <label htmlFor="es-dime">Grid points (dime nx, ny, nz)</label>
          <input
            id="es-dime"
            data-testid="es-dime"
            type="text"
            value={s.dimeText}
            onChange={(e) => s.setDimeText(e.target.value)}
          />
        </div>
        <details className="es-advanced" data-testid="es-advanced-box">
          <summary>Fine / coarse grid box lengths (optional, Å)</summary>
          <div className="es-advanced-body">
            <div className="es-row">
              <label htmlFor="es-fglen">fglen (x, y, z)</label>
              <input
                id="es-fglen"
                data-testid="es-fglen"
                type="text"
                placeholder="auto"
                value={s.fglenText}
                onChange={(e) => s.setFglenText(e.target.value)}
              />
            </div>
            <div className="es-row">
              <label htmlFor="es-cglen">cglen (x, y, z)</label>
              <input
                id="es-cglen"
                data-testid="es-cglen"
                type="text"
                placeholder="auto"
                value={s.cglenText}
                onChange={(e) => s.setCglenText(e.target.value)}
              />
            </div>
          </div>
        </details>
      </section>

      {/* Display settings */}
      <section className="es-section" aria-label="Surface display settings">
        <h3 className="es-heading">Surface display</h3>
        <div className="es-row">
          <label htmlFor="es-palette">Palette</label>
          <select
            id="es-palette"
            data-testid="es-palette"
            value={s.paletteId}
            onChange={(e) => void recolorElectrostaticsDisplay({ paletteId: e.target.value as PaletteId }, runtime)}
          >
            <option value="red-white-blue">Red – White – Blue (negative red, positive blue)</option>
            <option value="blue-white-red">Blue – White – Red (negative blue, positive red)</option>
          </select>
        </div>
        <div className="es-grid-2">
          <div className="es-row">
            <label htmlFor="es-range-mode">Range mode</label>
            <select
              id="es-range-mode"
              data-testid="es-range-mode"
              value={s.rangeMode}
              onChange={(e) => void recolorElectrostaticsDisplay({ rangeMode: e.target.value as 'auto' | 'manual' }, runtime)}
            >
              <option value="auto">Auto (symmetric max |V|)</option>
              <option value="manual">Manual ±R</option>
            </select>
          </div>
          <div className="es-row">
            <label htmlFor="es-manual-r">Manual R ({formatRangeLabel(s.manualR)} kT/e)</label>
            <input
              id="es-manual-r"
              data-testid="es-manual-r"
              type="number"
              step="0.5"
              min="0.1"
              value={numInput(s.manualR)}
              disabled={s.rangeMode !== 'manual'}
              onChange={(e) => {
                const v = e.target.value === '' ? Number.NaN : Number(e.target.value);
                void recolorElectrostaticsDisplay({ manualR: v }, runtime);
              }}
            />
          </div>
        </div>
        <div className="es-check-row">
          <input
            id="es-show-legend"
            data-testid="es-show-legend"
            type="checkbox"
            checked={s.showLegend}
            onChange={(e) => s.setShowLegend(e.target.checked)}
          />
          <label htmlFor="es-show-legend">Show legend</label>
        </div>
      </section>

      {/* Actions */}
      <div className="es-btn-row">
        <button
          type="button"
          className="es-btn-primary"
          data-testid="es-calculate"
          disabled={!solverAvailable || running || !targetObjectId}
          onClick={handleCalculate}
        >
          {s.applied ? 'Recalculate' : 'Calculate'}
        </button>
        <button
          type="button"
          data-testid="es-cancel"
          disabled={!running}
          onClick={() => cancelElectrostaticsCalculation()}
        >
          Cancel
        </button>
        <button
          type="button"
          data-testid="es-clear"
          disabled={!s.applied && !s.themeAttached}
          onClick={() => void clearElectrostaticsSurface(runtime)}
        >
          Clear
        </button>
      </div>

      {s.jobStatus !== 'idle' && (s.jobMessage || s.jobStage) && (
        <p className="es-status" data-testid="es-job-status" data-status={s.jobStatus}>
          {s.jobStatus === 'cancelled' ? 'Cancelled' : s.jobMessage}
          {s.jobStage ? ` · stage: ${s.jobStage}` : ''}
        </p>
      )}

      {s.jobError && (
        <div className="es-error" data-testid="es-error" data-code={s.jobError.code} role="alert">
          <strong>{s.jobError.code}</strong>: {s.jobError.message}
        </div>
      )}

      {staleBanner && (
        <div className="es-banner" data-testid="es-stale" role="status">
          <strong>{staleBanner}</strong>
          {!s.themeAttached && <span className="es-muted">Potential coloring was removed so stale values are not shown on changed coordinates.</span>}
        </div>
      )}

      {s.showLegend && s.applied && (
        <ElectrostaticsLegend applied={s.applied} themeAttached={s.themeAttached} />
      )}
    </div>
  );
}

export default ElectrostaticsPanel;
