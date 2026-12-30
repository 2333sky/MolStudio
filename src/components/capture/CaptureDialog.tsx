import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Camera, LoaderCircle, TriangleAlert } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { HEX_COLOR_RE, classNames, ensurePngExtension, normalizeBackground } from '@/app/format';
import { useUiStore } from '@/app/uiStore';
import { studioApi, useStudio } from '@/stores/studioStore';
import './CaptureDialog.css';

type CaptureScale = 1 | 2 | 4;
type CaptureBackground = 'current' | 'white';

function readViewportSize(): { width: number; height: number } {
  const host = typeof document === 'undefined' ? null : document.getElementById('molstudio-viewport');
  const canvas = host?.querySelector('canvas') ?? null;
  const width = canvas?.clientWidth || host?.clientWidth || 800;
  const height = canvas?.clientHeight || host?.clientHeight || 600;
  return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
}

function resolvePreviewBackground(
  background: CaptureBackground,
  sceneBackground: string | undefined,
): { color: string; transparent: boolean; label: string } {
  if (background === 'white') return { color: '#ffffff', transparent: false, label: 'White' };
  const normalized = normalizeBackground(sceneBackground ?? 'white');
  if (normalized === 'transparent') return { color: '#ffffff', transparent: true, label: 'Transparent' };
  if (HEX_COLOR_RE.test(normalized)) return { color: normalized, transparent: false, label: 'Scene bg' };
  return { color: '#ffffff', transparent: false, label: 'White' };
}

function defaultCaptureName(projectName: string): string {
  const slug = projectName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `molstudio-${slug || 'capture'}`;
}

