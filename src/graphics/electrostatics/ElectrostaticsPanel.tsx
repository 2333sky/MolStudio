/**
 * Electrostatic potential surface rail panel.
 *
 * - Real APBS potential via PDB2PQR + APBS service only; never atom-charge or
 *   Coulomb approximations. Solver unavailable -> explicit prerequisite banner
 *   (`es-prerequisite`), Calculate disabled, surface colors untouched.
 * - Solver URL/token live in a modal (`Modal` portal), grid coloring state lives
 *   in domain `surfaceColoring`, and the scientific key lives in the viewport
 *   `SurfaceColorKey` overlay — never inside this panel.
 * - Palette/range changes recolor the existing grid with ZERO new solver jobs.
 * - External `.dx` import works without a solver and confirms via a modal gate.
 */
import { useEffect, useMemo, useState } from 'react';
import { Info, Zap } from 'lucide-react';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { Modal } from '@/components/common/Modal';
import { ToolPanel } from '@/components/panels/ToolPanel';
import {
  Button,
  CheckboxInput,
  Collapsible,
  Field,
  FileInput,
  NumberInput,
  Selector,
  Switch,
  TextInput,
} from '@/components/ui';
import type { RailExtension } from '@/app/railExtensions';
import { paletteCssGradient, palettePolarityText, type PaletteId } from './palette';
import {
  DEFAULT_SOLVER_URL,
  useElectrostaticsStore,
} from './store';
import {
  INVALID_PARAMS_MESSAGE,
  STALE_PARAMS_MESSAGE,
  applyExternalDxImport,
  cancelElectrostaticsCalculation,
  checkElectrostaticsSolver,
  clearElectrostaticsSurface,
  ensureElectrostaticsWatcher,
  getParameterValidationError,
  hasParameterDrift,
  prepareExternalDxImport,
  recolorElectrostaticsDisplay,
  runElectrostaticsCalculation,
  scheduleElectrostaticsSolverAutoCheck,
} from './controller';
import { defaultElectrostaticsRuntime, type ElectrostaticsRuntime } from './runtime';
import { ElectrostaticsReportSection } from './ElectrostaticsReportSection';
import { ELECTROSTATICS_EXTENSION_ID } from './register';
import {
  useSurfaceGridStatusStore,
  type SurfaceGridCacheState,
} from '@/persistence/surfaceGridStatus';
import './ElectrostaticsPanel.css';

