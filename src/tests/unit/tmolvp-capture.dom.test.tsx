/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useUiStore } from '@/app/uiStore';
import { CaptureDialog } from '@/components/capture/CaptureDialog';

/**
 * Capture dialog contracts: native inputs/selects, .png suffix adornment,
 * aspect-correct pixel preview card and preview swatch driven by scale and
 * background, plus preserved submit/cancel payloads and error/blocker states.
 */

const mocks = vi.hoisted(() => ({
  state: {} as Record<string, any>,
  capturePng: vi.fn(async () => undefined),
}));

vi.mock('@/stores/studioStore', () => ({
  useStudio: (selector: (state: any) => unknown) => selector(mocks.state),
  studioApi: { capturePng: mocks.capturePng },
  session: {},
  activeRepKinds: [],
}));

vi.mock('@/components/common/Modal', () => ({
  Modal: ({
    title,
    children,
    footer,
    className,
  }: {
    title: string;
    children: import('react').ReactNode;
    footer?: import('react').ReactNode;
    className?: string;
  }) => (
    <div role="dialog" aria-label={title} className={`ms-modal ${className ?? ''}`}>
      <header className="ms-modal__header">{title}</header>
      <div className="ms-modal__body">{children}</div>
      <footer className="ms-modal__footer">{footer}</footer>
    </div>
  ),
}));

let host: HTMLDivElement;

function dimsText(): string {
  return (screen.getByTestId('capture-preview-dims').textContent ?? '').replace(/\s+/g, ' ').trim();
}

