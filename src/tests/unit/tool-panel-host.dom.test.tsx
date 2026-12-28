/** @vitest-environment jsdom */
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Box } from 'lucide-react';
import {
  registerRailExtension,
  resetRailExtensions,
  unregisterRailExtension,
  type RailExtension,
  type RailPanelProps,
} from '@/app/railExtensions';
import { ToolPanelHost } from '@/components/panels/ToolPanelHost';

/**
 * Extension panel lifecycle: the host reads the registry through its
 * subscription, so an extension that unregisters while its panel is open drops
 * the panel immediately instead of rendering a panel nobody owns.
 */
const mocks = vi.hoisted(() => ({
  state: { toolPanel: null } as Record<string, unknown>,
  api: { openToolPanel: vi.fn() },
}));

vi.mock('@/stores/studioStore', () => ({
  useStudio: (selector: (state: any) => unknown) => selector(mocks.state),
  studioApi: mocks.api,
  session: {},
  activeRepKinds: [],
}));

function DemoPanel({ extension }: RailPanelProps) {
  return <p>{`Demo panel for ${extension.id}`}</p>;
}

const extension: RailExtension = {
  id: 'demo-ext',
  label: 'Demo',
  hint: 'Demo extension',
  icon: Box,
  group: 'extend',
  panel: DemoPanel,
};

beforeEach(() => {
  resetRailExtensions();
  mocks.state.toolPanel = null;
});

afterEach(() => {
  cleanup();
  resetRailExtensions();
});

describe('ToolPanelHost extension panels', () => {
  it('drops the open panel as soon as its extension unregisters', () => {
    registerRailExtension(extension);
    mocks.state.toolPanel = 'demo-ext';
    render(<ToolPanelHost />);
    expect(screen.getByText('Demo panel for demo-ext')).toBeTruthy();

    act(() => {
      unregisterRailExtension('demo-ext');
    });
    expect(screen.queryByText('Demo panel for demo-ext')).toBeNull();
    expect(screen.queryByTestId('tool-panel-host')).toBeNull();

    act(() => {
      registerRailExtension(extension);
    });
    expect(screen.getByText('Demo panel for demo-ext')).toBeTruthy();
  });

  it('renders nothing for a tool id no extension claims', () => {
    mocks.state.toolPanel = 'demo-ext';
    render(<ToolPanelHost />);
    expect(screen.queryByTestId('tool-panel-host')).toBeNull();
  });
});
