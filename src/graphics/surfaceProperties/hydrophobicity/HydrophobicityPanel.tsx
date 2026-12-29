import { useEffect, useMemo, useRef, useState } from 'react';
import { Droplets } from 'lucide-react';
import type { RailPanelProps } from '@/app/railExtensions';
import { ToolPanel } from '@/components/panels/ToolPanel';
import { Button, NumberInput, Selector, Switch } from '@/components/ui';
import {
  DEFAULT_HYDROPHOBICITY_SCALE_ID,
  HYDROPHOBICITY_PALETTES,
  HYDROPHOBICITY_SCALES,
  UNMAPPED_HYDROPHOBICITY_COLOR,
  defaultPaletteForScale,
  defaultRangeForScale,
  getHydrophobicityScale,
  idleHydrophobicityStatus,
  type HydrophobicityPaletteId,
} from '@/domain/hydrophobicityScales';
import { session, studioApi, useStudio } from '@/stores/studioStore';
import {
  hydrophobicitySurfaceLayers,
  isSurfaceLayerRevisionCurrent,
} from '@/domain/surfaceColoring';
import { useSurfaceGridStatusStore } from '@/persistence/surfaceGridStatus';
import { useMlpComputeStatusStore } from '@/stores/mlpComputeStatus';
import './hydrophobicity.css';

type HydrophobTarget = 'all' | 'selection';

function formatTick(value: number): string {
  if (value === 0) return '0';
  const fixed = value.toFixed(1);
  return value > 0 ? `+${fixed}` : fixed;
}

