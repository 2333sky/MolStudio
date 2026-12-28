/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Activity, Minimize2, RefreshCw, Replace } from 'lucide-react';
import { installEscapeStack, pushEscapeHandler } from '@/app/escapeStack';
import {
  TmolWheel,
  type TmolWheelAction,
  type TmolWheelProps,
} from '@/components/tmol/TmolWheel';

/**
 * Residue wheel contract: nothing while closed; four wedges clockwise from the
 * top, each a real button named after its action; a pick reports the action id
 * and leaves closing to the parent; Escape, an outside pointerdown, a resize and
 * the centre button dismiss it; and the disc never leaves the viewport.
 */

// The wheel hook and the scene menu read the studio view; nothing here boots
// the session or Mol*.
const studioMocks = vi.hoisted(() => ({
  state: {} as Record<string, any>,
  api: { closeContextMenu: vi.fn(), openToolPanel: vi.fn() },
  runCommandFromUi: vi.fn(),
}));

vi.mock('@/stores/studioStore', () => ({
  useStudio: (selector: (state: any) => unknown) => selector(studioMocks.state),
  studioApi: studioMocks.api,
  session: {},
  activeRepKinds: [],
}));

vi.mock('@/app/commands', () => ({ runCommandFromUi: studioMocks.runCommandFromUi }));

const ACTIONS: TmolWheelAction[] = [
  { id: 'score', label: 'Score', icon: Activity },
  { id: 'repack', label: 'Repack', icon: RefreshCw },
  { id: 'minimize', label: 'Minimize', icon: Minimize2 },
  { id: 'mutate', label: 'Mutate', icon: Replace, disabled: true },
];