beforeAll(() => {
  (globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.state = {
    project: { name: 'capture' },
    objects: [{ id: 'obj', name: '1ubq' }],
    viewerReady: true,
    lighting: { background: '#112233' },
  };
  host = document.createElement('div');
  host.id = 'molstudio-viewport';
  const canvas = document.createElement('canvas');
  Object.defineProperty(canvas, 'clientWidth', { value: 1000, configurable: true });
  Object.defineProperty(canvas, 'clientHeight', { value: 500, configurable: true });
  host.appendChild(canvas);
  document.body.appendChild(host);

  useUiStore.setState({ captureOpen: true } as never);
});

afterEach(() => {
  cleanup();
  host.remove();
  useUiStore.setState({ captureOpen: false } as never);
});

describe('CaptureDialog preview and native controls', () => {
  it('renders native input and selects with option values and the .png suffix adornment', () => {
    render(<CaptureDialog />);
    const name = screen.getByLabelText('File name') as HTMLInputElement;
    expect(name.tagName).toBe('INPUT');
    expect(name.type).toBe('text');
    expect(name.getAttribute('data-autofocus')).not.toBeNull();
    expect(name.value).toBe('molstudio-capture');

    const ext = document.querySelector('.ms-capture__ext')!;
    expect(ext.textContent).toBe('.png');
    expect(ext.getAttribute('aria-hidden')).toBe('true');

    const scale = screen.getByLabelText('Resolution') as HTMLSelectElement;
    expect(scale.tagName).toBe('SELECT');
    expect(Array.from(scale.options).map((o) => o.value)).toEqual(['1', '2', '4']);

    const bg = screen.getByLabelText('Background') as HTMLSelectElement;
    expect(bg.tagName).toBe('SELECT');
    expect(Array.from(bg.options).map((o) => o.value)).toEqual(['current', 'white']);
  });

  it('updates output dimensions, preview frame size and tooltip on scale changes', () => {
    render(<CaptureDialog />);
    expect(dimsText()).toBe('1000 × 500 px');
    expect(screen.getByTestId('capture-preview').getAttribute('data-background')).toBe('current');

    const frameBefore = document.querySelector('.ms-capture__preview-frame') as HTMLElement;
    const widthAt1x = frameBefore.style.width;
    expect(widthAt1x).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Resolution'), { target: { value: '2' } });
    expect(dimsText()).toBe('2000 × 1000 px');

    fireEvent.change(screen.getByLabelText('Resolution'), { target: { value: '4' } });
    expect(dimsText()).toBe('4000 × 2000 px');
    // Aspect stays 2:1 so frame keeps the same proportional size across scales.
    expect((document.querySelector('.ms-capture__preview-frame') as HTMLElement).style.width).toBe(widthAt1x);
    expect(screen.getByTestId('capture-preview').getAttribute('title')).toContain('4000 × 2000 px');
  });

  it('switches preview swatch and scene background metadata between scene and white', () => {
    const { rerender } = render(<CaptureDialog />);
    let swatch = document.querySelector('.ms-capture__swatch') as HTMLElement;
    expect(swatch.style.backgroundColor).not.toBe('');

    fireEvent.change(screen.getByLabelText('Background'), { target: { value: 'white' } });
    expect(screen.getByTestId('capture-preview').getAttribute('data-background')).toBe('white');
    expect(screen.getByTestId('capture-preview').textContent).toContain('White');
    swatch = document.querySelector('.ms-capture__swatch') as HTMLElement;
    expect(swatch.style.backgroundColor.toLowerCase()).toMatch(/#fff\b|rgb\(255, 255, 255\)/);

    // Transparent scene background switches the preview frame to checkerboard.
    mocks.state = { ...mocks.state, lighting: { background: 'transparent' } };
    fireEvent.change(screen.getByLabelText('Background'), { target: { value: 'current' } });
    rerender(<CaptureDialog />);
    expect(document.querySelector('.ms-capture__preview-frame')?.classList.contains('is-checker')).toBe(true);
    expect(screen.getByTestId('capture-preview').textContent).toContain('Transparent');
  });

  it('submits ensurePngExtension filenames with scale and background payload', async () => {
    render(<CaptureDialog />);
    const name = screen.getByLabelText('File name') as HTMLInputElement;
    fireEvent.change(name, { target: { value: '  my-pose  ' } });
    fireEvent.change(screen.getByLabelText('Resolution'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Background'), { target: { value: 'white' } });

    fireEvent.click(screen.getByRole('button', { name: 'Capture PNG' }));
    await waitFor(() =>
      expect(mocks.capturePng).toHaveBeenCalledWith({
        scale: 2,
        background: 'white',
        filename: 'my-pose.png',
      }),
    );
    await waitFor(() => expect(useUiStore.getState().captureOpen).toBe(false));
  });

  it('passes undefined background for current-scene capture', async () => {
    render(<CaptureDialog />);
    fireEvent.click(screen.getByRole('button', { name: 'Capture PNG' }));
    await waitFor(() =>
      expect(mocks.capturePng).toHaveBeenCalledWith({
        scale: 1,
        background: undefined,
        filename: 'molstudio-capture.png',
      }),
    );
  });

  it('flags blank filenames with aria-invalid and a single role=alert', () => {
    render(<CaptureDialog />);
    fireEvent.change(screen.getByLabelText('File name'), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Capture PNG' }));

    expect(mocks.capturePng).not.toHaveBeenCalled();
    expect((screen.getByLabelText('File name') as HTMLInputElement).getAttribute('aria-invalid')).toBe('true');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert').textContent).toBe('Enter a file name.');
  });

  it('disables submit and shows an icon blocker when no structures or viewer not ready', () => {
    mocks.state = { ...mocks.state, objects: [], viewerReady: true };
    const { rerender } = render(<CaptureDialog />);
    expect((screen.getByRole('button', { name: 'Capture PNG' }) as HTMLButtonElement).disabled).toBe(true);
    expect(document.querySelector('.ms-capture__blocker')?.textContent).toContain('Load a structure first.');
    expect(document.querySelector('.ms-capture__blocker svg')).not.toBeNull();

    mocks.state = { ...mocks.state, objects: [{ id: 'obj' }], viewerReady: false };
    rerender(<CaptureDialog />);
    expect(document.querySelector('.ms-capture__blocker')?.textContent).toContain('The viewer is still starting.');
    expect((screen.getByRole('button', { name: 'Capture PNG' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
