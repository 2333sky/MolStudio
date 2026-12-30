import { Scissors } from 'lucide-react';
import { useEffect, useId, useState, type CSSProperties } from 'react';
import { safeCall } from '@/app/actions';
import { CLIP_LIMITS, DEFAULT_CLIPPING, clipCommandLine } from '@/domain/clipping';
import type { ClippingMode, ClippingSettings } from '@/domain/types';
import { studioApi, useStudio } from '@/stores/studioStore';
import { classNames } from '@/app/format';
import { ToolPanel } from './ToolPanel';
import { OpenStructureButton } from './OpenStructureButton';

type DraftMode = 'off' | ClippingMode;

const MODES: { id: DraftMode; label: string; hint: string }[] = [
  { id: 'off', label: 'Off', hint: 'No clipping' },
  { id: 'near', label: 'Front', hint: 'Cut away the front' },
  { id: 'far', label: 'Back', hint: 'Cut away the back' },
  { id: 'slab', label: 'Slab', hint: 'Keep a slice' },
];

const SLAB_PRESETS = [2, 5, 10, 20] as const;

function draftModeOf(clipping: ClippingSettings): DraftMode {
  return clipping.enabled ? clipping.mode : 'off';
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

interface ClippingDiagramProps {
  mode: DraftMode;
  near: number;
  far: number;
  needsNear: boolean;
  needsFar: boolean;
}

/** Schematic side cross-section (panel-only SVG, never drawn on the 3D canvas). */
function ClippingDiagram({ mode, near, far, needsNear, needsFar }: ClippingDiagramProps) {
  const patternId = useId();
  const x0 = 28;
  const trackW = 220;
  const scaleMax = Math.max(30, Math.ceil((Math.max(near, far, 10) * 1.35) / 10) * 10);
  const xOf = (d: number) => x0 + (Math.min(Math.max(d, 0), scaleMax) / scaleMax) * trackW;
  const xn = xOf(near);
  const xf = xOf(far);
  const thickness = round2(Math.max(0, far - near));

  const describe = () => {
    if (mode === 'off') return `Clipping off (slab preset ${near} to ${far} Å)`;
    if (mode === 'near') return `Front clipping: cut away everything closer than ${near} Å`;
    if (mode === 'far') return `Back clipping: cut away everything beyond ${far} Å`;
    return `Slab clipping: keep ${thickness} Å slice from ${near} to ${far} Å`;
  };

  // Schematic density contour spanning the middle of the view axis.
  const blobLeft = x0 + trackW * 0.16;
  const blobRight = x0 + trackW * 0.86;
  const blobPath = `M ${blobLeft} 44 C ${blobLeft - 6} 28, ${blobLeft + 28} 22, ${blobLeft + 52} 25 C ${blobLeft + 80} 28, ${blobRight - 24} 20, ${blobRight - 6} 34 C ${blobRight + 8} 46, ${blobRight - 2} 62, ${blobRight - 22} 63 C ${blobRight - 48} 65, ${blobLeft + 66} 68, ${blobLeft + 36} 63 C ${blobLeft + 12} 60, ${blobLeft + 4} 56, ${blobLeft} 44 Z`;

  const dimLabel =
    mode === 'slab'
      ? `${thickness} Å`
      : mode === 'near'
        ? `${round2(near)} Å`
        : mode === 'far'
          ? `${round2(far)} Å`
          : null;
  const dimCenter =
    mode === 'slab'
      ? Math.min(x0 + trackW - 24, Math.max(x0 + 24, (xn + xf) / 2))
      : mode === 'near'
        ? Math.min(x0 + trackW - 24, Math.max(x0 + 24, xn))
        : Math.min(x0 + trackW - 24, Math.max(x0 + 24, xf));
  const dimText = dimLabel ?? '';
  const pillW = dimText.length * 6 + 10;

  return (
    <div className="ms-clip-diagram">
      <svg
        viewBox="0 0 276 108"
        role="img"
        aria-label={describe()}
        data-testid="clipping-diagram"
        focusable="false"
      >
        <defs>
          <pattern id={patternId} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="6" stroke="var(--ms-border-3)" strokeWidth="1" />
          </pattern>
        </defs>

        {/* Kept slice highlight */}
        {needsNear && needsFar && xf > xn ? (
          <rect x={xn} y="18" width={xf - xn} height="58" fill="var(--ms-bg-accent-soft)" />
        ) : null}

        {/* Schematic structure contour */}
        <path d={blobPath} fill="var(--ms-bg-3)" stroke="var(--ms-border-3)" strokeWidth="1" />

        {/* Cut-away regions: opaque paper + hatch over removed side(s) */}
        {(mode === 'near' || mode === 'slab') && xn > x0 ? (
          <>
            <rect x={x0} y="16" width={xn - x0} height="62" fill="var(--ms-surface-float)" fillOpacity="0.9" />
            <rect x={x0} y="16" width={xn - x0} height="62" fill={`url(#${patternId})`} opacity="0.65" />
          </>
        ) : null}
        {(mode === 'far' || mode === 'slab') && xf < x0 + trackW ? (
          <>
            <rect x={xf} y="16" width={x0 + trackW - xf} height="62" fill="var(--ms-surface-float)" fillOpacity="0.9" />
            <rect x={xf} y="16" width={x0 + trackW - xf} height="62" fill={`url(#${patternId})`} opacity="0.65" />
          </>
        ) : null}

        {/* Depth axis */}
        <line x1={x0} y1="80" x2={x0 + trackW} y2="80" stroke="var(--ms-border-2)" strokeWidth="1" />
        <line x1={x0} y1="77" x2={x0} y2="83" stroke="var(--ms-border-3)" strokeWidth="1" />
        <line x1={x0 + trackW} y1="77" x2={x0 + trackW} y2="83" stroke="var(--ms-border-3)" strokeWidth="1" />
        <text x={x0} y="95" textAnchor="middle" className="ms-clip-diagram__tick">0</text>
        <text x={x0 + trackW} y="95" textAnchor="end" className="ms-clip-diagram__tick">{scaleMax} Å</text>

        {/* Reference dashed guides when the plane is not active */}
        {!needsNear ? (
          <line x1={xn} y1="18" x2={xn} y2="76" stroke="var(--ms-border-3)" strokeWidth="1" strokeDasharray="3 3" />
        ) : null}
        {!needsFar ? (
          <line x1={xf} y1="18" x2={xf} y2="76" stroke="var(--ms-border-3)" strokeWidth="1" strokeDasharray="3 3" />
        ) : null}

        {/* Active cut planes */}
        {needsNear ? (
          <>
            <line x1={xn} y1="14" x2={xn} y2="78" stroke="var(--ms-accent)" strokeWidth="2" />
            <rect x={xn - 8} y="12" width="16" height="3" rx="1" fill="var(--ms-accent)" />
          </>
        ) : null}
        {needsFar ? (
          <>
            <line x1={xf} y1="14" x2={xf} y2="78" stroke="var(--ms-accent)" strokeWidth="2" />
            <rect x={xf - 8} y="12" width="16" height="3" rx="1" fill="var(--ms-accent)" />
          </>
        ) : null}

        {/* Dimension callout pill (white backing avoids axis label collisions) */}
        {dimLabel ? (
          <g>
            {mode === 'slab' && xf - xn > 4 ? (
              <>
                <line x1={xn + 1} y1="87" x2={xf - 1} y2="87" stroke="var(--ms-accent)" strokeWidth="1" />
                <line x1={xn} y1="84" x2={xn} y2="90" stroke="var(--ms-accent)" strokeWidth="1.5" />
                <line x1={xf} y1="84" x2={xf} y2="90" stroke="var(--ms-accent)" strokeWidth="1.5" />
              </>
            ) : null}
            <rect
              x={dimCenter - pillW / 2}
              y="88"
              width={pillW}
              height="15"
              rx="3"
              fill="var(--ms-surface-float)"
              stroke={mode === 'off' ? 'var(--ms-border-2)' : 'var(--ms-accent)'}
              strokeWidth="1"
            />
            <text x={dimCenter} y="95.5" textAnchor="middle" dominantBaseline="central" className="ms-clip-diagram__dim">
              {dimLabel}
            </text>
          </g>
        ) : null}
      </svg>
    </div>
  );
}

export function ClippingPanel() {
  const objects = useStudio((state) => state.objects);
  const clipping = useStudio((state) => state.clipping);
  const selectionCount = useStudio((state) => state.selection.atomCount);
  const clippingKey = `${clipping.enabled}:${clipping.mode}:${clipping.near}:${clipping.far}`;

  const [mode, setMode] = useState<DraftMode>(() => draftModeOf(clipping));
  const [near, setNear] = useState(() => clipping.near);
  const [far, setFar] = useState(() => clipping.far);

  // Re-sync the local draft when committed clipping changes (command, scene
  // recall, undo). Live slider edits commit immediately, so the round-trip
  // lands on the same values and never interrupts a drag.
  useEffect(() => {
    setMode(draftModeOf(clipping));
    setNear(clipping.near);
    setFar(clipping.far);
  }, [clippingKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const commit = (nextMode: DraftMode, nextNear: number, nextFar: number) => {
    const settings: ClippingSettings =
      nextMode === 'off'
        ? { enabled: false, mode: 'slab', near: nextNear, far: nextFar }
        : { enabled: true, mode: nextMode, near: nextNear, far: nextFar };
    void safeCall(() => studioApi.setClipping(settings), 'Apply clipping');
  };

  const onMode = (nextMode: DraftMode) => {
    setMode(nextMode);
    commit(nextMode, near, far);
  };

  const onNear = (value: number) => {
    const next = round2(value);
    setNear(next);
    // Keep the slab ordered: pushing near past far drags far along with it.
    const nextFar = mode === 'slab' && far < next ? next : far;
    if (nextFar !== far) setFar(nextFar);
    commit(mode, next, nextFar);
  };

  const onFar = (value: number) => {
    const next = round2(value);
    setFar(next);
    const nextNear = mode === 'slab' && near > next ? next : near;
    if (nextNear !== near) setNear(nextNear);
    commit(mode, nextNear, next);
  };

  const onThicknessPreset = (preset: number) => {
    const center = (near + far) / 2;
    let nextNear = round2(center - preset / 2);
    if (nextNear < CLIP_LIMITS.minNear) nextNear = CLIP_LIMITS.minNear;
    let nextFar = round2(nextNear + preset);
    if (nextFar > CLIP_LIMITS.maxFar) {
      nextFar = CLIP_LIMITS.maxFar;
      nextNear = round2(Math.max(CLIP_LIMITS.minNear, nextFar - preset));
    }
    setNear(nextNear);
    setFar(nextFar);
    commit('slab', nextNear, nextFar);
  };

  const onFit = async () => {
    await safeCall(() => studioApi.fitClippingToSelection(), 'Fit clipping');
  };

  const onReset = async () => {
    setMode('off');
    setNear(DEFAULT_CLIPPING.near);
    setFar(DEFAULT_CLIPPING.far);
    await safeCall(() => studioApi.setClipping(DEFAULT_CLIPPING), 'Reset clipping');
  };

  const current = clipCommandLine(clipping);
  const needsNear = mode === 'near' || mode === 'slab';
  const needsFar = mode === 'far' || mode === 'slab';
  const thickness = round2(Math.max(0, far - near));

  if (objects.length === 0) {
    return (
      <ToolPanel toolId="clipping" title="Clipping" icon={Scissors}>
        <div className="ms-empty" data-testid="clipping-empty">
          <span className="ms-empty__icon" aria-hidden="true">
            <Scissors size={16} strokeWidth={1.5} aria-hidden="true" />
          </span>
          <div className="ms-empty__title">No structures to clip</div>
          <div className="ms-empty__actions">
            <OpenStructureButton />
          </div>
        </div>
      </ToolPanel>
    );
  }

  return (
    <ToolPanel toolId="clipping" title="Clipping" icon={Scissors}>
      <div className="ms-tool-stat" data-testid="clipping-current">
        <span className="ms-tool-stat__label">Current</span>
        <span className="ms-tool-stat__value">{current}</span>
      </div>

      <div className="ms-seg ms-seg--block ms-clip-modes" role="group" aria-label="Clipping mode">
        {MODES.map((item) => (
          <button
            key={item.id}
            type="button"
            className={classNames('ms-seg__btn', mode === item.id && 'is-active')}
            aria-pressed={mode === item.id}
            title={item.hint}
            data-clip-mode={item.id}
            onClick={() => onMode(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      <ClippingDiagram
        mode={mode}
        near={near}
        far={far}
        needsNear={needsNear}
        needsFar={needsFar}
      />

      {mode !== 'off' ? (
        <div className="ms-clip-sliders">
          {needsNear ? (
            <label className="ms-clip-slider" htmlFor="clipping-near">
              <span className="ms-clip-slider__head">
                <span className="ms-clip-slider__label">Front</span>
                <span className="ms-clip-slider__value">{near} Å</span>
              </span>
              <input
                id="clipping-near"
                className="ms-range"
                type="range"
                min={CLIP_LIMITS.minNear}
                max={CLIP_LIMITS.maxNear}
                step={0.1}
                value={near}
                style={{ '--ms-range-pct': `${((near - CLIP_LIMITS.minNear) / (CLIP_LIMITS.maxNear - CLIP_LIMITS.minNear)) * 100}%` } as CSSProperties}
                aria-label="Near clipping distance in angstroms"
                title={`Near plane · double-click to reset to ${DEFAULT_CLIPPING.near} Å`}
                onChange={(event) => onNear(Number(event.target.value))}
                onDoubleClick={() => onNear(DEFAULT_CLIPPING.near)}
              />
            </label>
          ) : null}
          {needsFar ? (
            <label className="ms-clip-slider" htmlFor="clipping-far">
              <span className="ms-clip-slider__head">
                <span className="ms-clip-slider__label">Back</span>
                <span className="ms-clip-slider__value">{far} Å</span>
              </span>
              <input
                id="clipping-far"
                className="ms-range"
                type="range"
                min={CLIP_LIMITS.minFar}
                max={CLIP_LIMITS.maxFar}
                step={0.1}
                value={far}
                style={{ '--ms-range-pct': `${((far - CLIP_LIMITS.minFar) / (CLIP_LIMITS.maxFar - CLIP_LIMITS.minFar)) * 100}%` } as CSSProperties}
                aria-label="Far clipping distance in angstroms"
                title={`Far plane · double-click to reset to ${DEFAULT_CLIPPING.far} Å`}
                onChange={(event) => onFar(Number(event.target.value))}
                onDoubleClick={() => onFar(DEFAULT_CLIPPING.far)}
              />
            </label>
          ) : null}
        </div>
      ) : null}

      {mode === 'slab' ? (
        <div className="ms-slab-controls">
          <div className="ms-slab-bar">
            <span className="ms-slab-bar__label">Thickness</span>
            <span className="ms-slab-bar__value">{thickness} Å</span>
          </div>
          <div className="ms-chip-row" role="group" aria-label="Slab thickness presets">
            {SLAB_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                className={classNames('ms-chip-btn', Math.abs(thickness - preset) < 0.05 && 'is-active')}
                aria-pressed={Math.abs(thickness - preset) < 0.05}
                title={`Set slab thickness to ${preset} Å`}
                onClick={() => onThicknessPreset(preset)}
              >
                {preset} Å
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="ms-panel-form__actions--split">
        <button
          type="button"
          className="ms-btn ms-btn--sm"
          onClick={() => void onFit()}
          title={selectionCount > 0 ? 'Clip around the selection' : 'Clip around everything'}
        >
          Fit {selectionCount > 0 ? 'selection' : 'all'}
        </button>
        <button
          type="button"
          className="ms-btn ms-btn--sm"
          onClick={() => void onReset()}
          title="Turn clipping off"
        >
          Reset
        </button>
      </div>
    </ToolPanel>
  );
}
