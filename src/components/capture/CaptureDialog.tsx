import { useState } from 'react';
import type { FormEvent } from 'react';
import { Camera, Image as ImageIcon, LoaderCircle } from 'lucide-react';
import { Modal } from '@/components/common/Modal';
import { classNames, ensurePngExtension } from '@/app/format';
import { useUiStore } from '@/app/uiStore';
import { studioApi, useStudio } from '@/stores/studioStore';
import './CaptureDialog.css';

type CaptureScale = 1 | 2 | 4;
type CaptureBackground = 'current' | 'white' | 'dark';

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
  const lightingPreset = useStudio((s) => s.lighting.preset);
  const [filename, setFilename] = useState(() => defaultCaptureName(projectName));
  const [scale, setScale] = useState<CaptureScale>(1);
  const [background, setBackground] = useState<CaptureBackground>('current');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
      setError('Enter a file name for the PNG capture.');
      return;
    }
    if (!viewerReady) {
      setError('The 3D viewer is not ready yet.');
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
      <span className="ms-modal__footer-spacer" />
      <button
        type="submit"
        form="ms-capture-form"
        className={classNames('ms-btn', 'ms-btn--primary')}
        disabled={!canCapture}
      >
        {running ? (
          <LoaderCircle size={14} className="ms-capture__spinner" aria-hidden="true" />
        ) : (
          <Camera size={14} aria-hidden="true" />
        )}
        {running ? 'Capturing…' : 'Capture PNG'}
      </button>
    </>
  );

  let blocker: string | null = null;
  if (objects.length === 0) blocker = 'Load a structure first — capture exports the live 3D viewport.';
  else if (!viewerReady) blocker = 'The 3D viewer is still starting; capture is enabled once it is ready.';

  return (
    <Modal
      title="Capture PNG"
      subtitle="Export the current viewport as an image"
      onClose={close}
      width={460}
      className="ms-capture-modal"
      showCloseButton
      footer={footer}
    >
      <form id="ms-capture-form" className="ms-capture__form" onSubmit={handleSubmit} noValidate>
        <label className="ms-field" htmlFor="ms-capture-name">
          <span className="ms-field__label">File name</span>
          <input
            id="ms-capture-name"
            className="ms-input"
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
          <span className="ms-hint">
            Output: <span className="ms-mono">{ensurePngExtension(filename.trim() || 'molstudio-capture')}</span>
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
              onChange={(event) => setScale(Number(event.target.value) as CaptureScale)}
            >
              <option value={1}>1× · viewport pixels</option>
              <option value={2}>2× · HiDPI</option>
              <option value={4}>4× · print</option>
            </select>
          </label>
          <label className="ms-field" htmlFor="ms-capture-background">
            <span className="ms-field__label">Background</span>
            <select
              id="ms-capture-background"
              className="ms-select"
              value={background}
              disabled={running}
              onChange={(event) => setBackground(event.target.value as CaptureBackground)}
            >
              <option value="current">Current scene</option>
              <option value="white">White</option>
              <option value="dark">Dark</option>
            </select>
          </label>
        </div>

        <div className="ms-capture__note">
          <ImageIcon size={15} aria-hidden="true" />
          <p>
            Exports the live Mol* viewport as PNG. The current selection, overlays, camera and
            lighting preset (<span className="ms-mono">{lightingPreset}</span>) stay unchanged.
          </p>
        </div>

        {blocker ? <p className="ms-hint ms-capture__blocker">{blocker}</p> : null}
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
