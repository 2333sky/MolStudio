import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Droplets } from 'lucide-react';
import type { ToolId } from '@/domain/types';
import type { RailPanelProps } from '@/app/railExtensions';
import { ToolPanel } from '@/components/panels/ToolPanel';
import {
  DEFAULT_HYDROPHOBICITY_PALETTE,
  DEFAULT_HYDROPHOBICITY_RANGE,
  HYDROPHOBICITY_PALETTES,
  HYDROPHOBICITY_SCALES,
  INTERPRETATION_TEXT,
  KYTE_DOOLITTLE_SCALE_ID,
  KYTE_DOOLITTLE_DOMAIN,
  UNMAPPED_HYDROPHOBICITY_COLOR,
  UNMAPPED_LEGEND_LABEL,
  UNMAPPED_LEGEND_NOTE,
  getHydrophobicityPalette,
  getHydrophobicityScale,
  hydrophobicityColorbarCss,
  idleHydrophobicityStatus,
  type HydrophobicityPaletteId,
  type HydrophobicitySurfaceStatus,
} from '@/domain/hydrophobicityScales';
import { studioApi, useStudio } from '@/stores/studioStore';
import './hydrophobicity.css';

type HydrophobTarget = 'all' | 'selection';

function formatTick(value: number): string {
  if (value === 0) return '0';
  const fixed = value.toFixed(1);
  return value > 0 ? `+${fixed}` : fixed;
}

function useViewportAnchor(enabled: boolean): { left: number; bottom: number } | null {
  const [anchor, setAnchor] = useState<{ left: number; bottom: number } | null>(null);
  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return undefined;
    const update = () => {
      const el = document.getElementById('molstudio-viewport');
      if (!el) {
        setAnchor(null);
        return;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        setAnchor(null);
        return;
      }
      const width = 248;
      const left = Math.max(rect.left + 8, Math.min(rect.right - width - 16, rect.right - width - 24));
      const bottom = Math.max(12, window.innerHeight - rect.bottom + 12);
      setAnchor((prev) =>
        prev && prev.left === left && prev.bottom === bottom ? prev : { left, bottom },
      );
    };
    update();
    window.addEventListener('resize', update);
    const timer = window.setInterval(update, 500);
    return () => {
      window.removeEventListener('resize', update);
      window.clearInterval(timer);
    };
  }, [enabled]);
  return anchor;
}