export interface ElectrostaticsPanelProps {
  extension?: RailExtension;
  onClose?: () => void;
  runtime?: ElectrostaticsRuntime;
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

function parseTripleOr(text: string, fallback: [number, number, number]): [number, number, number] {
  const parts = text.split(/[\s,]+/).filter((p) => p.length > 0).map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return [...fallback];
  return [parts[0]!, parts[1]!, parts[2]!];
}

function parseOptionalTriple(text: string): [number | null, number | null, number | null] {
  const parts = text.split(',').map((p) => p.trim());
  const num = (p: string | undefined): number | null => {
    if (!p) return null;
    const n = Number(p);
    return Number.isFinite(n) ? n : null;
  };
  if (parts.length !== 3) return [null, null, null];
  return [num(parts[0]), num(parts[1]), num(parts[2])];
}

function formatOptionalTriple(parts: Array<number | null>, idx: number, value: number | null): string {
  const next = [...parts];
  next[idx] = value;
  if (next.every((v) => v === null)) return '';
  return next.map((v) => (v === null ? '' : String(v))).join(', ');
}

export function ElectrostaticsPanel({
  extension,
  onClose,
  runtime = defaultElectrostaticsRuntime,
}: ElectrostaticsPanelProps) {
  const s = useElectrostaticsStore();
  const domainSurfaceRaw = useStudio((st) => st.surfaceColoring);
  const domainObjects = useStudio((st) => st.objects);
  const esLayers = useMemo(() => electrostaticsSurfaceLayers(domainSurfaceRaw), [domainSurfaceRaw]);
  const activeEsLayer = esLayers[0] ?? null;
  const domainEsFieldKey = activeEsLayer?.fieldKey ?? null;
  const [computeMode, setComputeMode] = useState<'independent' | 'combined'>('independent');
  const gridCacheState = useSurfaceGridStatusStore((st) =>
    domainEsFieldKey ? st.byKey[domainEsFieldKey]?.state : undefined,
  );
  const [objects, setObjects] = useState(() => runtime.listObjects());
  const [solverModalOpen, setSolverModalOpen] = useState(false);
  const [dxConfirmed, setDxConfirmed] = useState(false);
  const [dxFileError, setDxFileError] = useState<string | null>(null);

  useEffect(() => {
    setObjects(runtime.listObjects());
    const unsub = runtime.subscribeObjects?.(() => setObjects(runtime.listObjects()));
    return unsub ? unsub : undefined;
  }, [runtime]);

  // Ensure structure-fingerprint staleness is watched even when panel uses a
  // non-default runtime (app bootstrap registers the default runtime watcher).
  useEffect(() => ensureElectrostaticsWatcher(runtime), [runtime]);

  // Auto-check solver on mount and whenever solver URL/token changes (debounced).
  // Skipped if an explicit solver check already started during the debounce window.
  useEffect(() => scheduleElectrostaticsSolverAutoCheck(), [s.solverUrl, s.solverToken]);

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
  const invalidParameters = s.applied ? getParameterValidationError() !== null : false;
  const staleBanner =
    s.staleInfo ?? (invalidParameters ? INVALID_PARAMS_MESSAGE : parameterDrift ? STALE_PARAMS_MESSAGE : null);
  const staleReason = s.staleInfo
    ? 'stale'
    : invalidParameters
      ? 'invalid-parameters'
      : parameterDrift
        ? 'parameter-drift'
        : undefined;

  const dime = parseTripleOr(s.dimeText, [65, 65, 65]);
  const fglen = parseOptionalTriple(s.fglenText);
  const cglen = parseOptionalTriple(s.cglenText);

  const handleDxFile = async (files: File | File[] | null) => {
    const file = Array.isArray(files) ? files[0] : files;
    setDxFileError(null);
    if (!file) return;
    try {
      const text = await readFileAsText(file);
      const res = prepareExternalDxImport(text, file.name, runtime);
      if (!res.ok) setDxFileError(res.error ?? 'Invalid OpenDX grid.');
      else setDxConfirmed(false);
    } catch (err) {
      setDxFileError(err instanceof Error ? err.message : String(err));
    }
  };

  const closeDxModal = () => {
    s.setPendingExternal(null);
    setDxConfirmed(false);
  };

  const handleApplyDx = async () => {
    const res = await applyExternalDxImport(true, runtime);
    if (res.ok) setDxConfirmed(false);
  };

  const solverSummary = s.solverStatusMessage ?? `Solver status: ${s.solverStatus}`;

  return (
    <ToolPanel
      toolId={extension?.id ?? ELECTROSTATICS_EXTENSION_ID}
      title="Electrostatics"
      icon={Zap}
      testId="electrostatics-panel"
      onClose={onClose}
    >
      <div className="es-panel">
        {/* Solver connection summary + modal trigger */}
        <section className="es-section" aria-label="Solver connection">
          <div className="es-solver-head">
            <div className="es-solver-status-line" title={solverSummary}>
              <span className="es-solver-dot" data-status={s.solverStatus} aria-hidden="true" />
              <span className="es-solver-summary">{solverSummary}</span>
            </div>
            <Button
              data-testid="es-open-solver-settings"
              label="Solver settings"
              onClick={() => setSolverModalOpen(true)}
            />
          </div>
        </section>

        {solverProblem && (
          <div className="es-banner es-banner--warn" data-testid="es-prerequisite" role="status">
            <strong className="es-banner-title">
              {s.solverStatus === 'unreachable'
                ? 'Electrostatics solver is unreachable'
                : 'Electrostatic potential prerequisites missing'}
            </strong>
            {s.capabilities && s.capabilities.missing.length > 0 && (
              <div className="es-missing-line">
                Missing: <span className="es-mono">{s.capabilities.missing.join(', ')}</span>
              </div>
            )}
            {(s.capabilities?.reasons?.length ?? 0) > 0 && (
              <ul className="es-reason-list">
                {s.capabilities!.reasons.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            )}
            <details className="es-details">
              <summary>Setup &amp; provenance</summary>
              <div className="es-details-body">
                <div>
                  Electrostatic potential requires a running PDB2PQR + APBS service. Install and start it per{' '}
                  <code>services/electrostatics/README.md</code> (default{' '}
                  <code>http://127.0.0.1:8795</code>), then open <strong>Solver settings</strong> and click{' '}
                  <strong>Check solver</strong>.
                </div>
                <div className="es-muted">
                  Surface colors are unchanged. MolStudio never substitutes atom-charge or Coulomb approximations for electrostatic potential.
                  You can still import a real <code>.dx</code> grid below.
                </div>
              </div>
            </details>
          </div>
        )}

        {/* External .dx import */}
        <section className="es-section" aria-label="Import OpenDX grid">
          <div className="es-heading-row">
            <h3 className="es-heading">External OpenDX</h3>
            <span
              className="es-info-icon"
              title="Imports an OpenDX potential grid in kT/e (Angstrom lengths) without running APBS. Labeled as user-imported, not solver output."
            >
              <Info size={13} strokeWidth={1.75} aria-hidden="true" />
            </span>
          </div>
          <FileInput
            label="Import .dx"
            data-testid="es-dx-input"
            accept=".dx"
            value={null}
            isLabelHidden={false}
            onChange={(files) => void handleDxFile(files)}
          />
          {dxFileError && (
            <div className="es-error" data-testid="es-dx-error" role="alert">
              <strong>INVALID_GRID</strong>: {dxFileError}
            </div>
          )}
        </section>

        {/* Target structure */}
        <section className="es-section" aria-label="Target structure">
          <h3 className="es-heading">Target</h3>
          {objects.length === 0 ? (
            <p className="es-muted" data-testid="es-no-structure">Load a protein PDB structure first (e.g. 1CRN).</p>
          ) : (
            <>
              <Selector
                label="Structure object"
                data-testid="es-target-object"
                value={targetObjectId ?? undefined}
                options={objects.map((o) => ({ value: o.objectId, label: `${o.name} (${o.atomCount} atoms)` }))}
                onChange={(v) => s.setTargetObjectId(v || null)}
              />
              <div
                className="es-structure-meta"
                data-testid="es-structure-info"
                title="frame: PDB Angstrom (Mol* source coordinates)"
              >
                <span>{targetObj?.name}</span>
                <span className="es-muted"> · {targetObj?.atomCount} atoms</span>
              </div>
              {targetFingerprint && (
                <div
                  className="es-fingerprint es-mono"
                  data-testid="es-structure-fingerprint"
                  title={targetFingerprint}
                  data-fingerprint={targetFingerprint}
                >
                  {targetFingerprint.slice(0, 24)}…
                </div>
              )}
              <Selector
                label="Compute scope"
                data-testid="es-compute-mode"
                value={computeMode}
                options={[
                  { value: 'independent', label: 'Independent (per object)' },
                  { value: 'combined', label: 'Combined (shared frame, all objects)' },
                ]}
                onChange={(v) => setComputeMode(v === 'combined' ? 'combined' : 'independent')}
              />
            </>
          )}
        </section>

        {/* Preparation & solver parameters */}
        <section className="es-section" aria-label="Preparation parameters">
          <h3 className="es-heading">PDB2PQR preparation</h3>
          <Selector
            label="Forcefield"
            data-testid="es-forcefield"
            value={s.forcefield}
            options={['AMBER', 'CHARMM', 'PARSE']}
            onChange={(v) => s.setForcefield(v as 'AMBER' | 'CHARMM' | 'PARSE')}
          />
          <NumberInput
            label="pH"
            isLabelHidden={false}
            data-testid="es-ph"
            value={Number.isFinite(s.ph) ? s.ph : null}
            min={0}
            max={14}
            step={0.1}
            onChange={(v) => s.setPh(v)}
          />
          <div className="es-switch-wrap" title="PDB2PQR --drop-water">
            <Switch
              label="Drop water"
              data-testid="es-drop-water"
              value={s.dropWater}
              onChange={(v) => s.setDropWater(v)}
            />
          </div>
        </section>

        <section className="es-section" aria-label="APBS solver parameters">
          <h3 className="es-heading">APBS solver</h3>
          <div className="es-grid-2">
            <NumberInput
              label="pdie (protein)"
              isLabelHidden={false}
              data-testid="es-pdie"
              value={Number.isFinite(s.pdie) ? s.pdie : null}
              min={0.1}
              step={0.5}
              onChange={(v) => s.setSolverNumber('pdie', v)}
            />
            <NumberInput
              label="sdie (solvent)"
              isLabelHidden={false}
              data-testid="es-sdie"
              value={Number.isFinite(s.sdie) ? s.sdie : null}
              min={0.1}
              step={0.01}
              onChange={(v) => s.setSolverNumber('sdie', v)}
            />
            <NumberInput
              label="Ionic strength"
              isLabelHidden={false}
              units="M"
              data-testid="es-ionic-strength"
              value={Number.isFinite(s.ionicStrength) ? s.ionicStrength : null}
              min={0}
              max={10}
              step={0.01}
              onChange={(v) => s.setSolverNumber('ionicStrength', v)}
            />
            <NumberInput
              label="Temperature"
              isLabelHidden={false}
              units="K"
              data-testid="es-temperature"
              value={Number.isFinite(s.temperature) ? s.temperature : null}
              min={1}
              step={1}
              onChange={(v) => s.setSolverNumber('temperature', v)}
            />
          </div>
          <Field label="Grid points (dime)">
            <div className="es-triple">
              {([0, 1, 2] as const).map((idx) => (
                <NumberInput
                  key={idx}
                  label={`dime ${['nx', 'ny', 'nz'][idx]}`}
                  data-testid={`es-dime-${['x', 'y', 'z'][idx]}`}
                  value={dime[idx]}
                  min={9}
                  max={513}
                  step={1}
                  isIntegerOnly
                  onChange={(v) => {
                    const next: [number, number, number] = [...dime];
                    next[idx] = v;
                    s.setDimeText(next.join(', '));
                  }}
                />
              ))}
            </div>
          </Field>
          <Collapsible
            trigger="Grid box lengths (Å)"
            defaultIsOpen={false}
            data-testid="es-advanced-box"
          >
            <div className="es-advanced-body">
              <Field label="fglen (x, y, z)">
                <div className="es-triple">
                  {([0, 1, 2] as const).map((idx) => (
                    <NumberInput
                      key={idx}
                      label={`fglen ${['x', 'y', 'z'][idx]}`}
                      data-testid={`es-fglen-${['x', 'y', 'z'][idx]}`}
                      value={fglen[idx]}
                      min={1}
                      step={1}
                      hasClear
                      isIntegerOnly
                      placeholder="auto"
                      onChange={(v) => s.setFglenText(formatOptionalTriple(fglen, idx, v))}
                      onClear={() => s.setFglenText(formatOptionalTriple(fglen, idx, null))}
                    />
                  ))}
                </div>
              </Field>
              <Field label="cglen (x, y, z)">
                <div className="es-triple">
                  {([0, 1, 2] as const).map((idx) => (
                    <NumberInput
                      key={idx}
                      label={`cglen ${['x', 'y', 'z'][idx]}`}
                      data-testid={`es-cglen-${['x', 'y', 'z'][idx]}`}
                      value={cglen[idx]}
                      min={1}
                      step={1}
                      hasClear
                      isIntegerOnly
                      placeholder="auto"
                      onChange={(v) => s.setCglenText(formatOptionalTriple(cglen, idx, v))}
                      onClear={() => s.setCglenText(formatOptionalTriple(cglen, idx, null))}
                    />
                  ))}
                </div>
              </Field>
            </div>
          </Collapsible>
        </section>

        {/* Display settings */}
        <section className="es-section" aria-label="Surface display settings">
          <h3 className="es-heading">Display</h3>
          <Selector
            label="Palette"
            data-testid="es-palette"
            value={s.paletteId}
            options={[
              { value: 'red-white-blue', label: 'Red – White – Blue (negative red, positive blue)' },
              { value: 'blue-white-red', label: 'Blue – White – Red (negative blue, positive red)' },
            ]}
            onChange={(v) => void recolorElectrostaticsDisplay({ paletteId: v as PaletteId }, runtime)}
          />
          <div className="es-palette-preview">
            <div
              className="es-palette-ramp"
              style={{ background: paletteCssGradient(s.paletteId) }}
              aria-hidden="true"
            />
            <div className="es-palette-polarity" title={palettePolarityText(s.paletteId)}>
              {palettePolarityText(s.paletteId)}
            </div>
          </div>
          <Selector
            label="Range mode"
            data-testid="es-range-mode"
            value={s.rangeMode}
            options={[
              { value: 'manual', label: 'Manual ±R' },
              { value: 'auto', label: 'Auto (symmetric surface range)' },
            ]}
            onChange={(v) => void recolorElectrostaticsDisplay({ rangeMode: v as 'auto' | 'manual' }, runtime)}
          />
          <NumberInput
            label="Manual R"
            isLabelHidden={false}
            units="kT/e"
            data-testid="es-manual-r"
            value={Number.isFinite(s.manualR) ? s.manualR : null}
            min={0.1}
            step={0.5}
            isDisabled={s.rangeMode !== 'manual'}
            onChange={(v) => void recolorElectrostaticsDisplay({ manualR: v }, runtime)}
          />
          <Switch
            label="Show legend"
            data-testid="es-show-legend"
            value={s.showLegend}
            onChange={(v) => s.setShowLegend(v)}
          />
          {esLayers.length === 0 && (
            <p className="es-muted" data-testid="es-layer-list-empty">No electrostatics surface layers applied.</p>
          )}
        </section>

        {esLayers.length > 0 && (
          <section className="es-section" aria-label="Electrostatic surface layers" data-testid="es-layer-list">
            <h3 className="es-heading">Electrostatic layers ({esLayers.length})</h3>
            {esLayers.map((layer) => {
              const stale = !isSurfaceLayerRevisionCurrent(domainObjects, layer);
              return (
                <div
                  key={layer.layerId}
                  data-testid="surface-layer-row"
                  data-layer-id={layer.layerId}
                  data-kind="electrostatics"
                  data-mode={layer.mode}
                  data-visible={layer.visible !== false ? 'true' : 'false'}
                  data-active={activeEsLayer?.layerId === layer.layerId ? 'true' : 'false'}
                  className="es-surface-layer-row"
                >
                  <div className="es-layer-row-head">
                    <span className="es-mono es-layer-obj" data-testid="surface-layer-label">
                      {layer.objectIds.join(', ')}
                    </span>
                    <span className="es-layer-badges">
                      {layer.mode === 'combined' ? (
                        <span className="es-badge" data-testid="surface-combined-badge">Combined</span>
                      ) : null}
                      {stale ? (
                        <span
                          className="es-badge is-stale"
                          data-testid="surface-layer-stale"
                          title="Structure changed since compute (layer is stale)."
                        >
                          Stale
                        </span>
                      ) : null}
                    </span>
                  </div>
                  <Selector
                    label={`Layer palette (${layer.objectIds.join(', ')})`}
                    data-testid="es-layer-palette"
                    value={layer.paletteId}
                    options={[
                      { value: 'red-white-blue', label: 'Red – White – Blue' },
                      { value: 'blue-white-red', label: 'Blue – White – Red' },
                    ]}
                    onChange={(v) => {
                      const paletteId = v === 'blue-white-red' ? 'blue-white-red' : 'red-white-blue';
                      s.setPaletteId(paletteId);
                      void session.recolorElectrostaticsSurfaceTheme({
                        paletteId,
                        rangeR: Math.max(1, -layer.domain[0], layer.domain[1]),
                        layerId: layer.layerId,
                      });
                    }}
                  />
                  <div className="es-btn-row">
                    <Button
                      label={layer.visible === false ? 'Show' : 'Hide'}
                      data-testid="surface-layer-toggle"
                      onClick={() => {
                        void session.setSurfaceLayerVisible(layer.layerId, layer.visible === false);
                      }}
                    />
                    <Button
                      label="Select"
                      data-testid="surface-layer-activate"
                      onClick={() => {
                        void session.setSurfaceLayerActive(layer.layerId);
                      }}
                    />
                    <Button
                      label="Remove"
                      data-testid="surface-layer-remove"
                      onClick={() => {
                        void (async () => {
                          await session.removeSurfaceLayer(layer.layerId);
                          const remaining = electrostaticsSurfaceLayers(
                            useStudio.getState().surfaceColoring,
                          );
                          if (!remaining.length) {
                            useElectrostaticsStore.setState({ applied: null, themeAttached: false });
                          }
                        })();
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </section>
        )}

        {/* Actions */}
        <div className="es-btn-row es-action-bar">
          <Button
            variant="primary"
            data-testid="es-calculate"
            label={s.applied ? 'Recalculate' : 'Calculate'}
            isDisabled={!solverAvailable || running || !targetObjectId}
            onClick={() => {
              if (!solverAvailable || running || !targetObjectId) return;
              void (computeMode === 'combined'
                ? runElectrostaticsCalculation({ runtime, mode: 'combined' })
                : runElectrostaticsCalculation({ runtime }));
            }}
          />
          <Button
            data-testid="es-cancel"
            label="Cancel"
            isDisabled={!running}
            onClick={() => cancelElectrostaticsCalculation()}
          />
          <Button
            data-testid="es-clear"
            label="Clear"
            isDisabled={!s.applied && !s.themeAttached && esLayers.length === 0}
            onClick={() => void clearElectrostaticsSurface(runtime)}
          />
        </div>

        {running && (
          <ProgressBar
            data-testid="es-job-progress"
            className="es-job-progress"
            label="Electrostatics job progress"
            isIndeterminate
            isLabelHidden
            variant="accent"
          />
        )}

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
          <div className="es-banner es-banner--warn" data-testid="es-stale" data-reason={staleReason} role="status">
            <strong className="es-banner-title">{staleBanner}</strong>
            {!s.themeAttached && <span className="es-muted"> Potential coloring was removed so stale values are not shown on changed coordinates.</span>}
          </div>
        )}

        {gridCacheState && gridCacheState !== 'persisted' && domainEsFieldKey && (
          <div
            className="es-banner"
            data-testid="es-cache-status"
            data-state={gridCacheState}
            role="status"
          >
            {gridCacheMessage(gridCacheState)}
          </div>
        )}

        <ElectrostaticsReportSection fieldKey={domainEsFieldKey} />
      </div>

      {solverModalOpen && (
        <Modal
          title="APBS solver settings"
          subtitle="Connection to the local PDB2PQR + APBS service"
          onClose={() => setSolverModalOpen(false)}
          width={460}
        >
          <div className="es-modal-body">
            <TextInput
              label="Solver URL"
              data-testid="es-solver-url"
              value={s.solverUrl}
              placeholder={DEFAULT_SOLVER_URL}
              isLabelHidden={false}
              onChange={(v) => s.setSolverUrl(v)}
            />
            <TextInput
              label="Bearer token (optional)"
              data-testid="es-solver-token"
              type="password"
              value={s.solverToken}
              isLabelHidden={false}
              onChange={(v) => s.setSolverToken(v)}
            />
            <div className="es-btn-row">
              <Button
                data-testid="es-check-solver"
                label={s.solverStatus === 'checking' ? 'Checking solver…' : 'Check solver'}
                isDisabled={s.solverStatus === 'checking'}
                onClick={() => void checkElectrostaticsSolver()}
              />
            </div>
            <div className="es-status" data-testid="es-solver-status" data-status={s.solverStatus} role="status">
              {s.solverStatusMessage ?? `Status: ${s.solverStatus}`}
            </div>
          </div>
        </Modal>
      )}

      {s.pendingExternal && (
        <Modal
          title="Review external OpenDX grid"
          onClose={closeDxModal}
          width={480}
        >
          <div className="es-modal-body">
            <div className="es-banner es-dx-review" data-testid="es-dx-banner">
              <strong className="es-banner-title">Review external grid before applying</strong>
              <div>
                File <code>{s.pendingExternal.fileName}</code>
              </div>
              <div className="es-mono es-dx-geom">
                origin [{s.pendingExternal.origin.map((n) => Number(n.toFixed(3))).join(', ')}] Å · dimensions [{s.pendingExternal.dimensions.join(', ')}]
              </div>
              <div className="es-muted">Box coverage: {(s.pendingExternal.boxFraction * 100).toFixed(1)}% of structure bounding box.</div>
              {s.pendingExternal.warning ? <div>{s.pendingExternal.warning}</div> : null}
              {s.pendingExternal.boxFraction < 0.95 && (
                <div>
                  <strong>Warning:</strong> Grid box covers only {(s.pendingExternal.boxFraction * 100).toFixed(1)}% of the structure bounding box; out-of-bounds surface points outside the grid are displayed in neutral grey (never clamped to grid edges).
                </div>
              )}
            </div>
            <div className="es-muted es-mono" data-testid="es-dx-fingerprint">
              Target structure fingerprint: {s.pendingExternal.targetFingerprint ?? s.pendingExternal.grid.structureFingerprint}
            </div>
            <div className="es-muted">
              Source structure unverified: external OpenDX grids carry no solver-bound structure fingerprint.
            </div>
            <CheckboxInput
              label="Grid matches loaded structure"
              data-testid="es-dx-confirm"
              value={dxConfirmed}
              onChange={(v) => setDxConfirmed(v)}
            />
            <div className="es-btn-row">
              <Button
                variant="primary"
                data-testid="es-dx-apply"
                label="Apply grid"
                disabled={!dxConfirmed}
                isDisabled={!dxConfirmed}
                onClick={() => void handleApplyDx()}
              />
              <Button
                data-testid="es-dx-discard"
                label="Discard"
                onClick={closeDxModal}
              />
            </div>
          </div>
        </Modal>
      )}
    </ToolPanel>
  );
}

import { session, useStudio } from '@/stores/studioStore';
import {
  electrostaticsSurfaceLayers,
  isSurfaceLayerRevisionCurrent,
} from '@/domain/surfaceColoring';

function gridCacheMessage(state: SurfaceGridCacheState): string {
  if (state === 'unpersisted') {
    return 'Electrostatic grid is displayable from memory now, but was not persisted to browser storage (quota or storage unavailable). After reload, use Recalculate or Import .dx to recover.';
  }
  if (state === 'restoring') {
    return 'Restoring cached electrostatic grid from browser storage or solver result…';
  }
  return 'Cached electrostatic grid could not be restored. Use Recalculate or Import .dx to recover.';
}

export default ElectrostaticsPanel;
