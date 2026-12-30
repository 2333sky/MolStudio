import { useEffect, useRef, useState } from 'react';
import {
  Box,
  Check,
  Expand,
  Eye,
  LoaderCircle,
  Magnet,
  Mouse,
  Waypoints,
  X,
} from 'lucide-react';
import { studioApi, useStudio } from '@/stores/studioStore';
import { PICK_GRANULARITY_LABEL } from '@/app/toolCatalog';
import {
  DEFAULT_FOCUS_INTERACTION_TYPES,
  FOCUS_INTERACTION_DETAIL,
  FOCUS_INTERACTION_LABEL,
  FOCUS_INTERACTION_TYPES,
  MOUSE_PRESET_LABEL,
} from '@/domain/constants';
import type { FocusInteractionType, MeasurementKind, MousePreset } from '@/domain/types';
import { INTERACTION_TYPE_SHORT, interactionColor } from '@/app/interactionColors';
import { useUiStore } from '@/app/uiStore';
import { classNames, formatPercent, HEX_COLOR_RE, normalizeBackground } from '@/app/format';
import { safeCall } from '@/app/actions';
import { useEscapeLayer } from '@/app/escapeStack';
import { Popover } from '@/components/common/Popover';
import { SceneContextMenu } from './SceneContextMenu';
import { NoRepsHint } from './NoRepsHint';
import { InteractionLegend } from './InteractionLegend';
import { SurfaceColorKey } from './SurfaceColorKey';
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
  pymol: 'Click toggles (sele) · blank click clears · double-click (250 ms) rolls back and focuses',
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

const MEASURE_GEOMETRY: Record<
  MeasurementKind,
  { bond: string; arc?: string; atoms: ReadonlyArray<readonly [number, number]> }
> = {
  distance: { bond: 'M5 10 L41 10', atoms: [[7, 10], [39, 10]] },
  angle: {
    bond: 'M6 15 L23 4 L40 15',
    arc: 'M14.6 9.43 Q23 15.5 31.4 9.43',
    atoms: [[6, 15], [23, 4], [40, 15]],
  },
  dihedral: {
    bond: 'M5 14 L17 5 L29 15 L41 6',
    arc: 'M12 9 Q22 2 33 11',
    atoms: [[5, 14], [17, 5], [29, 15], [41, 6]],
  },
};

function MeasureGlyph({ kind, picked }: { kind: MeasurementKind; picked: number }) {
  const geometry = MEASURE_GEOMETRY[kind] ?? MEASURE_GEOMETRY.distance;
  return (
    <svg
      className="ms-measure-glyph"
      data-kind={kind}
      viewBox="0 0 46 20"
      width={46}
      height={20}
      aria-hidden="true"
      focusable="false"
    >
      <path className="ms-measure-glyph__bond" d={geometry.bond} />
      {geometry.arc ? <path className="ms-measure-glyph__arc" d={geometry.arc} /> : null}
      {geometry.atoms.map(([cx, cy], index) => (
        <circle
          key={`${cx}-${cy}`}
          className="ms-measure-glyph__atom"
          cx={cx}
          cy={cy}
          r={2.6}
          data-filled={index < picked ? 'true' : undefined}
        />
      ))}
    </svg>
  );
}

