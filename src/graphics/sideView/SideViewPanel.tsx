import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { ScanLine, X } from 'lucide-react';
import { CLIP_LIMITS, clipCommandLine, normalizeClipping } from '@/domain/clipping';
import type { CameraProjectionMode, ClippingMode, ClippingSettings } from '@/domain/types';
import { classNames } from '@/app/format';
import type { RailPanelProps } from '@/app/railExtensions';
import { studioApi, useStudio } from '@/stores/studioStore';
import {
  cameraPositionFromOrbit,
  clippingFromPlaneDrag,
  frustumCrossSectionVertices,
  orbitCameraByDelta,
  projectCameraToSideView,
  type SideViewCameraState,
  type Vec3Tuple,
} from './cameraModel';
import './SideViewPanel.css';

const VIEW_W = 320;
const VIEW_H = 212;
const PLOT_LEFT = 6;
const PLOT_RIGHT = 314;
const PLOT_TOP = 34;
const PLOT_BOTTOM = 170;
const CENTER_Y = 102;
const AXIS_Y = 170;
const POLL_INTERVAL_MS = 140; // ~7 Hz SVG poll; never faster than 15–20 Hz cap
const DRAG_THROTTLE_MS = 33; // ≤30 live camera updates/sec during pointer drag
const CLIPPING_DEBOUNCE_MS = 350;

const CLIP_MODES: Array<{ id: ClippingMode | 'off'; label: string; hint: string }> = [
  { id: 'off', label: 'Off', hint: 'No clipping' },
  { id: 'near', label: 'Near', hint: 'Cut away the front (near half-depth)' },
  { id: 'far', label: 'Far', hint: 'Cut away the back (far half-depth)' },
  { id: 'slab', label: 'Slab', hint: 'Keep a slice between near and far' },
];

const FALLBACK_CAMERA: SideViewCameraState = {
  position: [0, 0, 100],
  target: [0, 0, 0],
  up: [0, 1, 0],
  fov: Math.PI / 4,
  mode: 'perspective',
  radius: 20,
  radiusMax: 40,
};

function isVecLike(value: unknown): value is ArrayLike<number> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as ArrayLike<number>).length === 'number' &&
    (value as ArrayLike<number>).length >= 3
  );
}

function readLiveCamera(): SideViewCameraState | null {
  const raw = studioApi.getLiveCameraState?.();
  if (!raw || !isVecLike(raw.position) || !isVecLike(raw.target)) return null;
  return {
    position: [Number(raw.position[0]), Number(raw.position[1]), Number(raw.position[2])],
    target: [Number(raw.target[0]), Number(raw.target[1]), Number(raw.target[2])],
    up: isVecLike(raw.up) ? [Number(raw.up[0]), Number(raw.up[1]), Number(raw.up[2])] : [0, 1, 0],
    fov: typeof raw.fov === 'number' ? raw.fov : Math.PI / 4,
    mode: raw.mode === 'orthographic' ? 'orthographic' : 'perspective',
    radius: typeof raw.radius === 'number' ? raw.radius : 20,
    radiusMax: typeof raw.radiusMax === 'number' ? raw.radiusMax : 40,
    clipFar: raw.clipFar !== false,
    minNear: typeof raw.minNear === 'number' ? raw.minNear : 0.1,
    minFar: typeof raw.minFar === 'number' ? raw.minFar : 0,
    near: typeof raw.near === 'number' && Number.isFinite(raw.near) ? raw.near : undefined,
    far: typeof raw.far === 'number' && Number.isFinite(raw.far) ? raw.far : undefined,
    sceneCenter: isVecLike(raw.sceneCenter)
      ? [Number(raw.sceneCenter[0]), Number(raw.sceneCenter[1]), Number(raw.sceneCenter[2])]
      : undefined,
    sceneRadius: typeof raw.sceneRadius === 'number' ? raw.sceneRadius : undefined,
  };
}