function CaptureDialogInner() {
  const objects = useStudio((s) => s.objects);
  const viewerReady = useStudio((s) => s.viewerReady);
  const projectName = useStudio((s) => s.project.name);
  const sceneBackground = useStudio((s) => s.lighting?.background);
  const [filename, setFilename] = useState(() => defaultCaptureName(projectName));
  const [scale, setScale] = useState<CaptureScale>(1);
  const [background, setBackground] = useState<CaptureBackground>('current');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewportSize, setViewportSize] = useState(readViewportSize);

  useEffect(() => {
    const update = () => setViewportSize(readViewportSize());
    update();
    window.addEventListener('resize', update);
    const host = document.getElementById('molstudio-viewport');
    const observer =
      host && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    if (host && observer) observer.observe(host);
    return () => {
      window.removeEventListener('resize', update);
      observer?.disconnect();
    };
  }, []);

  const close = () => {
    if (running) return;
    useUiStore.getState().setCaptureOpen(false);
  };

  const canCapture = objects.length > 0 && viewerReady && !running;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (running) return;
    const trimmed = filename.trim();
    if (!trimmed) {
      setError('Enter a file name.');
      return;
    }
    if (!viewerReady) {
      setError('The viewer is not ready yet.');
      return;
    }
    setError(null);
    setRunning(true);
    try {
      await studioApi.capturePng({
        scale,
        background: background === 'current' ? undefined : background,
        filename: ensurePngExtension(trimmed),
      });
      useUiStore.getState().setCaptureOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  const footer = (
    <>
      <button type="button" className="ms-btn ms-btn--ghost" onClick={close} disabled={running}>
        Cancel
      </button>
      <button
        type="submit"
        form="ms-capture-form"
        className={classNames('ms-btn', 'ms-btn--primary')}
        disabled={!canCapture}
      >
        {running ? (
          <LoaderCircle size={16} className="ms-capture__spinner" aria-hidden="true" />
        ) : (
          <Camera size={16} aria-hidden="true" />
        )}
        {running ? 'Capturing…' : 'Capture PNG'}
      </button>
    </>
  );

  let blocker: string | null = null;
  if (objects.length === 0) blocker = 'Load a structure first.';
  else if (!viewerReady) blocker = 'The viewer is still starting.';

  const outWidth = viewportSize.width * scale;
  const outHeight = viewportSize.height * scale;
  const previewFrameWidth = Math.min(84, Math.max(36, Math.round(48 * (outWidth / outHeight))));
  const previewFrameHeight = Math.max(18, Math.round((previewFrameWidth * outHeight) / outWidth));
  const previewBg = resolvePreviewBackground(background, sceneBackground);
  const resolvedName = ensurePngExtension(filename.trim() || 'molstudio-capture');

  return (
    <Modal
      title="Capture PNG"
      onClose={close}
      width={460}
      className="ms-capture-modal"
      showCloseButton
      footer={footer}
    >
      <form id="ms-capture-form" className="ms-capture__form" onSubmit={handleSubmit} noValidate>
        <label className="ms-field" htmlFor="ms-capture-name">
          <span className="ms-field__label">File name</span>
          <span className="ms-capture__name-wrap" title={resolvedName}>
            <input
              id="ms-capture-name"
              className="ms-input"
              aria-label="File name"
              data-autofocus
              type="text"
              value={filename}
              placeholder="molstudio-capture"
              spellCheck={false}
              autoComplete="off"
              disabled={running}
              aria-invalid={error && !filename.trim() ? true : undefined}
              onChange={(event) => {
                setFilename(event.target.value);
                if (error) setError(null);
              }}
            />
            <span className="ms-capture__ext" aria-hidden="true">.png</span>
          </span>
        </label>

        <div className="ms-capture__grid">
          <label className="ms-field" htmlFor="ms-capture-scale">
            <span className="ms-field__label">Resolution</span>
            <select
              id="ms-capture-scale"
              className="ms-select"
              value={scale}
              disabled={running}
              title="Output pixel scale relative to the current viewport (higher scale supersamples)"
              onChange={(event) => setScale(Number(event.target.value) as CaptureScale)}
            >
              <option value={1}>1×</option>
              <option value={2}>2×</option>
              <option value={4}>4×</option>
            </select>
          </label>
          <label className="ms-field" htmlFor="ms-capture-background">
            <span className="ms-field__label">Background</span>
            <select
              id="ms-capture-background"
              className="ms-select"
              value={background}
              disabled={running}
              title="Keep the current scene background or render on solid white"
              onChange={(event) => setBackground(event.target.value as CaptureBackground)}
            >
              <option value="current">Current scene</option>
              <option value="white">White</option>
            </select>
          </label>
        </div>

        <div
          className="ms-capture__preview"
          data-testid="capture-preview"
          data-background={background}
          title={`${outWidth} × ${outHeight} px · ${previewBg.label} · ${resolvedName}`}
        >
          <div className="ms-capture__preview-stage" aria-hidden="true">
            <div
              className={classNames('ms-capture__preview-frame', previewBg.transparent && 'is-checker')}
              style={{
                width: previewFrameWidth,
                height: previewFrameHeight,
                backgroundColor: previewBg.transparent ? undefined : previewBg.color,
              }}
            >
              <Camera size={16} />
            </div>
          </div>
          <div className="ms-capture__preview-info">
            <span className="ms-capture__preview-dims" data-testid="capture-preview-dims">
              {outWidth} × {outHeight} <small>px</small>
            </span>
            <span className="ms-capture__preview-meta">
              <span
                className={classNames('ms-capture__swatch', previewBg.transparent && 'is-checker')}
                style={previewBg.transparent ? undefined : { backgroundColor: previewBg.color }}
                aria-hidden="true"
              />
              <span>{previewBg.label}</span>
              <span aria-hidden="true">·</span>
              <span>{scale}×</span>
            </span>
          </div>
        </div>

        {blocker ? (
          <p className="ms-hint ms-capture__blocker">
            <TriangleAlert size={13} aria-hidden="true" />
            <span>{blocker}</span>
          </p>
        ) : null}
        {error ? (
          <p className="ms-error-text" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Modal>
  );
}

export function CaptureDialog() {
  const open = useUiStore((s) => s.captureOpen);
  if (!open) return null;
  return <CaptureDialogInner />;
}
