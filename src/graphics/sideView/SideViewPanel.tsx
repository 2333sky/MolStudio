import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { Info, ScanLine } from 'lucide-react';
import type { RailPanelProps } from '@/app/railExtensions';
import { ToolPanel } from '@/components/panels/ToolPanel';
import { NumberInput, Switch } from '@/components/ui';
import {
  CLIP_LIMITS,
  clipCommandLine,
  clippingFarActive,
  clippingNearActive,
} from '@/domain/clipping';
import type { ClippingSettings } from '@/domain/types';
import { studioApi, useStudio } from '@/stores/studioStore';
import {
  cameraPositionFromEyeDrag,
  clippingFromPlaneDrag,
  frustumCrossSectionVertices,
  frustumHalfExtentAt,
  projectAtomsToSideSilhouette,
  projectCameraToSideView,
  type SideViewCameraState,
  type Vec3Tuple,
} from './cameraModel';
import './SideViewPanel.css';

const VIEW_W = 300;
const VIEW_H = 196;
const PAD_L = 22;
const PLOT_W = 262;
const PAD_T = 14;
const PLOT_H = 132;
const CY = PAD_T + PLOT_H / 2;
const PLOT_BOTTOM = PAD_T + PLOT_H;

function vec3(value: unknown, fallback: Vec3Tuple): Vec3Tuple {
  if (Array.isArray(value) && value.length >= 3) {
    const n = [Number(value[0]), Number(value[1]), Number(value[2])];
    if (n.every((v) => Number.isFinite(v))) return [n[0]!, n[1]!, n[2]!];
  }
  return [...fallback] as Vec3Tuple;
}

function cameraKey(c: SideViewCameraState): string {
  return JSON.stringify([
    Array.from(c.position).map((v) => Math.round(Number(v) * 1e4) / 1e4),
    Array.from(c.target).map((v) => Math.round(Number(v) * 1e4) / 1e4),
    c.up ? Array.from(c.up) : null,
    c.fov ?? null,
    c.mode ?? 'perspective',
    c.radius ?? null,
    c.radiusMax ?? null,
    c.near ?? null,
    c.far ?? null,
  ]);
}

function readLiveCamera(cameraMode: 'perspective' | 'orthographic'): SideViewCameraState {
  const raw = studioApi.getLiveCameraState?.() ?? null;
  if (!raw || !Array.isArray(raw.position) || !Array.isArray(raw.target)) {
    return {
      position: [0, 0, 50],
      target: [0, 0, 0],
      up: [0, 1, 0],
      fov: Math.PI / 4,
      mode: cameraMode,
    };
  }
  return {
    position: vec3(raw.position, [0, 0, 50]),
    target: vec3(raw.target, [0, 0, 0]),
    up: vec3(raw.up, [0, 1, 0]),
    fov: typeof raw.fov === 'number' && Number.isFinite(raw.fov) ? raw.fov : Math.PI / 4,
    mode: raw.mode === 'orthographic' || cameraMode === 'orthographic' ? 'orthographic' : 'perspective',
    ...(typeof raw.radius === 'number' ? { radius: raw.radius } : {}),
    ...(typeof raw.radiusMax === 'number' ? { radiusMax: raw.radiusMax } : {}),
    ...(typeof raw.near === 'number' ? { near: raw.near } : {}),
    ...(typeof raw.far === 'number' ? { far: raw.far } : {}),
    ...(raw.sceneCenter ? { sceneCenter: vec3(raw.sceneCenter, [0, 0, 0]) } : {}),
    ...(typeof raw.sceneRadius === 'number' ? { sceneRadius: raw.sceneRadius } : {}),
  };
}

function planeMode(nearOn: boolean, farOn: boolean, fallback: ClippingSettings['mode']): ClippingSettings['mode'] {
  if (nearOn && farOn) return 'slab';
  if (nearOn) return 'near';
  if (farOn) return 'far';
  return fallback === 'near' || fallback === 'far' ? fallback : 'slab';
}

type DragState =
  | {
      kind: 'near' | 'far';
      pointerId: number;
      startClientX: number;
      baseClipping: ClippingSettings;
      latest: ClippingSettings;
    }
  | {
      kind: 'eye';
      pointerId: number;
      startClientX: number;
      baseCamera: SideViewCameraState;
      lastSentAt: number;
    };