/** Numeric key quantized to 1e-4 so sub-pixel jitter never triggers React state writes. */
function cameraKey(c: SideViewCameraState): string {
  const nums = [
    c.position[0], c.position[1], c.position[2],
    c.target[0], c.target[1], c.target[2],
    c.up?.[0] ?? 0, c.up?.[1] ?? 1, c.up?.[2] ?? 0,
    c.fov ?? 0, c.radius ?? 0, c.radiusMax ?? 0,
    c.near ?? -1, c.far ?? -1, c.sceneRadius ?? -1,
  ].map((n) => Math.round(Number(n) * 10_000));
  return `${c.mode ?? 'perspective'}:${nums.join(',')}`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

interface NumericFieldProps {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  decimals?: number;
  testId: string;
  onCommit: (value: number) => void;
}

/**
 * Accessible numeric editor: reflects external store/camera updates whenever
 * not being edited, and commits at most once per logical edit (350 ms debounce
 * or immediately on blur/Enter, with duplicate commits suppressed).
 */
function NumericField({ id, label, value, min, max, step = 0.1, decimals, testId, onCommit }: NumericFieldProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);
  const lastCommitRef = useRef<number | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => clearTimer, [clearTimer]);

  const commitParsed = (parsed: number, force: boolean) => {
    if (!Number.isFinite(parsed)) return;
    const clamped = round2(clamp(parsed, min, max));
    if (force || lastCommitRef.current === null || Math.abs(lastCommitRef.current - clamped) > 1e-4) {
      lastCommitRef.current = clamped;
      if (Math.abs(clamped - valueRef.current) > 1e-6 || force) onCommitRef.current(clamped);
    }
  };

  const formatted = decimals !== undefined ? value.toFixed(decimals) : String(round2(value));
  return (
    <div className="ms-sv-field">
      <label className="ms-sv-field__label" htmlFor={id}>{label}</label>
      <input
        id={id}
        data-testid={testId}
        className="ms-sv-field__input"
        type="number"
        inputMode="decimal"
        min={min}
        max={max}
        step={step}
        value={draft ?? formatted}
        onChange={(event) => {
          const raw = event.target.value;
          setDraft(raw);
          clearTimer();
          if (raw.trim() === '') return;
          const parsed = Number(raw);
          if (!Number.isFinite(parsed)) return;
          timerRef.current = window.setTimeout(() => {
            timerRef.current = null;
            commitParsed(parsed, false);
          }, CLIPPING_DEBOUNCE_MS);
        }}
        onBlur={() => {
          clearTimer();
          if (draft !== null && draft.trim() !== '') {
            const parsed = Number(draft);
            if (Number.isFinite(parsed)) {
              const clamped = round2(clamp(parsed, min, max));
              if (lastCommitRef.current === null || Math.abs(lastCommitRef.current - clamped) > 1e-4) {
                commitParsed(clamped, true);
              }
            }
          }
          lastCommitRef.current = null;
          setDraft(null);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            event.currentTarget.blur();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            clearTimer();
            lastCommitRef.current = null;
            setDraft(null);
            event.currentTarget.blur();
          }
        }}
      />
    </div>
  );
}

interface DragSession {
  kind: 'orbit' | 'near' | 'far';
  pointerId: number;
  startClientX: number;
  startClientY: number;
  pendingClientX: number;
  pendingClientY: number;
  baseCamera: SideViewCameraState;
  baseClipping: ClippingSettings;
  rafId: number | null;
  lastApplyMs: number;
}

function applyStyleAxes(clipping: ClippingSettings): { enabled: boolean; mode: ClippingMode } {
  return { enabled: clipping.enabled, mode: clipping.mode };
}