export default function HydrophobicityPanel({ extension, onClose }: Partial<RailPanelProps> = {}) {
  const surfaceColoring = useStudio((s) => s.surfaceColoring);
  const objects = useStudio((s) => s.objects);
  const hydroLayers = useMemo(() => hydrophobicitySurfaceLayers(surfaceColoring), [surfaceColoring]);
  const activeColoring = hydroLayers[0] ?? null;
  const active = Boolean(activeColoring);
  const mlpFieldKey = activeColoring?.scaleId === 'mlp' ? (activeColoring.fieldKey ?? null) : null;
  const gridCacheState = useSurfaceGridStatusStore((st) =>
    mlpFieldKey ? st.byKey[mlpFieldKey]?.state : undefined,
  );
  const mlpCompute = useMlpComputeStatusStore((st) => st.status);
  const mlpComputing = mlpCompute.phase === 'running';

  const [draftScaleId, setDraftScaleId] = useState<string>(DEFAULT_HYDROPHOBICITY_SCALE_ID);
  const [draftTarget, setDraftTarget] = useState<HydrophobTarget>('all');
  const [draftPaletteId, setDraftPaletteId] = useState<HydrophobicityPaletteId>(
    defaultPaletteForScale(DEFAULT_HYDROPHOBICITY_SCALE_ID),
  );
  const [draftRange, setDraftRange] = useState<[number, number]>(
    defaultRangeForScale(DEFAULT_HYDROPHOBICITY_SCALE_ID),
  );
  const [draftShowLegend, setDraftShowLegend] = useState<boolean>(true);
  const [computeMode, setComputeMode] = useState<'independent' | 'combined'>('independent');
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);

  useEffect(() => {
    if (!activeColoring) return;
    setDraftScaleId(activeColoring.scaleId);
    setDraftTarget(activeColoring.target);
    setDraftPaletteId(activeColoring.paletteId as HydrophobicityPaletteId);
    setDraftRange([activeColoring.domain[0], activeColoring.domain[1]]);
    setDraftShowLegend(activeColoring.showLegend ?? true);
  }, [
    activeColoring?.scaleId,
    activeColoring?.target,
    activeColoring?.paletteId,
    activeColoring?.domain[0],
    activeColoring?.domain[1],
    activeColoring?.showLegend,
  ]);

  const scaleId = activeColoring ? activeColoring.scaleId : draftScaleId;
  const target = activeColoring ? activeColoring.target : draftTarget;
  const paletteId = activeColoring
    ? (activeColoring.paletteId as HydrophobicityPaletteId)
    : draftPaletteId;
  const range: [number, number] = activeColoring
    ? [activeColoring.domain[0], activeColoring.domain[1]]
    : draftRange;
  const showLegend = activeColoring ? (activeColoring.showLegend ?? true) : draftShowLegend;
  const scale = getHydrophobicityScale(scaleId);

  const status = useMemo(() => {
    if (!activeColoring) return idleHydrophobicityStatus();
    return studioApi.getHydrophobicitySurface?.() ?? idleHydrophobicityStatus();
  }, [activeColoring, objects]);

  const run = async (fn: () => Promise<unknown>) => {
    const seq = ++requestSeq.current;
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      const isCancel = Boolean(
        err && typeof err === 'object' && (err as { name?: unknown }).name === 'AbortError',
      );
      if (seq === requestSeq.current && !isCancel) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === requestSeq.current) setBusy(false);
    }
  };

  const applyEnable = (nextScale: string, nextPalette: HydrophobicityPaletteId, nextRange: [number, number], nextTarget: HydrophobTarget) =>
    run(async () => {
      if (!studioApi.setHydrophobicitySurface) {
        throw new Error('Hydrophobicity surface is unavailable in this viewer.');
      }
      await studioApi.setHydrophobicitySurface({
        scaleId: nextScale,
        paletteId: nextPalette,
        range: nextRange,
        target: nextTarget,
        mode: computeMode,
        showLegend,
        replaceLayerIds: hydroLayers
          .filter((l) => l.mode === computeMode)
          .map((l) => l.layerId),
      });
    });

  const toggle = () => {
    if (busy) return;
    if (active) {
      void run(async () => {
        if (!studioApi.clearHydrophobicitySurface) {
          throw new Error('Hydrophobicity surface is unavailable in this viewer.');
        }
        await studioApi.clearHydrophobicitySurface();
      });
      return;
    }
    if (!(range[0] < range[1])) {
      setError('Range must have min < max.');
      return;
    }
    void applyEnable(scaleId, paletteId, range, target);
  };

  return (
    <ToolPanel
      toolId={extension?.id ?? 'hydrophobicity-surface'}
      title="Hydrophobicity"
      icon={Droplets}
      onClose={onClose}
    >
      <div className="ms-hydrophob" data-hydrophob-panel="1">
        <p className="ms-hydrophob-intro">
          Colors a dedicated surface representation by MLP lipophilicity potential (default) or
          residue Kyte–Doolittle hydropathy. Uses the independent domain{' '}
          <code>surfaceColoring</code> state — PyMOL atom colors and surface masks are never changed.
          Hydrophobicity is a physicochemical property, not solvent accessibility or ΔG.
        </p>

        <Selector
          label="Scale"
          data-testid="hydrophob-scale"
          options={HYDROPHOBICITY_SCALES.map((s) => ({ value: s.id, label: s.label }))}
          value={scaleId}
          isDisabled={busy}
          onChange={(nextScale) => {
            const nextPalette = defaultPaletteForScale(nextScale);
            const nextRange = defaultRangeForScale(nextScale);
            setDraftScaleId(nextScale);
            setDraftPaletteId(nextPalette);
            setDraftRange(nextRange);
            if (active) void applyEnable(nextScale, nextPalette, nextRange, target);
          }}
        />

        <Selector
          label="Target"
          data-testid="hydrophob-target"
          options={[
            { value: 'all', label: 'All polymer objects' },
            { value: 'selection', label: 'Current selection' },
          ]}
          value={target}
          isDisabled={busy}
          onChange={(value) => {
            const nextTarget = value === 'selection' ? 'selection' : 'all';
            setDraftTarget(nextTarget);
            if (active) void applyEnable(scaleId, paletteId, range, nextTarget);
          }}
        />

        <Selector
          label="Compute scope"
          data-testid="hydro-compute-mode"
          options={[
            { value: 'independent', label: 'Independent (per object)' },
            { value: 'combined', label: 'Combined (shared frame)' },
          ]}
          value={computeMode}
          isDisabled={busy}
          onChange={(value) => setComputeMode(value === 'combined' ? 'combined' : 'independent')}
        />

        <Selector
          label="Diverging palette"
          data-testid="hydrophob-palette"
          options={HYDROPHOBICITY_PALETTES.map((p) => ({ value: p.id, label: p.label }))}
          value={paletteId}
          isDisabled={busy}
          onChange={(value) => {
            const nextPalette = value as HydrophobicityPaletteId;
            setDraftPaletteId(nextPalette);
            if (active) {
              void run(async () => {
                if (studioApi.recolorHydrophobicitySurface) {
                  await studioApi.recolorHydrophobicitySurface({ paletteId: nextPalette, ...(activeColoring ? { layerId: activeColoring.layerId } : {}) });
                }
              });
            }
          }}
        />

        <div className="ms-hydrophob-range-row">
          <NumberInput
            label="Min (hydrophilic)"
            data-testid="hydrophob-min"
            value={range[0]}
            step={0.1}
                        aria-describedby="hydrophob-range-hint"
            isDisabled={busy}
            onChange={(nextMin) => {
              const next: [number, number] = [nextMin, range[1]];
              if (!(next[0] < next[1])) {
                setError('Range must have min < max.');
                return;
              }
              setError(null);
              setDraftRange(next);
              if (active) {
                void studioApi.recolorHydrophobicitySurface?.({ range: next, ...(activeColoring ? { layerId: activeColoring.layerId } : {}) }).catch((err: unknown) => {
                  setError(err instanceof Error ? err.message : String(err));
                });
              }
            }}
          />
          <NumberInput
            label="Max (hydrophobic)"
            data-testid="hydrophob-max"
            value={range[1]}
            step={0.1}
                        aria-describedby="hydrophob-range-hint"
            isDisabled={busy}
            onChange={(nextMax) => {
              const next: [number, number] = [range[0], nextMax];
              if (!(next[0] < next[1])) {
                setError('Range must have min < max.');
                return;
              }
              setError(null);
              setDraftRange(next);
              if (active) {
                void studioApi.recolorHydrophobicitySurface?.({ range: next }).catch((err: unknown) => {
                  setError(err instanceof Error ? err.message : String(err));
                });
              }
            }}
          />
        </div>
        <div id="hydrophob-range-hint" className="ms-hydrophob-range-hint">
          Scale domain {formatTick(scale.domain[0])} … {formatTick(scale.domain[1])}. Press Enter or
          blur to apply a range.
        </div>

        <Switch
          label="Show legend"
          data-testid="hydrophob-legend-toggle"
          value={showLegend}
          onChange={(checked) => {
            setDraftShowLegend(checked);
            if (active && studioApi.recolorHydrophobicitySurface) {
              void studioApi.recolorHydrophobicitySurface({ showLegend: checked, ...(activeColoring ? { layerId: activeColoring.layerId } : {}) }).catch(() => {});
            }
          }}
        />

        <div className="ms-hydrophob-actions">
          <Button
            label={active ? 'Disable hydrophobicity' : 'Enable hydrophobicity'}
            data-testid="hydrophob-toggle"
            aria-pressed={active}
            variant={active ? 'secondary' : 'primary'}
            isDisabled={busy}
            onClick={toggle}
          />
        </div>

        {mlpComputing ? (
          <div
            className="ms-hydrophob-mlp-progress"
            data-testid="mlp-progress"
            data-job-id={mlpCompute.jobId ?? ''}
          >
            <div className="ms-hydrophob-mlp-progress-row">
              <span data-testid="mlp-progress-label">
                Computing MLP field… {Math.round(mlpCompute.progress * 100)}%
              </span>
            </div>
            <div
              className="ms-hydrophob-mlp-progress-track"
              role="progressbar"
              aria-label="MLP field computation progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(mlpCompute.progress * 100)}
              data-testid="mlp-progress-bar"
            >
              <div
                className="ms-hydrophob-mlp-progress-fill"
                style={{ width: `${Math.round(mlpCompute.progress * 100)}%` }}
              />
            </div>
            <Button
              label="Cancel MLP calculation"
              data-testid="mlp-cancel"
              variant="secondary"
              onClick={() => studioApi.cancelMlpCompute?.()}
            />
          </div>
        ) : null}

        {error ? (
          <div className="ms-hydrophob-error" role="alert" data-testid="hydrophob-error">
            {error}
          </div>
        ) : null}

        <div
          className="ms-hydrophob-status"
          data-testid="hydrophob-status"
          data-active={active ? 'true' : 'false'}
          aria-live="polite"
        >
          <strong>{active ? 'Hydrophobicity surface active' : 'Hydrophobicity surface off'}</strong>
          <span className="ms-hydrophob-mono">
            Residues: {status.mappedResidueCount} mapped · {status.unmappedResidueCount} unmapped
          </span>
          <span>Unmapped residues / outside grid use neutral grey ({UNMAPPED_HYDROPHOBICITY_COLOR}).</span>
        </div>

        {hydroLayers.length > 0 ? (
          <div className="ms-hydrophob-status" data-testid="hydro-layer-list">
            <strong>Hydrophobicity layers ({hydroLayers.length})</strong>
            {hydroLayers.map((layer) => {
              const stale = !isSurfaceLayerRevisionCurrent(objects, layer);
              return (
                <div
                  key={layer.layerId}
                  data-testid="surface-layer-row"
                  data-layer-id={layer.layerId}
                  data-kind="hydrophobicity"
                  data-mode={layer.mode}
                  data-visible={layer.visible !== false ? 'true' : 'false'}
                  data-active={activeColoring?.layerId === layer.layerId ? 'true' : 'false'}
                  style={{ borderTop: '1px solid rgba(15,23,42,0.12)', paddingTop: 6, marginBottom: 6 }}
                >
                  <div className="ms-hydrophob-mono">
                    {layer.objectIds.join(', ')}{' '}
                    {layer.mode === 'combined' ? (
                      <span data-testid="surface-combined-badge">Combined</span>
                    ) : null}
                    {stale ? <span data-testid="surface-layer-stale"> (stale)</span> : null}
                  </div>
                  <div className="ms-hydrophob-actions" style={{ marginTop: 4 }}>
                    <Button
                      label={layer.visible === false ? 'Show' : 'Hide'}
                      data-testid="surface-layer-toggle"
                      onClick={() => {
                        void session.setSurfaceLayerVisible(layer.layerId, layer.visible === false);
                      }}
                    />
                    <Button
                      label="Remove"
                      data-testid="surface-layer-remove"
                      onClick={() => {
                        void session.removeSurfaceLayer(layer.layerId);
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}

        {mlpFieldKey && gridCacheState && gridCacheState !== 'persisted' ? (
          <div
            className="ms-hydrophob-status"
            data-testid="hydrophob-cache-status"
            data-state={gridCacheState}
            role="status"
          >
            {gridCacheState === 'unpersisted'
              ? 'MLP grid is currently displayed from memory, but could not be saved to browser storage (quota or storage unavailable). Recalculate if the session reloads.'
              : gridCacheState === 'restoring'
                ? 'Restoring cached MLP grid from browser storage…'
                : 'Cached MLP grid is missing and could not be restored. Recalculate MLP to restore the surface.'}
            {gridCacheState === 'missing' && activeColoring ? (
              <div style={{ marginTop: 8 }}>
                <Button
                  label="Recalculate MLP"
                  data-testid="hydrophob-recalculate"
                  isDisabled={busy}
                  onClick={() => {
                    if (busy) return;
                    void run(async () => {
                      if (!studioApi.setHydrophobicitySurface) {
                        throw new Error('Hydrophobicity surface is unavailable in this viewer.');
                      }
                      await studioApi.setHydrophobicitySurface({
                        scaleId: activeColoring.scaleId,
                        paletteId: activeColoring.paletteId as HydrophobicityPaletteId,
                        range: [activeColoring.domain[0], activeColoring.domain[1]],
                        target: activeColoring.target,
                        mode: computeMode,
                        showLegend: activeColoring.showLegend,
                      });
                    });
                  }}
                />
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </ToolPanel>
  );
}
