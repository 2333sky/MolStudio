import { useEffect, useRef, useState } from 'react';
import {
  Box,
  Check,
  ChevronDown,
  Compass,
  Eye,
  LoaderCircle,
  Magnet,
  Maximize2,
  MousePointer2,
  X,
} from 'lucide-react';
import { studioApi, useStudio } from '@/stores/studioStore';
import { MOUSE_PRESET_LABEL } from '@/domain/constants';
import type { MeasurementKind, MousePreset } from '@/domain/types';
import { useUiStore } from '@/app/uiStore';
import { classNames, formatPercent, HEX_COLOR_RE, normalizeBackground } from '@/app/format';
import { safeCall } from '@/app/actions';
import { useEscapeLayer } from '@/app/escapeStack';
import { Popover } from '@/components/common/Popover';
import { SelectionHud } from './SelectionHud';
import { SceneContextMenu } from './SceneContextMenu';
import { NoRepsHint } from './NoRepsHint';
import './Viewport.css';

const MEASURE_REQUIRED: Record<MeasurementKind, number> = {
  distance: 2,
  angle: 3,
  dihedral: 4,
};

const MEASURE_HINT: Record<MeasurementKind, string> = {
  distance: 'Pick 2 atoms',
  angle: 'Pick 3 atoms',
  dihedral: 'Pick 4 atoms',
};

const MEASURE_LABEL: Record<MeasurementKind, string> = {
  distance: 'Distance',
  angle: 'Angle',
  dihedral: 'Dihedral',
};

const MEASURE_KINDS: readonly MeasurementKind[] = ['distance', 'angle', 'dihedral'];

const MOUSE_PRESET_DETAIL: Record<MousePreset, string> = {
  modern: 'Click selects residue (sele) + native focus/interactions · blank click clears · Shift+click adds',
  pymol: 'Click toggles (sele) · double-click (250 ms) rolls back and focuses',
};

function snapText(label: string): string {
  const trimmed = label.trim();
  if (/^snap\b/i.test(trimmed) || trimmed.includes('→')) return trimmed;
  return `Snap → ${trimmed}`;
}

function backgroundStyle(background: string): string {
  const normalized = normalizeBackground(background);
  if (normalized === 'white') return '#ffffff';
  if (normalized === 'transparent') return 'var(--ms-bg-viewport)';
  return HEX_COLOR_RE.test(normalized) ? normalized : 'var(--ms-bg-viewport)';
}

