// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Sparkles } from 'lucide-react';
import {
  DEFAULT_RAIL_ORDER,
  RailExtensionPanel,
  getRailExtension,
  getRailExtensionGroups,
  getRailExtensions,
  hasRailExtension,
  lazyRailPanel,
  registerRailExtension,
  resetRailExtensions,
  resolveRailPanel,
  subscribeRailExtensions,
  unregisterRailExtension,
  useRailExtensions,
  type RailExtension,
  type RailPanelLoader,
  type RailPanelProps,
} from '@/app/railExtensions';

/**
 * Contract of the rail extension registry (docs/rail-extensions.md): explicit
 * registration, deterministic ordering, duplicate-id protection, unsubscription
 * and a lazy panel whose chunk is only requested when it is rendered.
 *
 * No JSX in this file (it is a .ts test); elements are built with createElement.
 */

function ext(overrides: Partial<RailExtension> & { id: string }): RailExtension {
  return {
    label: overrides.id,
    hint: `${overrides.id} hint`,
    icon: Sparkles,
    group: 'analyze',
    ...overrides,
  };
}

function ids(): string[] {
  return getRailExtensions().map((extension) => extension.id);
}

beforeEach(() => {
  resetRailExtensions();
});

afterEach(() => {
  cleanup();
  resetRailExtensions();
  vi.restoreAllMocks();
});

describe('rail extension registry', () => {
  it('registers nothing at import time', () => {
    expect(getRailExtensions()).toEqual([]);
    expect(getRailExtensionGroups()).toEqual([]);
    expect(hasRailExtension('pick')).toBe(false);
  });

  it('keeps every declared field and reads an extension back by id', () => {
    const extension = ext({
      id: 'tmol',
      label: 'Tmol',
      hint: 'Run the Tmol algorithm',
      group: 'analyze',
      order: 20,
      command: 'tmol run',
      keywords: ['algorithm', 'tmol'],
      badge: 'EXT',
    });
    registerRailExtension(extension);

    expect(getRailExtension('tmol')).toBe(extension);
    expect(hasRailExtension('tmol')).toBe(true);
    expect(getRailExtensions()).toEqual([
      expect.objectContaining({
        id: 'tmol',
        label: 'Tmol',
        hint: 'Run the Tmol algorithm',
        group: 'analyze',
        order: 20,
        command: 'tmol run',
        keywords: ['algorithm', 'tmol'],
        badge: 'EXT',
        icon: Sparkles,
      }),
    ]);
  });

  it('sorts by built-in group, then order, then registration sequence', () => {
    registerRailExtension(ext({ id: 'view-b', group: 'view' }));
    registerRailExtension(ext({ id: 'analyze-late', group: 'analyze', order: 200 }));
    registerRailExtension(ext({ id: 'select-a', group: 'select' }));
    registerRailExtension(ext({ id: 'analyze-early', group: 'analyze', order: 10 }));
    registerRailExtension(ext({ id: 'analyze-default-1', group: 'analyze' }));
    registerRailExtension(ext({ id: 'analyze-default-2', group: 'analyze' }));

    expect(ids()).toEqual([
      'select-a',
      'analyze-early',
      'analyze-default-1',
      'analyze-default-2',
      'analyze-late',
      'view-b',
    ]);
    expect(DEFAULT_RAIL_ORDER).toBe(100);
  });

  it('puts custom groups after the built-in ones, alphabetically', () => {
    registerRailExtension(ext({ id: 'zeta-1', group: 'zeta' }));
    registerRailExtension(ext({ id: 'alpha-1', group: 'alpha' }));
    registerRailExtension(ext({ id: 'more', group: 'extend' }));

    expect(ids()).toEqual(['more', 'alpha-1', 'zeta-1']);
    expect(getRailExtensionGroups().map((group) => group.id)).toEqual(['extend', 'alpha', 'zeta']);
  });

  it('groups contiguous entries and keeps a stable frozen snapshot', () => {
    registerRailExtension(ext({ id: 'measure', group: 'analyze' }));
    registerRailExtension(ext({ id: 'interactions', group: 'analyze' }));
    registerRailExtension(ext({ id: 'clipping', group: 'view' }));

    expect(getRailExtensionGroups()).toEqual([
      { id: 'analyze', extensions: [getRailExtension('measure'), getRailExtension('interactions')] },
      { id: 'view', extensions: [getRailExtension('clipping')] },
    ]);

    const before = getRailExtensions();
    expect(getRailExtensions()).toBe(before);
    expect(Object.isFrozen(before)).toBe(true);

    registerRailExtension(ext({ id: 'scenes', group: 'view' }));
    expect(getRailExtensions()).not.toBe(before);
    expect(ids()).toEqual(['measure', 'interactions', 'clipping', 'scenes']);
  });

  it('rejects a duplicate id, warns, and keeps the first registration', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = ext({ id: 'tmol', label: 'First' });
    const second = ext({ id: 'tmol', label: 'Second' });

    registerRailExtension(first);
    const disposeDuplicate = registerRailExtension(second);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('duplicate extension id "tmol"');
    expect(getRailExtensions()).toHaveLength(1);
    expect(getRailExtension('tmol')).toBe(first);

    // The rejected caller's disposer must never remove the winner.
    disposeDuplicate();
    expect(getRailExtension('tmol')).toBe(first);
  });

  it('ignores an extension without a usable id', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    registerRailExtension(ext({ id: '   ' }));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(getRailExtensions()).toEqual([]);
  });

  it('unregisters by id, through the disposer, and reports unknown ids', () => {
    const dispose = registerRailExtension(ext({ id: 'tmol' }));
    registerRailExtension(ext({ id: 'other' }));

    expect(unregisterRailExtension('missing')).toBe(false);
    expect(unregisterRailExtension('tmol')).toBe(true);
    expect(unregisterRailExtension('tmol')).toBe(false);
    expect(ids()).toEqual(['other']);

    dispose();
    expect(ids()).toEqual(['other']);
  });

  it('notifies subscribers until they unsubscribe', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeRailExtensions(listener);

    registerRailExtension(ext({ id: 'a' }));
    unregisterRailExtension('a');
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    registerRailExtension(ext({ id: 'b' }));
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('re-renders a mounted rail when a tool registers later', () => {
    function Probe() {
      const extensions = useRailExtensions();
      return createElement(
        'ul',
        null,
        extensions.map((extension) => createElement('li', { key: extension.id }, extension.id)),
      );
    }

    render(createElement(Probe));
    expect(screen.queryByText('tmol')).toBeNull();

    act(() => {
      registerRailExtension(ext({ id: 'tmol' }));
    });
    expect(screen.getByText('tmol')).toBeTruthy();

    act(() => {
      unregisterRailExtension('tmol');
    });
    expect(screen.queryByText('tmol')).toBeNull();
  });
});