function props(overrides: Partial<TmolWheelProps> = {}): TmolWheelProps {
  return {
    open: true,
    x: 500,
    y: 300,
    caption: 'ASP 25 · B',
    subcaption: 'v2',
    actions: ACTIONS,
    onPick: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
}

function wheel(): HTMLElement {
  const element = document.querySelector<HTMLElement>('.ms-tmol-wheel');
  if (!element) throw new Error('wheel is not mounted');
  return element;
}

function wedges(): HTMLButtonElement[] {
  return Array.from(wheel().querySelectorAll<HTMLButtonElement>('.ms-tmol-wheel__wedge'));
}

function core(): HTMLButtonElement {
  const element = wheel().querySelector<HTMLButtonElement>('.ms-tmol-wheel__core');
  if (!element) throw new Error('centre button is not mounted');
  return element;
}

/** The component clamps the diameter and passes it down as a custom property. */
function wheelSize(root: HTMLElement): number {
  const parsed = Number.parseFloat(root.style.getPropertyValue('--ms-tmol-wheel-size'));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 240;
}

/** Runs the exit transition budget. */
function settle(): void {
  act(() => {
    vi.advanceTimersByTime(500);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('TmolWheel', () => {
  it('renders nothing while closed', () => {
    const { container } = render(<TmolWheel {...props({ open: false })} />);

    expect(container.firstChild).toBeNull();
    expect(document.querySelector('.ms-tmol-wheel')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Residue actions' })).toBeNull();
  });

  it('renders the wedges in order, clockwise from the top, each named by its label', () => {
    render(<TmolWheel {...props()} />);

    expect(wedges().map((wedge) => wedge.textContent)).toEqual([
      'Score',
      'Repack',
      'Minimize',
      'Mutate',
    ]);
    expect(screen.getByRole('button', { name: 'Score' })).toBe(wedges()[0]);
    expect(screen.getByRole('button', { name: 'Repack' })).toBe(wedges()[1]);
    expect(screen.getByRole('button', { name: 'Minimize' })).toBe(wedges()[2]);
    expect(screen.getByRole('button', { name: 'Mutate' })).toBe(wedges()[3]);
  });

  it('shows the caption and subcaption on the centre button', () => {
    render(<TmolWheel {...props()} />);

    expect(core().textContent).toBe('ASP 25 · Bv2');
    expect(screen.getByRole('button', { name: /ASP 25/ })).toBe(core());
  });

  it('uses real buttons, so Enter and Space operate the wedges natively', () => {
    render(<TmolWheel {...props()} />);

    for (const wedge of wedges()) {
      expect(wedge.tagName).toBe('BUTTON');
      expect(wedge.getAttribute('type')).toBe('button');
    }
    const repack = screen.getByRole('button', { name: 'Repack' });
    repack.focus();
    expect(document.activeElement).toBe(repack);
  });

  it('picks the clicked action and leaves closing to the parent', () => {
    const view = props();
    render(<TmolWheel {...view} />);

    fireEvent.click(screen.getByRole('button', { name: 'Minimize' }));
    settle();

    expect(view.onPick).toHaveBeenCalledTimes(1);
    expect(view.onPick).toHaveBeenCalledWith('minimize');
    expect(view.onClose).not.toHaveBeenCalled();
  });

  it('disables a muted action and ignores its clicks', () => {
    const view = props();
    render(<TmolWheel {...view} />);

    const mutate = screen.getByRole('button', { name: 'Mutate' });
    expect((mutate as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(mutate);
    settle();

    expect(view.onPick).not.toHaveBeenCalled();
    expect(view.onClose).not.toHaveBeenCalled();
  });

  it('closes on Escape', () => {
    const view = props();
    render(<TmolWheel {...view} />);

    fireEvent.keyDown(document.body, { key: 'Escape' });
    // Dismissal plays the exit transition first.
    expect(view.onClose).not.toHaveBeenCalled();
    settle();

    expect(view.onClose).toHaveBeenCalledTimes(1);
  });

  it('closes once when the layered escape stack routes Escape to it', () => {
    const dispose = installEscapeStack();
    try {
      const view = props();
      render(<TmolWheel {...view} />);

      fireEvent.keyDown(window, { key: 'Escape' });
      settle();

      expect(view.onClose).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  it('leaves Escape to a layer above it', () => {
    const dispose = installEscapeStack();
    try {
      const above = vi.fn();
      const view = props();
      render(<TmolWheel {...view} />);
      const pop = pushEscapeHandler(above);

      fireEvent.keyDown(window, { key: 'Escape' });
      settle();

      expect(above).toHaveBeenCalledTimes(1);
      expect(view.onClose).not.toHaveBeenCalled();
      pop();
    } finally {
      dispose();
    }
  });

  it('closes on a pointerdown outside the wheel, without swallowing it', () => {
    const view = props();
    render(<TmolWheel {...view} />);

    const outside = document.createElement('div');
    document.body.appendChild(outside);
    const reached = vi.fn();
    outside.addEventListener('pointerdown', reached);

    // fireEvent returns false only when a handler called preventDefault.
    expect(fireEvent.pointerDown(outside)).toBe(true);
    expect(reached).toHaveBeenCalledTimes(1);
    settle();

    expect(view.onClose).toHaveBeenCalledTimes(1);
    outside.remove();
  });

  it('stays open for a pointerdown inside the wheel', () => {
    const view = props();
    render(<TmolWheel {...view} />);

    fireEvent.pointerDown(screen.getByRole('button', { name: 'Score' }));
    fireEvent.pointerDown(core());
    settle();

    expect(view.onClose).not.toHaveBeenCalled();
  });

  it('closes on a window resize', () => {
    const view = props();
    render(<TmolWheel {...view} />);

    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    settle();

    expect(view.onClose).toHaveBeenCalledTimes(1);
  });

  it('closes from the centre button', () => {
    const view = props();
    render(<TmolWheel {...view} />);

    fireEvent.click(core());
    settle();

    expect(view.onClose).toHaveBeenCalledTimes(1);
    expect(view.onPick).not.toHaveBeenCalled();
  });

  it('drops a pending exit when the wheel is re-anchored mid-transition', () => {
    const view = props();
    const rendered = render(<TmolWheel {...view} />);

    fireEvent.keyDown(document.body, { key: 'Escape' });
    rendered.rerender(<TmolWheel {...view} x={520} y={310} />);
    settle();

    expect(view.onClose).not.toHaveBeenCalled();
    expect(wheel().getAttribute('data-state')).toBe('open');
  });

  it('skips the exit transition under reduced motion', () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    try {
      const view = props();
      render(<TmolWheel {...view} />);

      fireEvent.keyDown(document.body, { key: 'Escape' });

      expect(view.onClose).toHaveBeenCalledTimes(1);
    } finally {
      window.matchMedia = original;
    }
  });

  it('centres the wheel on the anchor', () => {
    render(<TmolWheel {...props({ x: 500, y: 300 })} />);

    const root = wheel();
    expect(root.style.left).toBe('380px');
    expect(root.style.top).toBe('180px');
  });

  it('keeps the wheel inside the viewport when the anchor sits on an edge', () => {
    render(
      <TmolWheel {...props({ x: window.innerWidth - 2, y: window.innerHeight - 2 })} />,
    );

    const root = wheel();
    const size = wheelSize(root);
    const left = Number.parseFloat(root.style.left);
    const top = Number.parseFloat(root.style.top);

    expect(left).toBeGreaterThanOrEqual(0);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(left + size).toBeLessThanOrEqual(window.innerWidth);
    expect(top + size).toBeLessThanOrEqual(window.innerHeight);
  });

  it('keeps the wheel inside the viewport when the anchor sits in a corner', () => {
    render(<TmolWheel {...props({ x: 0, y: 0 })} />);

    const root = wheel();
    const size = wheelSize(root);
    const left = Number.parseFloat(root.style.left);
    const top = Number.parseFloat(root.style.top);

    expect(left).toBeGreaterThanOrEqual(0);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(left + size).toBeLessThanOrEqual(window.innerWidth);
    expect(top + size).toBeLessThanOrEqual(window.innerHeight);
  });
});

/**
 * Parameter preview: what a wedge would submit is shown while that wedge is
 * hovered or focused, outside the disc, so no button ever reads differently.
 */
describe('TmolWheel parameter preview', () => {
  const DETAILED: TmolWheelAction[] = ACTIONS.map((action) => ({
    ...action,
    detail: `tmol ${action.id}, 1ubq, seed=1`,
  }));

  function preview(): HTMLElement | null {
    return document.querySelector<HTMLElement>('[data-testid="tmol-wheel-preview"]');
  }

  /** Clears the preview the wheel's focus entry produced on open. */
  function dropFocus(): void {
    const active = document.activeElement;
    if (active instanceof HTMLElement) act(() => active.blur());
  }

  it('previews the wedge the wheel focuses on open', () => {
    render(<TmolWheel {...props({ actions: DETAILED })} />);

    expect(document.activeElement).toBe(wedges()[0]);
    expect(preview()?.textContent).toBe('tmol score, 1ubq, seed=1');
  });

  it('previews the hovered wedge and drops the preview when the pointer leaves', () => {
    render(<TmolWheel {...props({ actions: DETAILED })} />);
    dropFocus();

    fireEvent.pointerOver(wedges()[1]);
    expect(preview()?.textContent).toBe('tmol repack, 1ubq, seed=1');

    fireEvent.pointerOut(wedges()[1]);
    expect(preview()).toBeNull();
  });

  it('previews the focused wedge and drops the preview on blur', () => {
    render(<TmolWheel {...props({ actions: DETAILED })} />);
    dropFocus();

    act(() => wedges()[2].focus());
    expect(preview()?.textContent).toBe('tmol minimize, 1ubq, seed=1');

    act(() => wedges()[2].blur());
    expect(preview()).toBeNull();
  });

  it('keeps the preview outside the disc, so no button reads differently', () => {
    render(<TmolWheel {...props({ actions: DETAILED })} />);
    dropFocus();
    const labelsBefore = wedges().map((wedge) => wedge.textContent);
    const captionBefore = core().textContent;

    fireEvent.pointerOver(wedges()[1]);
    const shown = preview();

    expect(shown).not.toBeNull();
    expect(wheel().contains(shown)).toBe(false);
    expect(shown?.tagName).toBe('P');
    expect(shown?.getAttribute('role')).toBe('status');
    expect(wedges().map((wedge) => wedge.textContent)).toEqual(labelsBefore);
    expect(core().textContent).toBe(captionBefore);
    // No button carries the preview text, so a label query can never find it.
    expect(
      Array.from(document.querySelectorAll('button')).some((button) =>
        button.textContent?.includes('tmol repack, 1ubq, seed=1'),
      ),
    ).toBe(false);
  });

  it('shows no preview for an action the tool cannot describe', () => {
    render(<TmolWheel {...props()} />);
    dropFocus();

    fireEvent.pointerOver(wedges()[0]);

    expect(preview()).toBeNull();
  });

  it('puts the preview under the disc, and above it when there is no room below', () => {
    const anchored = render(<TmolWheel {...props({ actions: DETAILED })} />);
    dropFocus();
    fireEvent.pointerOver(wedges()[0]);

    const root = wheel();
    const size = wheelSize(root);
    expect(Number.parseFloat(preview()!.style.top)).toBe(Number.parseFloat(root.style.top) + size + 6);
    expect(preview()!.style.left).toBe(root.style.left);
    expect(preview()!.style.width).toBe(`${size}px`);

    anchored.rerender(
      <TmolWheel {...props({ actions: DETAILED, y: window.innerHeight - 2 })} />,
    );
    dropFocus();
    fireEvent.pointerOver(wedges()[0]);

    expect(Number.parseFloat(preview()!.style.top)).toBeLessThan(
      Number.parseFloat(wheel().style.top),
    );
    expect(Number.parseFloat(preview()!.style.top)).toBeGreaterThanOrEqual(0);
  });
});

describe('SceneContextMenu while the TMol tool is pinned', () => {
  const MENU = {
    x: 120,
    y: 80,
    title: 'ASP A:25',
    hitKind: 'residue' as const,
    actions: [{ id: 'reset-camera', label: 'Reset camera' }],
  };

  it('mounts the wheel and never the standard menu for that gesture', async () => {
    const { SceneContextMenu } = await import('@/components/viewport/SceneContextMenu');
    const { useTmolStore } = await import('@/tmol/store');
    Object.assign(studioMocks.state, {
      toolPanel: 'tmol',
      sequences: [{ objectId: 'obj', chain: 'A', residues: [{ resi: '25', resn: 'ASP' }] }],
      objects: [{ id: 'obj', name: '1ubq' }],
    });
    useTmolStore.setState({ backendUrl: 'http://tmol.test', job: null });

    // The standard body portals into <body>; watch every insertion so a menu
    // that mounts for a single frame is still caught.
    const mounted: Element[] = [];
    const collect = (records: MutationRecord[]) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          if (node.dataset.testid === 'context-menu') mounted.push(node);
          for (const child of node.querySelectorAll('[data-testid="context-menu"]')) {
            mounted.push(child);
          }
        }
      }
    };
    const observer = new MutationObserver(collect);
    observer.observe(document.body, { childList: true, subtree: true });

    render(<SceneContextMenu menu={MENU} />);
    collect(observer.takeRecords());
    observer.disconnect();

    expect(mounted).toEqual([]);
    expect(document.querySelector('.ms-tmol-wheel')).not.toBeNull();
    expect(document.querySelector('[data-testid="context-menu"]')).toBeNull();
  });
});