export function Viewport() {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLElement>(null);

  const viewerReady = useStudio((state) => state.viewerReady);
  const objects = useStudio((state) => state.objects);
  const busy = useStudio((state) => state.busy);
  const activeTool = useStudio((state) => state.activeTool);
  const toolPanel = useStudio((state) => state.toolPanel);
  const pickGranularity = useStudio((state) => state.pickGranularity);
  const measureKind = useStudio((state) => state.measureKind);
  const measurePicks = useStudio((state) => state.measurePicks);
  const snap = useStudio((state) => state.snap);
  const xrayPeek = useStudio((state) => state.xrayPeek);
  const profile = useStudio((state) => state.profile);
  const lighting = useStudio((state) => state.lighting);
  const contextMenu = useStudio((state) => state.contextMenu);

  const [mountError, setMountError] = useState<string | null>(null);
  const [mouseAnchor, setMouseAnchor] = useState<HTMLElement | null>(null);
  const [focusNciAnchor, setFocusNciAnchor] = useState<HTMLElement | null>(null);
  const [fetchPending, setFetchPending] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const mouseCloseRef = useRef<(() => void) | null>(null);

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

  // The settings panel has its own Escape layer. Close that first without
  // changing the active tool; the next Escape exits Pick.
  useEscapeLayer(activeTool === 'pick' && toolPanel !== 'pick', exitPickMode);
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
          <div className="ms-pick-strip" data-testid="pick-strip">
            <span className="ms-mode-strip__dot" aria-hidden="true" />
            <span
              role="status"
              className="ms-mode-strip__title"
              title={`Pick mode: ${PICK_GRANULARITY_LABEL[pickGranularity]} granularity · selection only (Esc to exit)`}
            >
              Pick · {PICK_GRANULARITY_LABEL[pickGranularity]}
            </span>
            <button
              type="button"
              className="ms-hud__btn ms-hud__btn--close"
              aria-label="Exit Pick mode"
              title="Exit Pick mode (Esc)"
              data-testid="pick-close"
              onClick={exitPickMode}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        ) : null}
        {activeTool === 'measure' ? (
          <div className="ms-measure-strip" role="status" aria-live="polite" data-testid="measure-strip">
            <div className="ms-measure-strip__row">
              <span className="ms-mode-strip__dot" aria-hidden="true" />
              <span className="ms-mode-strip__title">Measure</span>
              <div className="ms-measure-kind" role="radiogroup" aria-label="Measurement type">
                {MEASURE_KINDS.map((kind) => (
                  <label
                    key={kind}
                    className={classNames('ms-measure-kind__seg', measureKind === kind && 'is-active')}
                    title={`${MEASURE_LABEL[kind]} · ${MEASURE_HINT[kind]}`}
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
              <span
                className="ms-measure-strip__gesture"
                title={`${MEASURE_LABEL[measureKind]} · ${MEASURE_HINT[measureKind]}`}
              >
                <MeasureGlyph kind={measureKind} picked={measurePicks.length} />
                <span className="ms-sr-only">{MEASURE_HINT[measureKind]}</span>
              </span>
              <span
                className="ms-measure-strip__count"
                data-complete={measurePicks.length >= requiredPicks ? 'true' : undefined}
                title={`${measurePicks.length} of ${requiredPicks} atoms picked`}
              >
                {measurePicks.length}/{requiredPicks}
              </span>
              <button
                type="button"
                className="ms-hud__btn ms-hud__btn--close"
                aria-label="Exit measure mode"
                title="Exit measure mode (Esc)"
                data-testid="measure-close"
                onClick={() => {
                  studioApi.cancelMeasure();
                  studioApi.setActiveTool(null);
                  if (toolPanel === 'measure') studioApi.openToolPanel(null);
                }}
              >
                <X size={14} aria-hidden="true" />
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
            <LoaderCircle size={16} className="ms-spin-icon" aria-hidden="true" />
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
          <Magnet size={13} aria-hidden="true" />
          <span>{snapText(snap.label)}</span>
        </div>
      ) : null}

      {activeTool === 'measure' && xrayPeek ? (
        <div
          className="ms-peek-chip"
          title="Sidechains within 5 Å (or Shift) are previewed as temporary sticks while picking"
        >
          <Eye size={13} aria-hidden="true" />
          X-Ray peek
        </div>
      ) : null}

      {mountError ? (
        <div className="ms-viewport__state" role="alert">
          <div className="ms-state">
            <span className="ms-state__icon ms-state__icon--error">
              <X size={16} aria-hidden="true" />
            </span>
            <p className="ms-state__title">3D viewer failed to mount</p>
            <p className="ms-state__text">{mountError}</p>
          </div>
        </div>
      ) : showWaiting ? (
        <div className="ms-viewport__state" role="status" aria-live="polite">
          <div className="ms-state" title="Waiting for the Mol* engine to attach to #molstudio-viewport.">
            <LoaderCircle size={18} className="ms-spin-icon ms-state__spinner" aria-hidden="true" />
            <p className="ms-state__title">Preparing 3D viewer</p>
            <p className="ms-state__text">Loading Mol* engine</p>
            {objects.length > 0 ? (
              <p
                className="ms-state__hint"
                title="Panels and overlays stay interactive while the 3D scene loads."
              >
                {objects.length} structure{objects.length === 1 ? '' : 's'} loaded
              </p>
            ) : null}
          </div>
        </div>
      ) : showEmpty ? (
        <div className="ms-viewport__state">
          <div className="ms-state ms-state--empty">
            <span className="ms-state__icon">
              <Box size={16} aria-hidden="true" />
            </span>
            <p className="ms-state__title">No structure loaded</p>
            <p
              className="ms-state__text"
              title="Fetch a structure from RCSB or open a local PDB / mmCIF file from Open."
            >
              RCSB fetch or local PDB / mmCIF
            </p>
            <span className="ms-sr-only">
              Fetch a structure from RCSB or open a local PDB / mmCIF file from Open.
            </span>
            <div className="ms-state__actions">
              <button
                type="button"
                className="ms-btn ms-btn--primary"
                onClick={() => void handleFetchOneHsg()}
                disabled={fetchPending}
              >
                {fetchPending ? (
                  <LoaderCircle size={14} className="ms-spin-icon" aria-hidden="true" />
                ) : null}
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

      <NoRepsHint />

      <InteractionLegend />
      <SurfaceColorKey />

      {(() => {
        const enabledFocusTypes: readonly FocusInteractionType[] =
          profile.focusInteractionTypes ?? DEFAULT_FOCUS_INTERACTION_TYPES;
        const enabledSet = new Set<FocusInteractionType>(enabledFocusTypes);
        const allEnabled = enabledSet.size === FOCUS_INTERACTION_TYPES.length;
        const noneEnabled = enabledSet.size === 0;
        const isDefault =
          enabledSet.size === DEFAULT_FOCUS_INTERACTION_TYPES.length &&
          DEFAULT_FOCUS_INTERACTION_TYPES.every((key) => enabledSet.has(key));
        const toggleFocusType = (key: FocusInteractionType) => {
          const next = enabledSet.has(key)
            ? FOCUS_INTERACTION_TYPES.filter((item) => item !== key && enabledSet.has(item))
            : FOCUS_INTERACTION_TYPES.filter((item) => item === key || enabledSet.has(item));
          studioApi.setProfile({ focusInteractionTypes: next });
        };

        return (
          <>
            <div className="ms-viewport__controls" role="group" aria-label="View controls">
              <button
                type="button"
                className={classNames('ms-vp-btn', focusNciAnchor && 'is-open')}
                aria-haspopup="menu"
                aria-expanded={Boolean(focusNciAnchor)}
                aria-label={`Focus interactions (${enabledSet.size}/${FOCUS_INTERACTION_TYPES.length})`}
                title={`Focus interactions (${enabledSet.size}/${FOCUS_INTERACTION_TYPES.length})`}
                data-testid="focus-interactions"
                onClick={(event) => {
                  const button = event.currentTarget;
                  setMouseAnchor(null);
                  setFocusNciAnchor((anchor) => (anchor ? null : button));
                }}
              >
                <Waypoints size={16} />
              </button>
              <button
                type="button"
                className={classNames('ms-vp-btn', mouseAnchor && 'is-open')}
                aria-haspopup="menu"
                aria-expanded={Boolean(mouseAnchor)}
                aria-label={`Mouse preset: ${MOUSE_PRESET_LABEL[profile.mousePreset]}`}
                title={`Mouse preset: ${MOUSE_PRESET_LABEL[profile.mousePreset]}`}
                data-testid="mouse-preset"
                onClick={(event) => {
                  const button = event.currentTarget;
                  setFocusNciAnchor(null);
                  setMouseAnchor((anchor) => (anchor ? null : button));
                }}
              >
                <Mouse size={16} />
              </button>
              <button
                type="button"
                className="ms-vp-btn"
                disabled={objects.length === 0}
                title={objects.length === 0 ? 'No structure to fit' : 'Fit all in view'}
                aria-label="Fit all in view"
                onClick={handleFit}
              >
                <Expand size={16} />
              </button>
            </div>

            {focusNciAnchor ? (
              <Popover
                anchor={focusNciAnchor}
                onClose={() => setFocusNciAnchor(null)}
                placement="top-end"
                role="menu"
                ariaLabel="Focus interactions"
                width={276}
                className="ms-popover--flush ms-popover--scroll"
              >
                <div className="ms-nci-menu__header">
                  <div className="ms-menu__heading">Focus interactions</div>
                  <div className="ms-nci-menu__actions">
                    <button
                      type="button"
                      className="ms-nci-menu__action"
                      disabled={allEnabled}
                      onClick={() =>
                        studioApi.setProfile({ focusInteractionTypes: [...FOCUS_INTERACTION_TYPES] })
                      }
                    >
                      All
                    </button>
                    <button
                      type="button"
                      className="ms-nci-menu__action"
                      disabled={isDefault}
                      onClick={() =>
                        studioApi.setProfile({
                          focusInteractionTypes: [...DEFAULT_FOCUS_INTERACTION_TYPES],
                        })
                      }
                    >
                      Default
                    </button>
                    <button
                      type="button"
                      className="ms-nci-menu__action"
                      disabled={noneEnabled}
                      onClick={() => studioApi.setProfile({ focusInteractionTypes: [] })}
                    >
                      None
                    </button>
                  </div>
                </div>
                <div className="ms-nci-menu__body">
                  <div className="ms-menu">
                    {FOCUS_INTERACTION_TYPES.map((key) => {
                      const active = enabledSet.has(key);
                      const fullLabel = FOCUS_INTERACTION_LABEL[key];
                      const shortLabel = INTERACTION_TYPE_SHORT[fullLabel] ?? fullLabel;
                      return (
                        <button
                          key={key}
                          type="button"
                          role="menuitemcheckbox"
                          aria-checked={active}
                          data-focus-interaction={key}
                          className={classNames('ms-menu__item ms-nci-menu__item', active && 'is-active')}
                          onClick={() => toggleFocusType(key)}
                        >
                          <span
                            className="ms-nci-menu__swatch"
                            style={{ backgroundColor: interactionColor(fullLabel) }}
                            aria-hidden="true"
                          />
                          <span className="ms-menu__text">
                            <span className="ms-menu__label">{shortLabel}</span>
                            <span className="ms-menu__detail">{FOCUS_INTERACTION_DETAIL[key]}</span>
                          </span>
                          <span className="ms-menu__check" aria-hidden="true">
                            {active ? <Check size={14} /> : null}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </Popover>
            ) : null}
          </>
        );
      })()}

      {mouseAnchor ? (
        <Popover
          anchor={mouseAnchor}
          onClose={() => setMouseAnchor(null)}
          closeRef={mouseCloseRef}
          placement="top-end"
          role="menu"
          ariaLabel="Mouse preset"
          width={288}
          className="ms-popover--flush ms-popover--scroll"
        >
          <div className="ms-nci-menu__header">
            <div className="ms-menu__heading">Mouse preset</div>
          </div>
          <div className="ms-nci-menu__body">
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
                      // Play the popover exit transition before unmounting.
                      if (mouseCloseRef.current) mouseCloseRef.current();
                      else setMouseAnchor(null);
                    }}
                  >
                    <span className="ms-menu__text">
                      <span className="ms-menu__label">{MOUSE_PRESET_LABEL[preset]}</span>
                      <span className="ms-menu__detail">{MOUSE_PRESET_DETAIL[preset]}</span>
                    </span>
                    <span className="ms-menu__check" aria-hidden="true">
                      {active ? <Check size={14} /> : null}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </Popover>
      ) : null}

      {contextMenu ? <SceneContextMenu menu={contextMenu} /> : null}
    </section>
  );
}