describe('rail extension panels', () => {
  it('does not call a lazy panel factory until the panel is rendered', async () => {
    const loader = vi.fn<RailPanelLoader>(async () => ({
      default: () => createElement('p', null, 'heavy panel'),
    }));
    const extension = ext({ id: 'tmol', panel: lazyRailPanel(loader) });

    registerRailExtension(extension);
    // Reading the registry in any shape must stay synchronous and side-effect free.
    expect(getRailExtensions()).toHaveLength(1);
    expect(getRailExtensionGroups()).toHaveLength(1);
    expect(getRailExtension('tmol')).toBe(extension);
    expect(hasRailExtension('tmol')).toBe(true);
    expect(resolveRailPanel(extension)).toBeTruthy();
    expect(loader).not.toHaveBeenCalled();

    render(createElement(RailExtensionPanel, { extension, onClose: () => {} }));
    expect(loader).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('heavy panel')).toBeTruthy();
  });

  it('renders an eagerly imported panel without a loader', () => {
    const extension = ext({
      id: 'inline',
      panel: ({ extension: owner, onClose }: RailPanelProps) =>
        createElement('button', { type: 'button', onClick: onClose }, `close ${owner.id}`),
    });
    registerRailExtension(extension);

    render(createElement(RailExtensionPanel, { extension, onClose: () => {} }));
    expect(screen.getByRole('button', { name: 'close inline' })).toBeTruthy();
  });

  it('renders nothing for a command-only extension', () => {
    const extension = ext({ id: 'command-only', command: 'zoom' });
    registerRailExtension(extension);

    expect(resolveRailPanel(extension)).toBeNull();
    const { container } = render(
      createElement(RailExtensionPanel, { extension, onClose: () => {} }),
    );
    expect(container.innerHTML).toBe('');
  });

  it('contains a panel that throws instead of unmounting the workbench', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const extension = ext({
      id: 'broken',
      label: 'Broken',
      panel: () => {
        throw new Error('algorithm failed');
      },
    });
    registerRailExtension(extension);

    render(createElement(RailExtensionPanel, { extension, onClose: () => {} }));
    const alert = screen.getByRole('alert');
    expect(alert.getAttribute('data-rail-extension-error')).toBe('broken');
    expect(alert.textContent).toContain('Broken could not be opened.');
    expect(alert.textContent).toContain('algorithm failed');
  });
});
