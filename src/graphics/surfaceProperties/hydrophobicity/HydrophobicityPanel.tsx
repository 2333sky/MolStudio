import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Droplets, Info } from 'lucide-react';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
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
  hydrophobicityColorbarCss,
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

function tagProgressTrack(el: HTMLDivElement | null) {
  const track = el?.querySelector('[role="progressbar"]');
  if (track) track.setAttribute('data-testid', 'mlp-progress-bar');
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

  const domainSpan = scale.domain[1] - scale.domain[0];
  const clampPct = (v: number) => Math.max(0, Math.min(100, v));
  const minPct = domainSpan > 0 ? clampPct(((range[0] - scale.domain[0]) / domainSpan) * 100) : 0;
  const maxPct = domainSpan > 0 ? clampPct(((range[1] - scale.domain[0]) / domainSpan) * 100) : 100;
  const pct = Math.round(mlpCompute.progress * 100);
  const progressWrapRef = useRef<HTMLDivElement | null>(null);
  const progressRef = useCallback((el: HTMLDivElement | null) => {
    tagProgressTrack(el);
  }, []);
  useEffect(() => {
    if (!mlpComputing) return;
    tagProgressTrack(progressWrapRef.current);
  });

  return (
    <ToolPanel
      toolId={extension?.id ?? 'hydrophobicity-surface'}
      title="Hydrophobicity"
      icon={Droplets}
      onClose={onClose}
    >
      <div className="ms-hydrophob" data-hydrophob-panel="1">
        <div className="ms-hydrophob-topline">
          <span className="ms-hydrophob-scale-name" title={scale.citation}>
            {scale.name}
          </span>
          <span
            className="ms-hydrophob-info"
            title="Colors a dedicated surface by MLP lipophilicity potential (default) or residue Kyte–Doolittle hydropathy. Uses independent surfaceColoring state — PyMOL atom colors and surface masks are never changed. Physicochemical property, not solvent accessibility or ΔG."
          >
            <Info size={13} strokeWidth={1.75} aria-hidden="true" />
          </span>
        </div>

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

        <div className="ms-hydrophob-palette-block">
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
          <div
            className="ms-hydrophob-palette-ramp"
            style={{ background: hydrophobicityColorbarCss(paletteId, range) }}
            aria-hidden="true"
          />
        </div>

        <div className="ms-hydrophob-range-row">
          <NumberInput
            label="Min (hydrophilic)"
            isLabelHidden={false}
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
            isLabelHidden={false}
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
        <div id="hydrophob-range-hint" className="ms-sr-only">
          Scale domain {formatTick(scale.domain[0])} … {formatTick(scale.domain[1])}. Press Enter or
          blur to apply a range.
        </div>
        <div
          className="ms-hydrophob-domain-track"
          title={`Scale domain ${formatTick(scale.domain[0])} to ${formatTick(scale.domain[1])} · active ${formatTick(range[0])} to ${formatTick(range[1])}`}
          aria-hidden="true"
        >
          <div className="ms-hydrophob-domain-zero" style={{ left: `${domainSpan > 0 ? clampPct(((0 - scale.domain[0]) / domainSpan) * 100) : 50}%` }} />
          <div
            className="ms-hydrophob-domain-fill"
            style={{ left: `${minPct}%`, width: `${Math.max(0, maxPct - minPct)}%` }}
          />
        </div>

        <div className="ms-hydrophob-switch-row">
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
        </div>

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
            ref={progressWrapRef}
            className="ms-hydrophob-mlp-progress"
            data-testid="mlp-progress"
            data-job-id={mlpCompute.jobId ?? ''}
          >
            <div className="ms-hydrophob-mlp-head">
              <span data-testid="mlp-progress-label" className="ms-hydrophob-mlp-label">
                Computing MLP field… {pct}%
              </span>
              <Button
                label="Cancel MLP"
                data-testid="mlp-cancel"
                variant="secondary"
                onClick={() => studioApi.cancelMlpCompute?.()}
              />
            </div>
            <ProgressBar
              ref={progressRef}
              className="ms-hydrophob-progressbar"
              label="MLP field computation progress"
              isLabelHidden
              value={pct}
              max={100}
              variant="accent"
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
          <div className="ms-hydrophob-status-line">
            <span className={`ms-hydrophob-dot${active ? ' is-on' : ''}`} aria-hidden="true" />
            <strong>{active ? 'Active' : 'Off'}</strong>
            <span className="ms-hydrophob-mono ms-hydrophob-counts">
              {status.mappedResidueCount} mapped · {status.unmappedResidueCount} unmapped
            </span>
          </div>
          <div
            className="ms-hydrophob-unmapped"
            title={`Unmapped residues / outside grid use neutral grey (${UNMAPPED_HYDROPHOBICITY_COLOR}).`}
          >
            <span
              className="ms-hydrophob-unmapped-swatch"
              style={{ backgroundColor: UNMAPPED_HYDROPHOBICITY_COLOR }}
              aria-hidden="true"
            />
            <span>Unmapped → neutral grey</span>
          </div>
        </div>

        {hydroLayers.length > 0 ? (
          <div className="ms-hydrophob-layers" data-testid="hydro-layer-list">
            <div className="ms-hydrophob-layers-head">
              <strong>Layers</strong>
              <span className="ms-hydrophob-count-chip">{hydroLayers.length}</span>
            </div>
            {hydroLayers.map((layer) => {
              const stale = !isSurfaceLayerRevisionCurrent(objects, layer);
              return (
                <div
                  key={layer.layerId}
                  className="ms-hydrophob-layer-row"
                  data-testid="surface-layer-row"
                  data-layer-id={layer.layerId}
                  data-kind="hydrophobicity"
                  data-mode={layer.mode}
                  data-visible={layer.visible !== false ? 'true' : 'false'}
                  data-active={activeColoring?.layerId === layer.layerId ? 'true' : 'false'}
                >
                  <div className="ms-hydrophob-layer-meta ms-hydrophob-mono">
                    <span className="ms-hydrophob-layer-objs">{layer.objectIds.join(', ')}</span>
                    {layer.mode === 'combined' ? (
                      <span className="ms-hydrophob-tag" data-testid="surface-combined-badge">Combined</span>
                    ) : null}
                    {stale ? <span className="ms-hydrophob-tag is-stale" data-testid="surface-layer-stale" title="Structure changed since compute (stale)">Stale</span> : null}
                  </div>
                  <div className="ms-hydrophob-layer-actions">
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
            className="ms-hydrophob-cache"
            data-testid="hydrophob-cache-status"
            data-state={gridCacheState}
            role="status"
          >
            <span className="ms-hydrophob-cache-msg">
              {gridCacheState === 'unpersisted'
                ? 'MLP grid is currently displayed from memory (not saved to browser storage).'
                : gridCacheState === 'restoring'
                  ? 'Restoring cached MLP grid from browser storage…'
                  : 'Cached MLP grid could not be restored. Recalculate MLP to recover.'}
            </span>
            {gridCacheState === 'missing' && activeColoring ? (
              <div className="ms-hydrophob-cache-actions">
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