export function Viewport() {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLElement>(null);

  const viewerReady = useStudio((state) => state.viewerReady);
  const objects = useStudio((state) => state.objects);
  const busy = useStudio((state) => state.busy);
  const activeTool = useStudio((state) => state.activeTool);
  const toolPanel = useStudio((state) => state.toolPanel);
  const measureKind = useStudio((state) => state.measureKind);
  const measurePicks = useStudio((state) => state.measurePicks);
  const snap = useStudio((state) => state.snap);
  const xrayPeek = useStudio((state) => state.xrayPeek);
  const selection = useStudio((state) => state.selection);
  const profile = useStudio((state) => state.profile);
  const lighting = useStudio((state) => state.lighting);
  const contextMenu = useStudio((state) => state.contextMenu);

  const axisVisible = useUiStore((state) => state.axisVisible);
  const toggleAxis = useUiStore((state) => state.toggleAxis);
  const pickGranularity = useStudio((state) => state.pickGranularity);
  const pickMode = useStudio((state) => state.pickMode);

  const [mountError, setMountError] = useState<string | null>(null);
  const [mouseAnchor, setMouseAnchor] = useState<HTMLElement | null>(null);
  const [fetchPending, setFetchPending] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  // The engine mounts into this stable container exactly once and owns its
  // inner DOM; React never renders children into #molstudio-viewport.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let cancelled = false;
    Promise.resolve()
      .then(() => studioApi.mountViewer(el))
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error('Failed to mount Mol* viewer', err);
        if (!cancelled) {
          setMountError(message);
          useUiStore.getState().pushNotice(`3D viewer failed to mount: ${message}`);
        }
      });
    return () => {
      cancelled = true;
      try {
        studioApi.unmountViewer();
      } catch (err) {
        console.error('Failed to unmount Mol* viewer', err);
      }
    };
  }, []);

  const exitPickMode = () => {
    studioApi.setActiveTool(null);
    if (toolPanel === 'pick') studioApi.openToolPanel(null);
  };

  useEscapeLayer(activeTool === 'pick', exitPickMode);
  useEscapeLayer(activeTool === 'measure' && measurePicks.length > 0, () => studioApi.cancelMeasure());
  useEscapeLayer(activeTool === 'measure' && measurePicks.length === 0, () => {
    studioApi.cancelMeasure();
    studioApi.setActiveTool(null);
  });

  const handleFetchOneHsg = async () => {
    setFetchPending(true);
    setFetchError(null);
    try {
      const outcome = await studioApi.fetchStructure('1hsg');
      if (outcome && outcome.status !== 'ok' && outcome.status !== 'noop') {
        setFetchError(outcome.message || 'Could not fetch 1hsg from RCSB.');
      }
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : String(err));
    } finally {
      setFetchPending(false);
    }
  };

  const handleFit = () => {
    void safeCall(() => studioApi.focusTarget({ kind: 'all' }), 'Fit all');
  };

  const requiredPicks = MEASURE_REQUIRED[measureKind] ?? 2;
  const selectedColor = backgroundStyle(lighting.background);
  const showHud = selection.atomCount > 0 && activeTool !== 'measure';
  const showHudRef = useRef(showHud);
  useEffect(() => {
    const wasShown = showHudRef.current;
    showHudRef.current = showHud;
    if (!wasShown || showHud) return;
    const active = document.activeElement;
    if (!active || active === document.body) {
      viewportRef.current?.focus();
    }
  }, [showHud]);
  const showHint = !showHud && activeTool !== 'measure' && activeTool !== 'pick';
  const showWaiting = !viewerReady;
  const showEmpty = viewerReady && objects.length === 0;

  return (
    <section
      ref={viewportRef}
      className="ms-viewport"
      style={{ backgroundColor: selectedColor }}
      data-testid="viewport"
      aria-label="3D viewport"
      tabIndex={-1}
    >
      <div id="molstudio-viewport" ref={containerRef} className="ms-viewport__canvas" />

      <div className="ms-viewport__top">
        {activeTool === 'pick' ? (
          <div className="ms-mode-strip" role="status" aria-live="polite">
            <span className="ms-mode-strip__dot" aria-hidden="true" />
            <span className="ms-mode-strip__title">Pick mode</span>
            <span className="ms-mode-strip__detail">
              {pickGranularity} · {pickMode}
            </span>
            <span className="ms-mode-strip__hint">
              Click in 3D to select, <kbd className="ms-kbd">Esc</kbd> to exit
            </span>
          </div>
        ) : null}

        {activeTool === 'measure' ? (
          <div className="ms-measure-strip" role="status" aria-live="polite" data-testid="measure-strip">
            <div className="ms-measure-strip__row">
              <span className="ms-mode-strip__dot ms-mode-strip__dot--measure" aria-hidden="true" />
              <span className="ms-mode-strip__title">Measure</span>
              <div className="ms-measure-kind" role="radiogroup" aria-label="Measurement type">
                {MEASURE_KINDS.map((kind) => (
                  <label
                    key={kind}
                    className={classNames('ms-measure-kind__seg', measureKind === kind && 'is-active')}
                  >
                    <input
                      type="radio"
                      name="ms-measure-kind"
                      value={kind}
                      checked={measureKind === kind}
                      onChange={() => studioApi.setMeasureKind(kind)}
                    />
                    <span>{MEASURE_LABEL[kind]}</span>
                  </label>
                ))}
              </div>
              <span className="ms-measure-strip__hint">{MEASURE_HINT[measureKind] ?? 'Pick atoms'}</span>
              <span className="ms-measure-strip__count">
                {measurePicks.length} / {requiredPicks}
              </span>
              <button
                type="button"
                className="ms-hud__btn ms-hud__btn--close"
                aria-label="Cancel measurement"
                title="Cancel current measure picks"
                onClick={() => studioApi.cancelMeasure()}
              >
                <X size={16} />
              </button>
            </div>
            {measurePicks.length > 0 ? (
              <div className="ms-measure-strip__picks">
                {measurePicks.map((pick, index) => (
                  <span className="ms-measure-pick" key={`${pick}-${index}`} title={pick}>
                    <span className="ms-measure-pick__index">{index + 1}</span>
                    <span className="ms-measure-pick__label">{pick}</span>
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {busy ? (
          <div className="ms-busy" role="status" aria-live="polite">
            <LoaderCircle size={16} className="ms-spin-icon" />
            <span className="ms-busy__label">{busy.label}</span>
            {formatPercent(busy.progress) ? (
              <span className="ms-busy__percent">{formatPercent(busy.progress)}</span>
            ) : null}
          </div>
        ) : null}
      </div>

      {snap && activeTool === 'measure' ? (
        <div
          className="ms-snap"
          style={{ left: snap.x, top: snap.y }}
          role="status"
          aria-live="polite"
          data-testid="snap-label"
        >
          <Magnet size={16} />
          <span>{snapText(snap.label)}</span>
        </div>
      ) : null}

      {activeTool === 'measure' && xrayPeek ? (
        <div
          className="ms-peek-chip"
          title="Sidechains within 5 Å (or Shift) are previewed as temporary sticks while picking"
        >
          <Eye size={16} />
          X-Ray peek
        </div>
      ) : null}

      {axisVisible ? (
        <div className="ms-axis" aria-label="Axis indicator" title="Axis reference indicator">
          <svg width="60" height="60" viewBox="0 0 60 60" aria-hidden="true">
            <circle
              cx="30"
              cy="30"
              r="28"
              style={{ fill: 'var(--ms-surface-float)', stroke: 'var(--ms-border-2)' }}
              strokeWidth="1"
            />
            <g strokeLinecap="round" strokeWidth="1.8">
              <line x1="30" y1="30" x2="48" y2="22" style={{ stroke: 'var(--ms-danger)' }} />
              <line x1="30" y1="30" x2="14" y2="21" style={{ stroke: 'var(--ms-success)' }} />
              <line x1="30" y1="30" x2="30" y2="9" style={{ stroke: 'var(--ms-selection)' }} />
            </g>
            <g style={{ fontFamily: 'var(--ms-font-mono)', fontWeight: 600 }} fontSize="11">
              <text x="50" y="22" style={{ fill: 'var(--ms-danger)' }}>X</text>
              <text x="2" y="20" style={{ fill: 'var(--ms-success)' }}>Y</text>
              <text x="25" y="8" style={{ fill: 'var(--ms-selection)' }}>Z</text>
            </g>
            <circle cx="30" cy="30" r="2" style={{ fill: 'var(--ms-text-2)' }} />
          </svg>
        </div>
      ) : null}

      {mountError ? (
        <div className="ms-viewport__state" role="alert">
          <div className="ms-state">
            <span className="ms-state__icon ms-state__icon--error">
              <X size={20} />
            </span>
            <p className="ms-state__title">3D viewer failed to mount</p>
            <p className="ms-state__text">{mountError}</p>
          </div>
        </div>
      ) : showWaiting ? (
        <div className="ms-viewport__state" role="status" aria-live="polite">
          <div className="ms-state">
            <LoaderCircle size={22} className="ms-spin-icon ms-state__spinner" />
            <p className="ms-state__title">Preparing 3D viewer</p>
            <p className="ms-state__text">
              Waiting for the Mol* engine to attach to <code>#molstudio-viewport</code>.
            </p>
            {objects.length > 0 ? (
              <p className="ms-state__hint">
                {objects.length} structure{objects.length === 1 ? '' : 's'} in the scene — panels and overlays stay
                interactive.
              </p>
            ) : null}
          </div>
        </div>
      ) : showEmpty ? (
        <div className="ms-viewport__state">
          <div className="ms-state ms-state--empty">
            <span className="ms-state__icon">
              <Box size={22} />
            </span>
            <p className="ms-state__title">No structure loaded</p>
            <p className="ms-state__text">
              Fetch a structure from RCSB or open a local PDB / mmCIF file from <strong>Open</strong>.
            </p>
            <div className="ms-state__actions">
              <button
                type="button"
                className="ms-btn ms-btn--primary"
                onClick={() => void handleFetchOneHsg()}
                disabled={fetchPending}
              >
                {fetchPending ? <LoaderCircle size={16} className="ms-spin-icon" /> : null}
                {fetchPending ? 'Fetching 1HSG…' : 'Fetch 1HSG'}
              </button>
            </div>
            {fetchError ? (
              <p className="ms-error-text" role="alert">
                {fetchError}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      {showHud ? <SelectionHud /> : null}

      <NoRepsHint />

      {showHint ? (
        <div className="ms-viewport__hint" aria-hidden="true">
          Drag to rotate · Shift / middle-drag to pan · Wheel to zoom · Right-click for actions
        </div>
      ) : null}

      <div className="ms-viewport__controls" role="group" aria-label="View controls">
        <button
          type="button"
          className={classNames('ms-vp-btn', mouseAnchor && 'is-open')}
          aria-haspopup="menu"
          aria-expanded={Boolean(mouseAnchor)}
          aria-label={`Mouse preset: ${MOUSE_PRESET_LABEL[profile.mousePreset]}`}
          title="Mouse preset"
          data-testid="mouse-preset"
          onClick={(event) => {
            const button = event.currentTarget;
            setMouseAnchor((anchor) => (anchor ? null : button));
          }}
        >
          <MousePointer2 size={16} />
          <span className="ms-vp-btn__label">Mouse: {MOUSE_PRESET_LABEL[profile.mousePreset]}</span>
          <ChevronDown size={16} className="ms-vp-btn__chevron" />
        </button>
        <button
          type="button"
          className="ms-vp-btn"
          disabled={objects.length === 0}
          title={objects.length === 0 ? 'No structure to fit' : 'Fit all in view'}
          aria-label="Fit all in view"
          onClick={handleFit}
        >
          <Maximize2 size={16} />
          <span className="ms-vp-btn__label">Fit</span>
        </button>
        <button
          type="button"
          className={classNames('ms-vp-btn', axisVisible && 'is-active')}
          aria-pressed={axisVisible}
          title="Toggle axis reference indicator"
          aria-label="Toggle axis indicator"
          onClick={toggleAxis}
        >
          <Compass size={16} />
          <span className="ms-vp-btn__label">Axis</span>
        </button>
      </div>

      {mouseAnchor ? (
        <Popover
          anchor={mouseAnchor}
          onClose={() => setMouseAnchor(null)}
          placement="top-end"
          role="menu"
          ariaLabel="Mouse preset"
          width={288}
          className="ms-popover--flush"
        >
          <div className="ms-menu__heading">Mouse preset</div>
          <div className="ms-menu">
            {(['modern', 'pymol'] as const).map((preset) => {
              const active = profile.mousePreset === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className={classNames('ms-menu__item', active && 'is-active')}
                  onClick={() => {
                    studioApi.setProfile({ mousePreset: preset });
                    setMouseAnchor(null);
                  }}
                >
                  <span className="ms-menu__label">
                    {MOUSE_PRESET_LABEL[preset]}
                    <span className="ms-menu__detail">{MOUSE_PRESET_DETAIL[preset]}</span>
                  </span>
                  {active ? (
                    <span className="ms-menu__check">
                      <Check size={16} />
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
          <p className="ms-hud__menu-note">
            Switch applies immediately · PyMOL double-click focus window: 250 ms.
          </p>
        </Popover>
      ) : null}

      {contextMenu ? <SceneContextMenu menu={contextMenu} /> : null}
    </section>
  );
}