export function SideViewPanel({ onClose }: Partial<RailPanelProps> = {}) {
  const domainClipping = useStudio((s) => s.clipping);
  const cameraMode = useStudio((s) => s.cameraMode);
  const objects = useStudio((s) => s.objects);

  const [liveCamera, setLiveCamera] = useState<SideViewCameraState>(() => readLiveCamera(cameraMode));
  const [dragPreviewClip, setDragPreviewClip] = useState<ClippingSettings | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const liveKeyRef = useRef<string>(cameraKey(liveCamera));

  const acceptCamera = useCallback((next: SideViewCameraState) => {
    const key = cameraKey(next);
    if (key === liveKeyRef.current) return;
    liveKeyRef.current = key;
    setLiveCamera(next);
  }, []);

  const refreshCamera = useCallback(() => {
    acceptCamera(readLiveCamera(cameraMode));
  }, [acceptCamera, cameraMode]);

  useEffect(() => {
    refreshCamera();
    const unsub = studioApi.subscribeLiveCamera?.(refreshCamera);
    return () => {
      if (unsub) unsub();
    };
  }, [refreshCamera]);

  // Cancel uncommitted adapter-side clip preview if the panel unmounts mid-drag.
  useEffect(() => {
    return () => {
      const drag = dragRef.current;
      if (drag && drag.kind !== 'eye') void studioApi.cancelClippingPreview?.();
    };
  }, []);

  const clipping = dragPreviewClip ?? domainClipping;
  const nearOn = clippingNearActive(clipping);
  const farOn = clippingFarActive(clipping);

  const projection = useMemo(
    () => projectCameraToSideView(liveCamera, clipping),
    [liveCamera, clipping],
  );

  const span = Math.max(
    40,
    projection.farDistanceFromEye * 1.2,
    (projection.distance + Math.max(5, projection.farOffset)) * 1.25,
    projection.drawnFarDistanceFromEye * 1.15,
  );

  const xOf = useCallback(
    (depthFromEye: number) => PAD_L + (depthFromEye / span) * PLOT_W,
    [span],
  );

  const depthOfClientX = useCallback(
    (clientX: number) => {
      const rect = svgRef.current?.getBoundingClientRect();
      const width = rect && rect.width > 0 ? rect.width : PLOT_W * 1.1;
      const left = rect ? rect.left : 0;
      const svgX = ((clientX - left) * VIEW_W) / width;
      return ((svgX - PAD_L) / PLOT_W) * span;
    },
    [span],
  );

  const allAtoms = useMemo(() => {
    const list: { x: number; y: number; z: number }[] = [];
    for (const obj of objects) {
      const atoms = (obj as unknown as { atoms?: unknown }).atoms;
      if (!Array.isArray(atoms)) continue;
      for (const a of atoms as Array<{ x: number; y: number; z: number }>) {
        list.push({ x: a.x, y: a.y, z: a.z });
        if (list.length >= 3000) return list;
      }
    }
    return list;
  }, [objects]);

  const silhouette = useMemo(
    () => projectAtomsToSideSilhouette(allAtoms, projection, 2000),
    [allAtoms, projection],
  );

  const halfExtentRef = Math.max(
    frustumHalfExtentAt(projection, Math.min(span, projection.distance)),
    projection.orthoHalfHeight,
    8,
  );
  const yScale = (PLOT_H * 0.44) / halfExtentRef;
  const yOf = useCallback((vertical: number) => CY - vertical * yScale, [yScale]);

  const frustumFromDepth = nearOn ? Math.max(0, projection.nearDistanceFromEye) : 0;
  const frustumToDepth = Math.min(
    span,
    farOn ? Math.max(frustumFromDepth, projection.farDistanceFromEye) : span * 0.94,
  );
  const frustumVerts = useMemo(
    () => frustumCrossSectionVertices(projection, frustumFromDepth, frustumToDepth),
    [projection, frustumFromDepth, frustumToDepth],
  );
  const frustumPoints = frustumVerts
    .map((v) => `${xOf(v.depth).toFixed(2)},${yOf(v.vertical).toFixed(2)}`)
    .join(' ');

  const nearX = xOf(Math.max(0, projection.nearDistanceFromEye));
  const farX = xOf(projection.farDistanceFromEye);
  const targetX = xOf(projection.distance);
  const eyeX = xOf(0);

  const commitPlanes = (nOn: boolean, fOn: boolean, near: number, far: number) => {
    const next: ClippingSettings = {
      enabled: nOn || fOn,
      mode: planeMode(nOn, fOn, domainClipping.mode),
      near,
      far,
      nearActive: nOn,
      farActive: fOn,
    };
    void studioApi.setClipping(next);
  };

  const beginPlaneDrag = (plane: 'near' | 'far', e: ReactPointerEvent<SVGGElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Pointer capture is best-effort in synthetic/test environments.
    }
    dragRef.current = {
      kind: plane,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      baseClipping: { ...domainClipping },
      latest: { ...domainClipping },
    };
  };

  const beginEyeDrag = (e: ReactPointerEvent<SVGGElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore capture failures in jsdom.
    }
    dragRef.current = {
      kind: 'eye',
      pointerId: e.pointerId,
      startClientX: e.clientX,
      baseCamera: { ...liveCamera, position: vec3(liveCamera.position, [0, 0, 50]), target: vec3(liveCamera.target, [0, 0, 0]) },
      lastSentAt: 0,
    };
  };

  const handlePointerMove = (e: ReactPointerEvent<SVGGElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const axialDelta = depthOfClientX(e.clientX) - depthOfClientX(drag.startClientX);
    if (drag.kind === 'eye') {
      const position = cameraPositionFromEyeDrag(drag.baseCamera, axialDelta);
      acceptCamera({ ...drag.baseCamera, position });
      const now = performance.now();
      if (now - drag.lastSentAt >= 32) {
        drag.lastSentAt = now;
        studioApi.setLiveCameraState({ position });
      }
      return;
    }
    const next = clippingFromPlaneDrag(drag.baseClipping, drag.kind, axialDelta);
    drag.latest = next;
    setDragPreviewClip(next);
    // Non-history live preview batched by the viewer into one commit per rAF.
    void studioApi.previewClipping?.(next);
  };

  const finishDrag = (e: ReactPointerEvent<SVGGElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore.
    }
    if (drag.kind === 'eye') {
      const axialDelta = depthOfClientX(e.clientX) - depthOfClientX(drag.startClientX);
      const position = cameraPositionFromEyeDrag(drag.baseCamera, axialDelta);
      studioApi.setLiveCameraState({ position });
      acceptCamera({ ...drag.baseCamera, position });
      return;
    }
    const axialDelta = depthOfClientX(e.clientX) - depthOfClientX(drag.startClientX);
    const finalClip = clippingFromPlaneDrag(drag.baseClipping, drag.kind, axialDelta);
    setDragPreviewClip(null);
    void studioApi.setClipping(finalClip);
  };

  const cancelDrag = (e: ReactPointerEvent<SVGGElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    setDragPreviewClip(null);
    if (drag.kind !== 'eye') void studioApi.cancelClippingPreview?.();
    acceptCamera(readLiveCamera(cameraMode));
  };

  const onPlaneKeyDown = (plane: 'near' | 'far', e: ReactKeyboardEvent<SVGGElement>) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const dir = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 1 : -1;
    const step = (e.shiftKey ? 5 : 1) * dir;
    void studioApi.setClipping(clippingFromPlaneDrag(domainClipping, plane, step));
  };

  const onEyeKeyDown = (e: ReactKeyboardEvent<SVGGElement>) => {
    if (!['ArrowUp', 'ArrowRight', 'ArrowDown', 'ArrowLeft'].includes(e.key)) return;
    e.preventDefault();
    const forward = e.key === 'ArrowUp' || e.key === 'ArrowRight';
    const delta = (forward ? 1 : -1) * (e.shiftKey ? 10 : 2);
    const position = cameraPositionFromEyeDrag(liveCamera, delta);
    studioApi.setLiveCameraState({ position });
    acceptCamera({ ...liveCamera, position });
  };

  return (
    <ToolPanel
      toolId="side-view"
      title="Side View"
      icon={ScanLine}
      testId="side-view-panel"
      onClose={onClose}
    >
      <div className="ms-side-view">
        <div className="ms-sv-bar">
          <span className="ms-sv-mode-chip">
            {projection.mode === 'orthographic' ? 'Ortho' : 'Persp'}
          </span>
          <span className="ms-sv-clip-tag">
            {nearOn || farOn ? `${nearOn ? 'N' : ''}${nearOn && farOn ? '+' : ''}${farOn ? 'F' : ''} clip` : 'Clip off'}
          </span>
          <span
            className="ms-sv-info"
            title="Camera cross-section along the viewing axis. Drag the near/far handles to move clipping planes independently, or drag the eye to move along the view direction without rotating. Arrow keys step 1 Å (Shift+Arrow 5 Å)."
          >
            <Info size={13} strokeWidth={1.75} aria-hidden="true" />
          </span>
        </div>

        <div className="ms-sv-grid2">
          <div className="ms-sv-plane-controls" data-active={nearOn ? 'true' : 'false'}>
            <Switch
              label="Clip near"
              data-testid="side-view-near-active"
              value={nearOn}
              onChange={(checked) => commitPlanes(checked, farOn, domainClipping.near, domainClipping.far)}
            />
            <NumberInput
              label="Near offset (Å)"
              isLabelHidden={false}
              data-testid="side-view-near-input"
              value={clipping.near}
              min={CLIP_LIMITS.minNear}
              max={CLIP_LIMITS.maxNear}
              step={0.5}
              units="Å"
              onChange={(v) => commitPlanes(nearOn, farOn, v, domainClipping.far)}
            />
          </div>
          <div className="ms-sv-plane-controls" data-active={farOn ? 'true' : 'false'}>
            <Switch
              label="Clip far"
              data-testid="side-view-far-active"
              value={farOn}
              onChange={(checked) => commitPlanes(nearOn, checked, domainClipping.near, domainClipping.far)}
            />
            <NumberInput
              label="Far offset (Å)"
              isLabelHidden={false}
              data-testid="side-view-far-input"
              value={clipping.far}
              min={CLIP_LIMITS.minFar}
              max={CLIP_LIMITS.maxFar}
              step={0.5}
              units="Å"
              onChange={(v) => commitPlanes(nearOn, farOn, domainClipping.near, v)}
            />
          </div>
        </div>

        <div className="ms-sv-canvas-wrap">
          <svg
            ref={svgRef}
            data-testid="side-view-svg"
            className="ms-sv-svg"
            viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
            role="img"
            aria-label={`Side view cross-section (${projection.mode}, distance ${projection.distance.toFixed(1)} Å)`}
            data-mode={projection.mode}
            data-fov-deg={projection.fovDegrees.toFixed(3)}
            data-distance={projection.distance.toFixed(3)}
            data-azimuth={projection.azimuthDegrees.toFixed(2)}
            data-elevation={projection.elevationDegrees.toFixed(2)}
            data-near={clipping.near}
            data-far={clipping.far}
            data-near-active={nearOn ? 'true' : 'false'}
            data-far-active={farOn ? 'true' : 'false'}
            data-near-x={nearX.toFixed(2)}
            data-far-x={farX.toFixed(2)}
            data-clip-command={clipCommandLine(clipping)}
          >
            <rect className="ms-sv-plot-bg" x={PAD_L} y={PAD_T} width={PLOT_W} height={PLOT_H} rx={3} />

            {nearOn && farOn ? (
              <rect
                data-testid="side-view-slab-window"
                className="ms-sv-slab-window"
                x={Math.min(nearX, farX)}
                y={PAD_T}
                width={Math.abs(farX - nearX)}
                height={PLOT_H}
              />
            ) : null}

            <polygon
              data-testid="side-view-frustum"
              data-projection={projection.mode}
              data-vertex-count={frustumVerts.length}
              className={`ms-sv-frustum${projection.mode === 'orthographic' ? ' is-ortho' : ''}`}
              points={frustumPoints}
            />

            <g data-testid="side-view-molecule" aria-hidden="true">
              {silhouette.map((pt, i) => (
                <circle
                  key={i}
                  className="ms-sv-atom"
                  cx={xOf(pt.depth)}
                  cy={yOf(pt.vertical)}
                  r={1.7}
                />
              ))}
            </g>

            <line
              className="ms-sv-target-line"
              data-testid="side-view-target-line"
              x1={targetX}
              x2={targetX}
              y1={PAD_T}
              y2={PLOT_BOTTOM}
            />

            <g
              data-testid="side-view-near-plane"
              data-active={nearOn ? 'true' : 'false'}
              data-offset={clipping.near}
            >
              {nearOn ? (
                <>
                  <line
                    className="ms-sv-plane ms-sv-plane--near is-active"
                    x1={nearX}
                    x2={nearX}
                    y1={PAD_T}
                    y2={PLOT_BOTTOM}
                  />
                  <text className="ms-sv-plane-label" x={nearX} y={PAD_T - 3} textAnchor="middle">
                    near
                  </text>
                </>
              ) : null}
            </g>

            <g
              data-testid="side-view-far-plane"
              data-active={farOn ? 'true' : 'false'}
              data-offset={clipping.far}
            >
              {farOn ? (
                <>
                  <line
                    className="ms-sv-plane ms-sv-plane--far is-active"
                    x1={farX}
                    x2={farX}
                    y1={PAD_T}
                    y2={PLOT_BOTTOM}
                  />
                  <text className="ms-sv-plane-label" x={farX} y={PAD_T - 3} textAnchor="middle">
                    far
                  </text>
                </>
              ) : null}
            </g>

            {nearOn ? (
              <g
                data-testid="side-view-near-handle"
                data-active="true"
                className="ms-sv-handle"
                role="slider"
                tabIndex={0}
                aria-label="Near clipping plane handle"
                aria-valuemin={CLIP_LIMITS.minNear}
                aria-valuemax={CLIP_LIMITS.maxNear}
                aria-valuenow={clipping.near}
                transform={`translate(${nearX}, ${CY})`}
                onPointerDown={(e) => beginPlaneDrag('near', e)}
                onPointerMove={handlePointerMove}
                onPointerUp={finishDrag}
                onPointerCancel={cancelDrag}
                onKeyDown={(e) => onPlaneKeyDown('near', e)}
              >
                <rect className="ms-sv-hit-area" x={-22} y={-22} width={44} height={44} />
                <rect className="ms-sv-grip" x={-4} y={-16} width={8} height={32} rx={2} />
              </g>
            ) : null}

            {farOn ? (
              <g
                data-testid="side-view-far-handle"
                data-active="true"
                className="ms-sv-handle"
                role="slider"
                tabIndex={0}
                aria-label="Far clipping plane handle"
                aria-valuemin={CLIP_LIMITS.minFar}
                aria-valuemax={CLIP_LIMITS.maxFar}
                aria-valuenow={clipping.far}
                transform={`translate(${farX}, ${CY})`}
                onPointerDown={(e) => beginPlaneDrag('far', e)}
                onPointerMove={handlePointerMove}
                onPointerUp={finishDrag}
                onPointerCancel={cancelDrag}
                onKeyDown={(e) => onPlaneKeyDown('far', e)}
              >
                <rect className="ms-sv-hit-area" x={-22} y={-22} width={44} height={44} />
                <rect className="ms-sv-grip" x={-4} y={-16} width={8} height={32} rx={2} />
              </g>
            ) : null}

            <g
              data-testid="side-view-eye-handle"
              className="ms-sv-eye-handle"
              role="slider"
              tabIndex={0}
              aria-label="Camera eye position along view direction"
              aria-valuemin={1}
              aria-valuemax={100000}
              aria-valuenow={Math.round(projection.distance * 100) / 100}
              transform={`translate(${eyeX}, ${CY})`}
              onPointerDown={beginEyeDrag}
              onPointerMove={handlePointerMove}
              onPointerUp={finishDrag}
              onPointerCancel={cancelDrag}
              onKeyDown={onEyeKeyDown}
            >
              <rect className="ms-sv-hit-area" x={-22} y={-22} width={44} height={44} />
              <circle className="ms-sv-eye-dot" cx={0} cy={0} r={6} />
              <text className="ms-sv-eye-label" x={0} y={24} textAnchor="middle">
                eye
              </text>
            </g>

            <text className="ms-sv-axis-caption" x={PAD_L} y={VIEW_H - 10}>
              eye
            </text>
            <text className="ms-sv-axis-caption" x={targetX} y={VIEW_H - 10} textAnchor="middle">
              target
            </text>
          </svg>
        </div>

        <div className="ms-sv-readouts" data-testid="side-view-readouts">
          <div className="ms-sv-readout">
            <span className="ms-sv-readout__label">Projection</span>
            <span className="ms-sv-readout__value" data-testid="side-view-projection-label">
              {projection.mode === 'orthographic' ? 'Orthographic' : 'Perspective'}
            </span>
          </div>
          <div className="ms-sv-readout">
            <span className="ms-sv-readout__label">FOV</span>
            <span className="ms-sv-readout__value" data-testid="side-view-fov-value">
              {projection.fovDegrees.toFixed(1)}°
            </span>
          </div>
          <div className="ms-sv-readout">
            <span className="ms-sv-readout__label">Distance</span>
            <span className="ms-sv-readout__value" data-testid="side-view-distance-readout">
              {projection.distance.toFixed(1)} Å
            </span>
          </div>
          <div className="ms-sv-readout">
            <span className="ms-sv-readout__label">Azimuth</span>
            <span className="ms-sv-readout__value" data-testid="side-view-azimuth-readout">
              {projection.azimuthDegrees.toFixed(1)}°
            </span>
          </div>
          <div className="ms-sv-readout ms-sv-readout--wide">
            <span className="ms-sv-readout__label">Clipping</span>
            <span className="ms-sv-readout__value" data-testid="side-view-clipping-value">
              {clipCommandLine(clipping)}
            </span>
          </div>
        </div>
      </div>
    </ToolPanel>
  );
}

export default SideViewPanel;