export function SideViewPanel({ onClose }: RailPanelProps) {
  const liveClipping = useStudio((state) => state.clipping);
  const cameraMode = useStudio((state) => state.cameraMode);
  const objectCount = useStudio((state) => state.objects.length);

  const initialLiveRef = useRef<SideViewCameraState | null | undefined>(undefined);
  if (initialLiveRef.current === undefined) initialLiveRef.current = readLiveCamera();

  const [liveCamera, setLiveCamera] = useState<SideViewCameraState>(
    initialLiveRef.current ?? FALLBACK_CAMERA,
  );
  const [cameraAvailable, setCameraAvailable] = useState(initialLiveRef.current !== null);
  const lastCameraKeyRef = useRef(cameraKey(initialLiveRef.current ?? FALLBACK_CAMERA));

  const [previewClipping, setPreviewClipping] = useState<ClippingSettings | null>(null);
  const previewRef = useRef<ClippingSettings | null>(null);
  const clipTimerRef = useRef<number | null>(null);
  const dragRef = useRef<DragSession | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const sectionRef = useRef<HTMLElement>(null);

  useEffect(() => {
    previewRef.current = previewClipping;
  }, [previewClipping]);

  // Live camera polling only while the panel is mounted; pauses during local drag
  // sessions so external snapshots never fight an in-progress pointer gesture.
  useEffect(() => {
    let disposed = false;
    const tick = () => {
      if (disposed || dragRef.current) return;
      const next = readLiveCamera();
      if (!next) {
        setCameraAvailable(false);
        return;
      }
      setCameraAvailable(true);
      const key = cameraKey(next);
      if (key !== lastCameraKeyRef.current) {
        lastCameraKeyRef.current = key;
        setLiveCamera(next);
      }
    };
    tick();
    const interval = window.setInterval(tick, POLL_INTERVAL_MS);
    return () => {
      disposed = true;
      window.clearInterval(interval);
    };
  }, []);

  // Focus the non-modal dialog on open and restore the rail trigger on close.
  useEffect(() => {
    const trigger = document.querySelector<HTMLElement>('[data-rail-tool="side-view"]');
    sectionRef.current?.focus({ preventScroll: true });
    return () => {
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);

  // Cleanup every scheduled frame and timer on unmount.
  useEffect(() => {
    return () => {
      const session = dragRef.current;
      if (session?.rafId !== null && session?.rafId !== undefined) {
        cancelAnimationFrame(session.rafId);
      }
      dragRef.current = null;
      if (clipTimerRef.current !== null) window.clearTimeout(clipTimerRef.current);
    };
  }, []);

  const modelCamera = useMemo<SideViewCameraState>(
    () => ({ ...liveCamera, mode: cameraMode }),
    [liveCamera, cameraMode],
  );
  const effectiveClipping = previewClipping ?? liveClipping;
  const p = useMemo(
    () => projectCameraToSideView(modelCamera, effectiveClipping),
    [modelCamera, effectiveClipping],
  );

  // Depth window (axial angstrom measured from the eye along forward) and
  // uniform px-per-angstrom scale so frustum slopes equal true tan(fov/2).
  const geometry = useMemo(() => {
    const minPlane = Math.min(0, p.nearDistanceFromEye);
    const maxPlane = Math.max(
      p.farDistanceFromEye,
      p.molstarFarDistance,
      p.distance + p.envelope.halfDepth * 0.5,
      p.distance * 1.25,
      25,
    );
    const minS = Math.min(0, minPlane) - Math.max(0.5, (maxPlane - minPlane) * 0.025);
    const maxS = maxPlane + (maxPlane - minS) * 0.03;
    const scale = (PLOT_RIGHT - PLOT_LEFT) / Math.max(1e-3, maxS - minS);
    const x = (depthFromEye: number) => PLOT_LEFT + (depthFromEye - minS) * scale;
    return { minS, maxS, scale, x };
  }, [p]);

  const commitClipping = useCallback((settings: ClippingSettings) => {
    if (clipTimerRef.current !== null) {
      window.clearTimeout(clipTimerRef.current);
      clipTimerRef.current = null;
    }
    const normalized = normalizeClipping(settings);
    const pending = studioApi.setClipping(normalized);
    if (pending && typeof pending.catch === 'function') pending.catch(() => undefined);
    previewRef.current = null;
    setPreviewClipping(null);
  }, []);

  const scheduleClippingCommit = useCallback((settings: ClippingSettings) => {
    const normalized = normalizeClipping(settings);
    previewRef.current = normalized;
    setPreviewClipping(normalized);
    if (clipTimerRef.current !== null) window.clearTimeout(clipTimerRef.current);
    clipTimerRef.current = window.setTimeout(() => {
      clipTimerRef.current = null;
      commitClipping(normalized);
    }, CLIPPING_DEBOUNCE_MS);
  }, [commitClipping]);

  const flushScheduledClipping = useCallback(() => {
    if (previewRef.current) {
      commitClipping(previewRef.current);
    } else if (clipTimerRef.current !== null) {
      window.clearTimeout(clipTimerRef.current);
      clipTimerRef.current = null;
    }
  }, [commitClipping]);

  const applyOrbitPosition = useCallback((position: Vec3Tuple, base: SideViewCameraState) => {
    const target: Vec3Tuple = [Number(base.target[0]), Number(base.target[1]), Number(base.target[2])];
    studioApi.setLiveCameraState({ position, target });
    setLiveCamera((prev) => {
      const next = { ...prev, position };
      lastCameraKeyRef.current = cameraKey(next);
      return next;
    });
  }, []);

  const svgUnitsPerClientPx = () => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || !(rect.width > 0)) return 1;
    return VIEW_W / rect.width;
  };

  const computeDragResult = (session: DragSession, clientX: number, clientY: number) => {
    const dxSvg = (clientX - session.startClientX) * svgUnitsPerClientPx();
    const dySvg = (clientY - session.startClientY) * svgUnitsPerClientPx();
    if (session.kind === 'orbit') {
      const position = orbitCameraByDelta(session.baseCamera, dxSvg * 0.35, -dySvg * 0.35);
      return { position, base: session.baseCamera };
    }
    const axialDelta = dxSvg / geometry.scale;
    const next = clippingFromPlaneDrag(
      session.baseClipping,
      session.kind === 'near' ? 'near' : 'far',
      axialDelta,
    );
    return { clipping: next };
  };

  const scheduleDragFrame = (session: DragSession) => {
    if (session.rafId !== null) return;
    session.rafId = requestAnimationFrame((timestamp) => {
      session.rafId = null;
      if (dragRef.current !== session) return;
      if (timestamp - session.lastApplyMs < DRAG_THROTTLE_MS) {
        scheduleDragFrame(session);
        return;
      }
      session.lastApplyMs = timestamp;
      const result = computeDragResult(session, session.pendingClientX, session.pendingClientY);
      if ('position' in result && result.position) {
        applyOrbitPosition(result.position, result.base);
      } else if ('clipping' in result && result.clipping) {
        previewRef.current = result.clipping;
        setPreviewClipping(result.clipping);
      }
    });
  };

  const startDrag = (kind: DragSession['kind'], event: ReactPointerEvent<Element>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const session: DragSession = {
      kind,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      pendingClientX: event.clientX,
      pendingClientY: event.clientY,
      baseCamera: { ...modelCamera },
      baseClipping: { ...effectiveClipping },
      rafId: null,
      lastApplyMs: 0,
    };
    dragRef.current = session;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is optional in synthetic/jsdom environments.
    }

    const target = event.currentTarget as HTMLElement;
    const onMove = (moveEvent: PointerEvent) => {
      if (dragRef.current !== session || moveEvent.pointerId !== session.pointerId) return;
      session.pendingClientX = moveEvent.clientX;
      session.pendingClientY = moveEvent.clientY;
      scheduleDragFrame(session);
    };
    const onEnd = (endEvent: PointerEvent) => {
      if (dragRef.current !== session) return;
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onEnd);
      target.removeEventListener('pointercancel', onEnd);
      if (session.rafId !== null) cancelAnimationFrame(session.rafId);
      const lastX = endEvent.type === 'pointerup' ? endEvent.clientX : session.pendingClientX;
      const lastY = endEvent.type === 'pointerup' ? endEvent.clientY : session.pendingClientY;
      // Flush any movement that arrived after the last throttled frame.
      const moved = lastX !== session.startClientX || lastY !== session.startClientY;
      if (moved) {
        const result = computeDragResult(session, lastX, lastY);
        if ('position' in result && result.position) {
          applyOrbitPosition(result.position, result.base);
        } else if ('clipping' in result && result.clipping) {
          commitClipping(result.clipping);
        }
      }
      dragRef.current = null;
      if (session.kind !== 'orbit' && !moved) previewRef.current = null;
      try {
        target.releasePointerCapture(session.pointerId);
      } catch {
        // ignore
      }
    };

    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onEnd);
    target.addEventListener('pointercancel', onEnd);
  };

  const orbitStep = (deltaAz: number, deltaEl: number) => {
    const position = orbitCameraByDelta(modelCamera, deltaAz, deltaEl);
    applyOrbitPosition(position, modelCamera);
  };

  const onEyeKeyDown = (event: ReactKeyboardEvent<SVGGElement>) => {
    const factor = event.shiftKey ? 3 : 1;
    const moves: Record<string, [number, number]> = {
      ArrowLeft: [-5 * factor, 0],
      ArrowRight: [5 * factor, 0],
      ArrowUp: [0, 5 * factor],
      ArrowDown: [0, -5 * factor],
    };
    if (event.key in moves) {
      event.preventDefault();
      const [dAz, dEl] = moves[event.key];
      orbitStep(dAz, dEl);
    } else if (event.key === 'Home') {
      event.preventDefault();
      applyOrbitPosition(
        cameraPositionFromOrbit(modelCamera, { azimuthDegrees: 0, elevationDegrees: 0 }),
        modelCamera,
      );
    }
  };

  const onPlaneKeyDown = (plane: 'near' | 'far', event: ReactKeyboardEvent<SVGGElement>) => {
    const step = (event.shiftKey ? 5 : 1) * (event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0);
    if (step !== 0) {
      event.preventDefault();
      scheduleClippingCommit(clippingFromPlaneDrag(effectiveClipping, plane, step));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      flushScheduledClipping();
    }
  };

  const commitClippingMode = (nextMode: ClippingMode | 'off') => {
    const current = normalizeClipping(liveClipping);
    commitClipping({
      enabled: nextMode !== 'off',
      mode: nextMode === 'off' ? current.mode : nextMode,
      near: current.near,
      far: current.far,
    });
  };

  const commitNearValue = (nearValue: number) => {
    const current = normalizeClipping(effectiveClipping);
    const near = clamp(round2(nearValue), CLIP_LIMITS.minNear, CLIP_LIMITS.maxNear);
    const far = current.mode === 'slab' ? Math.max(current.far, near) : current.far;
    commitClipping({ ...current, near, far });
  };

  const commitFarValue = (farValue: number) => {
    const current = normalizeClipping(effectiveClipping);
    const far = clamp(round2(farValue), CLIP_LIMITS.minFar, CLIP_LIMITS.maxFar);
    const near = current.mode === 'slab' ? Math.min(current.near, far) : current.near;
    commitClipping({ ...current, near, far });
  };

  const commitAngleValue = (key: 'azimuth' | 'elevation', degrees: number) => {
    const patch = key === 'azimuth' ? { azimuthDegrees: degrees } : { elevationDegrees: degrees };
    applyOrbitPosition(cameraPositionFromOrbit(modelCamera, patch), modelCamera);
  };

  const switchProjection = (mode: CameraProjectionMode) => {
    if (mode === cameraMode) return;
    void studioApi
      .executeCommand(mode === 'orthographic' ? 'set orthoscopic, on' : 'set orthoscopic, off')
      .catch(() => undefined);
  };

  const nearX = geometry.x(p.nearDistanceFromEye);
  const farX = geometry.x(p.farDistanceFromEye);
  const eyeX = geometry.x(0);
  const targetX = geometry.x(p.distance);
  const envLeft = geometry.x(p.envelope.centerDistanceFromEye - p.envelope.halfDepth);
  const envRight = geometry.x(p.envelope.centerDistanceFromEye + p.envelope.halfDepth);
  const envHalfHeightPx = p.envelope.halfHeight * geometry.scale;
  const envCenterY = CENTER_Y - p.envelope.offsetUp * geometry.scale;

  const sFrustumEnd = geometry.maxS + 5;
  const frustumPoints = frustumCrossSectionVertices(p, 0, sFrustumEnd)
    .map((pt) => `${geometry.x(pt.depth).toFixed(2)},${(CENTER_Y - pt.vertical * geometry.scale).toFixed(2)}`)
    .join(' ');

  const axisTicks = useMemo(() => {
    const steps = [1, 2, 5, 10, 20, 50, 100, 200, 500];
    const step = steps.find((s) => s * geometry.scale >= 38) ?? 1000;
    const out: number[] = [];
    const first = Math.ceil(geometry.minS / step) * step;
    for (let v = first; v <= geometry.maxS + 1e-6 && out.length < 14; v += step) {
      if (v >= 0) out.push(round2(v));
    }
    return out;
  }, [geometry]);

  const directionArrowEnd = Math.min(
    Math.max(eyeX + 18, targetX - 4),
    Math.min(PLOT_RIGHT - 8, eyeX + 64),
  );
  const nearLabelX = clamp(nearX, PLOT_LEFT + 32, PLOT_RIGHT - 32);
  const farLabelX = clamp(farX, PLOT_LEFT + 32, PLOT_RIGHT - 32);
  const clipAxes = applyStyleAxes(effectiveClipping);

  return (
    <section
      ref={sectionRef}
      className="ms-tool-panel ms-side-view-panel"
      id="ms-tool-panel-side-view"
      role="dialog"
      aria-modal="false"
      aria-label="Side View panel"
      data-testid="side-view-panel"
      tabIndex={-1}
    >
      <header className="ms-tool-panel__header">
        <span className="ms-tool-panel__icon" aria-hidden="true">
          <ScanLine size={16} strokeWidth={1.5} />
        </span>
        <h2 className="ms-tool-panel__title">Side View</h2>
        <button
          type="button"
          className="ms-icon-btn ms-side-view__close"
          aria-label="Close Side View panel"
          title="Close panel"
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </header>

      <div className="ms-tool-panel__scroll">
        <div className="ms-tool-panel__body ms-side-view">
          <div className="ms-sv-modebar">
            <div className="ms-sv-proj-seg" role="group" aria-label="Projection mode">
              <button
                type="button"
                className={classNames('ms-sv-seg-btn', cameraMode === 'perspective' && 'is-active')}
                aria-pressed={cameraMode === 'perspective'}
                data-testid="side-view-proj-perspective"
                onClick={() => switchProjection('perspective')}
              >
                Perspective
              </button>
              <button
                type="button"
                className={classNames('ms-sv-seg-btn', cameraMode === 'orthographic' && 'is-active')}
                aria-pressed={cameraMode === 'orthographic'}
                data-testid="side-view-proj-orthographic"
                onClick={() => switchProjection('orthographic')}
              >
                Orthographic
              </button>
            </div>
          </div>

          <p className="ms-sv-proj-note" data-testid="side-view-projection-label">
            {p.mode === 'orthographic'
              ? 'Parallel projection bounds (no perspective convergence)'
              : 'Perspective frustum (converging to camera eye)'}
            {!cameraAvailable ? ' · Camera connecting…' : ''}
          </p>

          <div className="ms-sv-canvas-wrap">
            <svg
              ref={svgRef}
              viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
              className="ms-sv-svg"
              role="img"
              aria-label="Camera eye, frustum and clipping plane cross-section"
              data-testid="side-view-svg"
              data-mode={p.mode}
              data-fov-deg={p.fovDegrees.toFixed(3)}
              data-distance={p.distance.toFixed(3)}
              data-azimuth={p.azimuthDegrees.toFixed(3)}
              data-elevation={p.elevationDegrees.toFixed(3)}
              data-near={effectiveClipping.near}
              data-far={effectiveClipping.far}
              data-near-x={nearX.toFixed(2)}
              data-far-x={farX.toFixed(2)}
            >
              <defs>
                <clipPath id="ms-side-view-plot-clip">
                  <rect x={PLOT_LEFT} y={PLOT_TOP} width={PLOT_RIGHT - PLOT_LEFT} height={PLOT_BOTTOM - PLOT_TOP} />
                </clipPath>
                <marker
                  id="ms-side-view-arrowhead"
                  viewBox="0 0 6 6"
                  refX="5"
                  refY="3"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 0.5 L 6 3 L 0 5.5 z" className="ms-sv-arrowhead" />
                </marker>
              </defs>

              <rect
                x={PLOT_LEFT}
                y={PLOT_TOP}
                width={PLOT_RIGHT - PLOT_LEFT}
                height={PLOT_BOTTOM - PLOT_TOP}
                className="ms-sv-plot-bg"
              />

              <g clipPath="url(#ms-side-view-plot-clip)">
                <polygon
                  points={frustumPoints}
                  className={classNames('ms-sv-frustum', p.mode === 'orthographic' && 'is-ortho')}
                  data-testid="side-view-frustum"
                  data-projection={p.mode}
                  onPointerDown={(event) => startDrag('orbit', event)}
                />
                {(p.nearActive || p.farActive) ? (
                  <rect
                    x={nearX}
                    y={PLOT_TOP}
                    width={Math.max(1, farX - nearX)}
                    height={PLOT_BOTTOM - PLOT_TOP}
                    className="ms-sv-slab-window"
                    data-testid="side-view-slab-window"
                  />
                ) : null}
                <rect
                  x={envLeft}
                  y={envCenterY - envHalfHeightPx}
                  width={Math.max(8, envRight - envLeft)}
                  height={Math.max(8, envHalfHeightPx * 2)}
                  className="ms-sv-envelope"
                  data-testid="side-view-envelope"
                  pointerEvents="none"
                />
                <line
                  x1={targetX}
                  x2={targetX}
                  y1={PLOT_TOP}
                  y2={AXIS_Y}
                  className="ms-sv-target-line"
                  pointerEvents="none"
                />
                <line
                  x1={eyeX + 6}
                  y1={CENTER_Y}
                  x2={directionArrowEnd}
                  y2={CENTER_Y}
                  className="ms-sv-direction"
                  markerEnd="url(#ms-side-view-arrowhead)"
                  data-testid="side-view-direction"
                  pointerEvents="none"
                />

                {/* Near and far domain plane lines: solid when active for mode, dashed otherwise. */}
                <line
                  x1={nearX}
                  x2={nearX}
                  y1={PLOT_TOP}
                  y2={PLOT_BOTTOM}
                  className={classNames('ms-sv-plane', 'ms-sv-plane--near', p.nearActive && 'is-active')}
                  data-testid="side-view-near-plane"
                  data-active={p.nearActive}
                  pointerEvents="none"
                />
                <line
                  x1={farX}
                  x2={farX}
                  y1={PLOT_TOP}
                  y2={PLOT_BOTTOM}
                  className={classNames('ms-sv-plane', 'ms-sv-plane--far', p.farActive && 'is-active')}
                  data-testid="side-view-far-plane"
                  data-active={p.farActive}
                  pointerEvents="none"
                />
              </g>

              {/* Axis and hardware plane reference ticks. */}
              <line x1={PLOT_LEFT} x2={PLOT_RIGHT} y1={AXIS_Y} y2={AXIS_Y} className="ms-sv-axis" />
              <path
                d={`M ${targetX - 3.5} ${AXIS_Y - 5} L ${targetX + 3.5} ${AXIS_Y - 5} L ${targetX} ${AXIS_Y} Z`}
                className="ms-sv-target-tick"
                aria-label={`Target at ${p.distance.toFixed(1)} angstroms from eye`}
              />
              {axisTicks.map((tick) => (
                <g key={tick}>
                  <line x1={geometry.x(tick)} x2={geometry.x(tick)} y1={AXIS_Y} y2={AXIS_Y + 4} className="ms-sv-tick" />
                  <text x={geometry.x(tick)} y={AXIS_Y + 14} textAnchor="middle" className="ms-sv-axis-label">
                    {tick}
                  </text>
                </g>
              ))}
              <text x={PLOT_LEFT + 2} y={VIEW_H - 5} className="ms-sv-axis-caption">
                Depth from eye (Å)
              </text>
              <text x={PLOT_RIGHT - 2} y={VIEW_H - 5} textAnchor="end" className="ms-sv-axis-caption">
                {objectCount > 0 ? 'Scene envelope proxy' : 'Schematic envelope'}
              </text>

              <text x={nearLabelX} y={13} textAnchor="middle" className="ms-sv-plane-label">
                Near {effectiveClipping.near} Å{p.nearActive ? '' : ' (off)'}
              </text>
              <text x={farLabelX} y={27} textAnchor="middle" className="ms-sv-plane-label">
                Far {effectiveClipping.far} Å{p.farActive ? '' : ' (off)'}
              </text>

              {/* Interactive handles (rendered above frustum; 40+ unit hit areas). */}
              <g
                role="slider"
                tabIndex={0}
                aria-label="Near clipping plane"
                aria-valuemin={CLIP_LIMITS.minNear}
                aria-valuemax={CLIP_LIMITS.maxNear}
                aria-valuenow={effectiveClipping.near}
                aria-valuetext={`Near plane ${effectiveClipping.near} angstroms toward eye from target`}
                data-testid="side-view-near-handle"
                className="ms-sv-handle"
                onPointerDown={(event) => startDrag('near', event)}
                onKeyDown={(event) => onPlaneKeyDown('near', event)}
                onBlur={flushScheduledClipping}
              >
                <rect x={nearX - 20} y={PLOT_TOP} width={40} height={PLOT_BOTTOM - PLOT_TOP} fill="transparent" />
                <line x1={nearX} x2={nearX} y1={PLOT_TOP} y2={PLOT_BOTTOM} className="ms-sv-hit-line" />
                <rect x={nearX - 4} y={PLOT_TOP} width={8} height={12} rx={2} className="ms-sv-grip" />
              </g>
              <g
                role="slider"
                tabIndex={0}
                aria-label="Far clipping plane"
                aria-valuemin={CLIP_LIMITS.minFar}
                aria-valuemax={CLIP_LIMITS.maxFar}
                aria-valuenow={effectiveClipping.far}
                aria-valuetext={`Far plane ${effectiveClipping.far} angstroms away from target`}
                data-testid="side-view-far-handle"
                className="ms-sv-handle"
                onPointerDown={(event) => startDrag('far', event)}
                onKeyDown={(event) => onPlaneKeyDown('far', event)}
                onBlur={flushScheduledClipping}
              >
                <rect x={farX - 20} y={PLOT_TOP} width={40} height={PLOT_BOTTOM - PLOT_TOP} fill="transparent" />
                <line x1={farX} x2={farX} y1={PLOT_TOP} y2={PLOT_BOTTOM} className="ms-sv-hit-line" />
                <rect x={farX - 4} y={PLOT_TOP} width={8} height={12} rx={2} className="ms-sv-grip" />
              </g>

              <g
                role="slider"
                tabIndex={0}
                aria-label="Camera orbit orientation"
                aria-valuemin={-180}
                aria-valuemax={180}
                aria-valuenow={round2(p.azimuthDegrees)}
                aria-valuetext={`Azimuth ${p.azimuthDegrees.toFixed(1)} degrees, elevation ${p.elevationDegrees.toFixed(1)} degrees`}
                data-testid="side-view-eye-handle"
                className="ms-sv-eye-handle"
                onPointerDown={(event) => startDrag('orbit', event)}
                onKeyDown={onEyeKeyDown}
              >
                <circle cx={eyeX} cy={CENTER_Y} r={21} fill="transparent" />
                <circle cx={eyeX} cy={CENTER_Y} r={6.5} className="ms-sv-eye-dot" />
                <text x={eyeX} y={CENTER_Y - 11} textAnchor="middle" className="ms-sv-eye-label">Eye</text>
              </g>
            </svg>
          </div>

          <div className="ms-sv-readouts" data-testid="side-view-readouts">
            <div className="ms-sv-readout">
              <span className="ms-sv-readout__label">FOV</span>
              <span className="ms-sv-readout__value" data-testid="side-view-fov-value">{p.fovDegrees.toFixed(1)}°</span>
            </div>
            <div className="ms-sv-readout">
              <span className="ms-sv-readout__label">Distance</span>
              <span className="ms-sv-readout__value" data-testid="side-view-distance-value">{p.distance.toFixed(1)} Å</span>
            </div>
            <div className="ms-sv-readout ms-sv-readout--wide">
              <span className="ms-sv-readout__label">Forward</span>
              <span className="ms-sv-readout__value" data-testid="side-view-forward-value">
                {p.forward.map((n) => (Object.is(n, -0) ? 0 : n).toFixed(2)).join(', ')}
              </span>
            </div>
          </div>

          <section className="ms-sv-section" aria-label="Camera orientation controls">
            <div className="ms-sv-grid2">
              <NumericField
                id="side-view-azimuth"
                label="Azimuth (°)"
                value={p.azimuthDegrees}
                min={-180}
                max={180}
                decimals={1}
                testId="side-view-azimuth-input"
                onCommit={(v) => commitAngleValue('azimuth', v)}
              />
              <NumericField
                id="side-view-elevation"
                label="Elevation (°)"
                value={p.elevationDegrees}
                min={-89.5}
                max={89.5}
                decimals={1}
                testId="side-view-elevation-input"
                onCommit={(v) => commitAngleValue('elevation', v)}
              />
              <NumericField
                id="side-view-distance"
                label="Distance (Å)"
                value={p.distance}
                min={1}
                max={5000}
                decimals={1}
                testId="side-view-distance-input"
                onCommit={(v) => applyOrbitPosition(cameraPositionFromOrbit(modelCamera, { distance: v }), modelCamera)}
              />
              <NumericField
                id="side-view-fov"
                label="Vertical FOV (°)"
                value={p.fovDegrees}
                min={5}
                max={150}
                decimals={1}
                testId="side-view-fov-input"
                onCommit={(deg) => studioApi.setLiveCameraState({ fov: (deg * Math.PI) / 180 })}
              />
            </div>
            <div className="ms-sv-rotate-row">
              <button
                type="button"
                className="ms-sv-btn"
                data-testid="side-view-rotate-left"
                onClick={() => orbitStep(-15, 0)}
                title="Rotate azimuth 15° left"
              >
                Rotate left 15°
              </button>
              <button
                type="button"
                className="ms-sv-btn"
                data-testid="side-view-rotate-right"
                onClick={() => orbitStep(15, 0)}
                title="Rotate azimuth 15° right"
              >
                Rotate right 15°
              </button>
            </div>
          </section>

          <section className="ms-sv-section" aria-label="Clipping controls">
            <div className="ms-sv-seg ms-clip-modes" role="group" aria-label="Side View clipping mode">
              {CLIP_MODES.map((item) => {
                const active = clipAxes.enabled ? clipAxes.mode === item.id : item.id === 'off';
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={classNames('ms-sv-seg-btn', active && 'is-active')}
                    aria-pressed={active}
                    title={item.hint}
                    data-side-view-clip-mode={item.id}
                    onClick={() => commitClippingMode(item.id)}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
            <div className="ms-sv-grid2">
              <NumericField
                id="side-view-near-input"
                label="Near slab (Å)"
                value={effectiveClipping.near}
                min={CLIP_LIMITS.minNear}
                max={CLIP_LIMITS.maxNear}
                testId="side-view-near-input"
                onCommit={commitNearValue}
              />
              <NumericField
                id="side-view-far-input"
                label="Far slab (Å)"
                value={effectiveClipping.far}
                min={CLIP_LIMITS.minFar}
                max={CLIP_LIMITS.maxFar}
                testId="side-view-far-input"
                onCommit={commitFarValue}
              />
            </div>
            <div className="ms-sv-clip-readout" data-testid="side-view-clipping-value">
              <span>Clipping</span>
              <code>{clipCommandLine(effectiveClipping)}</code>
            </div>
          </section>

          <p className="ms-sv-hint">
            Schematic top-elevation proxy — not a second renderer. Drag the frustum or eye to orbit; drag
            near/far lines to position the slab (committed on release).
          </p>
        </div>
      </div>
    </section>
  );
}

export default SideViewPanel;