export default function HydrophobicityPanel({ extension }: RailPanelProps) {
  const initial = useMemo<HydrophobicitySurfaceStatus>(() => {
    return studioApi.getHydrophobicitySurface?.() ?? idleHydrophobicityStatus();
  }, []);

  const [scaleId, setScaleId] = useState<string>(initial.scaleId || KYTE_DOOLITTLE_SCALE_ID);
  const [target, setTarget] = useState<HydrophobTarget>('all');
  const [paletteId, setPaletteId] = useState<HydrophobicityPaletteId>(initial.paletteId);
  const [minText, setMinText] = useState<string>(String(initial.range[0]));
  const [maxText, setMaxText] = useState<string>(String(initial.range[1]));
  const [showLegend, setShowLegend] = useState<boolean>(true);
  const [status, setStatus] = useState<HydrophobicitySurfaceStatus>(initial);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);

  const objects = useStudio((s) => s.objects);
  const active = status.active;
  const palette = getHydrophobicityPalette(paletteId);
  const scale = getHydrophobicityScale(scaleId);
  const parsedMin = Number(minText);
  const parsedMax = Number(maxText);
  const rangeValid =
    minText.trim() !== '' &&
    maxText.trim() !== '' &&
    Number.isFinite(parsedMin) &&
    Number.isFinite(parsedMax) &&
    parsedMin < parsedMax;
  const previewRange: [number, number] = rangeValid
    ? [parsedMin, parsedMax]
    : [...DEFAULT_HYDROPHOBICITY_RANGE];
  const legendRange: [number, number] = active ? status.range : previewRange;

  // Refresh status when scene objects change (e.g. structure removed/reloaded).
  useEffect(() => {
    const fresh = studioApi.getHydrophobicitySurface?.();
    if (fresh) setStatus(fresh);
  }, [objects]);

  const applyOptions = async (next?: {
    paletteId?: HydrophobicityPaletteId;
    range?: [number, number];
    target?: HydrophobTarget;
  }) => {
    const seq = ++requestSeq.current;
    setBusy(true);
    setError(null);
    try {
      if (!studioApi.setHydrophobicitySurface) {
        throw new Error('Hydrophobicity surface is unavailable in this viewer.');
      }
      const result = await studioApi.setHydrophobicitySurface({
        scaleId,
        paletteId: next?.paletteId ?? paletteId,
        range: next?.range ?? previewRange,
        target: next?.target ?? target,
      });
      if (seq === requestSeq.current) setStatus(result);
    } catch (err) {
      if (seq === requestSeq.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === requestSeq.current) setBusy(false);
    }
  };

  const toggle = async () => {
    if (busy) return;
    if (active) {
      const seq = ++requestSeq.current;
      setBusy(true);
      setError(null);
      try {
        if (!studioApi.clearHydrophobicitySurface) {
          throw new Error('Hydrophobicity surface is unavailable in this viewer.');
        }
        const result = await studioApi.clearHydrophobicitySurface();
        if (seq === requestSeq.current) setStatus(result);
      } catch (err) {
        if (seq === requestSeq.current) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === requestSeq.current) setBusy(false);
      }
      return;
    }
    if (!rangeValid) {
      setError('Range must have min < max (e.g. -4.5 to +4.5).');
      return;
    }
    await applyOptions({ range: previewRange });
  };

  const onRangeBlurOrCommit = () => {
    if (!active || !rangeValid || busy) return;
    if (previewRange[0] === status.range[0] && previewRange[1] === status.range[1]) return;
    void applyOptions({ range: previewRange });
  };

  const anchor = useViewportAnchor(active && showLegend);
  const colorbarCss = hydrophobicityColorbarCss(active ? status.paletteId : paletteId, legendRange);

  const legendCard = (floating: boolean) => (
    <div
      className={floating ? 'ms-hydrophob-floating' : 'ms-hydrophob-legend'}
      data-testid={floating ? 'hydrophobicity-floating-legend' : 'hydrophobicity-legend'}
      aria-label="Kyte–Doolittle hydrophobicity legend"
    >
      <div className="ms-hydrophob-legend-title">Kyte–Doolittle</div>
      <div className="ms-hydrophob-legend-sub">Hydropathy index (dimensionless)</div>
      <div
        className="ms-hydrophob-colorbar"
        data-testid="hydrophobicity-colorbar"
        data-min={legendRange[0]}
        data-max={legendRange[1]}
        style={{ background: colorbarCss }}
      />
      <div className="ms-hydrophob-ticks">
        <span {...(floating ? {} : { 'data-testid': 'hydrophob-legend-min' })}>{formatTick(legendRange[0])}</span>
        {legendRange[0] < 0 && legendRange[1] > 0 ? <span>0</span> : null}
        <span {...(floating ? {} : { 'data-testid': 'hydrophob-legend-max' })}>{formatTick(legendRange[1])}</span>
      </div>
      <div className="ms-hydrophob-interpret">{INTERPRETATION_TEXT}</div>
      <div className="ms-hydrophob-direction">
        {palette.negativeDirectionLabel} · {palette.positiveDirectionLabel}
      </div>
      <div className="ms-hydrophob-unmapped-row">
        <span
          className="ms-hydrophob-unmapped-swatch"
          {...(floating ? {} : { 'data-testid': 'hydrophob-unmapped-swatch' })}
          style={{ backgroundColor: UNMAPPED_HYDROPHOBICITY_COLOR }}
        />
        <span className="ms-hydrophob-unmapped-text">
          {UNMAPPED_LEGEND_LABEL}
          <br />
          {UNMAPPED_LEGEND_NOTE}
        </span>
      </div>
      {floating ? null : (
        <div className="ms-hydrophob-citation">{scale.citation}</div>
      )}
    </div>
  );

  const shortFingerprint = status.objects[0]?.structureFingerprint.slice(7, 19) ?? '—';

  return (
    <div className="ms-hydrophob-scope" data-hydrophob-panel="1">
      <ToolPanel toolId={extension.id as ToolId} title="Hydrophobicity" icon={Droplets}>
        <div className="ms-hydrophob">
          <p className="ms-hydrophob-intro">
            Colors molecular surfaces by residue Kyte–Doolittle hydropathy (residue property, not
            solvent accessibility or ΔG). PyMOL colors are preserved and restored on disable.
          </p>

          <label className="ms-hydrophob-field">
            <span className="ms-hydrophob-label">Scale</span>
            <select
              className="ms-hydrophob-select"
              data-testid="hydrophob-scale"
              aria-label="Hydrophobicity scale"
              value={scaleId}
              disabled={busy}
              onChange={(e) => {
                setScaleId(e.target.value);
                if (active) void applyOptions();
              }}
            >
              {HYDROPHOBICITY_SCALES.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>

          <label className="ms-hydrophob-field">
            <span className="ms-hydrophob-label">Target</span>
            <select
              className="ms-hydrophob-select"
              data-testid="hydrophob-target"
              aria-label="Hydrophobicity target"
              value={target}
              disabled={busy}
              onChange={(e) => {
                const next = e.target.value as HydrophobTarget;
                setTarget(next);
                if (active) void applyOptions({ target: next });
              }}
            >
              <option value="all">All polymer objects</option>
              <option value="selection">Current selection</option>
            </select>
          </label>

          <label className="ms-hydrophob-field">
            <span className="ms-hydrophob-label">Diverging palette</span>
            <select
              className="ms-hydrophob-select"
              data-testid="hydrophob-palette"
              aria-label="Diverging palette"
              value={paletteId}
              disabled={busy}
              onChange={(e) => {
                const next = e.target.value as HydrophobicityPaletteId;
                setPaletteId(next);
                if (active && rangeValid) void applyOptions({ paletteId: next });
              }}
            >
              {HYDROPHOBICITY_PALETTES.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>

          <div className="ms-hydrophob-range-row">
            <label className="ms-hydrophob-field">
              <span className="ms-hydrophob-label">Min (hydrophilic)</span>
              <input
                className="ms-hydrophob-input"
                data-testid="hydrophob-min"
                aria-label="Minimum hydropathy"
                type="number"
                step="0.1"
                min={KYTE_DOOLITTLE_DOMAIN[0]}
                max={KYTE_DOOLITTLE_DOMAIN[1]}
                value={minText}
                onChange={(e) => setMinText(e.target.value)}
                onBlur={onRangeBlurOrCommit}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    onRangeBlurOrCommit();
                  }
                }}
              />
            </label>
            <label className="ms-hydrophob-field">
              <span className="ms-hydrophob-label">Max (hydrophobic)</span>
              <input
                className="ms-hydrophob-input"
                data-testid="hydrophob-max"
                aria-label="Maximum hydropathy"
                type="number"
                step="0.1"
                min={KYTE_DOOLITTLE_DOMAIN[0]}
                max={KYTE_DOOLITTLE_DOMAIN[1]}
                value={maxText}
                onChange={(e) => setMaxText(e.target.value)}
                onBlur={onRangeBlurOrCommit}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    onRangeBlurOrCommit();
                  }
                }}
              />
            </label>
          </div>
          <div className="ms-hydrophob-range-hint">
            Full scale domain {formatTick(KYTE_DOOLITTLE_DOMAIN[0])} …{' '}
            {formatTick(KYTE_DOOLITTLE_DOMAIN[1])}. Press Enter to apply a custom range.
          </div>
          <button
            type="button"
            className="ms-hydrophob-button"
            data-testid="hydrophob-legend-toggle"
            aria-pressed={showLegend}
            onClick={() => setShowLegend((v) => !v)}
          >
            Show legend
          </button>

          <div className="ms-hydrophob-actions">
            <button
              type="button"
              className="ms-hydrophob-button"
              data-testid="hydrophob-toggle"
              aria-pressed={active}
              disabled={busy}
              onClick={() => void toggle()}
            >
              {active ? 'Disable hydrophobicity' : 'Enable hydrophobicity'}
            </button>
          </div>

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
            {active && status.objects[0] ? (
              <span className="ms-hydrophob-mono">
                Layers: {status.objects.reduce((sum, o) => sum + o.colorLayerCount, 0)} colors · fp{' '}
                {shortFingerprint}
              </span>
            ) : null}
            <span>Surfaces use existing molecular-surface settings; unmapped keep neutral grey.</span>
          </div>

          {showLegend ? legendCard(false) : null}
        </div>
      </ToolPanel>
      {active && showLegend && anchor && typeof document !== 'undefined'
        ? createPortal(
            <div
              style={{
                position: 'fixed',
                left: anchor.left,
                bottom: anchor.bottom,
                pointerEvents: 'none',
                zIndex: 39,
              }}
            >
              {legendCard(true)}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
